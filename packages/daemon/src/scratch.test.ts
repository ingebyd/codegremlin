// A session without a folder (POLISH-078): its own empty folder `<scratchDir>/<id>`, no chips, a prompt
// without chips or branch, its folder removed with it, and back after a restart.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sessionFolder } from "./mcp/tools.ts";
import { localModel } from "./models.ts";
import { PermissionRules } from "./permissions/store.ts";
import { renderPrompt, loadPromptTemplate, systemPromptBuilder } from "./prompts/index.ts";
import { startServer, type DaemonServer } from "./server.ts";
import { SessionManager, type SessionRecord } from "./sessions.ts";
import { SessionStore } from "./store.ts";
import { createFakeLlm, deferred, type FakeLlm } from "./testing/fake-llm.ts";
import { TEST_TOKEN, TestClient } from "./testing/ws-client.ts";
import { createTools } from "./tools/index.ts";
import { git, movedAside, removeFolder } from "./git.ts";
import { platform } from "./platform/index.ts";

let root: string;
let scratchDir: string;
let store: SessionStore<SessionRecord>;
const servers: DaemonServer[] = [];
const clients: TestClient[] = [];

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "agent-scratch-")));
  scratchDir = join(root, "home", "scratch");
  store = new SessionStore<SessionRecord>(join(root, "home", "sessions"));
});

afterEach(async () => {
  for (const c of clients.splice(0)) c.close();
  for (const s of servers.splice(0)) await s.stop();
  await rm(root, { recursive: true, force: true });
});

async function startDaemon(llm: FakeLlm, opts: { permissions?: PermissionRules; removed?: string[] } = {}) {
  const manager = new SessionManager({
    streamFn: llm.streamFn,
    modelFactory: (id) => localModel(id, 4096, "http://llm.test/v1"),
    // Groups on demand (TOOL-173): the start fits a 4K window again.
    toolGroups: {},
    toolsFactory: createTools,
    store,
    systemPrompt: systemPromptBuilder(),
    scratchDir,
    worktreesDir: join(root, "home", "worktrees"),
    ...(opts.permissions ? { permissions: opts.permissions } : {}),
    onWorktreeRemoved: (path) => void opts.removed?.push(path),
  });
  await manager.restore();
  const server = startServer({
    manager,
    port: 0,
    probeModels: async () => ({ online: true, models: [{ id: "fake-model", contextWindow: 4096 }] }),
    llmUrl: "http://llm.test/v1",
    token: TEST_TOKEN,
  });
  servers.push(server);
  const client = await TestClient.connect(server.url);
  clients.push(client);
  client.send({ t: "hello", token: TEST_TOKEN });
  const init = await client.waitFor("init");
  return { manager, server, client, init };
}

async function stopDaemon(d: Awaited<ReturnType<typeof startDaemon>>): Promise<void> {
  const drained = d.manager.shutdown();
  await d.server.stop();
  await drained;
}

