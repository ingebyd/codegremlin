// MCP-181: a global MCP server limited to projects. Sessions of those projects get it (their worktrees and chips
// too); a session of another project, a chat and a session without a folder do not; an entry without the field is
// global; a change of the list applies from the next turn. Fake LLM (`streamFn`) and the stdio fake MCP server.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StreamFn } from "@mariozechner/pi-agent-core";
import type { Context } from "@mariozechner/pi-ai";
import { gitOk } from "./git.ts";
import { McpManager, folderOf } from "./mcp/manager.ts";
import { McpRegistry } from "./mcp/registry.ts";
import { sessionMcpRevision, sessionMcpTools } from "./mcp/tools.ts";
import { localModel } from "./models.ts";
import type { McpServerInput, SessionStatus } from "./protocol.ts";
import { SessionManager } from "./sessions.ts";
import { FAKE_MCP_STDIO, startFakeHttpMcp } from "./testing/fake-mcp.ts";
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
let other: string;
const managers: SessionManager[] = [];
const mcps: McpManager[] = [];

async function gitRepo(path: string): Promise<void> {
  await mkdir(path, { recursive: true });
  await gitOk(path, ["init", "-q", "-b", "main"]);
  await writeFile(join(path, "a.txt"), "base\n");
  await gitOk(path, ["add", "-A"]);
  await gitOk(path, ["commit", "-q", "-m", "initial"]);
}

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "gremlin-mcp-projects-")));
  repo = join(root, "repo");
  other = join(root, "other");
  await gitRepo(repo);
  await gitRepo(other);
});

afterEach(async () => {
  for (const m of managers.splice(0)) await m.shutdown();
  for (const m of mcps.splice(0)) await m.close();
  await rm(root, { recursive: true, force: true });
});

const fake = (who: string): McpServerInput => ({ command: process.execPath, args: [FAKE_MCP_STDIO], env: { WHO: who } });

