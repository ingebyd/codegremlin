// The agent's questions (CHAT-097, DESIGN-SPEC 5.4): `ask_user`, `waiting`, answers, stop, restart, protocol.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StreamFn } from "@mariozechner/pi-agent-core";
import type { Context } from "@mariozechner/pi-ai";
import { runCli } from "./cli.ts";
import { gitOk } from "./git.ts";
import { localModel } from "./models.ts";
import { compareProtocol, QUESTION_PROTOCOL, supportsQuestions } from "./protocol-compat.ts";
import { PROTOCOL_VERSION, type ChatMessage, type PermissionMode, type ServerMessage, type SessionStatus } from "./protocol.ts";
import { startServer, type DaemonServer } from "./server.ts";
import { SessionManager, type SessionManagerOptions, type SessionRecord } from "./sessions.ts";
import { SessionStore } from "./store.ts";
import { createFakeLlm, deferred, type FakeLlm } from "./testing/fake-llm.ts";
import { TEST_TOKEN, TestClient } from "./testing/ws-client.ts";
import { checkQuestion } from "./tools/ask.ts";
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
let cwd: string;
const managers: SessionManager[] = [];
const servers: DaemonServer[] = [];
const clients: TestClient[] = [];

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "gremlin-questions-")));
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
    taskTools: false,
    worktreesDir: join(root, "home", "worktrees"),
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

const asked = (m: SessionManager, id: string) =>
  until(() => {
    const s = m.get(id);
    return s?.status === "waiting" && s.questionRequest ? s : undefined;
  }, `session ${id} asks`);

function toolResults(m: SessionManager, id: string): Extract<ChatMessage, { role: "toolResult" }>[] {
  return m.snapshot(id).filter((x): x is Extract<ChatMessage, { role: "toolResult" }> => x.role === "toolResult");
}

/** The text of the last tool result the model got in call `n` (0-based). */
function lastResultText(llm: FakeLlm, n: number): string {
  const msgs = llm.calls[n]!.messages;
  const r = msgs.findLast((m) => m.role === "toolResult");
  if (!r || r.role !== "toolResult") return "";
  return r.content.map((c) => (c.type === "text" ? c.text : "")).join("");
}

const ask = (args: Record<string, unknown>) => ({ name: "ask_user", args });
const QUESTION = { question: "Which database?", options: ["SQLite", "Postgres", "Keep files"], recommended: 1 };

async function create(m: SessionManager, prompt: string, permissionMode: PermissionMode = "ask") {
  return m.create({ cwd, prompt, model: "m", permissionMode });
}

