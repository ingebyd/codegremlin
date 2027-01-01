// The `jev` compaction method (COMPACT-058): the adapter to the package's messages, Jev over a fake `fetch`,
// the fallback to the summary (no key, OpenRouter errors, small gain), the OpenRouter key commands, and the
// key never reaching a client or a log. No request leaves the process.
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { AgentMessage, AgentTool, StreamFn } from "@mariozechner/pi-agent-core";
import type { AssistantMessage, ToolResultMessage } from "@mariozechner/pi-ai";
import { collectToolCalls, fitState, resolveOptions } from "@code-gremlin/fast-jev-compaction";
import { Type } from "typebox";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatCompaction } from "./cli.ts";
import { estimateMessages, pairsIntact, type CompactionInput, type CompactionMethod } from "./compaction/core.ts";
import { MIN_REDUCTION, createJevMethod, firstCalls, fromJevMessages, pinPendingBatch, selectCompactionMethod, toJevMessages } from "./compaction/jev.ts";
import { OPENROUTER_KEY_ACCOUNT, OpenRouter } from "./compaction/openrouter.ts";
import { CompactionSettingsStore } from "./compaction/settings.ts";
import { SUMMARY_SYSTEM_PROMPT, summaryMessage } from "./compaction/summary.ts";
import { FileKeyStore, MemoryKeyStore } from "./keystore.ts";
import { localModel } from "./models.ts";
import type { CompactionFallback, CompactionMethodId, ServerMessage } from "./protocol.ts";
import { startServer, type DaemonServer } from "./server.ts";
import { SessionManager, type SessionRecord } from "./sessions.ts";
import { SessionStore } from "./store.ts";
import { createFakeLlm, type FakeLlm } from "./testing/fake-llm.ts";
import { TEST_TOKEN, TestClient } from "./testing/ws-client.ts";

const KEY = "sk-or-v1-0123456789abcdef-test-secret";

let root: string;
const managers: SessionManager[] = [];
const servers: DaemonServer[] = [];
const clients: TestClient[] = [];
/** Everything written to the console while a test runs: the key must never be in it. */
let logged: string[] = [];
let spies: { mockRestore(): void }[] = [];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "gremlin-jev-"));
  logged = [];
  const capture = (...args: unknown[]) => {
    logged.push(args.map((a) => (a instanceof Error ? `${a.message} ${a.stack}` : typeof a === "string" ? a : JSON.stringify(a))).join(" "));
  };
  spies = (["log", "warn", "error", "info", "debug"] as const).map((k) => spyOn(console, k).mockImplementation(capture));
});

afterEach(async () => {
  for (const c of clients.splice(0)) c.close();
  for (const s of servers.splice(0)) await s.stop();
  for (const m of managers.splice(0)) await m.shutdown();
  for (const s of spies.splice(0)) s.mockRestore();
  expect(logged.join("\n")).not.toContain(KEY);
  await rm(root, { recursive: true, force: true });
});

// ---- a fake OpenRouter ----

interface Seen {
  url: string;
  auth: string | null;
  body: { model: string; provider: unknown; state: unknown; questions: Record<string, unknown> };
}

/**
 * A fake Decisions endpoint: answers every question by `answer(name)`, or with `respond` instead (an error
 * status, a broken body, a thrown network error).
 */
function fakeOpenRouter(opts: { answer?: (name: string) => number; respond?: (seen: Seen) => Response | Promise<Response> } = {}) {
  const seen: Seen[] = [];
  const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
    const s: Seen = { url: String(url), auth: new Headers(init?.headers).get("authorization"), body: JSON.parse(String(init?.body)) };
    seen.push(s);
    if (opts.respond) return await opts.respond(s);
    const answer = opts.answer ?? (() => 0);
    const answers = Object.fromEntries(Object.keys(s.body.questions).map((name) => [name, { noul: answer(name) }]));
    return new Response(JSON.stringify({ answers, usage: { input_tokens: 1000, output_tokens: 4 } }), { status: 200 });
  }) as typeof fetch;
  return { seen, fetchFn };
}

function openRouterWith(fetchFn: typeof fetch, key: string | null = KEY): OpenRouter {
  const keys = new MemoryKeyStore();
  if (key) keys.keys.set(OPENROUTER_KEY_ACCOUNT, key);
  return new OpenRouter(keys, { fetch: fetchFn });
}

// ---- session messages ----

const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const user = (text: string): AgentMessage => ({ role: "user", content: text, timestamp: 1 });
const reply = (text: string, calls: { id: string; args?: Record<string, unknown> }[] = []): AgentMessage =>
  ({
    role: "assistant",
    content: [
      ...(text ? [{ type: "text" as const, text }] : []),
      ...calls.map((c) => ({ type: "toolCall" as const, id: c.id, name: "read", arguments: c.args ?? { path: `src/${c.id}.ts` } })),
    ],
    stopReason: calls.length ? "toolUse" : "stop",
    usage,
    api: "openai-completions",
    provider: "local",
    model: "m",
    timestamp: 1,
  }) as AgentMessage;
const result = (id: string, text: string, isError = false): AgentMessage => ({ role: "toolResult", toolCallId: id, toolName: "read", content: [{ type: "text", text }], isError, timestamp: 1 });
const file = (name: string) => `// ${name}\n${"export const value = 1;\n".repeat(150)}`;

/** A session: old tool calls with long results, then the newest messages (pinned: the package keeps the last 6). */
function history(): AgentMessage[] {
  return [
    user("Fix the failing test. Never edit src/generated."),
    reply("Reading a.ts first.", [{ id: "1" }]),
    result("1", file("a.ts")),
    reply("", [{ id: "2" }, { id: "3" }]),
    result("2", file("b.ts")),
    result("3", file("c.ts")),
    reply("The failure is in b.ts."),
    user("Go ahead and fix it."),
    reply("Fixing.", [{ id: "4" }]),
    result("4", "ok"),
    reply("Running the tests.", [{ id: "5" }]),
    result("5", "1 passed"),
    reply("All green."),
  ];
}

const textsOf = (list: readonly AgentMessage[]) =>
  list.flatMap((m) => {
    if (m.role === "toolResult") return [];
    const content = (m as { content: unknown }).content;
    if (typeof content === "string") return [`${m.role}:${content}`];
    return (content as { type: string; text?: string }[]).filter((c) => c.type === "text").map((c) => `${m.role}:${c.text}`);
  });

/** A summary method that records its calls and replaces all but the last two messages. */
function fakeSummary() {
  const calls: CompactionInput[] = [];
  const method: CompactionMethod = {
    id: "summary",
    async compact(input) {
      calls.push(input);
      return { messages: [summaryMessage("SUMMARY"), ...input.messages.slice(-2)], summary: "SUMMARY" };
    },
  };
  return { calls, method };
}

