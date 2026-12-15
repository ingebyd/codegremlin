// REL-240 (release 0.11.0 review): a `create` that outlives the CLI's --timeout starts no turn (`startWithinMs`), and an
// idle daemon confirms in one step that nothing is in work before the app replaces it (`drain`). A real daemon server
// with a fake streamFn and real git repositories in a temporary folder, never a real LLM.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "./cli.ts";
import { ConnectionRegistry } from "./connection-registry.ts";
import { MemoryKeyStore } from "./keystore.ts";
import { McpManager } from "./mcp/manager.ts";
import { McpRegistry } from "./mcp/registry.ts";
import { sessionModelHooks } from "./session-models.ts";
import { gitOk } from "./git.ts";
import { localModel } from "./models.ts";
import { PROTOCOL_VERSION } from "./protocol.ts";
import { compareProtocol, supportsCreateDeadline, supportsDrain } from "./protocol-compat.ts";
import { startServer, type DaemonServer } from "./server.ts";
import { SessionManager } from "./sessions.ts";
import { createFakeLlm, type FakeLlm } from "./testing/fake-llm.ts";
import { TEST_TOKEN, TestClient } from "./testing/ws-client.ts";
import { createTools } from "./tools/index.ts";

let dir: string;
let llm: FakeLlm;
let manager: SessionManager;
let server: DaemonServer;
/** How long the model probe of `create` without a model takes. */
let probeDelay = 0;
const clients: TestClient[] = [];

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "agent-rel240-")));
  llm = createFakeLlm();
  probeDelay = 0;
  manager = new SessionManager({ streamFn: llm.streamFn, modelFactory: (id) => localModel(id, 65_536, "http://llm.test/v1"), toolsFactory: createTools, worktreesDir: join(dir, ".worktrees") });
  server = startServer({
    manager,
    port: 0,
    probeModels: async () => {
      await Bun.sleep(probeDelay);
      return { online: true, models: [{ id: "fake-model", contextWindow: 65_536 }] };
    },
    llmUrl: "http://llm.test/v1",
    token: TEST_TOKEN,
  });
});

afterEach(async () => {
  for (const c of clients.splice(0)) c.close();
  const drained = manager.shutdown();
  await server.stop();
  await drained;
  await rm(dir, { recursive: true, force: true });
});

async function client(): Promise<TestClient> {
  const c = await TestClient.connect(server.url);
  clients.push(c);
  c.send({ t: "hello", token: TEST_TOKEN });
  await c.waitFor("init");
  return c;
}

