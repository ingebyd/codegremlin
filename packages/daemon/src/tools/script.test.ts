import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentToolResult } from "@mariozechner/pi-agent-core";
// Tests of the `script` tool, from the Code Mode spike (CODEMODE-021, branch `feat/codemode`), adapted in
// MCP-050 (raw `read`, the Worker sandbox, MCP tools and nested call events).
import { withFileLock } from "./common.ts";
import { createTools } from "./index.ts";
import { LIVE_ARGS_BUDGET, LIVE_ARGS_MAX, createScriptTool, type ScriptCallEvent, type ScriptDetails, type ScriptLimits, type ScriptMcpTool, type ToolGate } from "./script.ts";

let cwd: string;

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), "script-test-"));
});

afterEach(async () => {
  await rm(cwd, { recursive: true, force: true });
});

function scriptTool(gate?: ToolGate, limits?: Partial<ScriptLimits>) {
  return createScriptTool({ cwd, tools: createTools({ cwd }), gate, limits });
}

const text = (r: AgentToolResult<unknown>) => r.content.map((c) => (c.type === "text" ? c.text : "")).join("");

async function runScript(code: string, gate?: ToolGate, limits?: Partial<ScriptLimits>, signal?: AbortSignal) {
  const result = await scriptTool(gate, limits).execute("call-1", { code }, signal);
  return { text: text(result), details: result.details as ScriptDetails };
}

describe("script tool", () => {
  test("the description declares the functions in TypeScript", () => {
    const d = scriptTool().description;
    for (const name of ["read", "write", "edit", "bash"]) expect(d).toContain(`declare function ${name}(args: {`);
  });

  test("calls the tools, returns only the value and a short call log", async () => {
    await writeFile(join(cwd, "a.txt"), "alpha\nSECRET-BODY\n");
    const { text, details } = await runScript(`
      const a = await read("a.txt");
      await write({ path: "b.txt", content: "one\\ntwo\\n" });
      await edit("b.txt", "two", "three");
      const out = await bash("cat b.txt | wc -l");
      return { aLines: a.split("\\n").length, lines: out.trim() };
    `);
    expect(await readFile(join(cwd, "b.txt"), "utf8")).toBe("one\nthree\n");
    expect(text).toContain('"lines": "2"');
    // The read output itself stays in the sandbox.
    expect(text).not.toContain("SECRET-BODY");
    expect(text).toContain("Calls (4):");
    expect(text).toContain('1. read {"path":"a.txt"} ok');
    expect(details.calls.map((c) => [c.name, c.ok])).toEqual([
      ["read", true],
      ["write", true],
      ["edit", true],
      ["bash", true],
    ]);
  });

  test("a failing call throws in the script; the script can handle it", async () => {
    const { text, details } = await runScript(`
      try { await read("missing.txt"); } catch (e) { return "handled: " + e.message; }
    `);
    expect(text).toStartWith("handled: File not found: missing.txt");
    expect(details.calls[0]).toMatchObject({ name: "read", ok: false, error: "File not found: missing.txt" });
  });

  test("a non-zero exit code is an error with the output", async () => {
    const { text } = await runScript(`try { await bash("echo out; exit 3"); } catch (e) { return e.message; }`);
    expect(text).toContain("out");
    expect(text).toContain("Command exited with code 3");
  });

  test("an uncaught error fails the tool with the call log", async () => {
    const err = await runScript(`await write("x.txt", "1"); await read("nope");`).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    const message = (err as Error).message;
    expect(message).toContain("Script failed (error): Error: File not found: nope");
    expect(message).toContain('1. write {"path":"x.txt","content":"1"} ok');
    expect(message).toContain('2. read {"path":"nope"} error: File not found: nope');
  });

  test("arguments are validated against the tool's schema", async () => {
    const { text } = await runScript(`try { await read({ file: "a" }); } catch (e) { return e.message; }`);
    expect(text).toContain('Validation failed for tool "read"');
  });

  test("the number of calls is capped", async () => {
    await writeFile(join(cwd, "a.txt"), "a");
    const { text, details } = await runScript(
      `let n = 0; try { for (;;) { await read("a.txt"); n++; } } catch (e) { return n + " " + e.message; }`,
      undefined,
      { maxCalls: 5 },
    );
    expect(text).toStartWith("5 Too many tool calls");
    expect(details.calls).toHaveLength(5);
  });

  test("the result is cut to the size limit", async () => {
    const { text, details } = await runScript(`return "x".repeat(5000);`, undefined, { resultBytes: 1000 });
    expect(details.truncated).toBe(true);
    expect(text).toContain("[result truncated at 1000 B: return less]");
    expect(text.length).toBeLessThan(1200);
  });

  test("a failed bash call logs its reason, not its output", async () => {
    const { text, details } = await runScript(`try { await bash("echo $((6 * 7))-OUTPUT; exit 4"); } catch { return "caught"; }`);
    expect(details.calls[0]!.error).toBe("Command exited with code 4");
    expect(text).not.toContain("42-OUTPUT");
  });

  test("the call journal counts against the result limit", async () => {
    await writeFile(join(cwd, "a.txt"), "a");
    const { text, details } = await runScript(
      `for (let i = 0; i < 60; i++) await read({ path: "a.txt", offset: 1, limit: 1 + i }); return "x".repeat(3000);`,
      undefined,
      { resultBytes: 2000 },
    );
    expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(2000);
    expect(details.truncated).toBe(true);
    expect(text).toContain("Calls (60):");
    expect(text).toMatch(/\.\.\. \d+ more$/);
  });

  test("a CPU-bound script is stopped", async () => {
    const err = await runScript(`for (;;) {}`, undefined, { cpuMs: 100 }).catch((e: Error) => e);
    expect((err as Error).message).toContain("Script failed (timeout)");
  });
});