function input(messages: AgentMessage[], extra: Partial<CompactionInput> = {}): CompactionInput & { fallbacks: [CompactionFallback, CompactionMethodId][] } {
  const fallbacks: [CompactionFallback, CompactionMethodId][] = [];
  return {
    messages,
    window: 32_000,
    tokens: 20_000,
    estimate: (l) => l.length * 100,
    complete: async () => {
      throw new Error("not called");
    },
    onFallback: (f, m) => fallbacks.push([f, m]),
    fallbacks,
    ...extra,
  };
}

describe("the adapter", () => {
  test("one package message per session message; untouched messages come back as the same objects", () => {
    const messages = history();
    const { messages: jev, ids } = toJevMessages(messages);
    expect(jev).toHaveLength(messages.length);
    expect(jev[0]).toEqual({ role: "user", text: "Fix the failing test. Never edit src/generated.", toolUses: [] });
    expect(jev[3]!.toolUses.map((t) => t.tool_use_id)).toEqual(["m3c0", "m3c1"]);
    expect(jev[4]!.toolResults).toEqual([{ tool_use_id: "m3c0", text: file("b.ts"), isError: false }]);
    expect(jev[5]!.toolResults![0]!.tool_use_id).toBe("m3c1");
    const back = fromJevMessages(messages, ids, jev);
    expect(back).toHaveLength(messages.length);
    back.forEach((m, i) => expect(m).toBe(messages[i]!));
  });

  test("repeated and empty ids pair by place; a result without its call is never a candidate", () => {
    const messages = [user("go"), reply("", [{ id: "" }]), result("", "first"), reply("", [{ id: "" }]), result("", "second"), result("x", "orphan")];
    const { messages: jev } = toJevMessages(messages);
    expect(jev[2]!.toolResults![0]!.tool_use_id).toBe("m1c0");
    expect(jev[4]!.toolResults![0]!.tool_use_id).toBe("m3c0");
    // No call of the reply before it has this id: an id no call has.
    expect(jev[5]!.toolResults![0]!.tool_use_id).toBe("m5r");
  });

  test("a removed call goes with its result; a cut result keeps the package's text; a reply left empty goes", () => {
    const messages = history();
    const { messages: jev, ids } = toJevMessages(messages);
    // Remove call 1 (its reply keeps its text), call 2 (its reply keeps call 3) and cut the result of call 3.
    const compacted = jev
      .map((m, i) => {
        if (i === 1) return { ...m, toolUses: [] };
        if (i === 2 || i === 4) return null;
        if (i === 3) return { ...m, toolUses: m.toolUses.slice(1) };
        if (i === 5) return { ...m, toolResults: [{ tool_use_id: "m3c1", text: "head\n[cut]" }] };
        return m;
      })
      .filter((m) => m !== null);
    const back = fromJevMessages(messages, ids, compacted);
    expect(back).toHaveLength(messages.length - 2);
    expect((back[1] as AssistantMessage).content).toEqual([{ type: "text", text: "Reading a.ts first." }]);
    expect((back[2] as AssistantMessage).content.map((c) => (c.type === "toolCall" ? c.id : c.type))).toEqual(["3"]);
    expect((back[3] as ToolResultMessage).content).toEqual([{ type: "text", text: "head\n[cut]" }]);
    expect((back[3] as ToolResultMessage).toolCallId).toBe("3");
    expect(pairsIntact(messages, back)).toBe(true);
    // Every text of the user and the model is there, verbatim and in order.
    expect(textsOf(back)).toEqual(textsOf(messages));
    // A reply whose only call goes and that has no text goes too.
    const lone = [user("go"), reply("", [{ id: "9" }]), result("9", "x"), user("next")];
    const t = toJevMessages(lone);
    expect(fromJevMessages(lone, t.ids, [t.messages[0]!, t.messages[3]!])).toEqual([lone[0]!, lone[3]!]);
  });
});

