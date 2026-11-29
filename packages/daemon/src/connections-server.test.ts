// `connections.*` over the wire and sessions on several connections, wired as `index.ts` wires them.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { StreamFn } from "@mariozechner/pi-agent-core";
import { getModels, type Model } from "@mariozechner/pi-ai";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConnectionRegistry } from "./connection-registry.ts";
import { FileKeyStore, MemoryKeyStore, secretsPath, type KeyStore } from "./keystore.ts";
import { scanModels } from "./model-scan.ts";
import { startServer, type DaemonServer } from "./server.ts";
import { sessionModelHooks } from "./session-models.ts";
import { SessionManager, type SessionRecord } from "./sessions.ts";
import { createFakeLlm } from "./testing/fake-llm.ts";
import { startFakeModelsServer, type FakeModelsServer } from "./testing/fake-models-server.ts";
import { startFakeServer, type FakeServer } from "./testing/fake-servers.ts";
import { TEST_TOKEN, TestClient } from "./testing/ws-client.ts";

let dir: string;
let server: DaemonServer | undefined;
let manager: SessionManager | undefined;
const clients: TestClient[] = [];
const fakes: FakeModelsServer[] = [];
const lmFakes: FakeServer[] = [];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "gremlin-conn-"));
});
afterEach(async () => {
  for (const c of clients.splice(0)) c.close();
  const drained = manager?.shutdown();
  await server?.stop();
  await drained;
  server = undefined;
  manager = undefined;
  for (const f of fakes.splice(0)) await f.stop();
  for (const f of lmFakes.splice(0)) await f.stop();
  await rm(dir, { recursive: true, force: true });
});

function memoryStore(records = new Map<string, SessionRecord>()) {
  return {
    records,
    load: async () => [...records.values()].map((r) => structuredClone(r)),
    save: async (r: SessionRecord) => void records.set(r.id, structuredClone(r)),
    delete: async (id: string) => void records.delete(id),
  };
}

/** Every LLM call: the model pi got (API, URL) and the key. */
interface Call {
  model: Model<any>;
  apiKey: string | undefined;
}

async function start<K extends KeyStore = MemoryKeyStore>(opts: { config?: unknown; keys?: K; store?: ReturnType<typeof memoryStore> } = {}) {
  const local = startFakeModelsServer([{ id: "flint", context_length: 65536 }]);
  fakes.push(local);
  const path = join(dir, "config.json");
  if (opts.config !== undefined) await writeFile(path, JSON.stringify(opts.config));
  const keys = (opts.keys ?? new MemoryKeyStore()) as K;
  const { registry } = await ConnectionRegistry.load({ path, keys, llmUrl: local.url });
  const hooks = sessionModelHooks(registry, { probe: (c, apiKey) => scanModels(c, apiKey, { timeoutMs: 500, installed: () => false }), fallbackUrl: local.url });
  const llm = createFakeLlm();
  const calls: Call[] = [];
  const streamFn: StreamFn = (model, context, options) => {
    calls.push({ model, apiKey: options?.apiKey });
    return llm.streamFn(model, context, options);
  };
  manager = new SessionManager({ streamFn, connections: registry.all(), modelFactory: hooks.modelFactory, prepareRun: hooks.prepareRun, store: opts.store });
  await manager.restore();
  server = startServer({
    manager,
    port: 0,
    connections: registry,
    probeConnection: hooks.probeConnection,
    llmUrl: local.url,
    token: TEST_TOKEN,
    testOptions: { timeoutMs: 500 },
    modelPollMs: 20,
  });
  return { registry, keys, path, llm, calls, local, manager };
}

async function client(): Promise<TestClient> {
  const c = await TestClient.connect(server!.url);
  clients.push(c);
  c.send({ t: "hello", token: TEST_TOKEN });
  await c.waitFor("init");
  return c;
}

async function done(m: SessionManager, id: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    const s = m.get(id)?.status;
    if (s === "done" || s === "error") return;
    await Bun.sleep(5);
  }
  throw new Error(`session ${id} did not finish: ${m.get(id)?.status}`);
}

