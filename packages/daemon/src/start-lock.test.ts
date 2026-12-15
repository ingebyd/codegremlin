// REL-240: a lock whose holder died and whose pid went to a process started later is stale, so a reused pid does not
// block every start. Real processes and a real lock file in a temporary GREMLIN_HOME.
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { START_LOCK, claimDaemonLock, held, lockDisk, processStartedAt, takeStartLock } from "./start-lock.ts";

setDefaultTimeout(20_000);

let home: string;
let child: ChildProcess | undefined;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "start-lock-"));
});
const { link } = lockDisk;
afterEach(async () => {
  lockDisk.link = link;
  child?.kill("SIGKILL");
  child = undefined;
  await rm(home, { recursive: true, force: true });
});

/** A live process that is neither this one nor its parent: what a reused pid points at. */
function liveOther(): number {
  child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
  return child.pid!;
}

/** Writes the lock naming `pid`, dated `agoMs` back. */
async function lockFor(pid: number, agoMs: number) {
  const path = join(home, START_LOCK);
  await writeFile(path, String(pid));
  const at = (Date.now() - agoMs) / 1000;
  await utimes(path, at, at);
}

test("processStartedAt: this process started before now, to the second; a missing pid is null", async () => {
  const started = await processStartedAt(process.pid);
  expect(started).not.toBeNull();
  expect(started!).toBeLessThanOrEqual(Date.now());
  expect(started!).toBeGreaterThan(Date.now() - 24 * 3600 * 1000 * 30);
  expect(await processStartedAt(2 ** 22 + 12345)).toBeNull();
});

test("a lock written before its live holder started (a reused pid) is stale: the launcher takes it", async () => {
  const pid = liveOther();
  await lockFor(pid, 10_000);
  const lock = await takeStartLock(home, process.pid);
  expect(lock).not.toBeNull();
  await lock!.release();
});

test("a lock written after its live holder started is held: no launcher, no daemon takes it", async () => {
  const pid = liveOther();
  await new Promise((r) => setTimeout(r, 1100));
  await lockFor(pid, 0);
  expect(await takeStartLock(home, process.pid)).toBeNull();
  expect(await claimDaemonLock(home, process.pid, 1)).toEqual({ ok: false, holder: pid });
});

test("the daemon's claim takes a lock left by a crashed holder whose pid is reused", async () => {
  const pid = liveOther();
  await lockFor(pid, 10_000);
  const claim = await claimDaemonLock(home, process.pid, 1);
  expect(claim.ok).toBe(true);
  if (claim.ok) await claim.release();
});

// WIN-254: a drive without hard links (FAT, exFAT). The errors are those of macOS and of libuv on Windows.
const noLinks = (code: string) => {
  lockDisk.link = () => Promise.reject(Object.assign(new Error(code), { code }));
};

test("a drive without hard links: the lock is taken, handed to the daemon, claimed and given back (WIN-254)", async () => {
  for (const code of ["ENOTSUP", "EISDIR", "EPERM"]) {
    noLinks(code);
    const lock = await takeStartLock(home, process.pid);
    expect(await readFile(join(home, START_LOCK), "utf8")).toBe(String(process.pid));
    expect(await takeStartLock(home, 4242)).toBeNull();
    const pid = liveOther();
    await lock!.setHolder(pid);
    const claim = await claimDaemonLock(home, pid, 1);
    expect(claim.ok).toBe(true);
    if (claim.ok) await claim.release();
    child?.kill("SIGKILL");
    expect(await readdir(home)).toEqual([]);
  }
});

test("a drive without hard links: of many launchers at once one wins, also over a stale lock (WIN-254)", async () => {
  noLinks("ENOTSUP");
  for (let round = 0; round < 20; round++) {
    if (round % 2) await lockFor(2 ** 22 + 12345, 10_000);
    const locks = await Promise.all(Array.from({ length: 12 }, () => takeStartLock(home, process.pid)));
    const won = locks.filter((x) => x !== null);
    // Over a stale one all may give way to each other; each tries again then.
    expect(won.length).toBeLessThanOrEqual(1);
    if (round % 2 === 0) expect(won.length).toBe(1);
    await rm(join(home, START_LOCK), { force: true });
  }
  // Windows tells when a process started through PowerShell, slowly.
}, 120_000);

test("an empty lock just made is being written: nobody takes it; left by a dead process it is taken (WIN-254)", async () => {
  noLinks("ENOTSUP");
  const path = join(home, START_LOCK);
  await writeFile(path, "");
  expect(await takeStartLock(home, process.pid)).toBeNull();
  const claim = claimDaemonLock(home, process.pid, 1);
  await new Promise((r) => setTimeout(r, 60));
  const pid = liveOther();
  await writeFile(path, String(pid));
  expect(await claim).toEqual({ ok: false, holder: pid });
  // Read empty, and written before the next look at it: not stale either. Garbage is.
  expect(await held(path, 0)).toBe(true);
  await writeFile(path, "garbage");
  expect(await held(path, 0)).toBe(false);
  await writeFile(path, "");
  const old = (Date.now() - 10_000) / 1000;
  await utimes(path, old, old);
  expect(await takeStartLock(home, process.pid)).not.toBeNull();
});

test("a time of the write rounded down to two seconds (FAT) does not make a live holder's lock stale (WIN-254)", async () => {
  // A holder that started in an odd second, whose write is then dated a second before its start.
  while (Math.floor(Date.now() / 1000) % 2 === 0) await new Promise((r) => setTimeout(r, 20));
  const pid = liveOther();
  const rounded = Math.floor(Date.now() / 2000) * 2;
  const started = (await processStartedAt(pid))!;
  const path = join(home, START_LOCK);
  await writeFile(path, String(pid));
  expect(rounded * 1000).toBeLessThan(started);
  await utimes(path, rounded, rounded);
  expect(await takeStartLock(home, process.pid)).toBeNull();
});

test("a lock just being removed (Windows denies it for a moment): tried again, and still published whole (WIN-254)", async () => {
  let denied = 2;
  lockDisk.link = (from, to) => (denied-- > 0 ? Promise.reject(Object.assign(new Error("EPERM"), { code: "EPERM" })) : link(from, to));
  const lock = await takeStartLock(home, process.pid);
  expect(denied).toBe(-1);
  expect(lock).not.toBeNull();
});

test("a drive without hard links: a lock is taken only once nobody is about to remove it (WIN-254)", async () => {
  noLinks("ENOTSUP");
  const pid = liveOther();
  const path = join(home, START_LOCK);
  // Another launcher judged the file while it was empty, and is about to remove it.
  await writeFile(join(home, `${START_LOCK}.takeover`), "1");
  let done = false;
  const taking = takeStartLock(home, process.pid).finally(() => (done = true));
  while ((await readFile(path, "utf8").catch(() => "")) !== String(process.pid)) await new Promise((r) => setTimeout(r, 5));
  await new Promise((r) => setTimeout(r, 100));
  expect(done).toBe(false);
  await rm(path);
  await writeFile(path, String(pid));
  await rm(join(home, `${START_LOCK}.takeover`));
  expect(await taking).toBeNull();
});
