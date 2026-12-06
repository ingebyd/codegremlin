// Loop guard in sessions (MCP-056): identical tool calls in a row are counted; from the 3rd the call does
// not run and the model reads a hint, at the 5th the turn stops with `tool_loop`; another call or a user
// message starts the count again. A fake LLM (`streamFn`), no real model.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StreamFn } from "@mariozechner/pi-agent-core";
import type { Context } from "@mariozechner/pi-ai";
import { gitOk } from "./git.ts";
import { localModel } from "./models.ts";
import type { ChatMessage, PermissionMode, ServerMessage, SessionStatus } from "./protocol.ts";
import { SessionManager, type SessionManagerOptions } from "./sessions.ts";
import { createFakeLlm, deferred, type FakeLlm } from "./testing/fake-llm.ts";
import { canonicalJson, LOOP_BLOCK_AT, LOOP_STOP_AT, loopHintText, ToolLoopGuard } from "./tool-loop.ts";
import type { AgentTool } from "@mariozechner/pi-agent-core";
import { Type } from "typebox";
import { createTools } from "./tools/index.ts";

const GIT_ENV: Record<string, string> = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.invalid",
};
const savedEnv: Record<string, string | undefined> = {};
beforeAll(() => {
  for (const [k, v] of Object.entries(GIT_ENV)) {
    savedEnv[k] = process.env[k];
    process.env[k] = v;
  }
});
afterAll(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

let root: string;
let repo: string;
let worktrees: string;
const managers: SessionManager[] = [];

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "gremlin-tool-loop-")));
  repo = join(root, "repo");
  worktrees = join(root, "home", "worktrees");
  await mkdir(repo);
  await gitOk(repo, ["init", "-q", "-b", "main"]);
  await writeFile(join(repo, "a.txt"), "base\n");
  await gitOk(repo, ["add", "-A"]);
  await gitOk(repo, ["commit", "-q", "-m", "initial"]);
});

afterEach(async () => {
  for (const m of managers.splice(0)) await m.shutdown();
  await rm(root, { recursive: true, force: true });
});

