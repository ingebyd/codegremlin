import { describe, expect, test } from "bun:test";
import { DEFAULT_SANDBOX_LIMITS, MCP_HOST_FUNCTION, normalizeCode, runInSandbox, type HostFunction, type SandboxOptions } from "./sandbox.ts";

const run = (code: string, fns: Record<string, HostFunction> = {}, limits = DEFAULT_SANDBOX_LIMITS, signal?: AbortSignal, options?: SandboxOptions) =>
  runInSandbox(code, fns, limits, signal, options);

describe("runInSandbox: code shapes", () => {
  test("a function body with await and return", async () => {
    const out = await run(`const a = await Promise.resolve(2); return a * 21;`);
    expect(out).toMatchObject({ ok: true, value: 42 });
  });

  test("an async arrow function is called", async () => {
    const out = await run(`async () => { return { n: 1, list: [1, 2] }; }`);
    expect(out).toMatchObject({ ok: true, value: { n: 1, list: [1, 2] } });
  });

  test("a fenced block with a trailing semicolon", async () => {
    expect(normalizeCode("```js\nasync () => 1;\n```")).toBe("async () => 1");
    expect(await run("```javascript\nasync () => 'x';\n```")).toMatchObject({ ok: true, value: "x" });
  });

  test("a plain expression is the value", async () => {
    expect(await run(`1 + 2`)).toMatchObject({ ok: true, value: 3 });
  });

  test("no return gives undefined", async () => {
    expect(await run(`const x = 1;`)).toMatchObject({ ok: true, value: undefined });
  });

  test("console.log is collected", async () => {
    const out = await run(`console.log("a", { b: 1 }); console.error("c"); return 0;`);
    expect(out.logs).toEqual(['a {"b":1}', "c"]);
  });

  test("a throw and a syntax error fail with their message", async () => {
    expect(await run(`throw new TypeError("bad")`)).toMatchObject({ ok: false, kind: "error", error: "TypeError: bad" });
    expect(await run(`return (;`)).toMatchObject({ ok: false, kind: "syntax" });
  });
});

describe("runInSandbox: host functions", () => {
  test("async host calls resolve in the guest, errors reject", async () => {
    const calls: unknown[][] = [];
    const fns: Record<string, HostFunction> = {
      read: async (args) => {
        calls.push(args);
        await Bun.sleep(5);
        return `content of ${args[0]}`;
      },
      fail: async () => {
        throw new Error("nope");
      },
    };
    const out = await run(
      `const [a, b] = await Promise.all([read("a.ts"), read({ path: "b.ts" })]);
       let err; try { await fail(); } catch (e) { err = e.message; }
       return { a, b, err };`,
      fns,
    );
    expect(out).toMatchObject({ ok: true, value: { a: "content of a.ts", b: "content of [object Object]", err: "nope" } });
    expect(calls).toEqual([["a.ts"], [{ path: "b.ts" }]]);
  });

  test("objects from the host arrive as plain objects", async () => {
    const out = await run(`const r = await info(); return r.list.length + r.n;`, { info: async () => ({ n: 1, list: [1, 2] }) });
    expect(out).toMatchObject({ ok: true, value: 3 });
  });

  test("time spent waiting on the host does not count against the CPU budget", async () => {
    const out = await run(`await slow(); return "done";`, { slow: () => Bun.sleep(150).then(() => "") }, {
      ...DEFAULT_SANDBOX_LIMITS,
      cpuMs: 100,
    });
    expect(out).toMatchObject({ ok: true, value: "done" });
  });
});

describe("runInSandbox: isolation", () => {
  test("no process, require, fetch, timers, module loading or Bun globals", async () => {
    const out = await run(`return {
      process: typeof process, require: typeof require, fetch: typeof fetch, Bun: typeof Bun,
      setTimeout: typeof setTimeout, setInterval: typeof setInterval, queueMicrotask: typeof queueMicrotask,
      XMLHttpRequest: typeof XMLHttpRequest, WebSocket: typeof WebSocket, Deno: typeof Deno,
      std: typeof std, os: typeof os, globalThisKeys: Object.getOwnPropertyNames(globalThis).filter(k => /^[a-z]/.test(k)),
    };`);
    expect(out.ok).toBe(true);
    const v = (out as { value: Record<string, unknown> }).value;
    for (const key of ["process", "require", "fetch", "Bun", "setTimeout", "setInterval", "XMLHttpRequest", "WebSocket", "Deno", "std", "os"]) {
      expect(v[key]).toBe("undefined");
    }
    // Only standard built-ins plus `console` start with a lowercase letter.
    expect(v.globalThisKeys).toEqual(expect.not.arrayContaining(["process", "require", "fetch"]));
  });

  test("dynamic import fails", async () => {
    const out = await run(`const fs = await import("fs"); return typeof fs.readFileSync;`);
    expect(out.ok).toBe(false);
  });

  test("the constructor escape reaches only the guest's own Function", async () => {
    const out = await run(`const g = (function(){}).constructor("return this")(); return typeof g.process;`);
    expect(out).toMatchObject({ ok: true, value: "undefined" });
  });

  test("runs do not share globals", async () => {
    await run(`globalThis.leak = 1; return 1;`);
    expect(await run(`return typeof leak;`)).toMatchObject({ ok: true, value: "undefined" });
  });
});

