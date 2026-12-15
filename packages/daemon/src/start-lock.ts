// The daemon lock (CLI-234): `GREMLIN_HOME/daemon-start.lock` holds the pid of the daemon of that folder, or of the
// launcher starting one: the CLI (cli-daemon.ts) or the app (apps/desktop/src/main/daemon.ts, through
// @code-gremlin/client/node). One daemon at a time (docs/prd/cli.md, Decisions):
//   - a launcher that finds no live daemon.json takes the lock, looks at daemon.json again, starts the daemon and hands
//     the lock to it (`setHolder`); it gives the lock back only when the start failed;
//   - the daemon claims the lock as it starts (`claimDaemonLock`): it takes it from its launcher (its parent), or takes a
//     free or stale one, and refuses to run while another live process holds it; it removes the lock at the very end of
//     its shutdown, after its last save, so no new daemon starts while it drains.
// The file is published whole (written aside, then linked or renamed into place), so it is never seen half written. A drive
// without hard links (FAT, exFAT; WIN-254) has no such step: there the file is made under its own name, which only one
// process can do, and an empty one younger than `WRITING_MS` is a lock being written, not a stale one.
// A lock is stale when it names no live process, was written before this boot (a pid reused after a restart), or names
// a process that started after the lock was written (REL-240: its holder died and the pid went to another process; every
// holder writes or is handed the lock only once it runs, so its start is never later than the write).
// Node APIs only: Electron main uses it too.
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { link, open, readFile, stat, unlink, writeFile } from "node:fs/promises";
import { uptime } from "node:os";
import { dirname, join } from "node:path";
import { platform } from "./platform/index.ts";
import { whileHeld } from "./platform/windows-files.ts";

export const START_LOCK = "daemon-start.lock";
/** Held for a moment while one process removes a stale lock, so two never remove each other's fresh one. */
const TAKEOVER = `${START_LOCK}.takeover`;
/** A takeover mark older than this was left by a process that died in those few milliseconds. */
const TAKEOVER_STALE_MS = 5000;
/** An empty lock older than this was left by a process that died between making and writing it. */
const WRITING_MS = 5000;
/** FAT keeps the time of a write in steps of two seconds, rounded down. */
const COARSE_MS = 2000;

/** Windows denies access to a file that is just being removed: asked again for so long. */
const LEAVING_MS = 300;

/** The call some drives do not have; tests take it away. */
export const lockDisk = { link };

export interface StartLock {
  /** Hands the lock to the daemon process being started (its pid), so it stays held if the launcher dies. */
  setHolder(pid: number): Promise<void>;
  /** Removes the lock if it still names this launcher or the daemon it handed it to (a start that failed). */
  release(): Promise<void>;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** `create`; in a folder the user may not write to (a wrong access list on Windows) once more after that is repaired. */
async function createFirst(home: string, path: string, text: string): Promise<boolean> {
  try {
    return await create(path, text);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "EPERM" && code !== "EACCES") throw err;
    await platform.regainFolder(home);
    return await create(path, text);
  }
}

/** The pid in the lock: null when there is no lock, 0 when it names no process. */
async function holderOf(path: string): Promise<number | null> {
  const text = await readFile(path, "utf8").catch(() => null);
  if (text === null) return null;
  const pid = Number(text.trim());
  return Number.isInteger(pid) && pid > 0 ? pid : 0;
}

/**
 * The pid the lock of `home` names: null when there is no lock, 0 when it names no process. Unlike the checks here it
 * throws when the lock cannot be read (REL-242): the app must not stop a daemon without knowing who holds the lock.
 */
