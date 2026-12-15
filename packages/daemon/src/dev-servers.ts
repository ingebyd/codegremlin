// Dev servers of sessions (BRW-155): `dev_server` runs the project's dev server (`pnpm dev`, ...) in the background.
// The daemon owns the process and keeps the tail of its output; it finds the address (an `http://localhost:PORT` in the
// output, or the `port` the model gave), waits until it answers HTTP and hands the URL back. One server per command and
// folder in a session: starting it again returns the one already there. Every process runs in its own process group,
// which is stopped as a whole by `stop`, with its session (delete) and with the daemon; a watchdog process stops the
// groups when the daemon dies without stopping them (SIGKILL, a crash). On Windows a server runs in a job instead of a
// group (WIN-247): the system ends it at once and whole, also when the daemon dies, so there is no watchdog. The jobs of
// what `bash` commands left running are kept here too: they end at the same moments.
import { execFile, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { stat } from "node:fs/promises";
import { StringDecoder } from "node:string_decoder";
import type { DevServerInfo } from "./protocol.ts";
import { physicalPath } from "./permissions/paths.ts";
import { platform, type ProcessJob } from "./platform/index.ts";
import { formatBytes, MAX_OUTPUT_BYTES, tailUtf8 } from "./tools/common.ts";
import { descendants, kill } from "./tools/bash.ts";

/** How long `start` waits for the first HTTP answer by default. */
export const DEFAULT_READY_TIMEOUT_MS = 60_000;
/** Output kept per server (the oldest goes first). */
export const DEFAULT_LOG_BYTES = 256 * 1024;
/** Lines `logs` shows by default. */
export const DEFAULT_LOG_LINES = 100;
/** How long `stop` waits after SIGTERM before SIGKILL. */
const STOP_GRACE_MS = 2_000;
const PROBE_INTERVAL_MS = 250;
const PROBE_TIMEOUT_MS = 2_000;
/** How long an exited shell's pipes are read before its end is reported (a background job may hold them open). */
const EXIT_DRAIN_MS = 200;

export interface DevServerManagerOptions {
  readyTimeoutMs?: number;
  logBytes?: number;
  stopGraceMs?: number;
  probeIntervalMs?: number;
  /**
   * The tag of this daemon's launch in server handles (`dev-<tag>-1`): handles of an earlier launch, kept in a restored
   * transcript, never name a server of this one (BRW-164). Random by default.
   */
  launchTag?: string;
  /** The list of session `sessionId` changed: the whole list from now on. */
  onChange?: (sessionId: string, servers: DevServerInfo[]) => void;
}

export interface DevServerStartRequest {
  command: string;
  /** Absolute folder. */
  cwd: string;
  /** The session's folder, which `cwd` may be a part of (default: `cwd`). */
  project?: string;
  port?: number;
}

/** A refusal or failure the model reads as is. */
export class DevServerError extends Error {}

/** Terminal colors and cursor moves: dev servers color their banners, and the port may sit inside a bold run. */
// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI, "");
}