describe("ask_user", () => {
  test("waits in `waiting` with the question; an option goes to the model and the turn goes on", async () => {
    const { manager, llm, events } = setup();
    llm("pick").reply({ toolCalls: [ask({ ...QUESTION, question: "  Which database?  " })] }, { text: ["Using Postgres."] });
    // In `ask` mode too: the question needs no permission.
    const s = await create(manager, "pick", "ask");
    const w = await asked(manager, s.id);
    const req = w.questionRequest!;
    expect(req).toMatchObject({ question: "Which database?", options: ["SQLite", "Postgres", "Keep files"], recommended: 1 });
    expect(w.permissionRequest).toBeUndefined();
    expect(events).toContainEqual({ t: "questionRequest", id: s.id, request: req });
    expect(events.some((e) => e.t === "permissionRequest")).toBe(false);

    manager.questionReply(s.id, req.id, { option: 2 });
    expect((await settled(manager, s.id)).status).toBe("done");
    expect(events).toContainEqual({ t: "questionResolved", id: s.id, requestId: req.id, outcome: "answered", answer: { option: 2 } });
    expect(manager.get(s.id)!.questionRequest).toBeUndefined();
    expect(lastResultText(llm("pick"), 1)).toBe("The user chose option 2: Postgres");
    const [result] = toolResults(manager, s.id);
    expect(result).toMatchObject({ toolName: "ask_user", isError: false, answer: { option: 2 } });
    // The question as asked (trimmed), for the answered card.
    expect(result!.asked).toEqual({ question: "Which database?", options: QUESTION.options, recommended: 1 });
    // The transcript's call keeps the question and options for the card.
    const call = manager.snapshot(s.id).find((m) => m.role === "assistant" && m.toolCalls.length > 0);
    expect(call).toMatchObject({ toolCalls: [{ name: "ask_user", args: { options: QUESTION.options } }] });
  });

  test("the user's own text (trimmed) goes to the model", async () => {
    const { manager, llm, events } = setup();
    llm("own").reply({ toolCalls: [ask({ question: "Name?", options: ["a", "b"] })] }, { text: ["ok"] });
    const s = await create(manager, "own");
    const req = (await asked(manager, s.id)).questionRequest!;
    expect(req.recommended).toBeUndefined();
    manager.questionReply(s.id, req.id, { text: "  call it gremlin  " });
    expect((await settled(manager, s.id)).status).toBe("done");
    expect(lastResultText(llm("own"), 1)).toBe("The user answered in their own words: call it gremlin");
    expect(toolResults(manager, s.id)[0]!.answer).toEqual({ text: "call it gremlin" });
    expect(events).toContainEqual({ t: "questionResolved", id: s.id, requestId: req.id, outcome: "answered", answer: { text: "call it gremlin" } });
  });

  test("bad arguments are an error result for the model; nothing is asked", async () => {
    const { manager, llm, events } = setup();
    llm("bad").reply(
      { toolCalls: [ask({ question: "Q?", options: ["only"] })] },
      { toolCalls: [ask({ question: "Q?", options: ["a", "a"] })] },
      { toolCalls: [ask({ question: "Q?", options: ["a", "b"], recommended: 3 })] },
      { toolCalls: [ask({ question: "  ", options: ["a", "b"] })] },
      { toolCalls: [ask({ question: "Q?", options: ["a", "b", "c", "d", "e"] })] },
      { text: ["gave up"] },
    );
    const s = await create(manager, "bad");
    expect((await settled(manager, s.id)).status).toBe("done");
    const results = toolResults(manager, s.id);
    expect(results).toHaveLength(5);
    expect(results.every((r) => r.isError && r.answer === undefined)).toBe(true);
    expect(results[1]!.text).toContain("options must differ");
    expect(results[2]!.text).toContain("`recommended` must be an option number from 1 to 2");
    expect(results[3]!.text).toContain("`question` must not be empty");
    expect(events.some((e) => e.t === "questionRequest" || (e.t === "session" && e.session.status === "waiting"))).toBe(false);
  });

  test("checkQuestion trims and keeps the recommendation", () => {
    expect(checkQuestion({ question: " Q ", options: [" a ", "b"], recommended: 2 })).toEqual({ question: "Q", options: ["a", "b"], recommended: 2 });
    expect(() => checkQuestion({ question: "Q", options: ["a", ""] })).toThrow("non-empty");
    expect(() => checkQuestion({ question: "Q", options: ["a", "b"], recommended: 1.5 })).toThrow("recommended");
  });

  test("answers the question does not take are refused and it still waits; a stale id is gone", async () => {
    const { manager, llm } = setup();
    llm("strict").reply({ toolCalls: [ask({ question: "Q?", options: ["a", "b"] })] }, { text: ["ok"] });
    const s = await create(manager, "strict");
    const req = (await asked(manager, s.id)).questionRequest!;
    for (const answer of [{ option: 0 }, { option: 3 }, { option: 1.5 }, { text: "   " }, {}] as never[]) {
      expect(() => manager.questionReply(s.id, req.id, answer)).toThrow(expect.objectContaining({ code: "invalid_answer" }));
    }
    expect(() => manager.questionReply(s.id, "other", { option: 1 })).toThrow(expect.objectContaining({ code: "question_request_gone" }));
    expect(manager.get(s.id)!.status).toBe("waiting");
    manager.questionReply(s.id, req.id, { option: 1 });
    expect((await settled(manager, s.id)).status).toBe("done");
    expect(() => manager.questionReply(s.id, req.id, { option: 1 })).toThrow(expect.objectContaining({ code: "question_request_gone" }));
  });

  test("«Остановить» ends the wait: the question resolves as aborted, the session is stopped", async () => {
    const { manager, llm, events } = setup();
    llm("stop me").reply({ toolCalls: [ask({ question: "Q?", options: ["a", "b"] })] });
    const s = await create(manager, "stop me");
    const req = (await asked(manager, s.id)).questionRequest!;
    manager.abort(s.id);
    const done = await settled(manager, s.id);
    expect(done.status).toBe("stopped");
    expect(done.questionRequest).toBeUndefined();
    expect(events).toContainEqual({ t: "questionResolved", id: s.id, requestId: req.id, outcome: "aborted" });
    expect(toolResults(manager, s.id)[0]).toMatchObject({ isError: true });
    expect(done.stop?.reason).toBe("user");
    expect(() => manager.questionReply(s.id, req.id, { option: 1 })).toThrow(expect.objectContaining({ code: "question_request_gone" }));
  });

  test("while it waits, its run slot goes to another session of the connection", async () => {
    const { manager, llm } = setup({ maxConcurrent: 1 });
    llm("asker").reply({ toolCalls: [ask({ question: "Q?", options: ["a", "b"] })] }, { text: ["answered"] });
    llm("other").reply({ text: ["other done"] });
    const a = await create(manager, "asker");
    const req = (await asked(manager, a.id)).questionRequest!;
    const b = await create(manager, "other");
    expect((await settled(manager, b.id)).status).toBe("done");
    manager.questionReply(a.id, req.id, { option: 2 });
    expect((await settled(manager, a.id)).status).toBe("done");
  });

  test("an answer taken while the turn waits for a slot stays the call's result when the turn is stopped then", async () => {
    const { manager, llm } = setup({ maxConcurrent: 1 });
    const gate = deferred();
    llm("asker").reply({ toolCalls: [ask({ question: "Q?", options: ["a", "b"] })] }, { text: ["never"] });
    llm("busy").reply({ gate: gate.promise, text: ["busy done"] });
    const a = await create(manager, "asker");
    const req = (await asked(manager, a.id)).questionRequest!;
    const b = await create(manager, "busy");
    await until(() => manager.get(b.id)?.status === "running", "busy runs");
    manager.questionReply(a.id, req.id, { option: 2 });
    manager.abort(a.id);
    expect((await settled(manager, a.id)).status).toBe("stopped");
    expect(toolResults(manager, a.id)[0]).toMatchObject({ isError: false, answer: { option: 2 } });
    gate.resolve();
    await settled(manager, b.id);
  });

  test("chips and sessions without the tool get no ask_user", async () => {
    const { manager, llm } = setup({ questionTool: false });
    llm("plain").reply({ text: ["ok"] });
    const s = await create(manager, "plain");
    await settled(manager, s.id);
    expect(llm("plain").calls[0]!.tools?.map((t) => t.name)).not.toContain("ask_user");
  });
});

