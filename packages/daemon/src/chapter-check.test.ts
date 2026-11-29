// The daemon's chapter check of a chat (POLISH-124): after a finished turn without a `chapter` call, one short
// request asks the model `NEW: <title>` or `SAME`; `NEW` sets a chapter at the turn's user message.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chapterCheckContext, parseChapterCheck } from "./chapter-check.ts";
import { localModel } from "./models.ts";
import { CHAT_PROMPT_PATH, loadPromptTemplate, renderPrompt } from "./prompts/index.ts";
import { PROTOCOL_VERSION, type ChatMessage, type ServerMessage, type SessionMeta, type SessionStatus } from "./protocol.ts";
import { SessionManager, type SessionManagerOptions, type SessionRecord } from "./sessions.ts";
import { SessionStore } from "./store.ts";
import { createFakeLlm, deferred, type FakeLlm } from "./testing/fake-llm.ts";

let root: string;
const managers: SessionManager[] = [];

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "gremlin-chapter-check-")));
});

afterEach(async () => {
  for (const m of managers.splice(0)) await m.shutdown();
  await rm(root, { recursive: true, force: true });
});

function setup(llm: FakeLlm, opts: Partial<SessionManagerOptions> = {}) {
  const events: ServerMessage[] = [];
  const manager = new SessionManager({
    streamFn: llm.streamFn,
    modelFactory: (id) => localModel(id, 4096, "http://llm.test/v1"),
    taskTools: false,
    questionTool: false,
    chapterCheck: true,
    scratchDir: join(root, "scratch"),
    ...opts,
  });
  manager.subscribe((m) => events.push(m));
  managers.push(manager);
  return { manager, events };
}

const FINAL: SessionStatus[] = ["done", "error", "stopped"];

async function settled(m: SessionManager, id: string): Promise<SessionMeta> {
  for (let i = 0; i < 1500; i++) {
    const s = m.get(id);
    if (s && FINAL.includes(s.status)) return s;
    await Bun.sleep(2);
  }
  throw new Error(`timeout: session ${id} settles`);
}

async function until(what: string, ok: () => boolean): Promise<void> {
  for (let i = 0; i < 1500; i++) {
    if (ok()) return;
    await Bun.sleep(2);
  }
  throw new Error(`timeout: ${what}`);
}

const userTimes = (m: SessionManager, id: string) =>
  m.snapshot(id).flatMap((x: ChatMessage) => (x.role === "user" ? [x.timestamp] : []));

/** The request had no tools: it is the chapter check, not a turn. */
const isCheck = (llm: FakeLlm, n: number) => (llm.calls[n]?.tools?.length ?? 0) === 0;