const commit = (repo: string, message: string) => gitOk(repo, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", message]);

describe("create.startWithinMs (finding 3)", () => {
  test("a create that takes longer makes no session and starts no turn, also when its client is gone", async () => {
    probeDelay = 300;
    llm.reply({ text: ["should never run"] });
    const c = await client();
    c.send({ t: "create", reqId: "r1", cwd: dir, prompt: "go", inPlace: true, startWithinMs: 50 });
    // The CLI gave up and left before the daemon was done.
    c.close();
    await Bun.sleep(600);
    expect(manager.list()).toHaveLength(0);
    expect(llm.calls).toHaveLength(0);
    expect(server.inFlight()).toBe(0);
  });

  test("the refusal is start_deadline_passed with the milliseconds", async () => {
    probeDelay = 200;
    const c = await client();
    c.send({ t: "create", reqId: "r1", cwd: dir, prompt: "go", inPlace: true, startWithinMs: 30 });
    const e = await c.waitFor("error", (m) => m.reqId === "r1");
    expect(e).toMatchObject({ code: "start_deadline_passed", params: { ms: 30 } });
    expect(c.received.some((m) => m.t === "created")).toBe(false);
  });

  test("a worktree made too late goes again: no folder, no branch, no session", async () => {
    const repo = join(dir, "repo");
    await mkdir(repo);
    await gitOk(repo, ["init", "-q", "-b", "main"]);
    await writeFile(join(repo, "a.txt"), "a\n");
    await gitOk(repo, ["add", "-A"]);
    await commit(repo, "initial");
    // The checkout itself is slow: a post-checkout hook of the repository.
    await writeFile(join(repo, ".git", "hooks", "post-checkout"), "#!/bin/sh\nsleep 0.6\n", { mode: 0o755 });
    const c = await client();
    c.send({ t: "create", reqId: "r1", cwd: repo, prompt: "go", model: "fake-model", startWithinMs: 150 });
    expect(await c.waitFor("error", (m) => m.reqId === "r1", 5000)).toMatchObject({ code: "start_deadline_passed" });
    expect(manager.list()).toHaveLength(0);
    expect(llm.calls).toHaveLength(0);
    const made = join(dir, ".worktrees");
    const left = existsSync(made) ? (await readdir(made, { recursive: true })).filter((p) => !p.includes(".git")) : [];
    expect(left.filter((p) => p.split("/").length >= 2)).toEqual([]);
    expect((await gitOk(repo, ["worktree", "list", "--porcelain"])).match(/^worktree /gm)).toHaveLength(1);
    expect((await gitOk(repo, ["branch", "--list", "agent/*"])).trim()).toBe("");
  });

  test("a create within the time works as before", async () => {
    llm.reply({ text: ["done"] });
    const c = await client();
    c.send({ t: "create", reqId: "r1", cwd: dir, prompt: "go", inPlace: true, startWithinMs: 5000 });
    const created = await c.waitFor("created", (m) => m.reqId === "r1");
    await c.waitFor("session", (m) => m.session.id === created.id && m.session.status === "done", 5000);
    expect(llm.calls).toHaveLength(1);
  });

  test("a bad startWithinMs is invalid_message", async () => {
    const c = await client();
    c.send({ t: "create", reqId: "r1", cwd: dir, prompt: "go", inPlace: true, startWithinMs: -1 });
    expect(await c.waitFor("error", (m) => m.reqId === "r1")).toMatchObject({ code: "invalid_message" });
  });

  test("the CLI: --timeout carries over; a create that outlives it exits 4 at once and never runs", async () => {
    probeDelay = 1000;
    llm.reply({ text: ["should never run"] });
    let out = "";
    const started = Date.now();
    const code = await runCli({ kind: "create", cwd: dir, task: "go", inPlace: true, machine: "json", timeoutSec: 0.2 }, { url: server.url, token: TEST_TOKEN, out: (s) => void (out += s), err: () => {} });
    expect(code).toBe(4);
    // Not the 10 s grace: the daemon said the deadline passed.
    expect(Date.now() - started).toBeLessThan(5000);
    expect(JSON.parse(out.trim())).toMatchObject({ outcome: "timeout", exitCode: 4 });
    await Bun.sleep(1200);
    expect(manager.list()).toHaveLength(0);
    expect(llm.calls).toHaveLength(0);
  });

  test("protocol: 56 takes the deadline and drain, 55 does not", () => {
    expect(supportsCreateDeadline(compareProtocol(56))).toBe(true);
    expect(supportsCreateDeadline(compareProtocol(55))).toBe(false);
    expect(supportsDrain(compareProtocol(56))).toBe(true);
    expect(supportsDrain(compareProtocol(55))).toBe(false);
  });
});

describe("drain (finding 4)", () => {
  test("an idle daemon confirms and takes no request until the asking socket closes; new clients still connect", async () => {
    const app = await client();
    const cli = await client();
    app.send({ t: "drain", reqId: "d1" });
    expect(await app.waitFor("drained", (m) => m.reqId === "d1")).toEqual({ t: "drained", reqId: "d1", ok: true });
    cli.send({ t: "create", reqId: "c1", cwd: dir, prompt: "go", inPlace: true });
    expect(await cli.waitFor("error", (m) => m.reqId === "c1")).toMatchObject({ code: "daemon_draining" });
    expect(manager.list()).toHaveLength(0);
    // A client may still connect (and gets its init).
    await client();
    // The app went away without stopping the daemon: work is taken again.
    app.close();
    await app.closed;
    await Bun.sleep(50);
    llm.reply({ text: ["ok"] });
    cli.send({ t: "create", reqId: "c2", cwd: dir, prompt: "go", inPlace: true });
    expect(await cli.waitFor("created", (m) => m.reqId === "c2")).toBeTruthy();
  });

  test("a create still being made (no session yet) is seen: drain says busy and the create goes on", async () => {
    probeDelay = 300;
    llm.reply({ text: ["made"] });
    const app = await client();
    const cli = await client();
    cli.send({ t: "create", reqId: "c1", cwd: dir, prompt: "go", inPlace: true });
    await Bun.sleep(50);
    // The session list is still empty: the old idle check would have stopped the daemon here.
    expect(manager.list()).toHaveLength(0);
    app.send({ t: "drain", reqId: "d1" });
    expect(await app.waitFor("drained", (m) => m.reqId === "d1")).toMatchObject({ ok: false });
    expect(await cli.waitFor("created", (m) => m.reqId === "c1")).toBeTruthy();
  });

  test("a running turn makes drain say busy; once idle it is confirmed", async () => {
    llm.reply({ text: ["slow"], hang: true });
    const app = await client();
    const cli = await client();
    cli.send({ t: "create", reqId: "c1", cwd: dir, prompt: "go", inPlace: true });
    const created = await cli.waitFor("created", (m) => m.reqId === "c1");
    await cli.waitFor("session", (m) => m.session.id === created.id && m.session.status === "running");
    app.send({ t: "drain", reqId: "d1" });
    expect(await app.waitFor("drained", (m) => m.reqId === "d1")).toMatchObject({ ok: false });
    cli.send({ t: "abort", id: created.id });
    await cli.waitFor("session", (m) => m.session.id === created.id && m.session.status === "stopped");
    app.send({ t: "drain", reqId: "d2" });
    expect(await app.waitFor("drained", (m) => m.reqId === "d2")).toMatchObject({ ok: true });
  });
});

// Codex round 1: the deadline counts by the clock, not only by its timer.
test("startWithinMs 0 with a model given: no session, although no await gave the timer a chance", async () => {
  llm.reply({ text: ["should never run"] });
  const c = await client();
  c.send({ t: "create", reqId: "r0", cwd: dir, prompt: "go", inPlace: true, model: "fake-model", startWithinMs: 0 });
  expect(await c.waitFor("error", (m) => m.reqId === "r0")).toMatchObject({ code: "start_deadline_passed" });
  await Bun.sleep(100);
  expect(manager.list()).toHaveLength(0);
  expect(llm.calls).toHaveLength(0);
});

// Codex round 1: a review without --connection is held to a local connection by the daemon, at every run.
describe("create.localOnly (finding 2, daemon side)", () => {
  let cDir: string;
  let cLlm: FakeLlm;
  let cManager: SessionManager;
  let cServer: DaemonServer;
  let registry: ConnectionRegistry;

  beforeEach(async () => {
    cDir = await realpath(await mkdtemp(join(tmpdir(), "agent-rel240-local-")));
    const path = join(cDir, "config.json");
    await writeFile(
      path,
      JSON.stringify({
        connections: [
          { id: "mac", type: "openai-compatible", url: "http://127.0.0.1:9/v1", kind: "local" },
          { id: "cloud", type: "openai-compatible", url: "http://llm.test/v1", kind: "cloud" },
        ],
      }),
    );
    ({ registry } = await ConnectionRegistry.load({ path, keys: new MemoryKeyStore(), llmUrl: "http://llm.test/v1" }));
    const hooks = sessionModelHooks(registry, { probe: async () => ({ online: true, models: [{ id: "fake-model", contextWindow: 65_536 }] }) });
    cLlm = createFakeLlm();
    cManager = new SessionManager({ streamFn: cLlm.streamFn, modelFactory: hooks.modelFactory, prepareRun: hooks.prepareRun, toolsFactory: createTools, worktreesDir: join(cDir, ".worktrees") });
    cServer = startServer({ manager: cManager, port: 0, connections: registry, probeConnection: hooks.probeConnection, llmUrl: "http://llm.test/v1", token: TEST_TOKEN });
  });
  afterEach(async () => {
    const drained = cManager.shutdown();
    await cServer.stop();
    await drained;
    await rm(cDir, { recursive: true, force: true });
  });

  async function cClient(): Promise<TestClient> {
    const c = await TestClient.connect(cServer.url);
    clients.push(c);
    c.send({ t: "hello", token: TEST_TOKEN });
    await c.waitFor("init");
    return c;
  }

  test("on a cloud connection: refused at create, nothing sent", async () => {
    const c = await cClient();
    c.send({ t: "create", reqId: "r1", cwd: cDir, prompt: "review", inPlace: true, model: "fake-model", connectionId: "cloud", localOnly: true });
    expect(await c.waitFor("error", (m) => m.reqId === "r1")).toMatchObject({ code: "cloud_needs_connection", params: { id: "cloud" } });
    expect(cManager.list()).toHaveLength(0);
    expect(cLlm.calls).toHaveLength(0);
  });

  test("its connection edited to a cloud one before the next run (the repair turn): the run fails, nothing sent", async () => {
    cLlm.reply({ text: ["first"] }, { text: ["must not go to the cloud"] });
    const c = await cClient();
    c.send({ t: "create", reqId: "r1", cwd: cDir, prompt: "review", inPlace: true, model: "fake-model", connectionId: "mac", localOnly: true });
    const { id } = await c.waitFor("created", (m) => m.reqId === "r1");
    await c.waitFor("session", (m) => m.session.id === id && m.session.status === "done", 5000);
    expect(cManager.get(id)!.localOnly).toBe(true);
    expect(cLlm.calls).toHaveLength(1);
    await registry.update("mac", { kind: "cloud" });
    c.send({ t: "prompt", id, text: "repair" });
    await c.waitFor("session", (m) => m.session.id === id && m.session.status === "error", 5000);
    expect(cLlm.calls).toHaveLength(1);
    expect(cManager.get(id)!.error).toMatchObject({ code: "cloud_needs_connection" });
  });

  test("without localOnly the same edit is fine (only review is held)", async () => {
    cLlm.reply({ text: ["first"] }, { text: ["second"] });
    const c = await cClient();
    c.send({ t: "create", reqId: "r1", cwd: cDir, prompt: "go", inPlace: true, model: "fake-model", connectionId: "mac" });
    const { id } = await c.waitFor("created", (m) => m.reqId === "r1");
    await c.waitFor("session", (m) => m.session.id === id && m.session.status === "done", 5000);
    await registry.update("mac", { kind: "cloud" });
    c.send({ t: "prompt", id, text: "more" });
    await c.waitFor("session", (m) => m.session.id === id && m.session.status === "done" && cLlm.calls.length === 2, 5000);
    expect(cManager.get(id)!.localOnly).toBeUndefined();
  });
});

// Codex round 1: the daemon's start_deadline_passed is a timeout (exit 4) even when it comes before the CLI's own timer.
test("the CLI maps start_deadline_passed to exit 4 at once", async () => {
  const fake = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (req, srv) => (srv.upgrade(req) ? undefined : new Response("no", { status: 400 })),
    websocket: {
      message(ws, raw) {
        const msg = JSON.parse(String(raw)) as { t: string; reqId?: string };
        if (msg.t === "hello") ws.send(JSON.stringify({ t: "init", protocolVersion: PROTOCOL_VERSION, sessions: [], connections: [{ id: "mac", kind: "local", displayName: "mac", url: "http://127.0.0.1:9/v1" }], defaultConnectionId: "mac", permissionRules: { default: "ask" } }));
        if (msg.t === "create") ws.send(JSON.stringify({ t: "error", reqId: msg.reqId, code: "start_deadline_passed", params: { ms: 1 } }));
      },
    },
  });
  try {
    let out = "";
    const started = Date.now();
    const code = await runCli({ kind: "create", cwd: dir, task: "go", inPlace: true, machine: "json", timeoutSec: 30 }, { url: `ws://127.0.0.1:${fake.port}`, token: TEST_TOKEN, out: (s) => void (out += s), err: () => {} });
    expect(code).toBe(4);
    expect(Date.now() - started).toBeLessThan(5000);
    expect(JSON.parse(out.trim())).toMatchObject({ outcome: "timeout", exitCode: 4, errors: [{ code: "timeout" }] });
  } finally {
    fake.stop(true);
  }
});

