// POLISH-083: how long a turn took and how fast the model wrote. Every request to the model is timed (sent,
// first output, end), the turn's requests are summed up when it ends `done`, sent as `turnStats` and saved on
// the turn's last reply.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage } from "@mariozechner/pi-ai";
import { localModel } from "./models.ts";
import type { ChatMessage, ServerMessage, TurnStats } from "./protocol.ts";
import { compareProtocol, supportsTurnStats } from "./protocol-compat.ts";
import { startServer, type DaemonServer } from "./server.ts";
import { SessionManager, type SessionRecord } from "./sessions.ts";
import { SessionStore } from "./store.ts";
import { createFakeLlm, deferred, type FakeLlm } from "./testing/fake-llm.ts";
import { TEST_TOKEN, TestClient } from "./testing/ws-client.ts";
import { createTools } from "./tools/index.ts";
import { isOutput, outputTokensOf, summarizeTurn, turnStatsOf } from "./turn-stats.ts";
import { SUMMARY_SYSTEM_PROMPT } from "./compaction/summary.ts";

function reply(content: AssistantMessage["content"], output = 0): AssistantMessage {
  return {
    role: "assistant",
    content,
    api: "openai-completions",
    provider: "local",
    model: "m",
    usage: { input: 0, output, cacheRead: 0, cacheWrite: 0, totalTokens: output, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "stop",
    timestamp: 0,
  };
}

describe("turn stats: pure helpers", () => {
  test("a turn of several requests: tokens and generation summed, the first request's wait, the whole span", () => {
    const stats = summarizeTurn(1000, [
      { sentAt: 1100, firstTokenAt: 1600, lastOutputAt: 2600, endAt: 2650, outputTokens: 40, estimated: false },
      { sentAt: 2700, firstTokenAt: 2900, lastOutputAt: 3900, endAt: 3900, outputTokens: 36, estimated: false },
    ]);
    // Generation is first to last output: the 50 ms to the end of the first reply (usage, done) is not.
    expect(stats).toEqual({ durationMs: 2900, outputTokens: 76, generationMs: 2000, firstTokenMs: 500, requests: 2, estimated: false });
  });

  test("one estimated request makes the turn's count estimated", () => {
    const stats = summarizeTurn(0, [
      { sentAt: 0, firstTokenAt: 10, lastOutputAt: 20, endAt: 20, outputTokens: 5, estimated: false },
      { sentAt: 30, firstTokenAt: 40, lastOutputAt: 50, endAt: 50, outputTokens: 7, estimated: true },
    ]);
    expect(stats?.estimated).toBe(true);
    expect(stats?.outputTokens).toBe(12);
  });

  test("no request, or no output at all: no stats", () => {
    expect(summarizeTurn(0, [])).toBeNull();
    expect(summarizeTurn(0, [{ sentAt: 0, endAt: 10, outputTokens: 0, estimated: false }])).toBeNull();
  });

  test("a reply in one piece (codex round 1): first and last output at once, generation 0 however late the end", () => {
    expect(summarizeTurn(0, [{ sentAt: 0, firstTokenAt: 300, lastOutputAt: 300, endAt: 2300, outputTokens: 50, estimated: false }])?.generationMs).toBe(0);
  });

  test("a first request that failed before any output (codex round 2): the wait is the next request's", () => {
    const stats = summarizeTurn(0, [
      { sentAt: 0, endAt: 900, outputTokens: 0, estimated: false },
      { sentAt: 5000, firstTokenAt: 5300, lastOutputAt: 6300, endAt: 6300, outputTokens: 20, estimated: false },
    ]);
    expect(stats).toMatchObject({ firstTokenMs: 300, requests: 2, outputTokens: 20, generationMs: 1000, durationMs: 6300 });
  });

  test("a first request whose output came only at its end, then a streamed one: the wait is the first one's (POLISH-084)", () => {
    const stats = summarizeTurn(0, [
      { sentAt: 0, endAt: 800, outputTokens: 4, estimated: false },
      { sentAt: 1000, firstTokenAt: 1100, lastOutputAt: 1500, endAt: 1500, outputTokens: 20, estimated: false },
    ]);
    expect(stats).toMatchObject({ firstTokenMs: 800, requests: 2, outputTokens: 24 });
  });

  test("a reply with no first output (all in the end): generation 0, the wait is the whole request", () => {
    expect(summarizeTurn(0, [{ sentAt: 5, endAt: 25, outputTokens: 3, estimated: true }])).toEqual({
      durationMs: 25,
      outputTokens: 3,
      generationMs: 0,
      firstTokenMs: 20,
      requests: 1,
      estimated: true,
    });
  });

  test("output tokens: the server's count, else an estimate of text, reasoning and tool calls", () => {
    expect(outputTokensOf(reply([{ type: "text", text: "hello world!" }], 9))).toEqual({ tokens: 9, estimated: false });
    // 12 ASCII characters at 4 per token.
    expect(outputTokensOf(reply([{ type: "text", text: "hello world!" }]))).toEqual({ tokens: 3, estimated: true });
    // 6 Cyrillic characters at 1.5 per token, 8 ASCII of reasoning at 4.
    expect(outputTokensOf(reply([{ type: "thinking", thinking: "abcdefgh" }, { type: "text", text: "привет" }]))).toEqual({ tokens: 6, estimated: true });
    expect(outputTokensOf(reply([{ type: "toolCall", id: "c", name: "read", arguments: { path: "a" } }])).tokens).toBe(4);
    expect(outputTokensOf(reply([]))).toEqual({ tokens: 0, estimated: false });
    // A short reply is at least one token (codex round 1): «Y» is a quarter by the estimate.
    expect(outputTokensOf(reply([{ type: "text", text: "Y" }]))).toEqual({ tokens: 1, estimated: true });
  });

  test("the first output: a piece of text or reasoning, or a tool call; not the start or an empty piece", () => {
    const partial = reply([]);
    expect(isOutput({ type: "start", partial })).toBe(false);
    expect(isOutput({ type: "text_start", contentIndex: 0, partial })).toBe(false);
    expect(isOutput({ type: "text_delta", contentIndex: 0, delta: "", partial })).toBe(false);
    expect(isOutput({ type: "text_delta", contentIndex: 0, delta: "a", partial })).toBe(true);
    expect(isOutput({ type: "thinking_delta", contentIndex: 0, delta: "a", partial })).toBe(true);
    expect(isOutput({ type: "toolcall_start", contentIndex: 0, partial })).toBe(true);
  });

  test("stats from a session file are checked field by field", () => {
    const good: TurnStats = { durationMs: 4200, outputTokens: 120, generationMs: 3100, firstTokenMs: 900, requests: 2, estimated: false };
    expect(turnStatsOf(good)).toEqual(good);
    expect(turnStatsOf({ ...good, extra: 1 })).toEqual(good);
    expect(turnStatsOf(null)).toBeUndefined();
    expect(turnStatsOf({ ...good, durationMs: -1 })).toBeUndefined();
    expect(turnStatsOf({ ...good, requests: 0 })).toBeUndefined();
    expect(turnStatsOf({ ...good, requests: 1.5 })).toBeUndefined();
    expect(turnStatsOf({ ...good, outputTokens: 0 })).toBeUndefined();
    expect(turnStatsOf({ ...good, estimated: "no" })).toBeUndefined();
    expect(turnStatsOf({ ...good, generationMs: Number.NaN })).toBeUndefined();
  });

  test("a daemon from protocol 5 sends turn stats; an older one does not", () => {
    expect(supportsTurnStats(compareProtocol(5))).toBe(true);
    expect(supportsTurnStats(compareProtocol(4))).toBe(false);
    expect(supportsTurnStats(compareProtocol(undefined))).toBe(false);
    expect(supportsTurnStats(null)).toBe(false);
  });
});

let root: string;
let project: string;
let store: SessionStore<SessionRecord>;
const servers: DaemonServer[] = [];
const clients: TestClient[] = [];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "agent-turn-stats-"));
  project = join(root, "project");
  store = new SessionStore<SessionRecord>(join(root, "home", "sessions"));
});

