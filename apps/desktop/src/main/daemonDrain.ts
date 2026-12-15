// Before the app replaces an older attached daemon (CLI-234), it must know that nothing is in work there (REL-240): the
// session list does not show a `create` still being made (a CLI's worktree checkout), and a SIGTERM would cut it.
//
// - A daemon of protocol 56 or newer answers `drain`: in one step it checks that no turn, chip, subagent or compaction
//   runs and that no request is being handled, and then takes no request until the asking socket closes. The app keeps
//   that socket open until the old daemon has exited, then closes it (`release`); a daemon that did not exit takes work
//   again.
// - An older daemon has no such step. Its safe moment: its session list is idle, no process other than this app holds a
//   connection to its port (`foreignClients`, from `lsof`), and no git runs under it (`gitDescendants`, from `ps`), seen
//   twice a second apart. A CLI keeps its connection open while its `create` is being made and while its turn runs, so
//   a CLI with work under way is seen; a create whose CLI already left (an older CLI that gave up on its --timeout) is
//   git making a worktree, so its git process is seen. Not seen: the moments between two git commands of one create,
//   which the second look a second later is for. On Windows there is no such daemon (its first version has `drain`), and no
//   `lsof` or `ps`: both answer null there, "cannot tell", and the daemon is left alone.
import { execFile } from "node:child_process";
import { compareProtocol, supportsDrain } from "@code-gremlin/client";

export type DrainResult =
  /** Confirmed: the daemon takes no request until `release` (or its lease ends). */
  | { kind: "drained"; release(): void }
  /** Something is in work: nothing changed. */
  | { kind: "busy" }
  /** A daemon from before protocol 56: it has no `drain`. */
  | { kind: "unsupported" }
  /** No answer (refused, closed, timed out): not confirmed. */
  | { kind: "failed"; reason: string };

/** The parts of a WebSocket the drain uses (the global one of Node and Electron main). */
export interface DrainSocket {
  addEventListener(type: "open" | "message" | "error" | "close", listener: (ev: { data?: unknown }) => void): void;
  send(data: string): void;
  close(): void;
}

export interface DrainOptions {
  /** Makes the socket; default the global WebSocket. */
  connect?: (url: string) => DrainSocket;
  /** How long the whole exchange may take. Default 10 s. */
  timeoutMs?: number;
}

/**
 * Asks the daemon at `port` to drain (REL-240): hello with `token`, then `drain` if its `init` says protocol 56 or newer.
 * Never throws.
 */
export function drainDaemon(conn: { port: number; token: string }, opts: DrainOptions = {}): Promise<DrainResult> {
  return new Promise((resolve) => {
    let socket: DrainSocket;
    try {
      socket = (opts.connect ?? ((url) => new WebSocket(url) as unknown as DrainSocket))(`ws://127.0.0.1:${conn.port}`);
    } catch (err) {
      resolve({ kind: "failed", reason: err instanceof Error ? err.message : String(err) });
      return;
    }
    let settled = false;
    const close = () => {
      try {
        socket.close();
      } catch {
        // Already closed.
      }
    };
    const settle = (r: DrainResult, keepOpen = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (!keepOpen) close();
      resolve(r);
    };
    const timer = setTimeout(() => settle({ kind: "failed", reason: "timeout" }), opts.timeoutMs ?? 10_000);
    socket.addEventListener("open", () => socket.send(JSON.stringify({ t: "hello", token: conn.token })));
    socket.addEventListener("error", () => settle({ kind: "failed", reason: "socket error" }));
    socket.addEventListener("close", () => settle({ kind: "failed", reason: "closed" }));
    socket.addEventListener("message", (ev) => {
      let msg: { t?: unknown; protocolVersion?: unknown; reqId?: unknown; ok?: unknown; code?: unknown };
      try {
        msg = JSON.parse(String(ev.data)) as typeof msg;
      } catch {
        return;
      }
      if (msg.t === "init") {
        if (!supportsDrain(compareProtocol(msg.protocolVersion))) return settle({ kind: "unsupported" });
        socket.send(JSON.stringify({ t: "drain", reqId: "app-drain" }));
      } else if (msg.t === "drained" && msg.reqId === "app-drain") {
        if (msg.ok === true) settle({ kind: "drained", release: close }, true);
        else settle({ kind: "busy" });
      } else if (msg.t === "error") {
        settle({ kind: "failed", reason: String(msg.code) });
      }
    });
  });
}

/**
 * How many processes other than `own` hold a TCP connection to 127.0.0.1:`port` now, from `lsof`. Null when that cannot
 * be told (no lsof, an error): the caller then treats the daemon as in use.
 */
export async function foreignClients(port: number, own: readonly number[], run: (args: string[]) => Promise<string> = lsof): Promise<number | null> {
  let out: string;
  try {
    out = await run(["-nP", `-iTCP@127.0.0.1:${port}`, "-sTCP:ESTABLISHED", "-F", "pn"]);
  } catch {
    return null;
  }
  const pids = new Set<number>();
  let pid = 0;
  for (const line of out.split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    // A client's end: its own address, then the daemon's (`127.0.0.1:51000->127.0.0.1:<port>`).
    else if (line.startsWith("n") && line.endsWith(`->127.0.0.1:${port}`) && pid > 0 && !own.includes(pid)) pids.add(pid);
  }
  return pids.size;
}

/**
 * How many git processes run under process `pid` (its children and theirs) now, from `ps`; null when that cannot be told.
 * An older daemon makes a session's worktree with git (REL-240): while that runs it has a git child.
 */
export async function gitDescendants(pid: number, run: () => Promise<string> = psAll): Promise<number | null> {
  let out: string;
  try {
    out = await run();
  } catch {
    return null;
  }
  const children = new Map<number, { pid: number; comm: string }[]>();
  for (const line of out.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (!m) continue;
    const entry = { pid: Number(m[1]), comm: m[3]!.trim() };
    const list = children.get(Number(m[2])) ?? [];
    list.push(entry);
    children.set(Number(m[2]), list);
  }
  let count = 0;
  const seen = new Set<number>();
  const walk = (parent: number) => {
    for (const c of children.get(parent) ?? []) {
      if (seen.has(c.pid)) continue;
      seen.add(c.pid);
      const name = c.comm.split("/").pop() ?? "";
      if (name === "git" || name.startsWith("git-")) count++;
      walk(c.pid);
    }
  };
  walk(pid);
  return count;
}

function psAll(): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("/bin/ps", ["-A", "-o", "pid=,ppid=,comm="], { timeout: 5000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
  });
}

/** `lsof` with `args`: its output; exit 1 with no output is "nothing found". Rejects when it cannot tell. */
function lsof(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("/usr/sbin/lsof", args, { timeout: 5000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
      if (!err) return resolve(stdout);
      const code = (err as { code?: unknown }).code;
      if (code === 1 && !stdout.trim()) return resolve("");
      reject(err);
    });
  });
}