// Codex round 2.
describe("codex round 2", () => {
  test("startBy already past: refused before anything, no session; a later startBy works", async () => {
    llm.reply({ text: ["ok"] });
    const c = await client();
    c.send({ t: "create", reqId: "r1", cwd: dir, prompt: "go", inPlace: true, model: "fake-model", startWithinMs: 60_000, startBy: Date.now() - 1 });
    expect(await c.waitFor("error", (m) => m.reqId === "r1")).toMatchObject({ code: "start_deadline_passed" });
    expect(manager.list()).toHaveLength(0);
    c.send({ t: "create", reqId: "r2", cwd: dir, prompt: "go", inPlace: true, model: "fake-model", startWithinMs: 60_000, startBy: Date.now() + 60_000 });
    expect(await c.waitFor("created", (m) => m.reqId === "r2")).toBeTruthy();
    c.send({ t: "create", reqId: "r3", cwd: dir, prompt: "go", inPlace: true, startBy: -5 });
    expect(await c.waitFor("error", (m) => m.reqId === "r3")).toMatchObject({ code: "invalid_message" });
  });

  test("a drain queued on a socket that closed meanwhile grants no lease", async () => {
    probeDelay = 300;
    const gone = await client();
    // A slow request that leaves no work behind (it misses its deadline), then the drain behind it, then the close.
    gone.send({ t: "create", reqId: "slow", cwd: dir, prompt: "go", inPlace: true, startWithinMs: 20 });
    gone.send({ t: "drain", reqId: "d1" });
    gone.close();
    await Bun.sleep(600);
    llm.reply({ text: ["ok"] });
    probeDelay = 0;
    const other = await client();
    other.send({ t: "create", reqId: "c1", cwd: dir, prompt: "go", inPlace: true });
    expect(await other.waitFor("created", (m) => m.reqId === "c1")).toBeTruthy();
  });

  test("an MCP OAuth callback in work makes drain busy; while drained a callback is refused with 503", async () => {
    const registry = McpRegistry.inMemory();
    const mcpManager = new McpManager({ registry });
    let calls = 0;
    mcpManager.oauthCallback = (async () => {
      calls++;
      await Bun.sleep(400);
      return { ok: false, error: { code: "mcp_oauth_state_invalid" } };
    }) as McpManager["oauthCallback"];
    const own = startServer({ manager, port: 0, mcp: { registry, manager: mcpManager }, probeModels: async () => ({ online: true, models: [] }), llmUrl: "http://llm.test/v1", token: TEST_TOKEN });
    try {
      const base = own.url.replace("ws://", "http://");
      const app = await TestClient.connect(own.url);
      clients.push(app);
      app.send({ t: "hello", token: TEST_TOKEN });
      await app.waitFor("init");
      const pending = fetch(`${base}/mcp/oauth/callback?state=x&code=y`);
      await Bun.sleep(100);
      app.send({ t: "drain", reqId: "d1" });
      expect(await app.waitFor("drained", (m) => m.reqId === "d1")).toMatchObject({ ok: false });
      await pending;
      app.send({ t: "drain", reqId: "d2" });
      expect(await app.waitFor("drained", (m) => m.reqId === "d2")).toMatchObject({ ok: true });
      const refused = await fetch(`${base}/mcp/oauth/callback?state=x&code=y`);
      expect(refused.status).toBe(503);
      expect(calls).toBe(1);
    } finally {
      await own.stop();
    }
  });

  test("a local-only session compacts with the summary by its own model, never with the configured method (Jev)", async () => {
    let jevCalls = 0;
    manager.setCompactionMethod(() => ({
      id: "jev",
      compact: async () => {
        jevCalls++;
        throw new Error("must not run");
      },
    }));
    llm.reply({ text: [Array.from({ length: 40 }, (_, i) => `Point ${i}: the change at line ${i * 7} looks fine.`).join(" ")] }, { text: ["Summary of the review so far."] });
    const s = await manager.create({ cwd: dir, prompt: "review", model: "fake-model", connectionId: "local", inPlace: true, localOnly: true });
    await until(() => manager.get(s.id)?.status === "done", 3000);
    const methods: string[] = [];
    const off = manager.subscribe((m) => {
      if (m.t === "compactionStart") methods.push(m.method);
    });
    await manager.compact(s.id).catch(() => {});
    off();
    expect(jevCalls).toBe(0);
    expect(methods).toEqual(["summary"]);
  });
});

