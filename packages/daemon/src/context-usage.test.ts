// How full a session's context is, by category (PANEL-090): the split, the sum, and the moments it is measured
// (a reply, a compaction, cut results, a change of the model, the threshold). The LLM is a fake `streamFn`.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { AgentTool, StreamFn } from "@mariozechner/pi-agent-core";
import type { Model } from "@mariozechner/pi-ai";
import { Type } from "typebox";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { contextUsage, share } from "./compaction/context-usage.ts";
import { estimateMessage } from "./compaction/core.ts";
import { SUMMARY_SYSTEM_PROMPT } from "./compaction/summary.ts";
import { localModel } from "./models.ts";
import type { ContextUsage, ServerMessage } from "./protocol.ts";
import { SessionManager, type SessionManagerOptions, type SessionRecord } from "./sessions.ts";
import { createFakeLlm, deferred } from "./testing/fake-llm.ts";

let root: string;
const managers: SessionManager[] = [];

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "gremlin-context-")));
});

afterEach(async () => {
  for (const m of managers.splice(0)) await m.shutdown();
  await rm(root, { recursive: true, force: true });
});

const params = Type.Object({ lines: Type.Integer() });
const dump: AgentTool<typeof params> = {
  name: "dump",
  label: "Dump",
  description: "numbered lines",
  parameters: params,
  execute: async (_id, p) => ({
    content: [{ type: "text", text: Array.from({ length: p.lines }, (_, i) => `${i + 1}\tmeasurement ${i + 1}, latency 123 ms, ok`).join("\n") }],
    details: {},
  }),
};

const WINDOWS: Record<string, number> = { small: 4000 };
const modelOf = (modelId: string, connectionId: string): Model<any> => ({
  ...localModel(modelId, WINDOWS[modelId] ?? 100_000, `http://${connectionId}.test/v1`),
  provider: connectionId,
});

function memoryStore() {
  const records = new Map<string, SessionRecord>();
  return {
    records,
    load: async () => [...records.values()].map((r) => structuredClone(r)),
    save: async (r: SessionRecord) => void records.set(r.id, structuredClone(r)),
    delete: async (id: string) => void records.delete(id),
  };
}