/** Loopback addresses a dev server prints; another host (the LAN address) is not where the daemon looks. */
const LOCAL_URL = /\bhttps?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]):(\d+)(?![\d])(?:\/[^\s'"`<>)\]]*)?/gi;

/**
 * The loopback addresses in `text`, in order, with a wildcard host (`0.0.0.0`, `[::]`) made `localhost`. The port is
 * checked as printed (a default one like 80 is valid; 0 or more than 65535 is not).
 */
export function findLocalUrls(text: string): { url: string; port: number }[] {
  const out: { url: string; port: number }[] = [];
  for (const m of stripAnsi(text).matchAll(LOCAL_URL)) {
    const port = Number(m[1]);
    if (!(port > 0 && port < 65536)) continue;
    let url: URL;
    try {
      url = new URL(m[0].replace(/[.,;:!?]+$/, ""));
    } catch {
      continue;
    }
    if (url.hostname === "0.0.0.0" || url.hostname === "[::]") url.hostname = "localhost";
    out.push({ url: url.href, port });
  }
  return out;
}

/** The first loopback address in `text`, or null. */
export function findLocalUrl(text: string): string | null {
  return findLocalUrls(text)[0]?.url ?? null;
}

/** The output of a server: the newest `limit` bytes of text, stdout and stderr in the order they came. */
export class RingLog {
  private parts: string[] = [];
  private kept = 0;
  /** Bytes of decoded text ever written. */
  total = 0;

  constructor(private readonly limit: number) {}

  /** A writer for one pipe: its own decoder, so a character split across chunks stays whole. */
  stream(onText: (text: string) => void): { write(chunk: Buffer): void; end(): void } {
    const decoder = new StringDecoder("utf8");
    const add = (text: string) => {
      if (text.length === 0) return;
      this.add(text);
      onText(text);
    };
    return { write: (chunk) => add(decoder.write(chunk)), end: () => add(decoder.end()) };
  }

  add(text: string): void {
    const bytes = Buffer.byteLength(text, "utf8");
    this.total += bytes;
    this.parts.push(text);
    this.kept += bytes;
    // Whole parts go while the rest still fills the budget; then the oldest part left loses its head.
    while (this.parts.length > 1 && this.kept - Buffer.byteLength(this.parts[0]!, "utf8") >= this.limit) {
      this.kept -= Buffer.byteLength(this.parts.shift()!, "utf8");
    }
    if (this.kept > this.limit) {
      const first = this.parts[0]!;
      const firstBytes = Buffer.byteLength(first, "utf8");
      const tail = tailUtf8(first, Math.max(0, firstBytes - (this.kept - this.limit)));
      this.parts[0] = tail;
      this.kept += Buffer.byteLength(tail, "utf8") - firstBytes;
    }
  }

  /** Bytes no longer kept. */
  get dropped(): number {
    return this.total - this.kept;
  }

  /** The last `lines` lines, without terminal codes, at most `maxBytes`. */
  tail(lines: number, maxBytes = MAX_OUTPUT_BYTES): string {
    const text = stripAnsi(this.parts.join("")).replace(/\r\n/g, "\n");
    const all = text.split("\n");
    if (all.at(-1) === "") all.pop();
    // A progress line rewritten with `\r` shows as its last state.
    const shown = all.slice(-Math.max(1, lines)).map((l) => l.slice(l.lastIndexOf("\r") + 1));
    return tailUtf8(shown.join("\n"), maxBytes);
  }
}

interface Entry {
  info: DevServerInfo;
  sessionId: string;
  key: string;
  child: ChildProcess;
  /** The process group: the shell's pid. */
  pgid: number;
  /** Where the system keeps the server's processes together (Windows): it stands for every group here. */
  job: ProcessJob | null;
  log: RingLog;
  /** Settles when the shell exited and its output was read. */
  exited: Promise<void>;
  /** The shell exited: its pid may belong to another process now, so its group is never signalled again after `cleaned`. */
  ended: boolean;
  /** Settles when what the shell left in its group was stopped too (set once it exited). */
  cleaned?: Promise<void>;
  /**
   * Groups of its own that the server's workers moved to, each with what identifies it (BRW-164): the watchdog stops
   * them too, and a group is signalled only while it is still the one seen (`ownedGroup`).
   */
  workerGroups: Map<number, GroupMark>;
  /** The port `info.url` was built from (`port` of `start`); an address printed with this port replaces it. */
  givenPort?: number;
  /** Output of each pipe after its last line break: an address is looked for in whole lines only. */
  partial: { out: string; err: string };
}

/** Ends a job and waits a moment until its processes are gone: they hold their files until then. */
async function endJob(job: ProcessJob): Promise<void> {
  job.kill();
  const deadline = Date.now() + 2_000;
  while (job.alive() && Date.now() < deadline) await sleep(20);
  job.close();
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Whether any process of group `pgid` is alive. */
function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    // EPERM: a member we may not signal still exists.
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** What identifies a process group a server's worker made: its leader's start time and the members seen in it. */
export interface GroupMark {
  /** The start time of the process whose pid is the group's number (the leader), null if it was gone already. */
  leader: string | null;
  /** Members seen in the group: pid to start time. */
  members: Map<number, string>;
}

interface PsRow {
  pid: number;
  pgid: number;
  start: string;
}

/** Every process with its group and start time (`ps` `lstart`); null when `ps` fails. */
function psRows(): PsRow[] | null {
  const r = spawnSync("/bin/ps", ["-A", "-o", "pid=,pgid=,lstart="], { encoding: "utf8", timeout: 3_000 });
  if (r.status !== 0 || typeof r.stdout !== "string") return null;
  const rows: PsRow[] = [];
  for (const line of r.stdout.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*\S)\s*$/.exec(line);
    if (m) rows.push({ pid: Number(m[1]), pgid: Number(m[2]), start: m[3]! });
  }
  return rows;
}

/** The mark of group `pgid` as it is now (`rows` from `psRows`). */
export function markGroup(pgid: number, rows: PsRow[] | null = psRows()): GroupMark {
  const members = new Map<number, string>();
  let leader: string | null = null;
  for (const r of rows ?? []) {
    if (r.pid === pgid) leader = r.start;
    if (r.pgid === pgid) members.set(r.pid, r.start);
  }
  return { leader, members };
}

/**
 * Whether group `pgid` is alive and still the one `mark` saw (BRW-164): a group's number is free again once the group is
 * empty, and an unrelated process may then lead a group of that number. Its leader (the process of that pid) must be
 * the one seen, by start time; with the leader gone, one of its members must be one seen. Members found are added to
 * the mark, so a group whose workers come and go stays known. Unknown (`ps` failed): not owned, never signalled.
 */
export function ownedGroup(pgid: number, mark: GroupMark, rows: PsRow[] | null = psRows()): boolean {
  if (!rows) return false;
  const members = rows.filter((r) => r.pgid === pgid);
  if (members.length === 0) return false;
  const leader = rows.find((r) => r.pid === pgid);
  const own = leader ? mark.leader === leader.start : members.some((r) => mark.members.get(r.pid) === r.start);
  if (own) for (const r of members) mark.members.set(r.pid, r.start);
  return own;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function run(file: string, args: string[]): Promise<{ code: number; stdout: string } | null> {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: 3_000, encoding: "utf8" }, (err, stdout) => {
      if (err && typeof (err as { code?: unknown }).code !== "number") resolve(null);
      else resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, stdout });
    });
  });
}

