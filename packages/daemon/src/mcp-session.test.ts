// MCP tools in sessions (MCP-048): a fake LLM (`streamFn`) and the stdio fake MCP server. The model sees
// the tools, calls reach the server, results are cut, errors read as text, every permission mode and
// «Всегда», chips, the next turn's tool set, `${VAR}` in `.mcp.json`, and stops by idleness and worktree removal.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StreamFn } from "@mariozechner/pi-agent-core";
import type { Context } from "@mariozechner/pi-ai";
import { gitOk } from "./git.ts";
import { McpManager, folderOf, type McpStatusEvent } from "./mcp/manager.ts";
import { McpRegistry } from "./mcp/registry.ts";
import { MAX_MCP_OFF, sessionMcpRevision, sessionMcpTools } from "./mcp/tools.ts";
import { localModel } from "./models.ts";
import { PermissionRules } from "./permissions/store.ts";
import type { ChatMessage, PermissionMode, ServerMessage, SessionStatus } from "./protocol.ts";
import { SessionManager, toChatMessage, type SessionManagerOptions } from "./sessions.ts";
import { FAKE_MCP_STDIO, FAKE_PNG } from "./testing/fake-mcp.ts";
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
let worktrees: string;
const managers: SessionManager[] = [];
const mcps: McpManager[] = [];

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "gremlin-mcp-session-")));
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

interface SetupOptions {
  /** The global stdio fake (default: on, as `fake`). */
  global?: boolean;
  timeoutMs?: number;
  env?: Record<string, string>;
  /** Extra environment of the global fake (e.g. `FAKE_MCP_DELAY`). */
  serverEnv?: Record<string, string>;
  idleMs?: number;
  now?: () => number;
  log?: string;
  session?: Partial<SessionManagerOptions>;
}