describe("the jev method", () => {
  test("success: stale calls removed, texts verbatim, the provider block and the key in every request", async () => {
    // Every call stays as a call, no result stays verbatim: results are cut to their start.
    const { seen, fetchFn } = fakeOpenRouter({ answer: (name) => (name.startsWith("call_") ? 0.9 : 0.1) });
    const summary = fakeSummary();
    const messages = history();
    // A request budget with room for the state and about one call's two questions: several requests.
    const jevMessages = toJevMessages(messages).messages;
    const options = resolveOptions({});
    const stateTokens = fitState(jevMessages, collectToolCalls(jevMessages, options.preserveRecentMessages), options).tokens;
    const method = createJevMethod({ openRouter: openRouterWith(fetchFn), summary: summary.method, compact: { maxRequestTokens: stateTokens + 40 + 150 } });
    const i = input(messages);
    const out = await method.compact(i);
    expect(summary.calls).toHaveLength(0);
    expect(i.fallbacks).toEqual([]);
    expect(out.method).toBeUndefined();
    expect(out.fallback).toBeUndefined();
    expect(pairsIntact(messages, out.messages)).toBe(true);
    expect(textsOf(out.messages)).toEqual(textsOf(messages));
    // The first message and the newest six are not touched.
    expect(out.messages[0]).toBe(messages[0]!);
    expect(out.messages.slice(-6)).toEqual(messages.slice(-6));
    out.messages.slice(-6).forEach((m, k) => expect(m).toBe(messages[messages.length - 6 + k]!));
    const cut = out.messages.filter((m) => m.role === "toolResult" && (m as ToolResultMessage).content.some((c) => c.type === "text" && c.text.includes("fast-jev-compaction truncated")));
    expect(cut).toHaveLength(3);
    expect(out.jev).toMatchObject({ calls: 5, resultsDropped: 3, callsDropped: 0, kept: 2 });
    expect(out.jev!.reduction).toBeGreaterThanOrEqual(MIN_REDUCTION * 100);
    expect(out.jev!.dropped.map((d) => [d.tool, d.action, d.input])).toEqual([
      ["read", "result", '{"path":"src/1.ts"}'],
      ["read", "result", '{"path":"src/2.ts"}'],
      ["read", "result", '{"path":"src/3.ts"}'],
    ]);
    // A small request budget: the questions went in more than one request, each with the whole state.
    expect(seen.length).toBeGreaterThan(1);
    expect(out.jev!.requests).toBe(seen.length);
    expect(out.jev!.usage).toEqual({ input: 1000 * seen.length, output: 4 * seen.length });
    for (const s of seen) {
      expect(s.url).toBe("https://openrouter.ai/api/alpha/decisions");
      expect(s.auth).toBe(`Bearer ${KEY}`);
      expect(s.body.provider).toEqual({ zdr: true, data_collection: "deny" });
      expect(s.body.model).toBe("typesafe/jev-1.14");
      expect(s.body.state).toEqual(seen[0]!.body.state);
      expect(JSON.stringify(s.body)).not.toContain(KEY);
    }
  });

  test("no request goes to Jev while beforeRequest refuses (a session without a folder, POLISH-084)", async () => {
    const { seen, fetchFn } = fakeOpenRouter({ answer: () => 0 });
    const summary = fakeSummary();
    const method = createJevMethod({ openRouter: openRouterWith(fetchFn), summary: summary.method });
    const refused = Object.assign(new Error("replaced"), { code: "scratch_failed" });
    await method.compact(
      input(history(), {
        beforeRequest: () => {
          throw refused;
        },
      }),
    ).catch(() => {});
    expect(seen).toHaveLength(0);
  });

  test("removed calls go with their results", async () => {
    const { fetchFn } = fakeOpenRouter({ answer: () => 0 });
    const method = createJevMethod({ openRouter: openRouterWith(fetchFn), summary: fakeSummary().method });
    const messages = history();
    const out = await method.compact(input(messages));
    expect(out.jev).toMatchObject({ callsDropped: 3, resultsDropped: 0 });
    expect(out.messages.filter((m) => m.role === "toolResult").map((m) => (m as ToolResultMessage).toolCallId)).toEqual(["4", "5"]);
    // The reply that had only calls and no text is gone; the one with text keeps it.
    expect(out.messages).toHaveLength(messages.length - 4);
    expect(textsOf(out.messages)).toEqual(textsOf(messages));
    expect(pairsIntact(messages, out.messages)).toBe(true);
  });

  const fallbackCases: [string, Parameters<typeof fakeOpenRouter>[0], Record<string, unknown>][] = [
    ["an OpenRouter error", { respond: () => new Response("upstream failed", { status: 500 }) }, { code: "openrouter_error", params: { status: 500 }, detail: "upstream failed" }],
    ["a refused key", { respond: () => new Response('{"error":"invalid key"}', { status: 401 }) }, { code: "openrouter_unauthorized", params: { status: 401 } }],
    ["no endpoint with zero data retention", { respond: () => new Response('{"error":"no endpoints found"}', { status: 404 }) }, { code: "openrouter_error", params: { status: 404 } }],
    [
      "a network failure",
      {
        respond: () => {
          throw new TypeError("fetch failed: ECONNREFUSED");
        },
      },
      { code: "openrouter_unreachable", detail: "fetch failed: ECONNREFUSED" },
    ],
    ["a malformed body", { respond: () => new Response("<html>", { status: 200 }) }, { code: "openrouter_invalid_answer" }],
    ["answers missing", { respond: () => new Response('{"answers":{}}', { status: 200 }) }, { code: "openrouter_invalid_answer" }],
    ["less than 25% removed", { answer: () => 1 }, { code: "jev_low_gain", params: { reduction: 0, reason: "low" } }],
  ];
  for (const [name, server, error] of fallbackCases) {
    test(`falls back to the summary on ${name}`, async () => {
      const { seen, fetchFn } = fakeOpenRouter(server);
      const summary = fakeSummary();
      const method = createJevMethod({ openRouter: openRouterWith(fetchFn), summary: summary.method });
      const i = input(history());
      const out = await method.compact(i);
      expect(summary.calls).toHaveLength(1);
      expect(summary.calls[0]!.messages).toBe(i.messages);
      expect(out).toMatchObject({ method: "summary", summary: "SUMMARY", fallback: { from: "jev", error } });
      expect(i.fallbacks).toEqual([[out.fallback!, "summary"]]);
      expect(seen.length).toBeGreaterThan(0);
      for (const s of seen) expect(s.body.provider).toEqual({ zdr: true, data_collection: "deny" });
    });
  }

  test("no key: a summary, and OpenRouter is not asked", async () => {
    const { seen, fetchFn } = fakeOpenRouter();
    const summary = fakeSummary();
    const method = createJevMethod({ openRouter: openRouterWith(fetchFn, null), summary: summary.method });
    const out = await method.compact(input(history()));
    expect(seen).toHaveLength(0);
    expect(out).toMatchObject({ method: "summary", fallback: { from: "jev", error: { code: "openrouter_no_key" } } });
  });

  test("nothing to remove (no older tool calls): small gain without a request", async () => {
    const { seen, fetchFn } = fakeOpenRouter();
    const method = createJevMethod({ openRouter: openRouterWith(fetchFn), summary: fakeSummary().method });
    const out = await method.compact(input([user("a"), reply("b"), user("c"), reply("d")]));
    expect(seen).toHaveLength(0);
    expect(out.fallback).toEqual({ from: "jev", error: { code: "jev_low_gain", params: { reduction: 0, reason: "no_calls" } } });
  });

  test("a history that cannot fit one request: jev_history_too_long", async () => {
    const { seen, fetchFn } = fakeOpenRouter();
    const method = createJevMethod({ openRouter: openRouterWith(fetchFn), summary: fakeSummary().method, compact: { maxStateTokens: 5 } });
    const out = await method.compact(input(history()));
    expect(seen).toHaveLength(0);
    expect(out.fallback?.error.code).toBe("jev_history_too_long");
  });

  test("the key never shows in an error, even when OpenRouter echoes it", async () => {
    const { fetchFn } = fakeOpenRouter({ respond: (s) => new Response(`bad request with ${s.auth}`, { status: 400 }) });
    const method = createJevMethod({ openRouter: openRouterWith(fetchFn), summary: fakeSummary().method });
    const out = await method.compact(input(history()));
    expect(out.fallback?.error).toMatchObject({ code: "openrouter_error", params: { status: 400 } });
    expect(out.fallback?.error.detail).toContain("[openrouter key]");
    expect(JSON.stringify(out)).not.toContain(KEY);
  });

  test("a stop during the Jev request is a stop, not a fallback", async () => {
    const controller = new AbortController();
    const { fetchFn } = fakeOpenRouter({
      respond: async () => {
        controller.abort();
        throw new DOMException("aborted", "AbortError");
      },
    });
    const summary = fakeSummary();
    const method = createJevMethod({ openRouter: openRouterWith(fetchFn), summary: summary.method });
    const i = input(history(), { signal: controller.signal });
    await expect(method.compact(i)).rejects.toMatchObject({ code: "aborted" });
    expect(summary.calls).toHaveLength(0);
    expect(i.fallbacks).toEqual([]);
  });
});