describe("connections over the wire", () => {
  test("init lists the implicit `local`; list, add, update and remove answer and tell every client", async () => {
    const { local, path, keys } = await start();
    const a = await client();
    const b = await client();
    expect(a.received[0]).toMatchObject({
      t: "init",
      defaultConnectionId: "local",
      llmUrl: local.url,
      models: [{ id: "flint", contextWindow: 65536 }],
      connections: [{ id: "local", type: "openai-compatible", url: local.url, kind: "local", format: "chat", hasKey: false }],
    });

    a.send({ t: "connections.list", reqId: "l1" });
    expect(await a.waitFor("connections", (m) => m.reqId === "l1")).toMatchObject({ defaultConnectionId: "local", connections: [{ id: "local" }] });

    a.send({ t: "connections.add", reqId: "r1", connection: { type: "openai-compatible", url: "https://router.test/api/v1", name: "Router", apiKey: "sk-or" } });
    const saved = await a.waitFor("connectionSaved");
    expect(saved).toEqual({
      t: "connectionSaved",
      reqId: "r1",
      connection: {
        id: "openai-compatible",
        type: "openai-compatible",
        name: "Router",
        displayName: "Router",
        url: "https://router.test/api/v1",
        format: "chat",
        formats: ["chat", "responses", "messages"],
        kind: "cloud",
        limit: 8,
        hasKey: true,
      },
    });
    // Every client hears of the new list; nobody ever gets the key.
    const pushed = await b.waitFor("connections", (m) => m.reqId === undefined);
    expect(pushed.connections.map((c) => c.id)).toEqual(["local", "openai-compatible"]);
    for (const m of [...a.received, ...b.received]) expect(JSON.stringify(m)).not.toContain("sk-or");
    expect(await readFile(path, "utf8")).not.toContain("sk-or");
    expect([...keys.keys.values()]).toEqual(["sk-or"]);

    a.send({ t: "connections.update", reqId: "r2", id: "openai-compatible", changes: { format: "responses", maxConcurrent: 2 } });
    expect((await a.waitFor("connectionSaved", (m) => m.reqId === "r2")).connection).toMatchObject({ format: "responses", limit: 2 });

    a.send({ t: "connections.remove", reqId: "r3", id: "openai-compatible" });
    expect(await a.waitFor("connectionRemoved")).toEqual({ t: "connectionRemoved", reqId: "r3", id: "openai-compatible" });
    expect(keys.keys.size).toBe(0);
    expect((await b.waitFor("connections", (m) => m.connections.length === 1)).connections[0]!.id).toBe("local");
  });

  test("errors come as codes with params, to the requester", async () => {
    await start();
    const c = await client();
    c.send({ t: "connections.update", reqId: "e1", id: "nope", changes: {} });
    expect(await c.waitFor("error", (m) => m.reqId === "e1")).toEqual({ t: "error", reqId: "e1", code: "unknown_connection", params: { id: "nope" } });
    c.send({ t: "connections.add", reqId: "e2", connection: { type: "lmstudio" } });
    expect(await c.waitFor("error", (m) => m.reqId === "e2")).toMatchObject({ code: "connection_invalid", params: { field: "url" } });
    c.send({ t: "connections.add", reqId: "e3", id: "local", connection: { type: "openai" } });
    expect(await c.waitFor("error", (m) => m.reqId === "e3")).toMatchObject({ code: "connection_exists", params: { id: "local" } });
    c.send({ t: "connections.add", reqId: "ok", id: "my-lm", connection: { type: "lmstudio", url: "http://127.0.0.1:1/v1" } });
    expect((await c.waitFor("connectionSaved", (m) => m.reqId === "ok")).connection.id).toBe("my-lm");
    c.send({ t: "connections.add", reqId: "e6", id: "bad id", connection: { type: "openai" } });
    expect(await c.waitFor("error", (m) => m.reqId === "e6")).toMatchObject({ code: "connection_invalid", params: { field: "id" } });
    c.send({ t: "connections.add", reqId: "e4", connection: "junk" });
    expect(await c.waitFor("error", (m) => m.reqId === "e4")).toMatchObject({ code: "invalid_message" });
    c.send({ t: "create", reqId: "e5", cwd: dir, prompt: "x", inPlace: true, connectionId: "ghost" });
    expect(await c.waitFor("error", (m) => m.reqId === "e5")).toMatchObject({ code: "unknown_connection", params: { id: "ghost" } });
  });

  test("a connection with sessions (their model or their chip model) is not removed", async () => {
    const { local } = await start({
      config: {
        connections: [
          { id: "local", type: "llama.app" },
          { id: "lm", type: "lmstudio", url: "http://127.0.0.1:1/v1" },
        ],
      },
    });
    void local;
    const c = await client();
    c.send({ t: "create", reqId: "c1", cwd: dir, prompt: "hi", inPlace: true, model: "flint", chipModel: "fast", chipConnectionId: "lm" });
    const { id } = await c.waitFor("created");
    expect(manager!.get(id)?.chipModel).toEqual({ connectionId: "lm", modelId: "fast" });
    c.send({ t: "connections.remove", reqId: "r1", id: "lm" });
    expect(await c.waitFor("error", (m) => m.reqId === "r1")).toEqual({ t: "error", reqId: "r1", code: "connection_in_use", params: { id: "lm", count: 1 } });
    c.send({ t: "connections.remove", reqId: "r2", id: "local" });
    expect(await c.waitFor("error", (m) => m.reqId === "r2")).toMatchObject({ code: "connection_in_use", params: { id: "local", count: 1 } });
  });

  test("connections.test checks a saved connection with its key, or a draft, without saving anything", async () => {
    const { path } = await start();
    const c = await client();
    c.send({ t: "connections.test", reqId: "t1", id: "local" });
    const saved = await c.waitFor("connectionTest");
    // The fake server lists models only: no format endpoint there.
    expect(saved).toEqual({ t: "connectionTest", reqId: "t1", result: { reachable: true, auth: "ok", formats: { chat: false, responses: false, messages: false } } });
    c.send({ t: "connections.test", reqId: "t2", connection: { type: "lmstudio", url: "http://127.0.0.1:1/v1" } });
    expect((await c.waitFor("connectionTest", (m) => m.reqId === "t2")).result).toMatchObject({ reachable: false, error: { code: "llm_unreachable" } });
    await expect(readFile(path, "utf8")).rejects.toThrow();
  });
});

