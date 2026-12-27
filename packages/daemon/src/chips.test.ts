// Chip tasks: start_task, message_task, list_tasks and reports to the parent (SPEC 5.2, 5.3, CHIP-023).
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StreamFn } from "@mariozechner/pi-agent-core";
import type { Context } from "@mariozechner/pi-ai";
import { runCli } from "./cli.ts";
import { gitOk } from "./git.ts";
import { localModel } from "./models.ts";
import { systemPromptBuilder } from "./prompts/index.ts";
import type { ChatMessage, MessageOrigin, SessionStatus } from "./protocol.ts";
import { startServer, type DaemonServer } from "./server.ts";
import { SessionManager, sourceMarker, type SessionManagerOptions, type SessionRecord } from "./sessions.ts";
import { SessionStore } from "./store.ts";
import { createFakeLlm, deferred, type FakeLlm } from "./testing/fake-llm.ts";
import { TEST_TOKEN, TestClient } from "./testing/ws-client.ts";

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
  root = await realpath(await mkdtemp(join(tmpdir(), "gremlin-chips-")));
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

/**
 * One scripted LLM per brief: a call goes to the LLM whose key is the text of the session's first
 * message; the parent (any other first message) uses `parent`.
 */
function routedLlm() {
  const parent = createFakeLlm();
  const byBrief = new Map<string, FakeLlm>();
  const firstText = (ctx: Context): string => {
    const m = ctx.messages[0];
    if (!m || m.role !== "user") return "";
    const text = typeof m.content === "string" ? m.content : m.content.map((c) => (c.type === "text" ? c.text : "")).join("");
    // A chip's brief starts with the parent's source mark (TALK-120): routed by the brief itself.
    return text.replace(/^\[from parent "[^\n]*\]\n/, "");
  };
  const streamFn: StreamFn = (model, ctx, opts) => (byBrief.get(firstText(ctx)) ?? parent).streamFn(model, ctx, opts);
  /** The LLM of the chip whose brief is `brief`. */
  const chip = (brief: string): FakeLlm => {
    let llm = byBrief.get(brief);
    if (!llm) byBrief.set(brief, (llm = createFakeLlm()));
    return llm;
  };
  return { parent, chip, streamFn };
}

function setup(opts: Partial<SessionManagerOptions> = {}) {
  const llms = routedLlm();
  const manager = new SessionManager({
    streamFn: llms.streamFn,
    modelFactory: (id) => localModel(id, 8192, "http://llm.test/v1"),
    worktreesDir: worktrees,
    systemPrompt: systemPromptBuilder(),
    maxConcurrent: 10,
    ...opts,
  });
  managers.push(manager);
  return { ...llms, manager };
}

const FINAL: SessionStatus[] = ["done", "error", "stopped"];

async function until<T>(fn: () => T | undefined | false, what: string): Promise<T> {
  for (let i = 0; i < 1000; i++) {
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

const statusIs = (m: SessionManager, id: string, status: SessionStatus) =>
  until(() => m.get(id)?.status === status && m.get(id), `session ${id} is ${status}`);

const start = (title: string, brief: string, model?: string) => ({
  name: "start_task",
  args: model ? { title, brief, model } : { title, brief },
});

/** Tool results of a session's transcript, by tool name. */
function toolResults(m: SessionManager, id: string, name: string): Extract<ChatMessage, { role: "toolResult" }>[] {
  return m.snapshot(id).filter((x): x is Extract<ChatMessage, { role: "toolResult" }> => x.role === "toolResult" && x.toolName === name);
}

function reports(m: SessionManager, id: string): Extract<MessageOrigin, { kind: "taskReport" }>[] {
  return m.snapshot(id).flatMap((x) => (x.role === "user" && x.origin?.kind === "taskReport" ? [x.origin] : []));
}

function userTexts(m: SessionManager, id: string): string[] {
  return m.snapshot(id).flatMap((x) => (x.role === "user" ? [x.text] : []));
}

describe("start_task", () => {
  test("makes a chip from the parent's HEAD on the parent's model, returns at once, chip has no chip tools", async () => {
    const { manager, parent, chip } = setup();
    const gate = deferred();
    chip("Add b.txt").reply({ gate: gate.promise, text: ["Added b.txt.\nAll good."] });
    parent.reply(
      { toolCalls: [start("Add B", "Add b.txt")] },
      { text: ["Started the task."] },
    );
    const p = await manager.create({ cwd: repo, prompt: "Split the work", model: "parent-model" });
    const parentDone = await settled(manager, p.id);
    // The parent finished its turn while the chip still waits on its LLM.
    expect(parentDone.status).toBe("done");
    const [c] = manager.listTasks(p.id);
    expect(c).toMatchObject({
      parentId: p.id,
      title: "Add B",
      repoRoot: repo,
      isolation: "worktree",
      branch: "agent/add-b",
      model: { modelId: "parent-model" },
      permissionMode: p.permissionMode,
    });
    expect(["queued", "running"]).toContain(c!.status);
    expect(await gitOk(c!.cwd, ["rev-parse", "HEAD"])).toBe(await gitOk(p.cwd, ["rev-parse", "HEAD"]));
    const [result] = toolResults(manager, p.id, "start_task");
    expect(result!.isError).toBe(false);
    expect(result!.text).toContain(c!.id);
    expect(result!.text).toContain("agent/add-b");

    // The brief is the chip's first message, marked as written by the parent.
    const first = manager.snapshot(c!.id)[0]!;
    expect(first).toMatchObject({ role: "user", text: "Add b.txt", origin: { kind: "parent", parentId: p.id } });
    // One level of nesting: the chip's LLM sees no chip tools, and its prompt says it is a task.
    await chip("Add b.txt").waitForCall(1);
    const chipCall = chip("Add b.txt").calls[0]!;
    expect(chipCall.tools?.map((t) => t.name)).toEqual(["ask_parent", "notify_parent", "update_plan", "turn_summary", "design_list", "design_read", "design_edit", "design_insert", "design_remove", "design_show", "dev_server"]);
    expect(chipCall.systemPrompt).toContain("You are a task started by another session");
    expect(chipCall.systemPrompt).not.toContain("start_task");
    const parentCall = parent.calls[0]!;
    expect(parentCall.tools?.map((t) => t.name)).toEqual(["start_task", "message_task", "list_tasks", "start_subagent", "list_subagents", "ask_user", "chapter", "update_plan", "propose_chip", "turn_summary", "design_list", "design_read", "design_edit", "design_insert", "design_remove", "design_show", "dev_server", "role_switch"]);
    expect(parentCall.systemPrompt).toContain("`start_task` starts a task");
    await expect(manager.startTask(c!.id, { title: "x", brief: "y" })).rejects.toThrow(/cannot start tasks/);

    gate.resolve();
    expect((await settled(manager, c!.id)).recap).toBe("Added b.txt.\nAll good.");
  });

  test("the model argument wins; a blank brief is a tool error; a folder outside git runs its task in place", async () => {
    const outside = join(root, "plain");
    await mkdir(outside);
    const { manager, parent } = setup();
    parent.reply(
      { toolCalls: [start("Fast", "Use the fast model", "fast-moe"), start("Empty", "   ")] },
      { text: ["ok"] },
    );
    const p = await manager.create({ cwd: repo, prompt: "go", model: "big" });
    await settled(manager, p.id);
    const results = toolResults(manager, p.id, "start_task");
    expect(results.map((r) => r.isError)).toEqual([false, true]);
    expect(results[1]!.text).toContain("brief is empty");
    expect(manager.listTasks(p.id).map((t) => t.model.modelId)).toEqual(["fast-moe"]);

    parent.reply({ toolCalls: [start("T", "brief")] }, { text: ["ok"] });
    const plain = await manager.create({ cwd: outside, prompt: "go", model: "big", inPlace: true });
    await settled(manager, plain.id);
    const [r] = toolResults(manager, plain.id, "start_task");
    expect(r!.isError).toBe(false);
    expect(manager.listTasks(plain.id)).toMatchObject([{ isolation: "in-place", cwd: outside, branch: null }]);
  });

  test("the session's chip model is the default; the model argument still wins; chips keep no chip model", async () => {
    const { manager, parent } = setup();
    parent.reply({ toolCalls: [start("Default", "on the chip model"), start("Own", "on its own model", "own-model")] }, { text: ["ok"] });
    const p = await manager.create({ cwd: repo, prompt: "go", model: "big", chipModel: "  fast-moe " });
    expect(p.chipModel).toEqual({ connectionId: "local", modelId: "fast-moe" });
    await settled(manager, p.id);
    const tasks = manager.listTasks(p.id);
    expect(tasks.map((t) => [t.title, t.model.modelId])).toEqual([
      ["Default", "fast-moe"],
      ["Own", "own-model"],
    ]);
    expect(tasks.every((t) => t.chipModel === undefined)).toBe(true);
    // Blank means "as the session".
    const plain = await manager.create({ cwd: repo, prompt: "go", model: "big", chipModel: "  " });
    expect(plain.chipModel).toBeUndefined();
  });

  test("at most 4 active chips per session; a finished chip frees its place", async () => {
    const { manager, parent, chip } = setup();
    const gates = [deferred(), deferred(), deferred(), deferred()];
    for (const [i, g] of gates.entries()) chip(`brief ${i}`).reply({ gate: g.promise, text: [`done ${i}`] });
    parent.reply(
      { toolCalls: [0, 1, 2, 3, 4].map((i) => start(`T${i}`, `brief ${i}`)) },
      { text: ["five tried"] },
    );
    const p = await manager.create({ cwd: repo, prompt: "many", model: "m" });
    await statusIs(manager, p.id, "done");
    const results = toolResults(manager, p.id, "start_task");
    expect(results.map((r) => r.isError)).toEqual([false, false, false, false, true]);
    expect(results[4]!.text).toContain("Too many active tasks: 4 of 4");
    expect(manager.listTasks(p.id)).toHaveLength(4);

    // The reports of the finished chips come in; then the parent may start another one.
    gates[0]!.resolve();
    await settled(manager, manager.listTasks(p.id)[0]!.id);
    await until(() => reports(manager, p.id).length === 1, "first report");
    await statusIs(manager, p.id, "done");
    parent.reply({ toolCalls: [start("T5", "brief 5")] }, { text: ["started"] });
    manager.prompt(p.id, "start one more");
    await until(() => toolResults(manager, p.id, "start_task").length === 6, "sixth call");
    expect(toolResults(manager, p.id, "start_task")[5]!.isError).toBe(false);
    for (const g of gates) g.resolve();
  });
});

describe("reports to the parent", () => {
  test("an idle parent gets a new turn with the chip's recap and branch", async () => {
    const { manager, parent, chip } = setup();
    const gate = deferred();
    chip("Write docs").reply({ gate: gate.promise, text: ["Wrote docs/x.md.\nChecked links.\nMore\nAnd more"] });
    parent.reply({ toolCalls: [start("Docs", "Write docs")] }, { text: ["Started."] }, { text: ["Docs task is done."] });
    const p = await manager.create({ cwd: repo, prompt: "docs please", model: "m" });
    await statusIs(manager, p.id, "done");
    const c = manager.listTasks(p.id)[0]!;
    expect(reports(manager, p.id)).toEqual([]);

    gate.resolve();
    await until(() => parent.calls.length === 3 && manager.get(p.id)!.status === "done", "parent's new turn");
    expect(manager.get(c.id)!.status).toBe("done");
    const [report] = reports(manager, p.id);
    expect(report).toEqual({
      kind: "taskReport",
      taskId: c.id,
      title: "Docs",
      status: "done",
      branch: "agent/docs",
      recap: "Wrote docs/x.md.\nChecked links.\nMore",
    });
    // What the model reads: the source mark with the title and the id (TALK-120), the branch and the recap.
    const text = userTexts(manager, p.id).at(-1)!;
    expect(text).toBe(`The task finished, branch agent/docs.\nResult:\nWrote docs/x.md.\nChecked links.\nMore`);
    const lastCall = parent.calls[2]!;
    expect(lastCall.messages.at(-1)).toMatchObject({ role: "user", content: `[from task "Docs" (id ${c.id})]\n${text}` });
    // The client gets the source as a field, the text without the mark.
    expect(manager.snapshot(p.id).at(-2)).toMatchObject({ role: "user", source: { kind: "chip", sessionId: c.id, title: "Docs" } });
    expect(manager.get(p.id)!.recap).toBe("Docs task is done.");
  });

  test("a running parent gets the report as a follow-up in the same run", async () => {
    const { manager, parent, chip } = setup();
    const parentGate = deferred();
    chip("quick").reply({ text: ["Quick result."] });
    parent.reply(
      { toolCalls: [start("Quick", "quick")] },
      // The parent keeps working (its reply hangs) while the chip finishes.
      { gate: parentGate.promise, text: ["Still working."] },
      { text: ["Got the report."] },
    );
    const p = await manager.create({ cwd: repo, prompt: "work", model: "m" });
    const c = await until(() => manager.listTasks(p.id)[0], "chip exists");
    await settled(manager, c.id);
    await until(() => reports(manager, p.id).length === 0 && parent.calls.length === 2, "parent in its second call");
    expect(manager.get(p.id)!.status).toBe("running");
    const statuses: SessionStatus[] = [];
    const off = manager.subscribe((m) => {
      if (m.t === "session" && m.session.id === p.id) statuses.push(m.session.status);
    });
    parentGate.resolve();
    await statusIs(manager, p.id, "done");
    off();
    // One run: the parent never went idle between its reply and the report.
    expect(statuses.filter((s) => s !== "running")).toEqual(["done"]);
    expect(parent.calls).toHaveLength(3);
    expect(reports(manager, p.id).map((r) => r.status)).toEqual(["done"]);
    expect(manager.get(p.id)!.recap).toBe("Got the report.");
  });

  test("a failed chip reports its error; a user message to a chip reports again", async () => {
    const { manager, parent, chip } = setup();
    chip("will fail").reply({ error: "context overflow" }, { text: ["Fixed after the user's hint."] });
    parent.reply({ toolCalls: [start("Fail", "will fail")] }, { text: ["Started."] });
    const p = await manager.create({ cwd: repo, prompt: "go", model: "m" });
    const c = await until(() => manager.listTasks(p.id)[0], "chip exists");
    await until(() => reports(manager, p.id).length === 1, "error report");
    expect(reports(manager, p.id)[0]).toMatchObject({ status: "error", error: { code: "llm_error", detail: "context overflow" } });
    expect(userTexts(manager, p.id).at(-1)).toContain("The task failed");
    await statusIs(manager, p.id, "done");

    // SPEC 5.3 step 4: the user writes to the chip; its new turn reports again.
    manager.prompt(c.id, "try again");
    await until(() => reports(manager, p.id).length === 2, "second report");
    expect(reports(manager, p.id)[1]).toMatchObject({ status: "done", recap: "Fixed after the user's hint." });
    // A user message to the chip carries no origin.
    expect(manager.snapshot(c.id).find((m) => m.role === "user" && m.text === "try again")).not.toHaveProperty("origin");
  });
});

describe("message_task and list_tasks", () => {
  test("a running chip gets the message as steering; an idle one starts a new turn; unknown ids are refused", async () => {
    const { manager, parent, chip } = setup();
    const toolGate = deferred();
    const c1 = chip("long job");
    // First the chip calls a tool that blocks; the parent's message arrives meanwhile.
    c1.reply({ gate: toolGate.promise, toolCalls: [{ name: "nope", args: {} }] }, { text: ["Did the job, in Rust."] }, { text: ["Added tests."] });
    parent.reply({ toolCalls: [start("Job", "long job")] }, { text: ["Started."] });
    const p = await manager.create({ cwd: repo, prompt: "go", model: "m" });
    await statusIs(manager, p.id, "done");
    const c = manager.listTasks(p.id)[0]!;
    await c1.waitForCall(1);

    parent.reply({ toolCalls: [{ name: "message_task", args: { id: c.id, text: "Use Rust" } }] }, { text: ["Told it."] });
    manager.prompt(p.id, "tell it to use Rust");
    await until(() => toolResults(manager, p.id, "message_task").length === 1, "message_task ran");
    expect(toolResults(manager, p.id, "message_task")[0]!.text).toContain("after its current step");
    toolGate.resolve();
    await until(() => reports(manager, p.id).length === 1, "report");
    // The message went into the same chip run, right after the tool result.
    expect(c1.calls).toHaveLength(2);
    // The model reads the parent's source mark first (TALK-120); the client gets the source as a field.
    expect(c1.calls[1]!.messages.at(-1)).toMatchObject({ role: "user", content: `[from parent "go" (id ${p.id})]\nUse Rust` });
    const steered = manager.snapshot(c.id).find((m) => m.role === "user" && m.text === "Use Rust");
    expect(steered).toMatchObject({ origin: { kind: "parent", parentId: p.id }, source: { kind: "parent", sessionId: p.id, title: "go" } });
    await statusIs(manager, p.id, "done");

    // An idle chip: a new turn, and a new report.
    parent.reply(
      {
        toolCalls: [
          { name: "message_task", args: { id: c.id, text: "Add tests" } },
          { name: "message_task", args: { id: "no-such-id", text: "hi" } },
          { name: "list_tasks", args: {} },
        ],
      },
      { text: ["ok"] },
    );
    manager.prompt(p.id, "more");
    await until(() => reports(manager, p.id).length === 2, "second report");
    const msgs = toolResults(manager, p.id, "message_task");
    expect(msgs[1]!.text).toContain("starts a new turn");
    expect(msgs[2]!.isError).toBe(true);
    expect(msgs[2]!.text).toContain("No task with id no-such-id");
    const list = toolResults(manager, p.id, "list_tasks")[0]!.text;
    expect(list).toContain(`- ${c.id} "Job": `);
    expect(list).toContain("branch agent/job");
    expect(reports(manager, p.id)[1]!.recap).toBe("Added tests.");
  });

  test("list_tasks shows status, branch, result and errors of own chips only", async () => {
    const { manager, parent, chip } = setup();
    chip("ok job").reply({ text: ["All fine.\nSecond line."] });
    chip("bad job").reply({ error: "boom" });
    parent.reply({ toolCalls: [start("Ok", "ok job"), start("Bad", "bad job")] }, { text: ["Started two."] });
    const p = await manager.create({ cwd: repo, prompt: "go", model: "m" });
    await until(() => reports(manager, p.id).length === 2, "two reports");
    await statusIs(manager, p.id, "done");
    // Another root session has no tasks of its own and cannot reach these.
    parent.reply({ toolCalls: [{ name: "list_tasks", args: {} }] }, { text: ["none"] });
    const other = await manager.create({ cwd: repo, prompt: "other", model: "m" });
    await settled(manager, other.id);
    expect(toolResults(manager, other.id, "list_tasks")[0]!.text).toBe("No tasks yet.");
    expect(() => manager.messageTask(other.id, manager.listTasks(p.id)[0]!.id, "hi")).toThrow(/No task with id/);

    parent.reply({ toolCalls: [{ name: "list_tasks", args: {} }] }, { text: ["listed"] });
    manager.prompt(p.id, "list");
    await until(() => toolResults(manager, p.id, "list_tasks").length === 1, "list ran");
    const [ok, bad] = manager.listTasks(p.id);
    expect(toolResults(manager, p.id, "list_tasks")[0]!.text).toBe(
      `- ${ok!.id} "Ok": done, branch agent/ok\n  result: All fine.\n    Second line.\n` +
        `- ${bad!.id} "Bad": error, branch agent/bad\n  error: llm_error (boom)`,
    );
  });
});

/** A daemon over WebSocket with a store, so it can be restarted. */
async function startDaemon(llms: ReturnType<typeof routedLlm>, store: SessionStore<SessionRecord>) {
  const manager = new SessionManager({
    streamFn: llms.streamFn,
    modelFactory: (id) => localModel(id, 8192, "http://llm.test/v1"),
    worktreesDir: worktrees,
    systemPrompt: systemPromptBuilder(),
    maxConcurrent: 10,
    store,
  });
  await manager.restore();
  const server = startServer({
    manager,
    port: 0,
    probeModels: async () => ({ online: true, models: [{ id: "m", contextWindow: 8192 }] }),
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
  servers.splice(servers.indexOf(d.server), 1);
}

describe("stop, resume, restart and delete", () => {
  test("abort stops a chip and tells the parent; resume continues it and reports again", async () => {
    const store = new SessionStore<SessionRecord>(join(root, "home", "sessions"));
    const llms = routedLlm();
    llms.chip("slow").reply({ hang: true }, { text: ["Finished after resume."] });
    llms.parent.reply({ toolCalls: [start("Slow", "slow")] }, { text: ["Started."] });
    const d = await startDaemon(llms, store);
    d.client.send({ t: "create", reqId: "r1", cwd: repo, prompt: "go", model: "m" });
    const { id: pid } = await d.client.waitFor("created");
    const chipMeta = await d.client.waitFor("session", (m) => m.session.parentId === pid && m.session.status === "running");
    const cid = chipMeta.session.id;
    await d.client.waitFor("session", (m) => m.session.id === pid && m.session.status === "done");

    // Not stopped yet: nothing to resume.
    d.client.send({ t: "resume", id: cid });
    expect(await d.client.waitFor("error")).toMatchObject({ code: "not_resumable", params: { id: cid, status: "running" } });

    d.client.send({ t: "abort", id: cid });
    await d.client.waitFor("session", (m) => m.session.id === cid && m.session.status === "stopped");
    // The parent hears of it ("родитель уведомлён") in a new turn.
    const stoppedReport = await d.client.waitFor(
      "message",
      (m) => m.id === pid && m.message.role === "user" && m.message.origin?.kind === "taskReport",
    );
    expect(stoppedReport.message).toMatchObject({ origin: { status: "stopped", taskId: cid } });
    expect((stoppedReport.message as { text: string }).text).toContain("The task was stopped by the user");
    await until(() => d.manager.get(pid)!.status === "done", "parent idle");

    d.client.send({ t: "resume", id: cid });
    const resumeMsg = await d.client.waitFor("message", (m) => m.id === cid && m.message.role === "user" && m.message.origin?.kind === "resume");
    expect(resumeMsg.message).toMatchObject({ text: "Continue the task from where you stopped." });
    await d.client.waitFor("session", (m) => m.session.id === cid && m.session.status === "done");
    await d.client.waitFor(
      "message",
      (m) => m.id === pid && m.message.role === "user" && m.message.origin?.kind === "taskReport" && m.message.origin.status === "done",
    );
    // Snapshots carry the origin too.
    d.client.send({ t: "open", id: pid });
    const snap = await d.client.waitFor("snapshot", (m) => m.id === pid);
    expect(snap.messages.filter((m) => m.role === "user" && m.origin?.kind === "taskReport")).toHaveLength(2);
    // Done is not resumable either.
    d.client.send({ t: "resume", id: cid });
    await until(() => d.client.received.filter((m) => m.t === "error").length === 2, "second error");
    await stopDaemon(d);
  });

  test("a daemon restart with live chips: they come back stopped under their parent, no report on shutdown", async () => {
    const store = new SessionStore<SessionRecord>(join(root, "home", "sessions"));
    const llms = routedLlm();
    llms.chip("job A").reply({ hang: true });
    llms.chip("job B").reply({ hang: true });
    llms.parent.reply({ toolCalls: [start("A", "job A"), start("B", "job B")] }, { text: ["Started two."] });
    const d1 = await startDaemon(llms, store);
    d1.client.send({ t: "create", reqId: "r1", cwd: repo, prompt: "go", model: "m" });
    const { id: pid } = await d1.client.waitFor("created");
    await until(() => d1.manager.listTasks(pid).filter((t) => t.status === "running").length === 2, "two chips run");
    await until(() => d1.manager.get(pid)!.status === "done", "parent done");
    const parentCalls = llms.parent.calls.length;
    await stopDaemon(d1);
    // The aborted chips did not wake the parent on the way down.
    expect(llms.parent.calls.length).toBe(parentCalls);

    const d2 = await startDaemon(llms, store);
    const chips = d2.init.sessions.filter((s) => s.parentId === pid);
    expect(chips.map((c) => [c.title, c.status]).sort()).toEqual([
      ["A", "stopped"],
      ["B", "stopped"],
    ]);
    expect(reports(d2.manager, pid)).toEqual([]);
    expect(d2.manager.listTasks(pid)).toHaveLength(2);

    // The parent still drives them, and they still report to it.
    const a = chips.find((c) => c.title === "A")!;
    llms.chip("job A").reply({ text: ["A done after restart."] });
    llms.parent.reply({ toolCalls: [{ name: "message_task", args: { id: a.id, text: "carry on" } }] }, { text: ["ok"] }, { text: ["noted"] });
    d2.client.send({ t: "prompt", id: pid, text: "continue A" });
    await d2.client.waitFor(
      "message",
      (m) => m.id === pid && m.message.role === "user" && m.message.origin?.kind === "taskReport",
      3000,
    );
    expect(reports(d2.manager, pid)[0]).toMatchObject({ taskId: a.id, status: "done", recap: "A done after restart." });
    // And the user resumes B.
    const b = chips.find((c) => c.title === "B")!;
    llms.chip("job B").reply({ text: ["B done."] });
    d2.client.send({ t: "resume", id: b.id });
    await until(() => reports(d2.manager, pid).length === 2, "B reports");
    await stopDaemon(d2);
  });

  test("chipModel on the wire is kept with the session across a restart and picks the chips' model", async () => {
    const store = new SessionStore<SessionRecord>(join(root, "home", "sessions"));
    const llms = routedLlm();
    llms.parent.reply({ text: ["Nothing yet."] });
    const d1 = await startDaemon(llms, store);
    d1.client.send({ t: "create", reqId: "r1", cwd: repo, prompt: "go", model: "m", chipModel: "fast-moe" });
    const { id: pid } = await d1.client.waitFor("created");
    const first = await d1.client.waitFor("session", (m) => m.session.id === pid);
    expect(first.session.chipModel).toEqual({ connectionId: "local", modelId: "fast-moe" });
    await until(() => d1.manager.get(pid)!.status === "done", "parent done");
    await stopDaemon(d1);

    const d2 = await startDaemon(llms, store);
    expect(d2.init.sessions.find((s) => s.id === pid)!.chipModel).toEqual({ connectionId: "local", modelId: "fast-moe" });
    llms.chip("after restart").reply({ text: ["ok"] });
    llms.parent.reply({ toolCalls: [start("Later", "after restart")] }, { text: ["Started."] }, { text: ["Seen."] });
    d2.client.send({ t: "prompt", id: pid, text: "start one" });
    const chip = await until(() => d2.manager.listTasks(pid)[0], "chip started");
    expect(chip.model.modelId).toBe("fast-moe");
    await until(() => reports(d2.manager, pid).length === 1 && d2.manager.get(pid)!.status === "done", "chip reports");
    await stopDaemon(d2);
  });

  test("deleting a parent deletes its chips first, with the same options, and running chips do not report", async () => {
    const store = new SessionStore<SessionRecord>(join(root, "home", "sessions"));
    const llms = routedLlm();
    llms.chip("busy").reply({ hang: true });
    llms.chip("finished").reply({ text: ["Done."] });
    llms.parent.reply({ toolCalls: [start("Busy", "busy"), start("Finished", "finished")] }, { text: ["Started."] }, { text: ["Seen."] });
    const d = await startDaemon(llms, store);
    d.client.send({ t: "create", reqId: "r1", cwd: repo, prompt: "go", model: "m" });
    const { id: pid } = await d.client.waitFor("created");
    await until(() => reports(d.manager, pid).length === 1 && d.manager.get(pid)!.status === "done", "finished chip reported");
    const chips = d.manager.listTasks(pid);
    expect(chips.map((c) => c.status).sort()).toEqual(["done", "running"]);
    const parentCalls = llms.parent.calls.length;

    // Without explicit consent the chips' transcripts are not deleted: nothing happens.
    d.client.send({ t: "delete", reqId: "del-1", id: pid, removeBranch: true } as never);
    expect(await d.client.waitFor("error", (m) => m.reqId === "del-1")).toMatchObject({ code: "has_chips", params: { id: pid, count: 2 } });
    expect(d.manager.list()).toHaveLength(3);

    // A malformed confirmation is refused, never read as «all chips».
    d.client.send({ t: "delete", reqId: "del-3", id: pid, withChips: true, chipIds: "all" } as never);
    expect(await d.client.waitFor("error", (m) => m.reqId === "del-3")).toMatchObject({ code: "invalid_message" });
    expect(d.manager.list()).toHaveLength(3);
    // The dialog named only one of the two chips: a set that changed since is refused, nothing goes.
    d.client.send({ t: "delete", reqId: "del-2", id: pid, removeBranch: true, withChips: true, chipIds: [chips[0]!.id] } as never);
    expect(await d.client.waitFor("error", (m) => m.reqId === "del-2")).toMatchObject({ code: "has_chips", params: { id: pid, count: 2 } });
    expect(d.manager.list()).toHaveLength(3);
    for (const c of chips) expect(existsSync(c.worktree!)).toBe(true);

    d.client.send({ t: "delete", id: pid, removeBranch: true, withChips: true, chipIds: chips.map((c) => c.id).reverse() });
    await d.client.waitFor("sessionDeleted", (m) => m.id === pid);
    const deleted = d.client.received.flatMap((m) => (m.t === "sessionDeleted" ? [m.id] : []));
    // Chips first, then the parent.
    expect(deleted.slice(-3).sort()).toEqual([...chips.map((c) => c.id), pid].sort());
    expect(deleted.at(-1)).toBe(pid);
    expect(d.manager.list()).toEqual([]);
    for (const c of chips) expect(existsSync(c.worktree!)).toBe(false);
    expect(await gitOk(repo, ["branch", "--list", "agent/*"])).toBe("");
    expect(llms.parent.calls.length).toBe(parentCalls);
    expect(await store.load()).toEqual([]);
    await stopDaemon(d);
  });

  test("a chip that cannot be deleted keeps the parent: chip_delete_failed", async () => {
    const { manager, parent, chip } = setup();
    chip("c").reply({ text: ["ok"] });
    parent.reply({ toolCalls: [start("C", "c")] }, { text: ["Started."] }, { text: ["Seen."] });
    const p = await manager.create({ cwd: repo, prompt: "go", model: "m" });
    await until(() => reports(manager, p.id).length === 1 && manager.get(p.id)!.status === "done", "reported");
    const c = manager.listTasks(p.id)[0]!;
    // The repository is gone: removing the chip's branch cannot be confirmed.
    await rm(join(repo, ".git"), { recursive: true, force: true });
    await rm(c.worktree!, { recursive: true, force: true });
    await expect(manager.delete(p.id, { removeBranch: true, withChips: true })).rejects.toMatchObject({
      code: "chip_delete_failed",
      params: { id: c.id, code: "git_failed" },
    });
    expect(manager.get(p.id)).toBeDefined();
    expect(manager.get(c.id)).toBeDefined();
  });
});

describe("CLI --wait-tasks", () => {
  test("the CLI waits for two chips and prints their reports and the parent's last turn; --resume continues a chip", async () => {
    const store = new SessionStore<SessionRecord>(join(root, "home", "sessions"));
    const llms = routedLlm();
    const gateB = deferred();
    llms.chip("brief A").reply({ text: ["A is done."] });
    llms.chip("brief B").reply({ gate: gateB.promise, text: ["B is done."] });
    llms.parent.reply(
      { toolCalls: [start("Task A", "brief A"), start("Task B", "brief B")] },
      { text: ["Started two tasks."] },
      { text: ["Both tasks finished."] },
      { text: ["Both tasks finished."] },
    );
    const d = await startDaemon(llms, store);
    let output = "";
    const cli = runCli(
      { kind: "create", cwd: repo, task: "split it", waitTasks: true },
      { url: d.server.url, token: TEST_TOKEN, out: (s) => void (output += s) },
    );
    // The parent's first turn ends while B still works: the CLI keeps waiting.
    await until(() => output.includes("[waiting for"), "CLI waits");
    gateB.resolve();
    expect(await cli).toBe(0);
    const pid = d.manager.list().find((s) => s.parentId === null)!.id;
    expect(reports(d.manager, pid).map((r) => r.title).sort()).toEqual(["Task A", "Task B"]);
    expect(output).toContain('[task "Task A" running]');
    expect(output).toContain('[task "Task B" done] B is done.');
    expect(output).toContain('[report] task "Task B" done: B is done.');
    expect(output).toContain("Both tasks finished.");
    expect(output.trimEnd().split("\n").at(-1)).toBe(`continue: --session ${pid} "<text>"`);

    // --resume on a done chip is refused with the daemon's code.
    const chipA = d.manager.listTasks(pid)[0]!;
    output = "";
    expect(await runCli({ kind: "resume", session: chipA.id }, { url: d.server.url, token: TEST_TOKEN, out: (s) => void (output += s) })).toBe(1);
    expect(output).toContain("error: not_resumable");
    await stopDaemon(d);
  });
});

describe("review fixes", () => {
  test("a chip stopped before its first run keeps its brief; resume runs with it", async () => {
    const { manager, parent, chip } = setup({ maxConcurrent: 1 });
    const gate = deferred();
    parent.reply({ toolCalls: [start("Later", "the brief")] }, { gate: gate.promise, text: ["Started."] }, { text: ["Seen."] });
    const p = await manager.create({ cwd: repo, prompt: "go", model: "m" });
    // The parent holds the only slot: the chip waits in the queue.
    const c = await until(() => manager.listTasks(p.id)[0], "chip exists");
    expect(manager.get(c.id)!.status).toBe("queued");
    manager.abort(c.id);
    expect(manager.get(c.id)!.status).toBe("stopped");
    expect(manager.snapshot(c.id)).toMatchObject([{ role: "user", text: "the brief", origin: { kind: "parent" } }]);
    gate.resolve();
    await until(() => reports(manager, p.id).length === 1 && manager.get(p.id)!.status === "done", "stopped report read");

    chip("the brief").reply({ text: ["Did it."] });
    manager.resume(c.id);
    expect((await settled(manager, c.id)).recap).toBe("Did it.");
    const call = chip("the brief").calls[0]!;
    expect(call.messages.map((m) => (m.role === "user" ? m.content : m.role))).toEqual([
      `[from parent "go" (id ${p.id})]\nthe brief`,
      "Continue the task from where you stopped.",
    ]);
  });

  test("message_task to an idle chip counts toward the limit; an active chip always takes messages", async () => {
    const { manager, parent, chip } = setup({ maxActiveTasks: 1 });
    chip("first").reply({ text: ["first done"] });
    parent.reply({ toolCalls: [start("First", "first")] }, { text: ["ok"] }, { text: ["seen"] });
    const p = await manager.create({ cwd: repo, prompt: "go", model: "m" });
    await until(() => reports(manager, p.id).length === 1 && manager.get(p.id)!.status === "done", "first reported");
    const first = manager.listTasks(p.id)[0]!;
    chip("second").reply({ hang: true });
    parent.reply({ toolCalls: [start("Second", "second")] }, { text: ["ok"] });
    manager.prompt(p.id, "start the second");
    await until(() => manager.listTasks(p.id)[1]?.status === "running", "second runs");
    expect(() => manager.messageTask(p.id, first.id, "more")).toThrow(/Too many active tasks: 1 of 1/);
    const second = manager.listTasks(p.id)[1]!;
    expect(manager.messageTask(p.id, second.id, "hurry").steered).toBe(true);
    manager.abort(second.id);
  });

  test("a report queued for a busy parent survives a daemon restart", async () => {
    const store = new SessionStore<SessionRecord>(join(root, "home", "sessions"));
    const llms = routedLlm();
    llms.chip("fast").reply({ text: ["Fast result."] });
    llms.parent.reply({ toolCalls: [start("Fast", "fast")] }, { hang: true });
    const d1 = await startDaemon(llms, store);
    d1.client.send({ t: "create", reqId: "r1", cwd: repo, prompt: "go", model: "m" });
    const { id: pid } = await d1.client.waitFor("created");
    await until(() => d1.manager.listTasks(pid)[0]?.status === "done", "chip done");
    await Bun.sleep(5);
    expect(d1.manager.get(pid)!.status).toBe("running");
    await stopDaemon(d1);

    const d2 = await startDaemon(llms, store);
    const [report] = reports(d2.manager, pid);
    expect(report).toMatchObject({ title: "Fast", status: "done", recap: "Fast result." });
    expect(d2.manager.get(pid)!.status).toBe("stopped");
    await stopDaemon(d2);
  });

  test("a chip whose result could not be saved reports save_failed, as its clients see", async () => {
    const store = new SessionStore<SessionRecord>(join(root, "home", "sessions"));
    const save = store.save.bind(store);
    store.save = async (r) => {
      if (r.parentId !== null && r.status === "done") throw new Error("disk full");
      await save(r);
    };
    const { manager, parent, chip } = setup({ store });
    chip("unlucky").reply({ text: ["Looks done."] });
    parent.reply({ toolCalls: [start("Unlucky", "unlucky")] }, { text: ["ok"] });
    const p = await manager.create({ cwd: repo, prompt: "go", model: "m" });
    await until(() => reports(manager, p.id).length === 1, "report");
    const c = manager.listTasks(p.id)[0]!;
    expect(c.status).toBe("error");
    expect(reports(manager, p.id)[0]).toMatchObject({ status: "error", error: { code: "save_failed" }, recap: "Looks done." });
  });
});

describe("review fixes, round 2", () => {
  test("a stopped turn reports only its own text; a prompt sent while stopping does not swallow the report", async () => {
    const { manager, parent, chip } = setup();
    const c1 = chip("job");
    c1.reply({ text: ["First result."] });
    parent.reply({ toolCalls: [start("Job", "job")] }, { text: ["ok"] }, { text: ["seen"] }, { text: ["seen"] }, { text: ["seen"] });
    const p = await manager.create({ cwd: repo, prompt: "go", model: "m" });
    await until(() => reports(manager, p.id).length === 1 && manager.get(p.id)!.status === "done", "first report");
    const c = manager.listTasks(p.id)[0]!;

    // The next turn is stopped before it says anything: no "First result." in its report.
    c1.reply({ hang: true }, { text: ["After the hint."] });
    manager.prompt(c.id, "again");
    await statusIs(manager, c.id, "running");
    manager.abort(c.id);
    // A prompt right after the abort, before the run settled: the next turn is queued.
    manager.prompt(c.id, "use the hint");
    await until(() => reports(manager, p.id).length === 3, "stopped and done reports");
    const [, stopped, done] = reports(manager, p.id);
    expect(stopped).toMatchObject({ status: "stopped", recap: "" });
    expect(done).toMatchObject({ status: "done", recap: "After the hint." });
  });

  test("a parent delete waits out a chip delete of another request: session_busy", async () => {
    const { manager, parent, chip } = setup();
    chip("c").reply({ hang: true });
    parent.reply({ toolCalls: [start("C", "c")] }, { text: ["ok"] });
    const p = await manager.create({ cwd: repo, prompt: "go", model: "m" });
    const c = await until(() => manager.listTasks(p.id)[0], "chip");
    await statusIs(manager, c.id, "running");
    await statusIs(manager, p.id, "done");
    // Still in its git step when the parent's delete comes.
    const chipDelete = manager.delete(c.id, { removeWorktree: false, removeBranch: true });
    // Consent counts the chip being deleted too.
    await expect(manager.delete(p.id)).rejects.toMatchObject({ code: "has_chips", params: { count: 1 } });
    await expect(manager.delete(p.id, { withChips: true })).rejects.toMatchObject({ code: "session_busy", params: { id: c.id } });
    // git keeps a branch its worktree still uses: that delete fails and the chip stays.
    await expect(chipDelete).rejects.toMatchObject({ code: "git_failed" });
    expect(existsSync(c.worktree!)).toBe(true);
    await manager.delete(p.id, { withChips: true });
    expect(manager.list()).toEqual([]);
  });

  test("a chip whose delete fails still reports the run the delete stopped", async () => {
    const store = new SessionStore<SessionRecord>(join(root, "home", "sessions"));
    store.delete = async () => {
      throw new Error("read-only disk");
    };
    const { manager, parent, chip } = setup({ store });
    chip("c").reply({ hang: true });
    parent.reply({ toolCalls: [start("C", "c")] }, { text: ["ok"] }, { text: ["seen"] });
    const p = await manager.create({ cwd: repo, prompt: "go", model: "m" });
    const c = await until(() => manager.listTasks(p.id)[0], "chip");
    await statusIs(manager, c.id, "running");
    await statusIs(manager, p.id, "done");
    // The record cannot be removed: the delete fails after it stopped the run.
    await expect(manager.delete(c.id, { removeWorktree: false })).rejects.toMatchObject({ code: "delete_failed" });
    await until(() => reports(manager, p.id).length === 1, "held report sent");
    expect(reports(manager, p.id)[0]).toMatchObject({ taskId: c.id, status: "stopped" });
    // The chip stays, stopped by the delete (CHIP-030).
    await statusIs(manager, c.id, "stopped");
    expect(manager.get(c.id)!.stop).toMatchObject({ reason: "delete" });
  });

  test("a report that comes while the daemon stops is saved with the parent for after the restart", async () => {
    const store = new SessionStore<SessionRecord>(join(root, "home", "sessions"));
    const llms = routedLlm();
    const gate = deferred();
    llms.chip("late").reply({ gate: gate.promise, text: ["Late result."] });
    llms.parent.reply({ toolCalls: [start("Late", "late")] }, { text: ["ok"] });
    const d1 = await startDaemon(llms, store);
    d1.client.send({ t: "create", reqId: "r1", cwd: repo, prompt: "go", model: "m" });
    const { id: pid } = await d1.client.waitFor("created");
    await until(() => d1.manager.listTasks(pid)[0]?.status === "running" && d1.manager.get(pid)!.status === "done", "chip runs");
    // Slow saves: the chip's reply lands while shutdown is already under way.
    const save = store.save.bind(store);
    store.save = async (r) => {
      await Bun.sleep(5);
      await save(r);
    };
    gate.resolve();
    await llms.chip("late").waitForCall(1);
    await Bun.sleep(1);
    const parentCalls = llms.parent.calls.length;
    await stopDaemon(d1);
    expect(llms.parent.calls.length).toBe(parentCalls);
    store.save = save;

    const d2 = await startDaemon(llms, store);
    const chipMeta = d2.manager.listTasks(pid)[0]!;
    // Either the chip's reply made it (then its report is with the parent) or the run was cut (stopped).
    if (chipMeta.status === "done") expect(reports(d2.manager, pid)).toMatchObject([{ status: "done", recap: "Late result." }]);
    else expect(chipMeta.status).toBe("stopped");
    await stopDaemon(d2);
  });
});

describe("run queue (SPEC 4.4, CHIP-024)", () => {
  const busy = (limit: number) => ({
    code: "connection_busy",
    params: { connectionId: "local", connection: "local", limit },
  });

  test("chips and root sessions share their connection's queue, in FIFO order", async () => {
    const { manager, parent, chip } = setup({ maxConcurrent: undefined });
    const order: string[] = [];
    manager.subscribe((m) => {
      if (m.t === "session" && m.session.status === "running" && !order.includes(m.session.id)) order.push(m.session.id);
    });
    const gP = deferred();
    const g1 = deferred();
    parent.reply(
      { toolCalls: [start("One", "brief 1"), start("Two", "brief 2")] },
      { gate: gP.promise, text: ["parent waits"] },
      { text: ["second root done"] },
    );
    chip("brief 1").reply({ gate: g1.promise, text: ["one done"] });
    chip("brief 2").reply({ text: ["two done"] });
    const p = await manager.create({ cwd: repo, prompt: "split", model: "m" });
    await chip("brief 1").waitForCall(1);
    await until(() => manager.listTasks(p.id).length === 2 && manager.get(p.id)?.status === "running", "both chips exist");
    const [c1, c2] = manager.listTasks(p.id);
    // Two runs on a local connection: the parent and the first chip; the second chip waits.
    expect(manager.get(c2!.id)).toMatchObject({ status: "queued", queueReason: busy(2) });
    const r2 = await manager.create({ cwd: repo, prompt: "another root", model: "m" });
    expect(manager.get(r2.id)).toMatchObject({ status: "queued", queueReason: busy(2) });
    g1.resolve();
    await statusIs(manager, r2.id, "done");
    expect(order).toEqual([p.id, c1!.id, c2!.id, r2.id]);
    gP.resolve();
    await until(() => reports(manager, p.id).length === 2 && manager.get(p.id)?.status === "done", "parent hears both");
  });

  test("a chip on the session's chip model queues on that model's connection", async () => {
    const { manager, parent, chip } = setup({ maxConcurrent: 1 });
    const gP = deferred();
    parent.reply({ toolCalls: [start("Fast", "on the chip model")] }, { gate: gP.promise, text: ["parent waits"] });
    chip("on the chip model").reply({ text: ["chip done"] });
    const p = await manager.create({ cwd: repo, prompt: "go", model: "big", chipModel: "fast", connectionId: "other" });
    expect(p.chipModel).toEqual({ connectionId: "other", modelId: "fast" });
    const c = await until(() => manager.listTasks(p.id)[0], "chip exists");
    expect(c.model).toEqual({ connectionId: "other", modelId: "fast" });
    // The parent runs on "other" (limit 1): the chip waits in that connection's queue.
    expect(manager.get(c.id)).toMatchObject({
      status: "queued",
      queueReason: { code: "connection_busy", params: { connectionId: "other", limit: 1 } },
    });
    gP.resolve();
    await statusIs(manager, c.id, "done");
  });

  test("a chip that loses the model server waits and reports only when its turn really ends", async () => {
    const { manager, parent, chip } = setup();
    let online = false;
    manager.setConnectionProbe("local", async () => online);
    parent.reply({ toolCalls: [start("T", "brief x")] }, { text: ["started"] });
    chip("brief x").reply({ error: "fetch failed: ECONNREFUSED" }, { text: ["chip done"] });
    const p = await manager.create({ cwd: repo, prompt: "go", model: "m" });
    await statusIs(manager, p.id, "done");
    const [c] = manager.listTasks(p.id);
    const waiting = await until(() => manager.get(c!.id)?.queueReason?.code === "connection_offline" && manager.get(c!.id), "chip waits");
    expect(waiting.status).toBe("queued");
    expect(manager.listTasks(p.id)[0]!.queueReason?.code).toBe("connection_offline");
    await Bun.sleep(10);
    expect(reports(manager, p.id)).toEqual([]);
    online = true;
    manager.setConnectionOnline("local", true);
    await statusIs(manager, c!.id, "done");
    await until(() => reports(manager, p.id).length === 1, "one report");
    expect(reports(manager, p.id)[0]).toMatchObject({ status: "done", recap: "chip done" });
  });

  test("resume of a chip is not held by the 4-chip limit, but waits for a run slot", async () => {
    const { manager, parent } = setup({ maxConcurrent: 1 });
    const gP = deferred();
    const gQ = deferred();
    parent.reply(
      { toolCalls: ["a", "b", "c", "d"].map((x) => start(x.toUpperCase(), `brief ${x}`)) },
      { gate: gP.promise, toolCalls: [start("E", "brief e")] },
      { gate: gQ.promise, text: ["parent done"] },
    );
    const p = await manager.create({ cwd: repo, prompt: "many", model: "m" });
    await until(() => manager.listTasks(p.id).length === 4, "four chips");
    const a = manager.listTasks(p.id)[0]!;
    expect(manager.get(a.id)).toMatchObject({ status: "queued", queueReason: busy(1) });
    manager.abort(a.id);
    await statusIs(manager, a.id, "stopped");
    gP.resolve();
    await until(() => manager.listTasks(p.id).length === 5, "fifth chip");
    expect(manager.listTasks(p.id).filter((t) => ["queued", "running"].includes(t.status))).toHaveLength(4);
    manager.resume(a.id);
    expect(manager.get(a.id)).toMatchObject({ status: "queued", queueReason: busy(1) });
    gQ.resolve();
    await statusIs(manager, a.id, "done");
    for (const t of manager.listTasks(p.id)) await settled(manager, t.id);
  });
});

describe("CHIP-030: set-wide unmerged commits, stop reasons, report of a deleted chip", () => {
  /** A parent whose branch has a commit of its own, and a chip branched from it with one more. */
  async function parentAndChip(manager: SessionManager, parent: FakeLlm, chip: (b: string) => FakeLlm) {
    parent.reply({ text: ["Ready."] });
    const p = await manager.create({ cwd: repo, prompt: "go", model: "m" });
    await statusIs(manager, p.id, "done");
    await writeFile(join(p.worktree!, "shared.txt"), "parent work\n");
    await gitOk(p.worktree!, ["add", "-A"]);
    await gitOk(p.worktree!, ["commit", "-q", "-m", "parent work"]);
    chip("c").reply({ text: ["Chip done."] });
    parent.reply({ toolCalls: [start("C", "c")] }, { text: ["Started."] }, { text: ["Seen."] });
    manager.prompt(p.id, "start a chip");
    const c = await until(() => manager.listTasks(p.id)[0], "chip");
    await statusIs(manager, c.id, "done");
    await until(() => reports(manager, p.id).length === 1 && manager.get(p.id)!.status === "done", "reported");
    await writeFile(join(c.worktree!, "chip.txt"), "chip work\n");
    await gitOk(c.worktree!, ["add", "-A"]);
    await gitOk(c.worktree!, ["commit", "-q", "-m", "chip work"]);
    return { p: manager.get(p.id)!, c: manager.get(c.id)! };
  }

  test("a commit only the parent and its chip share is unmerged for the set, not when another branch holds it", async () => {
    const { manager, parent, chip } = setup();
    const { p, c } = await parentAndChip(manager, parent, chip);
    // One by one, the parent's commit looks safe: the chip's branch holds it.
    expect(await manager.branchStatus(p.id)).toMatchObject({ unmergedCommits: 0 });
    expect(await manager.branchStatus(c.id)).toMatchObject({ unmergedCommits: 1 });
    // Deleting both loses it.
    const all = await manager.branchStatusWithChips(p.id);
    expect(all.status).toMatchObject({ branch: p.branch, unmergedCommits: 1 });
    expect(all.set).toEqual({ chips: [{ id: c.id, status: expect.objectContaining({ branch: c.branch, unmergedCommits: 2 }) }], unmergedCommits: 2 });
    // Another branch holds the parent's commit: only the chip's own commit is at risk.
    await gitOk(repo, ["branch", "keep", p.branch!]);
    const kept = await manager.branchStatusWithChips(p.id);
    expect(kept.status.unmergedCommits).toBe(0);
    expect(kept.set.chips[0]!.status.unmergedCommits).toBe(1);
    expect(kept.set.unmergedCommits).toBe(1);
    // A tag holds it as well.
    await gitOk(repo, ["branch", "-D", "keep"]);
    await gitOk(repo, ["tag", "keep-tag", c.branch!]);
    expect((await manager.branchStatusWithChips(p.id)).set.unmergedCommits).toBe(0);
  });

  test("branchStatus withChips on the wire answers with the set", async () => {
    const store = new SessionStore<SessionRecord>(join(root, "home", "sessions"));
    const llms = routedLlm();
    const d = await startDaemon(llms, store);
    const { p, c } = await parentAndChip(d.manager, llms.parent, llms.chip);
    d.client.send({ t: "branchStatus", reqId: "b1", id: p.id, withChips: true });
    const answer = await d.client.waitFor("branchStatus", (m) => m.reqId === "b1");
    expect(answer.status.unmergedCommits).toBe(1);
    expect(answer.set).toMatchObject({ chips: [{ id: c.id, status: { unmergedCommits: 2 } }], unmergedCommits: 2 });
    d.client.send({ t: "branchStatus", reqId: "b2", id: p.id });
    const single = await d.client.waitFor("branchStatus", (m) => m.reqId === "b2");
    expect(single.status.unmergedCommits).toBe(0);
    expect(single.set).toBeUndefined();
    await stopDaemon(d);
  });

  /** The stopped reply's mark in the snapshot. */
  const stoppedReplies = (m: SessionManager, id: string) =>
    m.snapshot(id).flatMap((x) => (x.role === "assistant" && x.error?.code === "aborted" ? [x.stop] : []));

  test("stop reasons: the user (running and queued), kept across a restart; a restart; cleared by resume", async () => {
    const store = new SessionStore<SessionRecord>(join(root, "home", "sessions"));
    const llms = routedLlm();
    llms.chip("run").reply({ hang: true });
    llms.parent.reply({ toolCalls: [start("Run", "run")] }, { text: ["Started."] }, { text: ["Seen."] });
    const d1 = await startDaemon(llms, store);
    const p = await d1.manager.create({ cwd: repo, prompt: "go", model: "m" });
    const c = await until(() => d1.manager.listTasks(p.id)[0], "chip");
    await statusIs(d1.manager, c.id, "running");
    const before = Date.now();
    d1.client.send({ t: "abort", id: c.id });
    const stopped = await d1.client.waitFor("session", (m) => m.session.id === c.id && m.session.status === "stopped");
    expect(stopped.session.stop).toMatchObject({ reason: "user" });
    expect(stopped.session.stop!.at).toBeGreaterThanOrEqual(before);
    expect(stoppedReplies(d1.manager, c.id)).toEqual([stopped.session.stop]);
    // The live message carries the mark too.
    const live = d1.client.received.find((m) => m.t === "message" && m.id === c.id && m.message.role === "assistant" && m.message.error?.code === "aborted");
    expect(live).toMatchObject({ message: { stop: { reason: "user" } } });
    await until(() => reports(d1.manager, p.id).length === 1 && d1.manager.get(p.id)!.status === "done", "parent notified");

    // A second session runs when the daemon stops.
    llms.parent.reply({ hang: true });
    const r = await d1.manager.create({ cwd: repo, prompt: "long", model: "m" });
    await statusIs(d1.manager, r.id, "running");
    await stopDaemon(d1);

    const d2 = await startDaemon(llms, store);
    // The user's stop survives the restart; the run the shutdown cut is the restart's.
    expect(d2.manager.get(c.id)!.stop).toEqual(stopped.session.stop);
    expect(stoppedReplies(d2.manager, c.id)).toEqual([stopped.session.stop]);
    expect(d2.manager.get(r.id)).toMatchObject({ status: "stopped", stop: { reason: "restart" } });
    expect(stoppedReplies(d2.manager, r.id)).toMatchObject([{ reason: "restart" }]);
    // Resuming clears it.
    llms.parent.reply({ text: ["Resumed."] });
    d2.manager.resume(r.id);
    await statusIs(d2.manager, r.id, "done");
    expect(d2.manager.get(r.id)!.stop).toBeUndefined();
    await stopDaemon(d2);
  });

  test("a session the daemon died with comes back stopped by the restart; a queued one the user stops is the user's", async () => {
    const store = new SessionStore<SessionRecord>(join(root, "home", "sessions"));
    const { manager, parent } = setup({ store, maxConcurrent: 1 });
    parent.reply({ hang: true });
    const a = await manager.create({ cwd: repo, prompt: "first", model: "m" });
    await statusIs(manager, a.id, "running");
    const b = await manager.create({ cwd: repo, prompt: "second", model: "m" });
    expect(manager.get(b.id)!.status).toBe("queued");
    // What a command of its cut turn left running ends too (Windows, WIN-247).
    let left = true;
    manager.devServers.keepJob(b.id, { kill: () => void (left = false), alive: () => left, listens: () => null, close: () => void (left = false) });
    manager.abort(b.id);
    expect(left).toBe(false);
    expect(manager.get(b.id)).toMatchObject({ status: "stopped", stop: { reason: "user" } });
    // A crash: the saved record still says `running`.
    let saved: SessionRecord[] = [];
    for (let i = 0; i < 200; i++) {
      saved = await store.load();
      if (saved.find((x) => x.id === a.id)?.status === "running" && saved.find((x) => x.id === b.id)?.status === "stopped") break;
      await Bun.sleep(5);
    }
    expect(saved.find((x) => x.id === a.id)!.status).toBe("running");
    expect(saved.find((x) => x.id === b.id)!.stop).toMatchObject({ reason: "user" });
    const second = new SessionManager({ store, worktreesDir: worktrees, modelFactory: (id) => localModel(id, 8192, "http://llm.test/v1") });
    managers.push(second);
    const before = Date.now();
    await second.restore();
    expect(second.get(a.id)).toMatchObject({ status: "stopped", stop: { reason: "restart" } });
    expect(second.get(a.id)!.stop!.at).toBeGreaterThanOrEqual(before);
    expect(second.get(b.id)).toMatchObject({ status: "stopped", stop: { reason: "user" } });
  });

  test("deleting a running chip reports `deleted` with its last result, once; without its branch if that went too", async () => {
    const { manager, parent, chip } = setup();
    chip("c").reply({ text: ["First result."] }, { hang: true });
    parent.reply({ toolCalls: [start("C", "c")] }, { text: ["Started."] }, { text: ["Seen."] });
    const p = await manager.create({ cwd: repo, prompt: "go", model: "m" });
    const c = await until(() => manager.listTasks(p.id)[0], "chip");
    await statusIs(manager, c.id, "done");
    await until(() => reports(manager, p.id).length === 1 && manager.get(p.id)!.status === "done", "first report");
    manager.prompt(c.id, "go on");
    await statusIs(manager, c.id, "running");
    const parentCalls = parent.calls.length;
    await manager.delete(c.id, { removeBranch: true });
    await until(() => reports(manager, p.id).length === 2, "delete reported");
    expect(reports(manager, p.id)[1]).toEqual({ kind: "taskReport", taskId: c.id, title: "C", status: "deleted", branch: null, recap: "First result." });
    // The idle parent only gets it in its history (user decision 2026-11-24); the stopped run made no report of its own.
    expect(manager.get(p.id)!.status).toBe("done");
    expect(parent.calls.length).toBe(parentCalls);
    await Bun.sleep(20);
    expect(reports(manager, p.id)).toHaveLength(2);
    const text = userTexts(manager, p.id).at(-1)!;
    expect(text).toContain("The task was deleted by the user");
    expect(text).toContain("Last result:\nFirst result.");
  });

  test("deleting an idle chip reports `deleted` with its branch when the branch stays", async () => {
    const { manager, parent, chip } = setup();
    chip("c").reply({ text: ["All done."] });
    parent.reply({ toolCalls: [start("C", "c")] }, { text: ["Started."] }, { text: ["Seen."] });
    const p = await manager.create({ cwd: repo, prompt: "go", model: "m" });
    const c = await until(() => manager.listTasks(p.id)[0], "chip");
    await until(() => reports(manager, p.id).length === 1 && manager.get(p.id)!.status === "done", "reported");
    const calls = parent.calls.length;
    await manager.delete(c.id);
    expect(reports(manager, p.id)[1]).toMatchObject({ status: "deleted", branch: c.branch, recap: "All done." });
    await Bun.sleep(20);
    expect(manager.get(p.id)!.status).toBe("done");
    expect(parent.calls.length).toBe(calls);
  });
});

describe("CHIP-028: a deleted chip's report does not wake an idle parent", () => {
  test("an idle parent keeps the report in its history and on disk, without a turn", async () => {
    const store = new SessionStore<SessionRecord>(join(root, "home", "sessions"));
    const { manager, parent, chip } = setup({ store });
    chip("c").reply({ text: ["Chip result."] });
    parent.reply({ toolCalls: [start("C", "c")] }, { text: ["Started."] }, { text: ["Seen."] });
    const p = await manager.create({ cwd: repo, prompt: "go", model: "m" });
    const c = await until(() => manager.listTasks(p.id)[0], "chip");
    await until(() => reports(manager, p.id).length === 1 && manager.get(p.id)!.status === "done", "reported");
    const calls = parent.calls.length;
    await manager.delete(c.id);
    expect(reports(manager, p.id)[1]).toMatchObject({ taskId: c.id, status: "deleted", recap: "Chip result." });
    await Bun.sleep(20);
    expect(manager.get(p.id)!.status).toBe("done");
    expect(parent.calls.length).toBe(calls);
    let saved: SessionRecord | undefined;
    for (let i = 0; i < 200; i++) {
      saved = (await store.load()).find((x) => x.id === p.id);
      if (saved && saved.messages.filter((m) => (m as { origin?: MessageOrigin }).origin?.kind === "taskReport").length === 2) break;
      await Bun.sleep(5);
    }
    expect(saved!.messages.filter((m) => (m as { origin?: MessageOrigin }).origin?.kind === "taskReport")).toHaveLength(2);
    // The next prompt of the user sees it as history.
    parent.reply({ text: ["Ok."] });
    manager.prompt(p.id, "anything new?");
    await statusIs(manager, p.id, "done");
    expect(parent.calls.length).toBe(calls + 1);
  });

  test("a parent being stopped keeps the report in its history and stays stopped", async () => {
    const { manager, parent, chip } = setup();
    chip("c").reply({ text: ["Chip result."] });
    parent.reply({ toolCalls: [start("C", "c")] }, { text: ["Started."] }, { text: ["Seen."] }, { hang: true });
    const p = await manager.create({ cwd: repo, prompt: "go", model: "m" });
    const c = await until(() => manager.listTasks(p.id)[0], "chip");
    await until(() => reports(manager, p.id).length === 1 && manager.get(p.id)!.status === "done", "reported");
    manager.prompt(p.id, "keep working");
    await statusIs(manager, p.id, "running");
    await parent.waitForCall(4);
    // The stop and the delete in one tick: the report arrives while the run is still settling.
    manager.abort(p.id);
    const deleting = manager.delete(c.id, { removeWorktree: false });
    await deleting;
    await statusIs(manager, p.id, "stopped");
    await Bun.sleep(30);
    expect(manager.get(p.id)!.status).toBe("stopped");
    expect(parent.calls.length).toBe(4);
    expect(reports(manager, p.id)[1]).toMatchObject({ taskId: c.id, status: "deleted" });
  });

  test("stopping the parent while a chip is being created cancels it: no chip, worktree or branch", async () => {
    const { manager, parent } = setup();
    parent.reply({ text: ["Ready."] });
    const p = await manager.create({ cwd: repo, prompt: "go", model: "m" });
    await statusIs(manager, p.id, "done");
    // The chip's checkout takes a while (a slow post-checkout hook): the stop lands meanwhile.
    const hookDir = join(repo, ".git", "hooks");
    await mkdir(hookDir, { recursive: true });
    const marker = join(root, "checkout-started");
    await writeFile(join(hookDir, "post-checkout"), `#!/bin/sh\ntouch "${marker}"\nsleep 1\n`, { mode: 0o755 });
    parent.reply({ toolCalls: [start("Late", "late")] }, { text: ["after"] });
    manager.prompt(p.id, "start a chip");
    await until(() => existsSync(marker), "checkout started");
    manager.abort(p.id);
    await statusIs(manager, p.id, "stopped");
    await Bun.sleep(1300);
    expect(manager.listTasks(p.id)).toEqual([]);
    expect(manager.list()).toHaveLength(1);
    // The parent changed no file: no branch of its own yet either (CHIP-112).
    expect(manager.get(p.id)!.branch).toBeNull();
    expect((await gitOk(repo, ["branch", "--list", "agent/*"])).trim()).toBe("");
    expect((await gitOk(repo, ["worktree", "list"])).trim().split("\n")).toHaveLength(2);
    expect(toolResults(manager, p.id, "start_task")[0]).toMatchObject({ isError: true });
  });

  test("a running parent reads the report as a follow-up of its turn", async () => {
    const { manager, parent, chip } = setup();
    const gate = deferred();
    chip("c").reply({ text: ["Chip result."] });
    parent.reply(
      { toolCalls: [start("C", "c")] },
      { text: ["Started."] },
      { text: ["Seen."] },
      { gate: gate.promise, text: ["Working."] },
      { text: ["Noted the delete."] },
    );
    const p = await manager.create({ cwd: repo, prompt: "go", model: "m" });
    const c = await until(() => manager.listTasks(p.id)[0], "chip");
    await until(() => reports(manager, p.id).length === 1 && manager.get(p.id)!.status === "done", "reported");
    manager.prompt(p.id, "keep working");
    await statusIs(manager, p.id, "running");
    await parent.waitForCall(4);
    await manager.delete(c.id);
    gate.resolve();
    await until(() => manager.get(p.id)!.status === "done" && parent.calls.length === 5, "follow-up read");
    expect(reports(manager, p.id)[1]).toMatchObject({ taskId: c.id, status: "deleted" });
    expect(userTexts(manager, p.id).at(-1)).toContain("The task was deleted by the user");
  });
});

describe("CHIP-030 review fixes", () => {
  test("a cascade that fails after deleting a chip keeps that chip's report with the surviving parent", async () => {
    const store = new SessionStore<SessionRecord>(join(root, "home", "sessions"));
    const del = store.delete.bind(store);
    const { manager, parent, chip } = setup({ store });
    chip("c").reply({ text: ["Chip result."] });
    parent.reply({ toolCalls: [start("C", "c")] }, { text: ["Started."] }, { text: ["Seen."] }, { text: ["Noted."] });
    const p = await manager.create({ cwd: repo, prompt: "go", model: "m" });
    const c = await until(() => manager.listTasks(p.id)[0], "chip");
    await until(() => reports(manager, p.id).length === 1 && manager.get(p.id)!.status === "done", "reported");
    // The chip's record goes, the parent's cannot.
    store.delete = async (id) => {
      if (id === p.id) throw new Error("read-only disk");
      await del(id);
    };
    await expect(manager.delete(p.id, { withChips: true })).rejects.toMatchObject({ code: "delete_failed" });
    expect(manager.get(c.id)).toBeUndefined();
    await until(() => reports(manager, p.id).length === 2, "deleted report delivered");
    expect(reports(manager, p.id)[1]).toMatchObject({ taskId: c.id, status: "deleted", recap: "Chip result." });
  });

  test("a parent whose worktree is gone still gets a deleted chip's report in its history, without a turn", async () => {
    const store = new SessionStore<SessionRecord>(join(root, "home", "sessions"));
    const { manager, parent, chip } = setup({ store });
    chip("c").reply({ text: ["Chip result."] });
    parent.reply({ toolCalls: [start("C", "c")] }, { text: ["Started."] }, { text: ["Seen."] });
    const p = await manager.create({ cwd: repo, prompt: "go", model: "m" });
    const c = await until(() => manager.listTasks(p.id)[0], "chip");
    await until(() => reports(manager, p.id).length === 1 && manager.get(p.id)!.status === "done", "reported");
    await rm(p.worktree!, { recursive: true, force: true });
    const calls = parent.calls.length;
    await manager.delete(c.id);
    expect(reports(manager, p.id)[1]).toMatchObject({ taskId: c.id, status: "deleted" });
    expect(manager.get(p.id)!.status).toBe("done");
    await Bun.sleep(20);
    expect(parent.calls.length).toBe(calls);
    let saved: SessionRecord | undefined;
    for (let i = 0; i < 200; i++) {
      saved = (await store.load()).find((x) => x.id === p.id);
      if (
        saved?.messages.some((m) => {
          const origin = (m as { origin?: MessageOrigin }).origin;
          return origin?.kind === "taskReport" && origin.status === "deleted";
        })
      )
        break;
      await Bun.sleep(5);
    }
    expect(saved!.messages.filter((m) => (m as { origin?: MessageOrigin }).origin?.kind === "taskReport")).toHaveLength(2);
  });

  test("the stop time found after a crash is saved: a second restart keeps it", async () => {
    const store = new SessionStore<SessionRecord>(join(root, "home", "sessions"));
    const { manager, parent } = setup({ store });
    parent.reply({ hang: true });
    const a = await manager.create({ cwd: repo, prompt: "first", model: "m" });
    await statusIs(manager, a.id, "running");
    for (let i = 0; i < 200 && (await store.load()).find((x) => x.id === a.id)?.status !== "running"; i++) await Bun.sleep(5);
    const restart = () => {
      const m = new SessionManager({ store, worktreesDir: worktrees, modelFactory: (id) => localModel(id, 8192, "http://llm.test/v1") });
      managers.push(m);
      return m;
    };
    const second = restart();
    await second.restore();
    const first = second.get(a.id)!.stop!;
    expect(first.reason).toBe("restart");
    for (let i = 0; i < 200 && (await store.load()).find((x) => x.id === a.id)?.status !== "stopped"; i++) await Bun.sleep(5);
    await Bun.sleep(5);
    const third = restart();
    await third.restore();
    expect(third.get(a.id)!.stop).toEqual(first);
  });

  test("a user stop that the shutdown overtakes stays the user's and still reports", async () => {
    const store = new SessionStore<SessionRecord>(join(root, "home", "sessions"));
    const llms = routedLlm();
    llms.chip("slow").reply({ hang: true });
    llms.parent.reply({ toolCalls: [start("Slow", "slow")] }, { text: ["Started."] });
    const d1 = await startDaemon(llms, store);
    const p = await d1.manager.create({ cwd: repo, prompt: "go", model: "m" });
    const c = await until(() => d1.manager.listTasks(p.id)[0], "chip");
    await statusIs(d1.manager, c.id, "running");
    await statusIs(d1.manager, p.id, "done");
    // The stop and the shutdown in one tick: the run settles during the shutdown.
    d1.manager.abort(c.id);
    await stopDaemon(d1);
    const d2 = await startDaemon(llms, store);
    expect(d2.manager.get(c.id)).toMatchObject({ status: "stopped", stop: { reason: "user" } });
    // The report waits with the parent: a pending prompt saved for after the restart.
    expect(userTexts(d2.manager, p.id).some((t) => t.includes("The task was stopped by the user"))).toBe(true);
    await stopDaemon(d2);
  });
});

describe("CHIP-030 review fixes, round 2", () => {
  test("the deleted chip's report reaches the parent before sessionDeleted; a running chip kept on disk is reported too", async () => {
    const store = new SessionStore<SessionRecord>(join(root, "home", "sessions"));
    const llms = routedLlm();
    const gate = deferred();
    // The chip waits in its reply: deleting it cuts the reply short.
    llms.chip("c").reply({ gate: gate.promise, text: ["late"] });
    llms.parent.reply({ toolCalls: [start("C", "c")] }, { text: ["Started."] }, { text: ["Noted."] });
    const d = await startDaemon(llms, store);
    const p = await d.manager.create({ cwd: repo, prompt: "go", model: "m" });
    const c = await until(() => d.manager.listTasks(p.id)[0], "chip");
    await statusIs(d.manager, c.id, "running");
    await statusIs(d.manager, p.id, "done");
    await llms.chip("c").waitForCall(1);
    d.client.send({ t: "delete", id: c.id, removeWorktree: false });
    await d.client.waitFor("sessionDeleted", (m) => m.id === c.id);
    const at = d.client.received.findIndex((m) => m.t === "sessionDeleted" && m.id === c.id);
    const before = d.client.received.slice(0, at);
    // The idle parent gets it in its history before the chip is gone, without a turn (CHIP-028).
    expect(
      before.some(
        (m) => m.t === "message" && m.id === p.id && (m.message as { origin?: MessageOrigin }).origin?.kind === "taskReport",
      ),
    ).toBe(true);
    expect(d.manager.get(p.id)!.status).toBe("done");
    expect(reports(d.manager, p.id)).toHaveLength(1);
    expect(reports(d.manager, p.id)[0]).toMatchObject({ status: "deleted", branch: c.branch });
    expect(existsSync(c.worktree!)).toBe(true);
    gate.resolve();
    await stopDaemon(d);
  });

  test("a clean shutdown saves queued sessions stopped with the shutdown's time and their prompts", async () => {
    const store = new SessionStore<SessionRecord>(join(root, "home", "sessions"));
    const llms = routedLlm();
    llms.parent.reply({ hang: true });
    const manager = new SessionManager({ streamFn: llms.streamFn, modelFactory: (id) => localModel(id, 8192, "http://llm.test/v1"), worktreesDir: worktrees, store, maxConcurrent: 1 });
    managers.push(manager);
    const a = await manager.create({ cwd: repo, prompt: "first", model: "m" });
    await statusIs(manager, a.id, "running");
    const b = await manager.create({ cwd: repo, prompt: "second", model: "m" });
    expect(manager.get(b.id)!.status).toBe("queued");
    const before = Date.now();
    await manager.shutdown();
    const saved = (await store.load()).find((x) => x.id === b.id)!;
    expect(saved.status).toBe("stopped");
    expect(saved.stop!.reason).toBe("restart");
    expect(saved.stop!.at).toBeGreaterThanOrEqual(before);
    expect(saved.messages.map((m) => m.role)).toEqual(["user"]);
    const again = new SessionManager({ store, worktreesDir: worktrees, modelFactory: (id) => localModel(id, 8192, "http://llm.test/v1") });
    managers.push(again);
    await Bun.sleep(5);
    await again.restore();
    expect(again.get(b.id)!.stop).toEqual(saved.stop);
  });
});

describe("TALK-120: source of messages between sessions", () => {
  test("the brief and the report carry a source mark for the model and a source field that survives a restart", async () => {
    const store = new SessionStore<SessionRecord>(join(root, "home", "sessions"));
    const llms = routedLlm();
    llms.chip("write the docs").reply({ text: ["Docs written."] });
    llms.parent.reply({ toolCalls: [start("Docs", "write the docs")] }, { text: ["Started."] }, { text: ["Seen."] });
    const m1 = new SessionManager({
      streamFn: llms.streamFn,
      modelFactory: (id) => localModel(id, 8192, "http://llm.test/v1"),
      worktreesDir: worktrees,
      systemPrompt: systemPromptBuilder(),
      maxConcurrent: 10,
      store,
    });
    managers.push(m1);
    const p = await m1.create({ cwd: repo, prompt: "Root task", model: "m" });
    const c = await until(() => m1.listTasks(p.id)[0], "chip exists");
    await settled(m1, c.id);
    await until(() => reports(m1, p.id).length === 1 && m1.get(p.id)!.status === "done", "report read");

    // What each model read: the source mark on the first line, then the message.
    const brief = llms.chip("write the docs").calls[0]!.messages[0]!;
    expect(brief).toMatchObject({ role: "user", content: `[from parent "Root task" (id ${p.id})]\nwrite the docs` });
    const report = llms.parent.calls[2]!.messages.at(-1)!;
    expect(report.role).toBe("user");
    expect(String(report.role === "user" ? report.content : "")).toStartWith(`[from task "Docs" (id ${c.id})]\nThe task finished`);

    const check = (m: SessionManager) => {
      expect(m.snapshot(c.id)[0]).toMatchObject({
        role: "user",
        text: "write the docs",
        origin: { kind: "parent", parentId: p.id },
        source: { kind: "parent", sessionId: p.id, title: "Root task" },
      });
      const r = m.snapshot(p.id).find((x) => x.role === "user" && x.origin?.kind === "taskReport");
      expect(r).toMatchObject({ source: { kind: "chip", sessionId: c.id, title: "Docs" } });
      expect(r && r.role === "user" ? r.text : "").toStartWith("The task finished");
      // The user's own message has no source.
      expect(m.snapshot(p.id)[0]).toMatchObject({ role: "user", text: "Root task" });
      expect((m.snapshot(p.id)[0] as { source?: unknown }).source).toBeUndefined();
    };
    check(m1);
    await m1.shutdown();
    managers.splice(managers.indexOf(m1), 1);

    const m2 = new SessionManager({
      streamFn: llms.streamFn,
      modelFactory: (id) => localModel(id, 8192, "http://llm.test/v1"),
      worktreesDir: worktrees,
      systemPrompt: systemPromptBuilder(),
      maxConcurrent: 10,
      store,
    });
    managers.push(m2);
    await m2.restore();
    check(m2);
  });

  test("the mark quotes the title as JSON: a quote or a bracket cannot end it early", () => {
    expect(sourceMarker({ kind: "parent", sessionId: "p1", title: 'Fix "x"] now' })).toBe('[from parent "Fix \\"x\\"] now" (id p1)]');
    expect(sourceMarker({ kind: "chip", sessionId: "c1", title: "Two\nlines" })).toBe('[from task "Two lines" (id c1)]');
  });
});
