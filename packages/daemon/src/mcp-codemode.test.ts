// Code Mode in sessions (MCP-050): a fake LLM (`streamFn`) and the stdio fake MCP server. Over the threshold
// the model gets `mcp_search`, `mcp_describe` and `script` instead of the MCP tools and the system prompt its
// section; the modes switch it; a script finds and calls MCP tools; each call from a script passes the
// permission check (Ask, Auto, deny, «Всегда»), is sent to clients nested in the `script` call and kept in
// its result; a long script holds up no other session, and «Стоп» ends it.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StreamFn } from "@mariozechner/pi-agent-core";
import type { Context } from "@mariozechner/pi-ai";
import { estimateOverhead } from "./compaction/core.ts";
import { gitOk } from "./git.ts";
import { McpManager } from "./mcp/manager.ts";
import { McpRegistry } from "./mcp/registry.ts";
import { sessionMcpRevision, sessionMcpTools } from "./mcp/tools.ts";
import { localModel } from "./models.ts";
import { PermissionRules } from "./permissions/store.ts";
import { systemPromptBuilder } from "./prompts/index.ts";
import type { ChatMessage, McpToolSettings, PermissionMode, ServerMessage, SessionStatus } from "./protocol.ts";
import { SessionManager, type SessionManagerOptions } from "./sessions.ts";
import { FAKE_MCP_STDIO } from "./testing/fake-mcp.ts";
import { createFakeLlm, type FakeLlm } from "./testing/fake-llm.ts";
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
const managers: SessionManager[] = [];
const mcps: McpManager[] = [];

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "gremlin-codemode-")));
  repo = join(root, "repo");
  await mkdir(repo);
  await gitOk(repo, ["init", "-q", "-b", "main"]);
  await writeFile(join(repo, "a.txt"), "base\n");
  await gitOk(repo, ["add", "-A"]);
  await gitOk(repo, ["commit", "-q", "-m", "initial"]);
});

afterEach(async () => {
  for (const m of managers.splice(0)) await m.shutdown();
  for (const m of mcps.splice(0)) await m.close();
  await rm(root, { recursive: true, force: true });
});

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

async function setup(settings: Partial<McpToolSettings> = { mode: "code" }, session: Partial<SessionManagerOptions> = {}) {
  const { registry } = await McpRegistry.load({});
  const mcp = new McpManager({
    registry,
    fallbackCwd: root,
    env: {},
    idleMs: 0,
    instance: { restartDelaysMs: [100], startTimeoutMs: 10_000, listChangedDebounceMs: 0, log: () => {} },
  });
  mcps.push(mcp);
  await registry.add("fake", { command: process.execPath, args: [FAKE_MCP_STDIO], env: { FAKE_MCP_RICH: "1" } });
  await registry.setSettings(settings);
  const llms = routedLlm();
  const events: ServerMessage[] = [];
  const manager = new SessionManager({
    streamFn: llms.streamFn,
    // The tools' definitions and the system prompt (dev_server included, BRW-155) leave a 4096 window too little room.
    modelFactory: (id) => localModel(id, 8192, "http://llm.test/v1"),
    toolsFactory: createTools,
    systemPrompt: systemPromptBuilder(),
    maxConcurrent: 10,
    worktreesDir: join(root, "home", "worktrees"),
    mcpTools: sessionMcpTools(mcp, () => registry.settings()),
    mcpServerRevision: sessionMcpRevision(mcp),
    ...session,
  });
  manager.subscribe((e) => events.push(e));
  managers.push(manager);
  return { ...llms, manager, registry, events };
}

const FINAL: SessionStatus[] = ["done", "error", "stopped"];