describe("keys in secrets.json (SPEC 9)", () => {
  test("add, use, restart, rotate and remove a key: secrets.json 0600 has it, config.json and clients never", async () => {
    const keysPath = secretsPath(dir);
    const { store } = await FileKeyStore.open(keysPath);
    // The fake local server, so the turn does not wait for a real one.
    const { path, calls, local } = await start({ keys: store });
    const c = await client();
    c.send({ t: "connections.add", reqId: "a1", id: "lm", connection: { type: "openai-compatible", url: local.url, kind: "local", apiKey: "sk-file-1" } });
    expect((await c.waitFor("connectionSaved", (m) => m.reqId === "a1")).connection).toMatchObject({ id: "lm", hasKey: true });
    const ref = JSON.parse(await readFile(path, "utf8")).connections.find((x: { id: string }) => x.id === "lm").keyRef as string;
    expect(JSON.parse(await readFile(keysPath, "utf8"))).toEqual({ keys: { [ref]: "sk-file-1" } });
    expect((await stat(keysPath)).mode & 0o777).toBe(0o600);
    expect(await readFile(path, "utf8")).not.toContain("sk-file");

    // A turn on the connection gets the key.
    c.send({ t: "create", reqId: "c1", cwd: dir, prompt: "hi", inPlace: true, model: "flint", connectionId: "lm" });
    const id = (await c.waitFor("created", (m) => m.reqId === "c1")).id;
    await done(manager!, id);
    expect(calls.at(-1)?.apiKey).toBe("sk-file-1");
    c.send({ t: "delete", id });
    for (let i = 0; i < 200 && manager!.get(id); i++) await Bun.sleep(5);

    // After a restart the key comes from the file.
    const reopened = await FileKeyStore.open(keysPath);
    expect(reopened.warnings).toEqual([]);
    const { registry } = await ConnectionRegistry.load({ path, keys: reopened.store, llmUrl: "http://127.0.0.1:9/v1" });
    expect(registry.infoOf("lm").hasKey).toBe(true);
    expect(await registry.apiKey("lm")).toBe("sk-file-1");

    c.send({ t: "connections.update", reqId: "u1", id: "lm", changes: { apiKey: "sk-file-2" } });
    await c.waitFor("connectionSaved", (m) => m.reqId === "u1");
    expect(Object.values(JSON.parse(await readFile(keysPath, "utf8")).keys)).toEqual(["sk-file-2"]);

    c.send({ t: "connections.remove", reqId: "r1", id: "lm" });
    expect(await c.waitFor("connectionRemoved", (m) => m.reqId === "r1")).toMatchObject({ id: "lm" });
    expect(JSON.parse(await readFile(keysPath, "utf8"))).toEqual({ keys: {} });
    for (const m of c.received) expect(JSON.stringify(m)).not.toContain("sk-file");
  });

  test("a broken secrets.json: connections show no key, a new key is refused, the file stays as it was", async () => {
    const keysPath = secretsPath(dir);
    await writeFile(keysPath, '{"keys": {"lm.k": "sk-old"', { mode: 0o600 });
    const { store, warnings } = await FileKeyStore.open(keysPath);
    expect(warnings).toHaveLength(1);
    await start({ keys: store, config: { connections: [{ id: "lm", type: "lmstudio", url: "http://127.0.0.1:1234/v1", keyRef: "lm.k" }] } });
    const c = await client();
    expect(c.received[0]).toMatchObject({ t: "init", connections: [{ id: "lm", hasKey: false }] });
    c.send({ t: "connections.update", reqId: "u1", id: "lm", changes: { apiKey: "sk-new" } });
    const err = await c.waitFor("error", (m) => m.reqId === "u1");
    expect(err).toMatchObject({ code: "keychain_failed" });
    expect(JSON.stringify(err)).not.toContain("sk-");
    expect(await readFile(keysPath, "utf8")).toBe('{"keys": {"lm.k": "sk-old"');
  });
});

