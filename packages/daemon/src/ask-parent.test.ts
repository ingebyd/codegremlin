// A chip's question to its parent (TALK-121, SPEC 5.3): `ask_parent`, the parent's answer by `message_task`,
// the user's answer in the chip, the limit, stop, restart, delete.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StreamFn } from "@mariozechner/pi-agent-core";
import type { Context } from "@mariozechner/pi-ai";
import { gitOk } from "./git.ts";
import { localModel } from "./models.ts";
import { type ChatMessage, type ServerMessage, type SessionStatus } from "./protocol.ts";
import { SessionManager, type SessionManagerOptions, type SessionRecord } from "./sessions.ts";
import { SessionStore } from "./store.ts";
import { createFakeLlm, deferred, type FakeLlm } from "./testing/fake-llm.ts";
import { checkParentQuestion, MAX_PARENT_QUESTIONS } from "./tools/ask-parent.ts";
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

const askParent = (args: Record<string, unknown>) => ({ name: "ask_parent", args });
const QUESTION = { question: "Which database?", options: ["SQLite", "Postgres"] };

/** A parent that finished its first turn, and its chip `brief` (the chip's LLM key). */
async function parentWithChip(m: SessionManager, brief: string) {
  const p = await m.create({ cwd, prompt: "parent", model: "m", permissionMode: "ask" });
  await settled(m, p.id);
  const chip = await m.startTask(p.id, { title: "Chip", brief });
  return { p, chip };
}

const userTexts = (m: SessionManager, id: string) => m.snapshot(id).filter((x): x is Extract<ChatMessage, { role: "user" }> => x.role === "user");

/** The parent has read the chip's question `requestId`: only then its message_task answers it (TALK-123). */
const reached = (m: SessionManager, parentId: string, requestId: string) =>
  until(() => userTexts(m, parentId).some((x) => x.origin?.kind === "taskQuestion" && x.origin.requestId === requestId), `question ${requestId} reaches the parent`);