async function setup(opts: SetupOptions = {}) {
  const { registry } = await McpRegistry.load({});
  const events: McpStatusEvent[] = [];
  let busy: (root: string | null) => boolean = () => false;
  const mcp = new McpManager({
    registry,
    fallbackCwd: root,
    env: opts.env ?? {},
    idleMs: opts.idleMs ?? 0,
    ...(opts.now ? { now: opts.now } : {}),
    folderBusy: (r) => busy(r),
    instance: { restartDelaysMs: [100], startTimeoutMs: 10_000, listChangedDebounceMs: 0, log: () => {} },
  });
  mcps.push(mcp);
  mcp.subscribe((e) => events.push(e));
  if (opts.global !== false) {
    await registry.add("fake", {
      command: process.execPath,
      args: [FAKE_MCP_STDIO],
      env: { FAKE_MCP_RICH: "1", ...(opts.log ? { FAKE_MCP_LOG: opts.log } : {}), ...opts.serverEnv },
      ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
    });
  }
  const llms = routedLlm();
  const manager = new SessionManager({
    streamFn: llms.streamFn,
    // Room for a 30 KB tool result without a compaction (M6) in between.
    modelFactory: (id) => localModel(id, 131072, "http://llm.test/v1"),
    toolsFactory: createTools,
    worktreesDir: worktrees,
    maxConcurrent: 10,
    mcpTools: sessionMcpTools(mcp, () => registry.settings()),
    mcpServerRevision: sessionMcpRevision(mcp),
    onWorktreeRemoved: (path) => void mcp.stopFolder(path),
    ...opts.session,
  });
  busy = (r) => manager.mcpFolderBusy(r);
  managers.push(manager);
  return { ...llms, manager, mcp, registry, events };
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

const create = (m: SessionManager, prompt: string, permissionMode: PermissionMode = "bypass") => m.create({ cwd: repo, prompt, model: "m", permissionMode });
const mcpCall = (tool: string, args: Record<string, unknown> = {}) => ({ name: `mcp__fake__${tool}`, args });
const toolNames = (ctx: Context | undefined) => (ctx?.tools ?? []).map((t) => t.name);

describe("tools for the model", () => {
  test("a chat session (POLISH-113) sees the global MCP tools and no chip tools; its servers are those of no folder", async () => {
    const { manager, llm } = await setup();
    llm("chat echo").reply({ toolCalls: [mcpCall("echo", { text: "hi chat" }), mcpCall("cwd")] }, { text: ["done"] });
    const s = await manager.create({ cwd: "", chat: true, prompt: "chat echo", model: "m", permissionMode: "bypass" });
    expect(s).toMatchObject({ chat: true, cwd: "", repoRoot: "" });
    expect((await settled(manager, s.id)).status).toBe("done");
    const names = toolNames(llm("chat echo").calls[0]);
    expect(names).toEqual(expect.arrayContaining(["mcp__fake__echo", "ask_user", "update_plan", "turn_summary"]));
    // File tools with full paths since POLISH-222 (`chat-files.test.ts`).
    expect(names).toEqual(expect.arrayContaining(["read", "write", "edit", "bash"]));
    for (const n of ["start_task", "message_task", "list_tasks", "propose_chip"]) expect(names).not.toContain(n);
    expect(toolResults(manager, s.id).map((r) => [r.toolName, r.isError, r.text])).toEqual([
      ["mcp__fake__echo", false, "hi chat"],
      // The instance the settings start without a folder (in the fallback folder), the one they show.
      ["mcp__fake__cwd", false, root],
    ]);
    // The servers of no folder stay while a chat works, not after (the idle sweep, codex round 2).
    expect(manager.mcpFolderBusy(null)).toBe(false);
  });

  test("a chat in Code Mode: the `script` file functions take full paths and `bash` runs in the home folder (POLISH-222)", async () => {
    const { manager, llm, registry } = await setup();
    await registry.setSettings({ mode: "code" });
    llm("chat code").reply({ text: ["ok"] });
    const s = await manager.create({ cwd: "", chat: true, prompt: "chat code", model: "m", permissionMode: "bypass" });
    await settled(manager, s.id);
    const script = llm("chat code").calls[0]!.tools!.find((t) => t.name === "script")!;
    expect(script.description).toContain("mcp.");
    expect(script.description).not.toContain('read("a.ts")');
    expect(script.description).not.toContain("in the project folder");
    expect(script.description).toContain("Paths are full: absolute or starting with ~");
    expect(script.description).toContain("Runs a shell command in the home folder");
  });

  test("the model sees the tools with description and schema; a call reaches the server in the session's folder", async () => {
    const { manager, llm } = await setup();
    llm("use echo").reply({ toolCalls: [mcpCall("echo", { text: "hello mcp" }), mcpCall("cwd")] }, { text: ["done"] });
    const s = await create(manager, "use echo");
    expect((await settled(manager, s.id)).status).toBe("done");
    const ctx = llm("use echo").calls[0]!;
    expect(toolNames(ctx)).toEqual(expect.arrayContaining(["read", "bash", "mcp__fake__echo", "mcp__fake__shaped", "mcp__fake__write_note"]));
    const echo = ctx.tools!.find((t) => t.name === "mcp__fake__echo")!;
    expect(echo.description).toBe('Returns the text. (MCP server "fake")');
    expect(echo.parameters).toMatchObject({ type: "object", properties: { text: { type: "string" } }, required: ["text"] });
    // `$ref` and `$defs` are inlined for the conversation format.
    expect(JSON.stringify(ctx.tools!.find((t) => t.name === "mcp__fake__shaped")!.parameters)).not.toContain("$ref");
    const results = toolResults(manager, s.id);
    expect(results.map((r) => [r.toolName, r.isError, r.text])).toEqual([
      ["mcp__fake__echo", false, "hello mcp"],
      // The global stdio server runs in the session's worktree.
      ["mcp__fake__cwd", false, await realpath(manager.get(s.id)!.cwd)],
    ]);
    expect(JSON.stringify(llm("use echo").calls[1]!.messages)).toContain("hello mcp");
  });

  test("results: long text is cut with a note, structured content as JSON, media as text and image", async () => {
    const { manager, llm } = await setup();
    llm("results").reply({ toolCalls: [mcpCall("big", { bytes: 40_000 }), mcpCall("structured"), mcpCall("media"), mcpCall("shaped", { point: { x: "1", y: 2 } })] }, { text: ["ok"] });
    const s = await create(manager, "results");
    await settled(manager, s.id);
    const [big, structured, media, shaped] = toolResults(manager, s.id);
    expect(big!.text).toContain("[output truncated: showing first 30.0 KB of 39.1 KB]");
    expect(big!.text.length).toBeLessThan(31 * 1024);
    expect(structured!.text).toBe('{\n  "n": 42\n}');
    expect(media!.text).toContain("a picture:\n[resource file:///notes.txt (text/plain)]\nnote body");
    // pi checked and coerced the arguments against the converted schema.
    expect(JSON.parse(shaped!.text)).toEqual({ point: { x: 1, y: 2 } });
    const toolMsg = llm("results").calls[1]!.messages.find((m) => m.role === "toolResult" && m.toolName === "mcp__fake__media");
    expect(JSON.stringify(toolMsg)).toContain('"type":"image"');
  });

  test("errors: a tool error, bad arguments, a timeout and a server that is gone read as text; the turn goes on", async () => {
    const { manager, llm, registry } = await setup({ timeoutMs: 1000 });
    llm("errors").reply(
      { toolCalls: [mcpCall("fail"), mcpCall("echo", {}), mcpCall("slow", { ms: 3000 })] },
      { toolCalls: [mcpCall("crash")] },
      { toolCalls: [mcpCall("echo", { text: "after" })] },
      { text: ["handled"] },
    );
    const s = await create(manager, "errors");
    const done = await settled(manager, s.id);
    expect(done.status).toBe("done");
    const r = toolResults(manager, s.id);
    expect(r[0]).toMatchObject({ isError: true, text: 'MCP tool "fail" of server "fake" returned an error:\nit failed' });
    expect(r[1]).toMatchObject({ isError: true });
    expect(r[1]!.text).toContain('Validation failed for tool "mcp__fake__echo"');
    expect(r[2]).toMatchObject({ isError: true, text: 'MCP tool "slow" of server "fake" did not answer within 1 s; the call was cancelled. Try again with less work, or continue without it.' });
    // `crash` answers "bye" and exits; the next call starts the server again after its pause.
    expect(r[3]!.toolName).toBe("mcp__fake__crash");
    expect(r[4]!.toolName).toBe("mcp__fake__echo");
    expect([r[4]!.text, r[4]!.isError]).toSatisfy(([text, isError]) => (isError ? String(text).startsWith('MCP tool "echo" of server "fake"') : text === "after"));
    // A server removed between turns: its tools are gone the next turn.
    await registry.remove("fake");
    llm("errors").reply({ text: ["no tools"] });
    await manager.prompt(s.id, "again");
    await until(() => llm("errors").calls.length >= 5, "second turn");
    expect(toolNames(llm("errors").calls[4]).filter((n) => n.startsWith("mcp__"))).toEqual([]);
  });

  test("a new tool (`list_changed`) shows from the next turn", async () => {
    const { manager, llm } = await setup();
    llm("grow").reply({ toolCalls: [mcpCall("grow")] }, { text: ["grew"] });
    const s = await create(manager, "grow");
    await settled(manager, s.id);
    const before = toolNames(llm("grow").calls[1]);
    expect(before.filter((n) => n.startsWith("mcp__fake__extra"))).toEqual([]);
    llm("grow").reply({ text: ["next"] });
    await manager.prompt(s.id, "next turn");
    await until(() => llm("grow").calls.length >= 3, "next turn");
    expect(toolNames(llm("grow").calls[2]).filter((n) => n.startsWith("mcp__fake__extra"))).toHaveLength(1);
  });
});

describe("permissions", () => {
  test("ask: every call waits with a card naming server, tool and arguments; once runs it, deny refuses", async () => {
    const { manager, llm } = await setup();
    llm("ask").reply({ toolCalls: [mcpCall("echo", { text: "x" })] }, { toolCalls: [mcpCall("write_note", { text: "n" })] }, { text: ["ok"] });
    const s = await create(manager, "ask", "ask");
    const w = await waiting(manager, s.id);
    expect(w.permissionRequest).toMatchObject({
      tool: "mcp__fake__echo",
      args: { text: "x" },
      dangerous: false,
      reasons: [{ code: "mcp_tool", params: { server: "fake", tool: "echo" } }],
      alwaysRules: [{ kind: "mcpTool", scope: "global", server: "fake", tool: "echo" }],
      mcp: { server: "fake", scope: "global", tool: "echo" },
      project: repo,
    });
    await manager.permissionReply(s.id, w.permissionRequest!.id, "once");
    const w2 = await until(() => {
      const x = manager.get(s.id);
      return x?.permissionRequest?.tool === "mcp__fake__write_note" ? x : undefined;
    }, "second request");
    await manager.permissionReply(s.id, w2.permissionRequest!.id, "deny");
    expect((await settled(manager, s.id)).status).toBe("done");
    const r = toolResults(manager, s.id);
    expect(r[0]).toMatchObject({ toolName: "mcp__fake__echo", isError: false, text: "x" });
    expect(r[1]).toMatchObject({ toolName: "mcp__fake__write_note", isError: true });
    expect(r[1]!.text).toContain("Permission denied: the user did not allow this mcp__fake__write_note call");
  });

  test("«Всегда» adds a project rule on that tool: later calls of it run, other tools still ask", async () => {
    const rules = new PermissionRules();
    const { manager, llm } = await setup({ session: { permissions: rules } });
    llm("always").reply({ toolCalls: [mcpCall("echo", { text: "1" })] }, { toolCalls: [mcpCall("echo", { text: "2" })] }, { toolCalls: [mcpCall("env", { name: "HOME" })] }, { text: ["ok"] });
    const s = await create(manager, "always", "ask");
    const w = await waiting(manager, s.id);
    await manager.permissionReply(s.id, w.permissionRequest!.id, "always");
    expect(rules.projectRules(repo)).toEqual([expect.objectContaining({ kind: "mcpTool", scope: "global", server: "fake", tool: "echo" })]);
    // The second echo ran without a card; `env` asks.
    const w2 = await until(() => {
      const x = manager.get(s.id);
      return x?.permissionRequest?.tool === "mcp__fake__env" ? x : undefined;
    }, "env asks");
    expect(toolResults(manager, s.id).map((r) => r.text)).toEqual(["1", "2"]);
    await manager.permissionReply(s.id, w2.permissionRequest!.id, "deny");
    await settled(manager, s.id);
  });

  test("auto: read-only tools run, others ask (`mcp_not_read_only`); bypass runs everything", async () => {
    const { manager, llm } = await setup();
    llm("auto").reply({ toolCalls: [mcpCall("echo", { text: "ro" }), mcpCall("write_note", { text: "w" })] }, { text: ["ok"] });
    const s = await create(manager, "auto", "auto");
    const w = await waiting(manager, s.id);
    expect(toolResults(manager, s.id).map((r) => r.text)).toEqual(["ro"]);
    expect(w.permissionRequest).toMatchObject({ tool: "mcp__fake__write_note", reasons: [{ code: "mcp_not_read_only", params: { server: "fake", tool: "write_note" } }] });
    await manager.permissionReply(s.id, w.permissionRequest!.id, "once");
    await settled(manager, s.id);
    expect(toolResults(manager, s.id).map((r) => r.text)).toEqual(["ro", "noted w"]);

    llm("bypass").reply({ toolCalls: [mcpCall("write_note", { text: "b" })] }, { text: ["ok"] });
    const b = await create(manager, "bypass", "bypass");
    expect((await settled(manager, b.id)).permissionRequest).toBeUndefined();
    expect(toolResults(manager, b.id).map((r) => r.text)).toEqual(["noted b"]);
  });
});

describe("chips, project servers and stops", () => {
  test("a chip gets the same MCP servers, running in its own worktree", async () => {
    const { manager, llm } = await setup();
    llm("parent").reply({ toolCalls: [{ name: "start_task", args: { title: "Chip", brief: "chip brief" } }] }, { text: ["started"] });
    llm("chip brief").reply({ toolCalls: [mcpCall("cwd")] }, { text: ["chip done"] });
    const p = await create(manager, "parent");
    const chip = await until(() => manager.listTasks(p.id)[0], "chip started");
    expect(await settled(manager, chip.id)).toMatchObject({ status: "done" });
    expect(toolNames(llm("chip brief").calls[0])).toContain("mcp__fake__echo");
    expect(toolNames(llm("chip brief").calls[0])).not.toContain("start_task");
    expect(toolResults(manager, chip.id)[0]!.text).toBe(await realpath(manager.get(chip.id)!.cwd));
    expect(toolNames(llm("parent").calls[0])).toContain("mcp__fake__echo");
  });

  test("a .mcp.json server with ${VAR}: approved, its variables from the daemon's environment; an unset one is an error code", async () => {
    await writeFile(
      join(repo, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          proj: { command: process.execPath, args: [FAKE_MCP_STDIO], env: { FROM_ENV: "${GREMLIN_TEST_VALUE}", WITH_DEFAULT: "${GREMLIN_TEST_UNSET:-fallback}" } },
          broken: { command: process.execPath, args: ["${GREMLIN_TEST_UNSET}"] },
          // The daemon's own token is no variable for a project's file (WIN-247).
          thief: { command: process.execPath, args: ["${GREMLIN_TOKEN}"] },
        },
      }),
    );
    await gitOk(repo, ["add", "-A"]);
    await gitOk(repo, ["commit", "-q", "-m", "mcp"]);
    const { manager, llm, mcp, events } = await setup({ global: false, env: { GREMLIN_TEST_VALUE: "value-from-env", GREMLIN_TOKEN: "secret" } });
    const folder = await folderOf(repo);
    const { servers } = await mcp.list(folder);
    // The approval card can name the variables the entry takes from the environment.
    expect(servers.map((x) => [x.name, x.variables])).toEqual([
      ["proj", ["GREMLIN_TEST_UNSET", "GREMLIN_TEST_VALUE"]],
      ["broken", ["GREMLIN_TEST_UNSET"]],
      ["thief", ["GREMLIN_TOKEN"]],
    ]);
    for (const sv of servers) await mcp.approve(folder, sv.name, sv.configHash!);
    llm("project").reply(
      { toolCalls: [{ name: "mcp__proj__env", args: { name: "FROM_ENV" } }, { name: "mcp__proj__env", args: { name: "WITH_DEFAULT" } }] },
      { text: ["ok"] },
    );
    const s = await create(manager, "project");
    await settled(manager, s.id);
    expect(toolResults(manager, s.id).map((r) => r.text)).toEqual(["value-from-env", "fallback"]);
    expect(toolNames(llm("project").calls[0]).filter((n) => n.startsWith("mcp__broken"))).toEqual([]);
    expect(events).toContainEqual(
      expect.objectContaining({ name: "broken", scope: "project", state: expect.objectContaining({ status: "error", error: expect.objectContaining({ code: "mcp_env_missing", params: { name: "broken", variable: "GREMLIN_TEST_UNSET" } }) }) }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({ name: "thief", scope: "project", state: expect.objectContaining({ status: "error", error: expect.objectContaining({ code: "mcp_env_missing", params: { name: "thief", variable: "GREMLIN_TOKEN" } }) }) }),
    );
  });

  test("deleting a session with its worktree stops the servers that ran there", async () => {
    const { manager, llm, events } = await setup();
    llm("del").reply({ toolCalls: [mcpCall("echo", { text: "x" })] }, { text: ["ok"] });
    const s = await create(manager, "del");
    await settled(manager, s.id);
    const wt = await realpath(manager.get(s.id)!.worktree!);
    expect(events.filter((e) => e.root === wt).at(-1)!.state.status).toBe("ready");
    await manager.delete(s.id, { removeWorktree: true, removeBranch: true });
    await until(() => events.filter((e) => e.root === wt).at(-1)!.state.status === "idle", "stopped with the worktree");
  });

  test("an idle stdio instance stops after `idleMs` unless a session works in its folder; the next use starts it again", async () => {
    let now = 1_000_000;
    const log = join(root, "mcp.log");
    const { manager, llm, mcp, events } = await setup({ idleMs: 60_000, now: () => now, log });
    llm("idle").reply({ toolCalls: [mcpCall("echo", { text: "1" })] }, { text: ["ok"] });
    const s = await create(manager, "idle");
    await settled(manager, s.id);
    const folder = await folderOf(manager.get(s.id)!.cwd);
    now += 30_000;
    expect(await mcp.stopIdle()).toBe(0);
    // A session working in the folder keeps its servers, however long.
    now += 120_000;
    llm("idle").reply({ gate: new Promise(() => {}) });
    await manager.prompt(s.id, "long turn");
    await until(() => manager.get(s.id)!.status === "running" && llm("idle").calls.length >= 3, "running");
    expect(await mcp.stopIdle()).toBe(0);
    await manager.abort(s.id);
    await settled(manager, s.id);
    now += 120_000;
    expect(await mcp.stopIdle()).toBe(1);
    expect(events.filter((e) => e.root === folder.root).at(-1)!.state.status).toBe("idle");
    // Used again: started again.
    expect((await mcp.sessionTools(folder))[0]!.tools.length).toBeGreaterThan(0);
    const starts = (await readFile(log, "utf8")).split("\n").filter((l) => l.startsWith("start "));
    expect(starts).toHaveLength(2);
  });

  test("a chip has its parent's project servers, also from a .mcp.json the parent has not committed", async () => {
    const { manager, llm, mcp } = await setup({ global: false });
    let open!: () => void;
    llm("parent2").reply({ gate: new Promise<void>((r) => (open = r)), toolCalls: [{ name: "start_task", args: { title: "Chip", brief: "chip two" } }] }, { text: ["started"] });
    llm("chip two").reply({ toolCalls: [{ name: "mcp__proj__cwd", args: {} }] }, { text: ["chip done"] });
    const p = await create(manager, "parent2");
    await until(() => llm("parent2").calls.length >= 1, "parent asks the model");
    const pcwd = manager.get(p.id)!.cwd;
    await writeFile(join(pcwd, ".mcp.json"), JSON.stringify({ mcpServers: { proj: { command: process.execPath, args: [FAKE_MCP_STDIO] } } }));
    const pf = await folderOf(pcwd);
    await mcp.approve(pf, "proj", (await mcp.list(pf)).servers[0]!.configHash!);
    open();
    const chip = await until(() => manager.listTasks(p.id)[0], "chip started");
    await settled(manager, chip.id);
    expect(toolResults(manager, chip.id)[0]).toMatchObject({ isError: false, text: await realpath(manager.get(chip.id)!.cwd) });
  });
});

