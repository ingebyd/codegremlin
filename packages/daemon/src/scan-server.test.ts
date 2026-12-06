// CONN-035 over the wire: model scan of every connection, LM Studio load and unload, server discovery.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { StreamFn } from "@mariozechner/pi-agent-core";
import type { Model } from "@mariozechner/pi-ai";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConnectionRegistry } from "./connection-registry.ts";
import type { DiscoveryResult } from "./discovery.ts";
import { MemoryKeyStore } from "./keystore.ts";
import { scanModels, type ServerApp } from "./model-scan.ts";
import { ProfileRegistry } from "./profiles.ts";
import { chatModels, defaultModelOf, startServer, type DaemonServer } from "./server.ts";
import { sessionModelHooks } from "./session-models.ts";
import { SessionManager } from "./sessions.ts";
import { createFakeLlm } from "./testing/fake-llm.ts";
import { lmModel, startFakeServer, type FakeServer } from "./testing/fake-servers.ts";
import { TEST_TOKEN, TestClient } from "./testing/ws-client.ts";

let dir: string;
let server: DaemonServer | undefined;
let manager: SessionManager | undefined;
const clients: TestClient[] = [];
const fakes: FakeServer[] = [];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "gremlin-scan-"));
});
afterEach(async () => {
  for (const c of clients.splice(0)) c.close();
  const drained = manager?.shutdown();
  await server?.stop();
  await drained;
  server = undefined;
  manager = undefined;
  for (const f of fakes.splice(0)) await f.stop();
  await rm(dir, { recursive: true, force: true });
});

function fake(...args: Parameters<typeof startFakeServer>): FakeServer {
  const f = startFakeServer(...args);
  fakes.push(f);
  return f;
}

interface StartOptions {
  /** Connections besides the default `local` (llama.app fake). */
  extra?: Record<string, unknown>[];
  keys?: MemoryKeyStore;
  installed?: (app: ServerApp) => boolean;
  discover?: () => Promise<DiscoveryResult>;
  pollMs?: number;
}

/** A daemon with `local` on a fake llama.app and an LM Studio connection `lm` (key "lm-token"). */
async function start(opts: StartOptions = {}) {
  const app = fake("llama.app", { models: [{ id: "flint", status: { value: "unloaded", args: ["--ctx-size", "65536"] } }] });
  const lm = fake("lmstudio", {
    token: "lm-token",
    lmModels: [lmModel("nomic", { type: "embedding", max_context_length: 2048 }), lmModel("qwen"), lmModel("gpt-oss", { max_context_length: 131072 })],
  });
  const keys = opts.keys ?? new MemoryKeyStore();
  await keys.set("lm.k1", "lm-token");
  const path = join(dir, "config.json");
  await writeFile(
    path,
    JSON.stringify({
      connections: [
        { id: "local", type: "llama.app", url: app.url },
        { id: "lm", type: "lmstudio", url: lm.url, keyRef: "lm.k1" },
        ...(opts.extra ?? []),
      ],
    }),
  );
  const { registry } = await ConnectionRegistry.load({ path, keys, llmUrl: app.url });
  const { registry: profiles } = await ProfileRegistry.load({ path, connections: registry });
  const installed = opts.installed ?? (() => false);
  const hooks = sessionModelHooks(registry, { probe: (c, apiKey) => scanModels(c, apiKey, { timeoutMs: 500, installed }), fallbackUrl: app.url, profiles });
  const llm = createFakeLlm();
  const calls: Model<any>[] = [];
  const streamFn: StreamFn = (model, context, options) => {
    calls.push(model);
    return llm.streamFn(model, context, options);
  };
  manager = new SessionManager({ streamFn, connections: registry.all(), modelFactory: hooks.modelFactory, prepareRun: hooks.prepareRun });
  await manager.restore();
  server = startServer({
    manager,
    port: 0,
    connections: registry,
    probeConnection: hooks.probeConnection,
    discover: opts.discover,
    profiles,
    profileDefaults: hooks.profileDefaults,
    llmUrl: app.url,
    token: TEST_TOKEN,
    modelPollMs: opts.pollMs ?? 60_000,
    loadOptions: { timeoutMs: 2000 },
  });
  return { app, lm, registry, llm, calls };
}