describe("restart", () => {
  test("a daemon that dies while a question waits brings the session back stopped, the question gone", async () => {
    const store = new SessionStore<SessionRecord>(join(root, "sessions"));
    const first = setup({ store });
    first.llm("crash").reply({ toolCalls: [ask({ question: "Q?", options: ["a", "b"] })] });
    const s = await create(first.manager, "crash");
    const req = (await asked(first.manager, s.id)).questionRequest!;
    const saved = await until(() => {
      try {
        const rec = JSON.parse(readFileSync(join(root, "sessions", `${s.id}.json`), "utf8")) as SessionRecord;
        return rec.status === "waiting" && rec.questionRequest ? rec : undefined;
      } catch {
        return undefined;
      }
    }, "saved as waiting");
    expect(saved.questionRequest?.id).toBe(req.id);

    const second = setup({ store });
    await second.manager.restore();
    const back = second.manager.get(s.id)!;
    expect(back.status).toBe("stopped");
    expect(back.stop?.reason).toBe("restart");
    expect(back.questionRequest).toBeUndefined();
    expect(() => second.manager.questionReply(s.id, req.id, { option: 1 })).toThrow(expect.objectContaining({ code: "question_request_gone" }));
    // `resume` goes on: the model asks again, a new question.
    second.llm("crash").reply({ toolCalls: [ask({ question: "Q?", options: ["a", "b"] })] }, { text: ["done"] });
    second.manager.resume(s.id);
    const again = (await asked(second.manager, s.id)).questionRequest!;
    expect(again.id).not.toBe(req.id);
    second.manager.questionReply(s.id, again.id, { text: "b, please" });
    expect((await settled(second.manager, s.id)).status).toBe("done");
  });

  test("a shutdown with a waiting question stops the session and resolves it as aborted", async () => {
    const store = new SessionStore<SessionRecord>(join(root, "sessions"));
    const { manager, llm, events } = setup({ store });
    llm("shut").reply({ toolCalls: [ask({ question: "Q?", options: ["a", "b"] })] });
    const s = await create(manager, "shut");
    const req = (await asked(manager, s.id)).questionRequest!;
    await manager.shutdown();
    expect(events).toContainEqual({ t: "questionResolved", id: s.id, requestId: req.id, outcome: "aborted" });
    const rec = JSON.parse(await readFile(join(root, "sessions", `${s.id}.json`), "utf8")) as SessionRecord;
    expect(rec.status).toBe("stopped");
    expect(rec.questionRequest).toBeUndefined();
  });
});