afterEach(async () => {
  for (const c of clients.splice(0)) c.close();
  for (const s of servers.splice(0)) await s.stop();
  await rm(root, { recursive: true, force: true });
});

async function startDaemon(llm: FakeLlm) {
  const manager = new SessionManager({
    streamFn: llm.streamFn,
    modelFactory: (id) => localModel(id, 4096, "http://llm.test/v1"),
    toolsFactory: createTools,
    store,
    taskTools: false,
  });
  await manager.restore();
  const server = startServer({
    manager,
    port: 0,
    probeModels: async () => ({ online: true, models: [{ id: "fake-model", contextWindow: 4096 }] }),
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
}

type Assistant = Extract<ChatMessage, { role: "assistant" }>;
const assistants = (messages: ChatMessage[]): Assistant[] => messages.filter((m): m is Assistant => m.role === "assistant");

/** Starts a session with `prompt` and waits for the turn to end with `status`. */
async function turn(d: Awaited<ReturnType<typeof startDaemon>>, prompt: string, status = "done") {
  d.client.send({ t: "create", inPlace: true, reqId: "r1", cwd: project, prompt });
  const { id } = await d.client.waitFor("created");
  await d.client.waitFor("session", (m) => m.session.id === id && m.session.status === status);
  return id;
}

const statsEvents = (c: TestClient, id: string) =>
  c.received.filter((m): m is Extract<ServerMessage, { t: "turnStats" }> => m.t === "turnStats" && m.id === id);

describe("turn stats: the session manager", () => {
  test("a request with known delays: wait for the first token, generation, the whole turn; estimated without usage", async () => {
    const llm = createFakeLlm();
    // 120 ms to the first chunk, then 3 more chunks 60 ms apart: generation about 180 ms.
    llm.reply({ text: ["Hello ", "there, ", "this is ", "a reply."], delayMs: 120, chunkDelayMs: 60 });
    const d = await startDaemon(llm);
    expect(d.init.protocolVersion).toBeGreaterThanOrEqual(5);
    const id = await turn(d, "hi");
    const [event] = statsEvents(d.client, id);
    expect(event).toBeDefined();
    const s = event!.stats;
    expect(s.requests).toBe(1);
    expect(s.estimated).toBe(true);
    // "Hello there, this is a reply." is 29 ASCII characters: 7 tokens.
    expect(s.outputTokens).toBe(7);
    expect(s.firstTokenMs).toBeGreaterThanOrEqual(110);
    expect(s.firstTokenMs).toBeLessThan(2000);
    expect(s.generationMs).toBeGreaterThanOrEqual(170);
    expect(s.generationMs).toBeLessThan(3000);
    expect(s.durationMs).toBeGreaterThanOrEqual(s.firstTokenMs + s.generationMs);
    expect(s.durationMs).toBeLessThan(5000);
    // The event names the reply it belongs to, and comes before the session is done.
    const replyMsg = d.client.received.find((m) => m.t === "message" && m.id === id && m.message.role === "assistant");
    expect(replyMsg?.t === "message" && replyMsg.message.timestamp).toBe(event!.timestamp);
    const at = d.client.received.indexOf(event!);
    const done = d.client.received.findIndex((m) => m.t === "session" && m.session.id === id && m.session.status === "done");
    expect(at).toBeLessThan(done);
    d.client.send({ t: "open", id });
    const snap = await d.client.waitFor("snapshot", (m) => m.id === id);
    expect(assistants(snap.messages)[0]!.turnStats).toEqual(s);
  });

  test("a turn of several requests: one line on the last reply, the server's counts summed", async () => {
    const llm = createFakeLlm();
    llm.reply(
      { text: ["Reading."], toolCalls: [{ name: "bash", args: { command: "true" } }], usage: { output: 20 }, delayMs: 50 },
      { text: ["Done", " now."], usage: { output: 30 }, delayMs: 30, chunkDelayMs: 40 },
    );
    const d = await startDaemon(llm);
    const id = await turn(d, "run it");
    const events = statsEvents(d.client, id);
    expect(events).toHaveLength(1);
    const s = events[0]!.stats;
    expect(s).toMatchObject({ requests: 2, outputTokens: 50, estimated: false });
    // The first request's own wait, not the second's.
    expect(s.firstTokenMs).toBeGreaterThanOrEqual(45);
    expect(s.generationMs).toBeGreaterThanOrEqual(35);
    // The whole turn: both waits, both generations and the tool call between them.
    expect(s.durationMs).toBeGreaterThanOrEqual(50 + 30 + 40);
    d.client.send({ t: "open", id });
    const list = assistants((await d.client.waitFor("snapshot", (m) => m.id === id)).messages);
    expect(list).toHaveLength(2);
    expect(list[0]!.turnStats).toBeUndefined();
    expect(list[1]!.turnStats).toEqual(s);
    expect(events[0]!.timestamp).toBe(list[1]!.timestamp);
  });

  test("a server count for one request and none for another: the turn is estimated", async () => {
    const llm = createFakeLlm();
    llm.reply({ toolCalls: [{ name: "bash", args: { command: "true" } }], usage: { output: 12 } }, { text: ["abcdefgh"] });
    const d = await startDaemon(llm);
    const id = await turn(d, "go");
    expect(statsEvents(d.client, id)[0]!.stats).toMatchObject({ requests: 2, outputTokens: 14, estimated: true });
  });

  test("a failed turn, a stopped turn and a turn with no output have no stats", async () => {
    const llm = createFakeLlm();
    llm.reply({ text: ["partial"], error: "boom" });
    const d = await startDaemon(llm);
    const failed = await turn(d, "fail", "error");
    expect(statsEvents(d.client, failed)).toHaveLength(0);

    const gate = deferred();
    llm.reply({ text: ["never"], gate: gate.promise });
    d.client.send({ t: "create", inPlace: true, reqId: "r2", cwd: project, prompt: "stop me" });
    const { id: stopped } = await d.client.waitFor("created", (m) => m.reqId === "r2");
    await llm.waitForCall(2);
    d.client.send({ t: "abort", id: stopped });
    await d.client.waitFor("session", (m) => m.session.id === stopped && m.session.status === "stopped");
    expect(statsEvents(d.client, stopped)).toHaveLength(0);

    llm.reply({ text: [] });
    d.client.send({ t: "create", inPlace: true, reqId: "r3", cwd: project, prompt: "say nothing" });
    const { id: empty } = await d.client.waitFor("created", (m) => m.reqId === "r3");
    await d.client.waitFor("session", (m) => m.session.id === empty && m.session.status === "done");
    expect(statsEvents(d.client, empty)).toHaveLength(0);
    for (const id of [failed, stopped, empty]) {
      d.client.send({ t: "open", id });
      const snap = await d.client.waitFor("snapshot", (m) => m.id === id);
      expect(assistants(snap.messages).every((m) => m.turnStats === undefined)).toBe(true);
    }
  });

  test("each turn has its own stats; they are saved and come back after a restart", async () => {
    const llm = createFakeLlm();
    llm.reply({ text: ["one"], usage: { output: 4 } }, { text: ["two", " more"], usage: { output: 9 }, chunkDelayMs: 30 });
    const d1 = await startDaemon(llm);
    const id = await turn(d1, "first");
    d1.client.send({ t: "prompt", id, text: "second" });
    await d1.client.waitFor("turnStats", (m) => m.id === id && m.stats.outputTokens === 9);
    const events = statsEvents(d1.client, id);
    expect(events.map((e) => e.stats.outputTokens)).toEqual([4, 9]);
    expect(events.every((e) => e.stats.requests === 1)).toBe(true);
    await stopDaemon(d1);

    const [record] = await store.load();
    const saved = record!.messages.filter((m) => m.role === "assistant").map((m) => (m as { turnStats?: TurnStats }).turnStats);
    expect(saved).toEqual(events.map((e) => e.stats));

    const d2 = await startDaemon(createFakeLlm());
    d2.client.send({ t: "open", id });
    const list = assistants((await d2.client.waitFor("snapshot", (m) => m.id === id)).messages);
    expect(list.map((m) => m.turnStats)).toEqual(events.map((e) => e.stats));
  });
});

describe("turn stats: outages, overflows and failed saves (codex round 1)", () => {
  const managers: SessionManager[] = [];
  afterEach(async () => {
    for (const m of managers.splice(0)) await m.shutdown();
  });

  function setup(llm: FakeLlm | ((...a: Parameters<FakeLlm["streamFn"]>) => ReturnType<FakeLlm["streamFn"]>), opts: Partial<ConstructorParameters<typeof SessionManager>[0]> = {}) {
    const events: ServerMessage[] = [];
    const manager = new SessionManager({
      streamFn: typeof llm === "function" ? llm : llm.streamFn,
      modelFactory: (id) => localModel(id, 100_000, "http://llm.test/v1"),
      toolsFactory: createTools,
      taskTools: false,
      ...opts,
    });
    managers.push(manager);
    manager.subscribe((m) => events.push(m));
    return { manager, events };
  }

  function settled(m: SessionManager, id: string, statuses = ["done", "error", "stopped"]): Promise<string> {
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

  const statsOf = (events: ServerMessage[], id: string) => events.filter((e): e is Extract<ServerMessage, { t: "turnStats" }> => e.t === "turnStats" && e.id === id);

  test("a turn its server cut goes on after the server is back: one line with every request, from the user's prompt", async () => {
    const llm = createFakeLlm();
    llm.reply(
      { toolCalls: [{ name: "bash", args: { command: "true" } }], usage: { output: 10 } },
      { error: "fetch failed: ECONNREFUSED" },
      { text: ["Back."], usage: { output: 20 } },
    );
    let online = false;
    const { manager, events } = setup(llm);
    manager.setConnectionProbe("local", async () => online);
    const before = Date.now();
    const s = await manager.create({ cwd: root, prompt: "go", model: "m", inPlace: true, permissionMode: "bypass" });
    for (let i = 0; i < 100 && manager.get(s.id)?.queueReason?.code !== "connection_offline"; i++) await new Promise((r) => setTimeout(r, 10));
    expect(manager.get(s.id)?.queueReason?.code).toBe("connection_offline");
    await new Promise((r) => setTimeout(r, 150));
    online = true;
    manager.setConnectionOnline("local", true);
    expect(await settled(manager, s.id)).toBe("done");
    const [event, more] = statsOf(events, s.id);
    expect(more).toBeUndefined();
    // The tool call's request, the one the outage failed, the one after it.
    expect(event!.stats).toMatchObject({ requests: 3, outputTokens: 30 });
    // From the prompt, the wait for the server included.
    expect(event!.stats.durationMs).toBeGreaterThanOrEqual(150);
    expect(event!.stats.durationMs).toBeLessThanOrEqual(Date.now() - before);
  });

  test("a stopped wait for the server ends the turn: the next prompt starts a new one", async () => {
    const llm = createFakeLlm();
    llm.reply({ text: ["One."], usage: { output: 7 } }, { error: "fetch failed: ECONNREFUSED" }, { text: ["Two."], usage: { output: 3 } });
    const { manager, events } = setup(llm);
    manager.setConnectionProbe("local", async () => false);
    const s = await manager.create({ cwd: root, prompt: "first", model: "m", inPlace: true, permissionMode: "bypass" });
    expect(await settled(manager, s.id)).toBe("done");
    manager.prompt(s.id, "second");
    for (let i = 0; i < 100 && manager.get(s.id)?.queueReason?.code !== "connection_offline"; i++) await new Promise((r) => setTimeout(r, 10));
    manager.abort(s.id);
    expect(await settled(manager, s.id, ["stopped"])).toBe("stopped");
    manager.setConnectionProbe("local", null);
    manager.setConnectionOnline("local", true);
    manager.prompt(s.id, "third");
    expect(await settled(manager, s.id, ["done"])).toBe("done");
    // The first turn's line, then the third turn's own: the stopped one's request does not carry over.
    expect(statsOf(events, s.id).map((e) => [e.stats.requests, e.stats.outputTokens])).toEqual([[1, 7], [1, 3]]);
  });

  test("an overflow the daemon recovers from: the reply's wait is timed from the repeated request", async () => {
    const main = createFakeLlm();
    const summary = createFakeLlm();
    const { manager, events } = setup((model, context, options) =>
      context.systemPrompt === SUMMARY_SYSTEM_PROMPT ? summary.streamFn(model, context, options) : main.streamFn(model, context, options),
    );
    const pad = `\n${"Some context for the task. ".repeat(60)}`;
    main.reply({ text: ["First answer."], usage: { output: 5 } });
    const s = await manager.create({ cwd: root, prompt: "first task" + pad, model: "m", inPlace: true, permissionMode: "bypass" });
    await settled(manager, s.id);
    main.reply({ error: "400 tokens to keep from the initial prompt is greater than the context length" }, { text: ["Second", " answer."], usage: { output: 9 }, delayMs: 40, chunkDelayMs: 40 });
    summary.reply({ text: ["SUMMARY."], delayMs: 800 });
    manager.prompt(s.id, "second task");
    expect(await settled(manager, s.id)).toBe("done");
    const second = statsOf(events, s.id)[1]!.stats;
    expect(second).toMatchObject({ requests: 1, outputTokens: 9 });
    // The 800 ms summary is in the turn, not in the wait for the first token (40 ms).
    expect(second.firstTokenMs).toBeLessThan(700);
    expect(second.durationMs).toBeGreaterThanOrEqual(800);
    expect(second.generationMs).toBeGreaterThanOrEqual(35);
  });

  test("while the turn's save is under way a snapshot has no stats; the event and snapshots have them after it", async () => {
    const llm = createFakeLlm();
    llm.reply({ text: ["Done."], usage: { output: 4 } });
    const gate = deferred();
    let hold = false;
    const store = {
      load: async () => [],
      save: async (r: SessionRecord) => {
        if (hold && r.status === "done") await gate.promise;
      },
      delete: async () => {},
    } as unknown as SessionStore<SessionRecord>;
    const { manager, events } = setup(llm, { store });
    hold = true;
    const s = await manager.create({ cwd: root, prompt: "go", model: "m", inPlace: true, permissionMode: "bypass" });
    for (let i = 0; i < 200 && !manager.snapshot(s.id).some((m) => m.role === "assistant"); i++) await new Promise((r) => setTimeout(r, 5));
    await new Promise((r) => setTimeout(r, 20));
    expect(manager.snapshot(s.id).filter((m) => m.role === "assistant").map((m) => m.role === "assistant" && m.turnStats)).toEqual([undefined]);
    expect(statsOf(events, s.id)).toHaveLength(0);
    gate.resolve();
    expect(await settled(manager, s.id, ["done"])).toBe("done");
    expect(statsOf(events, s.id)).toHaveLength(1);
    const reply = manager.snapshot(s.id).find((m) => m.role === "assistant");
    expect(reply?.role === "assistant" && reply.turnStats).toEqual(statsOf(events, s.id)[0]!.stats);
  });

  test("a turn whose save is slow keeps its own stats when the next turn ends first", async () => {
    const llm = createFakeLlm();
    llm.reply({ text: ["One."], usage: { output: 3 } }, { text: ["Two."], usage: { output: 8 } });
    const gate = deferred();
    let held = 0;
    const store = {
      load: async () => [],
      save: async (r: SessionRecord) => {
        if (r.status === "done" && held++ === 0) await gate.promise;
      },
      delete: async () => {},
    } as unknown as SessionStore<SessionRecord>;
    const { manager, events } = setup(llm, { store });
    const s = await manager.create({ cwd: root, prompt: "first", model: "m", inPlace: true, permissionMode: "bypass" });
    for (let i = 0; i < 200 && held === 0; i++) await new Promise((r) => setTimeout(r, 5));
    manager.prompt(s.id, "second");
    for (let i = 0; i < 200 && manager.snapshot(s.id).filter((m) => m.role === "assistant").length < 2; i++) await new Promise((r) => setTimeout(r, 5));
    await new Promise((r) => setTimeout(r, 30));
    gate.resolve();
    expect(await settled(manager, s.id, ["done"])).toBe("done");
    for (let i = 0; i < 100 && statsOf(events, s.id).length < 2; i++) await new Promise((r) => setTimeout(r, 5));
    const replies = manager.snapshot(s.id).filter((m): m is Extract<ChatMessage, { role: "assistant" }> => m.role === "assistant");
    // Each event names its own reply and carries that turn's count.
    const byReply = new Map(statsOf(events, s.id).map((e) => [e.timestamp, e.stats.outputTokens]));
    expect(replies.map((m) => byReply.get(m.timestamp))).toEqual([3, 8]);
    expect(replies.map((m) => m.turnStats?.outputTokens)).toEqual([3, 8]);
  });

  test("a turn whose save failed sends no stats and keeps none", async () => {
    const llm = createFakeLlm();
    llm.reply({ text: ["Done."], usage: { output: 4 } });
    const records: SessionRecord[] = [];
    let fail = false;
    const store = {
      load: async () => [],
      save: async (r: SessionRecord) => {
        if (fail && r.status === "done") throw new Error("disk full");
        records.push(structuredClone(r));
      },
      delete: async () => {},
    } as unknown as SessionStore<SessionRecord>;
    const { manager, events } = setup(llm, { store });
    fail = true;
    const s = await manager.create({ cwd: root, prompt: "go", model: "m", inPlace: true, permissionMode: "bypass" });
    expect(await settled(manager, s.id)).toBe("error");
    expect(manager.get(s.id)?.error?.code).toBe("save_failed");
    expect(statsOf(events, s.id)).toHaveLength(0);
    expect(manager.snapshot(s.id).some((m) => m.role === "assistant" && m.turnStats)).toBe(false);
  });
});
