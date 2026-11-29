// Chapters of a session (PANEL-092, DESIGN-SPEC 8.1): the `chapter` tool, the event, saving, restart, protocol.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { localModel } from "./models.ts";
import { renderPrompt, loadPromptTemplate } from "./prompts/index.ts";
import { CHAPTERS_PROTOCOL, compareProtocol, supportsChapters } from "./protocol-compat.ts";
import { PROTOCOL_VERSION, type ChatMessage, type ServerMessage, type SessionStatus } from "./protocol.ts";
import { SessionManager, type SessionManagerOptions, type SessionRecord } from "./sessions.ts";
import { SessionStore } from "./store.ts";
import { createFakeLlm, type FakeLlm } from "./testing/fake-llm.ts";
import { checkChapterTitle, MAX_CHAPTER_TITLE } from "./tools/chapter.ts";

let root: string;
const managers: SessionManager[] = [];

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "gremlin-chapters-")));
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
    ...opts,
  });
  manager.subscribe((m) => events.push(m));
  managers.push(manager);
  return { manager, events };
}

const FINAL: SessionStatus[] = ["done", "error", "stopped"];

async function settled(m: SessionManager, id: string) {
  for (let i = 0; i < 1500; i++) {
    const s = m.get(id);
    if (s && FINAL.includes(s.status)) return s;
    await Bun.sleep(2);
  }
  throw new Error(`timeout: session ${id} settles`);
}

const chapter = (title: unknown) => ({ name: "chapter", args: { title } });

function toolResults(m: SessionManager, id: string): Extract<ChatMessage, { role: "toolResult" }>[] {
  return m.snapshot(id).filter((x): x is Extract<ChatMessage, { role: "toolResult" }> => x.role === "toolResult");
}

describe("chapter", () => {
  test("numbers chapters in order, keeps them on the session and sends each in a `session` event", async () => {
    const llm = createFakeLlm();
    llm.reply({ toolCalls: [chapter("  Reading   the code ")] }, { toolCalls: [chapter("Writing the fix")] }, { text: ["done"] });
    const { manager, events } = setup(llm);
    const s = await manager.create({ cwd: root, inPlace: true, prompt: "go", model: "m" });
    const done = await settled(manager, s.id);
    expect(done.status).toBe("done");
    expect(done.chapters?.map((c) => [c.n, c.title])).toEqual([
      [1, "Reading the code"],
      [2, "Writing the fix"],
    ]);
    // Each chapter points at its call in the transcript.
    const calls = manager
      .snapshot(s.id)
      .flatMap((m) => (m.role === "assistant" ? m.toolCalls : []))
      .filter((c) => c.name === "chapter")
      .map((c) => c.id);
    expect(done.chapters?.map((c) => c.toolCallId)).toEqual(calls);
    expect(typeof done.chapters?.[0]?.at).toBe("number");
    // The first chapter came in an event while the turn still ran.
    const first = events.find((e) => e.t === "session" && e.session.chapters?.length === 1);
    expect(first && first.t === "session" ? first.session.status : null).toBe("running");
    expect(toolResults(manager, s.id).map((r) => r.text)).toEqual(["Chapter 1 started: Reading the code", "Chapter 2 started: Writing the fix"]);
    // The model has the tool and the line in its prompt is in the template.
    expect(llm.calls[0]!.tools?.map((t) => t.name)).toContain("chapter");
  });

  test("a server that reuses call ids: each chapter keeps which reply with that id is its own (`nth`)", async () => {
    const llm = createFakeLlm();
    llm.reply({ toolCalls: [chapter("One")], ids: ["call_0"] }, { toolCalls: [chapter("Two")], ids: ["call_0"] }, { text: ["done"] });
    const { manager } = setup(llm);
    const s = await manager.create({ cwd: root, inPlace: true, prompt: "go", model: "m" });
    const done = await settled(manager, s.id);
    expect(done.chapters?.map((c) => [c.toolCallId, c.nth])).toEqual([
      ["call_0", 0],
      ["call_0", 1],
    ]);
  });

  test("a bad title is an error result for the model; no chapter", async () => {
    const llm = createFakeLlm();
    llm.reply({ toolCalls: [chapter("   ")] }, { toolCalls: [chapter("x".repeat(MAX_CHAPTER_TITLE + 1))] }, { text: ["ok"] });
    const { manager } = setup(llm);
    const s = await manager.create({ cwd: root, inPlace: true, prompt: "go", model: "m" });
    const done = await settled(manager, s.id);
    expect(done.chapters).toBeUndefined();
    const results = toolResults(manager, s.id);
    expect(results.every((r) => r.isError)).toBe(true);
    expect(results[0]!.text).toContain("must not be empty");
    expect(results[1]!.text).toContain(`keep it within ${MAX_CHAPTER_TITLE}`);
  });

  test("checkChapterTitle folds whitespace and counts characters, not UTF-16 units", () => {
    expect(checkChapterTitle(" a \n b ")).toBe("a b");
    expect(checkChapterTitle("🙂".repeat(MAX_CHAPTER_TITLE))).toHaveLength(MAX_CHAPTER_TITLE * 2);
    expect(() => checkChapterTitle(42)).toThrow("must not be empty");
  });

  test("sessions without the tool get no `chapter`", async () => {
    const llm = createFakeLlm();
    llm.reply({ text: ["ok"] });
    const { manager } = setup(llm, { chapterTool: false });
    const s = await manager.create({ cwd: root, inPlace: true, prompt: "go", model: "m" });
    await settled(manager, s.id);
    expect(llm.calls[0]!.tools?.map((t) => t.name) ?? []).not.toContain("chapter");
  });

  test("the system prompt says when to start a chapter, for root and folderless sessions, not for chips", () => {
    const template = loadPromptTemplate();
    expect(renderPrompt(template, { cwd: "/w" })).toContain("- `chapter`: when the stage of your work changes");
    expect(renderPrompt(template, { cwd: "/w", scratch: true })).toContain("- `chapter`:");
    expect(renderPrompt(template, { cwd: "/w", isChip: true })).not.toContain("`chapter`");
  });
});