async function until<T>(fn: () => T | undefined | false | Promise<T | undefined | false>, what: string, ms = 10_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timeout: ${what}`);
    await Bun.sleep(5);
  }
}

const settled = (m: SessionManager, id: string, ms?: number) =>
  until(
    () => {
      const s = m.get(id);
      return s && FINAL.includes(s.status) ? s : undefined;
    },
    `session ${id} settles`,
    ms,
  );

const waitingFor = (m: SessionManager, id: string, tool: string) =>
  until(() => {
    const s = m.get(id);
    return s?.status === "waiting" && s.permissionRequest?.tool === tool ? s : undefined;
  }, `session ${id} waits for ${tool}`);

type ToolResult = Extract<ChatMessage, { role: "toolResult" }>;
const toolResults = (m: SessionManager, id: string): ToolResult[] => m.snapshot(id).filter((x): x is ToolResult => x.role === "toolResult");
const create = (m: SessionManager, prompt: string, permissionMode: PermissionMode = "bypass") => m.create({ cwd: repo, prompt, model: "m", permissionMode });
const script = (code: string) => ({ name: "script", args: { code } });
const toolNames = (ctx: Context | undefined) => (ctx?.tools ?? []).map((t) => t.name);

describe("switching by the threshold and the modes", () => {
  test("over the threshold: search, describe and script instead of the MCP tools, and the prompt section", async () => {
    const { manager, llm } = await setup({ mode: "auto", threshold: 5 });
    const s = await create(manager, "over");
    await settled(manager, s.id);
    const ctx = llm("over").calls[0]!;
    expect(toolNames(ctx)).toEqual(["read", "write", "edit", "bash", "start_task", "message_task", "list_tasks", "start_subagent", "list_subagents", "ask_user", "chapter", "update_plan", "propose_chip", "turn_summary", "design_list", "design_read", "design_edit", "design_insert", "design_remove", "design_show", "dev_server", "role_switch", "script", "mcp_search", "mcp_describe"]);
    const scriptTool = ctx.tools!.find((t) => t.name === "script")!;
    expect(scriptTool.description).toContain("MCP servers: fake (12 tools).");
    expect(ctx.systemPrompt).toContain("# MCP tools and scripts");
    expect(ctx.systemPrompt!.indexOf("# MCP tools and scripts")).toBeLessThan(ctx.systemPrompt!.indexOf("# Rules"));
  });

  test("the context fill counts search, describe and script as MCP tool definitions, the rest as own (PANEL-090)", async () => {
    const { manager, llm } = await setup({ mode: "code" });
    const s = await create(manager, "fill");
    await settled(manager, s.id);
    const ctx = llm("fill").calls[0]!;
    const isMcp = (n: string) => n === "script" || n === "mcp_search" || n === "mcp_describe";
    const mcpTools = ctx.tools!.filter((t) => isMcp(t.name));
    const ownTools = ctx.tools!.filter((t) => !isMcp(t.name));
    const c = manager.get(s.id)!.context!;
    const sum = (o: typeof c.categories) => o.messages + o.toolOutput + o.tools + o.mcpTools + o.systemPrompt;
    expect(sum(c.categories)).toBe(c.tokens);
    expect(c.categories.mcpTools / c.categories.tools).toBeCloseTo(estimateOverhead("", mcpTools) / estimateOverhead("", ownTools), 1);
  });

  test("up to the threshold and in mode direct: the MCP tools directly, no script, no section; the next turn follows a change", async () => {
    const { manager, llm, registry } = await setup({ mode: "auto", threshold: 20 });
    const s = await create(manager, "under");
    await settled(manager, s.id);
    const first = llm("under").calls[0]!;
    expect(toolNames(first)).toContain("mcp__fake__echo");
    expect(toolNames(first)).not.toContain("script");
    expect(first.systemPrompt).not.toContain("# MCP tools and scripts");
    await registry.setSettings({ mode: "code" });
    await manager.prompt(s.id, "next");
    await settled(manager, s.id);
    await until(() => llm("under").calls.length >= 2, "second turn");
    const second = llm("under").calls[1]!;
    expect(toolNames(second).filter((n) => n.startsWith("mcp"))).toEqual(["mcp_search", "mcp_describe"]);
    expect(second.systemPrompt).toContain("# MCP tools and scripts");
    await registry.setSettings({ mode: "direct", threshold: 1 });
    await manager.prompt(s.id, "third");
    await until(() => llm("under").calls.length >= 3, "third turn");
    expect(toolNames(llm("under").calls[2])).toContain("mcp__fake__echo");
    expect(toolNames(llm("under").calls[2])).not.toContain("script");
  });
});

describe("search, describe and a call from a script", () => {
  test("the model finds a tool, reads its arguments and calls it in a script; clients see the nested calls", async () => {
    // Not about compaction: a window where the four replies stay under the threshold (CHAT-099 grew the root prompt).
    const { manager, llm, events } = await setup({ mode: "code" }, { modelFactory: (id) => localModel(id, 8192, "http://llm.test/v1") });
    llm("find").reply(
      { toolCalls: [{ name: "mcp_search", args: { query: "echo text" } }] },
      { toolCalls: [{ name: "mcp_describe", args: { tools: ["mcp.fake.echo"] } }] },
      { toolCalls: [script(`const a = await mcp.fake.echo({ text: "hello" }); const s = await mcp.fake.structured(); const f = await read("a.txt"); return { a, n: s.n, f };`)] },
      { text: ["done"] },
    );
    const s = await create(manager, "find");
    expect((await settled(manager, s.id)).status).toBe("done");
    const [search, describeResult, run] = toolResults(manager, s.id);
    expect(search!.text).toContain("mcp.fake.echo - Returns the text. (read-only)");
    expect(describeResult!.text).toContain("mcp.fake.echo(args: {\n  text: string;\n}): Promise<Record<string, any> | any[] | string>;");
    expect(run).toMatchObject({ toolName: "script", isError: false });
    expect(run!.text).toStartWith('{\n  "a": "hello",\n  "n": 42,\n  "f": "base\\n"\n}');
    const id = run!.toolCallId;
    expect(run!.calls).toEqual([
      // What each call gave the script (MCP-055): text as it is, a value as JSON.
      { id: `${id}.1`, name: "mcp__fake__echo", args: '{"text":"hello"}', ok: true, mcp: { server: "fake", tool: "echo" }, result: "hello" },
      { id: `${id}.2`, name: "mcp__fake__structured", args: "{}", ok: true, mcp: { server: "fake", tool: "structured" }, result: '{\n  "n": 42\n}' },
      { id: `${id}.3`, name: "read", args: '{"path":"a.txt"}', ok: true, result: "base\n" },
    ]);
    const nested = events.filter((e) => (e.t === "toolStart" || e.t === "toolEnd") && "parentToolCallId" in e && e.parentToolCallId === id);
    expect(nested.map((e) => [e.t, (e as { toolCallId: string }).toolCallId])).toEqual([
      ["toolStart", `${id}.1`],
      ["toolEnd", `${id}.1`],
      ["toolStart", `${id}.2`],
      ["toolEnd", `${id}.2`],
      ["toolStart", `${id}.3`],
      ["toolEnd", `${id}.3`],
    ]);
    expect(nested[0]).toMatchObject({ t: "toolStart", id: s.id, name: "mcp__fake__echo", args: { text: "hello" }, mcp: { server: "fake", tool: "echo" } });
    expect(nested[1]).toMatchObject({ t: "toolEnd", ok: true, mcp: { server: "fake", tool: "echo" }, result: "hello" });
    expect(nested[5]).toMatchObject({ t: "toolEnd", name: "read", ok: true, result: "base\n" });
    expect("mcp" in nested[4]!).toBe(false);
    // The model saw only what the script returned.
    expect(JSON.stringify(llm("find").calls[3]!.messages.at(-1))).toContain('\\"a\\": \\"hello\\"');
  });

  test("a failed script keeps its calls in its result; a server error reaches the script as an exception", async () => {
    const { manager, llm } = await setup();
    llm("fail").reply(
      { toolCalls: [script(`let e1; try { await mcp.fake.fail(); } catch (e) { e1 = e.message; } await mcp.fake.echo({ text: e1 }); throw new Error("stop here");`)] },
      { text: ["ok"] },
    );
    const s = await create(manager, "fail");
    await settled(manager, s.id);
    const [r] = toolResults(manager, s.id);
    expect(r!.isError).toBe(true);
    expect(r!.text).toStartWith("Script failed (error): Error: stop here");
    expect(r!.calls!.map((c) => [c.name, c.ok, c.error, c.result])).toEqual([
      // A failed call has its error, no result.
      ["mcp__fake__fail", false, 'MCP tool "fail" of server "fake" returned an error:', undefined],
      ["mcp__fake__echo", true, undefined, 'MCP tool "fail" of server "fake" returned an error:\nit failed'],
    ]);
    // Kept on disk too: the transcript is rebuilt from the saved messages.
    expect(manager.snapshot(s.id).find((m) => m.role === "toolResult")).toMatchObject({ calls: [{ ok: false }, { ok: true }] });
  });
});

describe("permissions of calls from a script", () => {
  test("Ask: each call waits with a card naming the script call; once runs it, deny reaches the script; no card for script itself", async () => {
    const { manager, llm } = await setup();
    llm("ask").reply(
      {
        toolCalls: [
          script(`const a = await mcp.fake.echo({ text: "x" });
            let denied; try { await mcp.fake.write_note({ text: "n" }); } catch (e) { denied = e.message.split(".")[0]; }
            return { a, denied };`),
        ],
      },
      { text: ["ok"] },
    );
    const s = await create(manager, "ask", "ask");
    const w = await waitingFor(manager, s.id, "mcp__fake__echo");
    const scriptCallId = w.permissionRequest!.parentToolCallId!;
    expect(w.permissionRequest).toMatchObject({
      toolCallId: `${scriptCallId}.1`,
      parentToolCallId: scriptCallId,
      args: { text: "x" },
      reasons: [{ code: "mcp_tool", params: { server: "fake", tool: "echo" } }],
      alwaysRules: [{ kind: "mcpTool", scope: "global", server: "fake", tool: "echo" }],
      mcp: { server: "fake", scope: "global", tool: "echo" },
    });
    await manager.permissionReply(s.id, w.permissionRequest!.id, "once");
    const w2 = await waitingFor(manager, s.id, "mcp__fake__write_note");
    expect(w2.permissionRequest!.toolCallId).toBe(`${scriptCallId}.2`);
    await manager.permissionReply(s.id, w2.permissionRequest!.id, "deny");
    expect((await settled(manager, s.id)).status).toBe("done");
    const [r] = toolResults(manager, s.id);
    expect(r!.text).toStartWith('{\n  "a": "x",\n  "denied": "Permission denied: the user did not allow this mcp__fake__write_note call, so it was not run"\n}');
  });

  test("Auto: read-only tools run, others ask; «Всегда» from a script's card lets later calls of that tool through", async () => {
    const rules = new PermissionRules();
    const { manager, llm } = await setup({ mode: "code" }, { permissions: rules });
    llm("auto").reply(
      { toolCalls: [script(`await mcp.fake.echo({ text: "ro" }); await mcp.fake.write_note({ text: "1" }); return await mcp.fake.write_note({ text: "2" });`)] },
      { text: ["ok"] },
    );
    const s = await create(manager, "auto", "auto");
    const w = await waitingFor(manager, s.id, "mcp__fake__write_note");
    expect(w.permissionRequest!.reasons).toEqual([{ code: "mcp_not_read_only", params: { server: "fake", tool: "write_note" } }]);
    await manager.permissionReply(s.id, w.permissionRequest!.id, "always");
    expect(rules.projectRules(repo)).toEqual([expect.objectContaining({ kind: "mcpTool", scope: "global", server: "fake", tool: "write_note" })]);
    expect((await settled(manager, s.id)).status).toBe("done");
    const [r] = toolResults(manager, s.id);
    expect(r!.text).toStartWith("noted 2");
    expect(r!.calls!.map((c) => c.ok)).toEqual([true, true, true]);
  });

  test("built-in tools in a script are checked like direct calls: a write outside the worktree is a red card", async () => {
    const { manager, llm } = await setup();
    const outside = join(root, "outside.txt");
    llm("red").reply({ toolCalls: [script(`await write(${JSON.stringify(outside)}, "x"); return "wrote";`)] }, { text: ["ok"] });
    const s = await create(manager, "red", "auto");
    const w = await waitingFor(manager, s.id, "write");
    expect(w.permissionRequest).toMatchObject({ dangerous: true, reasons: [{ code: "outside_worktree" }] });
    expect(w.permissionRequest!.parentToolCallId).toBeString();
    await manager.permissionReply(s.id, w.permissionRequest!.id, "deny");
    await settled(manager, s.id);
    expect(await readFile(outside, "utf8").catch(() => null)).toBeNull();
    expect(toolResults(manager, s.id)[0]!.isError).toBe(true);
  });
});

describe("run slots", () => {
  test("a script that ends while its call waits for permission takes a slot again before the turn goes on", async () => {
    const { manager, llm } = await setup({ mode: "code" }, { maxConcurrent: 1 });
    llm("first").reply({ toolCalls: [script(`mcp.fake.write_note({ text: "never awaited" }); const end = Date.now() + 3000; while (Date.now() < end) {} return "early";`)] }, { text: ["first done"] });
    const first = await create(manager, "first", "ask");
    await waitingFor(manager, first.id, "mcp__fake__write_note");
    // While it waits for the user, its slot goes to another session, which holds it.
    const hold = Promise.withResolvers<void>();
    llm("second").reply({ gate: hold.promise, text: ["second done"] });
    const second = await create(manager, "second");
    await until(() => llm("second").calls.length >= 1, "second runs");
    // The script ended (it returned without awaiting): its pending card goes, the run waits for the slot.
    await until(() => manager.get(first.id)!.status === "running" && !manager.get(first.id)!.permissionRequest, "first resumes");
    await Bun.sleep(300);
    expect(llm("first").calls).toHaveLength(1);
    hold.resolve();
    expect((await settled(manager, second.id)).status).toBe("done");
    expect((await settled(manager, first.id)).status).toBe("done");
    expect(llm("first").calls).toHaveLength(2);
    expect(toolResults(manager, first.id)[0]!.calls).toEqual([expect.objectContaining({ name: "mcp__fake__write_note", ok: false, error: "Script ended before the call ran" })]);
  }, 20_000);
});

describe("run slots, codex round 2", () => {
  test("a call approved while the slot is taken, whose script then ends, still waits for the slot", async () => {
    const { manager, llm } = await setup({ mode: "code" }, { maxConcurrent: 1 });
    llm("first").reply({ toolCalls: [script(`mcp.fake.write_note({ text: "n" }); const end = Date.now() + 3000; while (Date.now() < end) {} return "early";`)] }, { text: ["first done"] });
    const first = await create(manager, "first", "ask");
    const w = await waitingFor(manager, first.id, "mcp__fake__write_note");
    const hold = Promise.withResolvers<void>();
    llm("second").reply({ gate: hold.promise, text: ["second done"] });
    const second = await create(manager, "second");
    await until(() => llm("second").calls.length >= 1, "second runs");
    // Approved while the other session holds the slot: the call waits for it, then the script ends.
    await manager.permissionReply(first.id, w.permissionRequest!.id, "once");
    await Bun.sleep(3500);
    expect(llm("first").calls).toHaveLength(1);
    hold.resolve();
    expect((await settled(manager, second.id)).status).toBe("done");
    expect((await settled(manager, first.id)).status).toBe("done");
    expect(llm("first").calls).toHaveLength(2);
  }, 20_000);
});

describe("the Worker", () => {
  test("a long script holds up no other session, and «Стоп» ends it at once", async () => {
    const { manager, llm } = await setup();
    llm("long").reply({ toolCalls: [script(`for (;;) {}`)] }, { text: ["never"] });
    llm("other").reply({ toolCalls: [script(`return await mcp.fake.echo({ text: "meanwhile" });`)] }, { text: ["other done"] });
    const long = await create(manager, "long");
    await until(() => llm("long").calls.length >= 1 && manager.get(long.id)!.status === "running", "long script runs");
    await Bun.sleep(200);
    const started = performance.now();
    const other = await create(manager, "other");
    expect((await settled(manager, other.id)).status).toBe("done");
    expect(toolResults(manager, other.id)[0]!.text).toStartWith("meanwhile");
    // Well within the script's CPU budget (10 s): the daemon's thread was free.
    expect(performance.now() - started).toBeLessThan(5_000);
    expect(manager.get(long.id)!.status).toBe("running");
    const stopAt = performance.now();
    manager.abort(long.id);
    expect((await settled(manager, long.id, 3_000)).status).toBe("stopped");
    expect(performance.now() - stopAt).toBeLessThan(1_000);
    expect(toolResults(manager, long.id)[0]).toMatchObject({ toolName: "script", isError: true });
  });
});

describe("described tools as direct tools (MCP-110)", () => {
  const direct = (ctx: Context | undefined) => toolNames(ctx).filter((n) => n.startsWith("mcp__"));

  test("a described tool is a direct tool from the next request to the turn's end, counted as an MCP tool; the next turn drops it", async () => {
    const { manager, llm, events } = await setup({ mode: "code" }, { modelFactory: (id) => localModel(id, 8192, "http://llm.test/v1") });
    llm("direct").reply(
      { toolCalls: [{ name: "mcp_describe", args: { tools: ["mcp.fake.echo"] } }] },
      { toolCalls: [{ name: "mcp__fake__echo", args: { text: "hi" } }] },
      { text: ["done"] },
    );
    const s = await create(manager, "direct");
    expect((await settled(manager, s.id)).status).toBe("done");
    const calls = llm("direct").calls;
    expect(direct(calls[0])).toEqual([]);
    expect(direct(calls[1])).toEqual(["mcp__fake__echo"]);
    expect(direct(calls[2])).toEqual(["mcp__fake__echo"]);
    // The same tool as in the direct mode: name, description and schema.
    const echo = calls[1]!.tools!.find((t) => t.name === "mcp__fake__echo")!;
    expect(echo.description).toBe('Returns the text. (MCP server "fake")');
    expect(echo.parameters).toMatchObject({ type: "object", properties: { text: { type: "string" } }, required: ["text"] });
    const [described, called] = toolResults(manager, s.id);
    expect(described!.text).toContain('Call it in the script tool\'s code:\nreturn await mcp.fake.echo({ text: "<text>" });');
    expect(described!.text).toContain("Or call it directly as the tool mcp__fake__echo, from your next step until the end of this turn.");
    expect(called).toMatchObject({ toolName: "mcp__fake__echo", isError: false, mcp: { server: "fake", tool: "echo" } });
    expect(called!.text).toStartWith("hi");
    // The «Контекст» block counted it with the MCP tools while the turn had it, and not after.
    const mcpFill = events.flatMap((e) => (e.t === "contextUsage" && e.id === s.id ? [e.context.categories.mcpTools] : []));
    expect(Math.max(...mcpFill)).toBeGreaterThan(mcpFill.at(-1)!);
    await manager.prompt(s.id, "next");
    await until(() => calls.length >= 4, "next turn");
    await settled(manager, s.id);
    expect(toolNames(calls[3])).toEqual(toolNames(calls[0]));
  });

  test("Auto: a direct call of a described tool passes the permission check like a direct MCP call", async () => {
    // The tools' definitions alone (the drawing tools included) take most of a 4096 window: 8192, like the tests above.
    const { manager, llm } = await setup({ mode: "code" }, { permissions: new PermissionRules(), modelFactory: (id) => localModel(id, 8192, "http://llm.test/v1") });
    llm("perm").reply(
      { toolCalls: [{ name: "mcp_describe", args: { tools: ["fake.echo", "fake.write_note"] } }] },
      {
        toolCalls: [
          { name: "mcp__fake__echo", args: { text: "ro" } },
          { name: "mcp__fake__write_note", args: { text: "n" } },
        ],
      },
      { text: ["ok"] },
    );
    const s = await create(manager, "perm", "auto");
    const w = await waitingFor(manager, s.id, "mcp__fake__write_note");
    expect(w.permissionRequest).toMatchObject({
      reasons: [{ code: "mcp_not_read_only", params: { server: "fake", tool: "write_note" } }],
      mcp: { server: "fake", scope: "global", tool: "write_note" },
    });
    expect(w.permissionRequest!.parentToolCallId).toBeUndefined();
    await manager.permissionReply(s.id, w.permissionRequest!.id, "deny");
    expect((await settled(manager, s.id)).status).toBe("done");
    const [, echo, note] = toolResults(manager, s.id);
    expect(echo).toMatchObject({ toolName: "mcp__fake__echo", isError: false });
    expect(note).toMatchObject({ toolName: "mcp__fake__write_note", isError: true });
  });

  test("at most 8 a turn: the oldest give way, a tool described again moves to the end", async () => {
    const { manager, llm } = await setup({ mode: "code" }, { modelFactory: (id) => localModel(id, 16384, "http://llm.test/v1") });
    const ten = ["big", "media", "structured", "shaped", "write_note", "echo", "slow", "crash", "env", "cwd"];
    llm("eight").reply(
      { toolCalls: [{ name: "mcp_describe", args: { tools: ten.map((t) => `mcp.fake.${t}`) } }] },
      { toolCalls: [{ name: "mcp_describe", args: { tools: ["mcp.fake.big"] } }] },
      { toolCalls: [{ name: "mcp_describe", args: { tools: ["mcp.fake.echo"] } }] },
      { text: ["ok"] },
    );
    const s = await create(manager, "eight");
    expect((await settled(manager, s.id)).status).toBe("done");
    const calls = llm("eight").calls;
    const names = (list: string[]) => list.map((t) => `mcp__fake__${t}`);
    expect(direct(calls[1])).toEqual(names(ten.slice(2)));
    expect(direct(calls[2])).toEqual(names(["shaped", "write_note", "echo", "slow", "crash", "env", "cwd", "big"]));
    expect(direct(calls[3])).toEqual(names(["shaped", "write_note", "slow", "crash", "env", "cwd", "big", "echo"]));
  });

  test("the third same mcp_describe is refused with the ready call and the direct name", async () => {
    const { manager, llm } = await setup({ mode: "code" }, { modelFactory: (id) => localModel(id, 8192, "http://llm.test/v1") });
    const again = { toolCalls: [{ name: "mcp_describe", args: { tools: ["mcp.fake.echo"] } }] };
    llm("again").reply(again, again, again, { text: ["ok"] });
    const s = await create(manager, "again");
    expect((await settled(manager, s.id)).status).toBe("done");
    const third = toolResults(manager, s.id)[2]!;
    expect(third.isError).toBe(true);
    expect(third.text).toStartWith("Not run: this is call 3 in a row of mcp_describe with the same arguments");
    expect(third.text).toContain("The description is already above; do not describe the tool again, call it now.");
    expect(third.text).toContain('return await mcp.fake.echo({ text: "<text>" });');
    expect(third.text).toContain("call it directly as the tool mcp__fake__echo");
  });

  test("without mcp_describe Code Mode stays as it was: the same tools in every request", async () => {
    const { manager, llm } = await setup({ mode: "code" }, { modelFactory: (id) => localModel(id, 8192, "http://llm.test/v1") });
    llm("plain").reply(
      { toolCalls: [{ name: "mcp_search", args: { query: "echo" } }] },
      { toolCalls: [script(`return await mcp.fake.echo({ text: "x" });`)] },
      { text: ["ok"] },
    );
    const s = await create(manager, "plain");
    expect((await settled(manager, s.id)).status).toBe("done");
    const calls = llm("plain").calls;
    expect(calls).toHaveLength(3);
    for (const c of calls) expect(toolNames(c)).toEqual(toolNames(calls[0]));
    expect(direct(calls[0])).toEqual([]);
    expect(toolNames(calls[0]).slice(-3)).toEqual(["script", "mcp_search", "mcp_describe"]);
  });
});

describe("token budget of the described tools (MCP-110)", () => {
  const direct = (ctx: Context | undefined) => toolNames(ctx).filter((n) => n.startsWith("mcp__"));
  const window = 8192;
  const model = { modelFactory: (id: string) => localModel(id, window, "http://llm.test/v1") };

  test("a tool over its share of the window stays script only, and its describe says so", async () => {
    // A share no tool fits in.
    const { manager, llm } = await setup({ mode: "code" }, { ...model, describedBudget: { tool: 1 / window, total: 0.15 } });
    llm("large").reply({ toolCalls: [{ name: "mcp_describe", args: { tools: ["mcp.fake.echo"] } }] }, { text: ["ok"] });
    const s = await create(manager, "large");
    expect((await settled(manager, s.id)).status).toBe("done");
    const calls = llm("large").calls;
    expect(direct(calls[1])).toEqual([]);
    const [described] = toolResults(manager, s.id);
    expect(described!.text).toContain('return await mcp.fake.echo({ text: "<text>" });');
    expect(described!.text).toContain("Not available as a direct tool, its definition is too large for the context: mcp.fake.echo; call it in the script tool.");
    expect(described!.text).not.toContain("call it directly");
  });

  test("the turn's tools together stay within their share: the oldest give way", async () => {
    // What each would cost, as the «Контекст» block counts it: from a turn with the default budget.
    const first = await setup({ mode: "code" }, model);
    first.llm("cost").reply({ toolCalls: [{ name: "mcp_describe", args: { tools: ["fake.echo", "fake.env", "fake.cwd"] } }] }, { text: ["ok"] });
    const s0 = await create(first.manager, "cost");
    await settled(first.manager, s0.id);
    const tools = first.llm("cost").calls[1]!.tools!;
    const cost = (n: string) => estimateOverhead("", [tools.find((t) => t.name === `mcp__fake__${n}`)!]);
    expect(direct(first.llm("cost").calls[1])).toEqual(["mcp__fake__echo", "mcp__fake__env", "mcp__fake__cwd"]);
    // A total that holds env and cwd, not echo too.
    const total = (cost("env") + cost("cwd") + 0.5) / window;
    expect(total * window).toBeLessThan(cost("echo") + cost("env") + cost("cwd"));
    const { manager, llm } = await setup({ mode: "code" }, { ...model, describedBudget: { tool: 1, total } });
    llm("total").reply(
      { toolCalls: [{ name: "mcp_describe", args: { tools: ["fake.echo", "fake.env", "fake.cwd"] } }] },
      { toolCalls: [{ name: "mcp__fake__cwd", args: {} }] },
      { text: ["ok"] },
    );
    const s = await create(manager, "total");
    expect((await settled(manager, s.id)).status).toBe("done");
    expect(direct(llm("total").calls[1])).toEqual(["mcp__fake__env", "mcp__fake__cwd"]);
    const [described, called] = toolResults(manager, s.id);
    expect(described!.text).toContain("Or call these directly as the tools mcp__fake__env, mcp__fake__cwd, from your next step until the end of this turn (only the ones described last stay direct tools).");
    expect(called).toMatchObject({ toolName: "mcp__fake__cwd", isError: false });
  });
});
