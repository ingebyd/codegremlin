// CONN-141 over the wire: the status dot of a model comes from `connectionModels` (`loaded`, `loading`), which the
// daemon keeps fresh from the same scans as before (llama.app's `status.value`, LM Studio's `loaded_instances`):
// its poll, the light re-check on `servers.recheck` (a model menu opened), and a look before and after each turn.
// A model the server unloads after idle turns `loaded: false` with no action, and none of these looks loads a model.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { StreamFn } from "@mariozechner/pi-agent-core";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConnectionRegistry } from "./connection-registry.ts";
import { MemoryKeyStore } from "./keystore.ts";
import { scanModels } from "./model-scan.ts";
import { ProfileRegistry } from "./profiles.ts";
import type { ModelInfo, ServerMessage } from "./protocol.ts";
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
  dir = await mkdtemp(join(tmpdir(), "gremlin-dot-"));
  probed = {};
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

const llamaModel = (id: string, value: string) => ({ id, status: { value, args: ["--ctx-size", "65536"] } });
const loadedInstance = (key: string) => [{ id: key, config: { context_length: 8192 } }];

/** Scans of each connection that finished, by connection id. */
let probed: Record<string, number> = {};

/** A daemon with LM Studio `lm` (qwen, loaded) and llama.app `app` (flint, loaded; slate, unloaded). */
async function start(opts: { modelPollMs?: number; onStream?: (app: FakeServer) => void } = {}) {
  const app = fake("llama.app", { models: [llamaModel("flint", "loaded"), llamaModel("slate", "unloaded")] });
  app.routerLoad = true;
  const lm = fake("lmstudio", { lmModels: [lmModel("qwen", { loaded_instances: loadedInstance("qwen") })] });
  const path = join(dir, "config.json");
  await writeFile(
    path,
    JSON.stringify({
      connections: [
        { id: "lm", type: "lmstudio", url: lm.url },
        { id: "app", type: "llama.app", url: app.url },
      ],
    }),
  );
  const { registry } = await ConnectionRegistry.load({ path, keys: new MemoryKeyStore(), llmUrl: app.url });
  const { registry: profiles } = await ProfileRegistry.load({ path, connections: registry });
  const hooks = sessionModelHooks(registry, { probe: (c, apiKey) => scanModels(c, apiKey, { timeoutMs: 500, installed: () => false }), fallbackUrl: app.url, profiles });
  const llm = createFakeLlm();
  const streamFn: StreamFn = (model, context, options) => {
    opts.onStream?.(app);
    return llm.streamFn(model, context, options);
  };
  manager = new SessionManager({ streamFn, connections: registry.all(), modelFactory: hooks.modelFactory, prepareRun: hooks.prepareRun, maxConcurrent: 10 });
  await manager.restore();
  server = startServer({
    manager,
    port: 0,
    connections: registry,
    probeConnection: async (c) => {
      const probe = await hooks.probeConnection(c);
      probed[c.id] = (probed[c.id] ?? 0) + 1;
      return probe;
    },
    profiles,
    profileDefaults: hooks.profileDefaults,
    llmUrl: app.url,
    token: TEST_TOKEN,
    modelPollMs: opts.modelPollMs ?? 60_000,
    autoloadOptions: { timeoutMs: 3000, pollMs: 20 },
  });
  const c = await TestClient.connect(server.url);
  clients.push(c);
  c.send({ t: "hello", token: TEST_TOKEN });
  await c.waitFor("init");
  return { app, lm, client: c };
}

type ModelsEvent = Extract<ServerMessage, { t: "connectionModels" }>;

/** The first `connectionModels` of `id` from `from` on whose model `modelId` matches. */
async function modelState(c: TestClient, from: number, id: string, modelId: string, match: (m: ModelInfo | undefined, e: ModelsEvent) => boolean, ms = 3000): Promise<number> {
  for (const end = Date.now() + ms; ; ) {
    const at = c.received.findIndex((m, i) => i >= from && m.t === "connectionModels" && m.id === id && match(m.models.find((x) => x.id === modelId), m));
    if (at >= 0) return at;
    if (Date.now() > end) throw new Error(`timed out waiting for ${id}/${modelId}`);
    await Bun.sleep(5);
  }
}

/** Requests that could load or unload a model. */
const controls = (f: FakeServer) => f.log.filter((r) => r.method === "POST");

function recheck(c: TestClient): number {
  const from = c.received.length;
  c.send({ t: "servers.recheck" });
  return from;
}

