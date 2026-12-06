// Changing the model of an open session (POLISH-085): between turns and during one, another connection and its
// queue, a smaller window and the compaction before the next request, the record across a restart, chips.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { AgentTool, StreamFn } from "@mariozechner/pi-agent-core";
import type { Context, Model } from "@mariozechner/pi-ai";
import { Type } from "typebox";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SUMMARY_SYSTEM_PROMPT } from "./compaction/summary.ts";
import { DaemonError } from "./errors.ts";
import { gitOk } from "./git.ts";
import { localModel } from "./models.ts";
import type { ChatMessage, ServerMessage, SessionMeta, SessionStatus } from "./protocol.ts";
import { SessionManager, type SessionManagerOptions, type SessionRecord } from "./sessions.ts";
import { createFakeLlm, deferred, type FakeLlm } from "./testing/fake-llm.ts";

const GIT_ENV: Record<string, string> = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.invalid",
};
const savedEnv: Record<string, string | undefined> = {};

let root: string;
const managers: SessionManager[] = [];

beforeEach(async () => {
  for (const [k, v] of Object.entries(GIT_ENV)) {
    savedEnv[k] = process.env[k];
    process.env[k] = v;
  }
  root = await realpath(await mkdtemp(join(tmpdir(), "gremlin-switch-")));
});

