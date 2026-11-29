// COMPACT-063: tool results of one step that do not fit the model's window are cut for the model (head, note,
// tail); the transcript keeps them whole, the record keeps the cut, clients hear of it.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { AgentTool, StreamFn } from "@mariozechner/pi-agent-core";
import type { Context, ImageContent, ToolResultMessage } from "@mariozechner/pi-ai";
import { Type } from "typebox";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { estimateMessage, estimateMessages, estimateOverhead, IMAGE_TOKENS } from "./compaction/core.ts";
import { SUMMARY_SYSTEM_PROMPT } from "./compaction/summary.ts";
import { applyCut, planCut, shareBudget, tighterCut } from "./compaction/truncate.ts";
import { localModel } from "./models.ts";
import type { ChatMessage, ServerMessage } from "./protocol.ts";
import { SessionManager, type SessionManagerOptions, type SessionRecord } from "./sessions.ts";
import { SessionStore } from "./store.ts";
import { createFakeLlm, type FakeLlm } from "./testing/fake-llm.ts";

let root: string;
const managers: SessionManager[] = [];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "gremlin-truncate-"));
});

afterEach(async () => {
  for (const m of managers.splice(0)) await m.shutdown();
  await rm(root, { recursive: true, force: true });
});

/** `lines` numbered lines like the read tool's, about 60 characters each; the last one has the code. */
const numbered = (lines: number, tag: string) =>
  Array.from({ length: lines }, (_, i) => `${String(i + 1).padStart(4)}\t${i + 1 === lines ? `CODE ${tag}-${lines}` : `${tag}: measurement ${i + 1}, latency 123 ms, ok`}`).join("\n");

const params = Type.Object({ lines: Type.Integer(), tag: Type.String() });
const dump: AgentTool<typeof params> = {
  name: "dump",
  label: "Dump",
  description: "numbered lines",
  parameters: params,
  execute: async (_id, p) => ({ content: [{ type: "text", text: numbered(p.lines, p.tag) }], details: {} }),
};
/** A tiny PNG as base64. */
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const readParams = Type.Object({ path: Type.String(), lines: Type.Integer() });
/** Like the read tool: numbered lines, tagged with the file's name. */
const read: AgentTool<typeof readParams> = {
  name: "read",
  label: "Read",
  description: "read",
  parameters: readParams,
  execute: async (_id, p) => ({ content: [{ type: "text", text: numbered(p.lines, p.path) }], details: {} }),
};
const shotParams = Type.Object({ count: Type.Integer() });
const shots: AgentTool<typeof shotParams> = {
  name: "shots",
  label: "Shots",
  description: "images",
  parameters: shotParams,
  execute: async (_id, p) => ({
    content: [{ type: "text", text: "screens:" }, ...Array.from({ length: p.count }, (): ImageContent => ({ type: "image", data: PNG, mimeType: "image/png" }))],
    details: {},
  }),
};

function setup(opts: Partial<SessionManagerOptions> & { window?: number } = {}) {
  const main = createFakeLlm();
  const summary = createFakeLlm();
  const streamFn: StreamFn = (model, context, options) =>
    context.systemPrompt === SUMMARY_SYSTEM_PROMPT ? summary.streamFn(model, context, options) : main.streamFn(model, context, options);
  const events: ServerMessage[] = [];
  const manager = new SessionManager({
    streamFn,
    modelFactory: (id) => localModel(id, opts.window ?? 8000, "http://llm.test/v1"),
    toolsFactory: () => [dump, shots, read],
    taskTools: false,
    ...opts,
  });
  managers.push(manager);
  manager.subscribe((m) => events.push(m));
  return { manager, main, summary, events };
}

function settled(m: SessionManager, id: string): Promise<string> {
  return new Promise((resolve) => {
    const check = () => {
      const s = m.get(id);
      if (s && ["done", "error", "stopped"].includes(s.status)) {
        off();
        resolve(s.status);
      }
    };
    const off = m.subscribe((msg) => {
      if (msg.t === "session" && msg.session.id === id) queueMicrotask(check);
    });
    check();
  });
}

