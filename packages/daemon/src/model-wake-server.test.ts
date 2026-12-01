// CONN-140 over the wire: a turn's start asks the server whether the session's model is still in memory. Unloaded
// after idle: the daemon shows it loading and loads it (the turn waits); a server that loads only on request shows
// it loading until the reply's first output; loaded: nothing shows and nothing loads; a status read that fails or
// hangs lets the turn go as usual.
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
  dir = await mkdtemp(join(tmpdir(), "gremlin-wake-"));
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

/** A daemon with LM Studio `lm` (qwen) and llama.app `app` (flint). */
async function start(opts: { routerLoad?: boolean; checkMs?: number; extra?: Record<string, unknown>[] | ((f: { lm: FakeServer; app: FakeServer }) => Record<string, unknown>[]) } = {}) {
  const app = fake("llama.app", { models: [llamaModel("flint")] });
  app.routerLoad = opts.routerLoad ?? false;
  const lm = fake("lmstudio", { lmModels: [lmModel("qwen")] });
  const path = join(dir, "config.json");
  await writeFile(
    path,
    JSON.stringify({
      connections: [
        { id: "lm", type: "lmstudio", url: lm.url },
        { id: "app", type: "llama.app", url: app.url },
        ...(typeof opts.extra === "function" ? opts.extra({ lm, app }) : (opts.extra ?? [])),
      ],
    }),
  );
  const { registry } = await ConnectionRegistry.load({ path, keys: new MemoryKeyStore(), llmUrl: app.url });
  const { registry: profiles } = await ProfileRegistry.load({ path, connections: registry });
  const hooks = sessionModelHooks(registry, { probe: (c, apiKey) => scanModels(c, apiKey, { timeoutMs: 500, installed: () => false }), fallbackUrl: app.url, profiles });
  const llm = createFakeLlm();
  /** Loaded LM Studio instances of the session's model when each LLM call started. */
  const loadedAtCall: number[] = [];
  /** The llama.app model's state when each LLM call started. */
  const llamaAtCall: unknown[] = [];
  const streamFn: StreamFn = (model, context, options) => {
    loadedAtCall.push(lm.lmModels.find((m) => m.key === model.id)?.loaded_instances.length ?? -1);
    if (model.id === "flint") llamaAtCall.push((app.models[0]!.status as { value: string }).value);
    return llm.streamFn(model, context, options);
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
    autoloadOptions: { timeoutMs: 3000, pollMs: 20, ...(opts.checkMs !== undefined ? { checkMs: opts.checkMs } : {}) },
  });
  const c = await TestClient.connect(server.url);
  clients.push(c);
  c.send({ t: "hello", token: TEST_TOKEN });
  await c.waitFor("init");
  return { app, lm, llm, client: c, loadedAtCall, llamaAtCall };
}

type LoadEvent = Extract<ServerMessage, { t: "modelLoad" }>;
const loads = (c: TestClient, modelId?: string): LoadEvent[] =>
  c.received.filter((m): m is LoadEvent => m.t === "modelLoad" && (!modelId || m.modelId === modelId));
/** The first message from `from` on that matches (the client's `waitFor` looks at earlier ones too). */
async function after(c: TestClient, from: number, match: (m: ServerMessage) => boolean, ms = 5000): Promise<{ msg: ServerMessage; at: number }> {
  for (const end = Date.now() + ms; ; ) {
    const at = c.received.findIndex((m, i) => i >= from && match(m));
    if (at >= 0) return { msg: c.received[at]!, at };
    if (Date.now() > end) throw new Error("timed out");
    await Bun.sleep(5);
  }
}
const loadEvent = async (c: TestClient, from: number, modelId: string, status: string) =>
  (await after(c, from, (m) => m.t === "modelLoad" && m.modelId === modelId && m.status === status)).msg as LoadEvent;
/** Sends a prompt; resolves with where the client's messages for it start. */
function prompt(c: TestClient, id: string, text: string): number {
  const from = c.received.length;
  c.send({ t: "prompt", id, text });
  return from;
}
/** The turn started from `from` ended, and the client has every message the daemon sent for it. */
async function ended(c: TestClient, id: string, from: number): Promise<void> {
  const isSession = (m: ServerMessage, statuses: string[]) => m.t === "session" && m.session.id === id && statuses.includes(m.session.status);
  const run = await after(c, from, (m) => isSession(m, ["running"]));
  await after(c, run.at + 1, (m) => isSession(m, ["done", "error", "stopped"]));
  await settled(id);
  await sync(c);
}