/**
 * Whether every process listening on `port` is of group `pgid` (or started by one of it). Another listener on the port
 * (two sessions on one port, a banner naming a backend already running, a server on another address of the same
 * port) may be what answered. `null`: the listeners could not be listed (no `lsof`, a timeout); not taken as ready.
 */
export async function listensInGroup(pgid: number, port: number): Promise<boolean | null> {
  const lsof = await run("/usr/sbin/lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-Fp"]);
  if (!lsof) return null;
  const listeners = lsof.stdout
    .split("\n")
    .filter((l) => l.startsWith("p"))
    .map((l) => Number(l.slice(1)));
  if (listeners.length === 0) return false;
  const ps = await run("/bin/ps", ["-A", "-o", "pid=,ppid=,pgid="]);
  if (!ps || ps.code !== 0) return null;
  const parent = new Map<number, number>();
  const group = new Map<number, number>();
  for (const row of ps.stdout.split("\n")) {
    const [pid, ppid, pg] = row.trim().split(/\s+/).map(Number);
    if (!pid) continue;
    parent.set(pid, ppid ?? 0);
    group.set(pid, pg ?? 0);
  }
  // Every listener on the port: another one (on another address of it) may be what answered.
  return listeners.every((pid) => {
    // Up the parents: one of them in the group (a worker that moved to a group of its own still counts).
    for (let p: number | undefined = pid, hops = 0; p && p > 1 && hops < 64; p = parent.get(p), hops++) {
      if (group.get(p) === pgid) return true;
    }
    return false;
  });
}

/** The port a URL is served on, its scheme's default when it names none. */
function portOf(url: string): number {
  const u = new URL(url);
  return u.port ? Number(u.port) : u.protocol === "https:" ? 443 : 80;
}

/** Whether something answers HTTP at `url` (any status). A `localhost` that does not answer is tried as IPv4 and IPv6 too. */
async function answers(url: string): Promise<boolean> {
  const targets = [url];
  const u = new URL(url);
  if (u.hostname === "localhost") {
    for (const host of ["127.0.0.1", "[::1]"]) {
      const v = new URL(url);
      v.hostname = host;
      targets.push(v.href);
    }
  }
  for (const target of targets) {
    try {
      const res = await fetch(target, {
        redirect: "manual",
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
        // A local https dev server has a self-signed certificate; only loopback addresses are probed, and nothing is sent.
        tls: { rejectUnauthorized: false },
      } as RequestInit);
      await res.body?.cancel().catch(() => {});
      return true;
    } catch {
      // Not answering there.
    }
  }
  return false;
}

/**
 * A process of its own (own group, so the daemon's group signals do not reach it) that learns the servers' groups on its
 * stdin and stops the ones still listed when the stdin closes: the daemon died, also by SIGKILL, which runs no handler.
 */
