// Run queue and limits per connection (SPEC 4.4, CHIP-024).
import { afterEach, describe, expect, test } from "bun:test";
import type { StreamFn } from "@mariozechner/pi-agent-core";
import type { Context } from "@mariozechner/pi-ai";
import { localModel } from "./models.ts";
import type { QueueReason, SessionMeta, SessionStatus } from "./protocol.ts";
import { SessionManager, type SessionManagerOptions, type SessionRecord } from "./sessions.ts";
import { createFakeLlm, deferred, type FakeLlm, type FakeReply } from "./testing/fake-llm.ts";

const managers: SessionManager[] = [];
afterEach(async () => {
  for (const m of managers.splice(0)) await m.shutdown();
});

function firstText(ctx: Context): string {
  const m = ctx.messages[0];
  if (!m || m.role !== "user") return "";
  // A chip's brief starts with the parent's source mark (TALK-120): routed by the brief itself.
  return (typeof m.content === "string" ? m.content : m.content.map((c) => (c.type === "text" ? c.text : "")).join("")).replace(/^\[from parent "[^\n]*\]\n/, "");
}

/** One scripted LLM per session, keyed by the session's first prompt; `started` lists first calls in order. */
function routedLlm() {
  const byPrompt = new Map<string, FakeLlm>();
  const started: string[] = [];
  const llm = (prompt: string): FakeLlm => {
    let l = byPrompt.get(prompt);
    if (!l) byPrompt.set(prompt, (l = createFakeLlm()));
    return l;
  };
  const streamFn: StreamFn = (model, ctx, opts) => {
    const key = firstText(ctx);
    if (ctx.messages.length === 1) started.push(key);
    return llm(key).streamFn(model, ctx, opts);
  };
  return { llm, started, streamFn };
}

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

function setup(opts: Partial<SessionManagerOptions> = {}) {
  const llms = routedLlm();
  const manager = new SessionManager({
    streamFn: llms.streamFn,
    modelFactory: (id) => localModel(id, 4096, "http://llm.test/v1"),
    ...opts,
  });
  managers.push(manager);
  const create = async (prompt: string, connectionId?: string): Promise<SessionMeta> =>
    manager.create({ cwd: "/tmp/project", prompt, model: "m", inPlace: true, connectionId });
  /** Each prompt's session hangs on a gate until the test opens it. */
  const gated = (...prompts: string[]) => {
    const gates = new Map<string, ReturnType<typeof deferred>>();
    for (const p of prompts) {
      const g = deferred();
      gates.set(p, g);
      llms.llm(p).reply({ gate: g.promise, text: [`${p} done`] });
    }
    return (p: string) => gates.get(p)!.resolve();
  };
  return { ...llms, manager, create, gated };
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

const busy = (limit: number, connectionId = "local", connection = connectionId): QueueReason => ({
  code: "connection_busy",
  params: { connectionId, connection, limit },
});

describe("run queue per connection (SPEC 4.4)", () => {
  test("a local connection runs 2 at a time by default; the rest wait in FIFO order", async () => {
    const { manager, create, gated, started } = setup();
    const open = gated("a", "b", "c", "d", "e");
    const ids: Record<string, string> = {};
    for (const p of ["a", "b", "c", "d", "e"]) ids[p] = (await create(p)).id;
    await until(() => started.length === 2, "two runs");
    expect(started).toEqual(["a", "b"]);
    expect(manager.limitOf("local")).toBe(2);
    for (const p of ["c", "d", "e"]) {
      expect(manager.get(ids[p]!)).toMatchObject({ status: "queued", queueReason: busy(2) });
    }
    open("b");
    await statusIs(manager, ids.b!, "done");
    await until(() => started.length === 3, "c starts");
    open("a");
    open("c");
    await until(() => started.length === 5, "all start");
    expect(started).toEqual(["a", "b", "c", "d", "e"]);
    open("d");
    open("e");
    for (const p of ["a", "b", "c", "d", "e"]) {
      const s = await statusIs(manager, ids[p]!, "done");
      expect(s.queueReason).toBeUndefined();
    }
  });

  test("a cloud connection runs 8 at a time; config overrides the default", async () => {
    const { manager, create, gated, started } = setup({
      connections: [{ id: "cloud", kind: "cloud", name: "Anthropic" }, { id: "big", maxConcurrent: 3 }],
    });
    const prompts = Array.from({ length: 9 }, (_, i) => `c${i}`);
    const open = gated(...prompts, "b0", "b1", "b2", "b3");
    const ids = [];
    for (const p of prompts) ids.push((await create(p, "cloud")).id);
    await until(() => started.length === 8, "eight runs");
    expect(manager.limitOf("cloud")).toBe(8);
    expect(manager.get(ids[8]!)).toMatchObject({ status: "queued", queueReason: busy(8, "cloud", "Anthropic") });

    const big = [];
    for (const p of ["b0", "b1", "b2", "b3"]) big.push((await create(p, "big")).id);
    await until(() => started.length === 11, "three on the configured connection");
    expect(manager.get(big[3]!)).toMatchObject({ status: "queued", queueReason: busy(3, "big") });
    for (const p of [...prompts, "b0", "b1", "b2", "b3"]) open(p);
    for (const id of [...ids, ...big]) await statusIs(manager, id, "done");
  });

  test("connections do not hold each other up", async () => {
    const { manager, create, gated, started } = setup({ maxConcurrent: 1 });
    const open = gated("l1", "l2", "r1");
    const l1 = await create("l1");
    const l2 = await create("l2");
    const r1 = await create("r1", "remote");
    await until(() => started.length === 2, "one run per connection");
    expect(started).toEqual(["l1", "r1"]);
    expect(manager.get(l2.id)?.status).toBe("queued");
    open("l1");
    open("l2");
    open("r1");
    for (const s of [l1, l2, r1]) await statusIs(manager, s.id, "done");
  });

  test("a slot is freed when a run ends done, with an error or stopped", async () => {
    const { manager, create, llm, started } = setup({ maxConcurrent: 1 });
    const gA = deferred();
    llm("a").reply({ gate: gA.promise, text: ["a done"] });
    llm("b").reply({ gate: gA.promise, error: "boom" });
    llm("c").reply({ hang: true });
    llm("d").reply({ text: ["d done"] });
    const [a, b, c, d] = [await create("a"), await create("b"), await create("c"), await create("d")];
    await until(() => started.length === 1, "a runs");
    gA.resolve();
    await statusIs(manager, a.id, "done");
    expect((await statusIs(manager, b.id, "error")).error?.code).toBe("llm_error");
    await until(() => started.length === 3, "c runs");
    expect(manager.get(d.id)?.status).toBe("queued");
    manager.abort(c.id);
    await statusIs(manager, c.id, "stopped");
    await statusIs(manager, d.id, "done");
    expect(started).toEqual(["a", "b", "c", "d"]);
  });

  test("stopping a queued session takes it out of the queue; the others keep their order", async () => {
    const { manager, create, gated, started } = setup({ maxConcurrent: 1 });
    const open = gated("a", "b", "c");
    const [a, b, c] = [await create("a"), await create("b"), await create("c")];
    manager.abort(b.id);
    const stopped = await statusIs(manager, b.id, "stopped");
    expect(stopped.queueReason).toBeUndefined();
    // The prompt stays in the transcript, unanswered, for `resume`.
    expect(manager.snapshot(b.id)).toMatchObject([{ role: "user", text: "b" }]);
    open("a");
    open("c");
    await statusIs(manager, c.id, "done");
    expect(started).toEqual(["a", "c"]);
    expect(manager.get(a.id)?.status).toBe("done");
  });

  test("deleting a queued session removes it from the queue", async () => {
    const { manager, create, gated, started } = setup({ maxConcurrent: 1 });
    const open = gated("a", "b", "c");
    const [a, b, c] = [await create("a"), await create("b"), await create("c")];
    await manager.delete(b.id);
    expect(manager.get(b.id)).toBeUndefined();
    open("a");
    open("c");
    await statusIs(manager, c.id, "done");
    expect(started).toEqual(["a", "c"]);
    expect(manager.get(a.id)?.status).toBe("done");
  });

  test("resume and new prompts wait for a slot like any run", async () => {
    const { manager, create, gated, llm, started } = setup({ maxConcurrent: 1 });
    llm("a").reply({ hang: true });
    const a = await create("a");
    await until(() => started.length === 1, "a runs");
    manager.abort(a.id);
    await statusIs(manager, a.id, "stopped");
    const open = gated("b");
    const b = await create("b");
    await until(() => started.length === 2, "b runs");
    manager.resume(a.id);
    expect(manager.get(a.id)).toMatchObject({ status: "queued", queueReason: busy(1) });
    open("b");
    await statusIs(manager, a.id, "done");
    expect(manager.get(b.id)?.status).toBe("done");
  });

  test("restart: sessions saved while queued come back stopped, without a reason, and resume", async () => {
    const store = memoryStore();
    const first = setup({ maxConcurrent: 1, store });
    first.llm("a").reply({ hang: true });
    const a = await first.create("a");
    const b = await first.create("b");
    await until(() => store.records.get(b.id)?.queueReason !== undefined, "b saved with its reason");
    expect(store.records.get(b.id)).toMatchObject({ status: "queued", queueReason: busy(1) });
    // A daemon that dies does not stop anything: the next one reads what the files say.
    const second = setup({ maxConcurrent: 1, store });
    const restored = await second.manager.restore();
    const rb = restored.find((s) => s.id === b.id)!;
    expect(rb.status).toBe("stopped");
    expect(rb.queueReason).toBeUndefined();
    expect(second.manager.snapshot(b.id)).toMatchObject([{ role: "user", text: "b" }]);
    expect(second.manager.get(a.id)?.status).toBe("stopped");
    second.manager.resume(b.id);
    await statusIs(second.manager, b.id, "done");
    expect(second.manager.snapshot(b.id).map((m) => m.role)).toEqual(["user", "user", "assistant"]);
  });
});

describe("model server down (SPEC 4.4)", () => {
  test("sessions wait while the connection is offline and start in order when it is back", async () => {
    const { manager, create, gated, started } = setup({
      maxConcurrent: 1,
      connections: [{ id: "local", name: "llama.app", url: "http://127.0.0.1:9931/v1" }],
    });
    manager.setConnectionOnline("local", false);
    const open = gated("a", "b", "r");
    const a = await create("a");
    const b = await create("b");
    const r = await create("r", "remote");
    const waiting: QueueReason = {
      code: "connection_offline",
      params: { connectionId: "local", connection: "llama.app", url: "http://127.0.0.1:9931/v1" },
    };
    expect(manager.get(a.id)).toMatchObject({ status: "queued", queueReason: waiting });
    expect(manager.get(b.id)).toMatchObject({ status: "queued", queueReason: waiting });
    expect(manager.waitsForConnection()).toBe(true);
    // Another connection runs meanwhile.
    await until(() => started.length === 1, "remote runs");
    expect(started).toEqual(["r"]);
    manager.setConnectionOnline("local", true);
    await until(() => started.length === 2, "a starts");
    expect(manager.get(b.id)).toMatchObject({ status: "queued", queueReason: busy(1, "local", "llama.app") });
    expect(manager.waitsForConnection()).toBe(false);
    for (const p of ["a", "b", "r"]) open(p);
    for (const s of [a, b, r]) await statusIs(manager, s.id, "done");
    expect(started).toEqual(["r", "a", "b"]);
  });

  test("a run that loses its server goes back to the head of the queue and continues", async () => {
    const { manager, create, llm, started } = setup({ maxConcurrent: 1 });
    let online = false;
    manager.setConnectionProbe("local", async () => online);
    llm("a").reply({ error: "fetch failed: ECONNREFUSED" }, { text: ["a continued"] });
    const a = await create("a");
    const b = await create("b");
    const waiting = await until(() => manager.get(a.id)?.queueReason?.code === "connection_offline" && manager.get(a.id), "a waits");
    expect(waiting.status).toBe("queued");
    expect(manager.get(b.id)?.queueReason?.code).toBe("connection_offline");
    expect(started).toEqual(["a"]);
    online = true;
    manager.setConnectionOnline("local", true);
    await statusIs(manager, a.id, "done");
    await statusIs(manager, b.id, "done");
    expect(manager.get(a.id)?.recap).toBe("a continued");
    expect(manager.snapshot(a.id)).toMatchObject([
      { role: "user", text: "a" },
      { role: "assistant", error: { code: "llm_unreachable" } },
      { role: "user", origin: { kind: "resume" } },
      { role: "assistant", text: "a continued" },
    ]);
    expect(started).toEqual(["a", "b"]);
  });

  test("a user message to a session waiting for its server replaces the daemon's continue message", async () => {
    const { manager, create, llm } = setup();
    manager.setConnectionProbe("local", async () => false);
    llm("a").reply({ error: "fetch failed: ECONNREFUSED" }, { text: ["answered"] });
    const a = await create("a");
    await until(() => manager.get(a.id)?.queueReason?.code === "connection_offline", "a waits");
    manager.prompt(a.id, "and also this");
    manager.setConnectionOnline("local", true);
    await statusIs(manager, a.id, "done");
    const users = manager.snapshot(a.id).filter((m) => m.role === "user");
    expect(users.map((m) => (m.role === "user" ? m.text : ""))).toEqual(["a", "and also this"]);
  });

  test("stopping a session that waits for its server keeps only the user's prompts", async () => {
    const { manager, create, llm } = setup();
    manager.setConnectionProbe("local", async () => false);
    llm("a").reply({ error: "fetch failed: ECONNREFUSED" });
    const a = await create("a");
    await until(() => manager.get(a.id)?.queueReason?.code === "connection_offline", "a waits");
    manager.abort(a.id);
    const s = await statusIs(manager, a.id, "stopped");
    expect(s.queueReason).toBeUndefined();
    expect(manager.snapshot(a.id).map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(manager.waitsForConnection()).toBe(false);
  });

  test("without a probe, or when the server answers, an unreachable run ends with an error", async () => {
    for (const probe of [null, async () => true]) {
      const { manager, create, llm } = setup();
      if (probe) manager.setConnectionProbe("local", probe);
      llm("a").reply({ error: "fetch failed: ECONNREFUSED" });
      const a = await create("a");
      expect((await statusIs(manager, a.id, "error")).error?.code).toBe("llm_unreachable");
    }
  });

  test("a second unreachable failure after the server came back waits again", async () => {
    const { manager, create, llm } = setup();
    let online = false;
    manager.setConnectionProbe("local", async () => online);
    const replies: FakeReply[] = [{ error: "fetch failed: ECONNREFUSED" }, { error: "fetch failed: ECONNREFUSED" }, { text: ["ok"] }];
    llm("a").reply(...replies);
    const a = await create("a");
    await until(() => manager.get(a.id)?.queueReason?.code === "connection_offline", "a waits");
    manager.setConnectionOnline("local", true);
    await until(() => manager.get(a.id)?.queueReason?.code === "connection_offline" && llm("a").calls.length === 2, "a waits again");
    online = true;
    manager.setConnectionOnline("local", true);
    await statusIs(manager, a.id, "done");
  });
});

describe("model server down: review fixes", () => {
  test("a reply cut mid-stream asks the server too, and waits when it is down", async () => {
    const { manager, create, llm } = setup();
    manager.setConnectionProbe("local", async () => false);
    llm("a").reply({ text: ["par"], error: "The socket connection was closed unexpectedly." }, { text: ["whole"] });
    const a = await create("a");
    await until(() => manager.get(a.id)?.queueReason?.code === "connection_offline", "a waits");
    manager.setConnectionOnline("local", true);
    expect((await statusIs(manager, a.id, "done")).recap).toBe("whole");
  });

  test("follow-ups wait with the session instead of being sent to a dead server", async () => {
    const { manager, create, llm } = setup();
    let probes = 0;
    manager.setConnectionProbe("local", async () => (probes++, false));
    const gate = deferred();
    llm("a").reply({ gate: gate.promise, error: "fetch failed: ECONNREFUSED" }, { text: ["both answered"] });
    const a = await create("a");
    await llm("a").waitForCall(1);
    manager.prompt(a.id, "follow-up");
    gate.resolve();
    await until(() => manager.get(a.id)?.queueReason?.code === "connection_offline", "a waits");
    expect(llm("a").calls).toHaveLength(1);
    expect(probes).toBe(1);
    manager.setConnectionOnline("local", true);
    await statusIs(manager, a.id, "done");
    const users = manager.snapshot(a.id).filter((m) => m.role === "user");
    expect(users.map((m) => (m.role === "user" ? m.text : ""))).toEqual(["a", "follow-up"]);
  });

  test("abort does not wait for a hanging server probe", async () => {
    const { manager, create, llm, started } = setup({ maxConcurrent: 1 });
    manager.setConnectionProbe("local", () => new Promise<boolean>(() => {}));
    llm("a").reply({ error: "fetch failed: ECONNREFUSED" });
    const a = await create("a");
    const b = await create("b");
    await until(() => started.length === 1 && llm("a").calls.length === 1, "a ran");
    await Bun.sleep(5);
    manager.abort(a.id);
    await statusIs(manager, a.id, "stopped");
    await statusIs(manager, b.id, "done");
  });

  test("the daemon's continue message is not saved while it waits", async () => {
    const store = memoryStore();
    const { manager, create, llm } = setup({ store });
    manager.setConnectionProbe("local", async () => false);
    llm("a").reply({ error: "fetch failed: ECONNREFUSED" });
    const a = await create("a");
    await until(() => store.records.get(a.id)?.status === "queued" && store.records.get(a.id)!.messages.length === 2, "saved waiting");
    expect(store.records.get(a.id)!.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
  });
});

describe("model server down: review fixes, round 2", () => {
  test("a request that times out asks the server and waits when it is down", async () => {
    const { manager, create, llm } = setup();
    manager.setConnectionProbe("local", async () => false);
    llm("a").reply({ error: "Request timed out." }, { text: ["done"] });
    const a = await create("a");
    await until(() => manager.get(a.id)?.queueReason?.code === "connection_offline", "a waits");
    manager.setConnectionOnline("local", true);
    await statusIs(manager, a.id, "done");
  });

  test("runs cut by one outage keep their order, ahead of sessions that never started", async () => {
    const { manager, create, llm, started } = setup({ maxConcurrent: 2 });
    let online = true;
    manager.setConnectionProbe("local", async () => online);
    const gA = deferred();
    const gB = deferred();
    llm("a").reply({ gate: gA.promise, error: "fetch failed: ECONNREFUSED" });
    llm("b").reply({ gate: gB.promise, error: "fetch failed: ECONNREFUSED" });
    const a = await create("a");
    const b = await create("b");
    const c = await create("c");
    await until(() => started.length === 2, "a and b run");
    online = false;
    gA.resolve();
    await until(() => manager.get(a.id)?.status === "queued", "a waits");
    gB.resolve();
    await until(() => manager.get(b.id)?.status === "queued", "b waits");
    const order: string[] = [];
    manager.subscribe((m) => {
      if (m.t === "session" && m.session.status === "running" && !order.includes(m.session.id)) order.push(m.session.id);
    });
    online = true;
    manager.setConnectionOnline("local", true);
    for (const s of [a, b, c]) await statusIs(manager, s.id, "done");
    expect(order).toEqual([a.id, b.id, c.id]);
  });
});