async function client(): Promise<TestClient> {
  const c = await TestClient.connect(server!.url);
  clients.push(c);
  c.send({ t: "hello", token: TEST_TOKEN });
  await c.waitFor("init");
  return c;
}

describe("model scan of every connection", () => {
  test("connections.models: LM Studio's native list with its key; llama.app's list; cloud from the catalog", async () => {
    const { lm } = await start({ extra: [{ id: "claude", type: "anthropic" }] });
    const a = await client();

    a.send({ t: "connections.models", reqId: "m1", id: "lm" });
    const lmState = await a.waitFor("connectionModels", (m) => m.reqId === "m1");
    expect(lmState).toMatchObject({ t: "connectionModels", reqId: "m1", id: "lm", online: true, reachable: true, canLoad: true });
    expect(lmState.models.map((m) => [m.id, m.type, m.contextWindow, m.loaded, m.quantization, m.sizeBytes, m.capabilities])).toEqual([
      ["nomic", "embedding", 2048, false, "4bit", 16081498475, { vision: true, tools: true }],
      ["qwen", "llm", 32768, false, "4bit", 16081498475, { vision: true, tools: true }],
      ["gpt-oss", "llm", 32768, false, "4bit", 16081498475, { vision: true, tools: true }],
    ]);
    expect(lm.log.every((r) => r.auth === "Bearer lm-token")).toBe(true);

    a.send({ t: "connections.models", reqId: "m2", id: "local" });
    expect(await a.waitFor("connectionModels", (m) => m.reqId === "m2")).toEqual({
      t: "connectionModels",
      reqId: "m2",
      id: "local",
      online: true,
      reachable: true,
      models: [{ id: "flint", contextWindow: 65536, contextKnown: true, loaded: false }],
      canLoad: false,
    });

    a.send({ t: "connections.models", reqId: "m3", id: "claude" });
    const cloud = await a.waitFor("connectionModels", (m) => m.reqId === "m3");
    expect(cloud).toMatchObject({ id: "claude", online: true, canLoad: false });
    expect(cloud.models.length).toBeGreaterThan(0);
    expect(cloud.models[0]).toMatchObject({ contextKnown: true, capabilities: { tools: true } });

    a.send({ t: "connections.models", reqId: "m4", id: "nope" });
    expect(await a.waitFor("error", (m) => m.reqId === "m4")).toMatchObject({ code: "unknown_connection", params: { id: "nope" } });
  });

  test("after hello every client learns each connection's models; changes on a non-default local connection reach everyone", async () => {
    const { lm } = await start({ pollMs: 20 });
    const a = await client();
    const first = await a.waitFor("connectionModels", (m) => m.id === "lm" && m.online);
    expect(first.reqId).toBeUndefined();
    await a.waitFor("connectionModels", (m) => m.id === "local");
    // A later client gets what is known at once.
    const b = await client();
    for (const id of ["lm", "local"]) expect(await b.waitFor("connectionModels", (m) => m.id === id && m.online)).toMatchObject({ id });

    // LM Studio loads a model on its own (another app, the user): polled, so every client sees it.
    lm.lmModels[1]!.loaded_instances.push({ id: "qwen", config: { context_length: 8192 } });
    for (const c of [a, b]) {
      const got = await c.waitFor("connectionModels", (m) => m.id === "lm" && m.models.some((x) => x.loaded));
      expect(got.models.find((x) => x.id === "qwen")).toMatchObject({ loaded: true, contextWindow: 8192, instances: [{ id: "qwen", contextLength: 8192 }] });
    }
  });

  test("an LM Studio that is off: the hint code when the app is installed here", async () => {
    const { lm } = await start({ installed: (app) => app === "lmstudio" });
    await lm.down();
    const a = await client();
    a.send({ t: "connections.models", reqId: "m1", id: "lm" });
    expect(await a.waitFor("connectionModels", (m) => m.reqId === "m1")).toEqual({
      t: "connectionModels",
      reqId: "m1",
      id: "lm",
      online: false,
      reachable: false,
      models: [],
      hint: { code: "lmstudio_server_off", params: { port: lm.port } },
      canLoad: false,
    });
  });

  test("a session on LM Studio gets the loaded instance's context size", async () => {
    const { lm, llm, calls } = await start();
    lm.lmModels[1]!.loaded_instances.push({ id: "qwen", config: { context_length: 32768 } });
    const a = await client();
    llm.reply({ text: ["hi"] });
    // No model named: the loaded chat model (not the embedding one listed first).
    a.send({ t: "create", reqId: "c1", cwd: dir, prompt: "hi", inPlace: true, connectionId: "lm" });
    const { id } = await a.waitFor("created");
    await a.waitFor("session", (m) => m.session.id === id && m.session.status === "done");
    expect(calls[0]).toMatchObject({ id: "qwen", contextWindow: 32768, baseUrl: lm.url });
  });
});