describe("sessions on their connection (SPEC 4.1)", () => {
  test("each format reaches pi as its API on the connection's URL; the key goes with it", async () => {
    const keys = new MemoryKeyStore();
    keys.keys.set("lm", "lm-token");
    // A stand-in LM Studio (its token is the connection's key), so no real server on 1234 is needed.
    const lm = startFakeServer("lmstudio", {
      token: "lm-token",
      lmModels: [{ key: "qwen", type: "llm", max_context_length: 32768, loaded_instances: [{ id: "qwen", config: { context_length: 32768 } }] }],
    });
    const lmOpen = startFakeServer("lmstudio", {
      lmModels: [{ key: "qwen", type: "llm", max_context_length: 32768, loaded_instances: [{ id: "qwen", config: { context_length: 32768 } }] }],
    });
    lmFakes.push(lm, lmOpen);
    const { calls, local } = await start({
      keys,
      config: {
        connections: [
          { id: "local", type: "llama.app" },
          { id: "lm", type: "lmstudio", url: lm.url, format: "responses", keyRef: "lm" },
          { id: "lm-msg", type: "lmstudio", url: lmOpen.url, format: "messages" },
        ],
      },
    });
    const c = await client();
    const ids: string[] = [];
    for (const [i, connectionId] of [undefined, "lm", "lm-msg"].entries()) {
      c.send({ t: "create", reqId: `c${i}`, cwd: dir, prompt: "hi", inPlace: true, model: "qwen", ...(connectionId ? { connectionId } : {}) });
      ids.push((await c.waitFor("created", (m) => m.reqId === `c${i}`)).id);
      await done(manager!, ids[i]!);
    }
    expect(calls.map((x) => [x.model.api, x.model.baseUrl, x.model.provider, x.apiKey])).toEqual([
      ["openai-completions", local.url, "local", "local"],
      ["openai-responses", lm.url, "lm", "lm-token"],
      ["anthropic-messages", lmOpen.url.replace(/\/v1$/, ""), "lm-msg", "local"],
    ]);
    expect(manager!.get(ids[1]!)?.model).toEqual({ connectionId: "lm", modelId: "qwen" });
  });

  test("a change to the connection applies from the session's next turn", async () => {
    // Two servers that answer the model list: the session's connection moves from one to the other.
    const one = startFakeModelsServer([{ id: "qwen" }]);
    const two = startFakeModelsServer([{ id: "qwen" }]);
    fakes.push(one, two);
    const { calls } = await start({ config: { connections: [{ id: "lm", type: "lmstudio", url: one.url }] } });
    const c = await client();
    c.send({ t: "create", reqId: "c1", cwd: dir, prompt: "one", inPlace: true, model: "qwen" });
    const { id } = await c.waitFor("created");
    await done(manager!, id);
    c.send({ t: "connections.update", reqId: "u1", id: "lm", changes: { format: "responses", url: two.url } });
    await c.waitFor("connectionSaved");
    c.send({ t: "prompt", id, text: "two" });
    for (let i = 0; i < 200 && calls.length < 2; i++) await Bun.sleep(5);
    await done(manager!, id);
    expect(calls.map((x) => `${x.model.api} ${x.model.baseUrl}`)).toEqual([`openai-completions ${one.url}`, `openai-responses ${two.url}`]);
  });

  test("cloud: catalog model with the stored key; no key or an unknown model ends the turn with a code", async () => {
    const keys = new MemoryKeyStore();
    keys.keys.set("claude", "sk-ant");
    const sonnet = getModels("anthropic")[0]!.id;
    const { calls } = await start({
      keys,
      config: {
        connections: [
          { id: "claude", type: "anthropic", keyRef: "claude" },
          { id: "oa", type: "openai" },
        ],
      },
    });
    const c = await client();
    // The default connection is cloud here: its models are pi-ai's catalog.
    expect(c.received[0]).toMatchObject({ t: "init", defaultConnectionId: "claude", llmOnline: true });
    expect((c.received[0] as { models: unknown[] }).models.length).toBeGreaterThan(0);

    c.send({ t: "create", reqId: "c1", cwd: dir, prompt: "hi", inPlace: true, model: sonnet });
    const ok = (await c.waitFor("created", (m) => m.reqId === "c1")).id;
    await done(manager!, ok);
    expect(calls[0]).toMatchObject({ model: { api: "anthropic-messages", provider: "anthropic", baseUrl: "https://api.anthropic.com", id: sonnet }, apiKey: "sk-ant" });

    c.send({ t: "create", reqId: "c2", cwd: dir, prompt: "hi", inPlace: true, model: "gpt-5", connectionId: "oa" });
    const noKey = (await c.waitFor("created", (m) => m.reqId === "c2")).id;
    await done(manager!, noKey);
    expect(manager!.get(noKey)).toMatchObject({ status: "error", error: { code: "api_key_required", params: { id: "oa" } } });

    c.send({ t: "create", reqId: "c3", cwd: dir, prompt: "hi", inPlace: true, model: "no-such-model" });
    const unknown = (await c.waitFor("created", (m) => m.reqId === "c3")).id;
    await done(manager!, unknown);
    expect(manager!.get(unknown)).toMatchObject({ status: "error", error: { code: "unknown_model", params: { connectionId: "claude", modelId: "no-such-model" } } });
    // The prompt stays in the transcript, and the failed reply carries the same code.
    expect(manager!.snapshot(unknown)).toMatchObject([
      { role: "user", text: "hi" },
      { role: "assistant", error: { code: "unknown_model" } },
    ]);
    expect(calls).toHaveLength(1);
  });

  test("a session on another local connection waits for its server and goes on when it is back", async () => {
    const lm = startFakeModelsServer([{ id: "qwen" }]);
    fakes.push(lm);
    const { llm } = await start({ config: { connections: [{ id: "local", type: "llama.app" }, { id: "lm", type: "lmstudio", url: lm.url }] } });
    const c = await client();
    await lm.down();
    // Every local connection is polled while a client looks (CONN-035): the daemon learns it is down
    // before the run, which then waits in the queue without trying.
    await c.waitFor("connectionModels", (m) => m.id === "lm" && !m.reachable);
    llm.reply({ text: ["back"] });
    c.send({ t: "create", reqId: "c1", cwd: dir, prompt: "hi", inPlace: true, model: "qwen", connectionId: "lm" });
    const { id } = await c.waitFor("created");
    const queued = await c.waitFor("session", (m) => m.session.id === id && m.session.queueReason?.code === "connection_offline");
    expect(queued.session.queueReason).toEqual({
      code: "connection_offline",
      params: { connectionId: "lm", connection: new URL(lm.url).host, url: lm.url },
    });
    // Only the default connection's state goes out as `models`.
    expect(c.received.filter((m) => m.t === "models")).toEqual([]);
    lm.up();
    await done(manager!, id);
    expect(manager!.get(id)).toMatchObject({ status: "done", recap: "back" });
  });

  test("a remote OpenAI-compatible server (cloud limits) still lists its own models", async () => {
    const remote = startFakeModelsServer([{ id: "router/model" }]);
    fakes.push(remote);
    // `kind: cloud` stands in for a remote host: the fake server listens on loopback.
    await start({ config: { connections: [{ id: "router", type: "openai-compatible", url: remote.url, kind: "cloud" }] } });
    const c = await client();
    expect(c.received[0]).toMatchObject({
      t: "init",
      defaultConnectionId: "router",
      llmOnline: true,
      models: [{ id: "router/model" }],
      connections: [{ id: "router", kind: "cloud", limit: 8 }],
    });
  });

  test("a server made local over the wire (POLISH-066) waits for its server in the queue like any local one", async () => {
    const box = startFakeModelsServer([{ id: "qwen" }]);
    fakes.push(box);
    // `kind: cloud` stands in for a LAN host by its address: the fake server listens on loopback.
    const { llm, path } = await start({ config: { connections: [{ id: "local", type: "llama.app" }, { id: "box", type: "openai-compatible", url: box.url, kind: "cloud" }] } });
    const c = await client();
    c.send({ t: "connections.update", reqId: "u1", id: "box", changes: { kind: "local" } });
    expect((await c.waitFor("connectionSaved", (m) => m.reqId === "u1")).connection).toMatchObject({ kind: "local", ownKind: "local", limit: 2, hasKey: false });
    expect(JSON.parse(await readFile(path, "utf8")).connections[1]).toEqual({ id: "box", type: "openai-compatible", url: box.url, kind: "local" });
    expect(manager!.limitOf("box")).toBe(2);
    await box.down();
    await c.waitFor("connectionModels", (m) => m.id === "box" && !m.reachable);
    llm.reply({ text: ["back"] });
    c.send({ t: "create", reqId: "c1", cwd: dir, prompt: "hi", inPlace: true, model: "qwen", connectionId: "box" });
    const { id } = await c.waitFor("created");
    await c.waitFor("session", (m) => m.session.id === id && m.session.queueReason?.code === "connection_offline");
    box.up();
    await done(manager!, id);
    expect(manager!.get(id)).toMatchObject({ status: "done", recap: "back" });

    // Cloud again: the cloud limit.
    c.send({ t: "connections.update", reqId: "u2", id: "box", changes: { kind: "cloud" } });
    expect((await c.waitFor("connectionSaved", (m) => m.reqId === "u2")).connection).toMatchObject({ kind: "cloud", ownKind: "cloud", limit: 8 });
    expect(manager!.limitOf("box")).toBe(8);
  });

  test("old sessions on `local` keep working after the first connection is added", async () => {
    const store = memoryStore();
    const first = await start({ store });
    const c = await client();
    c.send({ t: "create", reqId: "c1", cwd: dir, prompt: "before", inPlace: true });
    const { id } = await c.waitFor("created");
    await done(manager!, id);
    expect(manager!.get(id)?.model).toEqual({ connectionId: "local", modelId: "flint" });
    c.send({ t: "connections.add", reqId: "a1", connection: { type: "openai", apiKey: "sk" } });
    await c.waitFor("connectionSaved");
    // `local` went into the file with the rest.
    expect(JSON.parse(await readFile(first.path, "utf8")).connections.map((x: { id: string }) => x.id)).toEqual(["local", "openai"]);

    // A restart with the same files: the session comes back on `local` and runs there.
    c.close();
    const drained = manager!.shutdown();
    await server!.stop();
    await drained;
    server = undefined;
    const config = JSON.parse(await readFile(first.path, "utf8"));
    const second = await start({ store, config, keys: first.keys });
    const c2 = await client();
    expect(c2.received[0]).toMatchObject({ t: "init", defaultConnectionId: "local" });
    c2.send({ t: "prompt", id, text: "after" });
    for (let i = 0; i < 200 && second.calls.length < 1; i++) await Bun.sleep(5);
    await done(manager!, id);
    expect(second.calls[0]!.model).toMatchObject({ api: "openai-completions", provider: "local" });
    expect(manager!.get(id)?.status).toBe("done");
  });
});
