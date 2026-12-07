// Context compaction (M6): the summary method, the threshold, `compact`, the overflow retry, the record
// in the session file, failures. The LLM is a fake `streamFn`: summary requests go to their own script.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { AgentMessage, AgentTool, StreamFn } from "@mariozechner/pi-agent-core";
import { createAssistantMessageEventStream, type Context } from "@mariozechner/pi-ai";
import { Type } from "typebox";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeView, estimateMessage, estimateOverhead, estimateText, measureFill, modelView, pairsIntact, restoreCompactions, type CompactionRecord } from "./compaction/core.ts";
import { CompactionSettingsStore } from "./compaction/settings.ts";
import { SUMMARY_SYSTEM_PROMPT, charsPerToken, createSummaryMethod, pickBoundary, summaryTokens } from "./compaction/summary.ts";
import { DaemonError } from "./errors.ts";
import { gitOk } from "./git.ts";
import { localModel } from "./models.ts";
import type { ChatMessage, ServerMessage } from "./protocol.ts";
import { startServer, type DaemonServer } from "./server.ts";
import { SessionManager, type SessionManagerOptions, type SessionRecord } from "./sessions.ts";
import { SessionStore } from "./store.ts";
import { createFakeLlm, deferred, type FakeLlm, type FakeReply } from "./testing/fake-llm.ts";
import { TEST_TOKEN, TestClient } from "./testing/ws-client.ts";

let root: string;
const managers: SessionManager[] = [];
const servers: DaemonServer[] = [];
const clients: TestClient[] = [];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "gremlin-compaction-"));
});

afterEach(async () => {
  for (const c of clients.splice(0)) c.close();
  for (const s of servers.splice(0)) await s.stop();
  for (const m of managers.splice(0)) await m.shutdown();
  await rm(root, { recursive: true, force: true });
});

/** The session's model and the summaries: two scripts, told apart by the summary's system prompt. */
function llms(): { main: FakeLlm; summary: FakeLlm; streamFn: StreamFn } {
  const main = createFakeLlm();
  const summary = createFakeLlm();
  const streamFn: StreamFn = (model, context, options) =>
    context.systemPrompt === SUMMARY_SYSTEM_PROMPT ? summary.streamFn(model, context, options) : main.streamFn(model, context, options);
  return { main, summary, streamFn };
}

const echoParams = Type.Object({ text: Type.String() });
const echo: AgentTool<typeof echoParams> = {
  name: "echo",
  label: "Echo",
  description: "echo text",
  parameters: echoParams,
  execute: async (_id, params) => ({ content: [{ type: "text", text: `echo: ${params.text}` }], details: {} }),
};
/**
 * Takes long arguments and answers "ok": a long history whose tool results are small, so it stays long in the
 * model's view (results of a step past the window are cut, COMPACT-063; calls are not).
 */
const sink: AgentTool<typeof echoParams> = {
  name: "sink",
  label: "Sink",
  description: "store text",
  parameters: echoParams,
  execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
};

function setup(opts: Partial<SessionManagerOptions> & { window?: number } = {}) {
  const { main, summary, streamFn } = llms();
  const events: ServerMessage[] = [];
  const manager = new SessionManager({
    streamFn,
    modelFactory: (id) => localModel(id, opts.window ?? 2000, "http://llm.test/v1"),
    toolsFactory: () => [echo, sink],
    taskTools: false,
    questionTool: false,
    chapterTool: false,
    planTool: false,
    chipProposalTool: false,
    turnSummaryTool: false, drawingTools: false, devServerTool: false,
    roleSwitchTool: false,
    ...opts,
  });
  managers.push(manager);
  manager.subscribe((m) => events.push(m));
  return { manager, main, summary, events };
}

