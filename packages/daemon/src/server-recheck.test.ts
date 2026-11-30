// CONN-134: a model server that comes up later (or goes away) shows without «Найти серверы снова».
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConnectionRegistry } from "./connection-registry.ts";
import { answeringPorts, discoverServers } from "./discovery.ts";
import { MemoryKeyStore } from "./keystore.ts";
import { scanModels } from "./model-scan.ts";
import { startServer, type DaemonServer } from "./server.ts";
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
  dir = await mkdtemp(join(tmpdir(), "gremlin-recheck-"));
  process.env.GREMLIN_HOME = dir;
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

/** A fake LM Studio on a free port, switched off: its port stays known. */
function lmStudioOff(): FakeServer {
  const f = startFakeServer("lmstudio", { lmModels: [lmModel("qwen")] });
  fakes.push(f);
  return f;
}

interface StartOptions {
  /** Known ports of the search (the fake LM Studio's). */
  ports: number[];
  recheckMs?: number;
  /** A local LM Studio connection at this URL besides the default one. */
  lmUrl?: string;
  /** Another connection besides the default one. */
  extra?: Record<string, unknown>;
}

async function start(opts: StartOptions) {
  const app = startFakeServer("llama.app", { models: [{ id: "flint" }] });
  fakes.push(app);
  const path = join(dir, "config.json");
  const connections: Record<string, unknown>[] = [{ id: "local", type: "llama.app", url: app.url }];
  if (opts.lmUrl) connections.push({ id: "lm", type: "lmstudio", url: opts.lmUrl });
  if (opts.extra) connections.push(opts.extra);
  await writeFile(path, JSON.stringify({ connections }));
  const { registry } = await ConnectionRegistry.load({ path, keys: new MemoryKeyStore(), llmUrl: app.url });
  const llm = createFakeLlm();
  manager = new SessionManager({ streamFn: llm.streamFn, connections: registry.all() });
  const portApps = Object.fromEntries(opts.ports.map((p) => [p, "lmstudio" as const]));
  const installed = () => true;
  server = startServer({
    manager,
    port: 0,
    connections: registry,
    probeConnection: (c) => scanModels(c, undefined, { timeoutMs: 500, installed }),
    discover: () => discoverServers({ ports: opts.ports, portApps, installed, timeoutMs: 500 }),
    discoverPing: () => answeringPorts({ ports: opts.ports, timeoutMs: 300 }),
    serverRecheckMs: opts.recheckMs ?? 60_000,
    llmUrl: app.url,
    token: TEST_TOKEN,
    modelPollMs: 60_000,
  });
}

async function client(): Promise<TestClient> {
  const c = await TestClient.connect(server!.url);
  clients.push(c);
  c.send({ t: "hello", token: TEST_TOKEN });
  await c.waitFor("init");
  return c;
}

const off = (port: number) => ({ code: "lmstudio_server_off" as const, params: { port } });

test("a server switched on later is found in the background; switched off, it is off again", async () => {
  const lm = lmStudioOff();
  await lm.down();
  await start({ ports: [lm.port], recheckMs: 100 });
  const a = await client();
  expect(await a.waitFor("discovery")).toEqual({ t: "discovery", servers: [], hints: [off(lm.port)] });

  lm.up();
  const found = await a.waitFor("discovery", (m) => m.servers.length === 1, 3000);
  expect(found.servers[0]).toMatchObject({ port: lm.port, type: "lmstudio", server: "lmstudio", modelCount: 1 });
  expect(found.hints).toEqual([]);

  // The background look is one request per port; the full search ran once for the change.
  const before = lm.log.length;
  await Bun.sleep(400);
  expect(lm.log.slice(before).every((r) => r.path === "/v1/models")).toBe(true);

  await lm.down();
  const gone = await a.waitFor("discovery", (m) => m.servers.length === 0 && m.hints.length === 1 && a.received.indexOf(m) > a.received.indexOf(found), 3000);
  expect(gone.hints).toEqual([off(lm.port)]);
});

test("no background look without a client", async () => {
  const lm = lmStudioOff();
  await lm.down();
  await start({ ports: [lm.port], recheckMs: 50 });
  // The search at start is over.
  await Bun.sleep(200);
  lm.up();
  await Bun.sleep(300);
  // The search at start found it off; nobody looks, so nothing asked since.
  expect(lm.log).toEqual([]);
});

test("opening the menu (servers.recheck) finds a server that came up at once", async () => {
  const lm = lmStudioOff();
  await lm.down();
  await start({ ports: [lm.port] });
  const a = await client();
  await a.waitFor("discovery", (m) => m.hints.length === 1);

  lm.up();
  a.send({ t: "servers.recheck" });
  const found = await a.waitFor("discovery", (m) => m.servers.length === 1, 1500);
  expect(found.servers[0]).toMatchObject({ port: lm.port, server: "lmstudio" });

  // Nothing changed: another look asks one request and sends nothing.
  const sent = a.received.filter((m) => m.t === "discovery").length;
  const before = lm.log.length;
  a.send({ t: "servers.recheck" });
  await Bun.sleep(200);
  expect(a.received.filter((m) => m.t === "discovery")).toHaveLength(sent);
  expect(lm.log.slice(before).map((r) => r.path)).toEqual(["/v1/models"]);
});