describe("restart", () => {
  test("chapters come back from the session file; ones whose call is not in the transcript are dropped", async () => {
    const dir = join(root, "sessions");
    const store = new SessionStore<SessionRecord>(dir);
    const llm = createFakeLlm();
    llm.reply({ toolCalls: [chapter("One")] }, { toolCalls: [chapter("Two")] }, { text: ["done"] });
    const first = setup(llm, { store });
    const s = await first.manager.create({ cwd: root, inPlace: true, prompt: "go", model: "m" });
    await settled(first.manager, s.id);
    await first.manager.shutdown();

    const file = join(dir, `${s.id}.json`);
    const rec = JSON.parse(await readFile(file, "utf8")) as SessionRecord;
    expect(rec.chapters?.map((c) => c.title)).toEqual(["One", "Two"]);
    // An edited file: the first chapter's call is gone, plus junk.
    rec.chapters = [{ ...rec.chapters![0]!, toolCallId: "nope" }, rec.chapters![1]!, { n: 9 } as never];
    await writeFile(file, JSON.stringify(rec));

    const second = setup(createFakeLlm(), { store });
    await second.manager.restore();
    expect(second.manager.get(s.id)!.chapters).toEqual([{ ...rec.chapters[1]!, n: 1 }]);
  });
});

describe("protocol", () => {
  test("version 10 keeps chapters; older daemons do not", () => {
    expect(PROTOCOL_VERSION).toBeGreaterThanOrEqual(CHAPTERS_PROTOCOL);
    expect(CHAPTERS_PROTOCOL).toBe(10);
    expect(supportsChapters(compareProtocol(10))).toBe(true);
    expect(supportsChapters(compareProtocol(9))).toBe(false);
    expect(supportsChapters(compareProtocol(undefined))).toBe(false);
    expect(supportsChapters(null)).toBe(false);
  });
});
