// The CLI's daemon (CLI-234): a live `GREMLIN_HOME/daemon.json` is used as it is; otherwise the CLI starts the daemon
// headless, the way the app starts its own (apps/desktop/src/main/daemon.ts): the same binary, a fresh token, a free
// port, GREMLIN_TOKEN, GREMLIN_PORT and GREMLIN_ALLOWED_ORIGINS on top of the CLI's environment. Unlike the app's it is
// detached: it outlives the CLI, and the app attaches to it later as to any live daemon (docs/prd/cli.md, Decisions).
// It stops by itself after 30 minutes with no client and no work (idle-exit.ts).
// The CLI and the app take the same lock (start-lock.ts), which the daemon keeps while it runs: one daemon at a time.
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, openSync, readFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { dirname, join, resolve, win32 } from "node:path";
import { isCompiled } from "./compiled.ts";
import { InvalidDaemonInfo, daemonInfoPath, processAlive, readDaemonInfo, type DaemonInfo } from "./daemon-info.ts";
import { migrateBeforeLock } from "./migrate-home.ts";
import { IDLE_EXIT_ENV } from "./idle-exit.ts";
import { platform } from "./platform/index.ts";
import { START_LOCK, takeStartLock, type StartLock } from "./start-lock.ts";
import { gremlinHome } from "./store.ts";

export { START_LOCK };

/**
 * Origin of the packaged app's renderer (apps/desktop/src/main/index.ts): the headless daemon lets it in, so the app
 * can attach to it. `GREMLIN_ALLOWED_ORIGINS` set in the CLI's environment is used instead when given.
 */
export const APP_ORIGIN = "file://";
/**
 * The dev app's renderer (electron-vite's default dev server): a daemon the CLI starts from the sources lets it in too,
 * so `pnpm dev` attaches to it as the packaged app does to the compiled one.
 */
export const DEV_APP_ORIGIN = "http://localhost:5173";

/**
 * The headless daemon stops after this long with no client and no work (user decision 2026-12-13, idle-exit.ts).
 * `GREMLIN_IDLE_EXIT_MS` in the CLI's environment is used instead when given.
 */
export const HEADLESS_IDLE_MS = 30 * 60 * 1000;

/** Where the headless daemon writes its output, written over at each start. */
export const HEADLESS_LOG = "daemon-headless.log";

const POLL_MS = 100;
/** How long a probe of a daemon's port waits for an answer. */
const PROBE_MS = 1000;
/** After a start timeout: SIGTERM, then SIGKILL after this long, as the app stops its daemon. */
const STOP_TIMEOUT_MS = 5000;
/**
 * How long a daemon this CLI started gets to stop after the command's --timeout or Ctrl+C ended the wait before it
 * published daemon.json (REL-241, codex round 1), before SIGKILL: short, so the CLI still ends promptly.
 */
const EARLY_STOP_MS = 1000;

/** How to run the daemon: the binary and its arguments, and the origins its renderer may come from. */
export interface DaemonCommand {
  file: string;
  args: string[];
  /** Origins the daemon lets in when the CLI's environment names none. Default: the packaged app's. */
  origins?: readonly string[];
}

/**
 * The daemon's file for the program at `execPath`: itself, but for `<app>\bin\gremlin.exe` on Windows (WIN-249), where the
 * same file has the command's name and runs as the CLI, the one in the app's resources.
 */
export function daemonFileOf(execPath: string): string {
  if (!/[\\/]gremlin\.exe$/i.test(execPath)) return execPath;
  return win32.join(win32.dirname(execPath), "..", "resources", "daemon", "code-gremlin-daemon.exe");
}

/**
 * The daemon of this very program: the compiled binary itself with no arguments (its entry runs the daemon), or in the
 * repo `bun src/index.ts` with the same Bun, which the dev app may attach to.
 */
export function ownDaemonCommand(): DaemonCommand {
  if (isCompiled(import.meta.url)) return { file: daemonFileOf(process.execPath), args: [] };
  return { file: process.execPath, args: [join(import.meta.dir, "index.ts")], origins: [APP_ORIGIN, DEV_APP_ORIGIN] };
}