const WATCHDOG = `pgs=" "
while read -r op pg stamp; do
  case "$pg" in ''|*[!0-9]*) continue ;; esac
  case "$op" in
    add) pgs="$pgs$pg "; eval "st_$pg=\\$stamp" ;;
    del) pgs="\${pgs/ $pg / }" ;;
  esac
done
own=""
for p in $pgs; do
  eval "want=\\\${st_$p-}"
  if [ -n "$want" ]; then
    now=$(/bin/ps -o lstart= -p "$p" 2>/dev/null | sed 's/^ *//;s/ *$//')
    [ "$now" = "$want" ] || continue
  fi
  own="$own$p "
done
for p in $own; do kill -TERM -- "-$p" 2>/dev/null; done
if [ -n "\${own// /}" ]; then
  sleep 2
  for p in $own; do
    eval "want=\\\${st_$p-}"
    if [ -n "$want" ]; then
      now=$(/bin/ps -o lstart= -p "$p" 2>/dev/null | sed 's/^ *//;s/ *$//')
      [ "$now" = "$want" ] || continue
    fi
    kill -KILL -- "-$p" 2>/dev/null
  done
fi`;

export class Watchdog {
  private child: ChildProcess | null = null;

  /** `leader`: the start time of the group's leader; the group is stopped only while that process leads it (BRW-164). */
  add(pgid: number, leader?: string | null): void {
    if (!this.child) {
      this.child = spawn("/bin/bash", ["-c", WATCHDOG], { detached: true, stdio: ["pipe", "ignore", "ignore"] });
      this.child.on("error", () => {});
      this.child.stdin?.on("error", () => {});
      // Neither keeps the daemon running.
      this.child.unref();
      (this.child.stdin as unknown as { unref?: () => void } | null)?.unref?.();
    }
    this.child.stdin?.write(`add ${pgid}${leader ? ` ${leader.replace(/[\r\n]/g, " ")}` : ""}\n`);
  }

  remove(pgid: number): void {
    this.child?.stdin?.write(`del ${pgid}\n`);
  }

  /** The daemon stopped its servers itself: the watchdog ends with nothing to stop. */
  close(): void {
    this.child?.stdin?.end();
    this.child = null;
  }
}

export class DevServerManager {
  private readonly entries = new Map<string, Entry>();
  /** Sessions whose servers were stopped for good (deleted): `start` refuses them. */
  private readonly closedSessions = new Set<string>();
  private readonly watchdog = new Watchdog();
  /** What finished `bash` commands left running, by session (Windows, WIN-247). */
  private readonly jobs = new Map<string, Set<ProcessJob>>();
  /** Their ends under way, by session: a delete right after a stop waits for the stop's. */
  private readonly ending = new Map<string, Promise<void>>();
  private closed = false;
  private seq = 0;
  private readonly tag: string;

  constructor(private readonly opts: DevServerManagerOptions = {}) {
    this.tag = opts.launchTag ?? randomBytes(6).toString("hex");
  }

  /** The servers of session `sessionId`, oldest first. */
  list(sessionId: string): DevServerInfo[] {
    return [...this.entries.values()].filter((e) => e.sessionId === sessionId).map((e) => ({ ...e.info }));
  }

  /** Takes over what a finished command of session `sessionId` left running: it ends with the session, its stop or the daemon. */
  keepJob(sessionId: string, job: ProcessJob): void {
    if (this.closed || this.closedSessions.has(sessionId)) return job.close();
    const kept = this.jobs.get(sessionId) ?? new Set();
    for (const old of kept) {
      if (old.alive()) continue;
      old.close();
      kept.delete(old);
    }
    this.jobs.set(sessionId, kept.add(job));
  }

  /** Ends what the commands of session `sessionId` left running; resolves once it is gone. */
  async endJobs(sessionId: string): Promise<void> {
    const kept = [...(this.jobs.get(sessionId) ?? [])];
    this.jobs.delete(sessionId);
    const end = Promise.all([this.ending.get(sessionId), ...kept.map(endJob)]).then(() => {
      if (this.ending.get(sessionId) === end) this.ending.delete(sessionId);
    });
    this.ending.set(sessionId, end);
    await end;
  }

  private live(sessionId: string, key: string): Entry | undefined {
    return [...this.entries.values()].find((e) => e.sessionId === sessionId && e.key === key && e.info.status !== "exited");
  }

