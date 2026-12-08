// CONN-120 over the wire: a picked model goes into memory at once (LM Studio, llama.app with the router's
// `POST /models/load`), a turn waits for the load, a failure shows and keeps the choice, the model a session left
// is unloaded only when the app loaded it and nobody uses it, and a second pick loads nothing again.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { StreamFn } from "@mariozechner/pi-agent-core";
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
import { lmModel, startFakeServer, type FakeServer } from "./testing/fake-servers.ts";
import { TEST_TOKEN, TestClient } from "./testing/ws-client.ts";

let dir: string;
let server: DaemonServer | undefined;
let manager: SessionManager | undefined;
const clients: TestClient[] = [];
const fakes: FakeServer[] = [];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "gremlin-autoload-"));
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

const llamaModel = (id: string, value = "unloaded") => ({ id, status: { value, args: ["--ctx-size", "65536"] } });

/** A daemon with LM Studio `lm` (qwen, gemma, mistral; none loaded) and llama.app `app` (flint, gemma). */
async function start(opts: { profiles?: Record<string, unknown>[]; routerLoad?: boolean } = {}) {
  const app = fake("llama.app", { models: [llamaModel("flint"), llamaModel("gemma")] });
  app.routerLoad = opts.routerLoad ?? false;
  const lm = fake("lmstudio", { lmModels: [lmModel("qwen"), lmModel("gemma"), lmModel("mistral")] });
  const path = join(dir, "config.json");
  await writeFile(
    path,
    JSON.stringify({
      connections: [
        { id: "lm", type: "lmstudio", url: lm.url },
        { id: "app", type: "llama.app", url: app.url },
      ],
      ...(opts.profiles ? { profiles: opts.profiles } : {}),
    }),
  );
  const { registry } = await ConnectionRegistry.load({ path, keys: new MemoryKeyStore(), llmUrl: app.url });
  const { registry: profiles } = await ProfileRegistry.load({ path, connections: registry });
  const hooks = sessionModelHooks(registry, { probe: (c, apiKey) => scanModels(c, apiKey, { timeoutMs: 500, installed: () => false }), fallbackUrl: app.url, profiles });
  const llm = createFakeLlm();
  /** The LLM of background subagents (CHIP-217, REL-220): told apart by their brief. */
  const subLlm = createFakeLlm();
  /** Loaded LM Studio instances of the session's model when each LLM call started. */
  const loadedAtCall: number[] = [];
  const streamFn: StreamFn = (model, context, options) => {
    loadedAtCall.push(lm.lmModels.find((m) => m.key === model.id)?.loaded_instances.length ?? -1);
    // The first message of a subagent is its brief from the parent.
    const first = context.messages[0];
    const text = first?.role === "user" ? (typeof first.content === "string" ? first.content : first.content.map((x) => (x.type === "text" ? x.text : "")).join("")) : "";
    return (text.startsWith("[from parent") ? subLlm : llm).streamFn(model, context, options);
  };
  manager = new SessionManager({ streamFn, connections: registry.all(), modelFactory: hooks.modelFactory, prepareRun: hooks.prepareRun, maxConcurrent: 10 });
  await manager.restore();
  server = startServer({
    manager,
    port: 0,
    connections: registry,
    probeConnection: hooks.probeConnection,
    profiles,
    profileDefaults: hooks.profileDefaults,
    llmUrl: app.url,
    token: TEST_TOKEN,
    modelPollMs: 60_000,
    autoloadOptions: { timeoutMs: 3000, pollMs: 20 },
  });
  const c = await TestClient.connect(server.url);
  clients.push(c);
  c.send({ t: "hello", token: TEST_TOKEN });
  const init = await c.waitFor("init");
  return { app, lm, llm, subLlm, client: c, init, loadedAtCall };
}

let req = 0;
/** A chat session on `connectionId`/`model` with its first prompt (the fake model answers «ok»). */
async function create(c: TestClient, connectionId: string, model: string, prompt = "hello"): Promise<string> {
  const reqId = `c${++req}`;
  c.send({ t: "create", reqId, cwd: dir, chat: true, connectionId, model, prompt });
  return (await c.waitFor("created", (m) => m.reqId === reqId, 5000)).id;
}