afterEach(async () => {
  for (const m of managers.splice(0)) await m.shutdown();
  await rm(root, { recursive: true, force: true });
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

/** Context windows by model id; anything else has 100k. */
const WINDOWS: Record<string, number> = { small: 2000 };

/** The model a session gets: provider = connection, so a model of another connection is another model to pi. */
const modelOf = (modelId: string, connectionId: string): Model<any> => ({
  ...localModel(modelId, WINDOWS[modelId] ?? 100_000, `http://${connectionId}.test/v1`),
  provider: connectionId,
});

/** In-memory store shared by managers, like the files a restarted daemon reads. */
function memoryStore() {
  const records = new Map<string, SessionRecord>();
  return {
    records,
    load: async () => [...records.values()].map((r) => structuredClone(r)),
    save: async (r: SessionRecord) => void records.set(r.id, structuredClone(r)),
    delete: async (id: string) => void records.delete(id),
  };
}

const echoParams = Type.Object({ text: Type.String() });
const echo: AgentTool<typeof echoParams> = {
  name: "echo",
  label: "Echo",
  description: "echo text",
  parameters: echoParams,
  execute: async (_id, params) => ({ content: [{ type: "text", text: `echo: ${params.text}` }], details: {} }),
};

interface Call {
  /** `<connection>/<model>` of the request. */
  model: string;
  context: Context;
}

function setup(opts: Partial<SessionManagerOptions> = {}) {
  const main = createFakeLlm();
  const summary = createFakeLlm();
  const calls: Call[] = [];
  const streamFn: StreamFn = (model, context, options) => {
    if (context.systemPrompt === SUMMARY_SYSTEM_PROMPT) return summary.streamFn(model, context, options);
    calls.push({ model: `${model.provider}/${model.id}`, context });
    return main.streamFn(model, context, options);
  };
  const events: ServerMessage[] = [];
  const manager = new SessionManager({
    streamFn,
    modelFactory: modelOf,
    connections: [{ id: "a" }, { id: "b" }],
    toolsFactory: () => [echo],
    taskTools: false,
    // Groups on demand (TOOL-173): the drawing tools wait for `tools_enable`, the small window fits again.
    toolGroups: {},
    ...opts,
  });
  managers.push(manager);
  manager.subscribe((m) => events.push(m));
  const create = (prompt: string, connectionId = "a", model = "m1") =>
    manager.create({ cwd: root, prompt, model, connectionId, inPlace: true, permissionMode: "bypass" });
  return { manager, main, summary, calls, events, create };
}

async function until<T>(fn: () => T | undefined | false, what: string): Promise<T> {
  for (let i = 0; i < 1000; i++) {
    const v = fn();
    if (v) return v;
    await Bun.sleep(2);
  }
  throw new Error(`timeout: ${what}`);
}

const statusIs = (m: SessionManager, id: string, status: SessionStatus) =>
  until(() => m.get(id)?.status === status && m.get(id), `session ${id} is ${status} (now ${m.get(id)?.status})`);

const changesOf = (snapshot: ChatMessage[]) => snapshot.filter((m) => m.role === "modelChange");

describe("setModel between turns", () => {
  test("applies at once: the next turn runs on the new model of the same connection; the transcript marks the change", async () => {
    const { manager, calls, events, create } = setup();
    const s = await create("first");
    await statusIs(manager, s.id, "done");
    const before = manager.get(s.id)!.updatedAt;

    const result = await manager.setModel(s.id, { connectionId: "a", modelId: "m2" });
    expect(result).toEqual({ model: { connectionId: "a", modelId: "m2" }, pending: false });
    const meta = manager.get(s.id)!;
    expect(meta.model).toEqual({ connectionId: "a", modelId: "m2" });
    expect(meta.pendingModel).toBeUndefined();
    // Not activity: the sidebar order stays.
    expect(meta.updatedAt).toBe(before);
    const change = { role: "modelChange", from: { connectionId: "a", modelId: "m1" }, to: { connectionId: "a", modelId: "m2" } };
    expect(events.filter((e) => e.t === "message" && e.message.role === "modelChange")).toEqual([
      { t: "message", id: s.id, message: { ...change, timestamp: expect.any(Number) } as ChatMessage },
    ]);
    expect(manager.snapshot(s.id).map((m) => m.role)).toEqual(["user", "assistant", "modelChange"]);

    manager.prompt(s.id, "second");
    await statusIs(manager, s.id, "done");
    expect(calls.map((c) => c.model)).toEqual(["a/m1", "a/m2"]);
    // The history goes along: the new model sees the first turn.
    expect(calls[1]!.context.messages.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
    expect(manager.snapshot(s.id).map((m) => m.role)).toEqual(["user", "assistant", "modelChange", "user", "assistant"]);
  });

  test("the same model changes nothing; the transcript gets no entry", async () => {
    const { manager, events, create } = setup();
    const s = await create("first");
    await statusIs(manager, s.id, "done");
    expect(await manager.setModel(s.id, { connectionId: "a", modelId: "m1" })).toEqual({ model: { connectionId: "a", modelId: "m1" }, pending: false });
    expect(changesOf(manager.snapshot(s.id))).toEqual([]);
    expect(events.some((e) => e.t === "message" && e.message.role === "modelChange")).toBe(false);
  });

  test("errors: an unknown session, a connection the daemon does not know", async () => {
    const { manager, create } = setup();
    const s = await create("first");
    await statusIs(manager, s.id, "done");
    expect(manager.setModel("nope", { connectionId: "a", modelId: "m2" })).rejects.toMatchObject({ code: "unknown_session" });
    const err = await manager.setModel(s.id, { connectionId: "gone", modelId: "m2" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DaemonError);
    expect(err).toMatchObject({ code: "unknown_connection", params: { id: "gone" } });
    expect(manager.get(s.id)!.model).toEqual({ connectionId: "a", modelId: "m1" });
  });

  test("a failed save fails the command; the change holds in memory and a retry saves it", async () => {
    const store = memoryStore();
    let failing = false;
    const { manager, create } = setup({
      store: { ...store, save: async (r) => (failing ? Promise.reject(new Error("disk full")) : store.save(r)) },
    });
    const s = await create("first");
    await statusIs(manager, s.id, "done");
    failing = true;
    expect(manager.setModel(s.id, { connectionId: "b", modelId: "m2" })).rejects.toMatchObject({ code: "save_failed" });
    await until(() => manager.get(s.id)!.model.modelId === "m2", "in memory");
    failing = false;
    await manager.setModel(s.id, { connectionId: "b", modelId: "m2" });
    expect(store.records.get(s.id)!.model).toEqual({ connectionId: "b", modelId: "m2" });
    expect(store.records.get(s.id)!.modelChanges).toHaveLength(1);
  });
});

describe("setModel during a turn", () => {
  test("waits for the turn: its requests stay on the old model, the next turn runs on the new one", async () => {
    const { manager, main, calls, create } = setup();
    const gate = deferred();
    main.reply({ gate: gate.promise, toolCalls: [{ name: "echo", args: { text: "x" } }] }, { text: ["step two"] }, { text: ["next turn"] });
    const s = await create("first");
    await until(() => calls.length === 1, "first request");

    const result = await manager.setModel(s.id, { connectionId: "b", modelId: "m2" });
    expect(result).toEqual({ model: { connectionId: "a", modelId: "m1" }, pending: true });
    expect(manager.get(s.id)).toMatchObject({ model: { connectionId: "a", modelId: "m1" }, pendingModel: { connectionId: "b", modelId: "m2" } });
    expect(changesOf(manager.snapshot(s.id))).toEqual([]);

    gate.resolve();
    await statusIs(manager, s.id, "done");
    // Both requests of the turn on the old model (no change inside a turn).
    expect(calls.map((c) => c.model)).toEqual(["a/m1", "a/m1"]);
    const meta = manager.get(s.id)!;
    expect(meta.model).toEqual({ connectionId: "b", modelId: "m2" });
    expect(meta.pendingModel).toBeUndefined();
    // The entry stands after the turn it waited for.
    expect(manager.snapshot(s.id).map((m) => m.role)).toEqual(["user", "assistant", "toolResult", "assistant", "modelChange"]);

    manager.prompt(s.id, "second");
    await statusIs(manager, s.id, "done");
    expect(calls.map((c) => c.model)).toEqual(["a/m1", "a/m1", "b/m2"]);
  });

  test("the current model while another is pending takes the pending one back", async () => {
    const { manager, main, calls, create } = setup();
    const gate = deferred();
    main.reply({ gate: gate.promise, text: ["done"] });
    const s = await create("first");
    await until(() => calls.length === 1, "first request");
    await manager.setModel(s.id, { connectionId: "b", modelId: "m2" });
    expect(await manager.setModel(s.id, { connectionId: "a", modelId: "m1" })).toEqual({ model: { connectionId: "a", modelId: "m1" }, pending: false });
    expect(manager.get(s.id)!.pendingModel).toBeUndefined();
    gate.resolve();
    await statusIs(manager, s.id, "done");
    expect(manager.get(s.id)!.model).toEqual({ connectionId: "a", modelId: "m1" });
    expect(changesOf(manager.snapshot(s.id))).toEqual([]);
  });

  test("a stopped turn applies the change too", async () => {
    const { manager, main, calls, create } = setup();
    main.reply({ hang: true });
    const s = await create("first");
    await until(() => calls.length === 1, "first request");
    await manager.setModel(s.id, { connectionId: "b", modelId: "m2" });
    manager.abort(s.id);
    await statusIs(manager, s.id, "stopped");
    expect(manager.get(s.id)!.model).toEqual({ connectionId: "b", modelId: "m2" });
    manager.resume(s.id);
    await statusIs(manager, s.id, "done");
    expect(calls.at(-1)!.model).toBe("b/m2");
  });
});

describe("codex round 1", () => {
  test("a reply of another connection with the same provider, API and model goes as another model's", async () => {
    const { manager, main, calls, create } = setup({ modelFactory: (id) => ({ ...localModel(id, 100_000, "http://cloud.test/v1"), provider: "openai" }) });
    main.reply({ thinking: ["secret plan"], text: ["one"] });
    const s = await create("first", "a", "gpt");
    await statusIs(manager, s.id, "done");
    await manager.setModel(s.id, { connectionId: "b", modelId: "gpt" });
    manager.prompt(s.id, "second");
    await statusIs(manager, s.id, "done");
    const sent = calls[1]!.context.messages.find((m) => m.role === "assistant") as { provider: string };
    expect(sent.provider).toBe("openai@a");
    // The transcript keeps the reply as it was.
    expect((manager.snapshot(s.id)[1] as { role: string }).role).toBe("assistant");
    // Back on the connection that made it: its own reply again.
    await manager.setModel(s.id, { connectionId: "a", modelId: "gpt" });
    manager.prompt(s.id, "third");
    await statusIs(manager, s.id, "done");
    const back = calls[2]!.context.messages.filter((m) => m.role === "assistant") as { provider: string }[];
    expect(back.map((m) => m.provider)).toEqual(["openai", "openai@b"]);
  });

  test("a pending change and a prompt after an abort: the old run settles before the new turn starts", async () => {
    const { manager, main, calls, events, create } = setup();
    main.reply({ hang: true }, { text: ["new turn"] });
    const s = await create("first");
    await until(() => calls.length === 1, "first request");
    await manager.setModel(s.id, { connectionId: "b", modelId: "m2" });
    manager.abort(s.id);
    manager.prompt(s.id, "again");
    await until(() => calls.length === 2, "second request");
    await statusIs(manager, s.id, "done");
    expect(calls.at(-1)!.model).toBe("b/m2");
    // After the new turn started, no status of the old one.
    const statuses = events.filter((e) => e.t === "session" && e.session.id === s.id).map((e) => (e as { session: SessionMeta }).session.status);
    const lastRunning = statuses.lastIndexOf("running");
    expect(statuses.slice(lastRunning)).not.toContain("stopped");
    expect(statuses.at(-1)).toBe("done");
  });
});

describe("codex round 2", () => {
  test("a session held for a model change does not start from the queue until released", async () => {
    const { manager, calls, create } = setup();
    const s = await create("first");
    await statusIs(manager, s.id, "done");
    const release = manager.holdForModelChange(s.id);
    manager.prompt(s.id, "second");
    await Bun.sleep(30);
    expect(manager.get(s.id)!.status).toBe("queued");
    expect(calls).toHaveLength(1);
    await manager.setModel(s.id, { connectionId: "b", modelId: "m2" });
    release();
    await statusIs(manager, s.id, "done");
    expect(calls.map((c) => c.model)).toEqual(["a/m1", "b/m2"]);
  });
});

describe("another connection and its queue", () => {
  test("a queued session moves to the new connection's queue and starts there", async () => {
    const { manager, main, calls, create } = setup({ connections: [{ id: "a", maxConcurrent: 1 }, { id: "b", maxConcurrent: 1 }] });
    const gate = deferred();
    main.reply({ gate: gate.promise, text: ["x done"] });
    const x = await create("x");
    await until(() => calls.length === 1, "x runs");
    const y = await create("y");
    expect(manager.get(y.id)).toMatchObject({ status: "queued", queueReason: { code: "connection_busy", params: { connectionId: "a" } } });

    // Between turns (it never started): applies at once, and the free connection takes it.
    expect(await manager.setModel(y.id, { connectionId: "b", modelId: "m2" })).toMatchObject({ pending: false });
    await statusIs(manager, y.id, "done");
    expect(calls.map((c) => c.model)).toEqual(["a/m1", "b/m2"]);
    expect(manager.get(x.id)!.status).toBe("running");
    // The entry stands before the prompt that waited.
    expect(manager.snapshot(y.id).map((m) => m.role)).toEqual(["modelChange", "user", "assistant"]);
    gate.resolve();
    await statusIs(manager, x.id, "done");
  });

  test("a session waiting for a server that went down continues on the new connection", async () => {
    const { manager, main, calls, create } = setup();
    manager.setConnectionProbe("a", async () => false);
    main.reply({ error: "connect ECONNREFUSED 127.0.0.1:1" });
    const s = await create("first");
    await until(() => manager.get(s.id)?.queueReason?.code === "connection_offline", "waits for its server");
    await manager.setModel(s.id, { connectionId: "b", modelId: "m2" });
    await statusIs(manager, s.id, "done");
    expect(calls.map((c) => c.model)).toEqual(["a/m1", "b/m2"]);
  });

  test("a connection is in use by a pending change", async () => {
    const { manager, main, calls, create } = setup();
    const gate = deferred();
    main.reply({ gate: gate.promise, text: ["done"] });
    const s = await create("first");
    await until(() => calls.length === 1, "first request");
    expect(manager.sessionsOn("b")).toBe(0);
    await manager.setModel(s.id, { connectionId: "b", modelId: "m2" });
    expect(manager.sessionsOn("b")).toBe(1);
    gate.resolve();
    await statusIs(manager, s.id, "done");
    expect(manager.sessionsOn("a")).toBe(0);
    expect(manager.sessionsOn("b")).toBe(1);
  });
});

describe("a smaller window", () => {
  /** Long enough that a summary of it is smaller than it. Numbered: a reply of one piece over and over is a text loop (POLISH-088). */
  const PAD = `\n${Array.from({ length: 60 }, (_, i) => `Some context ${i} for the task. `).join("")}`;

  test("a history over the new window is compacted before the next request, as after an overflow", async () => {
    const { manager, main, summary, calls, events, create } = setup();
    main.reply({ text: [`First answer.${PAD}`], usage: { input: 1500, output: 400 } });
    const s = await create(`first task${PAD}`);
    await statusIs(manager, s.id, "done");
    await manager.setModel(s.id, { connectionId: "a", modelId: "small" });

    summary.reply({ text: ["SUMMARY: the first task was answered."] });
    main.reply({ text: ["Second answer."] });
    manager.prompt(s.id, "second task");
    await statusIs(manager, s.id, "done");
    // One compaction (its summary may take more than one request in a window this small).
    expect(summary.calls.length).toBeGreaterThan(0);
    expect(events.filter((e) => e.t === "compactionStart")).toHaveLength(1);
    const start = events.find((e) => e.t === "compactionStart");
    expect(start).toMatchObject({ t: "compactionStart", id: s.id, trigger: "overflow", method: "summary", window: 2000 });
    expect(calls.at(-1)!.model).toBe("a/small");
    expect(manager.snapshot(s.id).map((m) => m.role)).toEqual(["user", "assistant", "modelChange", "user", "compaction", "assistant"]);
  });

  test("a failed compaction after the change is not tried again by the threshold in the same turn", async () => {
    const { manager, main, summary, events, create } = setup();
    main.reply({ text: [`First answer.${PAD}`], usage: { input: 1500, output: 400 } });
    const s = await create(`first task${PAD}`);
    await statusIs(manager, s.id, "done");
    await manager.setModel(s.id, { connectionId: "a", modelId: "small" });
    summary.reply({ error: "boom" }, { error: "boom" }, { error: "boom" }, { error: "boom" });
    // Two requests in the turn: the second one must not start a compaction of its own.
    main.reply({ toolCalls: [{ name: "echo", args: { text: "x" } }] }, { text: ["done"] });
    manager.prompt(s.id, "second task");
    await until(() => manager.get(s.id)?.status === "done" || manager.get(s.id)?.status === "error", "turn ends");
    expect(events.filter((e) => e.t === "compactionStart").map((e) => (e as { trigger: string }).trigger)).toEqual(["overflow"]);
  });

  test("a history that fits the new window is not compacted", async () => {
    const { manager, summary, create } = setup();
    const s = await create("short");
    await statusIs(manager, s.id, "done");
    await manager.setModel(s.id, { connectionId: "a", modelId: "small" });
    manager.prompt(s.id, "again");
    await statusIs(manager, s.id, "done");
    expect(summary.calls).toHaveLength(0);
  });
});

describe("saved with the session", () => {
  test("the change and its transcript entry survive a restart", async () => {
    const store = memoryStore();
    const first = setup({ store });
    const s = await first.create("first");
    await statusIs(first.manager, s.id, "done");
    await first.manager.setModel(s.id, { connectionId: "b", modelId: "m2" });
    const saved = store.records.get(s.id)!;
    expect(saved.model).toEqual({ connectionId: "b", modelId: "m2" });
    expect(saved.modelChanges).toEqual([{ at: 2, from: { connectionId: "a", modelId: "m1" }, to: { connectionId: "b", modelId: "m2" }, timestamp: expect.any(Number) }]);
    await first.manager.shutdown();

    const second = setup({ store });
    await second.manager.restore();
    expect(second.manager.get(s.id)!.model).toEqual({ connectionId: "b", modelId: "m2" });
    expect(second.manager.snapshot(s.id).map((m) => m.role)).toEqual(["user", "assistant", "modelChange"]);
    second.manager.prompt(s.id, "second");
    await statusIs(second.manager, s.id, "done");
    expect(second.calls.map((c) => c.model)).toEqual(["b/m2"]);
  });

  test("a change pending when the daemon died applies on restart", async () => {
    const store = memoryStore();
    const first = setup({ store });
    const s = await first.create("first");
    await statusIs(first.manager, s.id, "done");
    await first.manager.shutdown();
    // As if the daemon died during a turn after `setModel`: running, with the change pending.
    const rec = store.records.get(s.id)!;
    store.records.set(s.id, { ...rec, status: "running", pendingModel: { connectionId: "b", modelId: "m2" } });

    const second = setup({ store });
    await second.manager.restore();
    const meta = second.manager.get(s.id)!;
    expect(meta).toMatchObject({ status: "stopped", model: { connectionId: "b", modelId: "m2" } });
    expect(meta.pendingModel).toBeUndefined();
    expect(changesOf(second.manager.snapshot(s.id))).toHaveLength(1);
    await until(() => store.records.get(s.id)!.pendingModel === undefined, "saved");
    expect(store.records.get(s.id)!.model).toEqual({ connectionId: "b", modelId: "m2" });
  });

  test("an edited record: bad changes and a bad pending model are dropped", async () => {
    const store = memoryStore();
    const first = setup({ store });
    const s = await first.create("first");
    await statusIs(first.manager, s.id, "done");
    await first.manager.shutdown();
    const rec = store.records.get(s.id)!;
    store.records.set(s.id, {
      ...rec,
      pendingModel: { connectionId: 3 } as unknown as SessionMeta["model"],
      modelChanges: [
        { at: 99, from: rec.model, to: rec.model, timestamp: 1 },
        { at: 1, from: { connectionId: "a" }, to: rec.model, timestamp: 1 },
        { at: 2, from: { connectionId: "x", modelId: "y" }, to: rec.model, timestamp: 5 },
      ] as never,
    });
    const second = setup({ store });
    await second.manager.restore();
    expect(second.manager.get(s.id)!.model).toEqual({ connectionId: "a", modelId: "m1" });
    expect(second.manager.get(s.id)!.pendingModel).toBeUndefined();
    expect(changesOf(second.manager.snapshot(s.id))).toEqual([{ role: "modelChange", from: { connectionId: "x", modelId: "y" }, to: rec.model, timestamp: 5 }]);
  });
});

describe("chips", () => {
  test("a chip changes its own model; the parent and the other chips keep theirs", async () => {
    const repo = join(root, "repo");
    await mkdir(repo);
    await gitOk(repo, ["init", "-q", "-b", "main"]);
    await writeFile(join(repo, "a.txt"), "base\n");
    await gitOk(repo, ["add", "-A"]);
    await gitOk(repo, ["commit", "-q", "-m", "initial"]);
    const { manager, calls } = setup({ worktreesDir: join(root, "home", "worktrees"), maxConcurrent: 10 });
    const parent = await manager.create({ cwd: repo, prompt: "parent", model: "m1", connectionId: "a" });
    await statusIs(manager, parent.id, "done");
    const c1 = await manager.create({ cwd: repo, prompt: "chip one", model: "m1", connectionId: "a", parentId: parent.id });
    const c2 = await manager.create({ cwd: repo, prompt: "chip two", model: "m1", connectionId: "a", parentId: parent.id });
    await statusIs(manager, c1.id, "done");
    await statusIs(manager, c2.id, "done");
    await statusIs(manager, parent.id, "done");

    await manager.setModel(c1.id, { connectionId: "b", modelId: "m2" });
    expect(manager.get(c1.id)!.model).toEqual({ connectionId: "b", modelId: "m2" });
    expect(manager.get(c2.id)!.model).toEqual({ connectionId: "a", modelId: "m1" });
    expect(manager.get(parent.id)!.model).toEqual({ connectionId: "a", modelId: "m1" });
    const before = calls.length;
    manager.prompt(c1.id, "more");
    await statusIs(manager, c1.id, "done");
    expect(calls[before]!.model).toBe("b/m2");
  });
});