describe("model profiles (CONN-036) take their context default from the scan", () => {
  test("the default is the loaded instance's size, follows a load, and a profile's own size wins on a run", async () => {
    const { lm, llm, calls } = await start();
    lm.lmModels[1]!.loaded_instances.push({ id: "qwen", config: { context_length: 32768 } });
    const a = await client();
    await a.waitFor("connectionModels", (m) => m.id === "lm" && m.models.some((x) => x.loaded));
    a.send({ t: "profiles.get", reqId: "p1", connectionId: "lm", modelId: "qwen" });
    expect(await a.waitFor("profile", (m) => m.reqId === "p1")).toMatchObject({ profile: {}, defaults: { contextWindow: 32768 } });
    // Not loaded: a guess of 32k, not the most the model takes (131072, CONN-178).
    a.send({ t: "profiles.get", reqId: "p2", connectionId: "lm", modelId: "gpt-oss" });
    expect(await a.waitFor("profile", (m) => m.reqId === "p2")).toMatchObject({ defaults: { contextWindow: 32768 } });
    a.send({ t: "models.load", reqId: "l1", connectionId: "lm", modelId: "gpt-oss", contextLength: 16384 });
    await a.waitFor("modelLoaded", (m) => m.reqId === "l1");
    a.send({ t: "profiles.get", reqId: "p3", connectionId: "lm", modelId: "gpt-oss" });
    expect(await a.waitFor("profile", (m) => m.reqId === "p3")).toMatchObject({ defaults: { contextWindow: 16384 } });

    // llama.app: --ctx-size from status.args.
    a.send({ t: "connections.models", reqId: "m1", id: "local" });
    await a.waitFor("connectionModels", (m) => m.reqId === "m1");
    a.send({ t: "profiles.get", reqId: "p4", connectionId: "local", modelId: "flint" });
    expect(await a.waitFor("profile", (m) => m.reqId === "p4")).toMatchObject({ defaults: { contextWindow: 65536 } });

    // A run gets the scanned size; with a profile size set, that one.
    llm.reply({ text: ["one"] }, { text: ["two"] });
    a.send({ t: "create", reqId: "c1", cwd: dir, prompt: "hi", inPlace: true, connectionId: "lm", model: "qwen" });
    const { id } = await a.waitFor("created");
    await a.waitFor("session", (m) => m.session.id === id && m.session.status === "done");
    expect(calls[0]).toMatchObject({ id: "qwen", contextWindow: 32768 });
    a.send({ t: "profiles.set", reqId: "s1", connectionId: "lm", modelId: "qwen", changes: { contextWindow: 24000 } });
    await a.waitFor("profile", (m) => m.reqId === "s1");
    a.send({ t: "prompt", id, text: "again" });
    await a.waitFor("session", (m) => m.session.id === id && m.session.status === "done" && m.session.recap === "two");
    expect(calls[1]).toMatchObject({ id: "qwen", contextWindow: 24000 });
  });
});