function setup(opts: Partial<SessionManagerOptions> = {}) {
  const main = createFakeLlm();
  const summary = createFakeLlm();
  const streamFn: StreamFn = (model, context, options) =>
    context.systemPrompt === SUMMARY_SYSTEM_PROMPT ? summary.streamFn(model, context, options) : main.streamFn(model, context, options);
  const events: ServerMessage[] = [];
  const manager = new SessionManager({
    streamFn,
    modelFactory: modelOf,
    connections: [{ id: "a" }],
    toolsFactory: () => [dump],
    taskTools: false,
    systemPrompt: "You are a test agent. ".repeat(20),
    ...opts,
  });
  managers.push(manager);
  manager.subscribe((m) => events.push(m));
  const create = (prompt: string, model = "m1") => manager.create({ cwd: root, prompt, model, connectionId: "a", inPlace: true, permissionMode: "bypass" });
  return { manager, main, summary, events, create };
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

const used = (c: ContextUsage) => c.categories.messages + c.categories.toolOutput + c.categories.tools + c.categories.mcpTools + c.categories.systemPrompt;
/** The parts add up: the used ones to `tokens`, all of them to the window (unless over it). */
function expectSums(c: ContextUsage) {
  expect(used(c)).toBe(c.tokens);
  if (c.tokens <= c.window) expect(used(c) + c.categories.buffer + c.categories.free).toBe(c.window);
}
const usageEvents = (events: ServerMessage[], id: string) =>
  events.filter((e): e is Extract<ServerMessage, { t: "contextUsage" }> => e.t === "contextUsage" && e.id === id).map((e) => e.context);

describe("the split", () => {
  test("share: whole numbers in proportion that add up to the total", () => {
    expect(share([1, 1, 1], 10)).toEqual([4, 3, 3]);
    expect(share([3, 0, 1], 7)).toEqual([5, 0, 2]);
    expect(share([0, 0], 5)).toEqual([5, 0]);
    for (const total of [0, 1, 17, 12345]) expect(share([0.3, 7, 2.2, 9, 1], total).reduce((a, b) => a + b, 0)).toBe(total);
  });

  test("by category: messages, tool output, own and MCP tools, the system prompt, the buffer, free", () => {
    const user = { role: "user" as const, content: "hello ".repeat(100), timestamp: 1 };
    const result = { role: "toolResult" as const, toolCallId: "c", toolName: "dump", content: [{ type: "text" as const, text: "x".repeat(800) }], isError: false, timestamp: 2 };
    const c = contextUsage({
      view: [user, result],
      systemPrompt: "p".repeat(400),
      tools: [{ name: "read", description: "r".repeat(200) }],
      mcpTools: [{ name: "mcp__x__y", description: "m".repeat(400) }],
      tokens: 1000,
      window: 10_000,
      threshold: 80,
    });
    expectSums(c);
    expect(c).toMatchObject({ window: 10_000, tokens: 1000, threshold: 80, autoCompactAt: 8000 });
    expect(c.categories.buffer).toBe(2000);
    expect(c.categories.free).toBe(7000);
    // In proportion to the estimates.
    expect(c.categories.toolOutput / c.categories.messages).toBeCloseTo(estimateMessage(result) / estimateMessage(user), 1);
    expect(c.categories.mcpTools).toBeGreaterThan(c.categories.tools);
    expect(c.categories.systemPrompt).toBeGreaterThan(0);
  });

  test("an earlier auto-compaction level (room for the reply after tool results) moves the buffer with it", () => {
    const c = contextUsage({ view: [], systemPrompt: "s", tools: [], mcpTools: [], window: 4000, threshold: 80, tokens: 1000, autoCompactAt: 3000 });
    expect(c).toMatchObject({ autoCompactAt: 3000, categories: { buffer: 1000, free: 2000 } });
    expect(contextUsage({ view: [], systemPrompt: "s", tools: [], mcpTools: [], window: 4000, threshold: 80, tokens: 1000, autoCompactAt: Infinity }).autoCompactAt).toBe(3200);
  });

  test("the level is the first whole fill that compacts (codex round 2)", () => {
    const c = contextUsage({ view: [], systemPrompt: "s", tools: [], mcpTools: [], window: 32_768, threshold: 80, tokens: 0 });
    // 26214.4: a fill of 26214 does not compact yet.
    expect(c.autoCompactAt).toBe(26_215);
    expect(c.categories.buffer).toBe(32_768 - 26_215);
  });

  test("past the threshold the buffer shrinks; over the window nothing is free", () => {
    const base = { view: [], systemPrompt: "s", tools: [], mcpTools: [], window: 1000, threshold: 80 };
    const past = contextUsage({ ...base, tokens: 900 });
    expect(past.categories).toMatchObject({ buffer: 100, free: 0, systemPrompt: 900 });
    expectSums(past);
    const over = contextUsage({ ...base, tokens: 1300 });
    expect(over.categories).toMatchObject({ buffer: 0, free: 0 });
    expect(used(over)).toBe(1300);
  });
});

describe("in a session", () => {
  test("a new session has its context measured; a reply's count is the total, an event says each change", async () => {
    const { manager, main, events, create } = setup();
    const s = await create("first task");
    expect(s.context).toMatchObject({ window: 100_000, threshold: 80, autoCompactAt: 80_000 });
    expectSums(s.context!);
    main.reply({ text: ["First answer."], usage: { input: 5000, output: 20 } });
    await settled(manager, s.id);
    const c = manager.get(s.id)!.context!;
    // The server's count of the last request and its reply.
    expect(c.tokens).toBe(5020);
    expectSums(c);
    expect(c.categories.messages).toBeGreaterThan(0);
    expect(c.categories.tools).toBeGreaterThan(0);
    expect(c.categories.systemPrompt).toBeGreaterThan(0);
    expect(c.categories.mcpTools).toBe(0);
    expect(usageEvents(events, s.id).at(-1)).toEqual(c);
    // The `session` events carry it as well.
    const last = events.filter((e) => e.t === "session" && e.session.id === s.id).at(-1) as Extract<ServerMessage, { t: "session" }>;
    expect(last.session.context).toEqual(c);
  });

  test("tool results count as tool output", async () => {
    const { manager, main, create } = setup();
    main.reply({ toolCalls: [{ name: "dump", args: { lines: 200 } }] }, { text: ["done"] });
    const s = await create("dump it");
    await settled(manager, s.id);
    const c = manager.get(s.id)!.context!;
    expectSums(c);
    expect(c.categories.toolOutput).toBeGreaterThan(c.categories.messages);
  });

  test("after a compaction: the fill of the new view, the sums hold", async () => {
    const { manager, main, summary, events, create } = setup();
    main.reply({ text: ["First answer. " + "Long details. ".repeat(400)], usage: { input: 3000, output: 2000 } });
    const s = await create("first task " + "Some context for the task. ".repeat(60));
    await settled(manager, s.id);
    const before = manager.get(s.id)!.context!;
    expect(before.tokens).toBe(5000);
    summary.reply({ text: ["SUMMARY by hand."] });
    await manager.compact(s.id);
    const after = manager.get(s.id)!.context!;
    expect(after.tokens).toBeLessThan(before.tokens);
    expectSums(after);
    // Heard before the compaction's end.
    const order = events.filter((e) => (e.t === "contextUsage" && e.id === s.id) || e.t === "compactionEnd").map((e) => e.t);
    expect(order.slice(-2)).toEqual(["contextUsage", "compactionEnd"]);
  });

  test("after cut results: the tool output is the cut one, within the window", async () => {
    const { manager, main, create } = setup();
    main.reply({ toolCalls: [{ name: "dump", args: { lines: 2000 } }] }, { text: ["done"] });
    const s = await create("dump it", "small");
    await settled(manager, s.id);
    const snap = manager.snapshot(s.id).find((m) => m.role === "toolResult")!;
    expect(snap.role === "toolResult" && snap.truncated).toBeTruthy();
    const c = manager.get(s.id)!.context!;
    expectSums(c);
    expect(c.window).toBe(4000);
    expect(c.tokens).toBeLessThanOrEqual(4000);
  });

  test("a change of the model: the new window at once", async () => {
    const { manager, main, events, create } = setup();
    main.reply({ text: ["ok"], usage: { input: 1000, output: 10 } });
    const s = await create("task");
    await settled(manager, s.id);
    await manager.setModel(s.id, { connectionId: "a", modelId: "small" });
    const c = manager.get(s.id)!.context!;
    expect(c).toMatchObject({ window: 4000, autoCompactAt: 3200 });
    expectSums(c);
    const last = events.filter((e) => e.t === "session" && e.session.id === s.id).at(-1) as Extract<ServerMessage, { t: "session" }>;
    expect(last.session.context?.window).toBe(4000);
    // The dedicated event too (codex round 1).
    expect(usageEvents(events, s.id).at(-1)?.window).toBe(4000);
  });

  test("a scan that finds the window: idle sessions on that connection are measured with it (codex round 1)", async () => {
    const { manager, events, create } = setup();
    const s = await create("task");
    await settled(manager, s.id);
    expect(manager.get(s.id)!.context!.window).toBe(100_000);
    WINDOWS.m1 = 64_000;
    try {
      manager.refreshModelWindows("other");
      expect(manager.get(s.id)!.context!.window).toBe(100_000);
      manager.refreshModelWindows("a");
      expect(manager.get(s.id)!.context).toMatchObject({ window: 64_000, autoCompactAt: 51_200 });
      expect(usageEvents(events, s.id).at(-1)?.window).toBe(64_000);
    } finally {
      delete WINDOWS.m1;
    }
  });

  test("a window found during a turn applies once the turn ends (codex round 2)", async () => {
    const { manager, main, create } = setup();
    const gate = deferred();
    main.reply({ text: ["done"], gate: gate.promise });
    const s = await create("task");
    WINDOWS.m1 = 64_000;
    try {
      // The turn is under way: its model stays.
      manager.refreshModelWindows("a");
      expect(manager.get(s.id)!.context!.window).toBe(100_000);
      gate.resolve();
      await settled(manager, s.id);
      expect(manager.get(s.id)!.context!.window).toBe(64_000);
    } finally {
      delete WINDOWS.m1;
    }
  });

  test("prompts kept in the transcript of a stopped queued session are measured (codex round 1)", async () => {
    const { manager, main, create } = setup({ maxConcurrent: 1 });
    const gate = deferred();
    main.reply({ text: ["first done"], gate: gate.promise });
    const busy = await create("first");
    const s = await create("second " + "word ".repeat(2000));
    const before = manager.get(s.id)!.context!.tokens;
    manager.abort(s.id);
    await settled(manager, s.id);
    expect(manager.snapshot(s.id)).toMatchObject([{ role: "user" }]);
    expect(manager.get(s.id)!.context!.tokens).toBeGreaterThan(before + 1000);
    gate.resolve();
    await settled(manager, busy.id);
  });

  test("a changed threshold: measured again for every session", async () => {
    let threshold = 80;
    const { manager, events, create } = setup({ compactionThreshold: () => threshold });
    const s = await create("task");
    await settled(manager, s.id);
    threshold = 50;
    manager.remeasureContext();
    expect(manager.get(s.id)!.context).toMatchObject({ threshold: 50, autoCompactAt: 50_000 });
    expect(usageEvents(events, s.id).at(-1)!.threshold).toBe(50);
  });

  test("a session's own threshold: only for it, over the settings', kept after a restart", async () => {
    const store = memoryStore();
    const { manager, events, create } = setup({ store, compactionThreshold: () => 60 });
    const s = await create("task");
    const other = await create("other");
    await settled(manager, s.id);
    await settled(manager, other.id);
    expect(await manager.setCompactAt(s.id, 90)).toBe(90);
    expect(manager.get(s.id)).toMatchObject({ compactAt: 90, context: { threshold: 90, autoCompactAt: 90_000 } });
    expect(usageEvents(events, s.id).at(-1)).toMatchObject({ threshold: 90, autoCompactAt: 90_000 });
    expect(events.at(-1)).toMatchObject({ t: "session", session: { id: s.id, compactAt: 90, context: { threshold: 90 } } });
    expect(manager.get(other.id)!.context!.threshold).toBe(60);
    for (const bad of [49, 91, 72.5, "80", null]) await expect(manager.setCompactAt(s.id, bad)).rejects.toMatchObject({ code: "invalid_message" });
    await manager.shutdown();
    // A value out of the range in the file is dropped: the settings' threshold.
    store.records.set(other.id, { ...store.records.get(other.id)!, compactAt: 5 });
    const second = setup({ store, compactionThreshold: () => 60 });
    await second.manager.restore();
    expect(second.manager.get(s.id)!.context!.threshold).toBe(90);
    expect(second.manager.get(other.id)!.compactAt).toBeUndefined();
    expect(second.manager.get(other.id)!.context!.threshold).toBe(60);
  });

  test("the session's own threshold decides when it compacts", async () => {
    const { manager, main, summary, events, create } = setup({ compactionThreshold: () => 60 });
    for (const text of ["one", "two", "three"]) main.reply({ text: [text], usage: { input: 70_000, output: 10 } });
    summary.reply({ text: ["SUMMARY"] });
    const s = await create("task");
    await settled(manager, s.id);
    await manager.setCompactAt(s.id, 90);
    manager.prompt(s.id, "again");
    await settled(manager, s.id);
    expect(events.some((e) => e.t === "compactionStart")).toBe(false);
    await manager.setCompactAt(s.id, 50);
    manager.prompt(s.id, "and again");
    await settled(manager, s.id);
    expect(events.some((e) => e.t === "compactionStart" && e.trigger === "auto")).toBe(true);
  });

  test("never saved; measured again after a restart", async () => {
    const store = memoryStore();
    const first = setup({ store });
    first.main.reply({ text: ["ok"], usage: { input: 2234, output: 6 } });
    const s = await first.create("task");
    await settled(first.manager, s.id);
    await first.manager.shutdown();
    expect(store.records.get(s.id)!.context).toBeUndefined();
    const second = setup({ store });
    await second.manager.restore();
    expect(second.manager.get(s.id)!.context!.tokens).toBe(2240);
  });
});