/** Whether something accepts TCP connections on 127.0.0.1:port within the timeout. */
export function portOpen(port: number, timeoutMs = 1000, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const socket = connect({ host: "127.0.0.1", port });
    const done = (open: boolean) => {
      signal?.removeEventListener("abort", onAbort);
      socket.destroy();
      resolve(open);
    };
    // No open socket keeps an interrupted CLI alive (REL-242).
    const onAbort = () => done(false);
    signal?.addEventListener("abort", onAbort, { once: true });
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

/** A record is live when its process exists and its port accepts connections (the app's rule: a reused pid listens nowhere). */
export async function isLive(info: DaemonInfo, probe: () => Promise<boolean> = () => portOpen(info.port)): Promise<boolean> {
  return processAlive(info.pid) && (await probe());
}

/** A free TCP port on 127.0.0.1, picked by the OS. */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      srv.close(() => (addr && typeof addr === "object" ? resolve(addr.port) : reject(new Error("no port"))));
    });
  });
}

export type StartFailure =
  /** The daemon process could not be started. params: { detail } */
  | "daemon_start_failed"
  /** The daemon exited before it published daemon.json. params: { code, log, tail } */
  | "daemon_exited"
  /** No daemon.json from the started daemon (or from another launcher's) in time. params: { file, log?, tail? } */
  | "daemon_start_timeout";

export class DaemonStartError extends Error {
  constructor(
    readonly code: StartFailure | "daemon_info_invalid",
    readonly params: Record<string, string | number>,
  ) {
    super(code);
    this.name = "DaemonStartError";
  }
}

export interface EnsureOptions {
  /**
   * `--timeout` of the command (REL-241): `Date.now()` after which the wait for the daemon (the start lock of another
   * launcher, our own start's daemon.json) stops with `DaemonWaitTimeout`. A daemon this call started that has not
   * published yet is stopped (codex round 1), and the lock goes back. Absent: only `timeoutMs`.
   */
  deadline?: number;
  /** Ctrl+C of the command (REL-241): the wait stops with `DaemonWaitInterrupted`; an unready daemon this call started is stopped. */
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  /** How to run the daemon; default `ownDaemonCommand()`. */
  command?: DaemonCommand;
  /** How long to wait for daemon.json (and for another launcher's start). Default 15 s, as the app. */
  timeoutMs?: number;
  /** Whether a daemon listens on the port, asked for at most `timeoutMs` or until `signal`; default `portOpen` (tests pass their own). */
  portOpen?(port: number, timeoutMs: number, signal?: AbortSignal): Promise<boolean>;
  /** A line for the user (stderr) when the CLI starts a daemon. */
  note?(line: string): void;
}

/** Ctrl+C while the CLI waited for the daemon to start (REL-241): exit 130. */
export class DaemonWaitInterrupted extends Error {
  constructor() {
    super("interrupted");
    this.name = "DaemonWaitInterrupted";
  }
}

/** The command's `--timeout` passed while the CLI waited for the daemon to start (REL-241): exit 4, not 5. */
export class DaemonWaitTimeout extends Error {
  constructor() {
    super("timeout");
    this.name = "DaemonWaitTimeout";
  }
}

/** Throws when the command's wait is over (REL-241): Ctrl+C, or `--timeout` (`deadline`) passed. */
function throwIfOver(deadline: number | undefined, signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new DaemonWaitInterrupted();
  if (deadline !== undefined && Date.now() >= deadline) throw new DaemonWaitTimeout();
}

export interface EnsuredDaemon {
  info: DaemonInfo;
  /** This call started the daemon. */
  started: boolean;
}

/**
 * A live daemon of `GREMLIN_HOME`: the one in daemon.json, else one this call starts headless (or another launcher
 * started meanwhile). A daemon.json that is not a daemon record is an error, as in the app: nothing is started over it.
 */