let sync_ = 0;
/**
 * The client has every message the daemon sent before this call (POLISH-143). The daemon's state (`settled`) runs
 * ahead of the socket: under load the client may not have a turn's messages yet, so `loads(client).length` or a
 * `from` index taken then would count the last turn's events as the next one's. The answer to a request on the
 * same socket comes after everything published before it.
 */
async function sync(c: TestClient): Promise<void> {
  const reqId = `sync${++sync_}`;
  c.send({ t: "profiles.list", reqId });
  await c.waitFor("profiles", (m) => m.reqId === reqId, 5000);
}
const lmLoads = (lm: FakeServer) => lm.log.filter((r) => r.method === "POST" && r.path === "/api/v1/models/load");

let req = 0;
/** A chat session on `connectionId`/`model` with its first prompt, finished. */
async function create(c: TestClient, connectionId: string, model: string, prompt = "hello"): Promise<string> {
  const reqId = `c${++req}`;
  c.send({ t: "create", reqId, cwd: dir, chat: true, connectionId, model, prompt });
  const id = (await c.waitFor("created", (m) => m.reqId === reqId, 5000)).id;
  await settled(id);
  await sync(c);
  return id;
}

async function settled(id: string): Promise<void> {
  for (let i = 0; i < 600; i++) {
    const s = manager!.get(id)?.status;
    if (s === "done" || s === "error" || s === "stopped") return;
    await Bun.sleep(5);
  }
  throw new Error(`session ${id} did not finish: ${manager!.get(id)?.status}`);
}

async function until(cond: () => boolean, ms = 3000): Promise<void> {
  for (const end = Date.now() + ms; !cond(); ) {
    if (Date.now() > end) throw new Error("timed out");
    await Bun.sleep(5);
  }
}

/** The server unloads every model (LM Studio's idle TTL). */
function lmIdle(lm: FakeServer): void {
  for (const m of lm.lmModels) m.loaded_instances.splice(0);
}

describe("a turn on a model the server unloaded", () => {
  test("LM Studio: the daemon shows it loading with its start time, loads it, and the turn waits for the load", async () => {
    const { lm, client, loadedAtCall } = await start();
    const id = await create(client, "lm", "qwen");
    expect(lmLoads(lm)).toHaveLength(1);
    lmIdle(lm);
    lm.loadDelayMs = 200;
    const before = loads(client).length;
    const t0 = Date.now();
    const from = prompt(client, id, "again");
    const loading = await loadEvent(client, from, "qwen", "loading");
    expect(loading.since).toBeGreaterThanOrEqual(t0);
    expect(loading.untilReply).toBeUndefined();
    await ended(client, id, from);
    expect(manager!.get(id)!.status).toBe("done");
    expect(lmLoads(lm)).toHaveLength(2);
    // The model was in memory when the turn asked it.
    expect(loadedAtCall).toEqual([1, 1]);
    expect(loads(client).slice(before).map((m) => m.status)).toEqual(["loading", "done"]);
  });

  test("a client that connects during the load hears of it in init, with its start time", async () => {
    const { lm, client } = await start();
    const id = await create(client, "lm", "qwen");
    lmIdle(lm);
    lm.loadDelayMs = 300;
    const from = prompt(client, id, "again");
    const loading = await loadEvent(client, from, "qwen", "loading");
    const late = await TestClient.connect(server!.url);
    clients.push(late);
    late.send({ t: "hello", token: TEST_TOKEN });
    expect((await late.waitFor("init")).modelLoads).toEqual([{ connectionId: "lm", modelId: "qwen", status: "loading", since: loading.since! }]);
    await ended(client, id, from);
  });

  test("a failed load shows with its reason and the turn still goes to the server", async () => {
    const { lm, client, llm } = await start();
    const id = await create(client, "lm", "qwen");
    lmIdle(lm);
    lm.failLoad = { status: 500, message: "not enough memory" };
    const from = prompt(client, id, "again");
    expect(await loadEvent(client, from, "qwen", "failed")).toMatchObject({ error: { code: "model_load_failed", detail: "not enough memory" } });
    await ended(client, id, from);
    expect(llm.calls).toHaveLength(2);
  });

  test("a stop during the load ends the turn at once", async () => {
    const { lm, client, loadedAtCall } = await start();
    const id = await create(client, "lm", "qwen");
    lmIdle(lm);
    // The load runs until the test lets it end.
    const gate = Promise.withResolvers<void>();
    lm.loadGate = gate.promise;
    const from = prompt(client, id, "again");
    await loadEvent(client, from, "qwen", "loading");
    // The load request reached the server: the stop comes while it runs.
    await until(() => lmLoads(lm).length === 2);
    client.send({ t: "abort", id });
    await ended(client, id, from);
    // The turn ended while the load still ran: it did not wait for it.
    expect(lm.lmModels[0]!.loaded_instances).toHaveLength(0);
    expect(manager!.get(id)!.status).toBe("stopped");
    expect(loadedAtCall).toEqual([1]);
    gate.resolve();
  });

  test("llama.app with the load route: loaded before the turn", async () => {
    const { app, client, llamaAtCall } = await start({ routerLoad: true });
    app.loadDelayMs = 100;
    const id = await create(client, "app", "flint");
    // The server unloads it after idle.
    app.models[0]!.status = { ...(app.models[0]!.status as object), value: "unloaded" };
    // The first load's end reached this client.
    await loadEvent(client, 0, "flint", "done");
    const before = loads(client).length;
    const from = prompt(client, id, "again");
    await ended(client, id, from);
    expect(loads(client).slice(before).map((m) => m.status)).toEqual(["loading", "done"]);
    // In memory when the turn asked it.
    expect(llamaAtCall).toEqual(["loaded", "loaded"]);
    expect(app.log.filter((r) => r.path === "/models/load")).toHaveLength(2);
  });
});