describe("chapter check", () => {
  test("`NEW` sets a chapter at the turn's user message; `SAME` sets none; a later `NEW` the next one", async () => {
    const llm = createFakeLlm();
    llm.reply({ text: ["Rome fell in 476."] }, { text: ["NEW: Ранние века"] });
    const { manager, events } = setup(llm);
    const s = await manager.create({ cwd: "", chat: true, prompt: "Что было в X-XII веках?", model: "m" });
    await settled(manager, s.id);
    await until("chapter 1", () => (manager.get(s.id)!.chapters?.length ?? 0) === 1);
    const [first] = userTimes(manager, s.id);
    expect(manager.get(s.id)!.chapters).toEqual([{ n: 1, title: "Ранние века", at: expect.any(Number), toolCallId: `user:${first}`, nth: 0, userAt: first! }]);
    // It came in a `session` event.
    expect(events.some((e) => e.t === "session" && e.session.chapters?.[0]?.title === "Ранние века")).toBe(true);
    // The check: no tools, a small reply, the question and the start of the answer, no chapters yet.
    expect(isCheck(llm, 1)).toBe(true);
    expect(llm.calls[1]!.systemPrompt).toContain("There are no chapters yet");
    const asked = JSON.stringify(llm.calls[1]!.messages);
    expect(asked).toContain("Что было в X-XII веках?");
    expect(asked).toContain("Rome fell in 476.");

    llm.reply({ text: ["More on that."] }, { text: ["SAME"] });
    manager.prompt(s.id, "А подробнее?");
    await settled(manager, s.id);
    await until("check 2", () => llm.calls.length === 4);
    expect(llm.calls[3]!.systemPrompt).toContain("The current chapter is «Ранние века»");
    await Bun.sleep(20);
    expect(manager.get(s.id)!.chapters).toHaveLength(1);

    llm.reply({ text: ["The Renaissance..."] }, { text: ["`NEW: «XIII-XVII века».`"] });
    manager.prompt(s.id, "А XIII-XVII века?");
    await settled(manager, s.id);
    await until("chapter 2", () => (manager.get(s.id)!.chapters?.length ?? 0) === 2);
    const third = userTimes(manager, s.id)[2]!;
    expect(manager.get(s.id)!.chapters![1]).toMatchObject({ n: 2, title: "XIII-XVII века", toolCallId: `user:${third}`, userAt: third });
  });

  test("codex round 2: `SAME` sets nothing, but the check's tokens reach clients in a `session` event", async () => {
    const llm = createFakeLlm();
    llm.reply({ text: ["Answer."] }, { text: ["SAME"], usage: { input: 50, output: 2, totalTokens: 52 } });
    const { manager, events } = setup(llm);
    const s = await manager.create({ cwd: "", chat: true, prompt: "hi", model: "m" });
    await settled(manager, s.id);
    await until("the usage event", () => events.some((e) => e.t === "session" && e.session.id === s.id && (e.session.usage?.input ?? 0) >= 50));
    expect(manager.get(s.id)!.chapters).toBeUndefined();
  });

  test("an error, a timeout or a malformed answer sets nothing", async () => {
    for (const check of [{ error: "boom" }, { hang: true }, { text: ["Sure, a new topic: history"] }, { text: [""] }, { text: ["NEW:"] }]) {
      const llm = createFakeLlm();
      llm.reply({ text: ["Answer."] }, check);
      const { manager, events } = setup(llm, { chapterCheckTimeoutMs: 30 });
      const s = await manager.create({ cwd: "", chat: true, prompt: "hi", model: "m" });
      const done = await settled(manager, s.id);
      await until("the check", () => llm.calls.length === 2);
      await Bun.sleep(60);
      expect(done.status).toBe("done");
      expect(manager.get(s.id)!.chapters).toBeUndefined();
      expect(manager.get(s.id)!.status).toBe("done");
      expect(manager.get(s.id)!.error).toBeUndefined();
      expect(events.some((e) => e.t === "error")).toBe(false);
    }
  });

  test("not made when the model set a chapter itself, outside a chat, or for a failed turn", async () => {
    const llm = createFakeLlm();
    llm.reply({ toolCalls: [{ name: "chapter", args: { title: "Сам" } }] }, { text: ["Answer."] });
    const { manager } = setup(llm);
    const s = await manager.create({ cwd: "", chat: true, prompt: "hi", model: "m" });
    await settled(manager, s.id);
    await Bun.sleep(30);
    expect(llm.calls).toHaveLength(2);
    expect(llm.calls.every((_, n) => !isCheck(llm, n))).toBe(true);
    expect(manager.get(s.id)!.chapters?.map((c) => c.title)).toEqual(["Сам"]);

    // A session in a folder: no check.
    const llm2 = createFakeLlm();
    llm2.reply({ text: ["Answer."] });
    const p = setup(llm2);
    const f = await p.manager.create({ cwd: root, inPlace: true, prompt: "hi", model: "m" });
    await settled(p.manager, f.id);
    await Bun.sleep(30);
    expect(llm2.calls).toHaveLength(1);

    // A failed turn: no check.
    const llm3 = createFakeLlm();
    llm3.reply({ error: "400 bad request" });
    const q = setup(llm3);
    const e = await q.manager.create({ cwd: "", chat: true, prompt: "hi", model: "m" });
    expect((await settled(q.manager, e.id)).status).toBe("error");
    await Bun.sleep(30);
    expect(llm3.calls).toHaveLength(1);
  });

  test("codex round 1: a chapter call with a blank id counts as set; such a chapter survives a restart", async () => {
    const dir = join(root, "sessions");
    const store = new SessionStore<SessionRecord>(dir);
    const llm = createFakeLlm();
    llm.reply({ toolCalls: [{ name: "chapter", args: { title: "Сам" } }], blankIds: true }, { text: ["Answer."] });
    const first = setup(llm, { store });
    const s = await first.manager.create({ cwd: "", chat: true, prompt: "hi", model: "m" });
    await settled(first.manager, s.id);
    await Bun.sleep(30);
    expect(llm.calls).toHaveLength(2);
    const chapters = first.manager.get(s.id)!.chapters!;
    expect(chapters.map((c) => [c.title, c.toolCallId])).toEqual([["Сам", ""]]);
    await first.manager.shutdown();
    const second = setup(createFakeLlm(), { store });
    await second.manager.restore();
    expect(second.manager.get(s.id)!.chapters).toEqual(chapters);
  });

  test("codex round 1: the last question goes with its own answer; the chapter starts at the turn's first message", async () => {
    const llm = createFakeLlm();
    const gate = deferred();
    llm.reply({ gate: gate.promise, text: ["A".repeat(800)] }, { text: ["Second answer."] }, { text: ["NEW: Тема"] });
    const { manager } = setup(llm);
    const s = await manager.create({ cwd: "", chat: true, prompt: "first", model: "m" });
    await llm.waitForCall(1);
    manager.prompt(s.id, "follow-up");
    gate.resolve();
    await settled(manager, s.id);
    await until("the chapter", () => (manager.get(s.id)!.chapters?.length ?? 0) === 1);
    const check = llm.calls.find((_, n) => isCheck(llm, n))!;
    const asked = JSON.stringify(check.messages);
    expect(asked).toContain("follow-up");
    expect(asked).toContain("Second answer.");
    expect(asked).not.toContain("AAAA");
    expect(manager.get(s.id)!.chapters![0]!.userAt).toBe(userTimes(manager, s.id)[0]!);
  });

  test("codex round 1: a model picked during the turn gets no check (it runs from the next turn)", async () => {
    const llm = createFakeLlm();
    const gate = deferred();
    llm.reply({ gate: gate.promise, text: ["Answer."] }, { text: ["NEW: Тема"] });
    const { manager } = setup(llm, { connections: [{ id: "a" }] as never });
    const s = await manager.create({ cwd: "", chat: true, prompt: "hi", model: "m", connectionId: "a" });
    await llm.waitForCall(1);
    const picked = await manager.setModel(s.id, { connectionId: "a", modelId: "other" });
    expect(picked.pending).toBe(true);
    gate.resolve();
    await settled(manager, s.id);
    await Bun.sleep(30);
    expect(manager.get(s.id)!.model.modelId).toBe("other");
    expect(llm.calls).toHaveLength(1);
    expect(manager.get(s.id)!.chapters).toBeUndefined();
  });

  test("a new turn does not wait for the check: it aborts it, and the old answer sets nothing", async () => {
    const llm = createFakeLlm();
    const gate = deferred();
    llm.reply({ text: ["One."] }, { gate: gate.promise, text: ["NEW: Old topic"] });
    const { manager } = setup(llm);
    const s = await manager.create({ cwd: "", chat: true, prompt: "first", model: "m" });
    await settled(manager, s.id);
    await llm.waitForCall(2);
    llm.reply({ text: ["Two."] }, { text: ["NEW: Fresh topic"] });
    manager.prompt(s.id, "second");
    // The new turn's request goes out while the check still hangs.
    await llm.waitForCall(3);
    expect(isCheck(llm, 2)).toBe(false);
    gate.resolve();
    await settled(manager, s.id);
    await until("the second check", () => (manager.get(s.id)!.chapters?.length ?? 0) > 0);
    await Bun.sleep(20);
    const second = userTimes(manager, s.id)[1]!;
    expect(manager.get(s.id)!.chapters).toEqual([{ n: 1, title: "Fresh topic", at: expect.any(Number), toolCallId: `user:${second}`, nth: 0, userAt: second }]);
  });

  test("the chapter survives a restart; one whose message is gone is dropped", async () => {
    const dir = join(root, "sessions");
    const store = new SessionStore<SessionRecord>(dir);
    const llm = createFakeLlm();
    llm.reply({ text: ["Answer."] }, { text: ["NEW: Тема"] });
    const first = setup(llm, { store });
    const s = await first.manager.create({ cwd: "", chat: true, prompt: "hi", model: "m" });
    await settled(first.manager, s.id);
    await until("the chapter", () => (first.manager.get(s.id)!.chapters?.length ?? 0) === 1);
    const chapter = first.manager.get(s.id)!.chapters![0]!;
    await first.manager.shutdown();

    const file = join(dir, `${s.id}.json`);
    const rec = JSON.parse(await readFile(file, "utf8")) as SessionRecord;
    expect(rec.chapters).toEqual([chapter]);
    const second = setup(createFakeLlm(), { store });
    await second.manager.restore();
    expect(second.manager.get(s.id)!.chapters).toEqual([chapter]);
    await second.manager.shutdown();

    rec.chapters = [{ ...chapter, userAt: chapter.userAt! + 1 }, { ...chapter, title: "Вторая" }, { ...chapter, userAt: "x" } as never];
    await writeFile(file, JSON.stringify(rec));
    const third = setup(createFakeLlm(), { store });
    await third.manager.restore();
    expect(third.manager.get(s.id)!.chapters).toEqual([{ ...chapter, title: "Вторая", n: 1 }]);
  });
});

