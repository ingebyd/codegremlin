// The agent's plan (CHAT-098, DESIGN-SPEC 5.5 element 01): `update_plan`, replacing, saving, restart, protocol.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatPlan } from "./cli.ts";
import { gitOk } from "./git.ts";
import { localModel } from "./models.ts";
import { compareProtocol, PLAN_PROTOCOL, supportsPlan } from "./protocol-compat.ts";
import { PROTOCOL_VERSION, type ChatMessage, type PermissionMode, type PlanStep, type ServerMessage, type SessionStatus } from "./protocol.ts";
import { startServer, type DaemonServer } from "./server.ts";
import { SessionManager, type SessionManagerOptions, type SessionRecord } from "./sessions.ts";
import { SessionStore } from "./store.ts";
import { createFakeLlm, deferred, type FakeLlm } from "./testing/fake-llm.ts";
import { TEST_TOKEN, TestClient } from "./testing/ws-client.ts";
import { checkPlan, MAX_PLAN_STEPS, planText } from "./tools/plan.ts";
import { createTools } from "./tools/index.ts";
import { systemPromptBuilder } from "./prompts/index.ts";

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
let cwd: string;
const managers: SessionManager[] = [];
const servers: DaemonServer[] = [];
const clients: TestClient[] = [];

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "gremlin-plan-")));
  cwd = join(root, "work");
  await mkdir(cwd);
  await gitOk(cwd, ["init", "-q", "-b", "main"]);
  await writeFile(join(cwd, "a.txt"), "base\n");
  await gitOk(cwd, ["add", "-A"]);
  await gitOk(cwd, ["commit", "-q", "-m", "initial"]);
});

afterEach(async () => {
  for (const c of clients.splice(0)) c.close();
  for (const s of servers.splice(0)) await s.stop();
  for (const m of managers.splice(0)) await m.shutdown();
  await rm(root, { recursive: true, force: true });
});