describe("ask_parent", () => {
  test("only chips get it, always allowed; root sessions keep ask_user", async () => {
    const { manager, llm } = setup();
    llm("brief").reply({ text: ["chip ok"] });
    const { p, chip } = await parentWithChip(manager, "brief");
    await settled(manager, chip.id);
    const chipTools = llm("brief").calls[0]!.tools?.map((t) => t.name) ?? [];
    expect(chipTools).toContain("ask_parent");
    expect(chipTools).not.toContain("ask_user");
    const rootTools = llm("parent").calls[0]!.tools?.map((t) => t.name) ?? [];
    expect(rootTools).toContain("ask_user");
    expect(rootTools).not.toContain("ask_parent");
    expect(p.parentId).toBeNull();
  });

  test("the chip waits; the parent gets the marked question in a new turn and its message_task is the answer", async () => {
    const { manager, llm, events } = setup();
    // In `ask` mode: the call needs no permission.
    llm("ask db").reply({ toolCalls: [askParent({ ...QUESTION, question: "  Which database?  " })] }, { text: ["Using Postgres."] });
    const { p, chip } = await parentWithChip(manager, "ask db");
    const w = await asked(manager, chip.id);
    const req = w.questionRequest!;
    expect(req).toMatchObject({ question: "Which database?", options: QUESTION.options, to: "parent" });
    expect(w.permissionRequest).toBeUndefined();
    // The idle parent starts a turn with the question, marked with its source.
    await until(() => llm("parent").calls.length >= 2, "parent's turn with the question");
    await settled(manager, p.id);
    const q = userTexts(manager, p.id).at(-1)!;
    expect(q.origin).toEqual({ kind: "taskQuestion", taskId: chip.id, title: "Chip", requestId: req.id, question: "Which database?", options: QUESTION.options });
    expect(q.source).toEqual({ kind: "chip", sessionId: chip.id, title: "Chip" });
    const seen = llm("parent").calls[1]!.messages.at(-1)!;
    const text = typeof seen.content === "string" ? seen.content : (seen.content as { type: string; text?: string }[]).map((c) => c.text ?? "").join("");
    expect(text.startsWith(`[from task "Chip" (id ${chip.id})]\n`)).toBe(true);
    expect(text).toContain("Which database?");
    expect(text).toContain("1. SQLite");
    expect(text).toContain("message_task");
    expect(manager.get(chip.id)!.status).toBe("waiting");

    const r = manager.messageTask(p.id, chip.id, "  Postgres, please  ");
    expect(r.answered).toBe(true);
    await settled(manager, chip.id);
    expect(events).toContainEqual({ t: "questionResolved", id: chip.id, requestId: req.id, outcome: "answered", answer: { text: "Postgres, please" }, by: "parent" });
    expect(lastResultText(llm("ask db"), 1)).toBe("The parent session answered: Postgres, please");
    const [result] = toolResults(manager, chip.id);
    expect(result).toMatchObject({ toolName: "ask_parent", isError: false, answer: { text: "Postgres, please" }, answeredBy: "parent" });
    expect(result!.asked).toEqual({ question: "Which database?", options: QUESTION.options, to: "parent" });
    // The answer is no new message of the chip: only its brief.
    expect(userTexts(manager, chip.id)).toHaveLength(1);
  });

  test("a running parent gets the question queued after its turn", async () => {
    const { manager, llm } = setup();
    const gate = deferred();
    llm("q busy").reply({ toolCalls: [askParent({ question: "Go on?" })] }, { text: ["went on"] });
    const { p, chip } = await parentWithChip(manager, "q busy");
    // The parent is busy with the user's next message when the question comes.
    llm("parent").reply({ gate: gate.promise, text: ["busy"] });
    manager.prompt(p.id, "more work");
    await until(() => manager.get(p.id)?.status === "running", "parent runs");
    const req = (await asked(manager, chip.id)).questionRequest!;
    expect(req.options).toEqual([]);
    expect(userTexts(manager, p.id).some((m) => m.origin?.kind === "taskQuestion")).toBe(false);
    gate.resolve();
    await until(() => userTexts(manager, p.id).some((m) => m.origin?.kind === "taskQuestion"), "question reaches the parent");
    expect(manager.messageTask(p.id, chip.id, "yes").answered).toBe(true);
    await settled(manager, chip.id);
  });

  test("a message_task sent before the parent read the question is no answer to it (TALK-123)", async () => {
    const { manager, llm } = setup();
    const gate = deferred();
    llm("early").reply({ toolCalls: [askParent({ question: "Which port?" })] }, { text: ["went on"] });
    const { p, chip } = await parentWithChip(manager, "early");
    // The parent is busy (say, writing a message_task) when the question comes: it waits in the parent's queue.
    llm("parent").reply({ gate: gate.promise, text: ["busy"] });
    manager.prompt(p.id, "more work");
    await until(() => manager.get(p.id)?.status === "running", "parent runs");
    const req = (await asked(manager, chip.id)).questionRequest!;
    expect(userTexts(manager, p.id).some((m) => m.origin?.kind === "taskQuestion")).toBe(false);
    // Sent before the parent saw the question: a plain message, the question still waits.
    const early = manager.messageTask(p.id, chip.id, "also check the docs");
    expect(early.answered).toBeUndefined();
    expect(manager.get(chip.id)!.questionRequest?.id).toBe(req.id);
    gate.resolve();
    await until(() => userTexts(manager, p.id).some((m) => m.origin?.kind === "taskQuestion"), "question reaches the parent");
    expect(manager.messageTask(p.id, chip.id, "8080").answered).toBe(true);
    await settled(manager, chip.id);
    expect(toolResults(manager, chip.id)[0]).toMatchObject({ toolName: "ask_parent", isError: false, answer: { text: "8080" }, answeredBy: "parent" });
  });

  test("the user answers in the chip's card; the parent's late answer gets a clear error", async () => {
    const { manager, llm, events } = setup();
    llm("ask u").reply({ toolCalls: [askParent(QUESTION)] }, { gate: new Promise(() => {}), text: ["never"] });
    const { p, chip } = await parentWithChip(manager, "ask u");
    const req = (await asked(manager, chip.id)).questionRequest!;
    manager.questionReply(chip.id, req.id, { option: 1 });
    expect(events).toContainEqual({ t: "questionResolved", id: chip.id, requestId: req.id, outcome: "answered", answer: { option: 1 }, by: "user" });
    await until(() => llm("ask u").calls.length >= 2, "chip goes on");
    expect(lastResultText(llm("ask u"), 1)).toBe("The user answered in your question card with option 1: SQLite");
    expect(() => manager.messageTask(p.id, chip.id, "Postgres")).toThrow(/Not delivered: .*already answered it/);
    // Once: the next message is a plain message again.
    expect(manager.messageTask(p.id, chip.id, "also add tests").steered).toBe(true);
    manager.abort(chip.id);
    await settled(manager, chip.id);
    // The parent answered first: the user's answer is gone.
    llm("ask p").reply({ toolCalls: [askParent(QUESTION)] }, { text: ["ok"] });
    const second = await manager.startTask(p.id, { title: "Chip 2", brief: "ask p" });
    const req2 = (await asked(manager, second.id)).questionRequest!;
    await reached(manager, p.id, req2.id);
    manager.messageTask(p.id, second.id, "SQLite");
    expect(() => manager.questionReply(second.id, req2.id, { option: 2 })).toThrow(expect.objectContaining({ code: "question_request_gone" }));
    expect((await settled(manager, second.id)).status).toBe("done");
  });

  test("the parent's late answer to a question the user answered never answers the next question", async () => {
    const { manager, llm } = setup();
    llm("two q").reply({ toolCalls: [askParent({ question: "First?" })] }, { toolCalls: [askParent({ question: "Second?" })] }, { text: ["done"] });
    const { p, chip } = await parentWithChip(manager, "two q");
    const first = (await asked(manager, chip.id)).questionRequest!;
    manager.questionReply(chip.id, first.id, { text: "user says A" });
    const second = await until(() => manager.get(chip.id)?.questionRequest?.question === "Second?" && manager.get(chip.id)!.questionRequest, "second question");
    // The parent replies to the first question: not delivered, the second one still waits.
    expect(() => manager.messageTask(p.id, chip.id, "parent says A")).toThrow(/Not delivered: the task's question "First\?"/);
    expect(manager.get(chip.id)!.questionRequest?.id).toBe(second.id);
    await reached(manager, p.id, second.id);
    expect(manager.messageTask(p.id, chip.id, "parent says B").answered).toBe(true);
    expect((await settled(manager, chip.id)).status).toBe("done");
    expect(lastResultText(llm("two q"), 2)).toBe("The parent session answered: parent says B");
  });

  test("a question without options takes a number as words", async () => {
    const { manager, llm } = setup();
    llm("port").reply({ toolCalls: [askParent({ question: "Which port?" })] }, { text: ["ok"] });
    const { chip } = await parentWithChip(manager, "port");
    const req = (await asked(manager, chip.id)).questionRequest!;
    manager.questionReply(chip.id, req.id, { option: 8080 });
    await settled(manager, chip.id);
    expect(lastResultText(llm("port"), 1)).toBe("The user answered in your question card: 8080");
  });

  test(`at most ${MAX_PARENT_QUESTIONS} questions per turn: the next call is an error with a hint`, async () => {
    const { manager, llm } = setup();
    const replies = Array.from({ length: MAX_PARENT_QUESTIONS + 1 }, (_, i) => ({ toolCalls: [askParent({ question: `Q${i + 1}?` })] }));
    llm("many").reply(...replies, { text: ["done asking"] });
    const { p, chip } = await parentWithChip(manager, "many");
    for (let i = 0; i < MAX_PARENT_QUESTIONS; i++) {
      const req = await until(() => {
        const s = manager.get(chip.id);
        return s?.status === "waiting" && s.questionRequest?.question === `Q${i + 1}?` ? s.questionRequest : undefined;
      }, `question ${i + 1}`);
      expect(req.to).toBe("parent");
      await reached(manager, p.id, req.id);
      manager.messageTask(p.id, chip.id, `A${i + 1}`);
    }
    expect((await settled(manager, chip.id)).status).toBe("done");
    const results = toolResults(manager, chip.id);
    expect(results).toHaveLength(MAX_PARENT_QUESTIONS + 1);
    expect(results.slice(0, MAX_PARENT_QUESTIONS).every((r) => !r.isError)).toBe(true);
    expect(results.at(-1)).toMatchObject({ isError: true });
    expect(results.at(-1)!.text).toContain("end-of-turn summary");
    // A new turn counts anew.
    llm("many").reply({ toolCalls: [askParent({ question: "Again?" })] }, { text: ["ok"] });
    manager.messageTask(p.id, chip.id, "one more round");
    const again = await until(() => manager.get(chip.id)?.questionRequest?.question === "Again?" && manager.get(chip.id)!.questionRequest, "asks again");
    await reached(manager, p.id, again.id);
    manager.messageTask(p.id, chip.id, "fine");
    expect(again.to).toBe("parent");
    expect((await settled(manager, chip.id)).status).toBe("done");
  });

  test("bad arguments are an error result; options are optional", () => {
    expect(checkParentQuestion({ question: " Q " })).toEqual({ question: "Q", options: [] });
    expect(checkParentQuestion({ question: "Q", options: [" a ", "b"] })).toEqual({ question: "Q", options: ["a", "b"] });
    expect(() => checkParentQuestion({ question: " " })).toThrow("must not be empty");
    expect(() => checkParentQuestion({ question: "Q", options: ["a"] })).toThrow("2-4 options or none");
    expect(() => checkParentQuestion({ question: "Q", options: ["a", "a"] })).toThrow("differ");
  });

  test("«Остановить» ends the wait with an error; the parent's late answer gets a clear error", async () => {
    const { manager, llm, events } = setup();
    llm("stop q").reply({ toolCalls: [askParent(QUESTION)] });
    const { p, chip } = await parentWithChip(manager, "stop q");
    const req = (await asked(manager, chip.id)).questionRequest!;
    manager.abort(chip.id);
    const done = await settled(manager, chip.id);
    expect(done.status).toBe("stopped");
    expect(done.questionRequest).toBeUndefined();
    expect(events).toContainEqual({ t: "questionResolved", id: chip.id, requestId: req.id, outcome: "aborted" });
    expect(toolResults(manager, chip.id)[0]).toMatchObject({ toolName: "ask_parent", isError: true });
    expect(() => manager.messageTask(p.id, chip.id, "SQLite")).toThrow(/Not delivered: .*was stopped/);
  });

  test("deleting the parent deletes the chip: the wait ends with an error", async () => {
    const { manager, llm, events } = setup();
    llm("del p").reply({ toolCalls: [askParent(QUESTION)] });
    const { p, chip } = await parentWithChip(manager, "del p");
    const req = (await asked(manager, chip.id)).questionRequest!;
    await manager.delete(p.id, { removeBranch: true, withChips: true });
    expect(events).toContainEqual({ t: "questionResolved", id: chip.id, requestId: req.id, outcome: "aborted" });
    expect(manager.get(chip.id)).toBeUndefined();
    expect(manager.get(p.id)).toBeUndefined();
  });

  test("deleting the chip ends the wait; the parent's answer finds no task", async () => {
    const { manager, llm, events } = setup();
    llm("del c").reply({ toolCalls: [askParent(QUESTION)] });
    const { p, chip } = await parentWithChip(manager, "del c");
    const req = (await asked(manager, chip.id)).questionRequest!;
    await manager.delete(chip.id, { removeBranch: true });
    expect(events).toContainEqual({ t: "questionResolved", id: chip.id, requestId: req.id, outcome: "aborted" });
    expect(() => manager.messageTask(p.id, chip.id, "SQLite")).toThrow(/No task with id/);
  });
});

describe("restart", () => {
  test("a daemon that dies while the chip asks brings it back stopped, the question gone", async () => {
    const store = new SessionStore<SessionRecord>(join(root, "sessions"));
    const first = setup({ store });
    first.llm("crash q").reply({ toolCalls: [askParent(QUESTION)] });
    const { p, chip } = await parentWithChip(first.manager, "crash q");
    const req = (await asked(first.manager, chip.id)).questionRequest!;
    await until(() => {
      try {
        const rec = JSON.parse(readFileSync(join(root, "sessions", `${chip.id}.json`), "utf8")) as SessionRecord;
        return rec.status === "waiting" && rec.questionRequest?.to === "parent";
      } catch {
        return false;
      }
    }, "saved as waiting");
    const second = setup({ store });
    await second.manager.restore();
    const back = second.manager.get(chip.id)!;
    expect(back.status).toBe("stopped");
    expect(back.stop?.reason).toBe("restart");
    expect(back.questionRequest).toBeUndefined();
    expect(() => second.manager.questionReply(chip.id, req.id, { option: 1 })).toThrow(expect.objectContaining({ code: "question_request_gone" }));
    // The parent keeps the question in its history.
    expect(userTexts(second.manager, p.id).some((m) => m.origin?.kind === "taskQuestion")).toBe(true);
  });

  test("after a restart the parent's late answer to the closed question is not delivered and never answers the next one (TALK-123)", async () => {
    const store = new SessionStore<SessionRecord>(join(root, "sessions"));
    const first = setup({ store });
    first.llm("crash two").reply({ toolCalls: [askParent({ question: "First?" })] });
    const { p, chip } = await parentWithChip(first.manager, "crash two");
    await asked(first.manager, chip.id);
    await until(() => userTexts(first.manager, p.id).some((m) => m.origin?.kind === "taskQuestion"), "question reaches the parent");
    await settled(first.manager, p.id);
    await until(() => {
      try {
        const rec = JSON.parse(readFileSync(join(root, "sessions", `${chip.id}.json`), "utf8")) as SessionRecord;
        const parent = JSON.parse(readFileSync(join(root, "sessions", `${p.id}.json`), "utf8")) as SessionRecord;
        return rec.status === "waiting" && parent.status === "done";
      } catch {
        return false;
      }
    }, "saved");
    const second = setup({ store });
    await second.manager.restore();
    expect(second.manager.get(chip.id)!.status).toBe("stopped");
    // The chip goes on and asks again before the parent answers the first question.
    second.llm("crash two").reply({ toolCalls: [askParent({ question: "Second?" })] }, { text: ["done"] });
    second.manager.resume(chip.id);
    const q2 = await until(() => second.manager.get(chip.id)?.questionRequest?.question === "Second?" && second.manager.get(chip.id)!.questionRequest, "second question");
    await until(() => userTexts(second.manager, p.id).some((m) => m.origin?.kind === "taskQuestion" && m.origin.question === "Second?"), "second question reaches the parent");
    expect(() => second.manager.messageTask(p.id, chip.id, "answer to First")).toThrow(/Not delivered: the task's question "First\?"/);
    expect(second.manager.get(chip.id)!.questionRequest?.id).toBe(q2.id);
    expect(second.manager.messageTask(p.id, chip.id, "answer to Second").answered).toBe(true);
    expect((await settled(second.manager, chip.id)).status).toBe("done");
    expect(toolResults(second.manager, chip.id).at(-1)).toMatchObject({ toolName: "ask_parent", answer: { text: "answer to Second" } });
  });

  test("after a restart a question the parent's save missed does not block its next message (TALK-123, codex round 1)", async () => {
    const store = new SessionStore<SessionRecord>(join(root, "sessions"));
    const first = setup({ store });
    first.llm("lost q").reply({ toolCalls: [askParent(QUESTION)] });
    const { p, chip } = await parentWithChip(first.manager, "lost q");
    await asked(first.manager, chip.id);
    await until(() => userTexts(first.manager, p.id).some((m) => m.origin?.kind === "taskQuestion"), "question reaches the parent");
    await settled(first.manager, p.id);
    const parentFile = join(root, "sessions", `${p.id}.json`);
    await until(() => {
      try {
        const rec = JSON.parse(readFileSync(join(root, "sessions", `${chip.id}.json`), "utf8")) as SessionRecord;
        const parent = JSON.parse(readFileSync(parentFile, "utf8")) as SessionRecord;
        return rec.status === "waiting" && rec.parentOwes?.length === 1 && parent.status === "done";
      } catch {
        return false;
      }
    }, "saved");
    await first.manager.shutdown();
    // The daemon died after the chip's save, before the parent's: the parent's record has no question.
    const parent = JSON.parse(readFileSync(parentFile, "utf8")) as SessionRecord;
    const cut = parent.messages.findIndex((m) => (m as { origin?: { kind?: string } }).origin?.kind === "taskQuestion");
    expect(cut).toBeGreaterThan(0);
    await writeFile(parentFile, JSON.stringify({ ...parent, status: "done", messages: parent.messages.slice(0, cut) }));
    const second = setup({ store });
    await second.manager.restore();
    second.llm("lost q").reply({ text: ["went on"] });
    const r = second.manager.messageTask(p.id, chip.id, "please go on");
    expect(r.answered).toBeUndefined();
    expect((await settled(second.manager, chip.id)).status).toBe("done");
  });

  test("the user's answer in the card is saved at once: after a crash the parent's late answer names it (TALK-123, codex round 1)", async () => {
    const store = new SessionStore<SessionRecord>(join(root, "sessions"));
    // One run slot: a busy session holds it, so the answered chip waits for it and saves nothing by itself.
    const first = setup({ store, maxConcurrent: 1 });
    first.llm("card").reply({ toolCalls: [askParent(QUESTION)] }, { text: ["never"] });
    const { p, chip } = await parentWithChip(first.manager, "card");
    const req = (await asked(first.manager, chip.id)).questionRequest!;
    await until(() => {
      try {
        const parent = JSON.parse(readFileSync(join(root, "sessions", `${p.id}.json`), "utf8")) as SessionRecord;
        return parent.status === "done" && JSON.stringify(parent.messages).includes(req.id);
      } catch {
        return false;
      }
    }, "the parent's saved history has the question");
    first.llm("busy").reply({ gate: new Promise(() => {}), text: ["never"] });
    const busy = await first.manager.create({ cwd, prompt: "busy", model: "m", inPlace: true });
    await until(() => first.manager.get(busy.id)?.status === "running", "the slot is taken");
    first.manager.questionReply(chip.id, req.id, { option: 1 });
    await until(() => {
      try {
        const rec = JSON.parse(readFileSync(join(root, "sessions", `${chip.id}.json`), "utf8")) as SessionRecord;
        return rec.parentOwes?.[0]?.why === "user";
      } catch {
        return false;
      }
    }, "saved as answered by the user");
    const second = setup({ store });
    await second.manager.restore();
    expect(() => second.manager.messageTask(p.id, chip.id, "SQLite")).toThrow(/Not delivered: .*already answered it/);
  });

  test("after a restart the parent's late answer starts no new turn of the stopped chip (TALK-123)", async () => {
    const store = new SessionStore<SessionRecord>(join(root, "sessions"));
    const first = setup({ store });
    first.llm("crash late").reply({ toolCalls: [askParent(QUESTION)] });
    const { p, chip } = await parentWithChip(first.manager, "crash late");
    await asked(first.manager, chip.id);
    await until(() => userTexts(first.manager, p.id).some((m) => m.origin?.kind === "taskQuestion"), "question reaches the parent");
    await settled(first.manager, p.id);
    await until(() => {
      try {
        const rec = JSON.parse(readFileSync(join(root, "sessions", `${chip.id}.json`), "utf8")) as SessionRecord;
        return rec.status === "waiting";
      } catch {
        return false;
      }
    }, "saved as waiting");
    const second = setup({ store });
    await second.manager.restore();
    expect(() => second.manager.messageTask(p.id, chip.id, "SQLite")).toThrow(/Not delivered: .*was stopped/);
    expect(second.manager.get(chip.id)!.status).toBe("stopped");
  });
});
