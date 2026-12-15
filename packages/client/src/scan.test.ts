// DaemonClient's model scan, LM Studio load and unload, and server discovery (SPEC 4.2, CONN-035), against a real daemon.
import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { ConnectionRegistry } from "@code-gremlin/daemon/src/connection-registry.ts";
import type { DiscoveryResult } from "@code-gremlin/daemon/src/discovery.ts";
import { MemoryKeyStore } from "@code-gremlin/daemon/src/keystore.ts";
import { scanModels } from "@code-gremlin/daemon/src/model-scan.ts";
import type { LanScan } from "@code-gremlin/daemon/src/protocol.ts";
import type { DaemonServerOptions } from "@code-gremlin/daemon/src/server.ts";
import { writeFile, mkdir } from "node:fs/promises";
import { DaemonClient } from "./client.ts";
import { TEST_TOKEN, lmModel, makeHome, startDaemon, startFakeServer, waitFor, type FakeServer, type TestDaemon, type TestHome } from "./testing/daemon.ts";

let home: TestHome | undefined;
let d: TestDaemon | undefined;
let lm: FakeServer | undefined;
const clients: DaemonClient[] = [];

afterEach(async () => {
  for (const c of clients.splice(0)) c.stop();
  await d?.stop();
  await lm?.stop();
  await home?.dispose();
  d = home = lm = undefined;
});

async function connect(discover?: () => Promise<DiscoveryResult>, scanLan?: DaemonServerOptions["scanLan"]) {
  home = await makeHome();
  lm = startFakeServer("lmstudio", { token: "lm-token", lmModels: [lmModel("qwen"), lmModel("nomic", { type: "embedding", max_context_length: 2048 })] });
  const keys = new MemoryKeyStore();
  await keys.set("lm.k", "lm-token");
  const path = join(home.home, "config.json");
  await mkdir(home.home, { recursive: true });
  await writeFile(path, JSON.stringify({ connections: [{ id: "lm", type: "lmstudio", url: lm.url, keyRef: "lm.k" }] }));
  const { registry } = await ConnectionRegistry.load({ path, keys, llmUrl: lm.url });
  d = await startDaemon(home, 0, undefined, {
    connections: registry,
    probeConnection: async (c) => scanModels(c, await registry.keyOf(c), { timeoutMs: 500, installed: () => false }),
    discover,
    scanLan,
  });
  const client = async () => {
    const c = new DaemonClient({ port: d!.port, token: TEST_TOKEN, backoff: { initialMs: 20, maxMs: 200 } });
    clients.push(c);
    c.start();
    await waitFor(c, (s) => s.connection.status === "connected", "connected");
    return c;
  };
  return { client };
}