describe("script tool: permissions and locks", () => {
  test("each call asks the gate first, with the tool's validated arguments", async () => {
    const seen: { name: string; args: unknown; parentId: string; id: string }[] = [];
    await runScript(`await write("a.txt", "1"); await bash("true");`, async (call) => {
      seen.push(call);
      return undefined;
    });
    expect(seen).toEqual([
      { id: "call-1.1", name: "write", args: { path: "a.txt", content: "1" }, parentId: "call-1" },
      { id: "call-1.2", name: "bash", args: { command: "true" }, parentId: "call-1" },
    ]);
  });

  test("Ask: the script waits for the answer, then the call runs", async () => {
    const answer = Promise.withResolvers<undefined>();
    const asked = Promise.withResolvers<void>();
    const pending = runScript(`await write("a.txt", "yes"); return "written";`, async () => {
      asked.resolve();
      return answer.promise;
    });
    // Waits for the question itself, not a fixed time (POLISH-134): a slow start is not a failure.
    await Promise.race([asked.promise, pending.then(() => Promise.reject(new Error("the script ended without asking")))]);
    // A little more time with the answer pending: still nothing runs.
    await Bun.sleep(20);
    // Nothing is written while the answer is pending.
    expect(await readFile(join(cwd, "a.txt"), "utf8").catch(() => null)).toBeNull();
    answer.resolve(undefined);
    expect((await pending).text).toStartWith("written");
    expect(await readFile(join(cwd, "a.txt"), "utf8")).toBe("yes");
  });

  test("Ask: a denial reaches the script as an error, and nothing runs", async () => {
    const { text, details } = await runScript(
      `try { await write("a.txt", "no"); } catch (e) { return "denied: " + e.message; }`,
      async () => {
        await Bun.sleep(20);
        return { block: true, reason: "The user denied write" };
      },
    );
    expect(text).toStartWith("denied: The user denied write");
    expect(details.calls[0]).toMatchObject({ name: "write", ok: false, error: "The user denied write" });
    expect(await readFile(join(cwd, "a.txt"), "utf8").catch(() => null)).toBeNull();
  });

  test("a stop while waiting for the answer ends the script", async () => {
    const ctrl = new AbortController();
    const pending = runScript(
      `await write("a.txt", "x");`,
      (_call, signal) => new Promise((resolve) => signal?.addEventListener("abort", () => resolve({ block: true, reason: "stopped" }))),
      undefined,
      ctrl.signal,
    ).catch((e: Error) => e);
    await Bun.sleep(30);
    ctrl.abort();
    expect(await pending).toBeInstanceOf(Error);
    expect(await readFile(join(cwd, "a.txt"), "utf8").catch(() => null)).toBeNull();
  });

  test("a call waiting for approval does not run once the script has ended", async () => {
    let approvals = 0;
    const err = await runScript(
      `await Promise.all([read("missing.txt"), write("a.txt", "late")]);`,
      async (call, signal) => {
        approvals++;
        if (call.name === "read") return undefined;
        // Approves the write only once the script is gone: it must still not happen.
        return new Promise((resolve) => signal?.addEventListener("abort", () => resolve(undefined)));
      },
    ).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain("File not found: missing.txt");
    expect(approvals).toBe(2);
    expect(await readFile(join(cwd, "a.txt"), "utf8").catch(() => null)).toBeNull();
  });

  test("a hook that never answers does not keep a finished script waiting", async () => {
    const started = performance.now();
    const err = await runScript(`await Promise.all([read("missing.txt"), write("a.txt", "x")]);`, async (call) =>
      call.name === "read" ? undefined : new Promise(() => {}),
    ).catch((e: Error) => e);
    expect((err as Error).message).toContain("File not found: missing.txt");
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(await readFile(join(cwd, "a.txt"), "utf8").catch(() => null)).toBeNull();
  });

  test("a stopped script still reports the calls that already ran", async () => {
    const ctrl = new AbortController();
    const pending = runScript(
      `await write("done.txt", "1"); await write("next.txt", "2");`,
      async (call, signal) => {
        if (call.args.path === "done.txt") return undefined;
        ctrl.abort();
        return new Promise((resolve) => signal?.addEventListener("abort", () => resolve({ block: true, reason: "stopped" })));
      },
      undefined,
      ctrl.signal,
    ).catch((e: Error) => e);
    const message = ((await pending) as Error).message;
    expect(message).toContain("Script failed (aborted)");
    expect(message).toContain('1. write {"path":"done.txt","content":"1"} ok');
    expect(await readFile(join(cwd, "done.txt"), "utf8")).toBe("1");
  });

  test("read with an omitted offset passes only the limit", async () => {
    await writeFile(join(cwd, "a.txt"), "1\n2\n3\n");
    const { text } = await runScript(`return await read("a.txt", undefined, 2);`);
    expect(text).toStartWith("1\n2\n\n\nCalls (1):");
  });

  test("writes wait for the file lock another holder has", async () => {
    const file = join(cwd, "locked.txt");
    await writeFile(file, "before");
    const release = Promise.withResolvers<void>();
    const holder = withFileLock(file, async () => {
      await release.promise;
      await writeFile(file, "holder");
    });
    const pending = runScript(`await write("locked.txt", "script"); return "done";`);
    await Bun.sleep(50);
    expect(await readFile(file, "utf8")).toBe("before");
    release.resolve();
    await holder;
    await pending;
    // The script's write came after the holder's, never in between.
    expect(await readFile(file, "utf8")).toBe("script");
  });
});