describe("runInSandbox: limits", () => {
  test("an endless loop is stopped by the CPU budget", async () => {
    const started = performance.now();
    const out = await run(`while (true) {}`, {}, { ...DEFAULT_SANDBOX_LIMITS, cpuMs: 200 });
    expect(out).toMatchObject({ ok: false, kind: "timeout" });
    expect(performance.now() - started).toBeLessThan(5_000);
  });

  test("an endless loop after an await is stopped too, and try/catch cannot swallow it", async () => {
    const out = await run(`await Promise.resolve(); try { for (;;) {} } catch (e) { return "caught"; }`, {}, {
      ...DEFAULT_SANDBOX_LIMITS,
      cpuMs: 200,
    });
    expect(out).toMatchObject({ ok: false, kind: "timeout" });
  });

  test("allocating past the memory limit fails the script", async () => {
    const out = await run(`const a = []; for (;;) a.push(new Array(100000).fill(1));`, {}, {
      ...DEFAULT_SANDBOX_LIMITS,
      memoryBytes: 16 * 1024 * 1024,
    });
    expect(out).toMatchObject({ ok: false, kind: "memory" });
  });

  test("deep recursion fails instead of crashing the daemon", async () => {
    const out = await run(`function f(n) { return f(n + 1) + 1; } return f(0);`);
    expect(out.ok).toBe(false);
    // The daemon still runs scripts afterwards.
    expect(await run(`return 1`)).toMatchObject({ ok: true, value: 1 });
  });

  test("a promise that never settles is reported instead of hanging", async () => {
    const out = await run(`await new Promise(() => {}); return 1;`);
    expect(out).toMatchObject({ ok: false, kind: "stalled" });
  });

  test("an abort stops a script waiting on the host", async () => {
    const ctrl = new AbortController();
    const host = Promise.withResolvers<string>();
    const pending = run(`await wait(); return 1;`, { wait: () => host.promise }, DEFAULT_SANDBOX_LIMITS, ctrl.signal);
    await Bun.sleep(20);
    ctrl.abort();
    expect(await pending).toMatchObject({ ok: false, kind: "aborted" });
    host.resolve("late");
  });
});

describe("runInSandbox: the boundary runs no guest code outside the budget", () => {
  const tight = { ...DEFAULT_SANDBOX_LIMITS, cpuMs: 200 };

  test("a returned object with an endless getter or toJSON is stopped", async () => {
    expect(await run(`return { get x() { for (;;) {} } };`, {}, tight)).toMatchObject({ ok: false, kind: "timeout" });
    expect(await run(`return { toJSON() { for (;;) {} } };`, {}, tight)).toMatchObject({ ok: false, kind: "timeout" });
  });

  test("a thrown object with an endless getter is stopped", async () => {
    expect(await run(`throw { get message() { for (;;) {} } };`, {}, tight)).toMatchObject({ ok: false, kind: "timeout" });
  });

  test("arguments with an endless toJSON are stopped before they reach the host", async () => {
    let reached = false;
    const out = await run(`await f({ toJSON() { for (;;) {} } });`, { f: async () => (reached = true) }, tight);
    expect(out).toMatchObject({ ok: false, kind: "timeout" });
    expect(reached).toBe(false);
  });

  test("a patched Object.prototype.toJSON cannot hang the result", async () => {
    const out = await run(`Object.prototype.toJSON = function () { for (;;) {} }; return { a: 1 };`, {}, tight);
    expect(out).toMatchObject({ ok: false, kind: "timeout" });
  });

  test("a value that is not JSON fails with a clear message", async () => {
    const out = await run(`const a = {}; a.self = a; return a;`);
    expect(out).toMatchObject({ ok: false, kind: "error" });
    expect((out as { error: string }).error).toContain("Return value is not JSON");
  });

  test("NUL characters survive both directions", async () => {
    const seen: unknown[][] = [];
    const out = await run(`const r = await echo("x\\u0000y"); return [r.length, r];`, {
      echo: async (args) => {
        seen.push(args);
        return "a\u0000b";
      },
    });
    expect(seen).toEqual([["x\u0000y"]]);
    expect(out).toMatchObject({ ok: true, value: [3, "a\u0000b"] });
  });

  test("calls past the limit fail without reaching the host", async () => {
    let reached = 0;
    const out = await run(
      `const big = "x".repeat(100000);
       const rs = await Promise.allSettled(Array.from({ length: 300 }, () => f(big)));
       return [rs.filter(r => r.status === "fulfilled").length, rs.find(r => r.status === "rejected").reason.message];`,
      { f: async () => ++reached },
      { ...DEFAULT_SANDBOX_LIMITS, maxCalls: 10 },
    );
    expect(out).toMatchObject({ ok: true, value: [10, "Too many tool calls: a script may make at most 10"] });
    expect(reached).toBe(10);
  });

  test("a stop while the instance loads is honoured", async () => {
    const ctrl = new AbortController();
    let reached = false;
    const pending = run(`await f(); return 1;`, { f: async () => (reached = true) }, DEFAULT_SANDBOX_LIMITS, ctrl.signal);
    ctrl.abort();
    expect(await pending).toMatchObject({ ok: false, kind: "aborted" });
    expect(reached).toBe(false);
  });

  test("await works in a plain expression", async () => {
    expect(await run(`await Promise.resolve(5)`)).toMatchObject({ ok: true, value: 5 });
  });
});