export async function ensureDaemon(opts: EnsureOptions = {}): Promise<EnsuredDaemon> {
  // One absolute folder for the CLI and its daemon, which runs in another working folder.
  const home = resolve(gremlinHome(opts.env ?? process.env));
  const env: NodeJS.ProcessEnv = { ...(opts.env ?? process.env) };
  if (env.GREMLIN_HOME) env.GREMLIN_HOME = home;
  const infoPath = daemonInfoPath(env);
  const timeoutMs = opts.timeoutMs ?? 15000;
  const own = Date.now() + timeoutMs;
  // The command's --timeout first when it comes earlier (REL-241).
  const byCaller = opts.deadline !== undefined && opts.deadline < own;
  const deadline = byCaller ? opts.deadline! : own;
  if (byCaller && Date.now() >= deadline) throw new DaemonWaitTimeout();
  let migrated = false;
  for (;;) {
    if (opts.signal?.aborted) throw new DaemonWaitInterrupted();
    const live = await liveInfo(infoPath, opts);
    if (live) return { info: live, started: false };
    // The data folder of the old version moves first (GUI-018), as the daemon would move it: the lock below makes
    // the new folder, and the daemon would then leave the old one where it is.
    if (!env.GREMLIN_HOME && !migrated) {
      await migrateDefaultHome(home);
      migrated = true;
    }
    const lock = await takeLockWithin(home, byCaller ? deadline : undefined, opts.signal);
    if (lock) {
      // The lock stays with the started daemon, which removes it when it stops; it goes back only if nothing started.
      let started = false;
      try {
        // Another launcher may have finished its start between our read and the lock.
        const again = await liveInfo(infoPath, opts);
        if (again) return { info: again, started: false };
        opts.note?.(`gremlin: no daemon is running, starting one (${infoPath})`);
        const info = await startDaemon(infoPath, env, opts.command ?? ownDaemonCommand(), timeoutMs, opts.deadline, (pid) => lock.setHolder(pid), opts.signal);
        started = true;
        return { info, started: true };
      } finally {
        if (!started) await lock.release();
      }
    }
    // Another launcher (a CLI or the app) is starting the daemon: wait for its daemon.json.
    if (Date.now() > deadline) throw byCaller ? new DaemonWaitTimeout() : new DaemonStartError("daemon_start_timeout", { file: infoPath });
    await sleep(Math.min(POLL_MS, Math.max(1, deadline - Date.now())));
  }
}

/**
 * The start lock, the wait bounded by the command's --timeout and Ctrl+C (REL-241, codex round 1): its check of a live
 * holder may take a while (`ps`). A lock taken once the wait is over goes back at once; nothing is started under it.
 */