describe("script tool: raw read (MCP-050)", () => {
  test("read gives the file's text as it is: parsed, and written back unchanged", async () => {
    await writeFile(join(cwd, "a.js"), "export function a() {}\r\nexport const b = 1;\n\tindented\n");
    const { text } = await runScript(`
      const t = await read("a.js");
      const names = t.split("\\n").map((l) => /^export (?:function|const) (\\w+)/.exec(l)?.[1]).filter(Boolean);
      await write("copy.js", t);
      return names.join(",");
    `);
    expect(text).toStartWith("a,b");
    expect(await readFile(join(cwd, "copy.js"), "utf8")).toBe("export function a() {}\r\nexport const b = 1;\n\tindented\n");
  });

  test("offset and limit pick lines; a file over the limit fails instead of being cut", async () => {
    await writeFile(join(cwd, "a.txt"), "1\n2\n3\n4\n");
    await writeFile(join(cwd, "big.txt"), "x".repeat(1024 * 1024 + 10));
    const { text } = await runScript(`
      const part = await read({ path: "a.txt", offset: 2, limit: 2 });
      let big; try { await read("big.txt"); } catch (e) { big = e.message; }
      return { part, big };`);
    expect(text).toContain('"part": "2\\n3\\n"');
    expect(text).toContain("big.txt is larger than 1024.0 KB: read it in parts with offset and limit");
  });
});

