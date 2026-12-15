// `GREMLIN_HOME/daemon.json`: where a running daemon listens and the token clients must send in `hello`.
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { platform } from "./platform/index.ts";
import { gremlinHome } from "./store.ts";

export interface DaemonInfo {
  port: number;
  pid: number;
  token: string;
  /** Epoch milliseconds. */
  startedAt: number;
  /**
   * The app version the daemon belongs to (CLI-234): the app restarts an older daemon once it is idle. Absent from
   * daemons before CLI-234.
   */
  version?: string;
}

export const DAEMON_INFO_FILE = "daemon.json";

export function daemonInfoPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(gremlinHome(env), DAEMON_INFO_FILE);
}

/** `GREMLIN_TOKEN` when set and not empty (Electron starts the daemon with a known token), else 32 random bytes as hex. */
export function daemonToken(env: NodeJS.ProcessEnv = process.env): string {
  return env.GREMLIN_TOKEN ? env.GREMLIN_TOKEN : randomBytes(32).toString("hex");
}

/**
 * Compares a client token with the daemon token in constant time. Both sides are hashed first,
 * so neither the content nor the length of the expected token leaks through timing.
 */
export function tokenMatches(given: unknown, expected: string): boolean {
  if (typeof given !== "string" || given === "") return false;
  const a = createHash("sha256").update(given).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

/** Writes the file atomically (temp file, fsync, rename), owner-only. Creates `GREMLIN_HOME` if needed. */
export async function writeDaemonInfo(path: string, info: DaemonInfo): Promise<void> {
  const dir = dirname(path);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tmp = join(dir, `.daemon-${randomUUID()}.tmp`);
  try {
    const { file: fh, open: told } = await platform.makePrivateFile(tmp, 0o600);
    if (told !== null) console.warn(told);
    try {
      await fh.writeFile(JSON.stringify(info, null, 2) + "\n", "utf8");
      await fh.sync();
    } finally {
      await fh.close();
    }
    await platform.replaceFile(tmp, path);
  } catch (err) {
    await unlink(tmp).catch(() => {});
    throw err;
  }
}

/** Parsed file, `null` when there is none. Throws `InvalidDaemonInfo` when it is not a daemon record. */
export async function readDaemonInfo(path: string): Promise<DaemonInfo | null> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new InvalidDaemonInfo(path);
  }
  const d = data as Partial<DaemonInfo> | null;
  if (
    !d ||
    typeof d !== "object" ||
    !Number.isInteger(d.port) ||
    d.port! < 1 ||
    d.port! > 65535 ||
    !Number.isInteger(d.pid) ||
    d.pid! < 1 ||
    typeof d.token !== "string" ||
    !d.token ||
    typeof d.startedAt !== "number"
  ) {
    throw new InvalidDaemonInfo(path);
  }
  return { port: d.port!, pid: d.pid!, token: d.token, startedAt: d.startedAt, ...(typeof d.version === "string" && d.version ? { version: d.version } : {}) };
}

export class InvalidDaemonInfo extends Error {
  constructor(readonly path: string) {
    super(`not a daemon record: ${path}`);
    this.name = "InvalidDaemonInfo";
  }
}

/**
 * Removes the file if it still belongs to this process (its pid is ours): a daemon started later
 * may have replaced it. A missing or unreadable file is left alone.
 */
export async function removeDaemonInfo(path: string, pid: number = process.pid): Promise<void> {
  let info: DaemonInfo | null;
  try {
    info = await readDaemonInfo(path);
  } catch {
    return;
  }
  if (info?.pid !== pid) return;
  await unlink(path).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== "ENOENT") throw err;
  });
}

/** Whether a process with this pid exists (`EPERM` means it does, owned by someone else). */
export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}
