import { afterEach, describe, expect, test } from "bun:test";
import { PROTOCOL_VERSION, type ServerMessage } from "./protocol.ts";
import { roleInfos } from "./roles.ts";
import { CLOSE_AUTH_FAILED, startServer, type DaemonServer } from "./server.ts";
import { SessionManager } from "./sessions.ts";
import { localModel, probeModels } from "./models.ts";
import { createFakeLlm, deferred } from "./testing/fake-llm.ts";
import { startFakeModelsServer, type FakeModelsServer } from "./testing/fake-models-server.ts";
import { TEST_TOKEN, TestClient } from "./testing/ws-client.ts";

let server: DaemonServer | undefined;
const clients: TestClient[] = [];
let modelsServer: FakeModelsServer | undefined;

afterEach(async () => {
  for (const c of clients.splice(0)) c.close();
  await server?.stop();
  server = undefined;
  await modelsServer?.stop();
  modelsServer = undefined;
});

function start(models = [{ id: "fake-model", contextWindow: 4096 }]) {
  const llm = createFakeLlm();
  const manager = new SessionManager({ streamFn: llm.streamFn });
  server = startServer({ manager, port: 0, probeModels: async () => ({ online: true, models }), llmUrl: "http://llm.test/v1", token: TEST_TOKEN });
  return { llm, manager, server };
}

function startWithOrigins(allowedOrigins: string[]) {
  const manager = new SessionManager({ streamFn: createFakeLlm().streamFn });
  server = startServer({ manager, port: 0, probeModels: async () => ({ online: true, models: [] }), llmUrl: "x", allowedOrigins, token: TEST_TOKEN });
  return server;
}

async function connect(): Promise<TestClient> {
  const c = await TestClient.connect(server!.url);
  clients.push(c);
  return c;
}