export async function startLockHolder(home: string): Promise<number | null> {
  try {
    const pid = Number((await readFile(join(home, START_LOCK), "utf8")).trim());
    return Number.isInteger(pid) && pid > 0 ? pid : 0;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

/** Whether the lock's holder is a live process that took it during this boot, and was running when the lock was written. */
export async function held(path: string, holder: number, signal?: AbortSignal): Promise<boolean> {
  if (holder <= 0) return await beingWritten(path);
  if (!alive(holder)) return false;
  let written = await stat(path).then((s) => s.mtimeMs, () => 0);
  // Such a round time is a coarse clock's: the write was up to so much later, and its holder may have started in between.
  if (written > 0 && written % COARSE_MS === 0) written += COARSE_MS;
  if (written < Date.now() - uptime() * 1000) return false;
  // Started after the write: the pid is another process's now. Unknown: held, as before REL-240. A pid reused
  // within the same second as the write is not told apart (the start is known to the second).
  const started = await processStartedAt(holder, signal);
  return started === null || started <= written;
}

/** An empty lock just made where it cannot be published whole: its maker is about to write its pid. */
async function beingWritten(path: string): Promise<boolean> {
  const st = await stat(path).catch(() => null);
  if (st === null) return false;
  // Written since it was read empty: its holder is there now, and it must not be taken for what was read.
  if (st.size !== 0) return (await holderOf(path)) !== 0;
  if (Math.abs(Date.now() - st.mtimeMs) >= WRITING_MS) return false;
  // Where links work a lock is never seen empty by its maker's doing. Asked with names of its own: a link to a name that
  // is taken may fail for that alone.
  const probe = await aside(path, "").catch(() => null);
  if (probe === null) return true;
  const linked = await lockDisk.link(probe, `${probe}.2`).then(() => true, () => false);
  await unlink(probe).catch(() => {});
  if (!linked) return true;
  await unlink(`${probe}.2`).catch(() => {});
  return false;
}

/** When process `pid` started, in ms (whole seconds, rounded down); null when that cannot be told. */
export function processStartedAt(pid: number, signal?: AbortSignal): Promise<number | null> {
  return platform.processStartedAt(pid, signal);
}

/** A file with `text` next to `path`, under a name of its own. */
async function aside(path: string, text: string): Promise<string> {
  const tmp = `${path}.${randomUUID()}.tmp`;
  await writeFile(tmp, text, { mode: 0o600 });
  return tmp;
}

/** Creates `path` with `text` unless it exists: true when this call made it. */
async function create(path: string, text: string): Promise<boolean> {
  const tmp = await aside(path, text);
  try {
    await whileHeld(() => lockDisk.link(tmp, path), LEAVING_MS);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
    // Systems name a drive without links in different ways (ENOTSUP, EISDIR, EPERM): another reason fails below too.
    return await createUnlinked(path, text);
  } finally {
    await unlink(tmp).catch(() => {});
  }
}

/** `create` on a drive without hard links: of several processes one makes the file. */
async function createUnlinked(path: string, text: string): Promise<boolean> {
  let file;
  try {
    file = await whileHeld(() => open(path, "wx", 0o600), LEAVING_MS);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw err;
  }
  try {
    await file.writeFile(text);
  } catch (err) {
    await file.close().catch(() => {});
    await unlink(path).catch(() => {});
    throw err;
  }
  await file.close();
  if (path.endsWith(TAKEOVER)) return true;
  // Held up for so long that another took the empty file for a dead one's: the lock is theirs. Looked at under the takeover
  // mark: without it that other may have judged the file already and remove it after this look.
  const mark = join(dirname(path), TAKEOVER);
  while (!(await takeMark(mark))) await new Promise((r) => setTimeout(r, 20));
  try {
    return (await readFile(path, "utf8").catch(() => "")) === text;
  } finally {
    await unlink(mark).catch(() => {});
  }
}

/** Takes the takeover mark; one left by a dead process is removed, for the next try. */
async function takeMark(mark: string): Promise<boolean> {
  if (await create(mark, String(process.pid))) return true;
  const age = await stat(mark).then((s) => Date.now() - s.mtimeMs, () => 0);
  if (age > TAKEOVER_STALE_MS) await unlink(mark).catch(() => {});
  return false;
}

/**
 * Removes the lock if it is still the stale one: under the takeover mark, so of several processes only one looks
 * and removes at a time, and none removes a lock another has just made. false: someone else is at it, try again.
 */
async function removeStale(home: string, path: string, signal?: AbortSignal): Promise<boolean> {
  const mark = join(home, TAKEOVER);
  if (!(await takeMark(mark))) return false;
  try {
    const holder = await holderOf(path);
    if (holder !== null && !(await held(path, holder, signal))) await unlink(path).catch(() => {});
    return true;
  } finally {
    await unlink(mark).catch(() => {});
  }
}

/** Replaces the lock's content with `pid` in one step. */
async function replace(path: string, pid: number): Promise<void> {
  const tmp = await aside(path, String(pid));
  try {
    await platform.replaceFile(tmp, path);
  } catch (err) {
    await unlink(tmp).catch(() => {});
    throw err;
  }
}

/**
 * Takes the lock of `home` for a launcher (made if missing). null: a live process holds it (a daemon running or
 * draining, or another launcher starting one): wait for its daemon.json. A stale lock is taken over.
 */
export async function takeStartLock(home: string, pid: number = process.pid, signal?: AbortSignal): Promise<StartLock | null> {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const path = join(home, START_LOCK);
  for (let attempt = 0; attempt < 3; attempt++) {
    if (await createFirst(home, path, String(pid))) return ownLock(path, pid);
    const holder = await holderOf(path);
    if (holder === null) continue;
    // Stopped (the caller's --timeout or Ctrl+C): a holder not told apart counts as live, nothing is removed.
    if (await held(path, holder, signal)) return null;
    if (signal?.aborted) return null;
    if (!(await removeStale(home, path, signal))) return null;
  }
  return null;
}

function ownLock(path: string, pid: number): StartLock {
  let holder = pid;
  return {
    async setHolder(next: number): Promise<void> {
      if ((await holderOf(path)) !== holder) return;
      // Not written (an I/O error): the lock still names the holder before, and `release` still finds it (REL-242).
      await replace(path, next).then(() => (holder = next), () => {});
    },
    async release(): Promise<void> {
      if ((await holderOf(path)) === holder) await unlink(path).catch(() => {});
    },
  };
}

export type DaemonClaim =
  /** The daemon holds the lock now; `release` at the end of its shutdown. */
  | { ok: true; release(): Promise<void> }
  /** Another live process holds it: the pid. */
  | { ok: false; holder: number };

/**
 * The daemon's claim at start (`pid`, launched by `parent`): the lock that names it or its launcher becomes its own; a
 * missing or stale one is taken; one a live other process holds (another daemon, or a launcher starting one) is a
 * refusal. A daemon started by hand (`pnpm daemon`) claims it the same way.
 */
export async function claimDaemonLock(home: string, pid: number = process.pid, parent: number = process.ppid): Promise<DaemonClaim> {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const path = join(home, START_LOCK);
  const release = async () => {
    if ((await holderOf(path)) === pid) await unlink(path).catch(() => {});
  };
  for (let attempt = 0; attempt < 20; attempt++) {
    if (await create(path, String(pid))) return { ok: true, release };
    const holder = await holderOf(path);
    if (holder === null) continue;
    if (holder === pid || holder === parent) {
      if (holder === parent) await replace(path, pid);
      return { ok: true, release };
    }
    if (await held(path, holder)) {
      // Not written yet: a moment later it names its holder.
      if (holder === 0) {
        await new Promise((r) => setTimeout(r, 20));
        continue;
      }
      return { ok: false, holder };
    }
    if (!(await removeStale(home, path))) await new Promise((r) => setTimeout(r, 20));
  }
  return { ok: false, holder: (await holderOf(path)) ?? 0 };
}