// ---- in a session ----

const readParams = Type.Object({ path: Type.String() });
const readTool: AgentTool<typeof readParams> = {
  name: "read",
  label: "Read",
  description: "read a file",
  parameters: readParams,
  execute: async (_id, params) => ({ content: [{ type: "text", text: file(params.path) }], details: {} }),
};

function llms(): { main: FakeLlm; summary: FakeLlm; streamFn: StreamFn } {
  const main = createFakeLlm();
  const summary = createFakeLlm();
  const streamFn: StreamFn = (model, context, options) =>
    context.systemPrompt === SUMMARY_SYSTEM_PROMPT ? summary.streamFn(model, context, options) : main.streamFn(model, context, options);
  return { main, summary, streamFn };
}

function settled(m: SessionManager, id: string): Promise<void> {
  return new Promise((resolve) => {
    const check = () => {
      const s = m.get(id);
      if (s && ["done", "error", "stopped"].includes(s.status)) {
        off();
        resolve();
      }
    };
    const off = m.subscribe((msg) => {
      if (msg.t === "session" && msg.session.id === id) queueMicrotask(check);
    });
    check();
  });
}

/** Six replies that read a file each (the package keeps the newest six messages as they are). */
const READS = ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts", "f.ts"].map((path) => ({ toolCalls: [{ name: "read", args: { path } }] }));

/** A session that read six files, then answered. */
async function sessionWithCalls(openRouter: OpenRouter, store?: SessionStore<SessionRecord>, window = 100_000) {
  const { main, summary, streamFn } = llms();
  const events: ServerMessage[] = [];
  const manager = new SessionManager({
    streamFn,
    modelFactory: (id) => localModel(id, window, "http://llm.test/v1"),
    toolsFactory: () => [readTool],
    taskTools: false,
    planTool: false,
    chipProposalTool: false,
    turnSummaryTool: false, drawingTools: false, devServerTool: false,
    compactionMethod: selectCompactionMethod(() => "jev", openRouter),
    ...(store ? { store } : {}),
  });
  managers.push(manager);
  manager.subscribe((m) => events.push(m));
  main.reply({ text: ["Reading."], toolCalls: [{ name: "read", args: { path: "a.ts" } }] }, ...READS.slice(1), { text: ["Read them all."] });
  const s = await manager.create({ cwd: root, prompt: "Read the six files.", model: "m", inPlace: true, permissionMode: "bypass" });
  await settled(manager, s.id);
  return { manager, main, summary, events, id: s.id };
}

describe("jev in a session", () => {
  test("compact: the record and the events say jev; the model then gets the view without the stale results", async () => {
    const { fetchFn } = fakeOpenRouter({ answer: () => 0 });
    const store = new SessionStore<SessionRecord>(join(root, "sessions"));
    const { manager, main, events, id } = await sessionWithCalls(openRouterWith(fetchFn), store);
    const info = await manager.compact(id);
    expect(info).toMatchObject({ method: "jev", trigger: "manual", jev: { calls: 6, callsDropped: 3 } });
    expect(info.fallback).toBeUndefined();
    expect(info.summary).toBeUndefined();
    expect(info.tokensAfter).toBeLessThan(info.tokensBefore);
    const start = events.find((e) => e.t === "compactionStart");
    const end = events.find((e) => e.t === "compactionEnd");
    expect(start).toMatchObject({ method: "jev" });
    expect(end).toMatchObject({ method: "jev", compaction: { method: "jev" } });
    expect(end && "fallback" in end).toBe(false);
    const saved = JSON.parse(await readFile(join(root, "sessions", `${id}.json`), "utf8")) as SessionRecord;
    expect(saved.compactions?.[0]).toMatchObject({ method: "jev", jev: { callsDropped: 3 } });
    // The next request: the user's text and the model's text verbatim, the oldest read gone.
    main.reply({ text: ["Next."] });
    manager.prompt(id, "And now?");
    await settled(manager, id);
    const last = main.calls.at(-1)!;
    const texts = JSON.stringify(last.messages);
    expect(texts).toContain("Read the six files.");
    expect(texts).toContain("Reading.");
    expect(texts).not.toContain("// a.ts");
    expect(texts).not.toContain("// c.ts");
    expect(texts).toContain("// f.ts");
  });

  test("a fallback: compactionStart says jev, the meta and the end say summary and why", async () => {
    const { fetchFn } = fakeOpenRouter({ respond: () => new Response("rate limited", { status: 429 }) });
    // A window whose verbatim tail (a quarter) leaves the older reads to the summary.
    const { manager, summary, events, id } = await sessionWithCalls(openRouterWith(fetchFn), undefined, 12_000);
    summary.reply({ text: ["A SUMMARY of the reads."] });
    const info = await manager.compact(id);
    const fallback = { from: "jev", error: { code: "openrouter_error", params: { status: 429 }, detail: "rate limited" } };
    expect(info).toMatchObject({ method: "summary", summary: "A SUMMARY of the reads.", fallback });
    expect(events.find((e) => e.t === "compactionStart")).toMatchObject({ method: "jev" });
    const compacting = events.filter((e) => e.t === "session" && e.session.id === id && e.session.compacting).map((e) => (e as { session: { compacting: unknown } }).session.compacting);
    expect(compacting[0]).toMatchObject({ method: "jev" });
    expect(compacting.at(-1)).toMatchObject({ method: "summary", fallback });
    expect(events.find((e) => e.t === "compactionEnd")).toMatchObject({ method: "jev", fallback, compaction: { method: "summary", fallback } });
  });

  test("the summary fails after the fallback: the error is the summary's, the end keeps why Jev was not used", async () => {
    const { manager, summary, events, id } = await sessionWithCalls(openRouterWith(fakeOpenRouter().fetchFn, null), undefined, 12_000);
    summary.reply({ error: "500 summary server error" });
    await expect(manager.compact(id)).rejects.toMatchObject({ code: "compaction_failed", params: { method: "summary", reason: "llm_error" } });
    expect(events.find((e) => e.t === "compactionEnd")).toMatchObject({
      method: "jev",
      error: { code: "compaction_failed", params: { method: "summary" } },
      fallback: { from: "jev", error: { code: "openrouter_no_key" } },
    });
  });
});