async function setModel(c: TestClient, id: string, connectionId: string, modelId: string): Promise<ServerMessage> {
  const reqId = `s${++req}`;
  c.send({ t: "setModel", reqId, id, connectionId, modelId });
  return Promise.race([c.waitFor("modelSet", (m) => m.reqId === reqId, 5000), c.waitFor("error", (m) => m.reqId === reqId, 5000)]);
}

const loadEvent = (c: TestClient, modelId: string, status: string) => c.waitFor("modelLoad", (m) => m.modelId === modelId && m.status === status, 5000);
const lmLoads = (lm: FakeServer, model?: string) => lm.log.filter((r) => r.method === "POST" && r.path === "/api/v1/models/load" && (!model || (r.body as { model?: string }).model === model));
const lmUnloads = (lm: FakeServer) => lm.log.filter((r) => r.method === "POST" && r.path === "/api/v1/models/unload").map((r) => (r.body as { instance_id?: string }).instance_id);

/** The subagent of session `id` ended and the parent's turn on its report is over: an unload it caused has started. */
async function subagentEnded(id: string): Promise<void> {
  for (let i = 0; i < 400 && manager!.get(id)?.subagents?.[0]?.status !== "done"; i++) await Bun.sleep(5);
  expect(manager!.get(id)?.subagents?.[0]?.status).toBe("done");
  await settled(id);
  await Bun.sleep(50);
}

async function settled(id: string): Promise<void> {
  for (let i = 0; i < 400; i++) {
    const s = manager!.get(id)?.status;
    if (s === "done" || s === "error" || s === "stopped") return;
    await Bun.sleep(5);
  }
  throw new Error(`session ${id} did not finish: ${manager!.get(id)?.status}`);
}

describe("load on a pick (LM Studio)", () => {
  test("models.autoload loads with the profile's context; clients see loading, then done; the new context size reaches the scan", async () => {
    const { lm, client } = await start({ profiles: [{ connectionId: "lm", modelId: "qwen", contextWindow: 8192 }] });
    lm.loadDelayMs = 100;
    client.send({ t: "models.autoload", connectionId: "lm", modelId: "qwen" });
    expect(await loadEvent(client, "qwen", "loading")).toEqual({ t: "modelLoad", connectionId: "lm", modelId: "qwen", status: "loading", since: expect.any(Number) });
    // A client that connects meanwhile hears of it in `init`.
    const late = await TestClient.connect(server!.url);
    clients.push(late);
    late.send({ t: "hello", token: TEST_TOKEN });
    expect((await late.waitFor("init")).modelLoads).toEqual([{ connectionId: "lm", modelId: "qwen", status: "loading", since: expect.any(Number) }]);
    // The scan after the load comes before `done`: the server's context size of the loaded instance.
    const scan = client.waitFor("connectionModels", (m) => m.id === "lm" && m.models.some((x) => x.id === "qwen" && x.loaded === true), 5000);
    await loadEvent(client, "qwen", "done");
    expect((await scan).models.find((m) => m.id === "qwen")).toMatchObject({ loaded: true, contextWindow: 8192 });
    expect(lmLoads(lm).map((r) => r.body)).toEqual([{ model: "qwen", context_length: 8192 }]);
  });

  test("a second pick of a model loading or loaded loads nothing again", async () => {
    const { lm, client } = await start();
    lm.loadDelayMs = 150;
    client.send({ t: "models.autoload", connectionId: "lm", modelId: "qwen" });
    await loadEvent(client, "qwen", "loading");
    client.send({ t: "models.autoload", connectionId: "lm", modelId: "qwen" });
    const id = await create(client, "lm", "qwen");
    await loadEvent(client, "qwen", "done");
    // Loaded now: picks and a session's own model again change nothing.
    client.send({ t: "models.autoload", connectionId: "lm", modelId: "qwen" });
    expect(await setModel(client, id, "lm", "qwen")).toMatchObject({ t: "modelSet" });
    await Bun.sleep(100);
    expect(lmLoads(lm)).toHaveLength(1);
    expect(lm.lmModels.find((m) => m.key === "qwen")!.loaded_instances).toHaveLength(1);
  });

  test("the first turn of a new session waits for the load of its model", async () => {
    const { lm, client, loadedAtCall } = await start();
    lm.loadDelayMs = 300;
    const id = await create(client, "lm", "gemma", "hello");
    await loadEvent(client, "gemma", "loading");
    await settled(id);
    expect(manager!.get(id)!.status).toBe("done");
    // The model was in memory when the turn asked it.
    expect(loadedAtCall).toEqual([1]);
  });

  test("a stop while the model loads ends the turn at once", async () => {
    const { lm, client, loadedAtCall } = await start();
    lm.loadDelayMs = 1500;
    const id = await create(client, "lm", "gemma", "hello");
    await loadEvent(client, "gemma", "loading");
    const t0 = Date.now();
    client.send({ t: "abort", id });
    await settled(id);
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(manager!.get(id)!.status).toBe("stopped");
    expect(loadedAtCall).toEqual([]);
  });

  test("a failed load shows with its reason; the choice stays and a turn still goes to the model; a new pick tries again", async () => {
    const { lm, client } = await start();
    const id = await create(client, "lm", "qwen");
    await loadEvent(client, "qwen", "done");
    lm.failLoad = { status: 500, message: "not enough memory" };
    const failed = loadEvent(client, "gemma", "failed");
    expect(await setModel(client, id, "lm", "gemma")).toMatchObject({ t: "modelSet", model: { connectionId: "lm", modelId: "gemma" }, pending: false });
    expect(await failed).toMatchObject({ status: "failed", error: { code: "model_load_failed", params: { connectionId: "lm", modelId: "gemma" }, detail: "not enough memory" } });
    expect(manager!.get(id)!.model).toEqual({ connectionId: "lm", modelId: "gemma" });
    // A turn does not wait for a failed load: the server gets the request as before.
    client.send({ t: "prompt", id, text: "hi" });
    await Bun.sleep(20);
    await settled(id);
    // Picked again: it loads.
    expect(await setModel(client, id, "lm", "gemma")).toMatchObject({ t: "modelSet" });
    await loadEvent(client, "gemma", "done");
    expect(lm.lmModels.find((m) => m.key === "gemma")!.loaded_instances).toHaveLength(1);
  });
  test("a failure goes away when the model is picked again and turns out loaded meanwhile", async () => {
    const { lm, client } = await start();
    lm.failLoad = { status: 500, message: "busy" };
    client.send({ t: "models.autoload", connectionId: "lm", modelId: "mistral" });
    await loadEvent(client, "mistral", "failed");
    // Loaded by hand in LM Studio meanwhile.
    lm.lmModels.find((m) => m.key === "mistral")!.loaded_instances.push({ id: "mistral", config: { context_length: 4096 } });
    client.send({ t: "models.autoload", connectionId: "lm", modelId: "mistral" });
    await loadEvent(client, "mistral", "done");
    expect(lmLoads(lm, "mistral")).toHaveLength(1);
  });
});