function setup(opts: Partial<SessionManagerOptions> & { llm?: FakeLlm } = {}) {
  const llm = opts.llm ?? createFakeLlm();
  const events: ServerMessage[] = [];
  const manager = new SessionManager({
    streamFn: llm.streamFn,
    modelFactory: (id) => localModel(id, 4096, "http://llm.test/v1"),
    toolsFactory: createTools,
    taskTools: false,
    questionTool: false,
    worktreesDir: join(root, "home", "worktrees"),
    maxConcurrent: 10,
    ...opts,
  });
  manager.subscribe((m) => events.push(m));
  managers.push(manager);
  return { llm, manager, events };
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

function toolResults(m: SessionManager, id: string): Extract<ChatMessage, { role: "toolResult" }>[] {
  return m.snapshot(id).filter((x): x is Extract<ChatMessage, { role: "toolResult" }> => x.role === "toolResult");
}

/** The text of the last tool result the model got in call `n` (0-based). */
function lastResultText(llm: FakeLlm, n: number): string {
  const r = llm.calls[n]!.messages.findLast((m) => m.role === "toolResult");
  if (!r || r.role !== "toolResult") return "";
  return r.content.map((c) => (c.type === "text" ? c.text : "")).join("");
}

const plan = (steps: unknown) => ({ name: "update_plan", args: { steps } });
const FIRST: PlanStep[] = [
  { text: "Read the store", status: "in_progress" },
  { text: "Write resumeSession", status: "pending" },
  { text: "Tests", status: "pending" },
];
const SECOND: PlanStep[] = [
  { text: "Read the store", status: "done" },
  { text: "Write resumeSession", status: "in_progress" },
];

async function create(m: SessionManager, prompt: string, permissionMode: PermissionMode = "ask") {
  return m.create({ cwd, prompt, model: "m", permissionMode });
}

describe("update_plan", () => {
  test("each call replaces the plan whole: on the session, as events, in the results; no permission asked", async () => {
    const { manager, llm, events } = setup();
    llm.reply({ toolCalls: [plan(FIRST)] }, { toolCalls: [plan(SECOND)] }, { text: ["Done."] });
    // In `ask` mode: a plan needs no permission.
    const s = await create(manager, "go", "ask");
    const end = await settled(manager, s.id);
    expect(end.status).toBe("done");
    expect(events.some((e) => e.t === "permissionRequest")).toBe(false);

    expect(end.plan?.steps).toEqual(SECOND);
    const results = toolResults(manager, s.id);
    expect(results.map((r) => r.plan)).toEqual([FIRST, SECOND]);
    expect(end.plan?.toolCallId).toBe(results[1]!.toolCallId);
    const planEvents = events.filter((e): e is Extract<ServerMessage, { t: "plan" }> => e.t === "plan");
    expect(planEvents.map((e) => e.plan?.steps)).toEqual([FIRST, SECOND]);
    // The `session` event carries it too.
    expect(events.some((e) => e.t === "session" && e.session.id === s.id && e.session.plan?.steps.length === 3)).toBe(true);
    // What the model reads back.
    expect(lastResultText(llm, 1)).toBe("Plan updated: 0 of 3 done, now: Read the store.");
    expect(lastResultText(llm, 2)).toBe("Plan updated: 1 of 2 done, now: Write resumeSession.");
  });

  test("bad arguments are an error result for the model; the plan stays as it was", async () => {
    const { manager, llm } = setup();
    llm.reply(
      { toolCalls: [plan(FIRST)] },
      { toolCalls: [plan([{ text: "   ", status: "pending" }])] },
      { toolCalls: [plan([{ text: "x", status: "later" }])] },
      { text: ["ok"] },
    );
    const s = await create(manager, "bad", "bypass");
    const end = await settled(manager, s.id);
    expect(end.plan?.steps).toEqual(FIRST);
    const [, empty, status] = toolResults(manager, s.id);
    expect(empty).toMatchObject({ isError: true });
    expect(empty!.plan).toBeUndefined();
    expect(status).toMatchObject({ isError: true });
    expect(lastResultText(llm, 2)).toContain("step 1 has no text");
  });

  test("checkPlan trims steps to one line and keeps 1-12 of them", () => {
    expect(checkPlan({ steps: [{ text: "  Read\n the  store ", status: "done" }] })).toEqual([{ text: "Read the store", status: "done" }]);
    expect(() => checkPlan({ steps: [] })).toThrow("1-12 steps");
    const many = Array.from({ length: MAX_PLAN_STEPS + 1 }, (_, i) => ({ text: `s${i}`, status: "pending" }));
    expect(() => checkPlan({ steps: many })).toThrow("got 13");
    expect(() => checkPlan({ steps: "x" })).toThrow("must be a list");
    expect(() => checkPlan({ steps: [{ text: "a".repeat(201), status: "done" }] })).toThrow("longer than 200");
    expect(planText([{ text: "a", status: "done" }])).toBe("Plan updated: 1 of 1 done.");
  });

  test("a new message starts a turn without a plan; a resume keeps it", async () => {
    const { manager, llm, events } = setup();
    llm.reply({ toolCalls: [plan(FIRST)] }, { hang: true });
    const s = await create(manager, "one", "bypass");
    await until(() => llm.calls.length === 2, "second reply");
    manager.abort(s.id);
    expect((await settled(manager, s.id)).plan?.steps).toEqual(FIRST);

    // «Продолжить» goes on with the same task: the plan stays.
    llm.reply({ text: ["resumed"] });
    manager.resume(s.id);
    await until(() => llm.calls.length === 3, "resumed");
    expect((await settled(manager, s.id)).plan?.steps).toEqual(FIRST);
    expect(events.some((e) => e.t === "plan" && e.plan === null)).toBe(false);

    llm.reply({ text: ["second"] });
    manager.prompt(s.id, "next task");
    await until(() => llm.calls.length === 4, "second turn");
    const end = await settled(manager, s.id);
    expect(end.plan).toBeUndefined();
    expect(events).toContainEqual({ t: "plan", id: s.id, plan: null });
    // The first turn's plan stays in its result.
    expect(toolResults(manager, s.id)[0]!.plan).toEqual(FIRST);
  });

  test("chips get the tool too; sessions with `planTool: false` do not", async () => {
    const off = setup({ planTool: false });
    off.llm.reply({ text: ["ok"] });
    const s = await create(off.manager, "x", "bypass");
    await settled(off.manager, s.id);
    expect(off.llm.calls[0]!.tools?.map((t) => t.name)).not.toContain("update_plan");
    // The prompt names it in one line (CHAT-098).
    const prompt = systemPromptBuilder()({ cwd, isChip: false, editMode: "edit" });
    expect(prompt.split("\n").filter((l) => l.includes("`update_plan`"))).toHaveLength(1);
  });
});

describe("restart", () => {
  test("the plan is saved with the session and comes back after a restart, in the session and the transcript", async () => {
    const store = new SessionStore<SessionRecord>(join(root, "sessions"));
    // The first record with a plan handed to the store, whatever overwrites it on disk later (POLISH-134).
    let firstWithPlan: SessionRecord | undefined;
    const save = store.save.bind(store);
    store.save = (record) => {
      if (record.plan && !firstWithPlan) firstWithPlan = structuredClone(record);
      return save(record);
    };
    const first = setup({ store });
    const gate = deferred();
    first.llm.reply({ toolCalls: [plan(FIRST)] }, { gate: gate.promise, text: ["never"] });
    const s = await create(first.manager, "crash", "bypass");
    await until(() => first.manager.get(s.id)?.plan, "plan set");
    const saved = await until(() => {
      try {
        const rec = JSON.parse(readFileSync(join(root, "sessions", `${s.id}.json`), "utf8")) as SessionRecord;
        return rec.plan ? rec : undefined;
      } catch {
        return undefined;
      }
    }, "saved with the plan");
    expect(saved.plan?.steps).toEqual(FIRST);
    // The first save with the plan already has its result (POLISH-134): never a plan without its card.
    const firstResult = firstWithPlan!.messages.find((m) => m.role === "toolResult" && m.toolCallId === firstWithPlan!.plan!.toolCallId);
    expect(firstResult).toBeDefined();

    const second = setup({ store });
    await second.manager.restore();
    const back = second.manager.get(s.id)!;
    expect(back.status).toBe("stopped");
    expect(back.plan?.steps).toEqual(FIRST);
    expect(back.plan?.toolCallId).toBe(saved.plan!.toolCallId);
    expect(toolResults(second.manager, s.id)[0]!.plan).toEqual(FIRST);
    gate.resolve();
  });
});

describe("cli", () => {
  test("prints the plan with a mark per status", () => {
    expect(formatPlan({ steps: SECOND })).toBe("[plan] 1 of 2\n  [x] Read the store\n  [>] Write resumeSession");
    expect(formatPlan({ steps: [{ text: "a", status: "pending" }] })).toBe("[plan] 0 of 1\n  [ ] a");
  });
});

describe("protocol", () => {
  test("version 11 keeps a plan; 10 does not", () => {
    expect(PLAN_PROTOCOL).toBe(11);
    expect(PROTOCOL_VERSION).toBeGreaterThanOrEqual(PLAN_PROTOCOL);
    expect(supportsPlan(compareProtocol(PLAN_PROTOCOL))).toBe(true);
    expect(supportsPlan(compareProtocol(PLAN_PROTOCOL - 1))).toBe(false);
    expect(supportsPlan(null)).toBe(false);
  });

  test("the plan event, the session's plan and the result's plan over the wire", async () => {
    const { manager, llm } = setup();
    const server = startServer({ manager, port: 0, probeModels: async () => ({ online: true, models: [] }), llmUrl: "http://llm.test/v1", token: TEST_TOKEN });
    servers.push(server);
    const c = await TestClient.connect(server.url);
    clients.push(c);
    c.send({ t: "hello", token: TEST_TOKEN });
    await c.waitFor("init");
    llm.reply({ toolCalls: [plan(FIRST)] }, { text: ["ok"] });
    c.send({ t: "create", reqId: "c1", cwd, prompt: "wire", model: "m", permissionMode: "bypass" });
    const { id } = await c.waitFor("created", (m) => m.reqId === "c1");
    const event = await c.waitFor("plan", (m) => m.id === id);
    expect(event.plan?.steps).toEqual(FIRST);
    const meta = await c.waitFor("session", (m) => m.session.id === id && m.session.status === "done");
    expect(meta.session.plan).toEqual(event.plan!);
    c.send({ t: "open", reqId: "o1", id });
    const snap = await c.waitFor("snapshot", (m) => m.id === id);
    const result = snap.messages.find((m) => m.role === "toolResult");
    expect(result).toMatchObject({ toolName: "update_plan", plan: FIRST });
  });
});