test("the CLI line says what Jev removed, or why it was not used", () => {
  const base = { id: "c", trigger: "manual" as const, tokensBefore: 9000, tokensAfter: 3000, window: 32000, kept: 5, summarized: 3, at: 1 };
  expect(formatCompaction({ ...base, method: "jev", jev: { calls: 6, kept: 3, resultsDropped: 1, callsDropped: 2, reduction: 61, requests: 1, dropped: [] } })).toBe(
    "[compacted manual (jev): 9000 -> 3000 tokens, 2 calls removed, 1 results cut (61%)]",
  );
  expect(formatCompaction({ ...base, method: "summary", fallback: { from: "jev", error: { code: "jev_low_gain", params: { reduction: 12 } } } })).toBe(
    '[compacted manual (summary): 9000 -> 3000 tokens, 3 messages summarized, 5 kept, jev not used: jev_low_gain {"reduction":12}]',
  );
});

describe("settings and the key over the socket", () => {
  test("the method is read from and written to config.json", async () => {
    const path = join(root, "config.json");
    await writeFile(path, JSON.stringify({ compaction: { threshold: 70, method: "jev" } }));
    const { store } = await CompactionSettingsStore.load(path);
    expect(store.settings()).toEqual({ threshold: 70, method: "jev" });
    expect(await store.set({ method: "summary" })).toEqual({ threshold: 70, method: "summary" });
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ compaction: { threshold: 70, method: "summary" } });
    await expect(store.set({ method: "other" as "jev" })).rejects.toMatchObject({ code: "compaction_settings_invalid", params: { field: "method" } });
    await writeFile(path, JSON.stringify({ compaction: { method: 3 } }));
    const broken = await CompactionSettingsStore.load(path);
    expect(broken.store.settings()).toEqual({ threshold: 80, method: "summary" });
    expect(broken.warnings).toHaveLength(1);
  });

  test("set, test, delete the key: secrets.json holds it, no client message ever does", async () => {
    const { seen, fetchFn } = fakeOpenRouter({ answer: () => 0.99 });
    const secrets = join(root, "home", "secrets.json");
    const { store: keys } = await FileKeyStore.open(secrets);
    const openRouter = new OpenRouter(keys, { fetch: fetchFn });
    const { manager } = { manager: new SessionManager({ streamFn: llms().streamFn, modelFactory: (id) => localModel(id, 4096, "http://llm.test/v1"), toolsFactory: () => [], taskTools: false, planTool: false, chipProposalTool: false, turnSummaryTool: false, drawingTools: false, devServerTool: false }) };
    managers.push(manager);
    const server = startServer({ manager, port: 0, probeModels: async () => ({ online: true, models: [] }), llmUrl: "http://llm.test/v1", token: TEST_TOKEN, openRouter });
    servers.push(server);
    const c = await TestClient.connect(server.url);
    const other = await TestClient.connect(server.url);
    clients.push(c, other);
    c.send({ t: "hello", token: TEST_TOKEN });
    other.send({ t: "hello", token: TEST_TOKEN });
    expect((await c.waitFor("init")).openRouterKey).toBe(false);
    await other.waitFor("init");

    c.send({ t: "openrouter.key.test", reqId: "t0" });
    expect(await c.waitFor("openRouterKeyTest", (m) => m.reqId === "t0")).toEqual({ t: "openRouterKeyTest", reqId: "t0", ok: false, error: { code: "openrouter_no_key" } });
    c.send({ t: "openrouter.key.test", reqId: "t1", key: KEY });
    expect(await c.waitFor("openRouterKeyTest", (m) => m.reqId === "t1")).toEqual({ t: "openRouterKeyTest", reqId: "t1", ok: true });
    expect(await Bun.file(secrets).exists()).toBe(false);

    c.send({ t: "openrouter.key.set", reqId: "k1", key: ` ${KEY} ` });
    expect(await c.waitFor("openRouterKey", (m) => m.reqId === "k1")).toEqual({ t: "openRouterKey", reqId: "k1", hasKey: true });
    expect(await other.waitFor("openRouterKey", (m) => m.reqId === undefined)).toEqual({ t: "openRouterKey", hasKey: true });
    expect(JSON.parse(await readFile(secrets, "utf8"))).toEqual({ keys: { [OPENROUTER_KEY_ACCOUNT]: KEY } });
    expect((await stat(secrets)).mode & 0o777).toBe(0o600);
    c.send({ t: "openrouter.key", reqId: "k2" });
    expect(await c.waitFor("openRouterKey", (m) => m.reqId === "k2")).toMatchObject({ hasKey: true });

    c.send({ t: "openrouter.key.test", reqId: "t2" });
    expect(await c.waitFor("openRouterKeyTest", (m) => m.reqId === "t2")).toMatchObject({ ok: true });
    expect(seen).toHaveLength(2);
    for (const s of seen) {
      expect(s.auth).toBe(`Bearer ${KEY}`);
      expect(s.body.provider).toEqual({ zdr: true, data_collection: "deny" });
    }

    c.send({ t: "openrouter.key.set", reqId: "k3", key: "bad\nkey" });
    expect(await c.waitFor("error", (m) => m.reqId === "k3")).toMatchObject({ code: "openrouter_key_invalid" });
    c.send({ t: "openrouter.key.test", reqId: "t3", key: "" });
    expect(await c.waitFor("openRouterKeyTest", (m) => m.reqId === "t3")).toMatchObject({ ok: false, error: { code: "openrouter_key_invalid" } });

    c.send({ t: "openrouter.key.delete", reqId: "k4" });
    expect(await c.waitFor("openRouterKey", (m) => m.reqId === "k4")).toEqual({ t: "openRouterKey", reqId: "k4", hasKey: false });
    expect(JSON.parse(await readFile(secrets, "utf8"))).toEqual({ keys: {} });
    expect(JSON.stringify(c.received)).not.toContain(KEY);
    expect(JSON.stringify(other.received)).not.toContain(KEY);
  });

  test("a refused key: the test says so by code, without the key", async () => {
    const { fetchFn } = fakeOpenRouter({ respond: (s) => new Response(`{"error":"no such key ${s.auth}"}`, { status: 401 }) });
    const openRouter = openRouterWith(fetchFn);
    expect(await openRouter.test()).toEqual({ code: "openrouter_unauthorized", params: { status: 401 }, detail: '{"error":"no such key Bearer [openrouter key]"}' });
    const unreachable = new OpenRouter(new MemoryKeyStore(), {
      fetch: (async () => {
        throw new TypeError(`connect ECONNREFUSED for ${KEY}`);
      }) as unknown as typeof fetch,
    });
    expect(await unreachable.test(KEY)).toEqual({ code: "openrouter_unreachable", detail: "connect ECONNREFUSED for [openrouter key]" });
  });

  test("a server without its own settings store picks jev from compaction.settings", async () => {
    const { fetchFn, seen } = fakeOpenRouter({ answer: () => 0 });
    const { main, streamFn } = llms();
    const manager = new SessionManager({ streamFn, modelFactory: (id) => localModel(id, 100_000, "http://llm.test/v1"), toolsFactory: () => [readTool], taskTools: false, planTool: false, chipProposalTool: false, turnSummaryTool: false, drawingTools: false, devServerTool: false });
    managers.push(manager);
    const server = startServer({ manager, port: 0, probeModels: async () => ({ online: true, models: [] }), llmUrl: "http://llm.test/v1", token: TEST_TOKEN, openRouter: openRouterWith(fetchFn) });
    servers.push(server);
    const c = await TestClient.connect(server.url);
    clients.push(c);
    c.send({ t: "hello", token: TEST_TOKEN });
    await c.waitFor("init");
    c.send({ t: "compaction.settings", reqId: "s1", changes: { method: "jev" } });
    expect(await c.waitFor("compactionSettings", (m) => m.reqId === "s1")).toMatchObject({ settings: { method: "jev" } });
    main.reply(...READS, { text: ["Done."] });
    const s = await manager.create({ cwd: root, prompt: "Read.", model: "m", inPlace: true, permissionMode: "bypass" });
    await settled(manager, s.id);
    c.send({ t: "compact", reqId: "c1", id: s.id });
    expect(await c.waitFor("compacted", (m) => m.reqId === "c1")).toMatchObject({ compaction: { method: "jev" } });
    expect(seen.length).toBeGreaterThan(0);
    expect(JSON.stringify(c.received)).not.toContain(KEY);
  });
});