async function until(check: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out");
    await Bun.sleep(20);
  }
}

test("codex round 2: an older daemon (55) with a cloud default: review without --connection is exit 2 cloud_needs_connection, not daemon_too_old", async () => {
  let created = 0;
  const fake = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (req, srv) => (srv.upgrade(req) ? undefined : new Response("no", { status: 400 })),
    websocket: {
      message(ws, raw) {
        const msg = JSON.parse(String(raw)) as { t: string };
        if (msg.t === "hello") ws.send(JSON.stringify({ t: "init", protocolVersion: 55, sessions: [], connections: [{ id: "cloud", kind: "cloud", displayName: "Provider" }], defaultConnectionId: "cloud", permissionRules: { default: "ask" } }));
        if (msg.t === "create") created++;
      },
    },
  });
  try {
    let out = "";
    const code = await runCli(
      { kind: "create", cwd: dir, task: "review", inPlace: true, machine: "json", role: "reviewer", permissionMode: "ask", localOnly: true },
      { url: `ws://127.0.0.1:${fake.port}`, token: TEST_TOKEN, out: (s) => void (out += s), err: () => {} },
    );
    expect(code).toBe(2);
    expect(JSON.parse(out.trim())).toMatchObject({ exitCode: 2, errors: [{ code: "cloud_needs_connection" }] });
    expect(created).toBe(0);
  } finally {
    fake.stop(true);
  }
});