export async function takeLockWithin(home: string, deadline: number | undefined, signal: AbortSignal | undefined): Promise<StartLock | null> {
  if (signal?.aborted) throw new DaemonWaitInterrupted();
  if (deadline === undefined && !signal) return takeStartLock(home);
  // Stops the holder check's `ps` when the wait ends (codex round 2): the CLI's process ends with it.
  const stop = new AbortController();
  const taking = takeStartLock(home, process.pid, stop.signal);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const ended = new Promise<"timeout" | "interrupted">((resolveEnd) => {
    if (deadline !== undefined) timer = setTimeout(() => resolveEnd("timeout"), Math.max(0, deadline - Date.now()));
    if (signal) {
      onAbort = () => resolveEnd("interrupted");
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
  try {
    const first = await Promise.race([taking, ended]);
    if (first === "timeout" || first === "interrupted") {
      stop.abort();
      void taking.then((late) => late?.release()).catch(() => {});
      throw first === "timeout" ? new DaemonWaitTimeout() : new DaemonWaitInterrupted();
    }
    if (signal?.aborted || (deadline !== undefined && Date.now() >= deadline)) {
      await first?.release();
      throw signal?.aborted ? new DaemonWaitInterrupted() : new DaemonWaitTimeout();
    }
    return first;
  } finally {
    clearTimeout(timer);
    if (onAbort) signal?.removeEventListener("abort", onAbort);
  }
}

async function migrateDefaultHome(home: string): Promise<void> {
  let blocked: string | null;
  try {
    blocked = await migrateBeforeLock(home);
  } catch (err) {
    throw new DaemonStartError("daemon_start_failed", { detail: err instanceof Error ? err.message : String(err) });
  }
  if (blocked) throw new DaemonStartError("daemon_start_failed", { detail: blocked });
}

/**
 * The live record of daemon.json, or null. The probe of its port takes at most what is left of the command's --timeout and
 * ends with Ctrl+C (REL-242): a cut probe says nothing about the daemon, so the wait is over then (`throwIfOver`).
 */
async function liveInfo(infoPath: string, opts: EnsureOptions): Promise<DaemonInfo | null> {
  let info: DaemonInfo | null;
  try {
    info = await readDaemonInfo(infoPath);
  } catch (err) {
    if (err instanceof InvalidDaemonInfo) throw new DaemonStartError("daemon_info_invalid", { file: infoPath });
    throw err;
  }
  const { deadline, signal } = opts;
  const probe = (): Promise<boolean> => {
    throwIfOver(deadline, signal);
    const left = deadline === undefined ? PROBE_MS : Math.min(PROBE_MS, Math.max(1, deadline - Date.now()));
    return (opts.portOpen ?? portOpen)(info!.port, left, signal);
  };
  if (info && (await isLive(info, probe))) return info;
  throwIfOver(deadline, signal);
  return null;
}

async function startDaemon(
  infoPath: string,
  env: NodeJS.ProcessEnv,
  command: DaemonCommand,
  timeoutMs: number,
  /** The command's --timeout as a `Date.now()` (REL-241): the wait ends then too, when it comes before `timeoutMs`. */
  callerDeadline: number | undefined,
  onSpawned: (pid: number) => Promise<void>,
  signal?: AbortSignal,
): Promise<DaemonInfo> {
  const home = dirname(infoPath);
  const logPath = join(home, HEADLESS_LOG);
  const port = await freePort();
  // The CLI's own GREMLIN_TOKEN (meant for daemon.json's daemon) goes to the new one, so the CLI can still use it.
  const token = env.GREMLIN_TOKEN || randomBytes(32).toString("hex");
  // Right before the start (REL-242): a command that is over starts no daemon.
  throwIfOver(callerDeadline, signal);
  const origins = env.GREMLIN_ALLOWED_ORIGINS?.trim() ? env.GREMLIN_ALLOWED_ORIGINS : (command.origins ?? [APP_ORIGIN]).join(",");
  // Output to a file, not a pipe: the daemon outlives the CLI, and a write to a pipe nobody reads would fail.
  const logFd = openSync(logPath, "w", 0o600);
  let child: ChildProcess;
  try {
    child = spawn(command.file, command.args, {
      env: { ...env, GREMLIN_TOKEN: token, GREMLIN_PORT: String(port), GREMLIN_ALLOWED_ORIGINS: origins, [IDLE_EXIT_ENV]: env[IDLE_EXIT_ENV] || String(HEADLESS_IDLE_MS) },
      // Its own process group: Ctrl+C in the CLI's terminal does not reach it.
      detached: true,
      windowsHide: true,
      stdio: ["ignore", logFd, logFd],
      // Not the folder the CLI ran in, which may go away while the daemon runs.
      cwd: home,
    });
  } catch (err) {
    throw new DaemonStartError("daemon_start_failed", { detail: err instanceof Error ? err.message : String(err) });
  } finally {
    closeSync(logFd);
  }
  let failure: DaemonStartError | null = null;
  const exited = new Promise<void>((resolveExit) => {
    child.once("error", (err) => {
      failure ??= new DaemonStartError("daemon_start_failed", { detail: err.message });
      resolveExit();
    });
    child.once("exit", (code, signal) => {
      failure ??= new DaemonStartError("daemon_exited", { code: signal ?? String(code), log: logPath });
      resolveExit();
    });
  });
  // The lock now names the daemon: a CLI killed from here on leaves it held while the daemon starts.
  if (child.pid !== undefined) await onSpawned(child.pid);
  const own = Date.now() + timeoutMs;
  const byCaller = callerDeadline !== undefined && callerDeadline < own;
  const deadline = byCaller ? callerDeadline! : own;
  /** Stopped before the lock goes, so no second daemon starts while this one is still up. */
  const stopChild = async (graceMs: number): Promise<void> => {
    const asked = child.pid === undefined || (await platform.stopDaemon({ pid: child.pid, token, child }));
    if (!asked) child.kill("SIGKILL");
    const timer = setTimeout(() => child.kill("SIGKILL"), graceMs);
    await exited;
    clearTimeout(timer);
  };
  try {
    for (;;) {
      if (failure) throw failure;
      let info: DaemonInfo | null = null;
      try {
        info = await readDaemonInfo(infoPath);
      } catch {
        // Written by a temp file and a rename: a broken one is someone else's, retry.
      }
      if (info && info.pid === child.pid && info.token === token) {
        child.unref();
        return info;
      }
      // Ctrl+C or the command's --timeout (REL-241) before the daemon published: it is stopped as on the start timeout,
      // only with less patience (codex round 1): left alone, a daemon that never gets ready would hold the lock with no
      // one to reap it, its idle timer starts only after publication.
      if (signal?.aborted) {
        await stopChild(EARLY_STOP_MS);
        throw new DaemonWaitInterrupted();
      }
      if (Date.now() > deadline && byCaller) {
        await stopChild(EARLY_STOP_MS);
        throw new DaemonWaitTimeout();
      }
      if (Date.now() > deadline) {
        await stopChild(STOP_TIMEOUT_MS);
        throw new DaemonStartError("daemon_start_timeout", { file: infoPath, log: logPath });
      }
      await sleep(Math.min(POLL_MS, Math.max(1, deadline - Date.now())));
    }
  } catch (err) {
    // An early exit or a timeout: the daemon's last words help.
    if (err instanceof DaemonStartError && err.code !== "daemon_start_failed") err.params.tail = logTail(logPath);
    throw err;
  }
}

function logTail(path: string, lines = 10): string {
  try {
    return readFileSync(path, "utf8").trimEnd().split("\n").slice(-lines).join("\n");
  } catch {
    return "";
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