test("a local connection's server: back on servers.recheck without the poll, and off again", async () => {
  const lm = lmStudioOff();
  await lm.down();
  await start({ ports: [], lmUrl: lm.url });
  const a = await client();
  a.send({ t: "connections.models", reqId: "s1", id: "lm" });
  const first = await a.waitFor("connectionModels", (m) => m.reqId === "s1");
  expect(first).toMatchObject({ id: "lm", online: false, reachable: false, hint: off(lm.port) });

  lm.up();
  a.send({ t: "servers.recheck" });
  const back = await a.waitFor("connectionModels", (m) => m.id === "lm" && m.online, 1500);
  expect(back.models.map((m) => m.id)).toEqual(["qwen"]);

  await lm.down();
  a.send({ t: "servers.recheck" });
  const down = await a.waitFor("connectionModels", (m) => m.id === "lm" && !m.online && a.received.indexOf(m) > a.received.indexOf(back), 1500);
  expect(down).toMatchObject({ reachable: false, hint: off(lm.port) });
});

test("servers.recheck without a discover function changes nothing", async () => {
  const app = startFakeServer("llama.app", { models: [{ id: "flint" }] });
  fakes.push(app);
  const llm = createFakeLlm();
  manager = new SessionManager({ streamFn: llm.streamFn, connections: [] });
  server = startServer({ manager, port: 0, llmUrl: app.url, token: TEST_TOKEN, modelPollMs: 60_000 });
  const a = await client();
  a.send({ t: "servers.recheck" });
  a.send({ t: "discovery.scan", reqId: "d1" });
  expect(await a.waitFor("discovery", (m) => m.reqId === "d1")).toEqual({ t: "discovery", reqId: "d1", servers: [], hints: [] });
  expect(a.received.some((m) => m.t === "error")).toBe(false);
});

test("a server that answered 503 while starting is found once it is ready", async () => {
  let ready = false;
  const starting = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname;
      if (!ready) return new Response("loading", { status: 503 });
      if (path === "/v1/models") return Response.json({ object: "list", data: [{ id: "m", object: "model", owned_by: "llamacpp" }] });
      return new Response("not found", { status: 404 });
    },
  });
  try {
    await start({ ports: [starting.port!], recheckMs: 100 });
    const a = await client();
    expect(await a.waitFor("discovery")).toEqual({ t: "discovery", servers: [], hints: [] });
    ready = true;
    const found = await a.waitFor("discovery", (m) => m.servers.length === 1, 3000);
    expect(found.servers[0]).toMatchObject({ port: starting.port, server: "llama-server", modelCount: 1 });
  } finally {
    await starting.stop(true);
  }
});

test("after «Найти серверы снова» the next look searches again", async () => {
  const lm = lmStudioOff();
  await start({ ports: [lm.port] });
  const a = await client();
  await a.waitFor("discovery", (m) => m.servers.length === 1);
  // A manual search while the server is off, then it is back: the ports look the same as before the search.
  await lm.down();
  a.send({ t: "discovery.scan", reqId: "d1" });
  expect((await a.waitFor("discovery", (m) => m.reqId === "d1")).servers).toEqual([]);
  lm.up();
  a.send({ t: "servers.recheck" });
  const back = await a.waitFor("discovery", (m) => m.reqId === undefined && m.servers.length === 1 && a.received.indexOf(m) > a.received.findIndex((x) => x.t === "discovery" && x.reqId === "d1"), 1500);
  expect(back.servers[0]).toMatchObject({ port: lm.port, server: "lmstudio" });
});

test("a local connection that answered 503 while starting lists its models on servers.recheck once ready", async () => {
  let ready = false;
  const starting = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      if (!ready) return Response.json({ error: { message: "Loading model", code: 503 } }, { status: 503 });
      if (new URL(req.url).pathname === "/v1/models") return Response.json({ object: "list", data: [{ id: "m", object: "model" }] });
      return new Response("not found", { status: 404 });
    },
  });
  try {
    await start({ ports: [], extra: { id: "srv", type: "openai-compatible", url: `http://127.0.0.1:${starting.port}/v1` } });
    const a = await client();
    a.send({ t: "connections.models", reqId: "s1", id: "srv" });
    expect(await a.waitFor("connectionModels", (m) => m.reqId === "s1")).toMatchObject({ online: false, reachable: true });
    ready = true;
    a.send({ t: "servers.recheck" });
    const back = await a.waitFor("connectionModels", (m) => m.id === "srv" && m.online, 1500);
    expect(back.models.map((m) => m.id)).toEqual(["m"]);
  } finally {
    await starting.stop(true);
  }
});