describe("LM Studio load and unload", () => {
  test("load with a context size: every client sees it loaded before the reply; unload by model id", async () => {
    const { lm } = await start();
    const a = await client();
    const b = await client();

    a.send({ t: "models.load", reqId: "l1", connectionId: "lm", modelId: "qwen", contextLength: 32768 });
    const loaded = await a.waitFor("modelLoaded", undefined, 3000);
    expect(loaded).toEqual({ t: "modelLoaded", reqId: "l1", connectionId: "lm", modelId: "qwen", instanceId: "qwen", contextLength: 32768 });
    expect(lm.log.find((r) => r.path === "/api/v1/models/load")).toEqual({
      method: "POST",
      path: "/api/v1/models/load",
      auth: "Bearer lm-token",
      body: { model: "qwen", context_length: 32768 },
    });
    // The broadcast came first.
    const seen = a.received.findIndex((m) => m.t === "connectionModels" && m.id === "lm" && m.models.some((x) => x.id === "qwen" && x.loaded));
    expect(seen).toBeGreaterThanOrEqual(0);
    expect(seen).toBeLessThan(a.received.indexOf(loaded));
    await b.waitFor("connectionModels", (m) => m.id === "lm" && m.models.some((x) => x.id === "qwen" && x.loaded === true));

    // Two instances: unloading the model unloads both.
    lm.lmModels[1]!.loaded_instances.push({ id: "qwen:2", config: { context_length: 4096 } });
    a.send({ t: "models.unload", reqId: "u1", connectionId: "lm", modelId: "qwen" });
    expect(await a.waitFor("modelUnloaded")).toEqual({ t: "modelUnloaded", reqId: "u1", connectionId: "lm", instanceIds: ["qwen", "qwen:2"] });
    await b.waitFor("connectionModels", (m) => m.id === "lm" && m.models.every((x) => !x.loaded));

    a.send({ t: "models.load", reqId: "l2", connectionId: "lm", modelId: "gpt-oss" });
    await a.waitFor("modelLoaded", (m) => m.reqId === "l2");
    a.send({ t: "models.unload", reqId: "u2", connectionId: "lm", instanceId: "gpt-oss" });
    expect(await a.waitFor("modelUnloaded", (m) => m.reqId === "u2")).toMatchObject({ instanceIds: ["gpt-oss"] });
  });

  test("load without a size leaves it to the server even with a profile context (the GUI sends that one itself)", async () => {
    const { lm } = await start();
    const a = await client();
    a.send({ t: "profiles.set", reqId: "p1", connectionId: "lm", modelId: "qwen", changes: { contextWindow: 24576 } });
    await a.waitFor("profile", (m) => m.reqId === "p1");
    a.send({ t: "models.load", reqId: "l1", connectionId: "lm", modelId: "qwen" });
    await a.waitFor("modelLoaded", (m) => m.reqId === "l1", 3000);
    const loads = () => lm.log.filter((r) => r.path === "/api/v1/models/load").map((r) => r.body);
    expect(loads()).toEqual([{ model: "qwen" }]);

    a.send({ t: "models.unload", reqId: "u1", connectionId: "lm", modelId: "qwen" });
    await a.waitFor("modelUnloaded", (m) => m.reqId === "u1");
    a.send({ t: "models.load", reqId: "l2", connectionId: "lm", modelId: "qwen", contextLength: 24576 });
    expect(await a.waitFor("modelLoaded", (m) => m.reqId === "l2", 3000)).toMatchObject({ contextLength: 24576 });
    expect(loads()).toEqual([{ model: "qwen" }, { model: "qwen", context_length: 24576 }]);
  });

  test("refusals come as codes", async () => {
    await start();
    const a = await client();
    const err = async (msg: Record<string, unknown>) => {
      a.send(msg);
      return a.waitFor("error", (m) => m.reqId === msg.reqId, 3000);
    };
    expect(await err({ t: "models.load", reqId: "e1", connectionId: "local", modelId: "flint" })).toMatchObject({
      code: "model_control_unsupported",
      params: { id: "local", type: "llama.app" },
    });
    expect(await err({ t: "models.unload", reqId: "e2", connectionId: "local", modelId: "flint" })).toMatchObject({ code: "model_control_unsupported" });
    expect(await err({ t: "models.load", reqId: "e3", connectionId: "lm", modelId: "missing" })).toMatchObject({
      code: "model_not_found",
      params: { connectionId: "lm", modelId: "missing" },
    });
    expect(await err({ t: "models.unload", reqId: "e4", connectionId: "lm", modelId: "qwen" })).toMatchObject({ code: "model_not_found" });
    expect(await err({ t: "models.load", reqId: "e5", connectionId: "lm", modelId: "qwen", contextLength: 0 })).toMatchObject({ code: "invalid_message" });
    expect(await err({ t: "models.load", reqId: "e6", connectionId: "lm", modelId: "qwen", contextLength: 1.5 })).toMatchObject({ code: "invalid_message" });
    expect(await err({ t: "models.load", reqId: "e7", connectionId: "lm", modelId: " " })).toMatchObject({ code: "invalid_message" });
    expect(await err({ t: "models.unload", reqId: "e8", connectionId: "lm" })).toMatchObject({ code: "invalid_message" });
    expect(await err({ t: "models.load", reqId: "e9", connectionId: "ghost", modelId: "qwen" })).toMatchObject({ code: "unknown_connection" });
  });

  test("unload by model id from a server that is off or refuses the key: those codes, not 'model not found'", async () => {
    const { lm } = await start();
    const a = await client();
    lm.token = "rotated";
    a.send({ t: "models.unload", reqId: "u1", connectionId: "lm", modelId: "qwen" });
    expect(await a.waitFor("error", (m) => m.reqId === "u1")).toMatchObject({ code: "connection_auth_failed", params: { id: "lm" } });
    await lm.down();
    a.send({ t: "models.unload", reqId: "u2", connectionId: "lm", modelId: "qwen" });
    expect(await a.waitFor("error", (m) => m.reqId === "u2")).toMatchObject({ code: "llm_unreachable", params: { url: lm.url } });
  });

  test("a key LM Studio refuses: connection_auth_failed", async () => {
    const keys = new MemoryKeyStore();
    const { lm } = await start({ keys });
    lm.token = "rotated";
    const a = await client();
    a.send({ t: "models.load", reqId: "l1", connectionId: "lm", modelId: "qwen" });
    expect(await a.waitFor("error", (m) => m.reqId === "l1")).toMatchObject({ code: "connection_auth_failed", params: { id: "lm" } });
    a.send({ t: "connections.models", reqId: "m1", id: "lm" });
    expect(await a.waitFor("connectionModels", (m) => m.reqId === "m1")).toMatchObject({ online: false, reachable: true, hint: { code: "auth_required" } });
  });
});