const create = (m: SessionManager, prompt: string) => m.create({ cwd: root, prompt, model: "m", inPlace: true, permissionMode: "bypass" });
const textOf = (m: Context["messages"][number]): string =>
  typeof m.content === "string" ? m.content : m.content.map((c) => ("text" in c ? c.text : "")).join("");
/** Estimated tokens of a request as the daemon counts it. */
const requestTokens = (c: Context) => estimateOverhead(c.systemPrompt ?? "", c.tools ?? []) + estimateMessages(c.messages);
const results = (c: Context) => c.messages.filter((m): m is ToolResultMessage => m.role === "toolResult");
const cutEvents = (events: ServerMessage[]) => events.filter((e): e is Extract<ServerMessage, { t: "toolResultTruncated" }> => e.t === "toolResultTruncated");
const resultsOf = (snap: ChatMessage[]) => snap.filter((m): m is Extract<ChatMessage, { role: "toolResult" }> => m.role === "toolResult");

describe("cut plan", () => {
  test("budgets: results within the share stay whole, the larger ones share the rest", () => {
    expect(shareBudget([100, 5000, 3000], 2000)).toEqual([undefined, 950, 950]);
    expect(shareBudget([100, 200], 1000)).toEqual([undefined, undefined]);
    // No room at all: each large one still gets the least a cut result takes.
    expect(shareBudget([5000, 5000], -100)).toEqual([96, 96]);
  });

  test("a result within its budget is not cut; a larger one keeps its head and tail, the read note names the file lines", () => {
    const text = numbered(400, "A");
    const m: ToolResultMessage = { role: "toolResult", toolCallId: "c1", toolName: "read", content: [{ type: "text", text }], isError: false, timestamp: 1 };
    expect(planCut(m, 2, 100_000, 1, 32768, 5)).toBeUndefined();
    const rec = planCut(m, 2, 1500, 1, 32768, 5)!;
    expect(rec).toMatchObject({ index: 2, toolCallId: "c1", totalChars: text.length, removedImages: 0, window: 32768, timestamp: 5 });
    expect(rec.head + rec.tail + rec.removedChars).toBe(text.length);
    const cut = applyCut(m, rec, { path: "notes1.md" });
    const out = textOf(cut);
    expect(out.startsWith("   1\tA: measurement 1")).toBe(true);
    expect(out.endsWith("CODE A-400")).toBe(true);
    const first = Number(/\n\s*(\d+)\t[^\n]*\n\n\[\.\.\./.exec(out)![1]) + 1;
    expect(out).toContain(`${rec.removedLines} line(s), ${rec.removedChars} characters of this tool result were cut here`);
    expect(out).toContain(`File lines ${first}-${first + rec.removedLines - 1} are not shown. Read them with the read tool in parts: path="notes1.md" offset=${first} limit=200`);
    // About the budget: the kept text and the note (estimate 4 characters a token here).
    expect(out.length / 4).toBeLessThan(1500 * 1.1);
    // Whole lines on both sides of the note.
    expect(out).toMatch(/ok\n\n\[\.\.\. /);
    expect(out).toMatch(/\]\n\s*\d+\t/);
    // The message itself is not changed.
    expect(textOf(m)).toBe(text);
  });

  test("an image costs the same scaled tokens in the fitter's budget and in the cut (astra round 2)", () => {
    const img: ImageContent = { type: "image", data: PNG, mimeType: "image/png" };
    const m: ToolResultMessage = { role: "toolResult", toolCallId: "c1", toolName: "shots", content: [{ type: "text", text: "screens:" }, img, img, img, img], isError: false, timestamp: 1 };
    // At 2 server tokens an estimated token the four images take 8000: a 5000 budget keeps two.
    expect(planCut(m, 0, 5000, 2, 32768, 1)).toMatchObject({ images: 2, removedImages: 2 });
  });

  test("the kept head and tail fit the budget by their own text, not the whole result's density (astra round 1)", () => {
    // Cyrillic at both ends, a long ASCII middle: the average density would keep far too much Cyrillic.
    const text = `${"ж".repeat(12_000)}\n${"a".repeat(40_000)}\n${"ж".repeat(8_000)}`;
    const m: ToolResultMessage = { role: "toolResult", toolCallId: "c1", toolName: "dump", content: [{ type: "text", text }], isError: false, timestamp: 1 };
    const rec = planCut(m, 0, 7000, 1, 32768, 1)!;
    expect(estimateMessage(applyCut(m, rec))).toBeLessThanOrEqual(7000);
    expect(rec.head).toBeGreaterThan(0);
    expect(rec.tail).toBeGreaterThan(0);
  });

  test("a cut again is only ever further: what an earlier cut left out does not come back", () => {
    const img: ImageContent = { type: "image", data: PNG, mimeType: "image/png" };
    const m: ToolResultMessage = { role: "toolResult", toolCallId: "c1", toolName: "shots", content: [{ type: "text", text: numbered(400, "A") }, img, img, img], isError: false, timestamp: 1 };
    const prev = { ...planCut(m, 0, 3000, 1, 8000, 1)!, images: 0, removedImages: 3 };
    const next = planCut(m, 0, 2000, 1, 8000, 2)!;
    expect(next.images).toBeGreaterThan(0);
    const t = tighterCut(m, prev, next)!;
    expect(t).toMatchObject({ images: 0, removedImages: 3, head: Math.min(prev.head, next.head), tail: Math.min(prev.tail, next.tail) });
    expect(t.removedChars).toBe(t.totalChars - t.head - t.tail);
    expect(tighterCut(m, t, prev)).toBeUndefined();
  });

  test("images are never cut in the middle: whole ones while they fit, the others replaced by a note", () => {
    const img: ImageContent = { type: "image", data: PNG, mimeType: "image/png" };
    const m: ToolResultMessage = { role: "toolResult", toolCallId: "c1", toolName: "shots", content: [{ type: "text", text: "x".repeat(400) }, img, img, img, img], isError: false, timestamp: 1 };
    const rec = planCut(m, 0, 2.5 * IMAGE_TOKENS, 1, 8000, 1)!;
    // The short text stays whole, images get the rest of the budget: two fit, two are left out.
    expect(rec).toMatchObject({ images: 2, removedImages: 2, removedChars: 0 });
    const cut = applyCut(m, rec);
    const imgs = cut.content.filter((c) => c.type === "image");
    expect(imgs).toEqual([img, img]);
    expect(textOf(cut)).toContain("2 image(s) of this result left out");
    // A long text leaves images at most half of the budget.
    const long: ToolResultMessage = { ...m, content: [{ type: "text", text: "y".repeat(40_000) }, img, img, img, img] };
    expect(planCut(long, 0, 2.5 * IMAGE_TOKENS, 1, 8000, 1)).toMatchObject({ images: 1, removedImages: 3 });
    // No room even for one: the image goes whole, as a note.
    const none = applyCut(m, planCut(m, 0, 300, 1, 8000, 1)!);
    expect(none.content.some((c) => c.type === "image")).toBe(false);
    expect(textOf(none)).toContain("4 image(s) of this result left out");
  });
});

describe("cut in a session", () => {
  test("one result past the window: the request fits, the transcript keeps it whole and says it was cut", async () => {
    const { manager, main, events } = setup();
    main.reply({ toolCalls: [{ name: "dump", args: { lines: 1000, tag: "A" } }] }, { text: ["A-1000"] });
    const s = await create(manager, "dump it");
    expect(await settled(manager, s.id)).toBe("done");
    const sent = main.calls[1]!;
    // Within the window less the reply's room (an eighth of it here).
    expect(requestTokens(sent)).toBeLessThanOrEqual(8000 - 1000);
    const [r] = results(sent);
    expect(textOf(r!)).toContain("of this tool result were cut here");
    expect(textOf(r!)).toContain("CODE A-1000");
    const full = numbered(1000, "A");
    const [res] = resultsOf(manager.snapshot(s.id));
    expect(res!.text).toBe(full);
    expect(res!.truncated).toMatchObject({ totalChars: full.length, removedImages: 0, window: 8000 });
    expect(res!.truncated!.removedChars).toBeGreaterThan(full.length / 4);
    expect(cutEvents(events)).toEqual([{ t: "toolResultTruncated", id: s.id, toolCallId: r!.toolCallId, resultIndex: 0, truncation: res!.truncated! }]);
  });

  test("several results: the large ones are cut, a small one goes whole", async () => {
    const { manager, main, events } = setup();
    main.reply(
      {
        toolCalls: [
          { name: "dump", args: { lines: 900, tag: "A" } },
          { name: "dump", args: { lines: 5, tag: "S" } },
          { name: "dump", args: { lines: 700, tag: "B" } },
        ],
      },
      { text: ["done"] },
    );
    const s = await create(manager, "dump three");
    expect(await settled(manager, s.id)).toBe("done");
    const sent = main.calls[1]!;
    expect(requestTokens(sent)).toBeLessThanOrEqual(7000);
    const [a, small, b] = results(sent);
    expect(textOf(small!)).toBe(numbered(5, "S"));
    expect(textOf(a!)).toContain("were cut here");
    expect(textOf(b!)).toContain("were cut here");
    // Equal shares: the cut results come out about the same size.
    expect(Math.abs(textOf(a!).length - textOf(b!).length)).toBeLessThan(400);
    expect(cutEvents(events).map((e) => e.resultIndex)).toEqual([0, 2]);
    const snap = resultsOf(manager.snapshot(s.id));
    expect(snap.map((m) => m.truncated !== undefined)).toEqual([true, false, true]);
  });

  test("results within the window are not touched", async () => {
    const { manager, main, events } = setup();
    main.reply({ toolCalls: [{ name: "dump", args: { lines: 40, tag: "A" } }] }, { text: ["ok"] });
    const s = await create(manager, "dump a little");
    await settled(manager, s.id);
    expect(textOf(results(main.calls[1]!)[0]!)).toBe(numbered(40, "A"));
    expect(cutEvents(events)).toEqual([]);
    expect(resultsOf(manager.snapshot(s.id))[0]!.truncated).toBeUndefined();
  });

  test("images of a step past the window: whole ones the model still gets, the rest as a note", async () => {
    const { manager, main } = setup();
    main.reply({ toolCalls: [{ name: "shots", args: { count: 12 } }] }, { text: ["ok"] });
    const s = await create(manager, "screens");
    await settled(manager, s.id);
    const [r] = results(main.calls[1]!);
    const imgs = r!.content.filter((c) => c.type === "image");
    expect(imgs.length).toBeGreaterThan(0);
    expect(imgs.length).toBeLessThan(12);
    for (const i of imgs) expect(i).toEqual({ type: "image", data: PNG, mimeType: "image/png" });
    expect(textOf(r!)).toContain(`${12 - imgs.length} image(s) of this result left out`);
    expect(resultsOf(manager.snapshot(s.id))[0]!.truncated).toMatchObject({ removedImages: 12 - imgs.length });
    expect(resultsOf(manager.snapshot(s.id))[0]!.text).toBe("screens:");
  });

  test("an overflow the estimate did not see: compaction cannot help, the step is cut and the request repeated", async () => {
    const { manager, main, events } = setup({ window: 100_000 });
    main.reply(
      { toolCalls: [{ name: "dump", args: { lines: 500, tag: "A" } }] },
      { error: "400 tokens to keep from the initial prompt is greater than the context length" },
      { text: ["A-500"] },
    );
    const s = await create(manager, "dump it");
    expect(await settled(manager, s.id)).toBe("done");
    expect(main.calls).toHaveLength(3);
    expect(textOf(results(main.calls[1]!)[0]!)).toBe(numbered(500, "A"));
    expect(textOf(results(main.calls[2]!)[0]!)).toContain("were cut here");
    expect(events.filter((e) => e.t === "compactionEnd").map((e) => (e as { error?: { code: string } }).error?.code)).toEqual(["nothing_to_compact"]);
    expect(cutEvents(events)).toHaveLength(1);
    expect(manager.get(s.id)!.recap).toBe("A-500");
  });

  test("an automatic compaction that finds nothing to remove ends before the cut of the same step, no message between (POLISH-069)", async () => {
    const { manager, main, events } = setup();
    main.reply({ toolCalls: [{ name: "dump", args: { lines: 1000, tag: "A" } }] }, { text: ["A-1000"] });
    const s = await create(manager, "dump it");
    expect(await settled(manager, s.id)).toBe("done");
    // The client drops the failure line when the cut follows it with no message of the session between.
    const tail = events.filter((e) => (e.t === "compactionEnd" || e.t === "toolResultTruncated" || e.t === "message") && e.id === s.id).map((e) => e.t);
    const at = tail.indexOf("compactionEnd");
    expect(at).toBeGreaterThan(-1);
    expect(events.find((e) => e.t === "compactionEnd")).toMatchObject({ trigger: "auto", error: { code: "nothing_to_compact" } });
    expect(tail.slice(at, at + 2)).toEqual(["compactionEnd", "toolResultTruncated"]);
  });

  test("after an overflow a compaction that makes room keeps the fresh result whole (astra round 1)", async () => {
    const { manager, main, summary, events } = setup({ window: 100_000 });
    main.reply({ text: ["First answer."] });
    const s = await create(manager, `first task\n${"Some context for the task. ".repeat(400)}`);
    await settled(manager, s.id);
    main.reply(
      { toolCalls: [{ name: "dump", args: { lines: 200, tag: "A" } }] },
      { error: "400 tokens to keep from the initial prompt is greater than the context length" },
      { text: ["A-200"] },
    );
    summary.reply({ text: ["SUMMARY."] });
    manager.prompt(s.id, "dump it");
    expect(await settled(manager, s.id)).toBe("done");
    expect(main.calls).toHaveLength(4);
    expect(textOf(main.calls[3]!.messages[0]!)).toContain("[Context summary]");
    expect(textOf(results(main.calls[3]!)[0]!)).toBe(numbered(200, "A"));
    expect(cutEvents(events)).toEqual([]);
  });

  test("a batch that does not fit even cut to its notes is not sent: the turn ends with context_overflow (astra round 1)", async () => {
    const { manager, main, events } = setup();
    main.reply({ toolCalls: Array.from({ length: 120 }, (_, i) => ({ name: "dump", args: { lines: 200, tag: `T${i}` } })) }, { text: ["never"] });
    const s = await create(manager, "dump all");
    expect(await settled(manager, s.id)).toBe("error");
    expect(manager.get(s.id)!.error).toMatchObject({ code: "context_overflow" });
    // Only the first request went out.
    expect(main.calls).toHaveLength(1);
    expect(cutEvents(events).length).toBeGreaterThan(0);
  });

  test("repeated call ids in one reply: each cut read result names its own file (astra round 1)", async () => {
    const { manager, main } = setup();
    main.reply(
      { blankIds: true, toolCalls: [{ name: "read", args: { path: "one.md", lines: 900 } }, { name: "read", args: { path: "two.md", lines: 900 } }] },
      { text: ["ok"] },
    );
    const s = await create(manager, "read both");
    await settled(manager, s.id);
    const [a, b] = results(main.calls[1]!);
    expect(textOf(a!)).toContain('path="one.md"');
    expect(textOf(b!)).toContain('path="two.md"');
  });

  test("with fitResults off (the benchmark's none baseline) nothing is cut", async () => {
    const { manager, main, events } = setup({ fitResults: false });
    main.reply({ toolCalls: [{ name: "dump", args: { lines: 1000, tag: "A" } }] }, { text: ["ok"] });
    const s = await create(manager, "dump it");
    await settled(manager, s.id);
    expect(textOf(results(main.calls[1]!)[0]!)).toBe(numbered(1000, "A"));
    expect(cutEvents(events)).toEqual([]);
  });

  test("a summary that keeps a fresh result past the window: the result is cut and the request goes out (astra round 2)", async () => {
    const { manager, main, summary, events } = setup();
    main.reply({ text: ["First answer."] });
    const s = await create(manager, `first task\n${"Some context for the task. ".repeat(150)}`);
    await settled(manager, s.id);
    main.reply({ toolCalls: [{ name: "dump", args: { lines: 1000, tag: "A" } }] }, { text: ["A-1000"] });
    summary.reply({ text: ["SUMMARY."] });
    manager.prompt(s.id, "dump it");
    expect(await settled(manager, s.id)).toBe("done");
    // The summary ran and kept the batch; then the batch was cut, and the request went out.
    expect(events.some((e) => e.t === "compactionEnd" && e.compaction)).toBe(true);
    const sent = main.calls.at(-1)!;
    expect(textOf(sent.messages[0]!)).toContain("[Context summary]");
    expect(textOf(results(sent)[0]!)).toContain("were cut here");
    expect(requestTokens(sent)).toBeLessThanOrEqual(8000);
    expect(manager.get(s.id)!.recap).toBe("A-1000");
  });

  test("the cut is saved: after a restart the model gets the same cut version and the transcript still marks it", async () => {
    const store = new SessionStore<SessionRecord>(join(root, "sessions"));
    const first = setup({ store });
    first.main.reply({ toolCalls: [{ name: "dump", args: { lines: 1000, tag: "A" } }] }, { text: ["A-1000"] });
    const s = await create(first.manager, "dump it");
    await settled(first.manager, s.id);
    const before = textOf(results(first.main.calls[1]!)[0]!);
    await first.manager.shutdown();
    managers.splice(managers.indexOf(first.manager), 1);
    const saved = JSON.parse(await readFile(join(root, "sessions", `${s.id}.json`), "utf8")) as SessionRecord;
    expect(saved.truncations).toHaveLength(1);
    expect(saved.truncations![0]).toMatchObject({ index: 2, toolCallId: expect.any(String) });
    // The transcript on disk has the whole result.
    expect(textOf(saved.messages[2] as ToolResultMessage)).toBe(numbered(1000, "A"));

    const second = setup({ store, window: 100_000 });
    await second.manager.restore();
    expect(resultsOf(second.manager.snapshot(s.id))[0]!.truncated).toEqual(resultsOf(first.manager.snapshot(s.id))[0]!.truncated);
    second.main.reply({ text: ["again"] });
    second.manager.prompt(s.id, "and again");
    await settled(second.manager, s.id);
    expect(textOf(results(second.main.calls[0]!)[0]!)).toBe(before);
  });

  test("a compaction after the cut keeps the result as a reference into the transcript, cut", async () => {
    const store = new SessionStore<SessionRecord>(join(root, "sessions"));
    const { manager, main, summary } = setup({ store });
    main.reply({ toolCalls: [{ name: "dump", args: { lines: 1000, tag: "A" } }] }, { text: ["A-1000"] });
    const s = await create(manager, "dump it " + "context ".repeat(300));
    await settled(manager, s.id);
    summary.reply({ text: ["SUMMARY."] });
    await manager.compact(s.id);
    const saved = JSON.parse(await readFile(join(root, "sessions", `${s.id}.json`), "utf8")) as SessionRecord;
    const view = saved.compactions!.at(-1)!.view!;
    expect(view.some((v) => "message" in v && v.message.role === "toolResult")).toBe(false);
    main.reply({ text: ["ok"] });
    manager.prompt(s.id, "next");
    await settled(manager, s.id);
    const last = main.calls.at(-1)!;
    const r = results(last)[0];
    if (r) expect(textOf(r)).toContain("were cut here");
  });
});
