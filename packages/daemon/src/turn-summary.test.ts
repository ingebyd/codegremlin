// The end-of-turn summary (CHAT-100, DESIGN-SPEC 5.5 element 02): `turn_summary`, its checks, the result, restart,
// the sidebar recap, protocol.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitOk } from "./git.ts";
import { localModel } from "./models.ts";
import { compareProtocol, supportsTurnSummary, TURN_SUMMARY_PROTOCOL } from "./protocol-compat.ts";
import { PROTOCOL_VERSION, type ChatMessage, type PermissionMode, type TurnSummary, type ServerMessage, type SessionStatus } from "./protocol.ts";
import { startServer, type DaemonServer } from "./server.ts";
import { SessionManager, type SessionManagerOptions, type SessionRecord } from "./sessions.ts";
import { SessionStore } from "./store.ts";
import { createFakeLlm, deferred, type FakeLlm } from "./testing/fake-llm.ts";
import { TEST_TOKEN, TestClient } from "./testing/ws-client.ts";
import { checkSummary, MAX_DECISION_OPTION, MAX_SUMMARY_TEXT } from "./tools/turn-summary.ts";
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
  root = await realpath(await mkdtemp(join(tmpdir(), "gremlin-summary-")));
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

const summary = (args: object) => ({ name: "turn_summary", args: { ...args } as Record<string, unknown> });
const FULL: TurnSummary = {
  changed: "Resume works: the client gets the tail of events after a restart.",
  unverified: "Did not restart the GUI by hand.",
  decision: { question: "Commit to agent/daemon-protocol?", options: ["Commit", "Not now"] },
};

async function create(m: SessionManager, prompt: string, permissionMode: PermissionMode = "ask") {
  return m.create({ cwd, prompt, model: "m", permissionMode });
}

describe("turn_summary", () => {
  test("the summary is the call's result (checked); no permission asked; the model reads it back", async () => {
    const { manager, llm, events } = setup();
    llm.reply({ toolCalls: [summary({ ...FULL, changed: `  ${FULL.changed}  ` })] }, { text: [""] });
    const s = await create(manager, "go", "ask");
    const end = await settled(manager, s.id);
    expect(end.status).toBe("done");
    expect(events.some((e) => e.t === "permissionRequest")).toBe(false);
    const [r] = toolResults(manager, s.id);
    expect(r).toMatchObject({ toolName: "turn_summary", isError: false, summary: FULL });
    expect(lastResultText(llm, 1)).toBe("Summary shown to the user with the question. Stop here and wait for their answer.");
  });

  test("bad arguments are an error result for the model, without a summary", async () => {
    const { manager, llm } = setup();
    llm.reply(
      { toolCalls: [summary({ changed: "   " })] },
      { toolCalls: [summary({ changed: "x", decision: { question: "q?", options: [] } })] },
      { text: ["ok"] },
    );
    const s = await create(manager, "bad", "bypass");
    const end = await settled(manager, s.id);
    const [empty, noOptions] = toolResults(manager, s.id);
    expect(empty).toMatchObject({ isError: true });
    expect(empty!.summary).toBeUndefined();
    expect(noOptions).toMatchObject({ isError: true });
    expect(lastResultText(llm, 1)).toContain("`changed` must not be empty");
    // Without a summary the recap is the last reply, as before.
    expect(end.recap).toBe("ok");
  });

  test("checkSummary: trims, drops a blank `unverified`, keeps 1-3 distinct one-line options", () => {
    expect(checkSummary({ changed: " a\nb ", unverified: "  " })).toEqual({ changed: "a\nb" });
    expect(checkSummary({ changed: "a", decision: { question: " Go\n on? ", options: [" Yes "] } })).toEqual({ changed: "a", decision: { question: "Go on?", options: ["Yes"] } });
    expect(() => checkSummary({ changed: "a".repeat(MAX_SUMMARY_TEXT + 1) })).toThrow("`changed` is longer");
    expect(() => checkSummary({ changed: "a", unverified: "u".repeat(MAX_SUMMARY_TEXT + 1) })).toThrow("`unverified` is longer");
    expect(() => checkSummary({ changed: "a", decision: { question: "", options: ["x"] } })).toThrow("`decision.question` must not be empty");
    expect(() => checkSummary({ changed: "a", decision: { question: "q", options: ["a", "b", "c", "d"] } })).toThrow("got 4");
    expect(() => checkSummary({ changed: "a", decision: { question: "q", options: ["Yes", "yes"] } })).toThrow("must differ");
    expect(() => checkSummary({ changed: "a", decision: { question: "q", options: [" "] } })).toThrow("option 1 is empty");
    expect(() => checkSummary({ changed: "a", decision: { question: "q", options: ["o".repeat(MAX_DECISION_OPTION + 1)] } })).toThrow("option 1 is longer");
    expect(() => checkSummary({ changed: "a", decision: { question: "q", options: "x" } })).toThrow("must be a list");
  });

  test("chips get the tool too; `turnSummaryTool: false` leaves it out; the prompt names it in one line", async () => {
    const off = setup({ turnSummaryTool: false });
    off.llm.reply({ text: ["ok"] });
    const s = await create(off.manager, "x", "bypass");
    await settled(off.manager, s.id);
    expect(off.llm.calls[0]!.tools?.map((t) => t.name)).not.toContain("turn_summary");
    for (const isChip of [false, true]) {
      const prompt = systemPromptBuilder()({ cwd, isChip, editMode: "edit" });
      expect(prompt.split("\n").filter((l) => l.includes("`turn_summary`"))).toHaveLength(1);
    }
  });
});