describe("server discovery", () => {
  const found = (port: number, extra: Record<string, unknown> = {}) => ({
    url: `http://127.0.0.1:${port}/v1`,
    port,
    type: "openai-compatible" as const,
    server: "ollama" as const,
    modelCount: 2,
    ...extra,
  });

  test("searched at start; a client gets the result after init; a connection on a found server is marked", async () => {
    let calls = 0;
    let result: DiscoveryResult = { servers: [found(11434)], hints: [{ code: "lmstudio_server_off", params: { port: 1234 } }] };
    const { app } = await start({
      discover: async () => {
        calls++;
        return structuredClone(result);
      },
    });
    const a = await client();
    const first = await a.waitFor("discovery");
    expect(first).toEqual({ t: "discovery", servers: [found(11434)], hints: [{ code: "lmstudio_server_off", params: { port: 1234 } }] });
    expect(calls).toBe(1);

    // "Find again": the requester gets the result by reqId, everyone gets the change.
    const b = await client();
    result = { servers: [found(11434), { ...found(app.port), type: "llama.app", server: "llama.app", url: app.url }], hints: [] };
    a.send({ t: "discovery.scan", reqId: "d1" });
    const answer = await a.waitFor("discovery", (m) => m.reqId === "d1");
    // The found llama.app is the `local` connection already.
    expect(answer.servers).toEqual([found(11434), { ...found(app.port), type: "llama.app", server: "llama.app", url: app.url, connectionId: "local" }]);
    expect(answer.hints).toEqual([]);
    await b.waitFor("discovery", (m) => m.reqId === undefined && m.servers.length === 2);

    // Adding the found Ollama as a connection marks it for everyone.
    a.send({ t: "connections.add", reqId: "c1", connection: { type: "openai-compatible", url: "http://localhost:11434/v1" } });
    await a.waitFor("connectionSaved");
    const marked = await b.waitFor("discovery", (m) => m.servers[0]?.connectionId !== undefined);
    expect(marked.servers[0]).toMatchObject({ port: 11434, connectionId: "openai-compatible" });
  });

  test("searches in flight are shared; without a discover function the answer is empty", async () => {
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    await start({
      discover: async () => {
        calls++;
        await gate;
        return { servers: [], hints: [] };
      },
    });
    const a = await client();
    a.send({ t: "discovery.scan", reqId: "d1" });
    a.send({ t: "discovery.scan", reqId: "d2" });
    await Bun.sleep(30);
    release();
    await a.waitFor("discovery", (m) => m.reqId === "d2");
    expect(calls).toBe(1);
  });

  test("no discover option: discovery.scan answers an empty result and nothing is sent unasked", async () => {
    await start();
    const a = await client();
    a.send({ t: "discovery.scan", reqId: "d1" });
    expect(await a.waitFor("discovery", (m) => m.reqId === "d1")).toEqual({ t: "discovery", reqId: "d1", servers: [], hints: [] });
    expect(a.received.filter((m) => m.t === "discovery")).toHaveLength(1);
  });
});

