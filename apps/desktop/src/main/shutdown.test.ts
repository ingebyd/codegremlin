// @vitest-environment node
// DES-150: the quit waits for every cleanup step, the browser's snapshots included, even when the others are done at once.
import { describe, expect, test, vi } from "vitest";
import { runShutdown } from "./shutdown";

describe("runShutdown", () => {
  test("stops what runs and settles only after the snapshot cleanup", async () => {
    let finishPrune!: () => void;
    const prune = vi.fn(() => new Promise<void>((r) => (finishPrune = r)));
    const stopUpdater = vi.fn();
    let done = false;
    const p = runShutdown({ stop: [stopUpdater, undefined], wait: [async () => {}, async () => {}, prune] }).then(() => (done = true));
    expect(stopUpdater).toHaveBeenCalled();
    await new Promise((r) => setTimeout(r, 10));
    expect(prune).toHaveBeenCalled();
    expect(done).toBe(false);
    finishPrune();
    await p;
    expect(done).toBe(true);
  });

  test("a failed step does not stop the others or the quit", async () => {
    const prune = vi.fn(async () => {});
    await runShutdown({ stop: [], wait: [() => Promise.reject(new Error("daemon")), () => { throw new Error("sync"); }, prune] });
    expect(prune).toHaveBeenCalled();
  });
});