describe("the loaded state of a model (CONN-141)", () => {
  test("loaded and not loaded models say so; a recheck never loads", async () => {
    const { app, lm, client } = await start();
    // The scans at start are over before the recheck.
    for (const end = Date.now() + 3000; !(probed.app && probed.lm); await Bun.sleep(5)) if (Date.now() > end) throw new Error("timed out waiting for the scans at start");
    const scans = { ...probed };
    const from = recheck(client);
    await modelState(client, 0, "app", "flint", (m) => m?.loaded === true && m.loading === undefined);
    await modelState(client, 0, "app", "slate", (m) => m?.loaded === false && m.loading === undefined);
    await modelState(client, 0, "lm", "qwen", (m) => m?.loaded === true);
    // The recheck itself scanned both servers, to the end.
    for (const end = Date.now() + 3000; !(probed.app! > scans.app! && probed.lm! > scans.lm!); await Bun.sleep(5)) {
      if (Date.now() > end) throw new Error("timed out waiting for the recheck to scan both servers");
    }
    expect(app.log.filter((r) => r.path === "/v1/models").length).toBeGreaterThan(1);
    expect(lm.log.filter((r) => r.path === "/api/v1/models").length).toBeGreaterThan(1);
    expect(from).toBeGreaterThan(0);
    expect(controls(app)).toEqual([]);
    expect(controls(lm)).toEqual([]);
  });

  test("a model the server unloaded between checks turns not loaded on the next recheck", async () => {
    const { app, lm, client } = await start();
    await modelState(client, 0, "app", "flint", (m) => m?.loaded === true);
    await modelState(client, 0, "lm", "qwen", (m) => m?.loaded === true);
    (app.models[0]!.status as { value: string }).value = "unloaded";
    lm.lmModels[0]!.loaded_instances.splice(0);
    const from = recheck(client);
    await modelState(client, from, "app", "flint", (m) => m?.loaded === false);
    await modelState(client, from, "lm", "qwen", (m) => m?.loaded === false);
    expect(controls(app)).toEqual([]);
    expect(controls(lm)).toEqual([]);
  });

  test("with no action at all: the poll sees the server unload the model after idle", async () => {
    const { app, client } = await start({ modelPollMs: 40 });
    await modelState(client, 0, "app", "flint", (m) => m?.loaded === true);
    const from = client.received.length;
    (app.models[0]!.status as { value: string }).value = "unloaded";
    await modelState(client, from, "app", "flint", (m) => m?.loaded === false);
    expect(controls(app)).toEqual([]);
  });

  test("a model the server is loading says `loading`, then loaded", async () => {
    const { app, client } = await start();
    (app.models[1]!.status as { value: string }).value = "loading";
    let from = recheck(client);
    await modelState(client, from, "app", "slate", (m) => m?.loaded === false && m.loading === true);
    (app.models[1]!.status as { value: string }).value = "loaded";
    from = recheck(client);
    await modelState(client, from, "app", "slate", (m) => m?.loaded === true && m.loading === undefined);
    expect(controls(app)).toEqual([]);
  });

  test("a server that went down is offline on the next recheck", async () => {
    const { app, client } = await start();
    await modelState(client, 0, "app", "flint", (m) => m?.loaded === true);
    await app.down();
    const from = recheck(client);
    await modelState(client, from, "app", "flint", (_m, e) => !e.online && e.models.length === 0);
  });

  test("a turn looks at its model's server before and after it; neither look loads", async () => {
    let streamed = 0;
    const { app, client } = await start({
      // While the turn runs the server finishes loading the model.
      onStream: (a) => {
        streamed++;
        (a.models[0]!.status as { value: string }).value = "loaded";
      },
    });
    const reqId = "c1";
    client.send({ t: "create", reqId, cwd: dir, chat: true, connectionId: "app", model: "flint", prompt: "hello" });
    const id = (await client.waitFor("created", (m) => m.reqId === reqId, 5000)).id;
    await waitDone(id);
    // The server is loading the model on its own (not by the daemon); the turn's quick check is slow, so the look
    // before the turn answers first.
    (app.models[0]!.status as { value: string }).value = "loading";
    app.delayPaths = { "/models": 150 };
    const posts = controls(app).length;
    const from = client.received.length;
    client.send({ t: "prompt", id, text: "again" });
    const before = await modelState(client, from, "app", "flint", (m) => m?.loading === true);
    expect(streamed).toBe(1);
    await modelState(client, before + 1, "app", "flint", (m) => m?.loaded === true && m.loading === undefined);
    await waitDone(id);
    expect(streamed).toBe(2);
    expect(controls(app).length).toBe(posts);
  });
});

async function waitDone(id: string): Promise<void> {
  // A turn has started once the session left `idle`; then it ends.
  for (let i = 0; i < 600; i++) {
    const s = manager!.get(id)?.status;
    if (s === "done" || s === "error" || s === "stopped") return;
    await Bun.sleep(5);
  }
  throw new Error(`session ${id} did not finish: ${manager!.get(id)?.status}`);
}