describe("unload of the model a session left", () => {
  test("only once no other session uses it, and only what the app loaded", async () => {
    const { lm, client } = await start();
    // Loaded by hand before: never unloaded by the app.
    lm.lmModels.find((m) => m.key === "mistral")!.loaded_instances.push({ id: "mistral", config: { context_length: 4096 } });
    const a = await create(client, "lm", "qwen");
    await loadEvent(client, "qwen", "done");
    const b = await create(client, "lm", "qwen");
    const c = await create(client, "lm", "mistral");

    for (const id of [a, b, c]) await settled(id);
    // A leaves qwen: B is still on it.
    expect(await setModel(client, a, "lm", "gemma")).toMatchObject({ t: "modelSet", pending: false });
    await loadEvent(client, "gemma", "done");
    await Bun.sleep(50);
    expect(lmUnloads(lm)).toEqual([]);

    // B leaves it too: nobody uses it, the app loaded it.
    expect(await setModel(client, b, "lm", "gemma")).toMatchObject({ t: "modelSet", pending: false });
    for (let i = 0; i < 100 && lmUnloads(lm).length === 0; i++) await Bun.sleep(10);
    expect(lmUnloads(lm)).toEqual(["qwen"]);

    // C leaves mistral, loaded by hand: it stays.
    expect(await setModel(client, c, "lm", "gemma")).toMatchObject({ t: "modelSet", pending: false });
    await Bun.sleep(100);
    expect(lmUnloads(lm)).toEqual(["qwen"]);
    expect(lm.lmModels.find((m) => m.key === "mistral")!.loaded_instances).toHaveLength(1);
  });

  test("a change that waits for the turn unloads when it applies", async () => {
    const { lm, llm, client } = await start();
    const gate = Promise.withResolvers<void>();
    llm.reply({ text: ["slow"], gate: gate.promise });
    const id = await create(client, "lm", "qwen", "hello");
    await llm.waitForCall(1);
    expect(await setModel(client, id, "lm", "gemma")).toMatchObject({ t: "modelSet", pending: true });
    // The new model loads while the turn goes on; the old one stays while the turn uses it.
    await loadEvent(client, "gemma", "done");
    expect(lmUnloads(lm)).toEqual([]);
    gate.resolve();
    await settled(id);
    for (let i = 0; i < 100 && lmUnloads(lm).length === 0; i++) await Bun.sleep(10);
    expect(lmUnloads(lm)).toEqual(["qwen"]);
  });
});