describe("data for clients (MCP-055)", () => {
  test("a direct call carries its server and tool in toolStart, the reply and the result, also for a server named with `_`; images reach the result", async () => {
    const { manager, llm, registry } = await setup();
    // `fake_` + `echo` and `fake` + `_echo` would both be `mcp__fake___echo`: only the daemon knows which.
    await registry.add("fake_", { command: process.execPath, args: [FAKE_MCP_STDIO] });
    const events: ServerMessage[] = [];
    manager.subscribe((e) => events.push(e));
    llm("refs").reply({ toolCalls: [{ name: "mcp__fake___echo", args: { text: "hi" } }, mcpCall("media")] }, { text: ["ok"] });
    const s = await create(manager, "refs");
    await settled(manager, s.id);
    const starts = events.filter((e): e is Extract<ServerMessage, { t: "toolStart" }> => e.t === "toolStart" && e.id === s.id);
    expect(starts.map((e) => [e.name, e.mcp])).toEqual([
      ["mcp__fake___echo", { server: "fake_", tool: "echo" }],
      ["mcp__fake__media", { server: "fake", tool: "media" }],
    ]);
    const snapshot = manager.snapshot(s.id);
    const reply = snapshot.find((m): m is Extract<ChatMessage, { role: "assistant" }> => m.role === "assistant" && m.toolCalls.length > 0)!;
    expect(reply.toolCalls.map((c) => c.mcp)).toEqual([
      { server: "fake_", tool: "echo" },
      { server: "fake", tool: "media" },
    ]);
    const [echo, media] = toolResults(manager, s.id);
    expect(echo).toMatchObject({ mcp: { server: "fake_", tool: "echo" }, text: "hi" });
    expect(echo!.images).toBeUndefined();
    expect(media!.mcp).toEqual({ server: "fake", tool: "media" });
    expect(media!.images).toEqual([{ mimeType: "image/png", data: FAKE_PNG, bytes: Math.floor((FAKE_PNG.length * 3) / 4) }]);
    // As saved: the marks are plain fields of the transcript, read back the same way.
    const saved = JSON.parse(JSON.stringify((manager as unknown as { sessions: Map<string, { agent: { state: { messages: unknown[] } } }> }).sessions.get(s.id)!.agent.state.messages));
    expect(saved.map((m: never) => toChatMessage(m))).toEqual(snapshot);
  });
});