/** One scripted LLM per first message: a session whose first message is `key` uses `llm(key)`. */
function routedLlm() {
  const byFirst = new Map<string, FakeLlm>();
  const firstText = (ctx: Context): string => {
    const m = ctx.messages[0];
    if (!m || m.role !== "user") return "";
    // A chip's brief starts with the parent's source mark (TALK-120): routed by the brief itself.
    return (typeof m.content === "string" ? m.content : m.content.map((c) => (c.type === "text" ? c.text : "")).join("")).replace(/^\[from parent "[^\n]*\]\n/, "");
  };
  const llm = (key: string): FakeLlm => {
    let l = byFirst.get(key);
    if (!l) byFirst.set(key, (l = createFakeLlm()));
    return l;
  };
  const streamFn: StreamFn = (model, ctx, opts) => llm(firstText(ctx)).streamFn(model, ctx, opts);
  return { llm, streamFn };
}

function setup(opts: Partial<SessionManagerOptions> = {}) {
  const llms = routedLlm();
  const events: ServerMessage[] = [];
  const manager = new SessionManager({
    streamFn: llms.streamFn,
    modelFactory: (id) => localModel(id, 4096, "http://llm.test/v1"),
    // Groups on demand (TOOL-173): the start fits a 4K window again.
    toolGroups: {},
    toolsFactory: createTools,
    worktreesDir: worktrees,
    maxConcurrent: 10,
    ...opts,
  });
  manager.subscribe((m) => events.push(m));
  managers.push(manager);
  return { ...llms, manager, events };
}

const FINAL: SessionStatus[] = ["done", "error", "stopped"];

async function until<T>(fn: () => T | undefined | false, what: string): Promise<T> {
  for (let i = 0; i < 1500; i++) {
    const v = fn();
    if (v) return v;
    await Bun.sleep(2);
  }
  throw new Error(`timeout: ${what}`);
}

const settled = (m: SessionManager, id: string) =>
  until(() => {
    const s = m.get(id);
    return s && FINAL.includes(s.status) ? s : undefined;
  }, `session ${id} settles`);

const waiting = (m: SessionManager, id: string) =>
  until(() => {
    const s = m.get(id);
    return s?.status === "waiting" && s.permissionRequest ? s : undefined;
  }, `session ${id} waits`);

function toolResults(m: SessionManager, id: string): Extract<ChatMessage, { role: "toolResult" }>[] {
  return m.snapshot(id).filter((x): x is Extract<ChatMessage, { role: "toolResult" }> => x.role === "toolResult");
}

const bash = (command: string) => ({ name: "bash", args: { command } });
const read = (path: string, extra: Record<string, unknown> = {}) => ({ name: "read", args: { path, ...extra } });

async function create(m: SessionManager, prompt: string, permissionMode: PermissionMode = "bypass") {
  return m.create({ cwd: repo, prompt, model: "m", permissionMode });
}

const assistants = (m: SessionManager, id: string) =>
  m.snapshot(id).filter((x): x is Extract<ChatMessage, { role: "assistant" }> => x.role === "assistant");

describe("ToolLoopGuard", () => {
  test("thresholds in one place: block from the 3rd identical call, stop at the 5th", () => {
    expect([LOOP_BLOCK_AT, LOOP_STOP_AT]).toEqual([3, 5]);
    const g = new ToolLoopGuard();
    const verdicts = [1, 2, 3, 4, 5, 6].map(() => g.check("mcp_search", { query: "issues" }));
    expect(verdicts).toEqual([
      { action: "run" },
      { action: "run" },
      { action: "block", count: 3 },
      { action: "block", count: 4 },
      { action: "stop", count: 5 },
      { action: "stop", count: 6 },
    ]);
  });

  test("same arguments after JSON normalization: key order does not matter, values do", () => {
    expect(canonicalJson({ b: 1, a: { d: [2, { y: 1, x: 0 }], c: null } })).toBe('{"a":{"c":null,"d":[2,{"x":0,"y":1}]},"b":1}');
    const g = new ToolLoopGuard();
    g.check("read", { path: "a", offset: 1 });
    g.check("read", { offset: 1, path: "a" });
    expect(g.check("read", { offset: 1, path: "a" })).toEqual({ action: "block", count: 3 });
    // Another value, another tool with the same arguments: another call.
    expect(g.check("read", { offset: 2, path: "a" })).toEqual({ action: "run" });
    expect(g.check("write", { offset: 2, path: "a" })).toEqual({ action: "run" });
    // No arguments and empty arguments are the same call.
    g.check("ls", undefined);
    g.check("ls", {});
    expect(g.check("ls", {})).toEqual({ action: "block", count: 3 });
  });

  test("a key `__proto__` is a key like any other", () => {
    const a = JSON.parse('{"__proto__": {"x": 1}, "q": "a"}');
    const b = JSON.parse('{"__proto__": {"x": 2}, "q": "a"}');
    expect(canonicalJson(a)).toBe('{"__proto__":{"x":1},"q":"a"}');
    const g = new ToolLoopGuard();
    g.check("t", a);
    g.check("t", b);
    expect(g.check("t", a)).toEqual({ action: "run" });
  });

  test("arguments too deep to compare run as a call of their own", () => {
    let deep: unknown = 1;
    for (let i = 0; i < 200_000; i++) deep = { a: deep };
    const g = new ToolLoopGuard();
    g.check("t", {});
    g.check("t", {});
    expect(g.check("t", deep)).toEqual({ action: "run" });
    expect(g.check("t", {})).toEqual({ action: "run" });
  });

  test("another call or a reset starts the count again", () => {
    const g = new ToolLoopGuard();
    g.check("read", { path: "a" });
    g.check("read", { path: "a" });
    g.check("read", { path: "b" });
    expect(g.check("read", { path: "a" })).toEqual({ action: "run" });
    expect(g.check("read", { path: "a" })).toEqual({ action: "run" });
    g.reset();
    expect(g.check("read", { path: "a" })).toEqual({ action: "run" });
  });
});

describe("loopHintText (POLISH-068)", () => {
  test("mcp_search: call the tool found from script, mcp_describe first when its arguments are unknown", () => {
    const hint = loopHintText("mcp_search", 3);
    expect(hint).toContain("this is call 3 in a row of mcp_search with the same arguments");
    expect(hint).toContain("do not run it again");
    expect(hint).toContain("If the result lists the tool you need, call it from the script tool");
    expect(hint).toContain("`await mcp.<server>.<tool>(args)`");
    expect(hint).toContain("call mcp_describe with its name first, then script");
    // A search that found nothing: other words or telling the user, not a call of a tool it never found.
    expect(hint).toContain("If the result lists no tool that fits, the search shows only its best matches: search with other words");
    expect(hint).toContain("only one server's tools (server), or more matches (limit)");
    expect(hint).toContain("say that no MCP tool does this only when those searches do not find one either");
    expect(hint).not.toContain("take a different step");
  });

  test("read: another range or another file", () => {
    const hint = loopHintText("read", 4);
    expect(hint).toContain("this is call 4 in a row of read with the same arguments");
    expect(hint).toContain("read another range (other offset and limit)");
    expect(hint).toContain("read another file");
    expect(hint).not.toContain("mcp_describe");
  });

  test("mcp_describe with ready calls (MCP-110): the description is above, call the tool now", () => {
    const calls = 'Call it in the script tool\'s code:\nreturn await mcp.linear.list_issues({ team: "<team>" });\n(fill in real values for the placeholders). Or call it directly as the tool mcp__linear__list_issues, from your next step until the end of this turn.';
    const hint = loopHintText("mcp_describe", 3, calls);
    expect(hint).toBe(
      "Not run: this is call 3 in a row of mcp_describe with the same arguments, and its result is already above. " +
        `The description is already above; do not describe the tool again, call it now. ${calls}`,
    );
  });

  test("other tools keep the generic hint", () => {
    for (const tool of ["bash", "script", "mcp_describe", "mcp__github__list_issues", "no_such_tool"]) {
      const hint = loopHintText(tool, 3);
      expect(hint).toBe(
        `Not run: this is call 3 in a row of ${tool} with the same arguments, and its result is already above. ` +
          "Repeating it gives nothing new. Use the result you have and take a different step (another tool, other arguments, or answer the user).",
      );
    }
  });
});

/** Code Mode's search as the session's MCP tool set gives it (no real server). */
const fakeSearch: AgentTool<any> = {
  name: "mcp_search",
  label: "MCP search",
  description: "Search MCP tools",
  parameters: Type.Object({ query: Type.String() }),
  async execute() {
    return { content: [{ type: "text", text: "1 tool:\nmcp.github.list_issues: List issues" }], details: {} };
  },
};

/** The MCP tool set of a session in Code Mode: `mcp_search`, and `script` can call `mcp.github.list_issues`. */
function fakeCodeMode() {
  const info = { server: "github", scope: "global" as const, tool: "list_issues", readOnly: true };
  const code = [
    { ...info, name: "mcp__github__list_issues", description: "List issues", parameters: { type: "object" }, invoke: async () => [] },
  ];
  return async () => ({ tools: [fakeSearch], calls: new Map([["mcp__github__list_issues", info]]), code, root: repo });
}

/** A direct MCP tool `mcp__github__list_issues` (server `github`, tool `list_issues`), no real server. */
function fakeMcpTools() {
  const tool: AgentTool<any> = {
    name: "mcp__github__list_issues",
    label: "github: list_issues",
    description: "List issues",
    parameters: Type.Object({ state: Type.Optional(Type.String()) }),
    async execute() {
      return { content: [{ type: "text", text: "[]" }], details: {} };
    },
  };
  const info = { server: "github", scope: "global" as const, tool: "list_issues", readOnly: true };
  return async () => ({ tools: [tool], calls: new Map([[tool.name, info]]), root: repo });
}

describe("loop guard in a session", () => {
  test("the 3rd and 4th repeats do not run and the model reads a hint; the 5th stops the turn", async () => {
    const { manager, llm } = setup();
    const call = bash("echo x >> n.txt");
    llm("loop").reply(
      { toolCalls: [call] },
      { toolCalls: [call] },
      { toolCalls: [call] },
      { toolCalls: [call] },
      { toolCalls: [call] },
      { text: ["never asked"] },
    );
    const s = await create(manager, "loop");
    const done = await settled(manager, s.id);
    expect(done.status).toBe("error");
    expect(done.error).toEqual({ code: "tool_loop", params: { tool: "bash", count: 5 } });
    // Only the first two ran.
    expect(await readFile(join(done.cwd, "n.txt"), "utf8")).toBe("x\nx\n");
    const results = toolResults(manager, s.id);
    expect(results.map((r) => r.isError)).toEqual([false, false, true, true, true]);
    expect(results[2]!.text).toContain("Not run: this is call 3 in a row of bash with the same arguments");
    expect(results[3]!.text).toContain("call 4 in a row");
    expect(results[4]!.text).toContain("bash was called 5 times in a row with the same arguments, so the turn was stopped");
    // The model read the hint; after the 5th it is not asked again.
    expect(JSON.stringify(llm("loop").calls[3]!.messages)).toContain("take a different step");
    expect(llm("loop").calls).toHaveLength(5);
    // The transcript ends with the failed reply that says why (as other stopped turns).
    const last = assistants(manager, s.id).at(-1)!;
    expect(last.error).toEqual({ code: "tool_loop", params: { tool: "bash", count: 5 } });
    expect(last.toolCalls).toEqual([]);
  });

  test("the session stays usable: the next prompt runs, the count starts again", async () => {
    const { manager, llm } = setup();
    const call = read("a.txt");
    llm("again").reply(...Array.from({ length: 5 }, () => ({ toolCalls: [call] })));
    const s = await create(manager, "again");
    expect((await settled(manager, s.id)).status).toBe("error");
    llm("again").reply({ toolCalls: [call] }, { toolCalls: [call] }, { text: ["Read it."] });
    manager.prompt(s.id, "try once more");
    await until(() => manager.get(s.id)?.status === "running" || manager.get(s.id)?.status === "done", "runs again");
    const done = await settled(manager, s.id);
    expect(done.status).toBe("done");
    expect(done.error).toBeUndefined();
    expect(toolResults(manager, s.id).slice(-2).map((r) => r.isError)).toEqual([false, false]);
  });

  test("another call between the repeats resets the count", async () => {
    const { manager, llm } = setup();
    const a = bash("echo a >> n.txt");
    const b = bash("echo b >> n.txt");
    llm("mixed").reply({ toolCalls: [a] }, { toolCalls: [a] }, { toolCalls: [b] }, { toolCalls: [a] }, { toolCalls: [a] }, { text: ["done"] });
    const s = await create(manager, "mixed");
    const done = await settled(manager, s.id);
    expect(done.status).toBe("done");
    expect(await readFile(join(done.cwd, "n.txt"), "utf8")).toBe("a\na\nb\na\na\n");
    expect(toolResults(manager, s.id).every((r) => !r.isError)).toBe(true);
  });

  test("identical calls in one reply count too; calls after the stop in that reply do not run", async () => {
    const { manager, llm } = setup();
    const call = bash("echo x >> n.txt");
    llm("batch").reply({ toolCalls: [call, call, call, call, call, bash("echo y >> n.txt")] }, { text: ["never asked"] });
    const s = await create(manager, "batch");
    const done = await settled(manager, s.id);
    expect(done.error?.code).toBe("tool_loop");
    expect(await readFile(join(done.cwd, "n.txt"), "utf8")).toBe("x\nx\n");
    const results = toolResults(manager, s.id);
    expect(results.map((r) => r.isError)).toEqual([false, false, true, true, true, true]);
    expect(results[5]!.text).toContain("so the turn was stopped");
  });

  test("calls without ids (all \"\") each get their own verdict", async () => {
    const { manager, llm } = setup();
    const call = bash("echo x >> n.txt");
    llm("blank").reply({ toolCalls: [call, call, call, bash("echo y >> n.txt")], blankIds: true }, { text: ["done"] });
    const s = await create(manager, "blank");
    const done = await settled(manager, s.id);
    expect(done.status).toBe("done");
    expect(await readFile(join(done.cwd, "n.txt"), "utf8")).toBe("x\nx\ny\n");
  });

  test("a user message mid-run resets the count", async () => {
    const { manager, llm } = setup();
    const call = read("a.txt");
    const gate = deferred();
    llm("follow").reply(
      { toolCalls: [call] },
      { toolCalls: [call], gate: gate.promise },
      { text: ["Read it twice."] },
      // After the user's follow-up: two more of the same call run (without the reset the first would not).
      { toolCalls: [call] },
      { toolCalls: [call] },
      { text: ["ok"] },
    );
    const s = await create(manager, "follow");
    await llm("follow").waitForCall(2);
    manager.prompt(s.id, "read it again");
    gate.resolve();
    const done = await settled(manager, s.id);
    expect(done.status).toBe("done");
    const results = toolResults(manager, s.id);
    expect(results).toHaveLength(4);
    expect(results.every((r) => !r.isError)).toBe(true);
  });

  test("repeats of an unknown tool or bad arguments count too (in the reply's order)", async () => {
    const { manager, llm } = setup();
    const ghost = { name: "no_such_tool", args: { q: 1 } };
    llm("ghost").reply(...Array.from({ length: 5 }, () => ({ toolCalls: [ghost] })), { text: ["never asked"] });
    const s = await create(manager, "ghost");
    const done = await settled(manager, s.id);
    expect(done.error).toEqual({ code: "tool_loop", params: { tool: "no_such_tool", count: 5 } });
    expect(llm("ghost").calls).toHaveLength(5);

    // A, unknown, A, unknown, A: never two in a row, all run.
    const a = bash("echo a >> n.txt");
    llm("between").reply({ toolCalls: [a] }, { toolCalls: [ghost] }, { toolCalls: [a] }, { toolCalls: [ghost] }, { toolCalls: [a] }, { text: ["done"] });
    const s2 = await create(manager, "between");
    const done2 = await settled(manager, s2.id);
    expect(done2.status).toBe("done");
    expect(await readFile(join(done2.cwd, "n.txt"), "utf8")).toBe("a\na\na\n");
  });

  test("a parent's message that arrives with the stopping repeat is answered, not swallowed", async () => {
    const { manager, llm } = setup();
    const parent = await create(manager, "parent");
    await settled(manager, parent.id);
    const call = read("a.txt");
    const gate = deferred();
    llm("chip loop").reply(
      ...Array.from({ length: 4 }, () => ({ toolCalls: [call] })),
      { toolCalls: [call], gate: gate.promise },
      { text: ["Stopped repeating."] },
    );
    const chip = await manager.create({ cwd: repo, prompt: "chip loop", model: "m", parentId: parent.id });
    await llm("chip loop").waitForCall(5);
    expect(manager.messageTask(parent.id, chip.id, "stop repeating").steered).toBe(true);
    gate.resolve();
    const done = await settled(manager, chip.id);
    expect(done.status).toBe("done");
    expect(done.recap).toBe("Stopped repeating.");
    expect(llm("chip loop").calls).toHaveLength(6);
    expect(JSON.stringify(llm("chip loop").calls[5]!.messages)).toContain("stop repeating");
  });

  test("a refused repeat asks the user nothing (ask mode)", async () => {
    const { manager, llm, events } = setup();
    const call = bash("echo hi");
    llm("asks").reply({ toolCalls: [call] }, { toolCalls: [call] }, { toolCalls: [call] }, { text: ["stopping"] });
    const s = await create(manager, "asks", "ask");
    for (let i = 0; i < 2; i++) {
      const w = await waiting(manager, s.id);
      await manager.permissionReply(s.id, w.permissionRequest!.id, "once");
      await until(() => manager.get(s.id)?.status !== "waiting" || manager.get(s.id)?.permissionRequest?.id !== w.permissionRequest!.id, "answered");
    }
    const done = await settled(manager, s.id);
    expect(done.status).toBe("done");
    expect(events.filter((e) => e.t === "permissionRequest")).toHaveLength(2);
    expect(toolResults(manager, s.id).map((r) => r.isError)).toEqual([false, false, true]);
  });
});

describe("tool_loop params and hints in a session (POLISH-068)", () => {
  test("a direct MCP tool: the stop carries its server and its own name", async () => {
    const { manager, llm } = setup({ mcpTools: fakeMcpTools() });
    const call = { name: "mcp__github__list_issues", args: { state: "open" } };
    llm("mcp").reply(...Array.from({ length: 5 }, () => ({ toolCalls: [call] })), { text: ["never asked"] });
    const s = await create(manager, "mcp");
    const done = await settled(manager, s.id);
    const params = { tool: "mcp__github__list_issues", count: 5, server: "github", mcpTool: "list_issues" };
    expect(done.error).toEqual({ code: "tool_loop", params });
    expect(assistants(manager, s.id).at(-1)!.error).toEqual({ code: "tool_loop", params });
    // The generic hint for it.
    expect(toolResults(manager, s.id)[2]!.text).toContain("take a different step");
  });

  test("read: the pi name only, its own hint", async () => {
    const { manager, llm } = setup();
    const call = read("a.txt", { offset: 1, limit: 10 });
    llm("reads").reply(...Array.from({ length: 5 }, () => ({ toolCalls: [call] })), { text: ["never asked"] });
    const s = await create(manager, "reads");
    const done = await settled(manager, s.id);
    expect(done.error).toEqual({ code: "tool_loop", params: { tool: "read", count: 5 } });
    const results = toolResults(manager, s.id);
    expect(results[2]!.text).toContain("read another range (other offset and limit)");
    expect(JSON.stringify(llm("reads").calls[3]!.messages)).toContain("read another file");

  });

  test("script in Code Mode: the first two run, the stop names script only", async () => {
    const { manager, llm } = setup({ mcpTools: fakeCodeMode() });
    const code = { name: "script", args: { code: "return 1" } };
    llm("scripts").reply(...Array.from({ length: 5 }, () => ({ toolCalls: [code] })), { text: ["never asked"] });
    const s = await create(manager, "scripts");
    expect((await settled(manager, s.id)).error).toEqual({ code: "tool_loop", params: { tool: "script", count: 5 } });
    const results = toolResults(manager, s.id);
    expect(results.map((r) => r.isError)).toEqual([false, false, true, true, true]);
    expect(results[2]!.text).toContain("take a different step");
  });

  test("mcp_search gets the hint to call the found tool from script", async () => {
    const { manager, llm } = setup({ mcpTools: fakeCodeMode() });
    const call = { name: "mcp_search", args: { query: "issues" } };
    llm("search").reply(...Array.from({ length: 5 }, () => ({ toolCalls: [call] })), { text: ["never asked"] });
    const s = await create(manager, "search");
    const done = await settled(manager, s.id);
    expect(done.error).toEqual({ code: "tool_loop", params: { tool: "mcp_search", count: 5 } });
    const results = toolResults(manager, s.id);
    expect(results[2]!.text).toContain("If the result lists the tool you need, call it from the script tool");
    expect(results[3]!.text).toContain("call mcp_describe with its name first");
  });
});
