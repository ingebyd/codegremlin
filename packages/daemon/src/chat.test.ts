// A chat session (POLISH-113): no folder at all, no chip tools (file tools with full paths since POLISH-222,
// `chat-files.test.ts`), a prompt of its own, back after a restart,
// its «Всегда» rules removed with it.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { localModel } from "./models.ts";
import { PermissionRules } from "./permissions/store.ts";
import { systemPromptBuilder } from "./prompts/index.ts";
import { unsupportedCreateFields } from "./protocol-compat.ts";
import { startServer, type DaemonServer } from "./server.ts";
import { SessionManager, type SessionRecord } from "./sessions.ts";
import { SessionStore } from "./store.ts";
import { createFakeLlm, deferred, type FakeLlm } from "./testing/fake-llm.ts";
import { TEST_TOKEN, TestClient } from "./testing/ws-client.ts";
import { createTools } from "./tools/index.ts";

let root: string;
let scratchDir: string;
let store: SessionStore<SessionRecord>;
const servers: DaemonServer[] = [];
const clients: TestClient[] = [];

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "agent-chat-")));
  scratchDir = join(root, "home", "scratch");
  store = new SessionStore<SessionRecord>(join(root, "home", "sessions"));
});

afterEach(async () => {
  for (const c of clients.splice(0)) c.close();
  for (const s of servers.splice(0)) await s.stop();
  await rm(root, { recursive: true, force: true });
});

