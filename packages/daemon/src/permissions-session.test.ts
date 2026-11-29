// Permission modes in sessions (SPEC 7, CONN-037): `waiting`, replies, «Всегда», chips, restart, protocol.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StreamFn } from "@mariozechner/pi-agent-core";
import type { Context } from "@mariozechner/pi-ai";
import { runCli } from "./cli.ts";
import { gitOk } from "./git.ts";
import { localModel } from "./models.ts";
import { PermissionRules } from "./permissions/store.ts";
import type { ChatMessage, PermissionMode, ServerMessage, SessionStatus } from "./protocol.ts";
import { startServer, type DaemonServer } from "./server.ts";
import { SessionManager, type SessionManagerOptions, type SessionRecord } from "./sessions.ts";
import { SessionStore } from "./store.ts";
import { createFakeLlm, deferred, type FakeLlm } from "./testing/fake-llm.ts";
import { TEST_TOKEN, TestClient } from "./testing/ws-client.ts";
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
const servers: DaemonServer[] = [];
const clients: TestClient[] = [];

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "gremlin-perm-session-")));
  repo = join(root, "repo");
  worktrees = join(root, "home", "worktrees");
  await mkdir(repo);
  await gitOk(repo, ["init", "-q", "-b", "main"]);
  await writeFile(join(repo, "a.txt"), "base\n");
  await gitOk(repo, ["add", "-A"]);
  await gitOk(repo, ["commit", "-q", "-m", "initial"]);
});