describe("a server that loads only on request (llama.app without POST /models/load)", () => {
  test("the status shows until the reply's first output, then ends", async () => {
    const { app, client, llm } = await start({ routerLoad: false });
    const id = await create(client, "app", "flint");
    const before = loads(client).length;
    const gate = Promise.withResolvers<void>();
    llm.reply({ text: ["late"], gate: gate.promise });
    const from = prompt(client, id, "again");
    await llm.waitForCall(2);
    await sync(client);
    // The request went out at once; no output yet: still shown.
    const shown = loads(client).slice(before);
    expect(shown).toEqual([{ t: "modelLoad", connectionId: "app", modelId: "flint", status: "loading", since: expect.any(Number), untilReply: true }]);
    gate.resolve();
    await loadEvent(client, from, "flint", "done");
    await ended(client, id, from);
    expect(loads(client).slice(before).map((m) => m.status)).toEqual(["loading", "done"]);
    // It never tried to load it itself on that server again.
    expect(app.log.filter((r) => r.path === "/models/load")).toHaveLength(1);
  });

  test("a turn that fails before any output ends the status too", async () => {
    const { client, llm } = await start({ routerLoad: false });
    const id = await create(client, "app", "flint");
    const before = loads(client).length;
    llm.reply({ error: "boom" });
    const from = prompt(client, id, "again");
    await ended(client, id, from);
    await until(() => loads(client).length >= before + 2);
    expect(loads(client).slice(before).map((m) => m.status)).toEqual(["loading", "done"]);
  });
});

describe("no status", () => {
  test("a model in memory: nothing shows, nothing loads, the turn starts at once", async () => {
    // A status read that took its whole time would hold the turn far past the test's own timeout: the turn goes
    // on the server's answer, not on a timer (POLISH-143: no wall-clock threshold).
    const { lm, client, llm } = await start({ checkMs: 60_000 });
    const id = await create(client, "lm", "qwen");
    const before = loads(client).length;
    const from = prompt(client, id, "again");
    await llm.waitForCall(2);
    // No load to wait for.
    expect(lmLoads(lm)).toHaveLength(1);
    await ended(client, id, from);
    expect(loads(client).length).toBe(before);
    expect(lmLoads(lm)).toHaveLength(1);
  });

  test("a status read that fails: the turn goes as usual without status", async () => {
    const { app, client, llm } = await start({ routerLoad: false });
    const id = await create(client, "app", "flint");
    app.failPaths = ["/models"];
    const before = loads(client).length;
    const from = prompt(client, id, "again");
    await llm.waitForCall(2);
    await ended(client, id, from);
    expect(manager!.get(id)!.status).toBe("done");
    expect(loads(client).length).toBe(before);
  });

  test("a status read that hangs: the turn goes after the short timeout, without status", async () => {
    const { lm, client, llm } = await start({ checkMs: 200 });
    const id = await create(client, "lm", "qwen");
    lmIdle(lm);
    lm.hangPaths = ["/api/v1/models"];
    const before = loads(client).length;
    const t0 = Date.now();
    const from = prompt(client, id, "again");
    await llm.waitForCall(2);
    // It waited for the check (a timer never fires early); the read never answers, so only the check's timeout
    // let the turn go (POLISH-143: no upper wall-clock bound).
    expect(Date.now() - t0).toBeGreaterThanOrEqual(150);
    await ended(client, id, from);
    expect(loads(client).length).toBe(before);
    expect(lmLoads(lm)).toHaveLength(1);
  });

  test("Ollama (an OpenAI-compatible connection) is not asked", async () => {
    const ollama = fake("ollama", { models: [{ id: "llama3", object: "model" }] });
    const { client, llm } = await start({ extra: [{ id: "ol", type: "openai-compatible", url: ollama.url }] });
    const before = loads(client).length;
    const id = await create(client, "ol", "llama3");
    expect(manager!.get(id)!.status).toBe("done");
    expect(llm.calls).toHaveLength(1);
    expect(loads(client).length).toBe(before);
    expect(ollama.log.some((r) => r.method === "POST")).toBe(false);
  });
});