async function startDaemon(llm: FakeLlm, opts: { permissions?: PermissionRules; maxConcurrent?: number } = {}) {
  const manager = new SessionManager({
    streamFn: llm.streamFn,
    // A chat's start is over 4K with its file tools (POLISH-222): a small window would compact the first turns.
    modelFactory: (id) => localModel(id, 16384, "http://llm.test/v1"),
    toolsFactory: createTools,
    home: join(root, "user"),
    store,
    systemPrompt: systemPromptBuilder(),
    scratchDir,
    designsDir: join(root, "home", "designs"),
    worktreesDir: join(root, "home", "worktrees"),
    ...(opts.permissions ? { permissions: opts.permissions } : {}),
    ...(opts.maxConcurrent ? { maxConcurrent: opts.maxConcurrent } : {}),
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

describe("chat session", () => {
  test("create makes no folder; file tools but no chip tools; a prompt without a working folder or a branch", async () => {
    const llm = createFakeLlm();
    llm.reply({ text: ["Hi."] });
    const d = await startDaemon(llm);
    expect(d.init.protocolVersion).toBeGreaterThanOrEqual(18);
    // `cwd`, `inPlace`, `scratch` and the chip model are ignored.
    d.client.send({ t: "create", reqId: "r1", cwd: "/somewhere", chat: true, scratch: true, inPlace: false, chipModel: "other", chipConnectionId: "gone", prompt: "hello" });
    const { id } = await d.client.waitFor("created");
    const done = await d.client.waitFor("session", (m) => m.session.id === id && m.session.status === "done");
    expect(done.session).toMatchObject({ chat: true, repoRoot: "", cwd: "", branch: null, isolation: "in-place" });
    expect(done.session.scratch).toBeUndefined();
    expect(done.session.chipModel).toBeUndefined();
    expect(existsSync(join(scratchDir, id))).toBe(false);
    expect(existsSync(scratchDir)).toBe(false);
    const call = llm.calls[0]!;
    expect(call.tools?.map((t) => t.name)).toEqual(["read", "write", "edit", "bash", "ask_user", "chapter", "update_plan", "turn_summary", "design_list", "design_read", "design_write", "design_edit", "design_insert", "design_remove", "design_show", "role_switch"]);
    for (const word of ["Working folder", "start_task", "worktree", "branch", "{{"]) {
      expect(call.systemPrompt).not.toContain(word);
    }
    expect(call.systemPrompt).toContain("This is a chat");
    // No chips, no changes view.
    await expect(d.manager.startChip(id, { quote: "x", text: "y" })).rejects.toMatchObject({ code: "scratch_chip" });
    await expect(d.manager.changes(id)).rejects.toMatchObject({ code: "scratch_changes" });
    await expect(d.manager.startTask(id, { title: "x", brief: "y" })).rejects.toThrow("without a folder");
    await stopDaemon(d);
  });

  test("comes back after a restart as a chat; an edited record cannot give it a folder", async () => {
    const llm = createFakeLlm();
    llm.reply({ text: ["One."] }, { text: ["Two."] });
    const d = await startDaemon(llm);
    const meta = await d.manager.create({ cwd: "", chat: true, prompt: "hello", model: "m" });
    await d.client.waitFor("session", (m) => m.session.id === meta.id && m.session.status === "done");
    await stopDaemon(d);
    const [record] = await store.load();
    // No `cwd` at all is fine for a chat (codex round 2): it never uses one.
    const { cwd: _cwd, ...noCwd } = record!;
    await store.save({ ...noCwd, repoRoot: "/etc", isolation: "worktree", worktree: "/etc", branch: "x" } as SessionRecord);
    const d2 = await startDaemon(llm);
    expect(d2.manager.get(meta.id)).toMatchObject({ chat: true, cwd: "", repoRoot: "", isolation: "in-place", branch: null });
    expect(d2.manager.get(meta.id)!.worktree).toBeUndefined();
    d2.manager.prompt(meta.id, "again");
    await d2.client.waitFor("session", (m) => m.session.id === meta.id && m.session.status === "done");
    expect(llm.calls[1]!.tools?.map((t) => t.name)).toEqual(["read", "write", "edit", "bash", "ask_user", "chapter", "update_plan", "turn_summary", "design_list", "design_read", "design_write", "design_edit", "design_insert", "design_remove", "design_show", "role_switch"]);
    await stopDaemon(d2);
  });

  test("delete removes it and its «Всегда» rules; a restart drops rules of a chat that is gone", async () => {
    const llm = createFakeLlm();
    llm.reply({ text: ["Hi."] });
    const permissions = new PermissionRules();
    const d = await startDaemon(llm, { permissions });
    const a = await d.manager.create({ cwd: "", chat: true, prompt: "a", model: "m" });
    await d.client.waitFor("session", (m) => m.session.id === a.id && m.session.status === "done");
    // Its rules live under a key of its own, not a path (a moved data folder keeps them).
    const key = `chat:${a.id}`;
    await permissions.addProjectRules(key, [{ kind: "command", prefix: "ls" }]);
    await permissions.addProjectRules("chat:gone-chat", [{ kind: "command", prefix: "ls" }]);
    d.client.send({ t: "delete", id: a.id });
    await d.client.waitFor("sessionDeleted", (m) => m.id === a.id);
    expect(permissions.projectRules(key)).toEqual([]);
    expect(await store.load()).toEqual([]);
    await stopDaemon(d);
    await startDaemon(llm, { permissions });
    await Bun.sleep(20);
    expect(permissions.projectRules("chat:gone-chat")).toEqual([]);
  });

  test("a restart keeps the rules of a chat that is still there", async () => {
    const llm = createFakeLlm();
    llm.reply({ text: ["Hi."] });
    const permissions = new PermissionRules();
    const d = await startDaemon(llm, { permissions });
    const a = await d.manager.create({ cwd: "", chat: true, prompt: "a", model: "m" });
    await d.client.waitFor("session", (m) => m.session.id === a.id && m.session.status === "done");
    await permissions.addProjectRules(`chat:${a.id}`, [{ kind: "command", prefix: "ls" }]);
    await stopDaemon(d);
    await startDaemon(llm, { permissions });
    await Bun.sleep(20);
    expect(permissions.projectRules(`chat:${a.id}`)).toHaveLength(1);
  });

  test("the chat list's order (POLISH-114): a new message and its reply move `updatedAt`, a rename does not", async () => {
    const llm = createFakeLlm();
    llm.reply({ text: ["A."] });
    llm.reply({ text: ["B."] });
    llm.reply({ text: ["A again."] });
    const d = await startDaemon(llm);
    const a = await d.manager.create({ cwd: "", chat: true, prompt: "a", model: "m" });
    await d.client.waitFor("session", (m) => m.session.id === a.id && m.session.status === "done");
    await Bun.sleep(5);
    const b = await d.manager.create({ cwd: "", chat: true, prompt: "b", model: "m" });
    await d.client.waitFor("session", (m) => m.session.id === b.id && m.session.status === "done");
    const bDone = d.manager.get(b.id)!.updatedAt;
    expect(bDone).toBeGreaterThan(d.manager.get(a.id)!.updatedAt);
    // A rename is not activity.
    await Bun.sleep(5);
    await d.manager.rename(a.id, "renamed");
    expect(d.manager.get(a.id)!.updatedAt).toBeLessThan(bDone);
    // A new message is: the turn's start and its reply put the older chat ahead.
    await Bun.sleep(5);
    d.client.send({ t: "prompt", id: a.id, text: "again" });
    // (The client keeps every event: skip those of the first turn.)
    const running = await d.client.waitFor("session", (m) => m.session.id === a.id && m.session.status === "running" && m.session.title === "renamed");
    expect(running.session.updatedAt).toBeGreaterThan(bDone);
    const done = await d.client.waitFor("session", (m) => m.session.id === a.id && m.session.status === "done" && m.session.recap === "A again.");
    expect(done.session.updatedAt).toBeGreaterThanOrEqual(running.session.updatedAt);
    expect(d.manager.get(b.id)!.updatedAt).toBe(bDone);
    await stopDaemon(d);
  });

  test("a message sent while the chat answers is activity too; the end of a turn has one time, on disk and for the clients (POLISH-114, codex round 1)", async () => {
    const llm = createFakeLlm();
    const gate = deferred();
    llm.reply({ text: ["A."], gate: gate.promise });
    llm.reply({ text: ["B."] });
    llm.reply({ text: ["A follow-up."] });
    const d = await startDaemon(llm);
    const a = await d.manager.create({ cwd: "", chat: true, prompt: "a", model: "m" });
    await llm.waitForCall(1);
    const b = await d.manager.create({ cwd: "", chat: true, prompt: "b", model: "m" });
    await d.client.waitFor("session", (m) => m.session.id === b.id && m.session.status === "done");
    const bDone = d.manager.get(b.id)!.updatedAt;
    expect(d.manager.get(a.id)!.updatedAt).toBeLessThanOrEqual(bDone);
    await Bun.sleep(5);
    d.client.send({ t: "prompt", id: a.id, text: "more" });
    const moved = await d.client.waitFor("session", (m) => m.session.id === a.id && m.session.status === "running" && m.session.updatedAt > bDone);
    expect(moved.session.updatedAt).toBeGreaterThan(bDone);
    gate.resolve();
    const done = await d.client.waitFor("session", (m) => m.session.id === a.id && m.session.status === "done");
    const saved = (await store.load()).find((r) => r.id === a.id)!;
    expect(saved.updatedAt).toBe(done.session.updatedAt);
    await stopDaemon(d);
  });

  test("a message to a chat already waiting in the queue is activity (POLISH-114, codex round 2)", async () => {
    const llm = createFakeLlm();
    const gate = deferred();
    llm.reply({ text: ["A."], gate: gate.promise });
    llm.reply({ text: ["B."] });
    const d = await startDaemon(llm, { maxConcurrent: 1 });
    await d.manager.create({ cwd: "", chat: true, prompt: "a", model: "m" });
    await llm.waitForCall(1);
    const b = await d.manager.create({ cwd: "", chat: true, prompt: "b", model: "m" });
    await d.client.waitFor("session", (m) => m.session.id === b.id && m.session.status === "queued");
    const before = d.manager.get(b.id)!.updatedAt;
    await Bun.sleep(5);
    d.client.send({ t: "prompt", id: b.id, text: "more" });
    const moved = await d.client.waitFor("session", (m) => m.session.id === b.id && m.session.updatedAt > before);
    expect(moved.session.status).toBe("queued");
    gate.resolve();
    await d.client.waitFor("session", (m) => m.session.id === b.id && m.session.status === "done");
    await stopDaemon(d);
  });

  test("Code Mode in a chat: the script section with full paths (POLISH-222); other sessions keep theirs", () => {
    const build = systemPromptBuilder();
    const chat = build({ cwd: "", chat: true, codeMode: true });
    expect(chat).toContain("mcp_search");
    expect(chat).toContain("inside a script they are functions too, with full paths");
    expect(chat).not.toContain("{{");
    const project = build({ cwd: "/p", codeMode: true });
    expect(project).toContain("`read`, `write`, `edit` and `bash` stay direct tools");
    expect(project).not.toContain("{{");
  });

  test("an older daemon would ignore `chat`: the client must not send it", () => {
    expect(unsupportedCreateFields({ connections: true, permissionModes: true, scratch: true }, { chat: true })).toEqual(["chat"]);
    expect(unsupportedCreateFields({ connections: true, permissionModes: true, scratch: true, chat: true }, { chat: true })).toEqual([]);
  });

  test("design_write (DES-142): a chat saves a drawing into its own folder under designsDir, made on the first write", async () => {
    const llm = createFakeLlm();
    llm.reply({ toolCalls: [{ name: "design_write", args: { name: "card", html: "<!doctype html><p>hi</p>" } }] }, { text: ["Drawn."] });
    const d = await startDaemon(llm);
    const designs = join(root, "home", "designs");
    expect(existsSync(designs)).toBe(false);
    d.client.send({ t: "create", reqId: "r1", cwd: "", chat: true, prompt: "draw a card" });
    const { id } = await d.client.waitFor("created");
    await d.client.waitFor("session", (m) => m.session.id === id && m.session.status === "done");
    expect(readFileSync(join(designs, id, "card.html"), "utf8")).toBe("<!doctype html><p>hi</p>");
    const result = JSON.stringify(llm.calls[1]!.messages.at(-1));
    expect(result).toContain(join(designs, id, "card.html"));
  });

  test("design_write runs the HTML linter like write (DES-143): findings in the result and in ChatMessage.htmlLint", async () => {
    const llm = createFakeLlm();
    const html = "<!doctype html><html lang=\"en\"><body><h1>Lorem ipsum dolor sit amet</h1></body></html>";
    llm.reply({ toolCalls: [{ name: "design_write", args: { name: "slop", html } }] }, { text: ["Drawn."] });
    const d = await startDaemon(llm);
    d.client.send({ t: "create", reqId: "r1", cwd: "", chat: true, prompt: "draw" });
    const { id } = await d.client.waitFor("created");
    await d.client.waitFor("session", (m) => m.session.id === id && m.session.status === "done");
    expect(JSON.stringify(llm.calls[1]!.messages.at(-1))).toContain("<html-lint");
    // A chat has no `edit`: the text names `design_write` with the same name (DES-150).
    expect(JSON.stringify(llm.calls[1]!.messages.at(-1))).toContain('Fix them in the same file with design_edit, or design_write (the same name: \\"slop.html\\")');
    expect(JSON.stringify(llm.calls[1]!.messages.at(-1))).not.toContain("with edit");
    const lint = d.manager.snapshot(id).flatMap((m) => ("htmlLint" in m && m.htmlLint ? [m.htmlLint] : []))[0];
    expect(lint?.count).toBeGreaterThanOrEqual(1);
  });

  test("design_edit (CNV-170): a chat changes one element of its drawing in place, the linter runs after it", async () => {
    const llm = createFakeLlm();
    const html = '<!doctype html><html lang="en"><body><h1>Hello</h1>\n<p class="x">Keep me</p></body></html>';
    llm.reply(
      { toolCalls: [{ name: "design_write", args: { name: "card", html } }] },
      { toolCalls: [{ name: "design_edit", args: { file: "card", selector: "h1", text: "Lorem ipsum dolor sit amet" } }] },
      { text: ["Changed."] },
    );
    const d = await startDaemon(llm);
    d.client.send({ t: "create", reqId: "r1", cwd: "", chat: true, prompt: "draw, then change the title" });
    const { id } = await d.client.waitFor("created");
    await d.client.waitFor("session", (m) => m.session.id === id && m.session.status === "done");
    const file = join(root, "home", "designs", id, "card.html");
    expect(readFileSync(file, "utf8")).toBe(html.replace("Hello", "Lorem ipsum dolor sit amet"));
    const result = JSON.stringify(llm.calls[2]!.messages.at(-1));
    expect(result).toContain(`Edited h1 in ${file}`);
    expect(result).toContain("<html-lint");
    const edit = d.manager.snapshot(id).find((m) => m.role === "toolResult" && m.toolName === "design_edit");
    expect(edit && "htmlLint" in edit ? edit.htmlLint?.count : 0).toBeGreaterThanOrEqual(1);
  });
});