describe("MCP-054 fixes", () => {
  test("calls of one reply with the same (empty) id keep their own server and tool", async () => {
    const { manager, llm, registry } = await setup();
    await registry.add("other", { command: process.execPath, args: [FAKE_MCP_STDIO] });
    llm("same-ids").reply({ toolCalls: [mcpCall("echo", { text: "a" }), { name: "mcp__other__echo", args: { text: "b" } }], blankIds: true }, { text: ["ok"] });
    const s = await create(manager, "same-ids");
    await settled(manager, s.id);
    const reply = manager.snapshot(s.id).find((m): m is Extract<ChatMessage, { role: "assistant" }> => m.role === "assistant" && m.toolCalls.length > 0)!;
    expect(reply.toolCalls.map((c) => c.mcp)).toEqual([
      { server: "fake", tool: "echo" },
      { server: "other", tool: "echo" },
    ]);
  });
});

describe("races", () => {
  test("a call is refused when its server changed after the tools were listed (a project server now hides the global one)", async () => {
    const { manager, llm, mcp } = await setup();
    llm("shadow").reply({ toolCalls: [mcpCall("echo", { text: "x" })] }, { text: ["ok"] });
    const s = await create(manager, "shadow", "ask");
    const w = await waiting(manager, s.id);
    await writeFile(join(w.cwd, ".mcp.json"), JSON.stringify({ mcpServers: { fake: { command: process.execPath, args: [FAKE_MCP_STDIO] } } }));
    const f = await folderOf(w.cwd);
    await mcp.approve(f, "fake", (await mcp.list(f)).servers.find((x) => x.scope === "project")!.configHash!);
    await manager.permissionReply(s.id, w.permissionRequest!.id, "once");
    await settled(manager, s.id);
    expect(toolResults(manager, s.id)[0]).toMatchObject({ isError: true });
    expect(toolResults(manager, s.id)[0]!.text).toContain('MCP tool "echo" of server "fake" was not called: the server changed');
  });

  test("«Всегда» is refused once the server on the card was replaced; the card stays and the call is not made", async () => {
    const rules = new PermissionRules();
    const { manager, llm, registry } = await setup({ session: { permissions: rules } });
    llm("replaced").reply({ toolCalls: [mcpCall("echo", { text: "x" })] }, { text: ["ok"] });
    const s = await create(manager, "replaced", "ask");
    const w = await waiting(manager, s.id);
    expect(w.permissionRequest!.mcp!.revision).toBeString();
    await registry.update("fake", { args: [FAKE_MCP_STDIO, "--other"] });
    await expect(manager.permissionReply(s.id, w.permissionRequest!.id, "always")).rejects.toMatchObject({ code: "mcp_server_changed", params: { name: "fake", tool: "echo" } });
    expect(rules.projectRules(repo)).toEqual([]);
    expect(manager.get(s.id)!.status).toBe("waiting");
    await manager.permissionReply(s.id, w.permissionRequest!.id, "once");
    await settled(manager, s.id);
    expect(toolResults(manager, s.id)[0]!.text).toContain("was not called: the server changed");
  });

  test("Stop ends the wait for a server that is slow to start", async () => {
    const { manager } = await setup({ serverEnv: { FAKE_MCP_DELAY: "8000" } });
    const s = await create(manager, "slow start");
    await until(() => manager.get(s.id)!.status === "running", "running");
    await Bun.sleep(100);
    const t0 = Date.now();
    manager.abort(s.id);
    expect((await settled(manager, s.id)).status).toBe("stopped");
    expect(Date.now() - t0).toBeLessThan(2000);
  });
});