describe("model scan in the client", () => {
  test("connectionModels fills after hello; scanModels resolves with the list", async () => {
    const { client } = await connect();
    const a = await client();
    const s = await waitFor(a, (s) => s.connectionModels.lm?.online === true, "lm scanned");
    expect(s.connectionModels.lm).toMatchObject({ id: "lm", reachable: true, canLoad: true });
    expect(s.connectionModels.lm!.models.map((m) => [m.id, m.type, m.contextWindow, m.loaded])).toEqual([
      ["qwen", "llm", 32768, false],
      ["nomic", "embedding", 2048, false],
    ]);
    lm!.lmModels[0]!.display_name = "Qwen renamed";
    const fresh = await a.scanModels("lm");
    expect(fresh.models[0]!.name).toBe("Qwen renamed");
    expect(a.getState().connectionModels.lm!.models[0]!.name).toBe("Qwen renamed");
    await expect(a.scanModels("ghost")).rejects.toMatchObject({ command: "connections.models", error: { code: "unknown_connection" } });
  });

  test("loadModel and unloadModel: resolve after every client sees the change; refusals carry codes", async () => {
    const { client } = await connect();
    const a = await client();
    const b = await client();
    expect(await a.loadModel("lm", "qwen", 32768)).toEqual({ instanceId: "qwen", contextLength: 32768 });
    expect(a.getState().connectionModels.lm!.models[0]).toMatchObject({ loaded: true, contextWindow: 32768 });
    await waitFor(b, (s) => s.connectionModels.lm?.models[0]?.loaded === true, "b sees it loaded");
    expect(await a.unloadModel("lm", { modelId: "qwen" })).toEqual(["qwen"]);
    expect(a.getState().connectionModels.lm!.models[0]!.loaded).toBe(false);
    await expect(a.loadModel("lm", "missing")).rejects.toMatchObject({ command: "models.load", error: { code: "model_not_found" } });
    await expect(a.unloadModel("lm", { instanceId: "nope" })).rejects.toMatchObject({ command: "models.unload", error: { code: "model_not_found" } });
    a.stop();
    await expect(a.loadModel("lm", "qwen")).rejects.toMatchObject({ error: { code: "not_connected" } });
  });

  test("a connection moved to another server drops the old server's models at once", async () => {
    const { client } = await connect();
    const a = await client();
    await waitFor(a, (s) => s.connectionModels.lm?.canLoad === true, "lm scanned");
    const states: boolean[] = [];
    a.subscribe(() => {
      const s = a.getState();
      if (s.connections.list[0]?.url === "http://127.0.0.1:1/v1") states.push(s.connectionModels.lm?.canLoad === true);
    });
    await a.updateConnection("lm", { url: "http://127.0.0.1:1/v1" });
    await waitFor(a, (s) => s.connectionModels.lm?.reachable === false, "new server scanned");
    expect(states.length).toBeGreaterThan(0);
    expect(states.every((x) => !x)).toBe(true);
  });

  test("a removed connection's models leave the state", async () => {
    const { client } = await connect();
    const a = await client();
    await a.addConnection({ type: "openai-compatible", url: "http://127.0.0.1:1/v1" }, "dead");
    await waitFor(a, (s) => s.connectionModels.dead !== undefined, "dead scanned");
    await a.removeConnection("dead");
    await waitFor(a, (s) => s.connectionModels.dead === undefined, "dead gone");
  });
});

test("discovery: state after hello, findServers resolves", async () => {
  let result: DiscoveryResult = { servers: [], hints: [{ code: "lmstudio_server_off", params: { port: 1234 } }] };
  const { client } = await connect(async () => structuredClone(result));
  const a = await client();
  const s = await waitFor(a, (s) => s.discovery.loaded, "discovery");
  expect(s.discovery).toEqual({ loaded: true, servers: [], hints: [{ code: "lmstudio_server_off", params: { port: 1234 } }] });
  result = { servers: [{ url: lm!.url, port: lm!.port, type: "lmstudio", server: "lmstudio", modelCount: 2 }], hints: [] };
  const found = await a.findServers();
  // It is the `lm` connection already.
  expect(found).toEqual({ servers: [{ url: lm!.url, port: lm!.port, type: "lmstudio", server: "lmstudio", modelCount: 2, connectionId: "lm" }], hints: [] });
  expect(a.getState().discovery.servers).toEqual(found.servers);
});

test("the search on the local network: only when asked, its state follows, cancel (CONN-252)", async () => {
  const runs: AbortSignal[] = [];
  const scan = (state: LanScan["state"], checked: number): LanScan => ({ state, checked, total: 253, networks: ["192.168.50.0/24"], servers: [] });
  const { client } = await connect(undefined, (o) => {
    runs.push(o.signal);
    o.onProgress(scan("running", 10));
    return new Promise((resolve) => o.signal.addEventListener("abort", () => resolve(scan("cancelled", 10))));
  });
  const a = await client();
  expect(a.getState().lanScan).toBeNull();
  expect(runs).toHaveLength(0);
  expect(a.scanLan()).toBe(true);
  await waitFor(a, (s) => s.lanScan?.state === "running", "running");
  expect(a.getState().lanScan).toEqual(scan("running", 10));
  a.cancelLanScan();
  await waitFor(a, (s) => s.lanScan?.state === "cancelled", "cancelled");
  expect(runs).toHaveLength(1);
  a.stop();
  expect(a.scanLan()).toBe(false);
});