  /**
   * Starts `command` in `cwd` for session `sessionId`, or takes the one of the same command and folder already there,
   * and waits until it answers HTTP. A server that did not answer in time keeps running (a slow first build): the error
   * says so, and starting it again waits again (with `port`, at that port when it printed no address).
   */
  async start(sessionId: string, req: DevServerStartRequest, signal?: AbortSignal): Promise<{ server: DevServerInfo; reused: boolean }> {
    if (this.closed || this.closedSessions.has(sessionId)) throw new DevServerError("the session is closing; no new dev servers");
    const unavailable = platform.commandsUnavailable();
    if (unavailable) throw new DevServerError(unavailable);
    const command = req.command.trim();
    if (command.length === 0) throw new DevServerError("command is empty");
    if (req.port !== undefined && !(Number.isInteger(req.port) && req.port > 0 && req.port < 65536)) {
      throw new DevServerError("port must be an integer between 1 and 65535");
    }
    // The folder by its physical path, resolved as the permission check resolves it (`link/..` included): `.`, a
    // trailing slash or a link name the same folder, so the same server, and it runs where the check looked.
    const cwd = await physicalPath(req.cwd).catch(() => null);
    const st = cwd ? await stat(cwd).catch(() => null) : null;
    if (!cwd || !st?.isDirectory()) throw new DevServerError(`no such folder: ${req.cwd}`);
    const key = `${cwd}\0${command}`;
    const reuse = async (entry: Entry) => {
      // It printed no address yet, or only the guess from an earlier `port` (BRW-164: a wrong one can be corrected) while
      // it has not answered: the port given now is where to look. An address the server printed stays.
      const guessed = !entry.info.url || (entry.givenPort !== undefined && entry.givenPort !== req.port);
      if (req.port !== undefined && entry.info.status === "starting" && guessed) {
        entry.info.url = `http://localhost:${req.port}/`;
        entry.givenPort = req.port;
        this.changed(sessionId);
      }
      await this.waitReady(entry, signal);
      return { server: { ...entry.info }, reused: true };
    };
    const existing = this.live(sessionId, key);
    if (existing) return await reuse(existing);
    const url = req.port !== undefined ? `http://localhost:${req.port}/` : undefined;
    // Something else at that port already: its answer would pass for this server's.
    if (url && (await answers(url))) {
      throw new DevServerError(`something already answers at ${url}; stop it or use another port (dev_server list shows this session's servers)`);
    }
    if (signal?.aborted) throw new DevServerError("aborted");
    // Re-checked after the awaits: a delete or shutdown may have come meanwhile, or a parallel start of the same command.
    if (this.closed || this.closedSessions.has(sessionId)) throw new DevServerError("the session is closing; no new dev servers");
    const raced = this.live(sessionId, key);
    if (raced) return await reuse(raced);
    // An exited one of this command goes: a new one takes its place.
    for (const e of [...this.entries.values()]) if (e.sessionId === sessionId && e.key === key) this.entries.delete(e.info.id);

    let shell: ReturnType<typeof platform.startShell>;
    try {
      // No system browser tab from the dev server (CRA, Vite `--open`): the built-in browser shows it.
      shell = platform.startShell(command, { cwd, project: req.project ?? cwd, env: { ...process.env, BROWSER: "none" } });
    } catch (err) {
      throw new DevServerError(err instanceof Error ? err.message : String(err));
    }
    const { child, job } = shell;
    const pid = child.pid;
    if (pid === undefined) {
      // Spawn failed synchronously; the `error` event follows.
      await new Promise<void>((r) => child.once("error", () => r()));
      throw new DevServerError(`cannot start: ${command}`);
    }
    if (!job) this.watchdog.add(pid);
    const id = `dev-${this.tag}-${++this.seq}`;
    const log = new RingLog(this.opts.logBytes ?? DEFAULT_LOG_BYTES);
    const info: DevServerInfo = { id, command, cwd, status: "starting", startedAt: Date.now(), ...(url ? { url } : {}) };
    let resolveExited!: () => void;
    const exited = new Promise<void>((r) => (resolveExited = r));
    const entry: Entry = {
      info,
      sessionId,
      key,
      child,
      pgid: pid,
      job,
      log,
      exited,
      ended: false,
      workerGroups: new Map(),
      partial: { out: "", err: "" },
      ...(req.port !== undefined ? { givenPort: req.port } : {}),
    };
    const out = log.stream((text) => this.scan(entry, "out", text));
    const err = log.stream((text) => this.scan(entry, "err", text));
    const closed = (stream: NodeJS.ReadableStream | null, decoder: { end(): void }) =>
      new Promise<void>((r) => {
        if (!stream) return r();
        stream.once("close", () => {
          decoder.end();
          r();
        });
      });
    child.stdout!.on("data", (c: Buffer) => out.write(c));
    child.stderr!.on("data", (c: Buffer) => err.write(c));
    const drained = Promise.all([closed(child.stdout, out), closed(child.stderr, err)]);
    child.once("error", (e) => log.add(`\n[failed to start: ${e.message}]\n`));
    child.once("exit", (code) => {
      // The last output first (a background job holding the pipes: not waited for long), so the error shows it.
      void Promise.race([drained, sleep(EXIT_DRAIN_MS)]).then(() => {
        this.scan(entry, "out", "\n");
        this.scan(entry, "err", "\n");
        info.status = "exited";
        info.exitCode = code;
        this.retire(entry);
        resolveExited();
        // A stopped server left the list already.
        if (this.entries.get(id) === entry) this.changed(sessionId);
      });
    });
    this.entries.set(id, entry);
    this.changed(sessionId);
    await this.waitReady(entry, signal);
    return { server: { ...info }, reused: false };
  }