describe("codex round 1", () => {
  test("a batch the model has not seen yet is kept whole, even past the newest six messages", async () => {
    const { seen, fetchFn } = fakeOpenRouter({ answer: () => 0 });
    const method = createJevMethod({ openRouter: openRouterWith(fetchFn), summary: fakeSummary().method });
    const ids = ["1", "2", "3", "4", "5", "6", "7", "8"];
    const messages = [user("Read all."), reply("", [{ id: "1" }]), result("1", file("old")), reply("Now the batch.", ids.slice(1).map((id) => ({ id }))), ...ids.slice(1).map((id) => result(id, file(id)))];
    const out = await method.compact(input(messages));
    // Only the old read is a candidate.
    const asked = seen.flatMap((s) => Object.keys(s.body.questions));
    expect(asked).toEqual(["call_t1", "result_t1"]);
    // One read of eight is under 25%: a summary, but no result of the batch was ever a candidate.
    expect(out.fallback?.error).toMatchObject({ code: "jev_low_gain", params: { reason: "low" } });
  });

  test("an answer outside 0..1 or not an object is openrouter_invalid_answer", async () => {
    for (const bad of [{ noul: -1 }, { noul: 2 }, "yes", null]) {
      const { fetchFn } = fakeOpenRouter({
        respond: (s) => new Response(JSON.stringify({ answers: Object.fromEntries(Object.keys(s.body.questions).map((n) => [n, bad])) }), { status: 200 }),
      });
      const method = createJevMethod({ openRouter: openRouterWith(fetchFn), summary: fakeSummary().method });
      const out = await method.compact(input(history()));
      expect(out.fallback?.error.code).toBe("openrouter_invalid_answer");
      expect(await openRouterWith(fetchFn).test()).toMatchObject({ code: "openrouter_invalid_answer" });
    }
  });

  test("a key across the 200-character cut of an error body leaves no part of it", async () => {
    const { fetchFn } = fakeOpenRouter({ respond: (s) => new Response(`${"x".repeat(190)}${s.auth}`, { status: 500 }) });
    const error = await openRouterWith(fetchFn).test();
    expect(error).toMatchObject({ code: "openrouter_error" });
    expect(error!.detail).not.toContain(KEY.slice(0, 5));
  });

  test("a Jev view that still does not fit the window falls back", async () => {
    const { fetchFn } = fakeOpenRouter({ answer: (n) => (n.startsWith("call_") ? 1 : 0) });
    const summary = fakeSummary();
    const method = createJevMethod({ openRouter: openRouterWith(fetchFn), summary: summary.method });
    // 13 messages at 100 tokens each plus 5000 of prompt and tools, in a window of 5500.
    const out = await method.compact(input(history(), { window: 5500, tokens: 6300 }));
    expect(out.fallback?.error).toMatchObject({ code: "jev_low_gain", params: { reason: "window" } });
    expect((out.fallback?.error.params as { reduction: number }).reduction).toBeGreaterThanOrEqual(25);
    expect(summary.calls).toHaveLength(1);
  });

  test("a result too short to cut is not counted as cut", async () => {
    const { fetchFn } = fakeOpenRouter({ answer: (n) => (n.startsWith("call_") ? 1 : 0) });
    const method = createJevMethod({ openRouter: openRouterWith(fetchFn), summary: fakeSummary().method });
    const messages = history();
    messages.splice(2, 1, result("1", "short"));
    const out = await method.compact(input(messages));
    expect(out.jev).toMatchObject({ resultsDropped: 2, callsDropped: 0, kept: 3 });
    expect(out.jev!.dropped.map((d) => d.input)).toEqual(['{"path":"src/2.ts"}', '{"path":"src/3.ts"}']);
  });
});