describe("unload after a subagent (REL-220)", () => {
  test("a model the parent left while its subagent ran on it is unloaded once the subagent ends", async () => {
    const { lm, llm, subLlm, client } = await start();
    const gate = Promise.withResolvers<void>();
    subLlm.reply({ gate: gate.promise, text: ["checked"] });
    llm.reply({ toolCalls: [{ name: "start_subagent", args: { brief: "check it" } }] }, { text: ["Started."] }, { text: ["Seen."] });
    const reqId = `c${++req}`;
    client.send({ t: "create", reqId, cwd: dir, inPlace: true, connectionId: "lm", model: "qwen", prompt: "work" });
    const id = (await client.waitFor("created", (m) => m.reqId === reqId, 5000)).id;
    await loadEvent(client, "qwen", "done");
    await subLlm.waitForCall(1);
    await settled(id);
    // The parent leaves qwen while its subagent still runs on it: qwen stays.
    expect(await setModel(client, id, "lm", "gemma")).toMatchObject({ t: "modelSet", pending: false });
    await loadEvent(client, "gemma", "done");
    await Bun.sleep(50);
    expect(lmUnloads(lm)).toEqual([]);
    // The subagent ends: nobody uses qwen now, the app loaded it.
    gate.resolve();
    for (let i = 0; i < 200 && lmUnloads(lm).length === 0; i++) await Bun.sleep(10);
    expect(lmUnloads(lm)).toEqual(["qwen"]);
  });

  test("picked again and then left for another server, the model stays loaded after the subagent ends", async () => {
    const { lm, llm, subLlm, client } = await start();
    const gate = Promise.withResolvers<void>();
    subLlm.reply({ gate: gate.promise, text: ["checked"] });
    llm.reply({ toolCalls: [{ name: "start_subagent", args: { brief: "check it" } }] }, { text: ["Started."] }, { text: ["Seen."] });
    const reqId = `c${++req}`;
    client.send({ t: "create", reqId, cwd: dir, inPlace: true, connectionId: "lm", model: "qwen", prompt: "work" });
    const id = (await client.waitFor("created", (m) => m.reqId === reqId, 5000)).id;
    await loadEvent(client, "qwen", "done");
    await subLlm.waitForCall(1);
    await settled(id);
    expect(await setModel(client, id, "lm", "gemma")).toMatchObject({ t: "modelSet", pending: false });
    await loadEvent(client, "gemma", "done");
    expect(await setModel(client, id, "lm", "qwen")).toMatchObject({ t: "modelSet", pending: false });
    // To another server: the model it leaves stays loaded (CONN-120).
    expect(await setModel(client, id, "app", "flint")).toMatchObject({ t: "modelSet", pending: false });
    gate.resolve();
    await subagentEnded(id);
    expect(lmUnloads(lm).filter((x) => x === "qwen")).toEqual([]);
  });

  test("a subagent's end never unloads another model, one whose last user was deleted", async () => {
    const { lm, llm, subLlm, client } = await start();
    const b = await create(client, "lm", "gemma");
    await loadEvent(client, "gemma", "done");
    const d = await create(client, "lm", "gemma");
    for (const id of [b, d]) await settled(id);
    // B leaves gemma while D uses it: gemma stays; then D goes without leaving it.
    expect(await setModel(client, b, "lm", "mistral")).toMatchObject({ t: "modelSet", pending: false });
    await loadEvent(client, "mistral", "done");
    client.send({ t: "delete", reqId: "del", id: d });
    await client.waitFor("sessionDeleted", (m) => m.id === d, 5000);
    // A subagent on qwen ends: gemma is none of its business.
    const gate = Promise.withResolvers<void>();
    subLlm.reply({ gate: gate.promise, text: ["checked"] });
    llm.reply({ toolCalls: [{ name: "start_subagent", args: { brief: "check it" } }] }, { text: ["Started."] }, { text: ["Seen."] });
    const reqId = `c${++req}`;
    client.send({ t: "create", reqId, cwd: dir, inPlace: true, connectionId: "lm", model: "qwen", prompt: "work" });
    const id = (await client.waitFor("created", (m) => m.reqId === reqId, 5000)).id;
    await subLlm.waitForCall(1);
    gate.resolve();
    await subagentEnded(id);
    expect(lmUnloads(lm)).toEqual([]);
  });
});