  /** Looks for the address in the whole lines of new output of one pipe. */
  private scan(entry: Entry, pipe: "out" | "err", text: string): void {
    const { info } = entry;
    if (info.url && entry.givenPort === undefined) return;
    const joined = entry.partial[pipe] + text;
    const cut = joined.lastIndexOf("\n");
    // An endless line (a spinner without line breaks) keeps only its tail.
    entry.partial[pipe] = (cut < 0 ? joined : joined.slice(cut + 1)).slice(-4096);
    if (cut < 0) return;
    const found = findLocalUrls(joined.slice(0, cut));
    // With a given port, only an address of that port (its scheme and path) replaces the one built from it.
    const pick = entry.givenPort === undefined ? found[0] : found.find((f) => f.port === entry.givenPort);
    if (!pick) return;
    // Printed by the server itself: no longer a guess a retry may replace, even when it is the same address (codex round 1).
    delete entry.givenPort;
    if (pick.url === info.url) return;
    info.url = pick.url;
    this.changed(entry.sessionId);
  }

  /** Waits until `entry` answers HTTP; throws with the tail of its output when it exits or the time runs out. */
  private async waitReady(entry: Entry, signal?: AbortSignal): Promise<void> {
    const timeout = this.opts.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
    const interval = this.opts.probeIntervalMs ?? PROBE_INTERVAL_MS;
    const deadline = Date.now() + timeout;
    const { info } = entry;
    /** Something answered at the address, but not (only) this server, or that could not be checked. */
    let notOwn: false | "foreign" | "unchecked" = false;
    for (;;) {
      if (info.status === "running") return;
      if (!this.entries.has(info.id)) throw new DevServerError(`${info.id} was stopped`);
      if (info.status === "exited") {
        throw new DevServerError(`${info.id} exited with code ${info.exitCode ?? "(signal)"} before it answered. Last output:\n${this.lastOutput(entry)}`);
      }
      if (signal?.aborted) throw new DevServerError("aborted");
      const url = info.url;
      if (url && (await answers(url))) {
        const own = await this.listens(entry, portOf(url));
        // It may have exited or been stopped while the checks ran.
        if (own && info.status === "starting" && this.entries.has(info.id) && info.url === url) {
          info.status = "running";
          // Workers that moved to groups of their own: the watchdog learns them too.
          this.trackWorkers(entry);
          this.changed(entry.sessionId);
          return;
        }
        notOwn = own === false ? "foreign" : own === null ? "unchecked" : false;
      }
      if (Date.now() >= deadline) {
        const secs = Math.round(timeout / 1000);
        const why = !info.url
          ? `printed no http://localhost:PORT address within ${secs} s (start it again with port if it listens on a known one)`
          : notOwn === "foreign"
            ? `is not what answers at ${info.url}: another program listens on that port`
            : notOwn === "unchecked"
              ? `answers at ${info.url}, but the listener could not be checked${entry.job ? "" : " (lsof)"} within ${secs} s`
              : `did not answer at ${info.url} within ${secs} s`;
        throw new DevServerError(
          `${info.id} ${why}. It is still running: check dev_server logs, call start again to wait more, or stop it. Last output:\n${this.lastOutput(entry)}`,
        );
      }
      await Promise.race([sleep(interval), entry.exited]);
    }
  }

  private lastOutput(entry: Entry): string {
    const text = entry.log.tail(30, 4 * 1024);
    return text.length > 0 ? text : "(no output)";
  }

  /**
   * Whether server `id` of session `sessionId` still owns its address now (BRW-164): it is running, its shell has not
   * exited, and every listener on its port is of its group (`listensInGroup`). `running` only says it answered once.
   */
  async ownsPort(sessionId: string, id: string): Promise<boolean> {
    const entry = this.entries.get(id);
    if (!entry || entry.sessionId !== sessionId || entry.ended || entry.info.status !== "running" || !entry.info.url) return false;
    return (await this.listens(entry, portOf(entry.info.url))) === true && !entry.ended;
  }