describe("sidebar recap", () => {
  test("with a summary the recap is its `changed`; a closing reply does not replace it", async () => {
    const { manager, llm, events } = setup();
    llm.reply({ text: ["Reading the files"], toolCalls: [summary({ changed: "Line one.\nLine two." })] }, { text: ["All done, see above."] });
    const s = await create(manager, "go", "bypass");
    const end = await settled(manager, s.id);
    expect(end.recap).toBe("Line one.\nLine two.");
    // Told to the clients when the summary came, before the turn ended.
    expect(events.some((e) => e.t === "session" && e.session.id === s.id && e.session.status === "running" && e.session.recap === "Line one.\nLine two.")).toBe(true);
    expect(events.some((e) => e.t === "session" && e.session.id === s.id && e.session.recap === "All done, see above.")).toBe(false);
  });

  test("the next turn without a summary goes back to the last reply", async () => {
    const { manager, llm } = setup();
    llm.reply({ toolCalls: [summary({ changed: "Changed it." })] }, { text: [""] });
    const s = await create(manager, "one", "bypass");
    expect((await settled(manager, s.id)).recap).toBe("Changed it.");
    llm.reply({ text: ["Just an answer."] });
    manager.prompt(s.id, "a question");
    await until(() => llm.calls.length === 3, "second turn");
    await until(() => manager.get(s.id)?.recap === "Just an answer.", "recap from the reply");
  });

  test("a chip whose turn ends on its summary alone reports the summary to its parent", async () => {
    const parentLlm = createFakeLlm();
    const chipLlm = createFakeLlm();
    // The chip's calls start with its brief: they go to its own LLM.
    const firstText = (ctx: { messages: { role: string; content: unknown }[] }) => {
      const c = ctx.messages[0]?.content;
      return typeof c === "string" ? c : Array.isArray(c) ? c.map((x: { text?: string }) => x.text ?? "").join("") : "";
    };
    const streamFn: SessionManagerOptions["streamFn"] = (model, ctx, opts) => (firstText(ctx).includes("do it") ? chipLlm : parentLlm).streamFn(model, ctx, opts);
    const { manager } = setup({ taskTools: true, streamFn });
    chipLlm.reply({ toolCalls: [summary({ changed: "Chip changed b.txt." })] }, { text: [""] });
    parentLlm.reply({ toolCalls: [{ name: "start_task", args: { title: "Sub", brief: "do it" } }] }, { text: ["started"] }, { text: ["got it"] });
    const p = await create(manager, "parent", "bypass");
    const report = await until(
      () => manager.snapshot(p.id).find((m) => m.role === "user" && m.origin?.kind === "taskReport"),
      "chip report",
    );
    expect(report.role === "user" && report.origin?.kind === "taskReport" ? report.origin.recap : "").toBe("Chip changed b.txt.");
  });
});

describe("restart", () => {
  test("the summary stays with its turn after a restart, and so does the recap", async () => {
    const store = new SessionStore<SessionRecord>(join(root, "sessions"));
    const first = setup({ store });
    first.llm.reply({ toolCalls: [summary(FULL)] }, { text: [""] });
    const s = await create(first.manager, "go", "bypass");
    await settled(first.manager, s.id);
    await until(() => {
      try {
        const rec = JSON.parse(readFileSync(join(root, "sessions", `${s.id}.json`), "utf8")) as SessionRecord;
        return rec.status === "done" ? rec : undefined;
      } catch {
        return undefined;
      }
    }, "saved");
    await first.manager.shutdown();

    const second = setup({ store });
    await second.manager.restore();
    expect(second.manager.get(s.id)?.recap).toBe(FULL.changed);
    expect(toolResults(second.manager, s.id)[0]!.summary).toEqual(FULL);
  });
});

describe("protocol", () => {
  test("version 13 has turn summaries; 12 does not", () => {
    expect(TURN_SUMMARY_PROTOCOL).toBe(13);
    expect(PROTOCOL_VERSION).toBeGreaterThanOrEqual(TURN_SUMMARY_PROTOCOL);
    expect(supportsTurnSummary(compareProtocol(TURN_SUMMARY_PROTOCOL))).toBe(true);
    expect(supportsTurnSummary(compareProtocol(TURN_SUMMARY_PROTOCOL - 1))).toBe(false);
    expect(supportsTurnSummary(null)).toBe(false);
  });

  test("the result's summary and the recap over the wire", async () => {
    const { manager, llm } = setup();
    const server = startServer({ manager, port: 0, probeModels: async () => ({ online: true, models: [] }), llmUrl: "http://llm.test/v1", token: TEST_TOKEN });
    servers.push(server);
    const c = await TestClient.connect(server.url);
    clients.push(c);
    c.send({ t: "hello", token: TEST_TOKEN });
    await c.waitFor("init");
    llm.reply({ toolCalls: [summary(FULL)] }, { text: [""] });
    c.send({ t: "create", reqId: "c1", cwd, prompt: "wire", model: "m", permissionMode: "bypass" });
    const { id } = await c.waitFor("created", (m) => m.reqId === "c1");
    const meta = await c.waitFor("session", (m) => m.session.id === id && m.session.status === "done");
    expect(meta.session.recap).toBe(FULL.changed);
    c.send({ t: "open", reqId: "o1", id });
    const snap = await c.waitFor("snapshot", (m) => m.id === id);
    expect(snap.messages.find((m) => m.role === "toolResult")).toMatchObject({ toolName: "turn_summary", summary: FULL });
  });
});