describe("daemon WebSocket server", () => {
  test("listens on 127.0.0.1 and answers hello with init", async () => {
    start();
    expect(server!.url).toStartWith("ws://127.0.0.1:");
    const c = await connect();
    c.send({ t: "hello", token: TEST_TOKEN });
    const init = await c.waitFor("init");
    expect(init).toEqual({
      t: "init",
      protocolVersion: PROTOCOL_VERSION,
      sessions: [],
      models: [{ id: "fake-model", contextWindow: 4096 }],
      defaultModel: "fake-model",
      llmUrl: "http://llm.test/v1",
      llmOnline: true,
      connections: [expect.objectContaining({ id: "local", url: "http://llm.test/v1", kind: "local", hasKey: false })],
      defaultConnectionId: "local",
      permissionRules: expect.objectContaining({ defaultMode: "auto" }),
      profiles: [],
      compactionSettings: { threshold: 80, method: "summary" },
      openRouterKey: false,
      modelLoads: [],
      webSettings: { enabled: true, searxngUrl: null },
      toolGroupsSettings: { startGroups: [] },
      imageGenSettings: { comfyuiPath: null },
      roles: roleInfos(),
    });
  });

  test("create streams created, session, delta and message to the client", async () => {
    const { llm } = start();
    llm.reply({ text: ["Hello", " world"] });
    const c = await connect();
    c.send({ t: "hello", token: TEST_TOKEN });
    await c.waitFor("init");

    c.send({ t: "create", inPlace: true, reqId: "r1", cwd: "/tmp/project", prompt: "say hi" });
    const created = await c.waitFor("created");
    expect(created.reqId).toBe("r1");
    const id = created.id;

    await c.waitFor("session", (m) => m.session.id === id && m.session.status === "done");
    const deltas = c.received.filter((m) => m.t === "delta");
    expect(deltas).toEqual([
      { t: "delta", id, kind: "text", delta: "Hello" },
      { t: "delta", id, kind: "text", delta: " world" },
    ]);
    const reply = await c.waitFor("message", (m) => m.message.role === "assistant");
    expect(reply.message).toMatchObject({ role: "assistant", text: "Hello world" });

    // `created` arrives before any event about the new session.
    const firstAboutSession = c.received.findIndex((m) => m.t === "session" && m.session.id === id);
    expect(c.received.findIndex((m) => m.t === "created")).toBeLessThan(firstAboutSession);
    const firstSession = c.received[firstAboutSession] as Extract<ServerMessage, { t: "session" }>;
    expect(firstSession.session).toMatchObject({ status: "queued", cwd: "/tmp/project", model: { modelId: "fake-model" } });
  });

  test("events go to every client that said hello; created only to the requester", async () => {
    start();
    const a = await connect();
    const b = await connect();
    a.send({ t: "hello", token: TEST_TOKEN });
    b.send({ t: "hello", token: TEST_TOKEN });
    await a.waitFor("init");
    await b.waitFor("init");

    a.send({ t: "create", inPlace: true, reqId: "r1", cwd: "/p", prompt: "x" });
    const { id } = await a.waitFor("created");
    await b.waitFor("session", (m) => m.session.id === id && m.session.status === "done");
    await b.waitFor("message", (m) => m.id === id && m.message.role === "assistant");
    expect(b.received.some((m) => m.t === "created")).toBe(false);
  });

  test("open returns the snapshot, delete removes the session", async () => {
    start();
    const c = await connect();
    c.send({ t: "hello", token: TEST_TOKEN });
    await c.waitFor("init");
    c.send({ t: "create", inPlace: true, reqId: "r1", cwd: "/p", prompt: "question" });
    const { id } = await c.waitFor("created");
    await c.waitFor("session", (m) => m.session.id === id && m.session.status === "done");

    c.send({ t: "open", id });
    const snap = await c.waitFor("snapshot");
    expect(snap.id).toBe(id);
    expect(snap.messages.map((m) => m.role)).toEqual(["user", "assistant"]);

    c.send({ t: "delete", id });
    await c.waitFor("sessionDeleted", (m) => m.id === id);

    const fresh = await connect();
    fresh.send({ t: "hello", token: TEST_TOKEN });
    expect((await fresh.waitFor("init")).sessions).toEqual([]);
  });

  test("prompt and abort reach the session", async () => {
    const { llm } = start();
    llm.reply({ text: ["first"] }, { hang: true });
    const c = await connect();
    c.send({ t: "hello", token: TEST_TOKEN });
    await c.waitFor("init");
    c.send({ t: "create", inPlace: true, reqId: "r1", cwd: "/p", prompt: "one" });
    const { id } = await c.waitFor("created");
    await c.waitFor("session", (m) => m.session.id === id && m.session.status === "done");

    c.send({ t: "prompt", id, text: "two" });
    await c.waitFor("session", (m) => m.session.id === id && m.session.status === "running");
    await llm.waitForCall(2);
    c.send({ t: "abort", id });
    await c.waitFor("session", (m) => m.session.id === id && m.session.status === "stopped");
  });

  test("hello without a token or with a wrong one gets auth_failed, a close and no events", async () => {
    const { llm } = start();
    llm.reply({ text: ["hi"] }, { text: ["again"] });
    const owner = await connect();
    owner.send({ t: "hello", token: TEST_TOKEN });
    await owner.waitFor("init");

    const intruders: TestClient[] = [];
    for (const hello of [{ t: "hello" }, { t: "hello", token: "" }, { t: "hello", token: 42 }, { t: "hello", token: "wrong" }]) {
      const c = await connect();
      c.send(hello);
      // Sent right after the bad hello: ignored, not answered.
      c.send({ t: "create", inPlace: true, reqId: "x", cwd: "/p", prompt: "pwn" });
      expect(await c.closed).toBe(CLOSE_AUTH_FAILED);
      intruders.push(c);
    }
    // A socket that never said hello stays open but gets no events either.
    const silent = await connect();

    owner.send({ t: "create", inPlace: true, reqId: "r1", cwd: "/p", prompt: "one" });
    const { id } = await owner.waitFor("created");
    await owner.waitFor("session", (m) => m.session.id === id && m.session.status === "done");
    await Bun.sleep(50);

    for (const c of intruders) expect(c.received).toEqual([{ t: "error", code: "auth_failed" }]);
    expect(silent.received).toEqual([]);
    expect(llm.calls).toHaveLength(1);
  });

  test("a wrong token on a second hello drops an authorized socket", async () => {
    start();
    const c = await connect();
    c.send({ t: "hello", token: TEST_TOKEN });
    await c.waitFor("init");
    c.send({ t: "hello", token: "wrong" });
    expect(await c.closed).toBe(CLOSE_AUTH_FAILED);
    expect(c.received.at(-1)).toEqual({ t: "error", code: "auth_failed" });
    // Bun never counts a socket the server closed itself as gone; stop() must not wait for it.
    await server!.stop();
    server = undefined;
  });

  test("bad input gets an error code instead of closing the socket", async () => {
    start([]);
    const c = await connect();
    c.sendRaw("not json");
    expect(await c.waitFor("error")).toEqual({ t: "error", code: "invalid_json" });

    c.send({ t: "create", inPlace: true, reqId: "r0", cwd: "/p", prompt: "x", model: "m" });
    expect(await c.waitFor("error", (m) => m.reqId === "r0")).toEqual({ t: "error", reqId: "r0", code: "hello_required" });

    c.send({ t: "hello", token: TEST_TOKEN });
    expect((await c.waitFor("init")).defaultModel).toBeNull();

    c.send([1, 2]);
    await c.waitFor("error", (m) => m.code === "invalid_message");

    c.send({ t: "open", id: "missing" });
    expect(await c.waitFor("error", (m) => m.code === "unknown_session")).toMatchObject({ params: { id: "missing" } });

    c.send({ t: "nope" });
    expect(await c.waitFor("error", (m) => m.code === "unknown_message_type")).toMatchObject({ params: { type: "nope" } });

    c.send({ t: "create", inPlace: true, cwd: "/p", prompt: "x", model: "m" });
    await c.waitFor("error", (m) => m.code === "invalid_message" && m.reqId === undefined);

    // No model given and the LLM server lists none.
    c.send({ t: "create", inPlace: true, reqId: "r9", cwd: "/p", prompt: "x" });
    expect(await c.waitFor("error", (m) => m.reqId === "r9")).toEqual({ t: "error", reqId: "r9", code: "no_model" });
    expect(c.received.some((m) => m.t === "created")).toBe(false);
  });

  test("create sent right after hello waits for init and still gets every event", async () => {
    const llm = createFakeLlm();
    const manager = new SessionManager({ streamFn: llm.streamFn });
    server = startServer({
      manager,
      port: 0,
      probeModels: async () => {
        await Bun.sleep(20);
        return { online: true, models: [{ id: "m", contextWindow: 1 }] };
      },
      llmUrl: "x",
      token: TEST_TOKEN,
    });
    const c = await connect();
    c.send({ t: "hello", token: TEST_TOKEN });
    c.send({ t: "create", inPlace: true, reqId: "r1", cwd: "/p", prompt: "x", model: "m" });
    const { id } = await c.waitFor("created");
    await c.waitFor("session", (m) => m.session.id === id && m.session.status === "done");
    expect(c.received[0]!.t).toBe("init");
    expect(c.received.find((m) => m.t === "session" && m.session.id === id)).toMatchObject({ session: { status: "queued" } });
    await c.waitFor("message", (m) => m.id === id && m.message.role === "user");
  });

  test("create without a model picks from a fresh model list", async () => {
    let models = [{ id: "model-a", contextWindow: 1 }];
    const llm = createFakeLlm();
    const manager = new SessionManager({ streamFn: llm.streamFn });
    server = startServer({ manager, port: 0, probeModels: async () => ({ online: true, models }), llmUrl: "x", token: TEST_TOKEN });
    const c = await connect();
    c.send({ t: "hello", token: TEST_TOKEN });
    await c.waitFor("init");
    models = [{ id: "model-b", contextWindow: 1 }];
    c.send({ t: "create", inPlace: true, reqId: "r1", cwd: "/p", prompt: "x" });
    const { id } = await c.waitFor("created");
    expect(manager.get(id)?.model.modelId).toBe("model-b");
  });

  test("refuses browser origins and non-loopback hosts", async () => {
    const { port } = startWithOrigins(["app://desktop"]);
    const upgrade = (headers: Record<string, string>) =>
      fetch(`http://127.0.0.1:${port}/`, {
        headers: { connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==", ...headers },
      });
    expect((await upgrade({ origin: "https://evil.example" })).status).toBe(403);
    expect((await upgrade({ origin: "null" })).status).toBe(403);
    expect((await upgrade({ host: "evil.example:1234" })).status).toBe(403);
    expect((await upgrade({ origin: "app://desktop" })).status).toBe(101);
    expect((await upgrade({})).status).toBe(101);
  });

  test("plain HTTP gets a hint instead of an upgrade", async () => {
    start();
    const res = await fetch(`http://127.0.0.1:${server!.port}/`);
    expect(res.status).toBe(426);
  });
});

describe("rename over WebSocket", () => {
  test("every client gets the renamed session; errors come back with codes and reqId", async () => {
    const { llm, manager } = start();
    llm.reply({ text: ["ok"] });
    const a = await connect();
    const b = await connect();
    for (const c of [a, b]) {
      c.send({ t: "hello", token: TEST_TOKEN });
      await c.waitFor("init");
    }
    a.send({ t: "create", inPlace: true, reqId: "r1", cwd: "/p", prompt: "old title" });
    const { id } = await a.waitFor("created");
    await b.waitFor("session", (m) => m.session.id === id && m.session.status === "done");

    a.send({ t: "rename", id, title: " New title " });
    for (const c of [a, b]) {
      expect((await c.waitFor("session", (m) => m.session.title === "New title")).session.id).toBe(id);
    }
    expect(manager.get(id)?.title).toBe("New title");

    a.send({ t: "rename", reqId: "r2", id: "nope", title: "x" });
    expect(await a.waitFor("error", (m) => m.reqId === "r2")).toEqual({
      t: "error",
      reqId: "r2",
      code: "unknown_session",
      params: { id: "nope" },
    });
    a.send({ t: "rename", reqId: "r3", id, title: "  " });
    expect(await a.waitFor("error", (m) => m.reqId === "r3")).toEqual({ t: "error", reqId: "r3", code: "title_required" });
    // Errors go to the requester only.
    expect(b.received.some((m) => m.t === "error")).toBe(false);
  });

  test("rename before hello is refused", async () => {
    start();
    const c = await connect();
    c.send({ t: "rename", reqId: "r1", id: "x", title: "y" });
    expect(await c.waitFor("error")).toEqual({ t: "error", reqId: "r1", code: "hello_required" });
  });
});

describe("model server state", () => {
  function startWithModels(models: unknown[], modelPollMs = 20) {
    modelsServer = startFakeModelsServer(models);
    const llm = createFakeLlm();
    const url = modelsServer.url;
    const manager = new SessionManager({ streamFn: llm.streamFn, modelFactory: (id) => localModel(id, 4096, url) });
    server = startServer({
      manager,
      port: 0,
      probeModels: () => probeModels(url, 500),
      modelPollMs,
      llmUrl: url,
      token: TEST_TOKEN,
    });
    return { llm, manager, models: modelsServer };
  }

  async function ready(): Promise<TestClient> {
    const c = await connect();
    c.send({ t: "hello", token: TEST_TOKEN });
    await c.waitFor("init");
    return c;
  }

  test("init says whether the server answers and which models are loaded", async () => {
    startWithModels([{ id: "flint", context_length: 262144, status: { value: "loaded" } }, { id: "qwen", status: { value: "unloaded" } }]);
    const c = await connect();
    c.send({ t: "hello", token: TEST_TOKEN });
    expect(await c.waitFor("init")).toEqual({
      t: "init",
      protocolVersion: PROTOCOL_VERSION,
      sessions: [],
      models: [
        { id: "flint", contextWindow: 262144, contextKnown: true, loaded: true },
        { id: "qwen", contextWindow: 32768, contextKnown: false, loaded: false },
      ],
      defaultModel: "flint",
      llmUrl: modelsServer!.url,
      llmOnline: true,
      connections: [expect.objectContaining({ id: "local", url: modelsServer!.url })],
      defaultConnectionId: "local",
      permissionRules: expect.objectContaining({ defaultMode: "auto" }),
      profiles: [],
      compactionSettings: { threshold: 80, method: "summary" },
      openRouterKey: false,
      modelLoads: [],
      webSettings: { enabled: true, searxngUrl: null },
      toolGroupsSettings: { startGroups: [] },
      imageGenSettings: { comfyuiPath: null },
      roles: roleInfos(),
    });
  });

  test("init reports an offline server", async () => {
    startWithModels([]);
    await modelsServer!.down();
    const c = await connect();
    c.send({ t: "hello", token: TEST_TOKEN });
    expect(await c.waitFor("init")).toMatchObject({ models: [], defaultModel: null, llmOnline: false });
  });

  test("going down, coming back and loading a model reach every client", async () => {
    const { models } = startWithModels([{ id: "flint", status: { value: "unloaded" } }]);
    const a = await ready();
    const b = await ready();

    await models.down();
    for (const c of [a, b]) {
      expect(await c.waitFor("models", (m) => !m.llmOnline)).toEqual({ t: "models", models: [], defaultModel: null, llmOnline: false });
    }

    models.models = [{ id: "flint", status: { value: "loaded" } }];
    models.up();
    for (const c of [a, b]) {
      expect(await c.waitFor("models", (m) => m.llmOnline)).toEqual({
        t: "models",
        models: [{ id: "flint", contextWindow: 32768, contextKnown: false, loaded: true }],
        defaultModel: "flint",
        llmOnline: true,
      });
    }

    models.models = [{ id: "flint", status: { value: "unloaded" } }];
    await a.waitFor("models", (m) => m.llmOnline && m.models[0]?.loaded === false);

    // Nothing changes: no more messages, however many polls run.
    const count = a.received.filter((m) => m.t === "models").length;
    const polled = models.requests;
    while (models.requests < polled + 3) await Bun.sleep(10);
    expect(a.received.filter((m) => m.t === "models")).toHaveLength(count);
  });

  test("refreshModels answers the requester even when nothing changed", async () => {
    startWithModels([{ id: "flint" }], 60_000);
    const a = await ready();
    const b = await ready();
    a.send({ t: "refreshModels" });
    expect(await a.waitFor("models")).toEqual({
      t: "models",
      models: [{ id: "flint", contextWindow: 32768, contextKnown: false }],
      defaultModel: "flint",
      llmOnline: true,
    });
    await Bun.sleep(20);
    expect(b.received.some((m) => m.t === "models")).toBe(false);

    // A change found by a refresh goes to everyone.
    modelsServer!.models = [{ id: "qwen" }];
    a.send({ t: "refreshModels" });
    expect((await b.waitFor("models")).models).toEqual([{ id: "qwen", contextWindow: 32768, contextKnown: false }]);
  });

  test("polls only while a client is connected", async () => {
    const { models } = startWithModels([{ id: "flint" }]);
    const c = await connect();
    await Bun.sleep(80);
    expect(models.requests).toBe(0);

    c.send({ t: "hello", token: TEST_TOKEN });
    await c.waitFor("init");
    while (models.requests < 3) await Bun.sleep(10);

    c.close();
    await c.closed;
    await Bun.sleep(40);
    const after = models.requests;
    await Bun.sleep(100);
    expect(models.requests).toBe(after);
  });

  test("a run that cannot reach the server triggers a probe at once and waits in the queue", async () => {
    const { llm, models } = startWithModels([{ id: "flint" }], 60_000);
    const c = await ready();
    await models.down();
    llm.reply({ error: "fetch failed: ECONNREFUSED" });
    c.send({ t: "create", inPlace: true, reqId: "r1", cwd: "/p", prompt: "x", model: "flint" });
    const queued = await c.waitFor("session", (m) => m.session.queueReason?.code === "connection_offline");
    expect(queued.session.status).toBe("queued");
    expect(queued.session.queueReason).toEqual({
      code: "connection_offline",
      // The server knows the connection's URL now: its host is the name (M4).
      params: { connectionId: "local", connection: new URL(models.url).host, url: models.url },
    });
    expect(await c.waitFor("models")).toMatchObject({ llmOnline: false });
  });

  test("sessions waiting for the server continue by themselves when it is back (SPEC 4.4)", async () => {
    const { llm, manager, models } = startWithModels([{ id: "flint" }]);
    const c = await ready();
    // The turn starts first, then the server goes down under it.
    const gate = deferred();
    llm.reply({ gate: gate.promise, error: "fetch failed: ECONNREFUSED" }, { text: ["back"] });
    c.send({ t: "create", inPlace: true, reqId: "r1", cwd: "/p", prompt: "first", model: "flint" });
    const id = (await c.waitFor("created")).id;
    await llm.waitForCall(1);
    await models.down();
    gate.resolve();
    await c.waitFor("session", (m) => m.session.id === id && m.session.queueReason?.code === "connection_offline");
    // Known down now: a new session waits without calling the model.
    c.send({ t: "create", inPlace: true, reqId: "r2", cwd: "/p", prompt: "second", model: "flint" });
    const id2 = (await c.waitFor("created", (m) => m.reqId === "r2")).id;
    await c.waitFor("session", (m) => m.session.id === id2 && m.session.queueReason?.code === "connection_offline");
    expect(llm.calls.length).toBe(1);
    // Nobody looks: the daemon still polls while sessions wait.
    c.close();
    await Bun.sleep(50);
    models.up();
    for (let i = 0; i < 500 && (manager.get(id)?.status !== "done" || manager.get(id2)?.status !== "done"); i++) await Bun.sleep(5);
    expect(manager.get(id)).toMatchObject({ status: "done", recap: "back" });
    expect(manager.get(id)?.queueReason).toBeUndefined();
    expect(manager.get(id2)?.status).toBe("done");
    // The cut turn goes on with a "continue" message after the failed reply.
    const first = manager.snapshot(id);
    expect(first.map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant"]);
    expect(first[2]).toMatchObject({ role: "user", origin: { kind: "resume" } });
    expect(manager.waitsForConnection()).toBe(false);
  });

  test("a server whose model list is broken still runs sessions: only an unreachable one holds the queue", async () => {
    const { llm, models } = startWithModels([], 20);
    (models as { models: unknown }).models = "broken";
    const c = await ready();
    llm.reply({ text: ["fine"] });
    c.send({ t: "create", inPlace: true, reqId: "r1", cwd: "/p", prompt: "x", model: "flint" });
    const done = await c.waitFor("session", (m) => m.session.status === "done");
    expect(done.session.recap).toBe("fine");
  });

  test("a server that lists its models but refuses the chat call ends the run with an error", async () => {
    const { llm, models } = startWithModels([{ id: "flint" }], 60_000);
    const c = await ready();
    llm.reply({ error: "fetch failed: ECONNREFUSED" });
    c.send({ t: "create", inPlace: true, reqId: "r1", cwd: "/p", prompt: "x", model: "flint" });
    const failed = await c.waitFor("session", (m) => m.session.status === "error");
    expect(failed.session.error?.code).toBe("llm_unreachable");
    expect(llm.calls.length).toBe(1);
    expect(models.requests).toBeGreaterThanOrEqual(2);
  });
});

test("abort is not held up by a slow rename save or a hanging model probe", async () => {
  const { deferred } = await import("./testing/fake-llm.ts");
  const probeGate = deferred();
  const saveGate = deferred();
  let gateSaves = false;
  const llm = createFakeLlm();
  const manager = new SessionManager({
    streamFn: llm.streamFn,
    store: {
      load: async () => [],
      save: async () => {
        if (gateSaves) await saveGate.promise;
      },
      delete: async () => {},
    },
  });
  let hang = false;
  server = startServer({
    manager,
    port: 0,
    probeModels: async () => {
      if (hang) await probeGate.promise;
      return { online: true, models: [{ id: "m", contextWindow: 1 }] };
    },
    modelPollMs: 60_000,
    llmUrl: "x",
    token: TEST_TOKEN,
  });
  const c = await connect();
  c.send({ t: "hello", token: TEST_TOKEN });
  await c.waitFor("init");
  llm.reply({ hang: true });
  c.send({ t: "create", inPlace: true, reqId: "r1", cwd: "/p", prompt: "x", model: "m" });
  const { id } = await c.waitFor("created");
  await c.waitFor("session", (m) => m.session.id === id && m.session.status === "running");

  hang = true;
  gateSaves = true;
  c.send({ t: "refreshModels" });
  c.send({ t: "rename", id, title: "renamed" });
  c.send({ t: "abort", id });
  await c.waitFor("session", (m) => m.session.title === "renamed");
  // The run stops while the probe and the save still hang (`stopped` itself shows after the save).
  const stopped = await c.waitFor("message", (m) => m.id === id && m.message.role === "assistant");
  expect(stopped.message).toMatchObject({ error: { code: "aborted" } });
  expect(c.received.some((m) => m.t === "models")).toBe(false);
  probeGate.resolve();
  saveGate.resolve();
  await c.waitFor("models");
  await c.waitFor("session", (m) => m.session.id === id && m.session.status === "stopped");
});
