import { realpath, stat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import type { AgentToolResult } from "@mariozechner/pi-agent-core";
import { platform, type ProcessJob } from "../platform/index.ts";

/** Default cap for tool output that goes back to the model (SPEC 6.4). */
export const MAX_OUTPUT_BYTES = 30 * 1024;

export interface ToolOptions {
  /** Working directory of the session. Relative paths resolve against it. */
  cwd: string;
  /** Whether the model has `edit` now (false in the `write` edit mode); absent: it has. */
  canEdit?: () => boolean;
  /**
   * A chat session (POLISH-222): paths are full only, absolute or starting with `~` (`cwd`, the user's home folder);
   * a relative path is an error the model reads. `bash` runs in `cwd`.
   */
  fullPaths?: boolean;
  /**
   * Takes over what a finished `bash` command left running, where the system keeps it together (Windows, WIN-247): its
   * session ends it. Absent: it ends with the command.
   */
  keepJob?: (job: ProcessJob) => void;
}

/**
 * Relative paths are joined to `cwd`; absolute paths are used as is. Not `path.resolve`: it folds
 * `link/..` by text, while the filesystem (and `bash` in the same folder) follows the link first. On Windows also the
 * other forms of a path, such as `/c/x` (platform/windows-paths.ts).
 */
export function resolvePath(cwd: string, path: string): string {
  return platform.paths.resolve(cwd, path);
}

/**
 * A full path of a chat (POLISH-222): absolute as is, `~` and `~/...` in `home`. Anything else throws, with a text the
 * model reads: a chat has no folder a relative path could mean.
 */
export function fullPath(home: string, path: string): string {
  if (path === "~") return home;
  // One string, not `resolvePath(home, rest)`: the rest of `~//x` would pass for an absolute path.
  if (platform.paths.slashes(path).startsWith("~/")) return resolvePath(home, `${home.replace(/\/+$/, "")}/${path.slice(2)}`);
  if (platform.paths.isFull(path)) return resolvePath(home, path);
  throw new Error(`Use a full path: "${path}" is relative, and a chat has no working folder. Give an absolute path (${platform.paths.example}) or one that starts with ~ (the home folder).`);
}

/** The end of a file tool's description in a chat (POLISH-222): its paths are full ones. */
export function fullPathsNote(opts: Pick<ToolOptions, "fullPaths">): string {
  return opts.fullPaths ? " The path is full: absolute or starting with ~ (the home folder)." : "";
}

/** The path a file tool works on: a full one in a chat (`fullPaths`), else relative to the session's folder. Throws for a path that names no plain file (Windows). */
export function toolPath(opts: Pick<ToolOptions, "cwd" | "fullPaths">, path: string): string {
  const abs = opts.fullPaths ? fullPath(opts.cwd, path) : resolvePath(opts.cwd, path);
  const why = platform.paths.unusable(abs);
  if (why) throw new Error(`Cannot use the path "${path}" on this system: ${why}. Use another path.`);
  return abs;
}

/** `stat` of the file a tool works on; null when there is none. Throws with the reason when the system keeps it away. */
export async function statFile(abs: string, shown: string) {
  return await stat(abs).catch((err) => {
    explainFileError(err, shown);
    return null;
  });
}

/** Throws a text the model can act on when the system knows why a read or write failed (a file another program holds). */
export function explainFileError(err: unknown, shown: string): void {
  const why = platform.fileProblem(err, shown);
  if (why) throw new Error(why);
}

/** Runs a read or write of a file: its failure in words (`explainFileError`), else as it is. */
export async function fileOp<T>(shown: string, op: () => Promise<T>): Promise<T> {
  try {
    return await op();
  } catch (err) {
    explainFileError(err, shown);
    throw err;
  }
}

/** Throws when the run was stopped: pi still calls the remaining tools of a batch after an abort. */
export function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new Error("Aborted: the session was stopped");
}

const fileLocks = new Map<string, Promise<unknown>>();

/**
 * Lock key of a file: its real path, so a symlink and its target share one lock. A file that does
 * not exist yet uses the real path of its folder plus its name, which is the key it will have once
 * created. Lowercase, so case variants of a name on a case-insensitive volume (macOS default) share
 * it too; on a case-sensitive volume that only serializes a few more calls.
 */
async function lockKey(path: string): Promise<string> {
  const real = await realpath(path).catch(() => null);
  if (real) return real.toLowerCase();
  const dir = await realpath(dirname(path)).catch(() => null);
  return (dir ? join(dir, basename(path)) : resolve(path)).toLowerCase();
}

/**
 * Calls that spell the path the same way take their place in the file's queue in the order they
 * were made: each waits until the previous call with that spelling has taken its own. Keys resolve
 * in parallel otherwise, so a slow or stalled lookup delays only calls with the same spelling (which
 * would stall on the same lookup anyway). Calls that reach one file by different spellings (a
 * symlink, another case) still never overlap, but their order is not guaranteed: within a session
 * tools run one at a time, and between sessions the order carries no meaning.
 */
const spellingTurns = new Map<string, Promise<unknown>>();

/**
 * Run `fn` while holding a lock on the file at `path`, shared by every session in this process.
 * Calls for the same file run one after another; other files are not blocked.
 */
export async function withFileLock<T>(path: string, fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  const key = lockKey(path);
  // A stop while waiting for the lock ends the wait (MCP-050: a stopped script must not wait for another
  // session's lock). `fn` still gets its turn then and must check the abort first; once it runs, it is waited for.
  let started = false;
  const guarded = () => {
    started = true;
    return fn();
  };
  // Chained synchronously, so calls with one spelling queue in the order they were made.
  const queued = (spellingTurns.get(path) ?? Promise.resolve()).then(async () => {
    const k = await key;
    const previous = fileLocks.get(k) ?? Promise.resolve();
    const run = previous.then(guarded, guarded);
    const tail = run.catch(() => undefined);
    fileLocks.set(k, tail);
    // The entry goes once this turn has really ended: a caller that stopped waiting leaves it queued, so a
    // later writer still waits for the one holding the lock now.
    void tail.then(() => {
      if (fileLocks.get(k) === tail) fileLocks.delete(k);
    });
    return { k, run };
  });
  const turn = queued.catch(() => undefined);
  spellingTurns.set(path, turn);
  const { run } = await queued.finally(() => {
    if (spellingTurns.get(path) === turn) spellingTurns.delete(path);
  });
  if (!signal || started) return await run;
  return await new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      if (!started) reject(new Error("Aborted: the session was stopped"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
    run.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

export function textResult<T>(text: string, details: T): AgentToolResult<T> {
  return { content: [{ type: "text", text }], details };
}

/** The head of `text` that fits in `maxBytes` of UTF-8, never splitting a character. */
export function truncateUtf8(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  let end = maxBytes;
  // Back off continuation bytes so the cut lands on a character boundary.
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--;
  return buf.subarray(0, end).toString("utf8");
}

/** The tail of `text` that fits in `maxBytes` of UTF-8, never splitting a character. */
export function tailUtf8(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  let start = buf.length - maxBytes;
  while (start < buf.length && (buf[start]! & 0xc0) === 0x80) start++;
  return buf.subarray(start).toString("utf8");
}

export function formatBytes(bytes: number): string {
  return bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`;
}