afterEach(async () => {
  for (const c of clients.splice(0)) c.close();
  for (const s of servers.splice(0)) await s.stop();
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
const write = (path: string, content = "x") => ({ name: "write", args: { path, content } });

async function create(m: SessionManager, prompt: string, permissionMode?: PermissionMode) {
  return m.create({ cwd: repo, prompt, model: "m", ...(permissionMode ? { permissionMode } : {}) });
}

describe("waiting and replies", () => {
  test("ask: a write waits with a request; `once` runs it and the turn goes on", async () => {
    const { manager, llm, events } = setup();
    llm("write b").reply({ toolCalls: [write("b.txt", "hi")] }, { text: ["Wrote it."] });
    const s = await create(manager, "write b", "ask");
    expect(s.permissionMode).toBe("ask");
    const w = await waiting(manager, s.id);
    const req = w.permissionRequest!;
    expect(req).toMatchObject({
      tool: "write",
      args: { path: "b.txt", content: "hi" },
      dangerous: false,
      reasons: [{ code: "ask_mode", params: { tool: "write" } }],
      alwaysRules: [{ kind: "edit" }],
      project: repo,
    });
    expect(events).toContainEqual({ t: "permissionRequest", id: s.id, request: req });
    expect(existsSync(join(w.cwd, "b.txt"))).toBe(false);

    await manager.permissionReply(s.id, req.id, "once");
    const done = await settled(manager, s.id);
    expect(done.status).toBe("done");
    expect(done.permissionRequest).toBeUndefined();
    expect(await readFile(join(w.cwd, "b.txt"), "utf8")).toBe("hi");
    expect(events).toContainEqual({ t: "permissionResolved", id: s.id, requestId: req.id, outcome: "once" });
    const statuses = events.flatMap((e) => (e.t === "session" && e.session.id === s.id ? [e.session.status] : []));
    expect(statuses.join(" ")).toContain("running waiting running");
    // Answered already: nothing to answer.
    await expect(manager.permissionReply(s.id, req.id, "once")).rejects.toMatchObject({ code: "permission_request_gone" });
  });

  test("deny: the model gets a clear error result and the turn goes on", async () => {
    const { manager, llm } = setup();
    llm("write c").reply({ toolCalls: [write("c.txt")] }, { text: ["Understood, not writing."] });
    const s = await create(manager, "write c", "ask");
    const w = await waiting(manager, s.id);
    await manager.permissionReply(s.id, w.permissionRequest!.id, "deny");
    expect((await settled(manager, s.id)).status).toBe("done");
    const [result] = toolResults(manager, s.id);
    expect(result).toMatchObject({ toolName: "write", isError: true });
    expect(result!.text).toContain("Permission denied: the user did not allow this write call");
    expect(existsSync(join(w.cwd, "c.txt"))).toBe(false);
    // The model read the refusal.
    expect(JSON.stringify(llm("write c").calls[1]!.messages)).toContain("Permission denied");
  });

  test("auto: edits and safe commands run; unknown asks; dangerous offers no «Всегда»", async () => {
    const { manager, llm, events } = setup();
    llm("auto work").reply(
      { toolCalls: [write("d.txt"), bash("git status && ls")] },
      { toolCalls: [bash("rm -rf build")] },
      { text: ["ok"] },
    );
    const s = await create(manager, "auto work", "auto");
    const w = await waiting(manager, s.id);
    const req = w.permissionRequest!;
    // The write and the safe command ran without a request.
    expect(events.filter((e) => e.t === "permissionRequest")).toHaveLength(1);
    expect(toolResults(manager, s.id).map((r) => [r.toolName, r.isError])).toEqual([["write", false], ["bash", false]]);
    expect(req).toMatchObject({ tool: "bash", dangerous: true });
    expect(req.reasons[0]).toEqual({ code: "denylist", params: { pattern: "rm -rf", command: "rm -rf build" } });
    expect(req.alwaysRules).toBeUndefined();
    await expect(manager.permissionReply(s.id, req.id, "always")).rejects.toMatchObject({ code: "always_not_offered" });
    // Still pending after the refused answer.
    expect(manager.get(s.id)!.status).toBe("waiting");
    await manager.permissionReply(s.id, req.id, "deny");
    expect((await settled(manager, s.id)).status).toBe("done");
  });

  test("abort while waiting: the request goes, the session stops, a late reply is `permission_request_gone`", async () => {
    const { manager, llm, events } = setup();
    llm("stop me").reply({ toolCalls: [bash("node x.js")] });
    const s = await create(manager, "stop me", "auto");
    const req = (await waiting(manager, s.id)).permissionRequest!;
    manager.abort(s.id);
    const stopped = await settled(manager, s.id);
    expect(stopped.status).toBe("stopped");
    expect(stopped.stop?.reason).toBe("user");
    expect(stopped.permissionRequest).toBeUndefined();
    expect(events).toContainEqual({ t: "permissionResolved", id: s.id, requestId: req.id, outcome: "aborted" });
    await expect(manager.permissionReply(s.id, req.id, "once")).rejects.toMatchObject({
      code: "permission_request_gone",
      params: { id: s.id, requestId: req.id },
    });
    // The call never ran.
    expect(toolResults(manager, s.id)[0]).toMatchObject({ isError: true });
  });

  test("a prompt while waiting is a follow-up of the turn", async () => {
    const { manager, llm } = setup();
    llm("follow").reply({ toolCalls: [write("e.txt")] }, { text: ["first"] }, { text: ["second"] });
    const s = await create(manager, "follow", "ask");
    const req = (await waiting(manager, s.id)).permissionRequest!;
    manager.prompt(s.id, "and one more thing");
    expect(manager.get(s.id)!.status).toBe("waiting");
    await manager.permissionReply(s.id, req.id, "once");
    expect((await settled(manager, s.id)).recap).toBe("second");
  });
});

describe("restart", () => {
  test("a daemon that dies with a pending request brings the session back stopped, the request gone", async () => {
    const store = new SessionStore<SessionRecord>(join(root, "sessions"));
    const first = setup({ store });
    first.llm("crash").reply({ toolCalls: [write("f.txt")] });
    const s = await create(first.manager, "crash", "ask");
    const req = (await waiting(first.manager, s.id)).permissionRequest!;
    // Saved as `waiting` with the request (the daemon then dies without a shutdown).
    const saved = await until(() => {
      try {
        const raw = readFileSync(join(root, "sessions", `${s.id}.json`), "utf8");
        const rec = JSON.parse(raw) as SessionRecord;
        return rec.status === "waiting" ? rec : undefined;
      } catch {
        return undefined;
      }
    }, "saved as waiting");
    expect(saved.permissionRequest?.id).toBe(req.id);

    const second = setup({ store });
    await second.manager.restore();
    const back = second.manager.get(s.id)!;
    expect(back.status).toBe("stopped");
    expect(back.stop?.reason).toBe("restart");
    expect(back.permissionRequest).toBeUndefined();
    expect(back.permissionMode).toBe("ask");
    await expect(second.manager.permissionReply(s.id, req.id, "once")).rejects.toMatchObject({ code: "permission_request_gone" });
    // `resume` asks again from scratch.
    second.llm("crash").reply({ toolCalls: [write("f.txt")] }, { text: ["done"] });
    second.manager.resume(s.id);
    const again = (await waiting(second.manager, s.id)).permissionRequest!;
    expect(again.id).not.toBe(req.id);
    await second.manager.permissionReply(s.id, again.id, "once");
    expect((await settled(second.manager, s.id)).status).toBe("done");
  });

  test("a shutdown with a pending request stops the session (`restart`) and resolves it as aborted", async () => {
    const store = new SessionStore<SessionRecord>(join(root, "sessions"));
    const { manager, llm, events } = setup({ store });
    llm("shut").reply({ toolCalls: [write("g.txt")] });
    const s = await create(manager, "shut", "ask");
    const req = (await waiting(manager, s.id)).permissionRequest!;
    await manager.shutdown();
    expect(events).toContainEqual({ t: "permissionResolved", id: s.id, requestId: req.id, outcome: "aborted" });
    const rec = JSON.parse(await readFile(join(root, "sessions", `${s.id}.json`), "utf8")) as SessionRecord;
    expect(rec.status).toBe("stopped");
    expect(rec.stop?.reason).toBe("restart");
    expect(rec.permissionRequest).toBeUndefined();
  });
});

describe("«Всегда» and project rules", () => {
  test("adds a project rule to config.json; later calls in this and other sessions of the project run", async () => {
    const configPath = join(root, "home", "config.json");
    await mkdir(join(root, "home"), { recursive: true });
    await writeFile(configPath, JSON.stringify({ connections: [{ id: "local" }] }));
    const { rules } = await PermissionRules.load(configPath);
    const { manager, llm, events } = setup({ permissions: rules });
    llm("echo a").reply({ toolCalls: [bash("echo one > one.txt")] }, { toolCalls: [bash("echo two")] }, { text: ["ok"] });
    const a = await create(manager, "echo a", "ask");
    const req = (await waiting(manager, a.id)).permissionRequest!;
    expect(req.alwaysRules).toEqual([{ kind: "command", prefix: "echo" }]);
    await manager.permissionReply(a.id, req.id, "always");
    expect((await settled(manager, a.id)).status).toBe("done");
    // The second echo ran without a request.
    expect(events.filter((e) => e.t === "permissionRequest")).toHaveLength(1);
    expect(events).toContainEqual(expect.objectContaining({ t: "permissionRules" }));

    const disk = JSON.parse(await readFile(configPath, "utf8"));
    expect(disk.connections).toEqual([{ id: "local" }]);
    expect(disk.permissions.projects[repo]).toEqual([expect.objectContaining({ kind: "command", prefix: "echo" })]);

    // Another session of the project, in its own worktree: no request either.
    llm("echo b").reply({ toolCalls: [bash("echo three")] }, { text: ["ok"] });
    const b = await create(manager, "echo b", "ask");
    expect((await settled(manager, b.id)).status).toBe("done");
    expect(events.filter((e) => e.t === "permissionRequest")).toHaveLength(1);
    expect(toolResults(manager, b.id)[0]).toMatchObject({ isError: false });
  });

  test("a new rule lets a waiting call of another session run (`rule`)", async () => {
    const { manager, llm, events } = setup();
    llm("one").reply({ toolCalls: [bash("node a.js")] }, { text: ["ok"] });
    llm("two").reply({ toolCalls: [bash("node b.js")] }, { text: ["ok"] });
    const one = await create(manager, "one", "auto");
    const two = await create(manager, "two", "auto");
    const r1 = (await waiting(manager, one.id)).permissionRequest!;
    const r2 = (await waiting(manager, two.id)).permissionRequest!;
    await manager.permissionReply(one.id, r1.id, "always");
    await settled(manager, one.id);
    await settled(manager, two.id);
    expect(events).toContainEqual({ t: "permissionResolved", id: two.id, requestId: r2.id, outcome: "rule" });
    expect(events).toContainEqual({ t: "permissionResolved", id: one.id, requestId: r1.id, outcome: "always" });
  });
});

describe("rules that change under a waiting call", () => {
  test("a call that became dangerous gets a new request; the old card's answer is gone", async () => {
    const { manager, llm, events } = setup();
    llm("pkg").reply({ toolCalls: [bash("npx cowsay hi")] }, { text: ["ok"] });
    const s = await create(manager, "pkg", "auto");
    const old = (await waiting(manager, s.id)).permissionRequest!;
    expect(old).toMatchObject({ dangerous: false, alwaysRules: [{ kind: "command", prefix: "npx cowsay" }] });
    await manager.permissions.addAutoRule("deny", "npx");
    const next = await until(() => {
      const r = manager.get(s.id)?.permissionRequest;
      return r && r.id !== old.id ? r : undefined;
    }, "replaced");
    expect(next).toMatchObject({ dangerous: true, toolCallId: old.toolCallId });
    expect(next.alwaysRules).toBeUndefined();
    expect(events).toContainEqual({ t: "permissionRequest", id: s.id, request: next });
    await expect(manager.permissionReply(s.id, old.id, "always")).rejects.toMatchObject({ code: "permission_request_gone" });
    await manager.permissionReply(s.id, next.id, "deny");
    expect((await settled(manager, s.id)).status).toBe("done");
  });

  test("an answer to a card the rules just changed is refused", async () => {
    const { manager, llm } = setup();
    llm("pkg2").reply({ toolCalls: [bash("npx cowsay hi")] }, { text: ["ok"] });
    const s = await create(manager, "pkg2", "auto");
    const old = (await waiting(manager, s.id)).permissionRequest!;
    // No wait for the recheck: the reply itself checks the card again.
    void manager.permissions.addAutoRule("deny", "npx");
    await expect(manager.permissionReply(s.id, old.id, "always")).rejects.toMatchObject({ code: "permission_request_gone" });
    expect(manager.permissions.projectRules(repo)).toEqual([]);
    const next = manager.get(s.id)!.permissionRequest!;
    expect(next.dangerous).toBe(true);
    await manager.permissionReply(s.id, next.id, "deny");
    await settled(manager, s.id);
  });

  test("a session waiting for permission gives its run slot away and takes it back", async () => {
    const { manager, llm } = setup({ maxConcurrent: 1 });
    llm("slow ask").reply({ toolCalls: [write("s.txt")] }, { text: ["first done"] });
    const a = await create(manager, "slow ask", "ask");
    const req = (await waiting(manager, a.id)).permissionRequest!;
    // The only slot is free while A waits: B starts (and holds it until the gate opens).
    const gate = deferred();
    llm("other").reply({ gate: gate.promise, text: ["other done"] });
    const b = await create(manager, "other", "bypass");
    await llm("other").waitForCall(1);
    // A's answer waits for the slot: its write does not run yet.
    await manager.permissionReply(a.id, req.id, "once");
    await Bun.sleep(30);
    const aCwd = manager.get(a.id)!.cwd;
    expect(existsSync(join(aCwd, "s.txt"))).toBe(false);
    gate.resolve();
    expect((await settled(manager, b.id)).status).toBe("done");
    expect(await settled(manager, a.id)).toMatchObject({ status: "done", recap: "first done" });
    expect(existsSync(join(aCwd, "s.txt"))).toBe(true);
  });

  test("an approved call whose target left the worktree while it waited for a slot is asked again", async () => {
    const { manager, llm } = setup({ maxConcurrent: 1 });
    llm("swap").reply({ toolCalls: [write("s.txt", "new")] }, { text: ["swap done"] });
    const a = await create(manager, "swap", "ask");
    const req = (await waiting(manager, a.id)).permissionRequest!;
    expect(req.dangerous).toBe(false);
    const gate = deferred();
    llm("holder").reply({ gate: gate.promise, text: ["holder done"] });
    const b = await create(manager, "holder", "bypass");
    await llm("holder").waitForCall(1);
    await manager.permissionReply(a.id, req.id, "once");
    // While A waits for the slot, its target becomes a symlink out of the worktree.
    const outsideFile = join(root, "outside.txt");
    await writeFile(outsideFile, "keep");
    await symlink(outsideFile, join(manager.get(a.id)!.cwd, "s.txt"));
    gate.resolve();
    expect((await settled(manager, b.id)).status).toBe("done");
    const again = await until(() => {
      const r = manager.get(a.id)?.permissionRequest;
      return r && r.id !== req.id ? r : undefined;
    }, "asked again");
    expect(again.dangerous).toBe(true);
    await manager.permissionReply(a.id, again.id, "deny");
    expect((await settled(manager, a.id)).status).toBe("done");
    expect(await readFile(outsideFile, "utf8")).toBe("keep");
  });

  test("a mode change that cannot be saved is reported", async () => {
    let fail = false;
    const store = {
      load: async () => [] as SessionRecord[],
      save: async () => {
        if (fail) throw new Error("disk full");
      },
      delete: async () => {},
    };
    const { manager } = setup({ store });
    const s = await create(manager, "save me", "auto");
    await settled(manager, s.id);
    fail = true;
    await expect(manager.setPermissionMode(s.id, "ask")).rejects.toMatchObject({ code: "save_failed" });
    expect(manager.get(s.id)!.permissionMode).toBe("ask");
  });
});

describe("mode changes and chips", () => {
  test("a mode change mid-run applies to the waiting call (`mode`) and to later calls", async () => {
    const { manager, llm, events } = setup();
    llm("switch").reply({ toolCalls: [write("h.txt")] }, { toolCalls: [bash("node x.js")] }, { text: ["ok"] });
    const s = await create(manager, "switch", "ask");
    const req = (await waiting(manager, s.id)).permissionRequest!;
    // Auto writes in the worktree without asking: the waiting write runs.
    await manager.setPermissionMode(s.id, "auto");
    expect(manager.get(s.id)!.permissionMode).toBe("auto");
    const next = await until(() => {
      const m = manager.get(s.id);
      return m?.permissionRequest && m.permissionRequest.id !== req.id ? m.permissionRequest : undefined;
    }, "the bash call asks");
    expect(events).toContainEqual({ t: "permissionResolved", id: s.id, requestId: req.id, outcome: "mode" });
    expect(next).toMatchObject({ tool: "bash", reasons: [{ code: "unknown_command" }] });
    await manager.setPermissionMode(s.id, "bypass");
    expect((await settled(manager, s.id)).status).toBe("done");
    await expect(manager.setPermissionMode(s.id, "yolo" as PermissionMode)).rejects.toMatchObject({ code: "invalid_permission_mode" });
  });

  test("the default mode of new sessions comes from the rules; create rejects a bad mode", async () => {
    const rules = new PermissionRules();
    // Built in: Auto (user decision 2026-11-24); the rules may set another.
    expect((await create(setup().manager, "x0")).permissionMode).toBe("auto");
    await rules.setDefaultMode("ask");
    const { manager } = setup({ permissions: rules });
    expect((await create(manager, "x")).permissionMode).toBe("ask");
    await expect(create(manager, "y", "nope" as PermissionMode)).rejects.toMatchObject({ code: "invalid_permission_mode" });
  });

  test("chips inherit the mode, ask in themselves, the parent sees `waiting`; the parent's mode reaches them", async () => {
    const { manager, llm, events } = setup();
    llm("parent").reply({ toolCalls: [{ name: "start_task", args: { title: "Chip", brief: "chip brief" } }] }, { text: ["started"] });
    llm("chip brief").reply({ toolCalls: [write("chip.txt", "c")] }, { text: ["chip done"] });
    const p = await create(manager, "parent", "ask");
    // `start_task` itself needs no permission.
    await until(() => manager.listTasks(p.id).length === 1, "chip started");
    const chip = manager.listTasks(p.id)[0]!;
    expect(chip.permissionMode).toBe("ask");
    const w = await waiting(manager, chip.id);
    // The request is the chip's; the parent only sees the chip's status.
    expect(w.permissionRequest).toMatchObject({ tool: "write", project: repo });
    expect(manager.get(p.id)!.permissionRequest).toBeUndefined();
    expect(manager.listTasks(p.id)[0]!.status).toBe("waiting");
    await manager.setPermissionMode(p.id, "auto");
    expect(manager.get(chip.id)!.permissionMode).toBe("auto");
    expect(await settled(manager, chip.id)).toMatchObject({ status: "done", recap: "chip done" });
    expect(events).toContainEqual(expect.objectContaining({ t: "permissionResolved", id: chip.id, outcome: "mode" }));
    expect(await readFile(join(w.cwd, "chip.txt"), "utf8")).toBe("c");
    // A chip follows its parent: changed through the parent only.
    await expect(manager.setPermissionMode(chip.id, "ask")).rejects.toMatchObject({ code: "mode_follows_parent", params: { id: chip.id, parentId: p.id } });
    expect(manager.get(chip.id)!.permissionMode).toBe("auto");
  });
});

describe("protocol", () => {
  async function connect(manager: SessionManager): Promise<TestClient> {
    const server = startServer({ manager, port: 0, probeModels: async () => ({ online: true, models: [] }), llmUrl: "http://llm.test/v1", token: TEST_TOKEN });
    servers.push(server);
    const c = await TestClient.connect(server.url);
    clients.push(c);
    c.send({ t: "hello", token: TEST_TOKEN });
    await c.waitFor("init");
    return c;
  }

  test("init carries the rules; permissions.* commands answer by reqId and broadcast", async () => {
    const { manager } = setup();
    const c = await connect(manager);
    const other = await connect(manager);
    const init = await c.waitFor("init");
    expect(init.permissionRules?.auto.deny).toContain("git push");
    expect(init.permissionRules?.defaultMode).toBe("auto");

    c.send({ t: "permissions.get", reqId: "g1" });
    expect((await c.waitFor("permissionRules", (m) => m.reqId === "g1")).rules.projects).toEqual([]);

    c.send({ t: "permissions.addAutoRule", reqId: "a1", list: "allow", pattern: "node scripts/gen.js" });
    const added = await c.waitFor("permissionRules", (m) => m.reqId === "a1");
    expect(added.rules.auto.allow).toContain("node scripts/gen.js");
    // The other client hears of it too.
    await other.waitFor("permissionRules", (m) => m.reqId === undefined && m.rules.auto.allow.includes("node scripts/gen.js"));

    c.send({ t: "permissions.removeAutoRule", reqId: "a2", list: "deny", pattern: "curl" });
    expect((await c.waitFor("permissionRules", (m) => m.reqId === "a2")).rules.auto.deny).not.toContain("curl");
    c.send({ t: "permissions.addAutoRule", reqId: "a3", list: "allow", pattern: "ls; rm" });
    expect(await c.waitFor("error", (m) => m.reqId === "a3")).toMatchObject({ code: "invalid_rule" });
    c.send({ t: "permissions.setDefaultMode", reqId: "a4", mode: "ask" });
    expect((await c.waitFor("permissionRules", (m) => m.reqId === "a4")).rules.defaultMode).toBe("ask");

    await manager.permissions.addProjectRules(repo, [{ kind: "edit" }]);
    const ruleId = manager.permissions.state().projects[0]!.rules[0]!.id;
    c.send({ t: "permissions.removeProjectRule", reqId: "a5", project: repo, ruleId });
    expect((await c.waitFor("permissionRules", (m) => m.reqId === "a5")).rules.projects).toEqual([]);
    c.send({ t: "permissions.removeProjectRule", reqId: "a6", project: repo, ruleId });
    expect(await c.waitFor("error", (m) => m.reqId === "a6")).toMatchObject({ code: "unknown_rule" });
  });

  test("create with a mode, permissionRequest, permissionReply and setPermissionMode over the wire", async () => {
    const { manager, llm } = setup();
    const c = await connect(manager);
    llm("wire").reply({ toolCalls: [write("w.txt")] }, { toolCalls: [bash("node y.js")] }, { text: ["ok"] });
    c.send({ t: "create", reqId: "c1", cwd: repo, prompt: "wire", model: "m", permissionMode: "ask" });
    const { id } = await c.waitFor("created", (m) => m.reqId === "c1");
    const { request } = await c.waitFor("permissionRequest", (m) => m.id === id);
    const meta = await c.waitFor("session", (m) => m.session.id === id && m.session.status === "waiting");
    expect(meta.session.permissionRequest).toEqual(request);

    c.send({ t: "permissionReply", reqId: "r1", id, requestId: request.id, decision: "once" });
    await c.waitFor("permissionResolved", (m) => m.requestId === request.id && m.outcome === "once");
    const second = await c.waitFor("permissionRequest", (m) => m.id === id && m.request.id !== request.id);
    // A stale reply is an error with its reqId.
    c.send({ t: "permissionReply", reqId: "r2", id, requestId: request.id, decision: "once" });
    expect(await c.waitFor("error", (m) => m.reqId === "r2")).toMatchObject({ code: "permission_request_gone" });
    c.send({ t: "setPermissionMode", reqId: "m0", id, mode: "wrong" });
    expect(await c.waitFor("error", (m) => m.reqId === "m0")).toMatchObject({ code: "invalid_permission_mode" });

    c.send({ t: "setPermissionMode", reqId: "m1", id, mode: "bypass" });
    await c.waitFor("permissionResolved", (m) => m.requestId === second.request.id && m.outcome === "mode");
    expect(await c.waitFor("permissionModeSet", (m) => m.reqId === "m1")).toEqual({ t: "permissionModeSet", reqId: "m1", id, mode: "bypass" });
    await c.waitFor("session", (m) => m.session.id === id && m.session.status === "done");
  });

  test("the CLI prints a request, answers it with --answer, and --reply, --set-mode, --rules work", async () => {
    const { manager, llm } = setup();
    const server = startServer({ manager, port: 0, probeModels: async () => ({ online: true, models: [] }), llmUrl: "http://llm.test/v1", token: TEST_TOKEN });
    servers.push(server);
    const conn = { url: server.url, token: TEST_TOKEN };
    llm("cli task").reply({ toolCalls: [bash("node gen.js")] }, { toolCalls: [bash("git push")] }, { text: ["finished"] });
    let printed = "";
    const code = await runCli({ kind: "create", cwd: repo, task: "cli task", model: "m", permissionMode: "auto", answer: "always" }, { ...conn, out: (t) => (printed += t) });
    expect(code).toBe(0);
    expect(printed).toContain("[permission] bash: node gen.js");
    expect(printed).toContain('always adds: "node"');
    expect(printed).toContain("[permission, dangerous] bash: git push");
    expect(printed).toContain("always: not offered");
    // A dangerous call gets `once` instead of `always`.
    expect(printed).toContain("[answer] once");
    expect(manager.permissions.projectRules(repo).map((r) => r.kind === "command" && r.prefix)).toEqual(["node"]);

    let listed = "";
    expect(await runCli({ kind: "list" }, { ...conn, out: (t) => (listed += t) })).toBe(0);
    expect(listed).toContain("mode: auto");

    let rules = "";
    expect(await runCli({ kind: "rules" }, { ...conn, out: (t) => (rules += t) })).toBe(0);
    expect(rules).toContain(`project ${repo}:`);

    // Without --answer the CLI waits; --reply from another CLI answers.
    llm("wait for me").reply({ toolCalls: [write("x.txt")] }, { text: ["ok"] });
    let waited = "";
    const run = runCli({ kind: "create", cwd: repo, task: "wait for me", model: "m", permissionMode: "ask" }, { ...conn, out: (t) => (waited += t) });
    const id = await until(() => manager.list().find((x) => x.title === "wait for me" && x.permissionRequest)?.id, "waiting");
    await until(() => waited.includes("answer: --reply"), "hint printed");
    let listing = "";
    expect(await runCli({ kind: "list" }, { ...conn, out: (t) => (listing += t) })).toBe(0);
    expect(listing).toContain(`answer: --reply ${id} --request ${manager.get(id)!.permissionRequest!.id}`);
    let mode = "";
    expect(await runCli({ kind: "setMode", session: id, mode: "auto" }, { ...conn, out: (t) => (mode += t) })).toBe(0);
    expect(mode).toBe("mode: auto\n");
    expect(await run).toBe(0);
    expect(waited).toContain("[permission mode]");
    let gone = "";
    expect(await runCli({ kind: "reply", session: id, requestId: "old", decision: "once" }, { ...conn, out: () => {}, err: (t) => (gone += t) })).toBe(1);
    expect(gone).toContain("permission_request_gone");

    // --reply answers only the request it names.
    llm("reply me").reply({ toolCalls: [write("y.txt")] }, { toolCalls: [write("z.txt")] }, { text: ["ok"] });
    const run2 = runCli({ kind: "create", cwd: repo, task: "reply me", model: "m", permissionMode: "ask" }, { ...conn, out: () => {} });
    const id2 = await until(() => manager.list().find((x) => x.title === "reply me" && x.permissionRequest)?.id, "waiting 2");
    const first = manager.get(id2)!.permissionRequest!;
    expect(await runCli({ kind: "reply", session: id2, requestId: first.id, decision: "once" }, { ...conn, out: () => {} })).toBe(0);
    await until(() => manager.get(id2)?.permissionRequest && manager.get(id2)!.permissionRequest!.id !== first.id, "second request");
    // The same id again: the newer request is not touched.
    expect(await runCli({ kind: "reply", session: id2, requestId: first.id, decision: "once" }, { ...conn, out: () => {}, err: () => {} })).toBe(1);
    const second = manager.get(id2)!.permissionRequest!;
    expect(await runCli({ kind: "reply", session: id2, requestId: second.id, decision: "deny" }, { ...conn, out: () => {} })).toBe(0);
    expect(await run2).toBe(0);
  });
});
