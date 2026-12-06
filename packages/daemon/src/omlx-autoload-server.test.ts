// CONN-169 over the wire: a picked oMLX model goes into memory by `POST /v1/models/{id}/load` (with the
// connection's key), a turn on an unloaded model waits for it, the model a session left stays loaded (oMLX's unload
// aborts other clients), and an oMLX without the status list or the load route behaves like Ollama (nothing to show or load).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConnectionRegistry } from "./connection-registry.ts";
import { MemoryKeyStore } from "./keystore.ts";
import { scanModels } from "./model-scan.ts";
import { ProfileRegistry } from "./profiles.ts";
import type { ServerMessage } from "./protocol.ts";
import { startServer, type DaemonServer } from "./server.ts";
import { sessionModelHooks } from "./session-models.ts";
import { SessionManager } from "./sessions.ts";
import { createFakeLlm } from "./testing/fake-llm.ts";
import { startFakeServer, type FakeServer } from "./testing/fake-servers.ts";
import { TEST_TOKEN, TestClient } from "./testing/ws-client.ts";

const KEY = "omlx-test-key";

let dir: string;
let server: DaemonServer | undefined;
let manager: SessionManager | undefined;
const clients: TestClient[] = [];
const fakes: FakeServer[] = [];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "gremlin-omlx-"));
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

/** A daemon with oMLX `omlx` (qwen loaded; gemma, mistral not) that wants `KEY`, stored for the connection. */
async function start(opts: { noStatus?: boolean; noLoadRoute?: boolean } = {}) {
  const o = startFakeServer("omlx", {
    token: KEY,
    omlxModels: [
      { id: "qwen", loaded: true, max_model_len: 65536 },
      { id: "gemma", loaded: false },
      { id: "mistral", loaded: false },
    ],
  });
  fakes.push(o);
  o.noStatus = opts.noStatus;
  o.noLoadRoute = opts.noLoadRoute;
  const path = join(dir, "config.json");
  await writeFile(path, JSON.stringify({ connections: [{ id: "omlx", type: "omlx", url: o.url, keyRef: "omlx.k1" }] }));
  const keys = new MemoryKeyStore();
  await keys.set("omlx.k1", KEY);
  const { registry } = await ConnectionRegistry.load({ path, keys, llmUrl: o.url });
  const { registry: profiles } = await ProfileRegistry.load({ path, connections: registry });
  const hooks = sessionModelHooks(registry, { probe: (c, apiKey) => scanModels(c, apiKey, { timeoutMs: 500, installed: () => false }), fallbackUrl: o.url, profiles });
  const llm = createFakeLlm();
  manager = new SessionManager({ streamFn: llm.streamFn, connections: registry.all(), modelFactory: hooks.modelFactory, prepareRun: hooks.prepareRun, maxConcurrent: 10 });
  await manager.restore();
  server = startServer({
    manager,
    port: 0,
    connections: registry,
    probeConnection: hooks.probeConnection,
    profiles,
    profileDefaults: hooks.profileDefaults,
    llmUrl: o.url,
    token: TEST_TOKEN,
    modelPollMs: 60_000,
    autoloadOptions: { timeoutMs: 3000, pollMs: 20 },
  });
  const c = await TestClient.connect(server.url);
  clients.push(c);
  c.send({ t: "hello", token: TEST_TOKEN });
  await c.waitFor("init");
  return { o, client: c };
}

let req = 0;
async function create(c: TestClient, model: string, prompt = "hello"): Promise<string> {
  const reqId = `c${++req}`;
  c.send({ t: "create", reqId, cwd: dir, chat: true, connectionId: "omlx", model, prompt });
  return (await c.waitFor("created", (m) => m.reqId === reqId, 5000)).id;
}

async function setModel(c: TestClient, id: string, modelId: string): Promise<ServerMessage> {
  const reqId = `s${++req}`;
  c.send({ t: "setModel", reqId, id, connectionId: "omlx", modelId });
  return Promise.race([c.waitFor("modelSet", (m) => m.reqId === reqId, 5000), c.waitFor("error", (m) => m.reqId === reqId, 5000)]);
}

async function settled(id: string): Promise<void> {
  for (let i = 0; i < 400; i++) {
    const s = manager!.get(id)?.status;
    if (s === "done" || s === "error" || s === "stopped") return;
    await Bun.sleep(5);
  }
  throw new Error(`session ${id} did not finish: ${manager!.get(id)?.status}`);
}