describe("codex round 2", () => {
  test("a reply with signed reasoning keeps its calls; a removed one keeps a note for a result", async () => {
    const { fetchFn } = fakeOpenRouter({ answer: () => 0 });
    const method = createJevMethod({ openRouter: openRouterWith(fetchFn), summary: fakeSummary().method });
    const messages = history();
    const signed = { ...(messages[3] as AssistantMessage), api: "openai-responses" } as AssistantMessage;
    signed.content = [{ type: "thinking", thinking: "plan", thinkingSignature: '{"id":"rs_1"}' }, ...signed.content];
    messages[3] = signed;
    const out = await method.compact(input(messages));
    expect(out.fallback).toBeUndefined();
    // The signed reply as it was; its results replaced by the note; the unsigned reply lost its call.
    expect(out.messages).toContain(signed);
    const results = out.messages.filter((m) => m.role === "toolResult") as ToolResultMessage[];
    expect(results.filter((r) => ["2", "3"].includes(r.toolCallId)).map((r) => r.content)).toEqual([
      [{ type: "text", text: "[context compaction removed this tool result; re-run the tool if needed]" }],
      [{ type: "text", text: "[context compaction removed this tool result; re-run the tool if needed]" }],
    ]);
    expect(results.some((r) => r.toolCallId === "1")).toBe(false);
    expect(out.jev).toMatchObject({ callsDropped: 1, resultsDropped: 2 });
    expect(pairsIntact(messages, out.messages)).toBe(true);
  });

  test("Chat reasoning (a field name in thinkingSignature) does not hold the reply's calls (COMPACT-062)", async () => {
    const { fetchFn } = fakeOpenRouter({ answer: () => 0 });
    const method = createJevMethod({ openRouter: openRouterWith(fetchFn), summary: fakeSummary().method });
    const messages = history();
    // What pi's openai-completions keeps for a local reasoning model (qwen in LM Studio): the wire field's name.
    const chat = { ...(messages[3] as AssistantMessage) };
    chat.content = [{ type: "thinking", thinking: "plan", thinkingSignature: "reasoning_content" }, ...chat.content];
    messages[3] = chat;
    const out = await method.compact(input(messages));
    expect(out.fallback).toBeUndefined();
    expect(out.messages).not.toContain(chat);
    const results = out.messages.filter((m) => m.role === "toolResult") as ToolResultMessage[];
    expect(results.some((r) => r.content.some((c) => c.type === "text" && c.text.startsWith("[context compaction removed")))).toBe(false);
    expect(out.jev!.callsDropped).toBeGreaterThan(1);
    expect(pairsIntact(messages, out.messages)).toBe(true);
  });

  test("the gain is of the view the model gets: a held signed call with big arguments is no gain (COMPACT-062)", async () => {
    const { fetchFn } = fakeOpenRouter({ answer: () => 0 });
    const summary = fakeSummary();
    const method = createJevMethod({ openRouter: openRouterWith(fetchFn), summary: summary.method });
    const signed = { ...(reply("Writing it.", [{ id: "w", args: { path: "big.ts", text: "y".repeat(20000) } }]) as AssistantMessage), api: "openai-responses" } as AssistantMessage;
    signed.content = [{ type: "thinking", thinking: "plan", thinkingSignature: '{"id":"rs_9"}' }, ...signed.content];
    const messages = [user("Write big.ts."), signed, result("w", "ok"), user("a"), reply("b"), user("c"), reply("d"), user("e"), reply("f")];
    const out = await method.compact(input(messages));
    // The package dropped the call and its arguments (most of the characters), but the call had to stay.
    expect(out.fallback).toMatchObject({ from: "jev", error: { code: "jev_low_gain", params: { reason: "low" } } });
    expect(summary.calls).toHaveLength(1);
  });

  test("a Chat reply with a signed call (encrypted reasoning_details) keeps its calls (COMPACT-062)", async () => {
    const { fetchFn } = fakeOpenRouter({ answer: () => 0 });
    const method = createJevMethod({ openRouter: openRouterWith(fetchFn), summary: fakeSummary().method });
    const messages = history();
    const chat = { ...(messages[3] as AssistantMessage) };
    chat.content = chat.content.map((c, i) => (c.type === "toolCall" && i === 1 ? { ...c, thoughtSignature: '{"type":"reasoning.encrypted","id":"2","data":"x"}' } : c));
    expect(chat.content.some((c) => c.type === "toolCall" && c.thoughtSignature)).toBe(true);
    messages[3] = chat;
    const out = await method.compact(input(messages));
    expect(out.messages).toContain(chat);
    expect(pairsIntact(messages, out.messages)).toBe(true);
  });

  test("an image result Jev drops while keeping its call becomes a note (COMPACT-062)", async () => {
    // Keep the call, drop its result.
    const { fetchFn } = fakeOpenRouter({ answer: (n) => (n.startsWith("call_") ? 1 : 0) });
    const summary = fakeSummary();
    const method = createJevMethod({ openRouter: openRouterWith(fetchFn), summary: summary.method });
    const shot: AgentMessage = { role: "toolResult", toolCallId: "s", toolName: "read", content: [{ type: "image", data: "AAAA", mimeType: "image/png" }], isError: false, timestamp: 1 };
    const tail = [reply("Next."), user("a"), reply("b"), user("c"), reply("d"), user("e")];
    const messages = [user("Look at the screen."), reply("", [{ id: "s" }]), shot, ...tail];
    const estimate = (l: readonly AgentMessage[]) => l.reduce((n, m) => n + ((m as ToolResultMessage).content?.some?.((c) => c.type === "image") ? 1000 : 10), 0);
    const out = await method.compact(input(messages, { estimate, tokens: 1500 }));
    expect(summary.calls).toHaveLength(0);
    expect(out.fallback).toBeUndefined();
    const r = out.messages.find((m) => m.role === "toolResult") as ToolResultMessage;
    expect(r.content).toEqual([{ type: "text", text: "[context compaction removed this image result; re-run the tool if needed]" }]);
    expect(out.jev).toMatchObject({ resultsDropped: 1, callsDropped: 0 });
    expect(pairsIntact(messages, out.messages)).toBe(true);
  });

  test("an image result with a caption or two images Jev drops is counted as dropped (astra round 1, COMPACT-063)", async () => {
    const { fetchFn } = fakeOpenRouter({ answer: (n) => (n.startsWith("call_") ? 1 : 0) });
    const method = createJevMethod({ openRouter: openRouterWith(fetchFn), summary: fakeSummary().method });
    const img = { type: "image" as const, data: "AAAA", mimeType: "image/png" };
    const shot: AgentMessage = { role: "toolResult", toolCallId: "s", toolName: "read", content: [{ type: "text", text: "screen:" }, img, img], isError: false, timestamp: 1 };
    const tail = [reply("Next."), user("a"), reply("b"), user("c"), reply("d"), user("e")];
    const messages = [user("Look at the screen."), reply("", [{ id: "s" }]), shot, ...tail];
    const estimate = (l: readonly AgentMessage[]) => l.reduce((n, m) => n + ((m as ToolResultMessage).content?.some?.((c) => c.type === "image") ? 2000 : 10), 0);
    const out = await method.compact(input(messages, { estimate, tokens: 2500 }));
    const r = out.messages.find((m) => m.role === "toolResult") as ToolResultMessage;
    expect(r.content).toEqual([{ type: "text", text: "[context compaction removed this image result; re-run the tool if needed]" }]);
    expect(out.jev).toMatchObject({ resultsDropped: 1, callsDropped: 0, dropped: [{ tool: "read", action: "result" }] });
  });

  test("a batch with a steering message after it stays pinned (astra round 2, COMPACT-063)", () => {
    const r = (id: string): AgentMessage => ({ role: "toolResult", toolCallId: id, toolName: "read", content: [{ type: "text", text: "x" }], isError: false, timestamp: 1 });
    const ids = Array.from({ length: 8 }, (_, i) => `b${i}`);
    const messages = [user("a"), reply("", ids.map((id) => ({ id }))), ...ids.map(r), user("steer")];
    expect(pinPendingBatch(messages, {})).toMatchObject({ preserveRecentMessages: 10 });
  });

  test("an image result Jev keeps stays as it is", async () => {
    const { fetchFn } = fakeOpenRouter({ answer: () => 1 });
    const method = createJevMethod({ openRouter: openRouterWith(fetchFn), summary: fakeSummary().method });
    const shot: AgentMessage = { role: "toolResult", toolCallId: "s", toolName: "read", content: [{ type: "image", data: "AAAA", mimeType: "image/png" }], isError: false, timestamp: 1 };
    const messages = [user("Look."), reply("", [{ id: "s" }]), shot, reply("Next."), user("a"), reply("b"), user("c"), reply("d"), user("e")];
    const back = fromJevMessages(messages, toJevMessages(messages).ids, toJevMessages(messages).messages, new Set(), new Set());
    expect(back).toContain(shot);
    await method.compact(input(messages));
  });

  test("the 25% counts the tokens of the view too: an old image result is a large gain", async () => {
    const { fetchFn } = fakeOpenRouter({ answer: () => 0 });
    const summary = fakeSummary();
    const method = createJevMethod({ openRouter: openRouterWith(fetchFn), summary: summary.method });
    const shot: AgentMessage = { role: "toolResult", toolCallId: "s", toolName: "read", content: [{ type: "image", data: "AAAA", mimeType: "image/png" }], isError: false, timestamp: 1 };
    const tail = [reply("Next."), user("a"), reply("b"), user("c"), reply("d"), user("e")];
    const messages = [user("Look at the screen."), reply("", [{ id: "s" }]), shot, ...tail];
    const estimate = (l: readonly AgentMessage[]) => l.reduce((n, m) => n + (m === shot ? 1000 : 10), 0);
    const out = await method.compact(input(messages, { estimate, tokens: 1500 }));
    expect(summary.calls).toHaveLength(0);
    expect(out.messages).not.toContain(shot);
    expect(out.jev!.reduction).toBeGreaterThan(90);
  });
});