function routedLlm() {
  const byFirst = new Map<string, FakeLlm>();
  const firstText = (ctx: Context): string => {
    const m = ctx.messages[0];
    if (!m || m.role !== "user") return "";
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

async function setup() {
  const home = join(root, "home");
  await mkdir(home, { recursive: true });
  const { registry } = await McpRegistry.load({ path: join(home, "config.json"), projectOf: async (p) => (await folderOf(p)).project });
  const mcp = new McpManager({ registry, fallbackCwd: home, env: {}, idleMs: 0, instance: { restartDelaysMs: [100], startTimeoutMs: 10_000, listChangedDebounceMs: 0, log: () => {} } });
  mcps.push(mcp);
  await registry.add("everywhere", fake("global"));
  await registry.add("limited", { ...fake("limited"), projects: [repo] });
  const llms = routedLlm();
  const manager = new SessionManager({
    streamFn: llms.streamFn,
    modelFactory: (id) => localModel(id, 131072, "http://llm.test/v1"),
    toolsFactory: createTools,
    worktreesDir: join(home, "worktrees"),
    scratchDir: join(home, "scratch"),
    maxConcurrent: 10,
    mcpTools: sessionMcpTools(mcp, () => registry.settings()),
    mcpServerRevision: sessionMcpRevision(mcp),
    onWorktreeRemoved: (path) => void mcp.stopFolder(path),
  });
  managers.push(manager);
  return { ...llms, manager, mcp, registry, home };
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

/** The MCP servers the model saw in a call, by name. */
const servers = (ctx: Context | undefined) => [...new Set((ctx?.tools ?? []).map((t) => /^mcp__(.+?)__/.exec(t.name)?.[1]).filter((x): x is string => !!x))].sort();

describe("sessions", () => {
  test("a limited server: in its project's sessions (worktree, in place, chip), not in another project, a chat or a session without a folder", async () => {
    const { manager, llm } = await setup();
    llm("worktree").reply({ toolCalls: [{ name: "mcp__limited__env", args: { name: "WHO" } }, { name: "start_task", args: { title: "Chip", brief: "chip brief" } }] }, { text: ["ok"] });
    llm("chip brief").reply({ toolCalls: [{ name: "mcp__limited__cwd", args: {} }] }, { text: ["chip ok"] });
    llm("in place").reply({ text: ["ok"] });
    llm("other project").reply({ text: ["ok"] });
    llm("chat").reply({ text: ["ok"] });
    llm("no folder").reply({ text: ["ok"] });

    const wt = await manager.create({ cwd: repo, prompt: "worktree", model: "m", permissionMode: "bypass" });
    const chip = await until(() => manager.listTasks(wt.id)[0], "chip started");
    const inPlace = await manager.create({ cwd: repo, inPlace: true, prompt: "in place", model: "m", permissionMode: "bypass" });
    const elsewhere = await manager.create({ cwd: other, prompt: "other project", model: "m", permissionMode: "bypass" });
    const chat = await manager.create({ cwd: "", chat: true, prompt: "chat", model: "m", permissionMode: "bypass" });
    const scratch = await manager.create({ cwd: "", scratch: true, prompt: "no folder", model: "m", permissionMode: "bypass" });
    for (const s of [wt, chip, inPlace, elsewhere, chat, scratch]) expect((await settled(manager, s.id)).status).toBe("done");

    expect(servers(llm("worktree").calls[0])).toEqual(["everywhere", "limited"]);
    expect(servers(llm("chip brief").calls[0])).toEqual(["everywhere", "limited"]);
    expect(servers(llm("in place").calls[0])).toEqual(["everywhere", "limited"]);
    expect(servers(llm("other project").calls[0])).toEqual(["everywhere"]);
    expect(servers(llm("chat").calls[0])).toEqual(["everywhere"]);
    expect(servers(llm("no folder").calls[0])).toEqual(["everywhere"]);

    const results = (id: string) => manager.snapshot(id).flatMap((m) => (m.role === "toolResult" && m.toolName.startsWith("mcp__") ? [[m.toolName, m.isError, m.text]] : []));
    expect(results(wt.id)).toEqual([["mcp__limited__env", false, "limited"]]);
    // The chip's server runs in the chip's own worktree.
    expect(results(chip.id)).toEqual([["mcp__limited__cwd", false, await realpath(manager.get(chip.id)!.cwd)]]);
  });

  test("a change of the list applies from the next turn; a call of a server no longer allowed is refused", async () => {
    const { manager, llm, registry } = await setup();
    llm("other").reply({ text: ["first"] });
    const s = await manager.create({ cwd: other, prompt: "other", model: "m", permissionMode: "bypass" });
    await settled(manager, s.id);
    expect(servers(llm("other").calls[0])).toEqual(["everywhere"]);

    await registry.update("limited", { projects: [repo, other] });
    llm("other").reply({ toolCalls: [{ name: "mcp__limited__env", args: { name: "WHO" } }] }, { text: ["second"] });
    await manager.prompt(s.id, "again");
    await until(() => llm("other").calls.length >= 3 && manager.get(s.id)?.status === "done", "second turn");
    expect(servers(llm("other").calls[1])).toEqual(["everywhere", "limited"]);

    await registry.update("limited", { projects: [repo] });
    // The model still names the tool it saw before: refused, the turn goes on.
    llm("other").reply({ toolCalls: [{ name: "mcp__limited__env", args: { name: "WHO" } }] }, { text: ["third"] });
    await manager.prompt(s.id, "once more");
    await until(() => llm("other").calls.length >= 5 && manager.get(s.id)?.status === "done", "third turn");
    expect(servers(llm("other").calls[3])).toEqual(["everywhere"]);
    const last = manager.snapshot(s.id).filter((m) => m.role === "toolResult").at(-1)!;
    expect(last).toMatchObject({ isError: true });

    // Global again (`null`): every session.
    await registry.update("limited", { projects: null });
    llm("other").reply({ text: ["fourth"] });
    await manager.prompt(s.id, "global now");
    await until(() => llm("other").calls.length >= 6 && manager.get(s.id)?.status === "done", "fourth turn");
    expect(servers(llm("other").calls[5])).toEqual(["everywhere", "limited"]);
  });
});

describe("manager and registry", () => {
  test("an old config without the field is global; the field is read and written back as it is", async () => {
    const home = join(root, "cfg");
    await mkdir(home);
    const path = join(home, "config.json");
    const entry = { command: process.execPath, args: [FAKE_MCP_STDIO] };
    await writeFile(path, JSON.stringify({ mcpServers: { old: entry, scoped: { ...entry, projects: [repo] } } }));
    const { registry, warnings } = await McpRegistry.load({ path });
    expect(warnings).toEqual([]);
    expect(registry.get("old")!.projects).toBeUndefined();
    expect(registry.get("scoped")!.projects).toEqual([repo]);
    const mcp = new McpManager({ registry, fallbackCwd: home, idleMs: 0, instance: { log: () => {} } });
    mcps.push(mcp);
    const otherFolder = await folderOf(other);
    expect(await mcp.sessionServers(otherFolder)).toEqual([{ name: "old", scope: "global" }]);
    expect(await mcp.sessionServers(await folderOf(repo))).toEqual([
      { name: "old", scope: "global" },
      { name: "scoped", scope: "global" },
    ]);
    // A change of another field keeps the list; the file has it as before.
    await registry.update("scoped", { timeoutMs: 5000 });
    const body = JSON.parse(await readFile(path, "utf8"));
    expect(body.mcpServers.old).toEqual(entry);
    expect(body.mcpServers.scoped).toEqual({ ...entry, timeoutMs: 5000, projects: [repo] });
  });

  test("the list: checked, stored as repository main folders, never empty; a connector's entry takes it alone", async () => {
    const { registry } = await setup();
    await mkdir(join(repo, "sub"));
    await gitOk(repo, ["worktree", "add", "-q", "-b", "side", join(root, "side")]);
    const saved = await registry.update("limited", { projects: [join(repo, "sub"), `${join(root, "side")}/`, other, join(root, "gone")] });
    expect(saved.projects).toEqual([repo, other, join(root, "gone")]);
    for (const bad of [[], ["relative/path"], [42], "nope"]) {
      await expect(registry.update("limited", { projects: bad as string[] })).rejects.toMatchObject({ code: "mcp_server_invalid", params: { field: "projects" } });
    }
    await registry.add("conn", { type: "http", url: "https://example.invalid/mcp" }, "conn");
    await expect(registry.update("conn", { url: "https://example.invalid/other" })).rejects.toMatchObject({ code: "connector_managed" });
    expect((await registry.update("conn", { projects: [repo] })).projects).toEqual([repo]);
    expect((await registry.update("conn", { projects: null })).projects).toBeUndefined();
  });

  test("the settings list every server with its projects; commands run a server not for the folder without it", async () => {
    const { mcp } = await setup();
    const otherFolder = await folderOf(other);
    const listed = await mcp.list(otherFolder);
    expect(listed.servers.map((x) => [x.name, x.projects ?? null])).toEqual([
      ["everywhere", null],
      ["limited", [repo]],
    ]);
    // The tools of the settings' expanded server: never started in a folder of another project.
    const tools = await mcp.tools("limited", otherFolder);
    expect(tools.root).toBeNull();
    expect((await mcp.callTool(await folderOf(repo), "limited", "cwd", {})).isError).toBeFalsy();
    await expect(mcp.callTool(otherFolder, "limited", "cwd", {})).rejects.toMatchObject({ code: "unknown_mcp_server" });
  });

  test("a change of the list alone restarts nothing still allowed; an instance of a folder no longer allowed stops", async () => {
    const { mcp, registry } = await setup();
    await registry.update("limited", { projects: [repo, other] });
    const repoFolder = await folderOf(repo);
    const otherFolder = await folderOf(other);
    const pid = async (f: Awaited<ReturnType<typeof folderOf>>) => {
      const r = await mcp.callTool(f, "limited", "env", { name: "WHO" });
      expect(r.isError).toBeFalsy();
      return (await mcp.list(f)).servers.find((x) => x.name === "limited")!.state;
    };
    expect((await pid(repoFolder)).status).toBe("ready");
    expect((await pid(otherFolder)).status).toBe("ready");
    const states: string[] = [];
    mcp.subscribe((e) => {
      if (e.name === "limited") states.push(`${e.root === repoFolder.root ? "repo" : "other"}:${e.state.status}`);
    });
    await registry.update("limited", { projects: [repo] });
    await until(() => states.includes("other:idle"), "the other folder's instance stops");
    await Bun.sleep(50);
    expect(states).toEqual(["other:idle"]);
    expect((await mcp.list(repoFolder)).servers.find((x) => x.name === "limited")!.state.status).toBe("ready");
  });

  test("a shared HTTP server started for one project restarts for another once the list changed (codex round 1)", async () => {
    const { mcp, registry } = await setup();
    const fakeHttp = startFakeHttpMcp();
    try {
      await registry.add("web", { type: "http", url: fakeHttp.url, projects: [repo, other] });
      const repoFolder = await folderOf(repo);
      const otherFolder = await folderOf(other);
      expect((await mcp.callTool(repoFolder, "web", "echo", { text: "a" })).isError).toBeFalsy();
      await registry.update("web", { projects: [other] });
      // The instance started for the first project serves the other one, and starts again for it.
      const info = await mcp.restart("web", otherFolder);
      expect(info.state.status).toBe("ready");
      expect((await mcp.callTool(otherFolder, "web", "echo", { text: "b" })).isError).toBeFalsy();
      await expect(mcp.callTool(repoFolder, "web", "echo", { text: "c" })).rejects.toMatchObject({ code: "unknown_mcp_server" });
    } finally {
      await fakeHttp.stop();
    }
  });

  test("«Перезапустить» from a project the server is not for restarts the folder-less instance only (codex round 1)", async () => {
    const { mcp } = await setup();
    const repoFolder = await folderOf(repo);
    expect((await mcp.callTool(repoFolder, "limited", "env", { name: "WHO" })).isError).toBeFalsy();
    const seen: Array<[string | null, string]> = [];
    mcp.subscribe((e) => {
      if (e.name === "limited") seen.push([e.root, e.state.status]);
    });
    const info = await mcp.restart("limited", await folderOf(other));
    expect(info.state.status).toBe("ready");
    expect(seen.filter(([root]) => root === repoFolder.root)).toEqual([]);
    expect(seen.some(([root, st]) => root === null && st === "ready")).toBe(true);
  });

  test("paths written by hand are read as main folders; a connector's mark stays on a change of the list (codex round 1)", async () => {
    const home = join(root, "cfg");
    await mkdir(home);
    await mkdir(join(repo, "sub"));
    const path = join(home, "config.json");
    // A connector's entry on another transport: kept with its mark, never started.
    const broken = { command: "gh", connector: "github" };
    await writeFile(path, JSON.stringify({ mcpServers: { scoped: { command: "x", projects: [join(repo, "sub")] }, github: broken } }));
    const { registry } = await McpRegistry.load({ path, projectOf: async (p) => (await folderOf(p)).project });
    expect(registry.get("scoped")!.projects).toEqual([repo]);
    const saved = await registry.update("github", { projects: [other] });
    expect(saved).toMatchObject({ connector: "github", projects: [other] });
    expect(JSON.parse(await readFile(path, "utf8")).mcpServers.github).toEqual({ ...broken, projects: [other] });
  });
});