describe("script tool: raw read refuses what it cannot give back unchanged (MCP-050)", () => {
  test("a file that is not valid UTF-8 fails, whole or by lines; a BOM is kept", async () => {
    await writeFile(join(cwd, "latin1.txt"), Buffer.from([0x61, 0x0a, 0xe9, 0x0a]));
    await writeFile(join(cwd, "bom.txt"), "\ufeffhi\n");
    const { text } = await runScript(`
      const errs = [];
      for (const args of [{ path: "latin1.txt" }, { path: "latin1.txt", offset: 1, limit: 1 }]) { try { await read(args); } catch (e) { errs.push(e.message); } }
      await write("bom-copy.txt", await read("bom.txt"));
      return errs;`);
    expect(text).toContain('"latin1.txt is not valid UTF-8 text; use bash to read it",\n  "latin1.txt is not valid UTF-8 text; use bash to read it"');
    expect(await readFile(join(cwd, "bom-copy.txt"), "utf8")).toBe("\ufeffhi\n");
  });
});

describe("script tool: codex round 2 (MCP-050)", () => {
  test("a range keeps its own line endings, so writing it back changes nothing around it", async () => {
    await writeFile(join(cwd, "crlf.txt"), "a\r\nb\r\nc\nd");
    const { text } = await runScript(`return [await read({ path: "crlf.txt", offset: 2, limit: 2 }), await read({ path: "crlf.txt", offset: 4 })];`);
    expect(text).toStartWith('[\n  "b\\r\\nc\\n",\n  "d"\n]');
  });

  test("calls not awaited behind a slow one are bounded in total argument size", async () => {
    const release = Promise.withResolvers<undefined>();
    const { text } = await runScript(
      `const big = "x".repeat(6 * 1024 * 1024); const errs = [];
       const ps = [0, 1, 2, 3].map((i) => write({ path: "f" + i + ".txt", content: big }).catch((e) => errs.push(e.message)));
       await ps[3]; return errs;`,
      async () => release.promise,
    ).finally(() => release.resolve(undefined));
    expect(text).toContain("Too many calls waiting with large arguments: await earlier calls before making more");
  });
});