describe("cli", () => {
  test("prints the question with how to answer it; --reply with a number or text answers", async () => {
    const { manager, llm } = setup();
    const server = startServer({ manager, port: 0, probeModels: async () => ({ online: true, models: [] }), llmUrl: "http://llm.test/v1", token: TEST_TOKEN });
    servers.push(server);
    const conn = { url: server.url, token: TEST_TOKEN };
    llm("cli ask").reply({ toolCalls: [ask(QUESTION)] }, { toolCalls: [ask({ question: "Name?", options: ["x", "y"] })] }, { text: ["ok"] });
    let printed = "";
    const run = runCli({ kind: "create", cwd, task: "cli ask", model: "m" }, { ...conn, out: (t) => (printed += t) });
    const id = await until(() => manager.list().find((x) => x.title === "cli ask" && x.questionRequest)?.id, "asks");
    const first = manager.get(id)!.questionRequest!;
    await until(() => printed.includes("answer: --reply"), "hint printed");
    expect(printed).toContain("[question] Which database?\n  1. SQLite (recommended)\n  2. Postgres\n  3. Keep files");
    expect(printed).toContain(`answer: --reply ${id} --request ${first.id} <1-3>|"<your answer>"`);
    let listing = "";
    expect(await runCli({ kind: "list" }, { ...conn, out: (t) => (listing += t) })).toBe(0);
    expect(listing).toContain("[question] Which database?");
    let replied = "";
    expect(await runCli({ kind: "answer", session: id, requestId: first.id, answer: { option: 2 } }, { ...conn, out: (t) => (replied += t) })).toBe(0);
    expect(replied).toContain("[question answered]");
    const second = await until(() => {
      const q = manager.get(id)?.questionRequest;
      return q && q.id !== first.id ? q : undefined;
    }, "second question");
    // A decision word is just text for a question.
    expect(await runCli({ kind: "reply", session: id, requestId: second.id, decision: "once" }, { ...conn, out: () => {} })).toBe(0);
    expect(await run).toBe(0);
    expect(toolResults(manager, id).map((r) => r.answer)).toEqual([{ option: 2 }, { text: "once" }]);
    let gone = "";
    expect(await runCli({ kind: "answer", session: id, requestId: first.id, answer: { option: 1 } }, { ...conn, out: () => {}, err: (t) => (gone += t) })).toBe(1);
    expect(gone).toContain("question_request_gone");
  });
});

describe("protocol", () => {
  test("version 9 asks questions; 8 (changes) does not", () => {
    expect(QUESTION_PROTOCOL).toBe(9);
    expect(PROTOCOL_VERSION).toBeGreaterThanOrEqual(QUESTION_PROTOCOL);
    expect(supportsQuestions(compareProtocol(QUESTION_PROTOCOL))).toBe(true);
    expect(supportsQuestions(compareProtocol(QUESTION_PROTOCOL - 1))).toBe(false);
    expect(supportsQuestions(null)).toBe(false);
  });

  test("questionRequest, the session's request, questionReply and its errors over the wire", async () => {
    const { manager, llm } = setup();
    const server = startServer({ manager, port: 0, probeModels: async () => ({ online: true, models: [] }), llmUrl: "http://llm.test/v1", token: TEST_TOKEN });
    servers.push(server);
    const c = await TestClient.connect(server.url);
    clients.push(c);
    c.send({ t: "hello", token: TEST_TOKEN });
    await c.waitFor("init");
    llm("wire").reply({ toolCalls: [ask(QUESTION)] }, { text: ["ok"] });
    c.send({ t: "create", reqId: "c1", cwd, prompt: "wire", model: "m" });
    const { id } = await c.waitFor("created", (m) => m.reqId === "c1");
    const { request } = await c.waitFor("questionRequest", (m) => m.id === id);
    const meta = await c.waitFor("session", (m) => m.session.id === id && m.session.status === "waiting");
    expect(meta.session.questionRequest).toEqual(request);

    c.send({ t: "questionReply", reqId: "q0", id, requestId: request.id, answer: { option: 9 } });
    expect(await c.waitFor("error", (m) => m.reqId === "q0")).toMatchObject({ code: "invalid_answer" });
    c.send({ t: "questionReply", reqId: "q1", id, requestId: request.id, answer: { option: 3 } });
    expect(await c.waitFor("questionResolved", (m) => m.requestId === request.id)).toMatchObject({ outcome: "answered", answer: { option: 3 } });
    await c.waitFor("session", (m) => m.session.id === id && m.session.status === "done");
    c.send({ t: "questionReply", reqId: "q2", id, requestId: request.id, answer: { option: 1 } });
    expect(await c.waitFor("error", (m) => m.reqId === "q2")).toMatchObject({ code: "question_request_gone" });
  });
});
