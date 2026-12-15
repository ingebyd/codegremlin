// One-time move of the data folder after the rename to Code Gremlin (GUI-018): the old default
// folder `~/.coding-agent` becomes `~/.code-gremlin`. Runs only for the default folder, never for
// an explicit GREMLIN_HOME.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { rename, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { DAEMON_INFO_FILE, processAlive, readDaemonInfo } from "./daemon-info.ts";
import { platform } from "./platform/index.ts";

/** Data folder of the app before the rename. */
export function legacyHome(): string {
  return join(homedir(), ".coding-agent");
}

export type HomeMigration =
  /** The old folder was renamed to the new one. */
  | { result: "moved"; from: string; to: string }
  /** No old folder: nothing to do. */
  | { result: "no-legacy"; from: string; to: string }
  /** Both folders exist: neither is touched. */
  | { result: "both-exist"; from: string; to: string }
  /** A daemon of the old version still runs from the old folder: neither is touched. */
  | { result: "legacy-daemon-running"; from: string; to: string; pid: number };

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }
}

/**
 * Whether the process with this pid looks like a daemon: its command line runs an `index.ts` (the
 * runtime may be any binary: the old app let AGENT_BUN replace `bun`). After an unclean exit the pid
 * in a stale daemon.json may belong to an unrelated process by now. When `ps` cannot say, the
 * process counts as a daemon: refusing to move is the safe side.
 */
export function looksLikeDaemon(pid: number): boolean {
  const ps = spawnSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" });
  if (ps.error || (ps.status !== 0 && ps.status !== 1)) return true;
  const command = ps.stdout.trim();
  if (!command) return false;
  return /index\.ts\b/.test(command);
}

/** The pid in `<dir>/daemon.json` when a daemon still runs with it, else null (a stale or broken file counts as none). */
async function liveDaemonPid(dir: string): Promise<number | null> {
  try {
    const info = await readDaemonInfo(join(dir, DAEMON_INFO_FILE));
    return info && info.pid !== process.pid && processAlive(info.pid) && looksLikeDaemon(info.pid) ? info.pid : null;
  } catch {
    return null;
  }
}

/**
 * Moves `from` to `to` in one `rename` when `from` exists and `to` does not. Anything else
 * leaves both folders as they are and says why. Never copies: the move is atomic or does not happen.
 */
export async function migrateHome(from: string, to: string): Promise<HomeMigration> {
  if (!(await exists(from))) return { result: "no-legacy", from, to };
  if (await exists(to)) return { result: "both-exist", from, to };
  const pid = await liveDaemonPid(from);
  if (pid !== null) return { result: "legacy-daemon-running", from, to, pid };
  try {
    await rename(from, to);
  } catch (err) {
    // Created by someone else between the check and the rename: both exist now.
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EEXIST" || code === "ENOTEMPTY") return { result: "both-exist", from, to };
    throw err;
  }
  return { result: "moved", from, to };
}

/** One log line for the outcome. */
export function describeMigration(m: HomeMigration): string {
  switch (m.result) {
    case "moved":
      return `moved the data folder ${m.from} to ${m.to}`;
    case "no-legacy":
      return `no data folder of the old version at ${m.from}: nothing to move`;
    case "both-exist":
      return `both ${m.from} and ${m.to} exist: using ${m.to}, the old folder is left as it is`;
    case "legacy-daemon-running":
      return `a daemon of the old version (pid ${m.pid}) still runs from ${m.from}: stop it, then start again to move the data to ${m.to}`;
  }
}

/**
 * The move before a launcher (the CLI, the app) makes the default folder for its lock (CLI-234): the daemon would move
 * the old folder itself, but by then the new one exists and the old data would stay behind. Another launcher that moved
 * it a moment ago is no error. Returns the line to show when a daemon of the old version blocks the move, else null.
 */
export async function migrateBeforeLock(home: string): Promise<string | null> {
  if (!platform.legacyData) return null;
  try {
    const migration = await migrateHome(legacyHome(), home);
    return migration.result === "legacy-daemon-running" ? describeMigration(migration) : null;
  } catch (err) {
    if (existsSync(home) && !existsSync(legacyHome())) return null;
    throw err;
  }
}