describe("script tool: MCP tools (MCP-050)", () => {
  function mcpTool(server: string, tool: string, invoke: ScriptMcpTool["invoke"], parameters: Record<string, unknown> = { type: "object", properties: {} }): ScriptMcpTool {
    return { server, tool, name: `mcp__${server}__${tool}`, parameters, invoke };
  }

  test("mcp.<server>.<tool>(args) calls the tool; the description names the servers and the search tools", async () => {
    const seen: unknown[] = [];
    const tools = [
      mcpTool("tracker", "list_issues", async (args) => (seen.push(args), [{ id: 1, title: "a" }, { id: 2, title: "b" }]), {
        type: "object",
        properties: { state: { type: "string" } },
        required: ["state"],
      }),
      mcpTool("tracker", "close", async (args) => `closed ${String(args.id)}`, { type: "object", properties: { id: { type: "number" } } }),
      mcpTool("my-docs", "get.page", async () => "page"),
    ];
    const tool = createScriptTool({ cwd, tools: createTools({ cwd }), mcp: tools });
    expect(tool.description).toContain("MCP servers: tracker (2 tools), my-docs (1 tool).");
    expect(tool.description).toContain("mcp_search");
    const result = await tool.execute(
      "s1",
      {
        code: `const list = await mcp.tracker.list_issues({ state: "open" });
          const done = [];
          for (const i of list) done.push(await mcp.tracker.close({ id: i.id }));
          return { done, page: await mcp["my-docs"]["get.page"]() };`,
      },
      undefined,
    );
    expect(text(result)).toContain('"done": [\n    "closed 1",\n    "closed 2"\n  ]');
    expect(text(result)).toContain('1. mcp.tracker.list_issues {"state":"open"} ok');
    expect(seen).toEqual([{ state: "open" }]);
    expect((result.details as ScriptDetails).calls.map((c) => [c.id, c.name, c.mcp])).toEqual([
      ["s1.1", "mcp__tracker__list_issues", { server: "tracker", tool: "list_issues" }],
      ["s1.2", "mcp__tracker__close", { server: "tracker", tool: "close" }],
      ["s1.3", "mcp__tracker__close", { server: "tracker", tool: "close" }],
      ["s1.4", "mcp__my-docs__get.page", { server: "my-docs", tool: "get.page" }],
    ]);
  });

  test("arguments are checked against the tool's schema; tool errors and a denial reach the script", async () => {
    let ran = 0;
    const tools = [
      mcpTool("t", "need", async () => ran++, { type: "object", properties: { n: { type: "number" } }, required: ["n"] }),
      mcpTool("t", "boom", async () => {
        throw new Error('MCP tool "boom" of server "t" returned an error:\nbad');
      }),
      mcpTool("t", "denied", async () => ran++),
    ];
    const gate: ToolGate = async (call) => (call.name === "mcp__t__denied" ? { block: true, reason: "The user denied it" } : undefined);
    const tool = createScriptTool({ cwd, tools: [], mcp: tools, gate });
    const result = await tool.execute(
      "s",
      {
        code: `const out = [];
          for (const f of [() => mcp.t.need({}), () => mcp.t.need("x"), () => mcp.t.boom(), () => mcp.t.denied({})]) {
            try { await f(); out.push("ok"); } catch (e) { out.push(e.message.split("\\n")[0]); }
          }
          return out;`,
      },
      undefined,
    );
    const out = JSON.parse(text(result).split("\n\nCalls")[0]!) as string[];
    expect(out[0]).toContain('Validation failed for tool "mcp__t__need"');
    expect(out[1]).toBe("mcp.t.need takes one object argument, e.g. mcp.t.need({ ... })");
    expect(out[2]).toBe('MCP tool "boom" of server "t" returned an error:');
    expect(out[3]).toBe("The user denied it");
    expect(ran).toBe(0);
  });

  test("servers named like Object.prototype members work", async () => {
    const tools = [mcpTool("constructor", "toString", async () => "a"), mcpTool("toString", "x", async () => "b")];
    const result = await createScriptTool({ cwd, tools: [], mcp: tools }).execute("s", { code: `return [await mcp.constructor.toString(), await mcp.toString.x()];` }, undefined);
    expect(text(result)).toStartWith('[\n  "a",\n  "b"\n]');
  });

  test("a stop does not wait for a write queued behind another holder's file lock, and the write never happens", async () => {
    const file = join(cwd, "locked.txt");
    await writeFile(file, "before");
    const release = Promise.withResolvers<void>();
    const holder = withFileLock(file, () => release.promise);
    const ctrl = new AbortController();
    const pending = runScript(`await write("locked.txt", "script");`, undefined, undefined, ctrl.signal).catch((e: Error) => e);
    await Bun.sleep(150);
    const at = performance.now();
    ctrl.abort();
    expect(((await pending) as Error).message).toContain("Script failed (aborted)");
    expect(performance.now() - at).toBeLessThan(500);
    release.resolve();
    await holder;
    await Bun.sleep(50);
    expect(await readFile(file, "utf8")).toBe("before");
  });

  test("live starts carry bounded arguments; the calls run with all of them", async () => {
    const events: ScriptCallEvent[] = [];
    const got: number[] = [];
    const tools = [mcpTool("t", "put", async (args) => void got.push(String(args.text).length))];
    const tool = createScriptTool({ cwd, tools: createTools({ cwd }), mcp: tools, onCall: (e) => events.push(e) });
    const big = "x".repeat(LIVE_ARGS_MAX * 2);
    const n = Math.ceil(LIVE_ARGS_BUDGET / LIVE_ARGS_MAX) + 3;
    await tool.execute("p", { code: `await mcp.t.put({ text: "small" }); for (let i = 0; i < ${n}; i++) await mcp.t.put({ text: ${JSON.stringify(big)} });` }, undefined);
    expect(got).toEqual([5, ...Array(n).fill(big.length)]);
    const starts = events.filter((e): e is Extract<ScriptCallEvent, { type: "start" }> => e.type === "start");
    expect(starts[0]!.args).toEqual({ text: "small" });
    expect(starts[1]!.args).toBeString();
    expect(starts[1]!.args as string).toEndWith(`... (${JSON.stringify({ text: big }).length} characters)`);
    const sent = starts.reduce((sum, e) => sum + (typeof e.args === "string" ? e.args.length : JSON.stringify(e.args).length), 0);
    expect(sent).toBeLessThan(LIVE_ARGS_BUDGET + 200 * n);
    expect((starts.at(-1)!.args as string).length).toBeLessThanOrEqual(160);
  });

  test("each call is reported as it starts and ends, nested in the script call", async () => {
    await writeFile(join(cwd, "a.txt"), "a");
    const events: ScriptCallEvent[] = [];
    const tools = [mcpTool("t", "echo", async (args) => args.text)];
    const done: ScriptDetails[] = [];
    const tool = createScriptTool({ cwd, tools: createTools({ cwd }), mcp: tools, onCall: (e) => events.push(e), onDone: (_id, d) => done.push(d) });
    await tool.execute("p", { code: `await read("a.txt"); await mcp.t.echo({ text: "hi" }); try { await read("nope"); } catch {}` }, undefined);
    expect(events).toEqual([
      { type: "start", id: "p.1", parentId: "p", name: "read", args: { path: "a.txt" } },
      { type: "end", id: "p.1", parentId: "p", name: "read", ok: true, result: "a" },
      { type: "start", id: "p.2", parentId: "p", name: "mcp__t__echo", args: { text: "hi" }, mcp: { server: "t", tool: "echo" } },
      { type: "end", id: "p.2", parentId: "p", name: "mcp__t__echo", ok: true, mcp: { server: "t", tool: "echo" }, result: "hi" },
      { type: "start", id: "p.3", parentId: "p", name: "read", args: { path: "nope" } },
      { type: "end", id: "p.3", parentId: "p", name: "read", ok: false, error: "File not found: nope" },
    ]);
    expect(done[0]!.calls).toHaveLength(3);
    // A failed script reports its details too (pi keeps none of a thrown tool).
    await tool.execute("q", { code: `await mcp.t.echo({ text: "x" }); throw new Error("late");` }, undefined).catch(() => undefined);
    expect(done[1]).toMatchObject({ failure: "error", calls: [{ id: "q.1", ok: true }] });
  });

  test("results for clients (MCP-055): each cut at 2 KB on a character boundary, all of a script's at 64 KB, then sizes only", async () => {
    const tools = [
      mcpTool("t", "big", async (args) => "я".repeat(Number(args.n))),
      mcpTool("t", "obj", async () => ({ list: [1, 2], ok: true })),
      mcpTool("t", "none", async () => undefined),
    ];
    const done: ScriptDetails[] = [];
    const tool = createScriptTool({ cwd, tools: [], mcp: tools, onDone: (_id, d) => done.push(d) });
    // 40 results of 2 KB fill the 64 KB budget after 32; the rest keep their size only.
    await tool.execute("r", { code: `await mcp.t.obj(); await mcp.t.none(); await mcp.t.big({ n: 10 }); for (let i = 0; i < 40; i++) await mcp.t.big({ n: 5000 });` }, undefined);
    const calls = done[0]!.calls;
    expect(calls[0]!.result).toBe('{\n  "list": [\n    1,\n    2\n  ],\n  "ok": true\n}');
    expect(calls[1]!.result).toBe("");
    expect(calls[2]).toMatchObject({ result: "я".repeat(10) });
    expect(calls[2]!.resultBytes).toBeUndefined();
    // «я» is 2 bytes: 2048 bytes are 1024 of them, never half of one.
    expect(calls[3]).toMatchObject({ result: "я".repeat(1024), resultBytes: 10_000 });
    const kept = calls.slice(3).filter((c) => c.result !== undefined);
    const total = calls.reduce((n, c) => n + Buffer.byteLength(c.result ?? "", "utf8"), 0);
    expect(total).toBeLessThanOrEqual(64 * 1024);
    expect(kept.length).toBeLessThan(40);
    expect(calls.at(-1)).toEqual(expect.objectContaining({ ok: true, resultBytes: 10_000 }));
    expect(calls.at(-1)!.result).toBeUndefined();
  });
});