describe("runInSandbox: host-side caps hold against patched built-ins", () => {
  test("a log line stays capped when String.prototype.slice is replaced", async () => {
    const out = await run(`String.prototype.slice = function () { return this; }; console.log("x".repeat(100000)); return 1;`);
    expect(out.ok).toBe(true);
    expect(out.logs).toHaveLength(1);
    expect(out.logs[0]!.length).toBeLessThanOrEqual(2000);
  });

  test("oversized arguments fail without reaching the host", async () => {
    let reached = false;
    const out = await run(`try { await f("x".repeat(9 * 1024 * 1024)); } catch (e) { return e.message; }`, {
      f: async () => (reached = true),
    });
    expect(out).toMatchObject({ ok: true });
    expect((out as { value: string }).value).toStartWith("Arguments are too large");
    expect(reached).toBe(false);
  });
});

describe("runInSandbox: review round 2", () => {
  test("positions left undefined stay absent, explicit null stays null", async () => {
    const seen: unknown[][] = [];
    await run(`await f("a", undefined, 2); await f("b", null);`, {
      f: async (args) => {
        seen.push(args);
        return "";
      },
    });
    expect(seen).toEqual([
      ["a", undefined, 2],
      ["b", null],
    ]);
  });

  test("a huge return value fails instead of being copied to the host", async () => {
    const out = await run(`return "x".repeat(2 * 1024 * 1024);`);
    expect(out).toMatchObject({ ok: false, kind: "error" });
    expect((out as { error: string }).error).toStartWith("Return value is too large");
  });
});

describe("runInSandbox: the mcp namespace (MCP-050)", () => {
  test("mcp.<server>.<tool>(args) calls the host with server, tool and arguments", async () => {
    const seen: unknown[][] = [];
    const out = await run(
      `const a = await mcp.github.create_issue({ title: "x" });
       const b = await mcp["my-server"]["do.thing"]({});
       const c = await mcp.github.__proto__({ n: 1 });
       return [a, b, c, Object.keys(mcp), Object.keys(mcp.github)];`,
      { [MCP_HOST_FUNCTION]: async (args) => (seen.push(args), `${args[0]}/${args[1]}`) },
      DEFAULT_SANDBOX_LIMITS,
      undefined,
      { mcp: { github: ["create_issue", "__proto__"], "my-server": ["do.thing"] } },
    );
    expect(out).toMatchObject({ ok: true, value: ["github/create_issue", "my-server/do.thing", "github/__proto__", ["github", "my-server"], ["create_issue", "__proto__"]] });
    expect(seen).toEqual([["github", "create_issue", { title: "x" }], ["my-server", "do.thing", {}], ["github", "__proto__", { n: 1 }]]);
  });

  test("an unknown server or tool throws a hint; the host function itself is not reachable", async () => {
    const out = await run(
      `const errs = [];
       for (const f of [() => mcp.nope.x({}), () => mcp.github.nope({})]) { try { await f(); } catch (e) { errs.push(e.message); } }
       mcp.github.extra = 1;
       return { errs, host: typeof __mcp, extra: mcp.github.extra === 1 };`,
      { [MCP_HOST_FUNCTION]: async () => "x" },
      DEFAULT_SANDBOX_LIMITS,
      undefined,
      { mcp: { github: ["create_issue"] } },
    );
    expect(out).toMatchObject({
      ok: true,
      value: {
        errs: ["Unknown MCP tool mcp.nope.x: find tools with mcp_search, then mcp_describe", "Unknown MCP tool mcp.github.nope: find tools with mcp_search, then mcp_describe"],
        host: "undefined",
        extra: false,
      },
    });
  });
});