describe("parts", () => {
  test("parseChapterCheck: `NEW: <title>` as `chapter` keeps it; everything else is null", () => {
    expect(parseChapterCheck("NEW: Средние века")).toBe("Средние века");
    expect(parseChapterCheck("new:  Python   decorators.\n")).toBe("Python decorators");
    expect(parseChapterCheck("<think>hmm</think>\n**NEW: «Trip budget»**")).toBe("Trip budget");
    expect(parseChapterCheck("SAME")).toBeNull();
    expect(parseChapterCheck("")).toBeNull();
    expect(parseChapterCheck("NEW: ")).toBeNull();
    expect(parseChapterCheck("I think NEW: X")).toBeNull();
    expect(parseChapterCheck(`NEW: ${"x".repeat(61)}`)).toBeNull();
    expect(parseChapterCheck("NEW: one two three four five six seven eight nine")).toBeNull();
    // Two decisions are not one (codex round 1).
    expect(parseChapterCheck("NEW: Trip budget\nSAME")).toBeNull();
    // Marks inside a title stay (codex round 2).
    expect(parseChapterCheck("NEW: Python __init__")).toBe("Python __init__");
    expect(parseChapterCheck("`NEW: Python __init__`")).toBe("Python __init__");
    expect(parseChapterCheck("<think>a\nb</think>\n\nNEW: Trip budget\n")).toBe("Trip budget");
  });

  test("chapterCheckContext cuts a long question and answer", () => {
    const c = chapterCheckContext("A", "q".repeat(5000), "a".repeat(5000));
    expect(c.tools).toBeUndefined();
    expect(c.systemPrompt).toContain("«A»");
    expect(JSON.stringify(c.messages).length).toBeLessThan(2500);
  });

  test("the chat prompt says when to open a chapter and how to name it", () => {
    const text = renderPrompt(loadPromptTemplate(CHAT_PROMPT_PATH), { cwd: "", chat: true });
    const line = text.split("\n").find((l) => l.startsWith("- `chapter`:"))!;
    expect(line).toContain("opens chapter 1");
    expect(line).toContain("a new period, a new subject or a question of another kind opens a new one");
    expect(line).toContain("2-5 words");
    expect(line).toContain("«Средние века»");
    // Not blown up: one line.
    expect(line.length).toBeLessThan(400);
  });

  test("protocol 25 has `Chapter.userAt`", () => {
    expect(PROTOCOL_VERSION).toBeGreaterThanOrEqual(25);
  });
});
