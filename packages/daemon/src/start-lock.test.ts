// REL-240: a lock whose holder died and whose pid went to a process started later is stale, so a reused pid does not
// block every start. Real processes and a real lock file in a temporary GREMLIN_HOME.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { START_LOCK, claimDaemonLock, processStartedAt, takeStartLock } from "./start-lock.ts";

let home: string;
let child: ChildProcess | undefined;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "start-lock-"));
});
afterEach(async () => {
  child?.kill("SIGKILL");
  child = undefined;
  await rm(home, { recursive: true, force: true });
});

/** A live process that is neither this one nor its parent: what a reused pid points at. */
function liveOther(): number {
  child = spawn("/bin/sleep", ["30"], { stdio: "ignore" });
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
