import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import * as fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Lookups of paths with this marker stall until the test releases them, so the order in which
// lock keys resolve is set by the test instead of by the thread pool.
const STALL = "stalled-lookup";
const original = { ...fsp };
const stalled: { path: string; release: () => void }[] = [];
mock.module("node:fs/promises", () => ({
  ...original,
  realpath: async (path: string) => {
    const real = await original.realpath(path);
    if (path.toLowerCase().includes(STALL)) {
      const turn = Promise.withResolvers<void>();
      stalled.push({ path, release: turn.resolve });
      await turn.promise;
    }
    return real;
  },
}));
afterAll(() => {
  mock.module("node:fs/promises", () => original);
});
const { withFileLock } = await import("./common.ts");

let cwd: string;

beforeEach(async () => {
  cwd = await fsp.mkdtemp(join(tmpdir(), "lock-test-"));
  stalled.length = 0;
});

afterEach(async () => {
  for (const s of stalled) s.release();
  await fsp.rm(cwd, { recursive: true, force: true });
});

/** Resolves once the lookup of `path` has started and is stalled. */
async function stalledLookup(path: string): Promise<{ release: () => void }> {
  for (;;) {
    const found = stalled.find((s) => s.path === path);
    if (found) return found;
    await new Promise((r) => setImmediate(r));
  }
}

/** Runs every pending microtask, so a released lookup has finished taking its place in the queue. */
function settle(): Promise<void> {
  return new Promise((r) => setImmediate(r));
}

test("a later call whose key resolves first never overlaps an earlier holder of the file", async () => {
  await fsp.writeFile(join(cwd, "f.txt"), "f");
  const alias = join(cwd, `${STALL}.txt`);
  await fsp.symlink(join(cwd, "f.txt"), alias);
  const order: string[] = [];
  const gate = Promise.withResolvers<void>();
  // The symlink is named first, but its lookup stalls, so the target's call takes the lock.
  const viaAlias = withFileLock(alias, async () => void order.push("alias"));
  const lookup = await stalledLookup(alias);
  const entered = Promise.withResolvers<void>();
  const viaTarget = withFileLock(join(cwd, "f.txt"), async () => {
    order.push("target");
    entered.resolve();
    await gate.promise;
    order.push("target done");
  });
  await entered.promise;
  lookup.release();
  await settle();
  // The alias call has its key now and waits for the holder instead of running beside it.
  expect(order).toEqual(["target"]);
  gate.resolve();
  await Promise.all([viaAlias, viaTarget]);
  expect(order).toEqual(["target", "target done", "alias"]);
});

test("calls with one spelling queue in the order they were made, even if later lookups finish first", async () => {
  const path = join(cwd, `${STALL}.txt`);
  await fsp.writeFile(path, "x");
  const order: number[] = [];
  const first = withFileLock(path, async () => void order.push(1));
  const firstLookup = await stalledLookup(path);
  const second = withFileLock(path, async () => void order.push(2));
  // The second lookup of the same spelling stalls too; release it first.
  while (stalled.length < 2) await settle();
  stalled[1]!.release();
  await settle();
  expect(order).toEqual([]);
  firstLookup.release();
  await Promise.all([first, second]);
  expect(order).toEqual([1, 2]);
});

test("a stalled lookup does not hold up locks of other files", async () => {
  const slow = join(cwd, `${STALL}.txt`);
  await fsp.writeFile(slow, "x");
  const stuck = withFileLock(slow, async () => "slow");
  const lookup = await stalledLookup(slow);
  expect(await withFileLock(join(cwd, "other.txt"), async () => "other")).toBe("other");
  lookup.release();
  expect(await stuck).toBe("slow");
});

test("a file being created shares its lock with later calls and other spellings", async () => {
  const path = join(cwd, `${STALL}.txt`);
  const order: string[] = [];
  const created = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  // The file does not exist yet; the first holder creates it.
  const first = withFileLock(path, async () => {
    await fsp.writeFile(path, "x");
    order.push("first");
    created.resolve();
    await gate.promise;
    order.push("first done");
  });
  await created.promise;
  const others = [
    withFileLock(path, async () => void order.push("same spelling")),
    // Same case, so it names this file on a case-sensitive volume too.
    withFileLock(`${cwd}/./${STALL}.txt`, async () => void order.push("other spelling")),
  ];
  // Both lookups find the created file; once they have their keys, both must wait for the holder.
  while (stalled.length < 2) await settle();
  for (const s of stalled) s.release();
  await settle();
  expect(order).toEqual(["first"]);
  gate.resolve();
  await Promise.all([first, ...others]);
  expect(order.slice(0, 2)).toEqual(["first", "first done"]);
  expect(order.slice(2).sort()).toEqual(["other spelling", "same spelling"]);
});

test("a waiter that stops leaves the lock queued: the next writer still waits for the holder", async () => {
  const path = join(cwd, "held.txt");
  await fsp.writeFile(path, "x");
  const order: string[] = [];
  const gate = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const holder = withFileLock(path, async () => {
    order.push("holder");
    started.resolve();
    await gate.promise;
    order.push("holder done");
  });
  await started.promise;
  const stop = new AbortController();
  const waiter = withFileLock(path, async () => void order.push("stopped waiter ran"), stop.signal);
  await Bun.sleep(30);
  stop.abort();
  await expect(waiter).rejects.toThrow("Aborted");
  const next = withFileLock(path, async () => void order.push("next"));
  await Bun.sleep(30);
  expect(order).toEqual(["holder"]);
  gate.resolve();
  await Promise.all([holder, next]);
  expect(order[1]).toBe("holder done");
  expect(order).toContain("next");
});