describe("codex round 1", () => {
  test("a stop while the server is asked starts no load for the gone turn", async () => {
    const { lm, client } = await start({ checkMs: 1000 });
    const id = await create(client, "lm", "qwen");
    lmIdle(lm);
    // The status read answers late: after the stop.
    lm.delayPaths = { "/api/v1/models": 300 };
    const from = prompt(client, id, "again");
    await after(client, from, (m) => m.t === "session" && m.session.id === id && m.session.status === "running");
    client.send({ t: "abort", id });
    await ended(client, id, from);
    await Bun.sleep(500);
    expect(lmLoads(lm)).toHaveLength(1);
    expect(client.received.slice(from).some((m) => m.t === "modelLoad")).toBe(false);
  });

  test("a failure from before goes when the turn finds the model in memory", async () => {
    const { lm, client } = await start();
    const id = await create(client, "lm", "qwen");
    lmIdle(lm);
    lm.failLoad = { status: 500, message: "busy" };
    let from = prompt(client, id, "again");
    await loadEvent(client, from, "qwen", "failed");
    await ended(client, id, from);
    // Loaded by hand meanwhile.
    lm.lmModels[0]!.loaded_instances.push({ id: "qwen", config: { context_length: 4096 } });
    from = prompt(client, id, "third");
    await loadEvent(client, from, "qwen", "done");
    await ended(client, id, from);
    expect(lmLoads(lm)).toHaveLength(2);
  });

  test("llama.app: an unloaded model with a failed start's exit code is loaded again", async () => {
    const { app, client } = await start({ routerLoad: true });
    const id = await create(client, "app", "flint");
    app.models[0]!.status = { ...(app.models[0]!.status as object), value: "unloaded", failed: true, exit_code: 1 };
    const from = prompt(client, id, "again");
    await loadEvent(client, from, "flint", "loading");
    await loadEvent(client, from, "flint", "done");
    await ended(client, id, from);
    expect(app.log.filter((r) => r.path === "/models/load")).toHaveLength(2);
  });

  test("two connections to the same LM Studio: one load, not two copies", async () => {
    const { lm, client } = await start({ extra: (f) => [{ id: "lm-b", type: "lmstudio", url: f.lm.url, format: "responses" }] });
    const a = await create(client, "lm", "qwen");
    const b = await create(client, "lm-b", "qwen");
    expect(lmLoads(lm)).toHaveLength(1);
    lmIdle(lm);
    lm.loadDelayMs = 200;
    const fa = prompt(client, a, "again");
    const fb = prompt(client, b, "again");
    await ended(client, a, fa);
    await ended(client, b, fb);
    expect(lmLoads(lm)).toHaveLength(2);
    // Each connection's sessions see the load under their own key (codex round 2).
    for (const conn of ["lm", "lm-b"]) {
      await after(client, fa, (m) => m.t === "modelLoad" && m.connectionId === conn && m.status === "loading");
      await after(client, fa, (m) => m.t === "modelLoad" && m.connectionId === conn && m.status === "done");
    }
    // A pick through the other connection while the load runs does not load a second copy.
    lmIdle(lm);
    const fc = prompt(client, a, "third");
    await loadEvent(client, fc, "qwen", "loading");
    client.send({ t: "models.autoload", connectionId: "lm-b", modelId: "qwen" });
    await ended(client, a, fc);
    await Bun.sleep(100);
    expect(lmLoads(lm)).toHaveLength(3);
    expect(lm.lmModels[0]!.loaded_instances).toHaveLength(1);
  });
});