describe("session without a folder", () => {
  test("create makes its own empty folder, not git, and the tools work there", async () => {
    const llm = createFakeLlm();
    llm.reply({ toolCalls: [{ name: "write", args: { path: "hello.txt", content: "hi\n" } }] }, { text: ["Hello."] });
    const d = await startDaemon(llm);
    expect(d.init.protocolVersion).toBeGreaterThanOrEqual(3);
    // `cwd`, `inPlace`, `chipModel` and its connection (even an unknown one) are ignored.
    d.client.send({ t: "create", reqId: "r1", cwd: "", scratch: true, inPlace: false, chipModel: "other", chipConnectionId: "removed-long-ago", prompt: "hello" });
    const { id } = await d.client.waitFor("created");
    const done = await d.client.waitFor("session", (m) => m.session.id === id && m.session.status === "done");
    const dir = join(scratchDir, id);
    expect(done.session).toMatchObject({ scratch: true, repoRoot: dir, cwd: dir, branch: null, isolation: "in-place" });
    expect(done.session.chipModel).toBeUndefined();
    expect(done.session.worktree).toBeUndefined();
    expect((await stat(dir)).isDirectory()).toBe(true);
    expect(existsSync(join(dir, ".git"))).toBe(false);
    expect(await readFile(join(dir, "hello.txt"), "utf8")).toBe("hi\n");
    // The permission mode is the usual default.
    expect(done.session.permissionMode).toBe(d.manager.permissions.getDefaultMode());
    await stopDaemon(d);
  });

  test("no chip tools, and a system prompt without chips or branch", async () => {
    const llm = createFakeLlm();
    llm.reply({ text: ["Hi."] });
    const d = await startDaemon(llm);
    d.client.send({ t: "create", reqId: "r1", cwd: "", scratch: true, prompt: "hello" });
    const { id } = await d.client.waitFor("created");
    await d.client.waitFor("session", (m) => m.session.id === id && m.session.status === "done");
    const call = llm.calls[0]!;
    expect(call.tools?.map((t) => t.name)).toEqual(["read", "write", "edit", "bash", "ask_user", "chapter", "update_plan", "turn_summary", "role_switch", "tools_enable"]);
    expect(call.systemPrompt).toContain(`Working folder: ${join(scratchDir, id)}`);
    expect(call.systemPrompt).toContain("own empty folder");
    for (const word of ["start_task", "message_task", "list_tasks", "worktree", "branch", "Tasks", "{{"]) {
      expect(call.systemPrompt).not.toContain(word);
    }
    // `start_task` cannot reach it either.
    await expect(d.manager.startTask(id, { title: "x", brief: "y" })).rejects.toThrow("without a folder");
    await stopDaemon(d);
  });

  test("delete removes its folder, stops its MCP servers there and drops its «Всегда» rules", async () => {
    const llm = createFakeLlm();
    llm.reply({ text: ["Hi."] });
    const permissions = new PermissionRules();
    const removed: string[] = [];
    const d = await startDaemon(llm, { permissions, removed });
    d.client.send({ t: "create", reqId: "r1", cwd: "", scratch: true, prompt: "hello" });
    const { id } = await d.client.waitFor("created");
    await d.client.waitFor("session", (m) => m.session.id === id && m.session.status === "done");
    const dir = join(scratchDir, id);
    await writeFile(join(dir, "file.txt"), "x");
    await permissions.addProjectRules(dir, [{ kind: "command", prefix: "ls" }]);
    // Another project's rules stay.
    await permissions.addProjectRules("/elsewhere", [{ kind: "command", prefix: "ls" }]);
    // Another session's folder stays.
    await mkdir(join(scratchDir, "other"));
    d.client.send({ t: "delete", id, removeScratch: true });
    await d.client.waitFor("sessionDeleted", (m) => m.id === id);
    expect(existsSync(dir)).toBe(false);
    expect(await readdir(scratchDir)).toEqual(["other"]);
    expect(removed).toEqual([dir]);
    expect(permissions.projectRules(dir)).toEqual([]);
    expect(permissions.projectRules("/elsewhere")).toHaveLength(1);
    expect(await store.load()).toEqual([]);
    await stopDaemon(d);
  });

  test("a link put in place of its folder during a turn: the next tool call and the next request do not go there", async () => {
    const llm = createFakeLlm();
    const gate = deferred();
    llm.reply({ gate: gate.promise, toolCalls: [{ name: "write", args: { path: "x.txt", content: "x" } }] }, { text: ["done"] });
    const manager = new SessionManager({
      streamFn: llm.streamFn,
      modelFactory: (id) => localModel(id, 4096, "http://llm.test/v1"),
      // Groups on demand (TOOL-173): the start fits a 4K window again.
      toolGroups: {},
      toolsFactory: createTools,
      systemPrompt: systemPromptBuilder(),
      scratchDir,
      worktreesDir: join(root, "home", "worktrees"),
    });
    try {
      const a = await manager.create({ cwd: "", scratch: true, prompt: "write", model: "m", permissionMode: "bypass" });
      await llm.waitForCall(1);
      const project = join(root, "project");
      await mkdir(project);
      await rm(a.cwd, { recursive: true });
      await symlink(project, a.cwd);
      gate.resolve();
      for (let i = 0; i < 500 && manager.get(a.id)!.status === "running"; i++) await Bun.sleep(2);
      expect(existsSync(join(project, "x.txt"))).toBe(false);
      const result = manager.snapshot(a.id).find((m) => m.role === "toolResult");
      expect(result).toMatchObject({ isError: true });
      expect((result as { text: string }).text).toContain("was replaced");
      // The request after the tool result did not go out: the turn failed with scratch_failed.
      expect(llm.calls).toHaveLength(1);
      expect(manager.get(a.id)).toMatchObject({ status: "error", error: { code: "scratch_failed" } });
    } finally {
      await manager.shutdown();
    }
  });

  test("rules of a gone session without a folder left on disk (a failed save) go at the next start; live ones stay", async () => {
    const llm = createFakeLlm();
    llm.reply({ text: ["Hi."] });
    const d = await startDaemon(llm);
    d.client.send({ t: "create", reqId: "r1", cwd: "", scratch: true, prompt: "hello" });
    const { id } = await d.client.waitFor("created");
    await d.client.waitFor("session", (m) => m.session.id === id && m.session.status === "done");
    await stopDaemon(d);
    // What the disk kept: the live session's rules, a gone one's, another project's (a real config.json, read
    // back as the daemon reads it).
    const configPath = join(root, "home", "config.json");
    const permissions = new PermissionRules(configPath);
    const rule = [{ kind: "command" as const, prefix: "ls" }];
    await permissions.addProjectRules(join(scratchDir, id), rule);
    await permissions.addProjectRules(join(scratchDir, "gone-session"), rule);
    await permissions.addProjectRules(join(scratchDir, "deeper", "x"), rule);
    await permissions.addProjectRules("/elsewhere", rule);
    // A folder left in scratch/ (deleted by an old client) opened as a project: its session keeps the rules.
    const left = join(scratchDir, "left-behind");
    await mkdir(left, { recursive: true });
    const d1 = await startDaemon(createFakeLlm());
    d1.client.send({ t: "create", reqId: "r2", cwd: left, inPlace: true, prompt: "hello" });
    const { id: projectId } = await d1.client.waitFor("created");
    await d1.client.waitFor("session", (m) => m.session.id === projectId && m.session.status === "done");
    await stopDaemon(d1);
    await permissions.addProjectRules(left, rule);
    // A session in a folder inside a repository under scratch/: its rules are kept under the repository (codex
    // round 2 of POLISH-084).
    const repo = join(scratchDir, "repo");
    await mkdir(join(repo, "sub"), { recursive: true });
    await git(repo, ["init", "-q"]);
    const d3 = await startDaemon(createFakeLlm());
    d3.client.send({ t: "create", reqId: "r3", cwd: join(repo, "sub"), inPlace: true, prompt: "hello" });
    const { id: subId } = await d3.client.waitFor("created");
    await d3.client.waitFor("session", (m) => m.session.id === subId && m.session.status === "done");
    await stopDaemon(d3);
    await permissions.addProjectRules(repo, rule);
    const { rules: loaded } = await PermissionRules.load(configPath);
    const d2 = await startDaemon(createFakeLlm(), { permissions: loaded });
    const kept = ["/elsewhere", join(scratchDir, "deeper", "x"), join(scratchDir, id), left, repo].sort();
    expect(loaded.state().projects.map((p) => p.project).sort()).toEqual(kept);
    await stopDaemon(d2);
    // And on disk.
    for (let i = 0; i < 100 && (await PermissionRules.load(configPath)).rules.state().projects.length !== kept.length; i++) await Bun.sleep(5);
    expect((await PermissionRules.load(configPath)).rules.state().projects.map((p) => p.project).sort()).toEqual(kept);
  });

  test("without removeScratch (a client from before protocol 3) the folder stays", async () => {
    const llm = createFakeLlm();
    llm.reply({ text: ["Hi."] });
    const removed: string[] = [];
    const d = await startDaemon(llm, { removed });
    d.client.send({ t: "create", reqId: "r1", cwd: "", scratch: true, prompt: "hello" });
    const { id } = await d.client.waitFor("created");
    await d.client.waitFor("session", (m) => m.session.id === id && m.session.status === "done");
    const dir = join(scratchDir, id);
    await writeFile(join(dir, "keep.txt"), "x");
    d.client.send({ t: "delete", id });
    await d.client.waitFor("sessionDeleted", (m) => m.id === id);
    expect(await readFile(join(dir, "keep.txt"), "utf8")).toBe("x");
    // Its MCP servers stop all the same.
    expect(removed).toEqual([dir]);
    await stopDaemon(d);
  });

  test("its MCP servers stop at the delete even when its folder was removed by hand", async () => {
    const llm = createFakeLlm();
    llm.reply({ text: ["Hi."] });
    const removed: string[] = [];
    const d = await startDaemon(llm, { removed });
    d.client.send({ t: "create", reqId: "r1", cwd: "", scratch: true, prompt: "hello" });
    const { id } = await d.client.waitFor("created");
    await d.client.waitFor("session", (m) => m.session.id === id && m.session.status === "done");
    await rm(join(scratchDir, id), { recursive: true });
    d.client.send({ t: "delete", id, removeScratch: true });
    await d.client.waitFor("sessionDeleted", (m) => m.id === id);
    expect(removed).toEqual([join(scratchDir, id)]);
    await stopDaemon(d);
  });

  test("a record that points elsewhere: the session works in its own folder, the other one is never touched", async () => {
    const llm = createFakeLlm();
    llm.reply({ text: ["Hi."] });
    const d = await startDaemon(llm);
    d.client.send({ t: "create", reqId: "r1", cwd: "", scratch: true, prompt: "hello" });
    const { id } = await d.client.waitFor("created");
    await d.client.waitFor("session", (m) => m.session.id === id && m.session.status === "done");
    await stopDaemon(d);
    // A record that points elsewhere (moved by hand): the daemon never removes another folder.
    const elsewhere = join(root, "project");
    await mkdir(elsewhere);
    const [record] = await store.load();
    await store.save({ ...record!, cwd: elsewhere, repoRoot: elsewhere });
    await writeFile(join(elsewhere, "mine.txt"), "x");
    const llm2 = createFakeLlm();
    llm2.reply({ toolCalls: [{ name: "write", args: { path: "w.txt", content: "w" } }] }, { text: ["ok"] });
    const d2 = await startDaemon(llm2);
    const own = join(scratchDir, id);
    expect(d2.init.sessions.find((x) => x.id === id)).toMatchObject({ cwd: own, repoRoot: own });
    d2.client.send({ t: "prompt", id, text: "write" });
    await d2.client.waitFor("session", (m) => m.session.id === id && m.session.status === "done");
    expect(existsSync(join(own, "w.txt"))).toBe(true);
    expect(existsSync(join(elsewhere, "w.txt"))).toBe(false);
    d2.client.send({ t: "delete", id, removeScratch: true });
    await d2.client.waitFor("sessionDeleted", (m) => m.id === id);
    expect(await readFile(join(elsewhere, "mine.txt"), "utf8")).toBe("x");
    expect(existsSync(own)).toBe(false);
    await stopDaemon(d2);
  });

  test("after a restart it opens and goes on in the same folder, made again when removed by hand", async () => {
    const llm1 = createFakeLlm();
    llm1.reply({ toolCalls: [{ name: "write", args: { path: "a.txt", content: "a" } }] }, { text: ["First."] });
    const d1 = await startDaemon(llm1);
    d1.client.send({ t: "create", reqId: "r1", cwd: "", scratch: true, prompt: "first" });
    const { id } = await d1.client.waitFor("created");
    await d1.client.waitFor("session", (m) => m.session.id === id && m.session.status === "done");
    await stopDaemon(d1);
    const dir = join(scratchDir, id);

    const llm2 = createFakeLlm();
    llm2.reply({ text: ["Second."] });
    const d2 = await startDaemon(llm2);
    expect(d2.init.sessions.find((s) => s.id === id)).toMatchObject({ scratch: true, cwd: dir, status: "done" });
    d2.client.send({ t: "open", id });
    const snap = await d2.client.waitFor("snapshot", (m) => m.id === id);
    expect(snap.messages[0]).toMatchObject({ role: "user", text: "first" });
    d2.client.send({ t: "prompt", id, text: "second" });
    await d2.client.waitFor("session", (m) => m.session.id === id && m.session.status === "done");
    expect(llm2.calls[0]!.tools?.map((t) => t.name)).toEqual(["read", "write", "edit", "bash", "ask_user", "chapter", "update_plan", "turn_summary", "role_switch", "tools_enable"]);
    expect(llm2.calls[0]!.systemPrompt).not.toContain("start_task");
    expect(await readFile(join(dir, "a.txt"), "utf8")).toBe("a");
    await stopDaemon(d2);

    // Removed by hand while the daemon was off: made again, empty, at the restart.
    await rm(dir, { recursive: true });
    const d3 = await startDaemon(createFakeLlm());
    expect(d3.init.sessions.find((s) => s.id === id)).toMatchObject({ status: "done", cwd: dir });
    expect((await stat(dir)).isDirectory()).toBe(true);
    // And removed while it runs: made again before the next prompt.
    await rm(dir, { recursive: true });
    d3.client.send({ t: "prompt", id, text: "third" });
    await d3.client.waitFor("session", (m) => m.session.id === id && m.session.status === "done");
    expect((await stat(dir)).isDirectory()).toBe(true);
    await stopDaemon(d3);
  });

  test("a symlink put in place of its folder: never followed (no run there, no delete, no MCP stop there)", async () => {
    const llm = createFakeLlm();
    llm.reply({ text: ["Hi."] });
    const d = await startDaemon(llm);
    d.client.send({ t: "create", reqId: "r1", cwd: "", scratch: true, prompt: "hello" });
    const { id } = await d.client.waitFor("created");
    await d.client.waitFor("session", (m) => m.session.id === id && m.session.status === "done");
    const dir = join(scratchDir, id);
    const project = join(root, "project");
    await mkdir(project);
    await writeFile(join(project, "mine.txt"), "x");
    await rm(dir, { recursive: true });
    await symlink(project, dir);
    // While running: the next prompt is refused.
    d.client.send({ t: "prompt", id, text: "write" });
    expect(await d.client.waitFor("error")).toMatchObject({ code: "scratch_failed", params: { path: dir } });
    await stopDaemon(d);

    // After a restart: it says why it cannot run.
    const removed: string[] = [];
    const d2 = await startDaemon(createFakeLlm(), { removed });
    expect(d2.init.sessions.find((x) => x.id === id)).toMatchObject({ status: "error", error: { code: "scratch_failed" } });
    // The delete is refused by code (POLISH-084): nothing removed through the link, no MCP stop there.
    d2.client.send({ t: "delete", id, removeScratch: true });
    expect(await d2.client.waitFor("error")).toMatchObject({ code: "scratch_failed", params: { path: dir } });
    expect(await readFile(join(project, "mine.txt"), "utf8")).toBe("x");
    expect(removed).toEqual([]);
    expect(d2.manager.get(id)).toBeDefined();
    // The link gone: the delete goes through.
    await rm(dir);
    d2.client.send({ t: "delete", id, removeScratch: true });
    await d2.client.waitFor("sessionDeleted", (m) => m.id === id);
    await stopDaemon(d2);
  });

  test("its folder could not go back after the look whether it is held (Windows): nothing is lost, the session says where it is, a restart and a retry find it (WIN-254)", async () => {
    const own = { openFilesHoldFolders: platform.openFilesHoldFolders, replaceFile: platform.replaceFile };
    const llm = createFakeLlm();
    llm.reply({ text: ["Hi."] });
    try {
      let d = await startDaemon(llm);
      d.client.send({ t: "create", reqId: "r1", cwd: "", scratch: true, prompt: "hello" });
      const { id } = await d.client.waitFor("created");
      await d.client.waitFor("session", (m) => m.session.id === id && m.session.status === "done");
      const dir = join(scratchDir, id);
      await writeFile(join(dir, "mine.txt"), "x");
      Object.assign(platform, {
        openFilesHoldFolders: true,
        async replaceFile(from: string, to: string) {
          await own.replaceFile(from, to);
          if (from !== dir) return;
          await mkdir(dir);
          await writeFile(join(dir, "theirs.txt"), "x");
        },
      });
      const moved = { code: "folder_in_use", params: { path: movedAside(dir), from: dir } };
      d.client.send({ t: "delete", id, removeScratch: true });
      expect(await d.client.waitFor("error")).toMatchObject(moved);
      Object.assign(platform, { replaceFile: own.replaceFile });
      // No turn works in what stands there now.
      d.client.send({ t: "prompt", id, text: "write" });
      await d.client.waitFor("error", (m) => m.code === "folder_in_use" && d.client.received.filter((x) => x.t === "error").length === 2);
      await stopDaemon(d);

      d = await startDaemon(createFakeLlm());
      expect(d.init.sessions.find((x) => x.id === id)).toMatchObject({ status: "error", error: moved });
      expect(await readdir(dir)).toEqual(["theirs.txt"]);
      expect(await readdir(movedAside(dir))).toEqual(["mine.txt"]);
      await stopDaemon(d);

      // The place is free: the start puts the folder back, as after a daemon that died between the two renames.
      await rm(dir, { recursive: true });
      d = await startDaemon(createFakeLlm());
      expect(await readdir(dir)).toEqual(["mine.txt"]);
      // Moved once more, then deleted without its folder: the folder goes back before the session is forgotten.
      await new Promise<void>((moved) => {
        Object.assign(platform, { replaceFile: (from: string, to: string) => (from === dir ? own.replaceFile(from, to) : new Promise<void>(() => moved())) });
        void removeFolder(dir);
      });
      Object.assign(platform, { replaceFile: own.replaceFile });
      expect(await readdir(scratchDir)).not.toContain(id);
      d.client.send({ t: "delete", id });
      await d.client.waitFor("sessionDeleted", (m) => m.id === id);
      expect(await readdir(scratchDir)).toEqual([id]);
      expect(await readdir(dir)).toEqual(["mine.txt"]);
      await stopDaemon(d);
    } finally {
      Object.assign(platform, own);
    }
  });

  test("a link at the scratch folder itself: the delete is refused by code and removes nothing (POLISH-084)", async () => {
    const llm = createFakeLlm();
    llm.reply({ text: ["Hi."] });
    const removed: string[] = [];
    const d = await startDaemon(llm, { removed });
    d.client.send({ t: "create", reqId: "r1", cwd: "", scratch: true, prompt: "hello" });
    const { id } = await d.client.waitFor("created");
    await d.client.waitFor("session", (m) => m.session.id === id && m.session.status === "done");
    // The whole scratch folder moved elsewhere and a link left in its place: the session's folder is
    // reached through the link with the right name.
    const elsewhere = join(root, "elsewhere");
    await writeFile(join(scratchDir, id, "mine.txt"), "x");
    await rename(scratchDir, elsewhere);
    await symlink(elsewhere, scratchDir);
    d.client.send({ t: "delete", id, removeScratch: true });
    expect(await d.client.waitFor("error")).toMatchObject({ code: "scratch_failed", params: { path: join(scratchDir, id) } });
    expect(await readFile(join(elsewhere, id, "mine.txt"), "utf8")).toBe("x");
    expect(removed).toEqual([]);
    expect(d.manager.get(id)).toBeDefined();
    // Nor does a new turn run there.
    d.client.send({ t: "prompt", id, text: "write" });
    expect(await d.client.waitFor("error")).toMatchObject({ code: "scratch_failed" });
    await stopDaemon(d);
  });

  test("a link at the scratch folder: create makes nothing there and fails with scratch_failed (POLISH-084 round 1)", async () => {
    const manager = new SessionManager({ streamFn: createFakeLlm().streamFn, scratchDir, worktreesDir: join(root, "home", "worktrees") });
    try {
      const elsewhere = join(root, "elsewhere");
      await mkdir(elsewhere, { recursive: true });
      await mkdir(join(root, "home"), { recursive: true });
      await symlink(elsewhere, scratchDir);
      await expect(manager.create({ cwd: "", scratch: true, prompt: "hi", model: "m" })).rejects.toMatchObject({ code: "scratch_failed" });
      expect(await readdir(elsewhere)).toEqual([]);
      expect(manager.list()).toEqual([]);
    } finally {
      await manager.shutdown();
    }
  });

  test("a refused delete leaves its queued prompt and status as they were (POLISH-084 round 1)", async () => {
    const llm = createFakeLlm();
    const gate = deferred();
    llm.reply({ gate: gate.promise, text: ["first"] });
    const manager = new SessionManager({
      streamFn: llm.streamFn,
      modelFactory: (id) => localModel(id, 4096, "http://llm.test/v1"),
      // Groups on demand (TOOL-173): the start fits a 4K window again.
      toolGroups: {},
      toolsFactory: createTools,
      systemPrompt: systemPromptBuilder(),
      scratchDir,
      worktreesDir: join(root, "home", "worktrees"),
      maxConcurrent: 1,
    });
    try {
      await manager.create({ cwd: "", scratch: true, prompt: "first", model: "m" });
      await llm.waitForCall(1);
      const b = await manager.create({ cwd: "", scratch: true, prompt: "second", model: "m" });
      expect(manager.get(b.id)!.status).toBe("queued");
      const project = join(root, "project");
      await mkdir(project);
      await rm(b.cwd, { recursive: true });
      await symlink(project, b.cwd);
      await expect(manager.delete(b.id, { removeScratch: true })).rejects.toMatchObject({ code: "scratch_failed" });
      expect(manager.get(b.id)!.status).toBe("queued");
      gate.resolve();
      for (let i = 0; i < 500 && manager.get(b.id)!.status !== "error"; i++) await Bun.sleep(2);
      // Its prompt was still there for the run (which then refused the folder): it stays in the transcript.
      expect(manager.snapshot(b.id).filter((m) => m.role === "user").map((m) => m.text)).toEqual(["second"]);
    } finally {
      await manager.shutdown();
    }
  });

  test("an MCP command for its folder spelled with a trailing slash does not follow a link there (POLISH-084 round 1)", async () => {
    const llm = createFakeLlm();
    llm.reply({ text: ["Hi."] });
    const d = await startDaemon(llm);
    d.client.send({ t: "create", reqId: "r1", cwd: "", scratch: true, prompt: "hello" });
    const { id } = await d.client.waitFor("created");
    await d.client.waitFor("session", (m) => m.session.id === id && m.session.status === "done");
    const dir = join(scratchDir, id);
    const project = join(root, "project");
    await mkdir(project);
    await rm(dir, { recursive: true });
    await symlink(project, dir);
    d.client.send({ t: "mcp.list", reqId: "l1", cwd: `${dir}/` });
    expect(await d.client.waitFor("error")).toMatchObject({ code: "scratch_failed", params: { path: dir } });
    await stopDaemon(d);
  });

  test("a link put in its place while a call waits for permission: the approved call does not run (POLISH-084)", async () => {
    const llm = createFakeLlm();
    llm.reply({ toolCalls: [{ name: "write", args: { path: "x.txt", content: "x" } }] }, { text: ["done"] });
    const manager = new SessionManager({
      streamFn: llm.streamFn,
      modelFactory: (id) => localModel(id, 4096, "http://llm.test/v1"),
      // Groups on demand (TOOL-173): the start fits a 4K window again.
      toolGroups: {},
      toolsFactory: createTools,
      systemPrompt: systemPromptBuilder(),
      scratchDir,
      worktreesDir: join(root, "home", "worktrees"),
    });
    try {
      const a = await manager.create({ cwd: "", scratch: true, prompt: "write", model: "m", permissionMode: "ask" });
      for (let i = 0; i < 500 && manager.get(a.id)!.status !== "waiting"; i++) await Bun.sleep(2);
      const request = manager.get(a.id)!.permissionRequest!;
      expect(request).toBeDefined();
      const project = join(root, "project");
      await mkdir(project);
      await rm(a.cwd, { recursive: true });
      await symlink(project, a.cwd);
      await manager.permissionReply(a.id, request.id, "once");
      for (let i = 0; i < 500 && ["running", "waiting"].includes(manager.get(a.id)!.status); i++) await Bun.sleep(2);
      expect(existsSync(join(project, "x.txt"))).toBe(false);
      const result = manager.snapshot(a.id).find((m) => m.role === "toolResult");
      expect(result).toMatchObject({ isError: true });
      expect((result as { text: string }).text).toContain("was replaced");
      expect(llm.calls).toHaveLength(1);
      expect(manager.get(a.id)).toMatchObject({ status: "error", error: { code: "scratch_failed" } });
    } finally {
      await manager.shutdown();
    }
  });

  test("compaction and the repeated request after an overflow do not reach the model through a link (POLISH-084)", async () => {
    const llm = createFakeLlm();
    llm.reply({ text: ["first"] });
    const manager = new SessionManager({
      streamFn: llm.streamFn,
      modelFactory: (id) => localModel(id, 100_000, "http://llm.test/v1"),
      toolsFactory: createTools,
      systemPrompt: systemPromptBuilder(),
      scratchDir,
      worktreesDir: join(root, "home", "worktrees"),
    });
    try {
      const a = await manager.create({ cwd: "", scratch: true, prompt: "first", model: "m" });
      for (let i = 0; i < 500 && manager.get(a.id)!.status === "running"; i++) await Bun.sleep(2);
      const project = join(root, "project");
      await mkdir(project);
      await rm(a.cwd, { recursive: true });
      await symlink(project, a.cwd);
      // A compaction by hand: refused, nothing asked.
      await expect(manager.compact(a.id)).rejects.toBeDefined();
      expect(llm.calls).toHaveLength(1);
      // An overflow while the link went in during the request: neither the compaction nor the repeat goes out.
      await rm(a.cwd);
      const gate = deferred();
      llm.reply({ gate: gate.promise, error: "This model's maximum context length is 8192 tokens. However, you requested about 9000 tokens" }, { text: ["never"] });
      manager.prompt(a.id, "second");
      await llm.waitForCall(2);
      await rm(a.cwd, { recursive: true });
      await symlink(project, a.cwd);
      gate.resolve();
      for (let i = 0; i < 500 && ["running", "queued"].includes(manager.get(a.id)!.status); i++) await Bun.sleep(2);
      expect(llm.calls).toHaveLength(2);
      // The turn says why: the folder, not the overflow (codex round 2).
      expect(manager.get(a.id)).toMatchObject({ status: "error", error: { code: "scratch_failed" } });
    } finally {
      await manager.shutdown();
    }
  });

  test("the MCP servers of a queued turn are not looked up through a link put in its place (POLISH-084)", async () => {
    const llm = createFakeLlm();
    const gate = deferred();
    llm.reply({ gate: gate.promise, text: ["first"] });
    const looked: string[] = [];
    const manager = new SessionManager({
      streamFn: llm.streamFn,
      modelFactory: (id) => localModel(id, 4096, "http://llm.test/v1"),
      // Groups on demand (TOOL-173): the start fits a 4K window again.
      toolGroups: {},
      toolsFactory: createTools,
      systemPrompt: systemPromptBuilder(),
      scratchDir,
      worktreesDir: join(root, "home", "worktrees"),
      maxConcurrent: 1,
      mcpTools: async (ctx) => {
        looked.push(ctx.cwd);
        // As the daemon's hook: the folder is checked before anything starts there.
        await sessionFolder(ctx.cwd, undefined, ctx.scratch);
        return { tools: [], root: ctx.cwd } as never;
      },
    });
    try {
      const a = await manager.create({ cwd: "", scratch: true, prompt: "first", model: "m" });
      await llm.waitForCall(1);
      const b = await manager.create({ cwd: "", scratch: true, prompt: "second", model: "m" });
      const project = join(root, "project");
      await mkdir(project);
      await rm(b.cwd, { recursive: true });
      await symlink(project, b.cwd);
      gate.resolve();
      for (let i = 0; i < 500 && manager.get(b.id)!.status !== "error"; i++) await Bun.sleep(2);
      expect(manager.get(b.id)).toMatchObject({ status: "error", error: { code: "scratch_failed" } });
      expect(looked).toEqual([a.cwd]);
    } finally {
      await manager.shutdown();
    }
    // The hook itself refuses a link at the folder or at the scratch folder.
    await expect(sessionFolder(join(scratchDir, "nope"), undefined, true)).rejects.toMatchObject({ code: "cwd_not_found" });
  });

  test("MCP commands of the settings for its folder see only the global servers (POLISH-084)", async () => {
    const llm = createFakeLlm();
    llm.reply({ text: ["Hi."] });
    const d = await startDaemon(llm);
    d.client.send({ t: "create", reqId: "r1", cwd: "", scratch: true, prompt: "hello" });
    const { id } = await d.client.waitFor("created");
    await d.client.waitFor("session", (m) => m.session.id === id && m.session.status === "done");
    const dir = join(scratchDir, id);
    await writeFile(join(dir, ".mcp.json"), JSON.stringify({ mcpServers: { local: { command: "nope" } } }));
    d.client.send({ t: "mcp.list", reqId: "l1", cwd: dir });
    const list = await d.client.waitFor("mcpServers");
    expect(list).toMatchObject({ project: dir, root: dir });
    expect(list.servers.filter((x: { scope: string }) => x.scope === "project")).toEqual([]);
    // A project server of that name is not there to approve.
    d.client.send({ t: "mcp.approveProject", reqId: "a1", cwd: dir, name: "local", configHash: "x" });
    expect(await d.client.waitFor("error")).toMatchObject({ code: "unknown_mcp_server" });
    // An ordinary folder still reads its .mcp.json.
    const plain = join(root, "plain");
    await mkdir(plain);
    await writeFile(join(plain, ".mcp.json"), JSON.stringify({ mcpServers: { local: { command: "nope" } } }));
    d.client.send({ t: "mcp.list", reqId: "l2", cwd: plain });
    const other = await d.client.waitFor("mcpServers", (m) => m.reqId === "l2");
    expect(other.servers.filter((x: { scope: string }) => x.scope === "project").map((x: { name: string }) => x.name)).toEqual(["local"]);
    await stopDaemon(d);
  });

  test("its «Всегда» rules move with it when the data folder moved (POLISH-084)", async () => {
    const llm = createFakeLlm();
    llm.reply({ text: ["Hi."] });
    const permissions = new PermissionRules();
    const d = await startDaemon(llm, { permissions });
    d.client.send({ t: "create", reqId: "r1", cwd: "", scratch: true, prompt: "hello" });
    const { id } = await d.client.waitFor("created");
    await d.client.waitFor("session", (m) => m.session.id === id && m.session.status === "done");
    await stopDaemon(d);
    // The record as an older data folder wrote it, and its rules under that folder.
    const old = join(root, "old-home", "scratch", id);
    const record = (await store.load()).find((r) => r.id === id)!;
    await store.save({ ...record, cwd: old, repoRoot: old });
    const rules = new PermissionRules();
    await rules.addProjectRules(old, [{ kind: "command", prefix: "ls" }]);
    // An edited record pointing at some other folder keeps that folder's rules where they are.
    await rules.addProjectRules("/somewhere/else", [{ kind: "command", prefix: "ls" }]);
    const d2 = await startDaemon(createFakeLlm(), { permissions: rules });
    const own = join(scratchDir, id);
    expect(rules.projectRules(own)).toHaveLength(1);
    expect(rules.projectRules(old)).toEqual([]);
    expect(rules.projectRules("/somewhere/else")).toHaveLength(1);
    await stopDaemon(d2);
  });

  test("a link put in place of its folder while its prompt waits for a slot: the run fails, nothing reaches the model", async () => {
    const llm = createFakeLlm();
    const gate = deferred();
    llm.reply({ gate: gate.promise, text: ["first"] });
    const manager = new SessionManager({
      streamFn: llm.streamFn,
      modelFactory: (id) => localModel(id, 4096, "http://llm.test/v1"),
      // Groups on demand (TOOL-173): the start fits a 4K window again.
      toolGroups: {},
      toolsFactory: createTools,
      systemPrompt: systemPromptBuilder(),
      scratchDir,
      worktreesDir: join(root, "home", "worktrees"),
      maxConcurrent: 1,
    });
    try {
      // One slot: the first session holds it while the second one's prompt waits.
      const a = await manager.create({ cwd: "", scratch: true, prompt: "first", model: "m" });
      await llm.waitForCall(1);
      const b = await manager.create({ cwd: "", scratch: true, prompt: "second", model: "m" });
      expect(manager.get(b.id)!.status).toBe("queued");
      const project = join(root, "project");
      await mkdir(project);
      await rm(b.cwd, { recursive: true });
      await symlink(project, b.cwd);
      gate.resolve();
      for (let i = 0; i < 500 && manager.get(b.id)!.status !== "error"; i++) await Bun.sleep(2);
      expect(manager.get(b.id)).toMatchObject({ status: "error", error: { code: "scratch_failed", params: { path: b.cwd } } });
      expect(manager.get(a.id)!.status).toBe("done");
      expect(llm.calls).toHaveLength(1);
      // The prompt stays in its transcript.
      expect(manager.snapshot(b.id).filter((m) => m.role === "user").map((m) => m.text)).toEqual(["second"]);
    } finally {
      await manager.shutdown();
    }
  });

  test("a record with worktree fields or a parent comes back in place, a root, without them", async () => {
    const llm = createFakeLlm();
    llm.reply({ text: ["Hi."] });
    const d = await startDaemon(llm);
    d.client.send({ t: "create", reqId: "r1", cwd: "", scratch: true, prompt: "hello" });
    const { id } = await d.client.waitFor("created");
    await d.client.waitFor("session", (m) => m.session.id === id && m.session.status === "done");
    await stopDaemon(d);
    const [record] = await store.load();
    await store.save({ ...record!, parentId: "someone", isolation: "worktree", branch: "agent/x", worktree: join(root, "wt"), chipModel: { connectionId: "local", modelId: "m" } });
    const d2 = await startDaemon(createFakeLlm());
    const back = d2.init.sessions.find((x) => x.id === id)!;
    expect(back).toMatchObject({ parentId: null, isolation: "in-place", branch: null, scratch: true, status: "done" });
    expect(back.worktree).toBeUndefined();
    expect(back.chipModel).toBeUndefined();
    await stopDaemon(d2);
  });

  test("a record whose scratch flag is not true is an ordinary session (codex POLISH-079 round 1)", async () => {
    const llm = createFakeLlm();
    llm.reply({ text: ["Hi."] });
    const d = await startDaemon(llm);
    d.client.send({ t: "create", reqId: "r1", cwd: "", scratch: true, prompt: "hello" });
    const { id } = await d.client.waitFor("created");
    await d.client.waitFor("session", (m) => m.session.id === id && m.session.status === "done");
    await stopDaemon(d);
    const elsewhere = join(root, "project");
    await mkdir(elsewhere);
    const [record] = await store.load();
    await store.save({ ...record!, cwd: elsewhere, repoRoot: elsewhere, scratch: "false" as unknown as true });
    const d2 = await startDaemon(createFakeLlm());
    const back = d2.init.sessions.find((x) => x.id === id)!;
    expect(back.scratch).toBeUndefined();
    expect(back).toMatchObject({ cwd: elsewhere, repoRoot: elsewhere });
    await stopDaemon(d2);
  });

  test("a scratch folder that cannot be made fails with scratch_failed and registers nothing", async () => {
    // A file where the scratch folder should be.
    await mkdir(join(root, "home"), { recursive: true });
    await writeFile(scratchDir, "not a folder");
    const d = await startDaemon(createFakeLlm());
    d.client.send({ t: "create", reqId: "r1", cwd: "", scratch: true, prompt: "hello" });
    const err = await d.client.waitFor("error");
    expect(err).toMatchObject({ reqId: "r1", code: "scratch_failed", params: { path: expect.stringContaining(scratchDir) } });
    expect(d.manager.list()).toEqual([]);
    await stopDaemon(d);
  });

  test("its MCP folder is its own, even inside a repository with a .mcp.json", async () => {
    const repo = join(root, "repo");
    await mkdir(join(repo, "scratch", "s1"), { recursive: true });
    await git(repo, ["init", "-q"]);
    await writeFile(join(repo, ".mcp.json"), JSON.stringify({ mcpServers: { x: { command: "x" } } }));
    const dir = join(repo, "scratch", "s1");
    expect(await sessionFolder(dir, undefined, true)).toEqual({ project: dir, root: dir, globalOnly: true });
    // Without the flag the folder is the repository's, as for any other session.
    expect((await sessionFolder(dir)).root).toBe(repo);
  });
});

describe("system prompt of a session without a folder", () => {
  test("keeps the scratch section and drops the root and chip ones", () => {
    const template = loadPromptTemplate();
    const scratch = renderPrompt(template, { cwd: "/s", scratch: true });
    const rootPrompt = renderPrompt(template, { cwd: "/s" });
    const chip = renderPrompt(template, { cwd: "/s", isChip: true });
    expect(scratch).toContain("# Folder");
    expect(scratch).not.toContain("[from task");
    expect(scratch).not.toContain("# Task\n");
    // The tasks' rules are the `tasks` group's (TOOL-173); the root prompt keeps what a task report is.
    expect(rootPrompt).toContain("[from task");
    expect(rootPrompt).not.toContain("# Folder");
    expect(chip).not.toContain("# Folder");
  });
});