  /** Whether every listener on `port` is of server `entry`; null when that could not be checked. */
  private async listens(entry: Entry, port: number): Promise<boolean | null> {
    return entry.job ? entry.job.listens(port) : await listensInGroup(entry.pgid, port);
  }

  /** The last `lines` lines of server `id`'s output, in at most `maxBytes` with the note on dropped output. */
  logs(sessionId: string, id: string, lines = DEFAULT_LOG_LINES, maxBytes = MAX_OUTPUT_BYTES): { server: DevServerInfo; text: string } {
    const entry = this.require(sessionId, id);
    const n = Number.isFinite(lines) && lines > 0 ? Math.floor(lines) : DEFAULT_LOG_LINES;
    const note = entry.log.dropped > 0 ? `[older output dropped: ${formatBytes(entry.log.dropped)}]\n` : "";
    const text = note + entry.log.tail(n, Math.max(0, maxBytes - Buffer.byteLength(note, "utf8")));
    return { server: { ...entry.info }, text };
  }

  /**
   * Waits until server `id` of session `sessionId`, already in the list, answers (as `start` does), and never starts one:
   * a server that left the list (stopped meanwhile) is an error, not a new process (REL-205).
   */
  async waitFor(sessionId: string, id: string, signal?: AbortSignal): Promise<DevServerInfo> {
    const entry = this.require(sessionId, id);
    await this.waitReady(entry, signal);
    return { ...entry.info };
  }

  /** Stops server `id` with its whole process group; it leaves the list. */
  async stop(sessionId: string, id: string): Promise<DevServerInfo> {
    const entry = this.require(sessionId, id);
    this.entries.delete(id);
    this.changed(sessionId);
    await this.terminate(entry);
    return { ...entry.info };
  }

  /** Stops every server of session `sessionId` (its delete); `close`: no new ones for it. */
  async stopSession(sessionId: string, close = true): Promise<void> {
    if (close) this.closedSessions.add(sessionId);
    const jobs = this.endJobs(sessionId);
    const mine = [...this.entries.values()].filter((e) => e.sessionId === sessionId);
    if (mine.length === 0) return await jobs;
    for (const e of mine) this.entries.delete(e.info.id);
    this.changed(sessionId);
    await Promise.all([jobs, ...mine.map((e) => this.terminate(e))]);
  }

  /** Stops every server (the daemon stops): SIGTERM, then SIGKILL after the grace time. */
  async shutdown(): Promise<void> {
    this.closed = true;
    const all = [...this.entries.values()];
    this.entries.clear();
    await Promise.all([...[...new Set([...this.jobs.keys(), ...this.ending.keys()])].map((id) => this.endJobs(id)), ...all.map((e) => this.terminate(e))]);
    this.watchdog.close();
  }

  /** Kills every server at once, synchronously: the daemon's process is exiting and cannot wait. */
  killAllSync(): void {
    this.closed = true;
    for (const kept of this.jobs.values()) for (const job of kept) job.close();
    this.jobs.clear();
    for (const e of this.entries.values()) {
      // An exited one was stopped already: its groups' numbers may belong to other processes now.
      if (e.ended) continue;
      if (e.job) {
        e.job.close();
        continue;
      }
      const rows = psRows();
      for (const [g, mark] of e.workerGroups) if (ownedGroup(g, mark, rows)) kill(-g);
      for (const pid of descendants(e.pgid)) {
        kill(-pid);
        kill(pid);
      }
      kill(-e.pgid);
    }
    this.entries.clear();
    this.watchdog.close();
  }

  /**
   * The shell exited: what it left in its group (a job it put in the background) stops too, and the group is not
   * signalled again afterwards, since its number may be reused.
   */
  private retire(entry: Entry): void {
    if (entry.ended) return;
    entry.ended = true;
    if (entry.job) {
      entry.cleaned = endJob(entry.job);
      return;
    }
    const all = [entry.pgid, ...entry.workerGroups.keys()];
    const forget = () => {
      for (const g of all) this.watchdog.remove(g);
      // Never signalled again.
      entry.workerGroups.clear();
    };
    // Worker groups only while they are still the ones seen (BRW-164); the shell's group was its own until now.
    const rows = psRows();
    // The marks of this cleanup's own (codex round 2): a `stop` meanwhile may drop them from the entry.
    const marks = new Map([...entry.workerGroups].filter(([g, mark]) => ownedGroup(g, mark, rows)));
    const groups = [entry.pgid, ...marks.keys()];
    if (!groups.some(groupAlive)) {
      forget();
      entry.cleaned = Promise.resolve();
      return;
    }
    for (const g of groups) kill(-g, "SIGTERM");
    entry.cleaned = (async () => {
      const deadline = Date.now() + (this.opts.stopGraceMs ?? STOP_GRACE_MS);
      while (Date.now() < deadline && groups.some(groupAlive)) await sleep(50);
      // A worker group checked again before SIGKILL (codex round 1): it may have ended and its number been reused.
      const late = psRows();
      for (const g of groups) {
        const mark = marks.get(g);
        // Unmarked: only the shell's own group.
        if (mark ? ownedGroup(g, mark, late) : g === entry.pgid && groupAlive(g)) kill(-g);
      }
      forget();
    })();
  }