test("defaultModelOf: a loaded chat model first, never an embedding one", () => {
  expect(defaultModelOf([])).toBeNull();
  expect(defaultModelOf([{ id: "e", contextWindow: 1, type: "embedding" }])).toBeNull();
  expect(defaultModelOf([{ id: "e", contextWindow: 1, type: "embedding" }, { id: "a", contextWindow: 1 }, { id: "b", contextWindow: 1, loaded: true }])).toBe("b");
  expect(defaultModelOf([{ id: "a", contextWindow: 1, loaded: false }, { id: "b", contextWindow: 1 }])).toBe("a");
});

test("chatModels: the pickers' list leaves out embedding models and models the server does not serve now", () => {
  expect(
    chatModels([
      { id: "e", contextWindow: 1, type: "embedding" },
      { id: "off", contextWindow: 1, servable: false },
      { id: "ok", contextWindow: 1, servable: true },
      { id: "plain", contextWindow: 1 },
    ]).map((m) => m.id),
  ).toEqual(["ok", "plain"]);
});

test("models and init.models list only chat models of the default connection", async () => {
  const lmServer = startFakeServer("lmstudio", { lmModels: [lmModel("nomic", { type: "embedding" }), lmModel("qwen")] });
  fakes.push(lmServer);
  const path = join(dir, "config.json");
  await writeFile(path, JSON.stringify({ connections: [{ id: "lm", type: "lmstudio", url: lmServer.url }] }));
  const { registry } = await ConnectionRegistry.load({ path, llmUrl: lmServer.url });
  const hooks = sessionModelHooks(registry, { probe: (c, k) => scanModels(c, k, { timeoutMs: 500, installed: () => false }) });
  manager = new SessionManager({ streamFn: createFakeLlm().streamFn, connections: registry.all(), modelFactory: hooks.modelFactory, prepareRun: hooks.prepareRun });
  server = startServer({ manager, port: 0, connections: registry, probeConnection: hooks.probeConnection, llmUrl: lmServer.url, token: TEST_TOKEN, modelPollMs: 60_000 });
  const c = await client();
  const init = c.received[0] as Extract<(typeof c.received)[number], { t: "init" }>;
  expect(init.models.map((m) => m.id)).toEqual(["qwen"]);
  expect((await c.waitFor("connectionModels", (m) => m.id === "lm")).models.map((m) => m.id)).toEqual(["nomic", "qwen"]);
});