const loadEvent = (c: TestClient, modelId: string, status: string) => c.waitFor("modelLoad", (m) => m.modelId === modelId && m.status === status, 5000);
const posts = (o: FakeServer) => o.log.filter((r) => r.method === "POST" && /^\/v1\/models\//.test(r.path)).map((r) => r.path);

describe("oMLX: load on a pick", () => {
  test("a pick loads the model with the key; clients see loading, then done; the scan says loaded", async () => {
    const { o, client } = await start();
    o.loadDelayMs = 100;
    client.send({ t: "models.autoload", connectionId: "omlx", modelId: "gemma" });
    await loadEvent(client, "gemma", "loading");
    await loadEvent(client, "gemma", "done");
    expect(posts(o)).toEqual(["/v1/models/gemma/load"]);
    expect(o.log.filter((r) => r.method === "POST").every((r) => r.auth === `Bearer ${KEY}`)).toBe(true);
    expect(o.omlxModels.find((m) => m.id === "gemma")!.loaded).toBe(true);
  });

  test("a loaded model loads nothing again", async () => {
    const { o, client } = await start();
    const id = await create(client, "qwen", "hi");
    await settled(id);
    expect(posts(o)).toEqual([]);
  });

  test("a turn on an unloaded model waits for its load; the model it left is never unloaded (oMLX's unload aborts other clients)", async () => {
    const { o, client } = await start();
    o.loadDelayMs = 50;
    const id = await create(client, "gemma", "hi");
    await loadEvent(client, "gemma", "done");
    await settled(id);
    expect(manager!.get(id)!.status).toBe("done");
    expect(await setModel(client, id, "mistral")).toMatchObject({ t: "modelSet" });
    await loadEvent(client, "mistral", "done");
    await Bun.sleep(100);
    expect(posts(o).sort()).toEqual(["/v1/models/gemma/load", "/v1/models/mistral/load"]);
    expect(o.omlxModels.find((m) => m.id === "gemma")!.loaded).toBe(true);
  });

  test("a load oMLX runs already is followed, not asked for again", async () => {
    const { o, client } = await start();
    const gemma = o.omlxModels.find((m) => m.id === "gemma")!;
    gemma.is_loading = true;
    client.send({ t: "models.autoload", connectionId: "omlx", modelId: "gemma" });
    await loadEvent(client, "gemma", "loading");
    gemma.is_loading = false;
    gemma.loaded = true;
    await loadEvent(client, "gemma", "done");
    expect(posts(o)).toEqual([]);
  });

  test("a failed load shows with oMLX's reason", async () => {
    const { o, client } = await start();
    o.failLoad = { status: 507, message: "Model too large for memory" };
    client.send({ t: "models.autoload", connectionId: "omlx", modelId: "mistral" });
    expect(await loadEvent(client, "mistral", "failed")).toMatchObject({ error: { code: "model_load_failed", detail: "Model too large for memory" } });
  });
});

test("a key refused while a load is followed ends the wait at once with the reason", async () => {
  const { o, client } = await start();
  o.omlxModels.find((m) => m.id === "gemma")!.is_loading = true;
  client.send({ t: "models.autoload", connectionId: "omlx", modelId: "gemma" });
  await loadEvent(client, "gemma", "loading");
  o.token = "rotated";
  expect(await loadEvent(client, "gemma", "failed")).toMatchObject({ error: { code: "connection_auth_failed" } });
});

describe("oMLX without the load state or the load route: like Ollama", () => {
  test("no status list: a pick loads nothing and shows nothing; the turn goes to the server as usual", async () => {
    const { o, client } = await start({ noStatus: true });
    const id = await create(client, "gemma", "hi");
    await settled(id);
    expect(manager!.get(id)!.status).toBe("done");
    expect(posts(o)).toEqual([]);
    expect(client.received.some((m) => m.t === "modelLoad")).toBe(false);
  });

  test("no load route: asked once, then the model shows loading until the reply", async () => {
    const { o, client } = await start({ noLoadRoute: true });
    const id = await create(client, "gemma", "hi");
    await settled(id);
    expect(manager!.get(id)!.status).toBe("done");
    const before = posts(o).length;
    client.send({ t: "models.autoload", connectionId: "omlx", modelId: "mistral" });
    await Bun.sleep(100);
    expect(posts(o).length).toBe(before);
    expect(posts(o)).toEqual(["/v1/models/gemma/load"]);
  });
});