/** Resolves when the session is idle with one of `statuses`. */
function settled(m: SessionManager, id: string, statuses: string[] = ["done", "error", "stopped"]): Promise<string> {
  return new Promise((resolve) => {
    const check = () => {
      const s = m.get(id);
      if (s && statuses.includes(s.status)) {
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

/** Long enough that a summary of it is smaller than it (a compaction that saves nothing is refused). */
const PAD = `\n${"Some context for the task. ".repeat(60)}`;
const create = (m: SessionManager, prompt: string) => m.create({ cwd: root, prompt: prompt + PAD, model: "m", inPlace: true, permissionMode: "bypass" });

/** A reply that says its request took `input` tokens. */
const big = (text: string, input: number, extra: Partial<FakeReply> = {}): FakeReply => ({ text: [text], usage: { input, output: 10 }, ...extra });

const textOf = (m: Context["messages"][number]): string =>
  typeof m.content === "string" ? m.content : m.content.map((c) => ("text" in c ? c.text : "")).join("");

const compactionsOf = (events: ServerMessage[]) => events.filter((e) => e.t === "compactionStart" || e.t === "compactionEnd");

describe("summary method", () => {
  const user = (text: string): AgentMessage => ({ role: "user", content: text, timestamp: 1 });
  const call = (id: string): AgentMessage =>
    ({
      role: "assistant",
      content: [{ type: "toolCall", id, name: "echo", arguments: { text: "x".repeat(400) } }],
      stopReason: "toolUse",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      api: "openai-completions",
      provider: "local",
      model: "m",
      timestamp: 1,
    }) as AgentMessage;
  const result = (id: string): AgentMessage => ({ role: "toolResult", toolCallId: id, toolName: "echo", content: [{ type: "text", text: "y".repeat(400) }], isError: false, timestamp: 1 });
  const estimate = (list: readonly AgentMessage[]) => list.length * 100;

  test("the boundary is never between a tool call and its result, and at least one message stays", () => {
    const messages = [user("a"), call("1"), result("1"), call("2"), result("2"), user("b")];
    for (let keep = 0; keep < 800; keep += 50) {
      const cut = pickBoundary(messages, estimate, keep);
      expect(cut).toBeGreaterThan(0);
      expect(cut).toBeLessThan(messages.length);
      expect(messages[cut]!.role).not.toBe("toolResult");
    }
    // The earliest place whose tail fits: 300 tokens keep the last three messages.
    expect(pickBoundary(messages, estimate, 300)).toBe(3);
    // Nothing fits: the latest place. Not after call 2: its result was never answered by the model (the turn
    // ended there, then "b" came), so it stays with its call (astra round 2, COMPACT-063).
    expect(pickBoundary(messages, estimate, 0)).toBe(3);
    // A batch the model has not seen, with a steering message after it: the boundary stays before its call
    // (astra round 2, COMPACT-063).
    const steered = [user("a"), call("1"), result("1"), user("b"), call("2"), result("2"), result("2"), user("steer")];
    for (let keep = 0; keep < 900; keep += 50) expect(pickBoundary(steered, estimate, keep)).toBeLessThanOrEqual(4);
    // One message: nothing to summarize.
    expect(pickBoundary([user("a")], estimate, 0)).toBe(0);
    expect(pickBoundary([user("a"), result("1")], estimate, 0)).toBe(0);
  });

  test("a single message is nothing_to_compact; a failed summary request is compaction_failed", async () => {
    const method = createSummaryMethod();
    const base = { window: 4000, tokens: 100, estimate: (l: readonly AgentMessage[]) => l.length };
    const never = async () => {
      throw new Error("not called");
    };
    await expect(method.compact({ ...base, messages: [user("a")], complete: never })).rejects.toMatchObject({ code: "nothing_to_compact" });
    const failing = async () => ({ ...(call("x") as object), content: [], stopReason: "error", errorMessage: "boom 500" }) as never;
    const err = await method.compact({ ...base, messages: [user("a"), call("1"), result("1"), user("b")], complete: failing }).catch((e) => e);
    expect(err).toBeInstanceOf(DaemonError);
    expect(err).toMatchObject({ code: "compaction_failed", params: { method: "summary", reason: "llm_error" }, detail: "boom 500" });
  });

  test("a large window: a manual compaction summarizes the older half, not only the first prompt (COMPACT-062)", async () => {
    const method = createSummaryMethod();
    const msgs = [user("go"), call("1"), result("1"), call("2"), result("2"), call("3"), result("3"), user("next")];
    const est = (l: readonly AgentMessage[]) => l.reduce((n, m) => n + Math.ceil(JSON.stringify(m).length / 4), 0);
    let asked = "";
    const complete = async (ctx: Context) => {
      asked = textOf(ctx.messages[0]!);
      return { ...(call("s") as object), content: [{ type: "text", text: "S" }], stopReason: "stop" } as never;
    };
    // 200k window: a quarter of it holds the whole history.
    const out = await method.compact({ window: 200_000, tokens: 4000, estimate: est, messages: msgs, complete });
    expect(asked).toContain("[tool result echo]");
    expect(asked).toContain("[tool call echo]");
    expect(out.messages.length).toBeLessThan(msgs.length);
  });

  test("pairsIntact refuses a result without its call and a call that lost its result", () => {
    const a = user("a");
    const c = call("1");
    const r = result("1");
    const b = user("b");
    expect(pairsIntact([a, c, r, b], [b])).toBe(true);
    expect(pairsIntact([a, c, r, b], [c, r, b])).toBe(true);
    expect(pairsIntact([a, c, r, b], [r, b])).toBe(false);
    expect(pairsIntact([a, c, r, b], [c, b])).toBe(false);
  });

  test("a view is kept as references into the transcript plus its own messages", () => {
    const t = [user("a"), call("1"), result("1"), user("b")];
    const summary = user("summary");
    const items = encodeView([summary, t[3]!], t, undefined);
    expect(items).toEqual([{ message: summary }, { ref: 3 }]);
    const record = { at: 4, view: items } as CompactionRecord;
    const later = [...t, user("c")];
    expect(modelView(later, record)).toEqual([summary, t[3]!, later[4]!]);
    // The next compaction of that view: its messages become references again.
    expect(encodeView([later[4]!], later, record)).toEqual([{ ref: 4 }]);
    expect(encodeView([summary, later[4]!], later, record)).toEqual([{ message: summary }, { ref: 4 }]);
  });

  test("estimates: ASCII at 4 characters per token, other characters at 1.5 (COMPACT-062)", () => {
    expect(estimateText("abcd")).toBe(1);
    expect(estimateText("абв")).toBe(2);
    expect(estimateText("ab абв")).toBe(0.75 + 2);
    expect(estimateText("")).toBe(0);
    // A read of a Russian log (qwen counted 8530 tokens for 15682 such characters; 4 characters a token said 3920).
    const line = (j: number) => `${String(j).padStart(3, "0")}. Модуль 1: замер ${j}, задержка ${(j * 37) % 990} мс, буфер ${j % 64} КБ, статус ok\n`;
    const log = Array.from({ length: 240 }, (_, j) => line(j + 1)).join("");
    const read = { role: "toolResult", toolCallId: "1", toolName: "read", content: [{ type: "text", text: log }], isError: false, timestamp: 1 } as AgentMessage;
    expect(estimateMessage(read)).toBeGreaterThan(log.length / 2.5);
    expect(estimateMessage(read)).toBeGreaterThan(log.length / 4 + 2500);
    // Tool call arguments and the prompt overhead count the same way.
    const call = { role: "assistant", content: [{ type: "toolCall", id: "1", name: "write", arguments: { text: "я".repeat(300) } }], timestamp: 1 } as unknown as AgentMessage;
    expect(estimateMessage(call)).toBeGreaterThanOrEqual(200);
    expect(estimateOverhead("ж".repeat(150), [{ name: "read", description: "abcd".repeat(10) }])).toBe(Math.ceil(100 + estimateText("read" + "abcd".repeat(10) + "{}")));
  });

  test("a batch of Russian tool results after the last reply crosses the threshold (COMPACT-062)", () => {
    const reply = { ...(call("1") as object), usage: { input: 9000, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: 9100 } } as unknown as AgentMessage;
    const text = "Модуль: замер, задержка, буфер, статус. ".repeat(450); // 18000 characters, 3/4 of them Cyrillic
    const results = ["a", "b", "c"].map((id) => ({ role: "toolResult", toolCallId: id, toolName: "read", content: [{ type: "text", text }], isError: false, timestamp: 1 }) as AgentMessage);
    const fill = measureFill([user("read three logs"), reply, ...results], 0, 0).tokens;
    // 9100 counted plus three results of ~9.3k tokens each: past 80% of 32768 (the old estimate, ~4.5k each, stayed under it).
    expect(fill).toBeGreaterThan(0.8 * 32768);
  });

  test("the fill trusts only replies made with the current view", () => {
    const reply = { ...(call("1") as object), content: [{ type: "text", text: "ok" }], usage: { input: 900, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: 1000 } } as unknown as AgentMessage;
    const view = [user("a"), reply, user("b")];
    expect(measureFill(view, 0, 0).tokens).toBeGreaterThanOrEqual(1000);
    // The reply came before the compaction: an estimate of what is there instead.
    expect(measureFill(view, 0, 2, { tokensAfter: 300, tail: 1 }).tokens).toBeLessThan(400);
  });

  test("saved compactions are checked field by field; only the latest keeps its view", () => {
    const good = { id: "a", method: "summary", trigger: "auto", at: 2, tokensBefore: 10, tokensAfter: 5, window: 100, kept: 1, summarized: 1, timestamp: 1, view: [{ ref: 1 }] };
    const restored = restoreCompactions([good, { ...good, id: "b", at: 3 }, { id: "bad" }, { ...good, id: "c", at: 99 }], 3);
    expect(restored.map((r) => r.id)).toEqual(["a", "b"]);
    expect(restored[0]!.view).toBeUndefined();
    expect(restored[1]!.view).toEqual([{ ref: 1 }]);
    expect(restoreCompactions("junk", 3)).toEqual([]);
    // A view with a reference past its point is not used.
    expect(restoreCompactions([{ ...good, view: [{ ref: 5 }] }], 3)[0]!.view).toBeUndefined();
    // Embedded messages: a known role with content in shape (COMPACT-062); otherwise the whole view goes.
    const ok = [{ message: { role: "user", content: "[Context summary] S" } }, { ref: 1 }];
    expect(restoreCompactions([{ ...good, view: ok }], 3)[0]!.view).toEqual(ok as never);
    const fine = { message: { role: "assistant", content: [{ type: "thinking", thinking: "t" }, { type: "text", text: "a" }, { type: "toolCall", id: "1", name: "read", arguments: {} }] } };
    expect(restoreCompactions([{ ...good, view: [fine, { ref: 1 }] }], 3)[0]!.view).toEqual([fine, { ref: 1 }] as never);
    for (const bad of [
      { role: "unknown", content: "x" },
      { role: "user" },
      { role: "assistant", content: "text" },
      { role: "toolResult", content: [{ type: "text", text: "r" }] },
      { role: "user", content: [null] },
      // Blocks without the fields a provider reads (round 2).
      { role: "assistant", content: [{ type: "text" }] },
      { role: "assistant", content: [{ type: "toolCall", id: "1", name: "read" }] },
      { role: "user", content: [{ type: "image", data: "x" }] },
      { role: "user", content: [{ type: "toolCall", id: "1", name: "read", arguments: {} }] },
      { role: "toolResult", toolCallId: "1", content: [{ type: "thinking", thinking: "t" }] },
    ]) {
      expect(restoreCompactions([{ ...good, view: [{ message: bad }, { ref: 1 }] }], 3)[0]!.view).toBeUndefined();
    }
  });

  test("saved Jev stats: every removed call is checked, broken counters drop the stats (COMPACT-062)", () => {
    const good = { id: "a", method: "jev", trigger: "auto", at: 2, tokensBefore: 10, tokensAfter: 5, window: 100, kept: 1, summarized: 0, timestamp: 1 };
    const jev = { calls: 4, kept: 1, resultsDropped: 1, callsDropped: 2, reduction: 60, requests: 1, usage: { input: 10, output: 2 } };
    const item = { tool: "read", action: "call" as const, input: "a.ts" };
    const dropped = [item, null, "x", { tool: 1, action: "call", input: "b" }, { tool: "read", action: "gone", input: "c" }, { tool: "bash", action: "result" }, { ...item, action: "result", extra: true }];
    const [rec] = restoreCompactions([{ ...good, jev: { ...jev, dropped } }], 3);
    expect(rec!.jev).toEqual({ ...jev, dropped: [item, { ...item, action: "result" as const }] });
    // Broken counters or no list: no stats, the record itself stays.
    for (const bad of [{ ...jev, calls: "4", dropped: [] }, { ...jev, reduction: -1, dropped: [] }, { ...jev }, "jev"]) {
      const [r] = restoreCompactions([{ ...good, jev: bad }], 3);
      expect(r!.id).toBe("a");
      expect(r!.jev).toBeUndefined();
    }
    // Broken usage is left out, the rest stays.
    expect(restoreCompactions([{ ...good, jev: { ...jev, usage: { input: "x" }, dropped: [] } }], 3)[0]!.jev).toEqual({ ...jev, usage: undefined, dropped: [] });
  });
});

describe("compaction in a session", () => {
  test("at the threshold: the older turns are summarized before the request, the latest ones go as they are", async () => {
    const { manager, main, summary, events } = setup();
    main.reply(big("First answer.", 1700));
    const s = await create(manager, "first task");
    await settled(manager, s.id);
    expect(summary.calls).toHaveLength(0);

    summary.reply({ text: ["SUMMARY: the user asked for the first task; it was answered."], usage: { input: 300, output: 40 } });
    main.reply({ text: ["Second answer."] });
    manager.prompt(s.id, "second task");
    expect(await settled(manager, s.id)).toBe("done");

    // The summary request had the old turn as text.
    expect(summary.calls).toHaveLength(1);
    const sumReq = textOf(summary.calls[0]!.messages[0]!);
    expect(sumReq).toContain("[user]\nfirst task");
    expect(summary.calls[0]!.tools ?? []).toEqual([]);
    // The model got the summary, then the kept reply and the new prompt.
    const sent = main.calls[1]!.messages;
    expect(textOf(sent[0]!)).toContain("[Context summary]");
    expect(textOf(sent[0]!)).toContain("SUMMARY: the user asked");
    expect(sent.slice(1).map((m) => [m.role, textOf(m)])).toEqual([
      ["assistant", "First answer."],
      ["user", "second task"],
    ]);
    // Clients: start and end with the numbers, then the transcript entry; the full history stays.
    const [start, end] = compactionsOf(events) as [Extract<ServerMessage, { t: "compactionStart" }>, Extract<ServerMessage, { t: "compactionEnd" }>];
    expect(start).toMatchObject({ t: "compactionStart", id: s.id, trigger: "auto", method: "summary", window: 2000 });
    expect(start.tokensBefore).toBeGreaterThanOrEqual(1600);
    expect(end.compaction).toMatchObject({ method: "summary", trigger: "auto", kept: 2, summarized: 1, summary: "SUMMARY: the user asked for the first task; it was answered." });
    expect(end.compaction!.tokensAfter).toBeLessThan(end.compaction!.tokensBefore);
    expect(end.error).toBeUndefined();
    expect(events).toContainEqual({ t: "message", id: s.id, message: { role: "compaction", compaction: end.compaction!, timestamp: end.compaction!.at } });
    expect(manager.snapshot(s.id).map((m) => m.role)).toEqual(["user", "assistant", "user", "compaction", "assistant"]);
    // The summary's tokens count with the session's.
    expect(manager.get(s.id)!.usage!.input).toBe(1700 + 300);
    expect(manager.get(s.id)!.compacting).toBeUndefined();
  });

  test("below the threshold nothing is compacted", async () => {
    const { manager, main, summary, events } = setup();
    main.reply(big("First answer.", 1000));
    const s = await create(manager, "first task");
    await settled(manager, s.id);
    manager.prompt(s.id, "second task");
    await settled(manager, s.id);
    expect(summary.calls).toHaveLength(0);
    expect(compactionsOf(events)).toEqual([]);
    expect(main.calls[1]!.messages.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
  });

  test("the threshold comes from the settings each time", async () => {
    let threshold = 95;
    const { manager, main, summary } = setup({ compactionThreshold: () => threshold });
    main.reply(big("First answer.", 1700));
    const s = await create(manager, "first task");
    await settled(manager, s.id);
    manager.prompt(s.id, "second task");
    await settled(manager, s.id);
    expect(summary.calls).toHaveLength(0);
    threshold = 50;
    manager.prompt(s.id, "third task");
    await settled(manager, s.id);
    expect(summary.calls).toHaveLength(1);
  });

  test("mid-turn: a compaction between tool calls keeps every call with its result, and the turn goes on", async () => {
    const { manager, main, summary, events } = setup();
    // Calls and results of ~300 tokens each: the latest pair alone is over the 500 tokens kept verbatim.
    const long = (word: string) => `${word} ${"x".repeat(1200)}`;
    main.reply(
      { toolCalls: [{ name: "echo", args: { text: long("one") } }], usage: { input: 600, output: 10 } },
      { toolCalls: [{ name: "echo", args: { text: long("two") } }], usage: { input: 1700, output: 10 } },
      { text: ["All done."] },
    );
    summary.reply({ text: ["SUMMARY of the first call."] });
    const s = await create(manager, "call echo twice");
    expect(await settled(manager, s.id)).toBe("done");
    // One compaction; the small window takes its summary in more than one request.
    expect(compactionsOf(events)).toHaveLength(2);
    expect(summary.calls.length).toBeGreaterThanOrEqual(1);
    const end = events.find((e): e is Extract<ServerMessage, { t: "compactionEnd" }> => e.t === "compactionEnd")!;
    expect(end.trigger).toBe("auto");
    // The last request: the summary, then the second call and its result, unbroken.
    const sent = main.calls[2]!.messages;
    expect(textOf(sent[0]!)).toContain("[Context summary]");
    const roles = sent.map((m) => m.role);
    for (let i = 0; i < sent.length; i++) {
      const m = sent[i]!;
      if (m.role !== "toolResult") continue;
      let j = i - 1;
      while (sent[j]!.role === "toolResult") j--;
      const owner = sent[j]!;
      expect(owner.role).toBe("assistant");
      expect(owner.role === "assistant" && owner.content.some((c) => c.type === "toolCall" && c.id === m.toolCallId)).toBe(true);
    }
    // The summary, the request the turn carries out (verbatim), then the second call and its result.
    expect(roles).toEqual(["user", "user", "assistant", "toolResult"]);
    expect(textOf(sent[1]!)).toBe("call echo twice" + PAD);
    // The transcript keeps all of it, the bar where it happened (before the last request).
    expect(manager.snapshot(s.id).map((m) => m.role)).toEqual(["user", "assistant", "toolResult", "assistant", "toolResult", "compaction", "assistant"]);
  });

  test("an overflow from the server: compact and repeat the request once; the failed reply is not kept", async () => {
    const { manager, main, summary, events } = setup({ window: 100_000 });
    main.reply({ text: ["First answer."] });
    const s = await create(manager, "first task");
    await settled(manager, s.id);
    main.reply({ error: "400 tokens to keep from the initial prompt is greater than the context length" }, { text: ["Second answer."] });
    summary.reply({ text: ["SUMMARY."] });
    manager.prompt(s.id, "second task");
    expect(await settled(manager, s.id)).toBe("done");
    expect(main.calls).toHaveLength(3);
    expect(textOf(main.calls[2]!.messages[0]!)).toContain("[Context summary]");
    expect(compactionsOf(events).map((e) => [e.t, e.trigger])).toEqual([
      ["compactionStart", "overflow"],
      ["compactionEnd", "overflow"],
    ]);
    const snap = manager.snapshot(s.id);
    expect(snap.map((m) => m.role)).toEqual(["user", "assistant", "user", "compaction", "assistant"]);
    expect(snap.some((m) => m.role === "assistant" && m.error)).toBe(false);
    expect(manager.get(s.id)!.recap).toBe("Second answer.");
  });

  test("a reply cut at length with no output and a full window is an overflow too (COMPACT-062)", async () => {
    const { manager, main, summary, events } = setup({ window: 100_000 });
    main.reply({ text: ["First answer."] });
    const s = await create(manager, "first task");
    await settled(manager, s.id);
    main.reply({ length: true, usage: { input: 100_000, output: 0 } }, { text: ["Second answer."] });
    summary.reply({ text: ["SUMMARY."] });
    manager.prompt(s.id, "second task");
    expect(await settled(manager, s.id)).toBe("done");
    expect(main.calls).toHaveLength(3);
    expect(compactionsOf(events).map((e) => [e.t, e.trigger])).toEqual([
      ["compactionStart", "overflow"],
      ["compactionEnd", "overflow"],
    ]);
    expect(manager.snapshot(s.id).map((m) => m.role)).toEqual(["user", "assistant", "user", "compaction", "assistant"]);
    // A length stop that is not full (the reply's own limit) goes through as it is.
    main.reply({ text: ["Long"], length: true, usage: { input: 5000, output: 4000 } });
    manager.prompt(s.id, "third task");
    await settled(manager, s.id);
    expect(compactionsOf(events)).toHaveLength(2);
  });

  test("a cut reply after an empty text block is an overflow too (astra round 2, COMPACT-063)", async () => {
    let cutOnce = true;
    const { manager, main, summary, events } = setup({
      window: 100_000,
      streamFn: (model, context, options) => {
        if (context.systemPrompt === SUMMARY_SYSTEM_PROMPT) return summary.streamFn(model, context, options);
        if (cutOnce && main.calls.length === 1) {
          cutOnce = false;
          const stream = createAssistantMessageEventStream();
          const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
          const msg = { role: "assistant" as const, content: [{ type: "text" as const, text: "" }], api: model.api, provider: model.provider, model: model.id, usage: { ...zero, input: 100_000 }, stopReason: "length" as const, timestamp: Date.now() };
          queueMicrotask(() => {
            stream.push({ type: "start", partial: msg });
            stream.push({ type: "text_start", contentIndex: 0, partial: msg });
            stream.push({ type: "text_delta", contentIndex: 0, delta: "", partial: msg });
            stream.push({ type: "text_end", contentIndex: 0, content: "", partial: msg });
            stream.push({ type: "done", reason: "length", message: msg });
            stream.end(msg);
          });
          return stream;
        }
        return main.streamFn(model, context, options);
      },
    });
    main.reply({ text: ["First answer."] });
    const s = await create(manager, "first task");
    await settled(manager, s.id);
    main.reply({ text: ["Second answer."] });
    summary.reply({ text: ["SUMMARY."] });
    manager.prompt(s.id, "second task");
    expect(await settled(manager, s.id)).toBe("done");
    expect(compactionsOf(events).map((e) => [e.t, e.trigger])).toEqual([
      ["compactionStart", "overflow"],
      ["compactionEnd", "overflow"],
    ]);
    expect(manager.get(s.id)!.recap).toBe("Second answer.");
  });

  test("a cut reply again after the retry, or with no compaction, ends the turn with context_overflow (COMPACT-062)", async () => {
    const { manager, main, summary } = setup({ window: 100_000 });
    main.reply({ text: ["First answer."] });
    const s = await create(manager, "first task");
    await settled(manager, s.id);
    main.reply({ length: true, usage: { input: 100_000, output: 0 } }, { length: true, usage: { input: 100_000, output: 0 } });
    summary.reply({ text: ["SUMMARY."] });
    manager.prompt(s.id, "second task");
    expect(await settled(manager, s.id)).toBe("error");
    expect(manager.get(s.id)!.error).toMatchObject({ code: "context_overflow" });
    // The compaction fails: the cut reply is still an overflow, not an empty «done».
    main.reply({ length: true, usage: { input: 100_000, output: 0 } }, { length: true, usage: { input: 100_000, output: 0 } });
    // Every summary request fails (an automatic one may come first: the failed reply counted a full window).
    summary.reply({ error: "500 boom" }, { error: "500 boom" }, { error: "500 boom" });
    manager.prompt(s.id, "third task");
    expect(await settled(manager, s.id)).toBe("error");
    expect(manager.get(s.id)!.error).toMatchObject({ code: "context_overflow" });
  });

  test("the reply an overflow retry replaced still counts its tokens (COMPACT-062)", async () => {
    const { manager, main, summary } = setup({ window: 100_000 });
    main.reply({ text: ["First answer."], usage: { input: 10, output: 1 } });
    const s = await create(manager, "first task");
    await settled(manager, s.id);
    main.reply({ length: true, usage: { input: 100_000, output: 0 } }, { text: ["Second answer."], usage: { input: 20, output: 2 } });
    summary.reply({ text: ["SUMMARY."], usage: { input: 30, output: 3 } });
    manager.prompt(s.id, "second task");
    expect(await settled(manager, s.id)).toBe("done");
    expect(manager.get(s.id)!.usage).toMatchObject({ input: 100_060, output: 6 });
  });

  test("a key from the manager's options is kept out of summaries and errors too (COMPACT-062)", async () => {
    const key = "sk-opt-k55";
    const { manager, main, summary } = setup({ apiKey: key });
    main.reply(big("First answer.", 1700));
    const s = await create(manager, "first task");
    await settled(manager, s.id);
    summary.reply({ text: [`SUMMARY with ${key}.`] });
    main.reply({ text: ["Second answer."] });
    manager.prompt(s.id, "second task");
    await settled(manager, s.id);
    expect(JSON.stringify(main.calls[1]!.messages)).not.toContain(key);
    expect(JSON.stringify(manager.snapshot(s.id))).not.toContain(key);
    main.reply({ text: ["Third."] });
    manager.prompt(s.id, "third" + PAD);
    await settled(manager, s.id);
    summary.reply({ error: `401 bad key ${key}` });
    const err = await manager.compact(s.id).catch((e) => e);
    expect(err.detail).toContain("[api key]");
    expect(err.detail).not.toContain(key);
  });

  test("an overflow again after the retry ends the turn with context_overflow", async () => {
    const { manager, main, summary } = setup({ window: 100_000 });
    main.reply({ text: ["First answer."] });
    const s = await create(manager, "first task");
    await settled(manager, s.id);
    const overflow = "This model's maximum context length is 8192 tokens. However, you requested about 9000 tokens";
    main.reply({ error: overflow }, { error: overflow });
    summary.reply({ text: ["SUMMARY."] });
    manager.prompt(s.id, "second task");
    expect(await settled(manager, s.id)).toBe("error");
    expect(main.calls).toHaveLength(3);
    expect(manager.get(s.id)!.error).toEqual({ code: "context_overflow", detail: overflow });
  });

  test("a failed summary: the error by code, the context as it was, the turn goes on", async () => {
    const { manager, main, summary, events } = setup();
    main.reply(big("First answer.", 1700));
    const s = await create(manager, "first task");
    await settled(manager, s.id);
    summary.reply({ error: "500 internal server error" });
    main.reply({ text: ["Second answer."] });
    manager.prompt(s.id, "second task");
    expect(await settled(manager, s.id)).toBe("done");
    const end = events.find((e): e is Extract<ServerMessage, { t: "compactionEnd" }> => e.t === "compactionEnd")!;
    expect(end).toMatchObject({ trigger: "auto", method: "summary", error: { code: "compaction_failed", params: { method: "summary", reason: "llm_error" }, detail: "500 internal server error" } });
    expect(end.compaction).toBeUndefined();
    expect(main.calls[1]!.messages.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
    expect(manager.snapshot(s.id).some((m) => m.role === "compaction")).toBe(false);
    expect(manager.get(s.id)!.compacting).toBeUndefined();
  });

  test("a summary with no text is asked once more, told to answer at once; twice is compaction_failed (empty_summary)", async () => {
    const { manager, main, summary } = setup({ window: 100_000 });
    main.reply({ text: ["First answer."] });
    const s = await create(manager, "first task");
    await settled(manager, s.id);
    summary.reply({ thinking: ["long reasoning"] }, { text: ["SUMMARY on the second try."] });
    expect((await manager.compact(s.id)).summary).toBe("SUMMARY on the second try.");
    expect(textOf(summary.calls[0]!.messages[0]!)).not.toContain("right away");
    expect(textOf(summary.calls[1]!.messages[0]!)).toContain("Answer with the summary text right away");
    summary.reply({ text: ["<think>hmm</think>   "] }, { thinking: ["still thinking"] });
    await expect(manager.compact(s.id)).rejects.toMatchObject({ code: "compaction_failed", params: { reason: "empty_summary" }, detail: "stopReason stop, 14 characters of reasoning, 0 characters of text" });
  });

  test("the summary request gets the replies' reasoning and the middle of long tool results", async () => {
    const { manager, main, summary } = setup({ window: 100_000, compactionMethod: () => createSummaryMethod({ keepShare: 0 }) });
    const file = `${"filler line\n".repeat(400)}THE FACT IN THE MIDDLE\n${"filler line\n".repeat(400)}`;
    main.reply({ thinking: ["I found the key: cobalt."], toolCalls: [{ name: "echo", args: { text: file } }] }, { text: ["Done."] });
    const s = await create(manager, "find the fact");
    await settled(manager, s.id);
    summary.reply({ text: ["SUMMARY."] });
    await manager.compact(s.id);
    const req = textOf(summary.calls[0]!.messages[0]!);
    expect(req).toContain("[reasoning] I found the key: cobalt.");
    expect(req).toContain("THE FACT IN THE MIDDLE");
  });
});

describe("review fixes", () => {
  test("a summary that would not make the context smaller is refused (no_gain); the view stays", async () => {
    const { manager, main, summary } = setup({ window: 100_000 });
    main.reply({ text: ["First answer."] });
    const s = await manager.create({ cwd: root, prompt: "short", model: "m", inPlace: true, permissionMode: "bypass" });
    await settled(manager, s.id);
    summary.reply({ text: ["A summary much longer than the short prompt it would replace. ".repeat(5)] });
    await expect(manager.compact(s.id)).rejects.toMatchObject({ code: "compaction_failed", params: { reason: "no_gain" } });
    expect(manager.snapshot(s.id).some((m) => m.role === "compaction")).toBe(false);
  });

  test("a stop of a queued session rejects its pending compact", async () => {
    const { manager, main } = setup({ window: 100_000, maxConcurrent: 1 });
    main.reply({ hang: true });
    const a = await create(manager, "task a");
    await main.waitForCall(1);
    const b = await create(manager, "task b");
    expect(manager.get(b.id)!.status).toBe("queued");
    const compacted = manager.compact(b.id);
    manager.abort(b.id);
    await expect(compacted).rejects.toMatchObject({ code: "aborted" });
    manager.abort(a.id);
  });

  test("compact is answered only once the record is saved", async () => {
    const store = new SessionStore<SessionRecord>(join(root, "sessions"));
    const { manager, main, summary } = setup({ window: 100_000, store });
    main.reply({ text: ["First answer."] });
    const s = await create(manager, "first task");
    await settled(manager, s.id);
    store.save = async () => {
      throw new Error("disk full");
    };
    summary.reply({ text: ["SUMMARY."] });
    await expect(manager.compact(s.id)).rejects.toMatchObject({ code: "save_failed", params: { id: s.id }, detail: "disk full" });
  });

  test("the summary's reply length stays within the model's own ceiling", async () => {
    const { manager, main, summary } = setup({ modelFactory: (id) => ({ ...localModel(id, 100_000, "http://llm.test/v1"), maxTokens: 777 }) });
    let asked = 0;
    const seen = summary.streamFn;
    summary.streamFn = (model, context, options) => {
      asked = options?.maxTokens ?? 0;
      return seen(model, context, options);
    };
    main.reply({ text: ["First answer."] });
    const s = await create(manager, "first task");
    await settled(manager, s.id);
    summary.reply({ text: ["SUMMARY."] });
    await manager.compact(s.id);
    expect(asked).toBe(777);
  });

  test("a long transcript goes in several summary requests, each within the window with the summary so far", async () => {
    const window = 8000;
    // No automatic compaction in this turn (far above 100%): only the `compact` below.
    // The turn runs with a large window (its results are not cut, COMPACT-063); the compaction with the small one.
    const model = localModel("m", 1_000_000, "http://llm.test/v1");
    const { manager, main, summary } = setup({ window, modelFactory: () => model, compactionMethod: () => createSummaryMethod({ keepShare: 0 }), compactionThreshold: () => 10_000 });
    const chunk = (c: string) => c.repeat(6000);
    main.reply(
      { toolCalls: [{ name: "echo", args: { text: chunk("a") } }] },
      { toolCalls: [{ name: "echo", args: { text: chunk("b") } }] },
      { toolCalls: [{ name: "echo", args: { text: chunk("c") } }] },
      { text: ["Done."] },
    );
    const s = await create(manager, "big task");
    await settled(manager, s.id);
    model.contextWindow = window;
    const rolling = "R".repeat(3000);
    summary.reply({ text: [rolling] }, { text: [rolling] }, { text: [rolling] }, { text: ["FINAL"] });
    await manager.compact(s.id).catch(() => {});
    expect(summary.calls.length).toBeGreaterThan(1);
    for (const c of summary.calls) {
      // Characters of the request plus the reply's room, in tokens at 3 characters each, within the window.
      const chars = textOf(c.messages[0]!).length + SUMMARY_SYSTEM_PROMPT.length;
      expect(chars / 3 + 2000).toBeLessThanOrEqual(window);
    }
    expect(textOf(summary.calls[1]!.messages[0]!)).toContain(rolling);
  });

  test("a Russian transcript: each summary request fits the window at 1.5 characters a token (COMPACT-062)", async () => {
    const window = 8000;
    // The turn runs with a large window (its results are not cut, COMPACT-063); the compaction with the small one.
    const model = localModel("m", 1_000_000, "http://llm.test/v1");
    const { manager, main, summary } = setup({ window, modelFactory: () => model, compactionMethod: () => createSummaryMethod({ keepShare: 0 }), compactionThreshold: () => 10_000 });
    const chunk = (c: string) => `замер ${c}: задержка, буфер, статус. `.repeat(200);
    main.reply(
      { toolCalls: [{ name: "echo", args: { text: chunk("а") } }] },
      { toolCalls: [{ name: "echo", args: { text: chunk("б") } }] },
      { toolCalls: [{ name: "echo", args: { text: chunk("в") } }] },
      { text: ["Готово."] },
    );
    const s = await create(manager, "большая задача");
    await settled(manager, s.id);
    model.contextWindow = window;
    const rolling = "сводка ".repeat(150);
    summary.reply({ text: [rolling] }, { text: [rolling] }, { text: [rolling] }, { text: [rolling] }, { text: ["ИТОГ"] });
    await manager.compact(s.id).catch(() => {});
    // At 3 characters a token one request would take all of it (about 21k characters, over 8k tokens).
    expect(summary.calls.length).toBeGreaterThan(1);
    for (const c of summary.calls) {
      const text = textOf(c.messages[0]!) + SUMMARY_SYSTEM_PROMPT;
      expect(text.length / charsPerToken(text) + 2000).toBeLessThanOrEqual(window);
      // Mostly Cyrillic: close to 1.5 characters a token, never counted at 3.
      expect(charsPerToken(text)).toBeLessThan(2.2);
    }
  });

  test("each summary request is measured by its own text: Russian after a long ASCII log still fits (COMPACT-062)", async () => {
    const window = 8000;
    // The turn runs with a large window (its results are not cut, COMPACT-063); the compaction with the small one.
    const model = localModel("m", 1_000_000, "http://llm.test/v1");
    const { manager, main, summary } = setup({ window, modelFactory: () => model, compactionMethod: () => createSummaryMethod({ keepShare: 0 }), compactionThreshold: () => 10_000 });
    // A huge ASCII result (cut in the request anyway) and then Russian messages: one density for all would be ASCII's.
    main.reply(
      { toolCalls: [{ name: "echo", args: { text: "a".repeat(60_000) } }] },
      { toolCalls: [{ name: "echo", args: { text: "журнал замеров: задержка, буфер. ".repeat(250) } }] },
      { toolCalls: [{ name: "echo", args: { text: "вторая часть журнала: статус. ".repeat(250) } }] },
      { text: ["Готово."] },
    );
    const s = await create(manager, "разбор");
    await settled(manager, s.id);
    model.contextWindow = window;
    summary.reply(...Array.from({ length: 8 }, () => ({ text: ["сводка"] })));
    await manager.compact(s.id).catch(() => {});
    expect(summary.calls.length).toBeGreaterThan(1);
    for (const c of summary.calls) expect(summaryTokens(textOf(c.messages[0]!) + SUMMARY_SYSTEM_PROMPT) + 2000).toBeLessThanOrEqual(window);
  });

  test("a user message longer than a summary request is split across requests, its middle kept (COMPACT-062)", async () => {
    const window = 8000;
    const { manager, main, summary } = setup({ window, compactionMethod: () => createSummaryMethod({ keepShare: 0 }), compactionThreshold: () => 10_000 });
    main.reply({ text: ["Понял."] }, { text: ["Ок."] });
    const spec = `${"Требование общее. ".repeat(600)}ВАЖНО: ключ в поле tz_offset.${" Ещё требование. ".repeat(600)}`;
    const s = await manager.create({ cwd: root, prompt: spec, model: "m", inPlace: true, permissionMode: "bypass" });
    await settled(manager, s.id);
    manager.prompt(s.id, "дальше" + PAD);
    await settled(manager, s.id);
    summary.reply(...Array.from({ length: 10 }, () => ({ text: ["сводка"] })));
    await manager.compact(s.id).catch(() => {});
    const asked = summary.calls.map((c) => textOf(c.messages[0]!));
    expect(asked.length).toBeGreaterThan(1);
    expect(asked.some((t) => t.includes("ВАЖНО: ключ в поле tz_offset."))).toBe(true);
    expect(asked.some((t) => t.includes("[user, continued]"))).toBe(true);
    for (const t of asked) expect(summaryTokens(t + SUMMARY_SYSTEM_PROMPT) + 2000).toBeLessThanOrEqual(window);
  });

  test("a split or cut entry is measured by the part sent: Russian first, ASCII after (COMPACT-062)", async () => {
    const window = 8000;
    const { manager, main, summary } = setup({ window, compactionMethod: () => createSummaryMethod({ keepShare: 0 }), compactionThreshold: () => 10_000 });
    main.reply({ toolCalls: [{ name: "echo", args: { text: "ж".repeat(14_000) + "a".repeat(90_000) } }] }, { text: ["Ок."] }, { text: ["Ок."] });
    const spec = "ж".repeat(14_000) + "a".repeat(90_000);
    const s = await manager.create({ cwd: root, prompt: spec, model: "m", inPlace: true, permissionMode: "bypass" });
    await settled(manager, s.id);
    manager.prompt(s.id, "дальше" + PAD);
    await settled(manager, s.id);
    summary.reply(...Array.from({ length: 40 }, () => ({ text: ["сводка"] })));
    await manager.compact(s.id).catch(() => {});
    expect(summary.calls.length).toBeGreaterThan(1);
    for (const c of summary.calls) expect(summaryTokens(textOf(c.messages[0]!) + SUMMARY_SYSTEM_PROMPT) + 2000).toBeLessThanOrEqual(window);
  });

  test("a summary cut at the length limit is asked once more; cut twice is compaction_failed (summary_cut)", async () => {
    const { manager, main, summary } = setup({ window: 100_000 });
    main.reply({ text: ["First answer."] });
    const s = await create(manager, "first task");
    await settled(manager, s.id);
    const plain = summary.streamFn;
    const cutReply = (text: string): StreamFn => (model, context, options) => {
      const st = plain(model, context, options);
      const out = (async () => {
        const res = await st;
        return res;
      })();
      return out.then((stream) => {
        const orig = stream.result.bind(stream);
        stream.result = async () => ({ ...(await orig()), stopReason: "length" as const, content: [{ type: "text" as const, text }] });
        return stream;
      });
    };
    let n = 0;
    summary.streamFn = (model, context, options) => (n++ < 2 ? cutReply("half a summ")(model, context, options) : plain(model, context, options));
    summary.reply({ text: ["x"] }, { text: ["x"] });
    await expect(manager.compact(s.id)).rejects.toMatchObject({ code: "compaction_failed", params: { reason: "summary_cut" } });
    expect(n).toBe(2);
  });

  test("the fill counts tools added since the last counted reply", () => {
    const reply = {
      role: "assistant",
      content: [{ type: "text", text: "ok" }],
      usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 110 },
      stopReason: "stop",
      timestamp: 1,
    } as unknown as AgentMessage;
    // The counted reply says 110, but the tools now take 5000 by themselves.
    expect(measureFill([reply], 5000, 0).tokens).toBeGreaterThanOrEqual(5000);
  });
});

describe("review fixes, round 2", () => {
  test("a window with no room for a summary request is compaction_failed (window_too_small)", async () => {
    const { manager, main, summary } = setup({ window: 1000, compactionThreshold: () => 10_000 });
    main.reply({ text: ["First answer."] });
    const s = await create(manager, "first task");
    await settled(manager, s.id);
    await expect(manager.compact(s.id)).rejects.toMatchObject({ code: "compaction_failed", params: { reason: "window_too_small" } });
    expect(summary.calls).toHaveLength(0);
  });

  test("after nothing_to_compact the turn tries again once its history grew", async () => {
    const { manager, main, events } = setup();
    main.reply({ toolCalls: [{ name: "echo", args: { text: "one" } }] }, { text: ["Done."] });
    const s = await manager.create({ cwd: root, prompt: "huge ".repeat(1400), model: "m", inPlace: true, permissionMode: "bypass" });
    await settled(manager, s.id);
    const starts = events.filter((e) => e.t === "compactionStart");
    expect(starts.length).toBe(2);
    const ends = events.filter((e): e is Extract<ServerMessage, { t: "compactionEnd" }> => e.t === "compactionEnd");
    expect(ends[0]!.error).toMatchObject({ code: "nothing_to_compact" });
  });

  test("a fresh tool batch past the threshold (nothing to remove yet) is tried again once the history grew (COMPACT-062)", async () => {
    const { manager, main, summary, events } = setup();
    // The batch alone takes the context past 80%: the summary would keep the request and the batch, no gain.
    main.reply({ toolCalls: [{ name: "sink", args: { text: "x".repeat(6000) } }] }, { toolCalls: [{ name: "sink", args: { text: "small" } }] }, { text: ["Done."] });
    summary.reply({ text: ["S2: the big echo was read."] });
    const atStart: number[] = [];
    manager.subscribe((m) => {
      if (m.t === "compactionStart") atStart.push(summary.calls.length);
    });
    const s = await create(manager, "read it all");
    expect(await settled(manager, s.id)).toBe("done");
    const ends = events.filter((e): e is Extract<ServerMessage, { t: "compactionEnd" }> => e.t === "compactionEnd");
    // Nothing to remove yet: no summary request for it (astra round 2), tried again later.
    expect(ends[0]!.error).toMatchObject({ code: "nothing_to_compact" });
    // The first try made no summary request: the second compaction started with none made yet.
    expect(atStart).toEqual([0, 0]);
    // Before: a failure here stopped every later automatic compaction of the run.
    expect(ends.length).toBeGreaterThanOrEqual(2);
    expect(ends.at(-1)!.compaction).toMatchObject({ trigger: "auto", method: "summary" });
  });

  test("other failures still wait for the next run, not every request", async () => {
    const { manager, main, summary, events } = setup();
    main.reply({ toolCalls: [{ name: "sink", args: { text: "x".repeat(6000) } }] }, { toolCalls: [{ name: "sink", args: { text: "small" } }] }, { text: ["Done."] });
    summary.reply({ error: "500 boom" }, { error: "500 boom" });
    const s = await create(manager, "read it all");
    expect(await settled(manager, s.id)).toBe("done");
    const ends = events.filter((e): e is Extract<ServerMessage, { t: "compactionEnd" }> => e.t === "compactionEnd");
    // The first try had nothing to remove (no request); the failed summary then is not tried again in the run.
    expect(ends.map((e) => [e.error?.code, e.error?.params?.reason])).toEqual([
      ["nothing_to_compact", undefined],
      ["compaction_failed", "llm_error"],
    ]);
  });

  test("the summary in the saved view has no connection key either (COMPACT-062)", async () => {
    const key = "sk-live-k77";
    const { manager, main, summary } = setup({ prepareRun: async () => ({ model: localModel("m", 2000, "http://llm.test/v1"), apiKey: key }) });
    main.reply(big("First answer.", 1700));
    const s = await create(manager, "first task");
    await settled(manager, s.id);
    summary.reply({ text: [`SUMMARY: the user pasted ${key} once.`] });
    main.reply({ text: ["Second answer."] });
    manager.prompt(s.id, "second task");
    await settled(manager, s.id);
    // What the model got, what is saved, what clients see: never the key.
    expect(textOf(main.calls[1]!.messages[0]!)).toContain("SUMMARY: the user pasted [api key] once.");
    expect(JSON.stringify(main.calls[1]!.messages)).not.toContain(key);
    const rec = (manager as unknown as { sessions: Map<string, { compactions: CompactionRecord[] }> }).sessions.get(s.id)!.compactions[0]!;
    expect(rec.summary).toBe("SUMMARY: the user pasted [api key] once.");
    expect(JSON.stringify(rec.view)).not.toContain(key);
    expect(JSON.stringify(rec.view)).toContain("[api key]");
  });

  test("an idle compaction waiting for the connection's slot shows as compacting and stops (COMPACT-062)", async () => {
    const { manager, main } = setup({ maxConcurrent: 1, window: 100_000 });
    main.reply({ text: ["First answer."] });
    const a = await create(manager, "first task");
    await settled(manager, a.id);
    // Another session holds the only slot.
    const gate = deferred();
    main.reply({ text: ["Busy."], gate: gate.promise });
    const b = await create(manager, "busy task");
    await main.waitForCall(2);
    const compact = manager.compact(a.id).catch((e) => e);
    await Promise.resolve();
    expect(manager.get(a.id)!.compacting).toMatchObject({ trigger: "manual", method: "summary" });
    manager.abort(a.id);
    expect(await compact).toMatchObject({ code: "aborted" });
    expect(manager.get(a.id)!.compacting).toBeUndefined();
    gate.resolve();
    await settled(manager, b.id);
  });

  test("a stream that ends with its result but no done event still ends the reply", async () => {
    const streamFn: StreamFn = (model) => {
      const stream = createAssistantMessageEventStream();
      const message = {
        role: "assistant" as const,
        content: [{ type: "text" as const, text: "Quiet end." }],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: "stop" as const,
        timestamp: Date.now(),
      };
      queueMicrotask(() => {
        stream.push({ type: "start", partial: message });
        stream.end(message);
      });
      return stream;
    };
    const { manager } = setup({ streamFn, window: 100_000 });
    const s = await create(manager, "a task");
    expect(await settled(manager, s.id)).toBe("done");
    expect(manager.get(s.id)!.recap).toBe("Quiet end.");
  });

  test("deleting a queued session rejects its pending compact", async () => {
    const { manager, main } = setup({ window: 100_000, maxConcurrent: 1 });
    main.reply({ hang: true });
    const a = await create(manager, "task a");
    await main.waitForCall(1);
    const b = await create(manager, "task b");
    const compacted = manager.compact(b.id);
    await manager.delete(b.id);
    await expect(compacted).rejects.toMatchObject({ code: "aborted" });
    manager.abort(a.id);
  });

  test("a server with its own settings store gives the manager its threshold", async () => {
    const { manager, main, summary } = setup();
    const server = startServer({ manager, port: 0, probeModels: async () => ({ online: true, models: [] }), llmUrl: "http://llm.test/v1", token: TEST_TOKEN });
    servers.push(server);
    const c = await TestClient.connect(server.url);
    clients.push(c);
    c.send({ t: "hello", token: TEST_TOKEN });
    await c.waitFor("init");
    main.reply(big("First answer.", 1100));
    const s = await create(manager, "first task");
    await settled(manager, s.id);
    c.send({ t: "compaction.settings", reqId: "s1", changes: { threshold: 50 } });
    await c.waitFor("compactionSettings", (m) => m.reqId === "s1");
    summary.reply({ text: ["SUMMARY at 50%."] });
    manager.prompt(s.id, "second task");
    await settled(manager, s.id);
    expect(summary.calls.length).toBeGreaterThanOrEqual(1);
  });
});

describe("compact command", () => {
  test("an idle session compacts at once and keeps its status; the next turn gets the summary", async () => {
    const { manager, main, summary, events } = setup({ window: 100_000 });
    main.reply({ text: ["First answer."] });
    const s = await create(manager, "first task");
    await settled(manager, s.id);
    summary.reply({ text: ["SUMMARY by hand."] });
    const statuses: string[] = [];
    manager.subscribe((m) => {
      if (m.t === "session" && m.session.id === s.id) statuses.push(m.session.status);
    });
    const info = await manager.compact(s.id);
    expect(info).toMatchObject({ trigger: "manual", method: "summary", summary: "SUMMARY by hand.", kept: 1, summarized: 1 });
    expect(new Set(statuses)).toEqual(new Set(["done"]));
    expect(compactionsOf(events).map((e) => e.trigger)).toEqual(["manual", "manual"]);
    main.reply({ text: ["Second answer."] });
    manager.prompt(s.id, "second task");
    await settled(manager, s.id);
    expect(textOf(main.calls[1]!.messages[0]!)).toContain("SUMMARY by hand.");
    expect(main.calls[1]!.messages.slice(1).map((m) => textOf(m))).toEqual(["First answer.", "second task"]);
  });

  test("a second compaction summarizes the first summary with what came after", async () => {
    // Keeps only the latest place verbatim, so each compaction summarizes all it can.
    const { manager, main, summary } = setup({ window: 100_000, compactionMethod: () => createSummaryMethod({ keepShare: 0 }) });
    main.reply({ text: ["A1"] });
    const s = await create(manager, "task 1");
    await settled(manager, s.id);
    summary.reply({ text: ["S1"] }, { text: ["S2"] });
    await manager.compact(s.id);
    main.reply({ text: ["A2"] });
    manager.prompt(s.id, "task 2");
    await settled(manager, s.id);
    await manager.compact(s.id);
    const req = textOf(summary.calls[1]!.messages[0]!);
    expect(req).toContain("[earlier summary]");
    expect(req).toContain("S1");
    expect(req).toContain("[user]\ntask 2");
    main.reply({ text: ["A3"] });
    manager.prompt(s.id, "task 3");
    await settled(manager, s.id);
    const sent = main.calls[2]!.messages.map((m) => textOf(m));
    expect(sent[0]).toContain("S2");
    expect(sent.slice(1)).toEqual(["A2", "task 3"]);
    expect(manager.snapshot(s.id).map((m) => m.role)).toEqual(["user", "assistant", "compaction", "user", "assistant", "compaction", "user", "assistant"]);
  });

  test("a running session compacts before its next request; the request it carries out stays verbatim", async () => {
    const { manager, main, summary } = setup({ window: 100_000, compactionMethod: () => createSummaryMethod({ keepShare: 0 }) });
    const gate = deferred();
    main.reply(
      { toolCalls: [{ name: "echo", args: { text: `one ${"x".repeat(2000)}` } }] },
      { toolCalls: [{ name: "echo", args: { text: "two" } }], gate: gate.promise },
      { text: ["Done."] },
    );
    summary.reply({ text: ["SUMMARY mid-turn."] });
    const s = await create(manager, "a task");
    await main.waitForCall(2);
    const compacted = manager.compact(s.id);
    gate.resolve();
    const info = await compacted;
    expect(info.trigger).toBe("manual");
    expect(await settled(manager, s.id)).toBe("done");
    const sent = main.calls[2]!.messages;
    expect(textOf(sent[0]!)).toContain("SUMMARY mid-turn.");
    expect(sent.map((m) => m.role)).toEqual(["user", "user", "assistant", "toolResult"]);
    expect(textOf(sent[1]!)).toBe("a task" + PAD);
  });

  test("a turn that ends without another request compacts right after it", async () => {
    const { manager, main, summary } = setup({ window: 100_000 });
    const gate = deferred();
    main.reply({ text: ["Only answer."], gate: gate.promise });
    summary.reply({ text: ["SUMMARY after the turn."] });
    const s = await create(manager, "a task");
    await main.waitForCall(1);
    const compacted = manager.compact(s.id);
    gate.resolve();
    expect((await compacted).summary).toBe("SUMMARY after the turn.");
    expect(manager.get(s.id)!.status).toBe("done");
  });

  test("a stop rejects a pending compact with aborted", async () => {
    const { manager, main } = setup({ window: 100_000 });
    main.reply({ hang: true });
    const s = await create(manager, "a task");
    await main.waitForCall(1);
    const compacted = manager.compact(s.id);
    manager.abort(s.id);
    await expect(compacted).rejects.toMatchObject({ code: "aborted" });
  });

  test("a stop during an idle compaction ends it with aborted; the status stays", async () => {
    const { manager, main, summary, events } = setup({ window: 100_000 });
    main.reply({ text: ["First answer."] });
    const s = await create(manager, "first task");
    await settled(manager, s.id);
    summary.reply({ hang: true });
    const compacted = manager.compact(s.id);
    await summary.waitForCall(1);
    expect(manager.get(s.id)!.compacting).toMatchObject({ trigger: "manual", method: "summary" });
    manager.abort(s.id);
    await expect(compacted).rejects.toMatchObject({ code: "aborted" });
    expect(manager.get(s.id)!.status).toBe("done");
    expect(manager.get(s.id)!.compacting).toBeUndefined();
    expect(events.at(-1)).toMatchObject({ t: "compactionEnd", error: { code: "aborted" } });
  });

  test("an idle compaction waits for a run slot of its connection", async () => {
    const { manager, main, summary } = setup({ window: 100_000, maxConcurrent: 1 });
    main.reply({ text: ["A"] });
    const a = await create(manager, "task a");
    await settled(manager, a.id);
    const gate = deferred();
    main.reply({ text: ["B"], gate: gate.promise });
    const b = await create(manager, "task b");
    await main.waitForCall(2);
    summary.reply({ text: ["SUMMARY a."] });
    const compacted = manager.compact(a.id);
    await new Promise((r) => setTimeout(r, 20));
    expect(summary.calls).toHaveLength(0);
    // POLISH-069: it says it waits for the slot.
    expect(manager.get(a.id)!.compacting).toMatchObject({ trigger: "manual", queued: true });
    gate.resolve();
    await settled(manager, b.id);
    expect((await compacted).summary).toBe("SUMMARY a.");
  });

  test("a manual compaction that waits for the slot is queued until it gets one, then starts anew (POLISH-069)", async () => {
    const { manager, main, summary, events } = setup({ window: 100_000, maxConcurrent: 1 });
    main.reply({ text: ["A"] });
    const a = await create(manager, "task a");
    await settled(manager, a.id);
    // A free slot: never queued.
    summary.reply({ text: ["SUMMARY one."] });
    const seen = events.length;
    await manager.compact(a.id);
    const free = events.slice(seen).flatMap((e) => (e.t === "session" && e.session.id === a.id && e.session.compacting ? [e.session.compacting] : []));
    expect(free.length).toBeGreaterThan(0);
    expect(free.every((c) => c.queued === undefined)).toBe(true);

    main.reply({ text: ["more"] });
    manager.prompt(a.id, "more work" + "x".repeat(400));
    await settled(manager, a.id);
    const gate = deferred();
    main.reply({ text: ["B"], gate: gate.promise });
    const b = await create(manager, "task b");
    await main.waitForCall(3);
    summary.reply({ text: ["SUMMARY two."] });
    const from = events.length;
    const compacted = manager.compact(a.id);
    await new Promise((r) => setTimeout(r, 20));
    const waiting = manager.get(a.id)!.compacting!;
    expect(waiting).toMatchObject({ trigger: "manual", method: "summary", queued: true });
    gate.resolve();
    await settled(manager, b.id);
    await compacted;
    const states = events.slice(from).flatMap((e) => (e.t === "session" && e.session.id === a.id && e.session.compacting ? [e.session.compacting] : []));
    expect(states[0]).toMatchObject({ queued: true });
    // Once the slot is taken: no longer queued, timed from then.
    const started = states.find((c) => !c.queued)!;
    expect(started).toBeDefined();
    expect(started.startedAt).toBeGreaterThanOrEqual(waiting.startedAt);
    expect(states.indexOf(started)).toBeGreaterThan(0);
    expect(manager.get(a.id)!.compacting).toBeUndefined();
  });

  test("a compact of a turn queued for the slot shows queued, runs when the turn starts, and goes with a stop (POLISH-069, codex round 1)", async () => {
    const { manager, main, summary } = setup({ window: 100_000, maxConcurrent: 1 });
    main.reply({ text: ["A"] });
    const a = await create(manager, "task a");
    await settled(manager, a.id);
    const gate = deferred();
    main.reply({ text: ["B"], gate: gate.promise });
    const b = await create(manager, "task b");
    await main.waitForCall(2);
    // A follow-up of `a` waits for the only slot; a compact asked for now waits with it.
    manager.prompt(a.id, "more work");
    expect(manager.get(a.id)!.status).toBe("queued");
    summary.reply({ text: ["SUMMARY queued."] });
    const compacted = manager.compact(a.id);
    expect(manager.get(a.id)!.compacting).toMatchObject({ trigger: "manual", method: "summary", queued: true });
    // The turn takes the slot: from then on it is not queued (codex round 2).
    const onRun = new Promise<unknown>((resolve) => {
      const off = manager.subscribe((e) => {
        if (e.t === "session" && e.session.id === a.id && e.session.status === "running") {
          off();
          resolve(e.session.compacting);
        }
      });
    });
    gate.resolve();
    const atRun = (await onRun) as { queued?: boolean; trigger: string } | undefined;
    expect(atRun).toMatchObject({ trigger: "manual" });
    expect(atRun!.queued).toBeUndefined();
    expect((await compacted).summary).toBe("SUMMARY queued.");
    await settled(manager, a.id);
    await settled(manager, b.id);
    expect(manager.get(a.id)!.compacting).toBeUndefined();

    // Stopped in the queue: the compact goes, and so does its state.
    const gate2 = deferred();
    main.reply({ text: ["B2"], gate: gate2.promise });
    manager.prompt(b.id, "busy again");
    await main.waitForCall(4);
    manager.prompt(a.id, "and more");
    const dropped = manager.compact(a.id).catch((e) => e);
    expect(manager.get(a.id)!.compacting).toMatchObject({ queued: true });
    manager.abort(a.id);
    expect(await dropped).toMatchObject({ code: "aborted" });
    expect(manager.get(a.id)!.compacting).toBeUndefined();
    gate2.resolve();
    await settled(manager, b.id);
  });

  test("a compact whose queued turn took the slot and was stopped before the model call leaves no compacting state (POLISH-070, codex round 1)", async () => {
    const prepared = deferred();
    let prepares = 0;
    const { manager, main, summary } = setup({
      window: 100_000,
      maxConcurrent: 1,
      prepareRun: async (_c, id) => {
        // The third run (the follow-up of `a`, after the slot) is slow to prepare.
        if (++prepares === 3) await prepared.promise;
        return { model: localModel(id, 100_000, "http://llm.test/v1") };
      },
    });
    main.reply({ text: ["A"] });
    const a = await create(manager, "task a");
    await settled(manager, a.id);
    const gate = deferred();
    main.reply({ text: ["B"], gate: gate.promise });
    const b = await create(manager, "task b");
    await main.waitForCall(2);
    manager.prompt(a.id, "more work");
    summary.reply({ text: ["SUMMARY never."] });
    const compacted = manager.compact(a.id).catch((e) => e);
    expect(manager.get(a.id)!.compacting).toMatchObject({ queued: true });
    gate.resolve();
    await settled(manager, b.id);
    while (prepares < 3) await new Promise((r) => setTimeout(r, 2));
    // The turn has the slot (no longer queued) and is being prepared: «Остановить» now.
    expect(manager.get(a.id)!.status).toBe("running");
    expect(manager.get(a.id)!.compacting?.queued).toBeUndefined();
    manager.abort(a.id);
    prepared.resolve();
    expect(await compacted).toMatchObject({ code: "aborted" });
    await settled(manager, a.id);
    expect(manager.get(a.id)!.compacting).toBeUndefined();
    expect(summary.calls).toHaveLength(0);
    // «Сжать контекст» works again (with the summary the stopped one never asked for).
    expect((await manager.compact(a.id)).summary).toBe("SUMMARY never.");
  });

  test("an idle compaction keeps the start time it got with its slot while the run is prepared (POLISH-069, codex round 1)", async () => {
    const prepared = deferred();
    let prepares = 0;
    const { manager, main, summary, events } = setup({
      window: 100_000,
      maxConcurrent: 1,
      prepareRun: async (_c, id) => {
        // The third run (the compaction after the slot) is slow to prepare.
        if (++prepares === 3) await prepared.promise;
        return { model: localModel(id, 100_000, "http://llm.test/v1") };
      },
    });
    main.reply({ text: ["A"] });
    const a = await create(manager, "task a");
    await settled(manager, a.id);
    const gate = deferred();
    main.reply({ text: ["B"], gate: gate.promise });
    const b = await create(manager, "task b");
    await main.waitForCall(2);
    summary.reply({ text: ["SUMMARY a."] });
    const from = events.length;
    const compacted = manager.compact(a.id);
    gate.resolve();
    await settled(manager, b.id);
    while (prepares < 3) await new Promise((r) => setTimeout(r, 2));
    await new Promise((r) => setTimeout(r, 15));
    prepared.resolve();
    await compacted;
    const states = events.slice(from).flatMap((e) => (e.t === "session" && e.session.id === a.id && e.session.compacting ? [e.session.compacting] : []));
    const running = states.filter((c) => !c.queued);
    expect(states[0]!.queued).toBe(true);
    expect(running.length).toBeGreaterThan(0);
    expect(new Set(running.map((c) => c.startedAt)).size).toBe(1);
  });

  test("unknown session", () => {
    const { manager } = setup();
    expect(() => manager.compact("nope")).toThrow(expect.objectContaining({ code: "unknown_session" }));
  });
});

describe("chips", () => {
  test("a chip compacts like any session (in its own worktree)", async () => {
    const env = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.invalid" };
    const saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
    Object.assign(process.env, env);
    try {
      const repo = join(root, "repo");
      await gitOk(root, ["init", "-q", "-b", "main", repo]);
      await writeFile(join(repo, "a.txt"), "base\n");
      await gitOk(repo, ["add", "-A"]);
      await gitOk(repo, ["commit", "-q", "-m", "initial"]);
      const { manager, main, summary, events } = setup({ window: 100_000, taskTools: true, worktreesDir: join(root, "worktrees") });
      main.reply({ text: ["Parent answer."] });
      const parent = await manager.create({ cwd: repo, prompt: "parent task" + PAD, model: "m", permissionMode: "bypass" });
      await settled(manager, parent.id);
      main.reply({ text: ["Chip answer."] });
      const chip = await manager.startTask(parent.id, { title: "chip", brief: "chip brief" + PAD });
      await settled(manager, chip.id);
      summary.reply({ text: ["SUMMARY of the chip."] });
      const info = await manager.compact(chip.id);
      expect(info).toMatchObject({ method: "summary", trigger: "manual", summary: "SUMMARY of the chip." });
      expect(events).toContainEqual(expect.objectContaining({ t: "compactionEnd", id: chip.id }));
      expect(manager.snapshot(chip.id).at(-1)!.role).toBe("compaction");
      expect(manager.snapshot(parent.id).some((m) => m.role === "compaction")).toBe(false);
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});

describe("saved compactions", () => {
  test("the record keeps the whole history and the compaction; after a restart the model gets the compacted view", async () => {
    const store = new SessionStore<SessionRecord>(join(root, "sessions"));
    const first = setup({ store, window: 100_000 });
    first.main.reply({ text: ["First answer."] });
    const s = await create(first.manager, "first task");
    await settled(first.manager, s.id);
    first.summary.reply({ text: ["SUMMARY saved."] });
    await first.manager.compact(s.id);
    await first.manager.shutdown();
    managers.splice(managers.indexOf(first.manager), 1);

    const saved = JSON.parse(await readFile(join(root, "sessions", `${s.id}.json`), "utf8")) as SessionRecord;
    expect(saved.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(saved.compactions).toHaveLength(1);
    expect(saved.compactions![0]).toMatchObject({ at: 2, method: "summary", trigger: "manual", summary: "SUMMARY saved.", kept: 1, summarized: 1, view: [{ message: expect.objectContaining({ role: "user" }) }, { ref: 1 }] });
    expect((saved as { compacting?: unknown }).compacting).toBeUndefined();

    const second = setup({ store, window: 100_000 });
    await second.manager.restore();
    expect(second.manager.snapshot(s.id).map((m) => m.role)).toEqual(["user", "assistant", "compaction"]);
    const bar = second.manager.snapshot(s.id)[2] as Extract<ChatMessage, { role: "compaction" }>;
    expect(bar.compaction).toMatchObject({ summary: "SUMMARY saved.", kept: 1 });
    second.main.reply({ text: ["Second answer."] });
    second.manager.prompt(s.id, "second task");
    await settled(second.manager, s.id);
    const sent = second.main.calls[0]!.messages.map((m) => textOf(m));
    expect(sent[0]).toContain("SUMMARY saved.");
    expect(sent.slice(1)).toEqual(["First answer.", "second task"]);
  });

  test("a refused summary still counts its tokens, also after a restart (COMPACT-062)", async () => {
    const store = new SessionStore<SessionRecord>(join(root, "sessions"));
    const first = setup({ store, window: 100_000 });
    first.main.reply({ text: ["First answer."], usage: { input: 50, output: 5 } });
    const s = await first.manager.create({ cwd: root, prompt: "short", model: "m", inPlace: true, permissionMode: "bypass" });
    await settled(first.manager, s.id);
    // A summary longer than what it replaces: no_gain, but the server counted the request.
    first.summary.reply({ text: ["S".repeat(5000)], usage: { input: 700, output: 300 } });
    await expect(first.manager.compact(s.id)).rejects.toMatchObject({ code: "compaction_failed", params: { reason: "no_gain" } });
    expect(first.manager.get(s.id)!.usage).toMatchObject({ input: 750, output: 305 });
    await first.manager.shutdown();
    managers.splice(managers.indexOf(first.manager), 1);
    const saved = JSON.parse(await readFile(join(root, "sessions", `${s.id}.json`), "utf8")) as SessionRecord;
    expect(saved.discardedUsage).toMatchObject({ input: 700, output: 300 });
    const second = setup({ store, window: 100_000 });
    await second.manager.restore();
    expect(second.manager.get(s.id)!.usage).toMatchObject({ input: 750, output: 305 });
  });

  test("a saved view with a result whose call is not in it is not used (astra round 2, COMPACT-063)", () => {
    const m = (t: string): AgentMessage => ({ role: "user", content: t, timestamp: 1 });
    const a = { role: "assistant", content: [{ type: "toolCall", id: "c", name: "echo", arguments: {} }], stopReason: "toolUse", timestamp: 1 } as unknown as AgentMessage;
    const r: AgentMessage = { role: "toolResult", toolCallId: "c", toolName: "echo", content: [{ type: "text", text: "x" }], isError: false, timestamp: 1 };
    const transcript = [m("a"), a, r, m("b")];
    const rec = { id: "x", method: "summary", trigger: "auto", at: 3, tokensBefore: 1, tokensAfter: 1, window: 10, kept: 1, summarized: 2, timestamp: 1 };
    expect(restoreCompactions([{ ...rec, view: [{ ref: 2 }] }], transcript)[0]!.view).toBeUndefined();
    expect(restoreCompactions([{ ...rec, view: [{ ref: 1 }, { ref: 2 }] }], transcript)[0]!.view).toEqual([{ ref: 1 }, { ref: 2 }]);
  });

  test("an empty saved view is not used: it would drop the transcript before it (astra round 1, COMPACT-063)", () => {
    const rec = { id: "x", method: "summary", trigger: "auto", at: 2, tokensBefore: 1, tokensAfter: 1, window: 10, kept: 0, summarized: 2, timestamp: 1, view: [] };
    const [r] = restoreCompactions([rec], 3);
    expect(r).toBeDefined();
    expect(r!.view).toBeUndefined();
    const m = (t: string): AgentMessage => ({ role: "user", content: t, timestamp: 1 });
    const all = [m("a"), m("b"), m("c")];
    expect(modelView(all, r)).toEqual(all);
  });

  test("a broken compaction in the file: the session opens and the model gets the whole transcript", async () => {
    const store = new SessionStore<SessionRecord>(join(root, "sessions"));
    const first = setup({ store, window: 100_000 });
    first.main.reply({ text: ["First answer."] });
    const s = await create(first.manager, "first task");
    await settled(first.manager, s.id);
    await first.manager.shutdown();
    managers.splice(managers.indexOf(first.manager), 1);
    const path = join(root, "sessions", `${s.id}.json`);
    const record = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
    record.compactions = [{ id: "x", method: "summary", trigger: "auto", at: 2, view: "junk" }];
    await writeFile(path, JSON.stringify(record));
    const second = setup({ store, window: 100_000 });
    await second.manager.restore();
    second.main.reply({ text: ["ok"] });
    second.manager.prompt(s.id, "again");
    await settled(second.manager, s.id);
    expect(second.main.calls[0]!.messages.map((m) => textOf(m))).toEqual(["first task" + PAD, "First answer.", "again"]);
  });
});

describe("settings and protocol", () => {
  test("the threshold is read from and written to config.json; other keys stay", async () => {
    const path = join(root, "config.json");
    await writeFile(path, JSON.stringify({ profiles: { x: 1 }, compaction: { threshold: 70, future: "kept" } }));
    const { store, warnings } = await CompactionSettingsStore.load(path);
    expect(warnings).toEqual([]);
    expect(store.settings()).toEqual({ threshold: 70, method: "summary" });
    const seen: number[] = [];
    store.subscribe((s) => seen.push(s.threshold));
    expect(await store.set({ threshold: 60 })).toEqual({ threshold: 60, method: "summary" });
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ profiles: { x: 1 }, compaction: { threshold: 60, future: "kept", method: "summary" } });
    expect(seen).toEqual([60]);
    await expect(store.set({ threshold: 5 })).rejects.toMatchObject({ code: "compaction_settings_invalid", params: { field: "threshold" } });
    await writeFile(path, JSON.stringify({ compaction: { threshold: "high" } }));
    const broken = await CompactionSettingsStore.load(path);
    expect(broken.store.settings()).toEqual({ threshold: 80, method: "summary" });
    expect(broken.warnings).toHaveLength(1);
  });

  test("compact and compaction.settings over the socket", async () => {
    const { manager, main, summary } = setup({ window: 100_000 });
    const settings = new CompactionSettingsStore();
    const server = startServer({ manager, port: 0, probeModels: async () => ({ online: true, models: [] }), llmUrl: "http://llm.test/v1", token: TEST_TOKEN, compaction: settings });
    servers.push(server);
    const c = await TestClient.connect(server.url);
    clients.push(c);
    c.send({ t: "hello", token: TEST_TOKEN });
    expect((await c.waitFor("init")).compactionSettings).toEqual({ threshold: 80, method: "summary" });
    main.reply({ text: ["First answer."] });
    const s = await create(manager, "first task");
    await settled(manager, s.id);
    summary.reply({ text: ["SUMMARY over the wire."] });
    c.send({ t: "compact", reqId: "c1", id: s.id });
    const start = await c.waitFor("compactionStart");
    expect(start).toMatchObject({ id: s.id, trigger: "manual", method: "summary" });
    const done = await c.waitFor("compacted");
    expect(done).toMatchObject({ reqId: "c1", id: s.id, compaction: { summary: "SUMMARY over the wire." } });
    c.send({ t: "open", id: s.id });
    const snap = await c.waitFor("snapshot");
    expect(snap.messages.map((m) => m.role)).toEqual(["user", "assistant", "compaction"]);
    c.send({ t: "compact", reqId: "c2", id: "nope" });
    expect(await c.waitFor("error", (m) => m.reqId === "c2")).toMatchObject({ reqId: "c2", code: "unknown_session" });
    c.send({ t: "compaction.settings", reqId: "s1", changes: { threshold: 65 } });
    expect(await c.waitFor("compactionSettings", (m) => m.reqId === "s1")).toEqual({ t: "compactionSettings", reqId: "s1", settings: { threshold: 65, method: "summary" } });
    c.send({ t: "compaction.settings", reqId: "s2", changes: { threshold: 500 } });
    expect(await c.waitFor("error", (m) => m.reqId === "s2")).toMatchObject({ reqId: "s2", code: "compaction_settings_invalid", params: { field: "threshold" } });
  });
});