  /** The groups of its own that a server's workers are in now (a launcher may start its worker with `setsid`). */
  private trackWorkers(entry: Entry): void {
    if (entry.ended || entry.job) return;
    const rows = psRows();
    if (!rows) return;
    const groupOf = new Map(rows.map((r) => [r.pid, r.pgid]));
    for (const pid of descendants(entry.pgid)) {
      const pg = groupOf.get(pid) ?? 0;
      if (pg > 1 && pg !== entry.pgid && pg !== process.pid && !entry.workerGroups.has(pg)) {
        const mark = markGroup(pg, rows);
        entry.workerGroups.set(pg, mark);
        // The watchdog can check a group only by its leader (codex round 1): one whose leader is gone already is the
        // daemon's to stop, never the watchdog's, which would signal its number unchecked.
        if (mark.leader) this.watchdog.add(pg, mark.leader);
      }
    }
  }

  /**
   * SIGTERM to the group and to the processes that moved to groups of their own, then SIGKILL to those still alive once
   * the grace time passes. Done when the shell exited (or a little after the SIGKILL).
   */
  private async terminate(entry: Entry): Promise<void> {
    if (entry.job) {
      // No softer request for a console program here: all of it ends at once.
      if (!entry.ended) entry.job.kill();
      await Promise.race([entry.exited, sleep(EXIT_DRAIN_MS + 1_000)]);
      this.retire(entry);
      await entry.cleaned;
      return;
    }
    // A worker group already empty, or no longer the one seen (BRW-164), is forgotten: its number may be reused.
    const rows = psRows();
    for (const [g, mark] of [...entry.workerGroups]) {
      if (!ownedGroup(g, mark, rows)) {
        entry.workerGroups.delete(g);
        this.watchdog.remove(g);
      }
    }
    // Exited by itself: what it left is being stopped; done once that is.
    if (entry.ended) {
      await entry.cleaned;
      return;
    }
    const tree = descendants(entry.pgid);
    for (const pid of tree) {
      kill(-pid, "SIGTERM");
      kill(pid, "SIGTERM");
    }
    kill(-entry.pgid, "SIGTERM");
    // Workers in groups of their own whose launcher already died are not in the tree.
    for (const g of entry.workerGroups.keys()) kill(-g, "SIGTERM");
    const deadline = Date.now() + (this.opts.stopGraceMs ?? STOP_GRACE_MS);
    const anyAlive = () => (!entry.ended && groupAlive(entry.pgid)) || tree.some(pidAlive) || [...entry.workerGroups.keys()].some(groupAlive);
    while (Date.now() < deadline && anyAlive()) await sleep(50);
    for (const pid of tree) if (pidAlive(pid)) kill(pid);
    const late = psRows();
    for (const [g, mark] of entry.workerGroups) if (ownedGroup(g, mark, late)) kill(-g);
    if (!entry.ended && groupAlive(entry.pgid)) kill(-entry.pgid);
    await Promise.race([entry.exited, sleep(1_000)]);
    // The shell's exit started the cleanup of what is left; otherwise it is done here.
    if (entry.cleaned) await entry.cleaned;
    else if (!entry.ended) {
      entry.ended = true;
      this.watchdog.remove(entry.pgid);
      for (const g of entry.workerGroups.keys()) this.watchdog.remove(g);
      entry.workerGroups.clear();
    }
  }

  private require(sessionId: string, id: string): Entry {
    const entry = this.entries.get(id);
    if (!entry || entry.sessionId !== sessionId) throw new DevServerError(`no dev server ${id} in this session (dev_server list shows them)`);
    return entry;
  }

  private changed(sessionId: string): void {
    this.opts.onChange?.(sessionId, this.list(sessionId));
  }
}
