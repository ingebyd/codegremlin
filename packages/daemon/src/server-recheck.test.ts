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
  looks = { asked: 0, pings: 0, searches: 0 };
  pingGate = { wait: null };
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

/**
 * What the daemon's server search did: cheap looks at the ports that got their answers (`asked`) and that
 * answered the daemon (`pings`, after the gate), and full searches started.
 */
let looks: { asked: number; pings: number; searches: number };
/** A gate the next cheap looks wait on before they answer (set by a test). */
let pingGate: { wait: Promise<void> | null };

/** Waits until `cond` holds, polling; fails after `ms`. */
async function until(cond: () => boolean, what: string, ms = 3000): Promise<void> {
  for (const end = Date.now() + ms; !cond(); ) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(5);
  }
}

/** Waits until the daemon handled everything `c` sent before (the socket's messages run in order). */
async function handled(c: TestClient): Promise<void> {
  const reqId = `sync-${c.received.length}-${Math.random()}`;
  c.send({ t: "connections.list", reqId });
  await c.waitFor("connections", (m) => m.reqId === reqId);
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
  // This test's own counters and gate: a look still in flight when the test ends cannot touch the next one's.
  const count = looks;
  const gate = pingGate;
  server = startServer({
    manager,
    port: 0,
    connections: registry,
    probeConnection: (c) => scanModels(c, undefined, { timeoutMs: 500, installed }),
    discover: () => {
      count.searches++;
      return discoverServers({ ports: opts.ports, portApps, installed, timeoutMs: 500 });
    },
    discoverPing: async () => {
      const ports = await answeringPorts({ ports: opts.ports, timeoutMs: 300 });
      count.asked++;
      if (gate.wait) await gate.wait;
      count.pings++;
      return ports;
    },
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

  // The background look is one request per port; the full search ran once for the change (the look that found
  // it may still be confirming with one more ping).
  const searches = looks.searches;
  const before = lm.log.length;
  const pings = looks.pings;
  await until(() => looks.pings >= pings + 4, "three more background looks");
  expect(looks.searches).toBe(searches);
  expect(lm.log.slice(before).every((r) => r.path === "/v1/models")).toBe(true);

  await lm.down();
  const gone = await a.waitFor("discovery", (m) => m.servers.length === 0 && m.hints.length === 1 && a.received.indexOf(m) > a.received.indexOf(found), 3000);
  expect(gone.hints).toEqual([off(lm.port)]);
});

test("no background look without a client", async () => {
  const lm = lmStudioOff();
  await lm.down();
  await start({ ports: [lm.port], recheckMs: 50 });
  // The look at start is over: its ping, the search, the ping that confirms it.
  await until(() => looks.pings === 2 && looks.searches === 1, "the look at start");
  lm.up();
  // A window of six background periods: a look would have run.
  await Bun.sleep(300);
  // The search at start found it off; nobody looks, so nothing asked since.
  expect(lm.log).toEqual([]);
  expect(looks).toEqual({ asked: 2, pings: 2, searches: 1 });
});

test("opening the menu (servers.recheck) finds a server that came up at once", async () => {
  const lm = lmStudioOff();
  await lm.down();
  await start({ ports: [lm.port] });
  const a = await client();
  await a.waitFor("discovery", (m) => m.hints.length === 1);

  lm.up();
  a.send({ t: "servers.recheck" });
  const found = await a.waitFor("discovery", (m) => m.servers.length === 1, 3000);
  expect(found.servers[0]).toMatchObject({ port: lm.port, server: "lmstudio" });
  // The look found it with a search and confirmed it with one more ping.
  await until(() => looks.pings === 4 && looks.searches === 2, "the look to finish");

  // Nothing changed: another look asks one request, searches nothing and sends nothing.
  const sent = a.received.filter((m) => m.t === "discovery").length;
  const before = lm.log.length;
  a.send({ t: "servers.recheck" });
  await until(() => looks.pings === 5, "the second look");
  await handled(a);
  expect(looks.searches).toBe(2);
  expect(a.received.filter((m) => m.t === "discovery")).toHaveLength(sent);
  expect(lm.log.slice(before).map((r) => r.path)).toEqual(["/v1/models"]);
});

test("servers.recheck while a look is in flight looks again after it", async () => {
  const lm = lmStudioOff();
  await lm.down();
  await start({ ports: [lm.port] });
  const a = await client();
  await a.waitFor("discovery", (m) => m.hints.length === 1);
  await until(() => looks.pings === 2, "the look at start");

  // A look that asked while the server was off waits before it answers.
  let open!: () => void;
  pingGate.wait = new Promise((resolve) => (open = resolve));
  a.send({ t: "servers.recheck" });
  await until(() => looks.asked === 3, "the look to ask");
  // The server comes up and the menu opens again while that look is in flight.
  lm.up();
  a.send({ t: "servers.recheck" });
  await handled(a);
  pingGate.wait = null;
  open();
  // The look in flight saw nothing new; the one after it finds the server.
  const found = await a.waitFor("discovery", (m) => m.servers.length === 1, 3000);
  expect(found.servers[0]).toMatchObject({ port: lm.port, server: "lmstudio" });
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
  const back = await a.waitFor("connectionModels", (m) => m.id === "lm" && m.online, 3000);
  expect(back.models.map((m) => m.id)).toEqual(["qwen"]);

  await lm.down();
  a.send({ t: "servers.recheck" });
  const down = await a.waitFor("connectionModels", (m) => m.id === "lm" && !m.online && a.received.indexOf(m) > a.received.indexOf(back), 3000);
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
  const back = await a.waitFor("discovery", (m) => m.reqId === undefined && m.servers.length === 1 && a.received.indexOf(m) > a.received.findIndex((x) => x.t === "discovery" && x.reqId === "d1"), 3000);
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
    const back = await a.waitFor("connectionModels", (m) => m.id === "srv" && m.online, 3000);
    expect(back.models.map((m) => m.id)).toEqual(["m"]);
  } finally {
    await starting.stop(true);
  }
});
