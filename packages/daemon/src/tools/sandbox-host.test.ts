// The `script` sandbox in a Worker (MCP-050): the same outcomes as in process, host calls answered on
// the daemon's thread, the daemon's thread free while a script computes, and a stop that ends it at once.
import { describe, expect, test } from "bun:test";
import { DEFAULT_SANDBOX_LIMITS, MCP_HOST_FUNCTION } from "./sandbox.ts";
import { runInWorker } from "./sandbox-host.ts";

describe("runInWorker", () => {
  test("a value, logs and host calls (functions and the mcp namespace) cross the worker boundary", async () => {
    const seen: unknown[][] = [];
    const out = await runInWorker(
      `console.log("hi"); const a = await read("a.ts"); const b = await mcp.srv.tool({ n: 2 }); return { a, b };`,
      {
        read: async (args) => `content of ${args[0]}`,
        [MCP_HOST_FUNCTION]: async (args) => (seen.push(args), { got: args[2] }),
      },
      DEFAULT_SANDBOX_LIMITS,
      undefined,
      { mcp: { srv: ["tool"] } },
    );
    expect(out).toMatchObject({ ok: true, value: { a: "content of a.ts", b: { got: { n: 2 } } }, logs: ["hi"] });
    expect(seen).toEqual([["srv", "tool", { n: 2 }]]);
  });

  test("a host error reaches the guest as an exception", async () => {
    const out = await runInWorker(`try { await f(); } catch (e) { return e.message; }`, {
      f: async () => {
        throw new Error("nope");
      },
    });
    expect(out).toMatchObject({ ok: true, value: "nope" });
  });

  test("the CPU budget still stops an endless loop", async () => {
    const out = await runInWorker(`for (;;) {}`, {}, { ...DEFAULT_SANDBOX_LIMITS, cpuMs: 200 });
    expect(out).toMatchObject({ ok: false, kind: "timeout" });
  });

  test("a CPU-bound script does not hold up the daemon's thread", async () => {
    const started = performance.now();
    const pending = runInWorker(`const end = Date.now() + 1500; let n = 0; while (Date.now() < end) n++; return n > 0;`, {});
    // Timers of the daemon's thread keep firing on time while the script computes.
    const ticks: number[] = [];
    for (let i = 0; i < 10; i++) {
      const before = performance.now();
      await Bun.sleep(50);
      ticks.push(performance.now() - before);
    }
    expect(Math.max(...ticks)).toBeLessThan(400);
    expect(performance.now() - started).toBeLessThan(1500);
    expect(await pending).toMatchObject({ ok: true, value: true });
  });

  test("a stop ends a CPU-bound script at once", async () => {
    const ctrl = new AbortController();
    const pending = runInWorker(`for (;;) {}`, {}, { ...DEFAULT_SANDBOX_LIMITS, cpuMs: 60_000 }, ctrl.signal);
    await Bun.sleep(300);
    const at = performance.now();
    ctrl.abort();
    expect(await pending).toMatchObject({ ok: false, kind: "aborted" });
    expect(performance.now() - at).toBeLessThan(200);
  });

  test("a stop ends a script waiting on the host", async () => {
    const ctrl = new AbortController();
    const host = Promise.withResolvers<string>();
    const pending = runInWorker(`await wait(); return 1;`, { wait: () => host.promise }, DEFAULT_SANDBOX_LIMITS, ctrl.signal);
    await Bun.sleep(100);
    ctrl.abort();
    expect(await pending).toMatchObject({ ok: false, kind: "aborted" });
    host.resolve("late");
  });

  test("an aborted signal never starts a worker", async () => {
    const ctrl = new AbortController();
    ctrl.abort();
    expect(await runInWorker(`return 1`, {}, DEFAULT_SANDBOX_LIMITS, ctrl.signal)).toMatchObject({ ok: false, kind: "aborted" });
  });
});