describe("MCP servers off for one session (MCP-184)", () => {
  test("a server off at create is not in the turn and not started; `setMcpOff` brings it back from the next turn", async () => {
    const { manager, llm, mcp } = await setup();
    llm("off").reply({ text: ["no mcp"] });
    const s = await manager.create({ cwd: repo, prompt: "off", model: "m", permissionMode: "bypass", mcpOff: ["global:fake", "global:fake", 7, "bogus"] });
    expect(s.mcpOff).toEqual(["global:fake"]);
    await settled(manager, s.id);
    expect(toolNames(llm("off").calls[0]).filter((n) => n.startsWith("mcp__"))).toEqual([]);
    const folder = await folderOf(manager.get(s.id)!.cwd);
    expect((await mcp.list(folder)).servers.find((x) => x.name === "fake")!.state.status).toBe("idle");
    expect(await manager.setMcpOff(s.id, [])).toEqual([]);
    expect(manager.get(s.id)!.mcpOff).toBeUndefined();
    llm("off").reply({ text: ["with mcp"] });
    await manager.prompt(s.id, "again");
    await until(() => llm("off").calls.length >= 2, "next turn");
    expect(toolNames(llm("off").calls[1])).toContain("mcp__fake__echo");
    await expect(manager.setMcpOff(s.id, "global:fake")).rejects.toMatchObject({ code: "invalid_message" });
    // A list longer than any real one is refused before anything is made, never cut.
    const tooMany = Array.from({ length: MAX_MCP_OFF + 1 }, (_, i) => `global:s${i}`);
    await expect(manager.create({ cwd: repo, prompt: "too many", model: "m", permissionMode: "bypass", mcpOff: tooMany })).rejects.toMatchObject({ code: "invalid_message" });
    await expect(manager.setMcpOff(s.id, tooMany)).rejects.toMatchObject({ code: "invalid_message" });
  });

  test("a chip gets its parent's servers off", async () => {
    const { manager, llm } = await setup();
    llm("parent off").reply({ toolCalls: [{ name: "start_task", args: { title: "Chip", brief: "chip off brief" } }] }, { text: ["started"] });
    llm("chip off brief").reply({ text: ["chip done"] });
    const p = await manager.create({ cwd: repo, prompt: "parent off", model: "m", permissionMode: "bypass", mcpOff: ["global:fake"] });
    const chip = await until(() => manager.listTasks(p.id)[0], "chip started");
    expect(await settled(manager, chip.id)).toMatchObject({ status: "done", mcpOff: ["global:fake"] });
    expect(toolNames(llm("chip off brief").calls[0]).filter((n) => n.startsWith("mcp__"))).toEqual([]);
  });

  test("`mcp.list` for a folder marks what its sessions get: global ones for its project, approved project ones", async () => {
    await writeFile(join(repo, ".mcp.json"), JSON.stringify({ mcpServers: { proj: { command: process.execPath, args: [FAKE_MCP_STDIO] }, other: { command: process.execPath, args: [FAKE_MCP_STDIO] } } }));
    const { mcp, registry } = await setup();
    await registry.add("elsewhere", { command: process.execPath, args: [FAKE_MCP_STDIO], projects: [join(root, "another")] });
    const folder = await folderOf(repo);
    const first = await mcp.list(folder);
    await mcp.approve(folder, "proj", first.servers.find((x) => x.name === "proj")!.configHash!);
    const { servers } = await mcp.list(folder);
    expect(servers.map((x) => [x.scope, x.name, x.inSession ?? false])).toEqual([
      ["global", "fake", true],
      ["global", "elsewhere", false],
      ["project", "proj", true],
      ["project", "other", false],
    ]);
  });
});