describe("the first calls after a request", () => {
  const estimate = (l: readonly AgentMessage[]) => l.reduce((n, m) => n + JSON.stringify((m as { content: unknown }).content).length / 4, 0);

  test("a login and a join stay in a long game though Jev drops every call, and Jev is not asked about them", async () => {
    const { seen, fetchFn } = fakeOpenRouter({ answer: () => 0 });
    const summary = fakeSummary();
    const method = createJevMethod({ openRouter: openRouterWith(fetchFn), summary: summary.method });
    // As in the session that broke: one request, 111 calls, the join's result about 1600 tokens.
    const messages = [user("Play battle ABC123"), reply("", [{ id: "whoami" }]), result("whoami", "id"), reply("", [{ id: "join" }]), result("join", "seat ".repeat(1300))];
    for (let i = 0; i < 109; i++) messages.push(reply("", [{ id: `w${i}` }]), result(`w${i}`, "board ".repeat(450)));
    const out = await method.compact(input(messages, { estimate, window: 131_072, tokens: 79_000 }));
    expect(summary.calls).toHaveLength(0);
    expect(out.messages.slice(0, 7)).toEqual(messages.slice(0, 7));
    expect(out.messages.slice(7)).toEqual(messages.slice(-6));
    expect(out.jev).toMatchObject({ calls: 111, kept: 6, callsDropped: 105 });
    const asked = seen.flatMap((s) => Object.keys(s.body.questions));
    expect(asked).not.toContain("call_t2");
    expect(asked).toContain("call_t4");
  });

  test("each request's first three calls count; one over the budget is left to Jev", () => {
    const messages = [
      user("one"),
      reply("", [{ id: "a" }, { id: "b" }]),
      result("a", "x"),
      result("b", "y".repeat(20_000)),
      reply("", [{ id: "c" }]),
      result("c", "x"),
      reply("", [{ id: "d" }]),
      result("d", "z".repeat(20_000)),
      user("two"),
      reply("", [{ id: "e" }]),
      result("e", "x"),
    ];
    expect([...firstCalls(messages, estimate)]).toEqual(["m1c0", "m4c0", "m9c0"]);
  });

  test("no room for all: the first request's calls, then the newest request's", () => {
    const turn = (n: number) => [user(`request ${n}`), reply("", [{ id: `r${n}` }]), result(`r${n}`, "x")];
    const messages = [1, 2, 3, 4].flatMap(turn);
    // 400 tokens in all: the 10% has room for two calls of 20.
    const sized = (l: readonly AgentMessage[]) => (l.length === messages.length ? 400 : l.length * 10);
    expect([...firstCalls(messages, sized)]).toEqual(["m1c0", "m10c0"]);
  });

  test("calls of one reply count each on their own, not the whole reply for each", () => {
    const args = { p: "a".repeat(800) };
    const messages = [
      user("go"),
      reply("", [{ id: "a", args }, { id: "b", args }, { id: "c", args }]),
      ...["a", "b", "c"].map((id) => result(id, "ok")),
      reply("", [{ id: "d" }]),
      result("d", "x".repeat(28_000)),
    ];
    expect([...firstCalls(messages, estimateMessages)]).toEqual(["m1c0", "m1c1", "m1c2"]);
  });

  test("a summary and the daemon's own messages are no requests; a parent's to its chip is", () => {
    const from = (kind: string): AgentMessage => ({ ...user(kind), origin: { kind } }) as unknown as AgentMessage;
    const call = (id: string) => [reply("", [{ id }]), result(id, "x")];
    const messages = [summaryMessage("SUMMARY"), ...call("s"), user("one"), ...call("a"), ...call("b"), from("resume"), ...call("c"), ...call("d"), from("parent"), ...call("e")];
    const roomy = (l: readonly AgentMessage[]) => (l.length === messages.length ? 10_000 : l.length);
    // The resume starts no new count: c is the third call of "one", d the fourth.
    expect([...firstCalls(messages, roomy)]).toEqual(["m4c0", "m6c0", "m9c0", "m14c0"]);
  });

  test("only first calls left to judge: no request, a summary", async () => {
    const { seen, fetchFn } = fakeOpenRouter();
    const method = createJevMethod({ openRouter: openRouterWith(fetchFn), summary: fakeSummary().method });
    const messages = [user("go"), reply("", [{ id: "a" }]), result("a", "x"), reply("ok"), user("b".repeat(4000)), reply("c"), user("d"), reply("e"), user("f")];
    const out = await method.compact(input(messages, { estimate }));
    expect(seen).toHaveLength(0);
    expect(out.fallback?.error).toMatchObject({ code: "jev_low_gain", params: { reason: "no_calls" } });
  });
});