describe("unload: more cases (codex round 1)", () => {
  test("a model left while it still loads is unloaded once its load ends", async () => {
    const { lm, client } = await start();
    const id = await create(client, "lm", "qwen");
    await loadEvent(client, "qwen", "done");
    await settled(id);
    lm.loadDelayMs = 200;
    expect(await setModel(client, id, "lm", "gemma")).toMatchObject({ t: "modelSet", pending: false });
    await loadEvent(client, "gemma", "loading");
    lm.loadDelayMs = 0;
    expect(await setModel(client, id, "lm", "mistral")).toMatchObject({ t: "modelSet", pending: false });
    for (let i = 0; i < 200 && lmUnloads(lm).length < 2; i++) await Bun.sleep(10);
    expect(lmUnloads(lm).sort()).toEqual(["gemma", "qwen"]);
  });

  test("a switch to another server leaves the old server's model loaded", async () => {
    const { lm, client } = await start({ routerLoad: true });
    const id = await create(client, "lm", "qwen");
    await loadEvent(client, "qwen", "done");
    await settled(id);
    expect(await setModel(client, id, "app", "flint")).toMatchObject({ t: "modelSet", pending: false });
    await loadEvent(client, "flint", "done");
    await Bun.sleep(50);
    expect(lmUnloads(lm)).toEqual([]);
  });
});

describe("load on a pick (llama.app)", () => {
  test("with the router's load route: POST /models/load, followed until loaded; the model it left is unloaded", async () => {
    const { app, client } = await start({ routerLoad: true });
    app.loadDelayMs = 100;
    const id = await create(client, "app", "flint", "hi");
    await loadEvent(client, "flint", "loading");
    await loadEvent(client, "flint", "done");
    await settled(id);
    expect(app.models.find((m) => m.id === "flint")!.status).toMatchObject({ value: "loaded" });
    expect(await setModel(client, id, "app", "gemma")).toMatchObject({ t: "modelSet" });
    await loadEvent(client, "gemma", "done");
    for (let i = 0; i < 100 && !app.log.some((r) => r.path === "/models/unload"); i++) await Bun.sleep(10);
    // The unload of flint and the load of gemma go on side by side.
    expect(app.log.filter((r) => r.method === "POST").map((r) => `${r.path} ${(r.body as { model?: string }).model}`).sort()).toEqual([
      "/models/load flint",
      "/models/load gemma",
      "/models/unload flint",
    ]);
  });

  test("a failed start shows with the server's exit code", async () => {
    const { app, client } = await start({ routerLoad: true });
    app.failLoad = { status: 500, message: "" };
    client.send({ t: "models.autoload", connectionId: "app", modelId: "gemma" });
    expect(await loadEvent(client, "gemma", "failed")).toMatchObject({ error: { code: "model_load_failed", detail: "the model's server exited with code 1" } });
  });

  test("without the load route (llama.app b12375): a pick shows nothing, the server loads on the first request as before", async () => {
    const { app, client } = await start({ routerLoad: false });
    const id = await create(client, "app", "flint", "hi");
    await settled(id);
    expect(manager!.get(id)!.status).toBe("done");
    const before = client.received.length;
    client.send({ t: "models.autoload", connectionId: "app", modelId: "gemma" });
    await Bun.sleep(100);
    // Asked once per server: the second pick does not ask again.
    expect(app.log.filter((r) => r.path === "/models/load")).toHaveLength(1);
    expect(client.received.slice(before).some((m) => m.t === "modelLoad")).toBe(false);
    // The turn on the unloaded model showed it loading until its reply (CONN-140).
    expect(client.received.filter((m) => m.t === "modelLoad").map((m) => (m as { status: string }).status)).toEqual(["loading", "done"]);
  });
});
