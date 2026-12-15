// CONN-252: a review and a `localOnly` session are held to this Mac (a loopback address). A server on the local network
// counts as local for its limits, yet the code leaves the Mac, so it takes `--connection` as a cloud one does.
// A fake streamFn: nothing is sent anywhere.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "./cli.ts";
import { ConnectionRegistry } from "./connection-registry.ts";
import { gitOk } from "./git.ts";
import { MemoryKeyStore } from "./keystore.ts";
import { startServer, type DaemonServer } from "./server.ts";
import { sessionModelHooks } from "./session-models.ts";
import { SessionManager } from "./sessions.ts";
import { createFakeLlm, type FakeLlm } from "./testing/fake-llm.ts";
import { TEST_TOKEN, TestClient } from "./testing/ws-client.ts";
import { createTools } from "./tools/index.ts";

const VALID = JSON.stringify({ findings: [], summary: "fine" });
const LAN = "http://192.168.50.7:1234/v1";
const MAC = "http://127.0.0.1:9/v1";
let root: string;
let repo: string;
let llm: FakeLlm;
let manager: SessionManager;
let server: DaemonServer;
let registry: ConnectionRegistry;
let output: string;
let errors: string;
const clients: TestClient[] = [];

async function start(connections: Record<string, unknown>[]) {
  const path = join(root, "home", "config.json");
  await writeFile(path, JSON.stringify({ connections }));
  ({ registry } = await ConnectionRegistry.load({ path, keys: new MemoryKeyStore(), llmUrl: MAC }));
  const hooks = sessionModelHooks(registry, { probe: async () => ({ online: true, models: [{ id: "fake-model", contextWindow: 65_536 }] }) });
  manager = new SessionManager({ connections: registry.all(), streamFn: llm.streamFn, modelFactory: hooks.modelFactory, prepareRun: hooks.prepareRun, toolsFactory: createTools, worktreesDir: join(root, ".worktrees") });
  server = startServer({ manager, port: 0, connections: registry, probeConnection: hooks.probeConnection, llmUrl: MAC, token: TEST_TOKEN });
}
const review = (...argv: string[]) =>
  main(["review", "HEAD", ...argv, "--model", "fake-model", "--url", server.url], { baseDir: repo, env: { GREMLIN_TOKEN: TEST_TOKEN }, out: (s) => void (output += s), err: (s) => void (errors += s) });

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "gremlin-conn252-")));
  await mkdir(join(root, "home"));
  repo = join(root, "repo");
  const git = (...args: string[]) => gitOk(repo, ["-c", "user.name=t", "-c", "user.email=t@t", ...args]);
  await gitOk(root, ["init", "-q", "-b", "main", repo]);
  for (const text of ["a\n", "a\nb\n"]) {
    await writeFile(join(repo, "a.txt"), text);
    await git("add", "-A");
    await git("commit", "-q", "-m", "change");
  }
  llm = createFakeLlm();
  output = errors = "";
});
afterEach(async () => {
  for (const c of clients.splice(0)) c.close();
  const drained = manager.shutdown();
  await server.stop();
  await drained;
  await rm(root, { recursive: true, force: true });
});

describe("gremlin review", () => {
  // However the server on the network came to be local: by its type, by the user's kind, by its address.
  for (const [what, c] of [
    ["LM Studio", { type: "lmstudio" }],
    ["kind local", { type: "openai-compatible", kind: "local" }],
    ["by address", { type: "openai-compatible" }],
  ] as const) {
    test(`default connection on the local network (${what}), no --connection: exit 2, nothing sent`, async () => {
      await start([{ id: "box", url: LAN, ...c }, { id: "here", type: "lmstudio", url: MAC }]);
      expect(registry.infoOf("box").kind).toBe("local");
      llm.reply({ text: [VALID] });
      expect(await review()).toBe(2);
      expect(JSON.parse(output.trim())).toMatchObject({ exitCode: 2, sessionId: null, errors: [{ code: "cloud_needs_connection", params: { connectionId: "box", localConnections: "here" } }] });
      expect(errors).toContain("is a server on the local network, not on this Mac");
      expect(errors).toContain("Pass --connection box");
      expect(manager.list()).toHaveLength(0);
      expect(llm.calls).toHaveLength(0);
    });
  }

  test("--connection names it: the review runs there, not held to this Mac, and still compacts with its own model", async () => {
    await start([{ id: "box", type: "lmstudio", url: LAN }]);
    llm.reply({ text: [VALID] });
    expect(await review("--connection", "box")).toBe(0);
    const { sessionId } = JSON.parse(output.trim());
    expect(manager.get(sessionId)!.localOnly).toBeUndefined();
    expect(manager.get(sessionId)!.ownServersOnly).toBe(true);
    expect(manager.get(sessionId)!.model.connectionId).toBe("box");
    // Even when the connection has become a cloud one meanwhile (codex round 1).
    await registry.update("box", { type: "openai-compatible", url: "https://api.example.com/v1" });
    let other = 0;
    manager.setCompactionMethod(() => ({ id: "jev", compact: async () => (other++, Promise.reject(new Error("must not run"))) }));
    llm.reply({ text: ["Summary."] });
    await manager.compact(sessionId).catch(() => {});
    expect(other).toBe(0);
  });

  test("--connection names a server on the local network that becomes a cloud one before the repair turn: nothing is sent there", async () => {
    await start([{ id: "box", type: "lmstudio", url: LAN }]);
    const c = await TestClient.connect(server.url);
    clients.push(c);
    c.send({ t: "hello", token: TEST_TOKEN });
    await c.waitFor("init");
    llm.reply({ text: ["not json"] }, { text: ["must not go to the cloud"] });
    c.send({ t: "create", reqId: "r1", cwd: repo, prompt: "review", inPlace: true, model: "fake-model", connectionId: "box", review: true });
    const { id } = await c.waitFor("created", (m) => m.reqId === "r1");
    await c.waitFor("session", (m) => m.session.id === id && m.session.status === "done", 5000);
    await registry.update("box", { type: "openai-compatible", url: "https://api.example.com/v1" });
    c.send({ t: "prompt", id, text: "repair" });
    await c.waitFor("session", (m) => m.session.id === id && m.session.status === "error", 5000);
    expect(manager.get(id)!.error).toMatchObject({ code: "cloud_needs_connection" });
    expect(llm.calls).toHaveLength(1);
  });

  test("a default on this Mac: runs without --connection and is held to this Mac", async () => {
    await start([{ id: "here", type: "openai-compatible", url: "http://0.0.0.0:9/v1" }]);
    llm.reply({ text: [VALID] });
    expect(await review()).toBe(0);
    expect(manager.get(JSON.parse(output.trim()).sessionId)!.localOnly).toBe(true);
  });
});

// Codex round 2: a daemon of protocol 60 lists an OpenAI-compatible server at a private address as cloud.
describe("--connection with a daemon from before protocol 61", () => {
  for (const [what, c, refused] of [
    ["a server on the local network it calls cloud", { type: "openai-compatible", kind: "cloud", url: LAN }, true],
    ["a server on the local network it calls local", { type: "lmstudio", kind: "local", url: LAN }, true],
    ["one the user marked as cloud", { type: "openai-compatible", kind: "cloud", ownKind: "cloud", url: LAN }, false],
    ["a cloud provider", { type: "openai-compatible", kind: "cloud", url: "https://api.example.com/v1" }, false],
  ] as const) {
    test(`${what}: ${refused ? "refused, no session" : "runs as before"}`, async () => {
      await start([{ id: "here", type: "lmstudio", url: MAC }]);
      const sent: Record<string, unknown>[] = [];
      const old = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch: (req, srv) => (srv.upgrade(req) ? undefined : new Response("no", { status: 400 })),
        websocket: {
          message(ws, raw) {
            const msg = JSON.parse(String(raw)) as { t: string; reqId?: string };
            if (msg.t === "hello") ws.send(JSON.stringify({ t: "init", protocolVersion: 60, sessions: [], connections: [{ id: "box", displayName: "box", ...c }], defaultConnectionId: "box", permissionRules: { default: "ask" } }));
            if (msg.t === "create") {
              sent.push(msg);
              ws.send(JSON.stringify({ t: "error", reqId: msg.reqId, code: "invalid_message" }));
            }
          },
        },
      });
      try {
        const code = await main(["review", "HEAD", "--connection", "box", "--model", "m", "--url", `ws://127.0.0.1:${old.port}`], { baseDir: repo, env: { GREMLIN_TOKEN: TEST_TOKEN }, out: (s) => void (output += s), err: (s) => void (errors += s) });
        expect(code).toBe(refused ? 1 : 2);
        expect(JSON.parse(output.trim()).errors[0].code).toBe(refused ? "daemon_too_old" : "invalid_message");
        expect(sent).toHaveLength(refused ? 0 : 1);
        if (!refused) expect(sent[0]).not.toHaveProperty("ownServersOnly");
      } finally {
        old.stop(true);
      }
    });
  }
});

describe("create.localOnly in the daemon", () => {
  async function client() {
    const c = await TestClient.connect(server.url);
    clients.push(c);
    c.send({ t: "hello", token: TEST_TOKEN });
    await c.waitFor("init");
    return c;
  }

  test("a connection on the local network is refused", async () => {
    await start([{ id: "box", type: "lmstudio", url: LAN }]);
    const c = await client();
    c.send({ t: "create", reqId: "r1", cwd: repo, prompt: "review", inPlace: true, model: "fake-model", connectionId: "box", localOnly: true });
    expect(await c.waitFor("error", (m) => m.reqId === "r1")).toMatchObject({ code: "cloud_needs_connection", params: { id: "box" } });
    expect(llm.calls).toHaveLength(0);
  });

  test("its connection moved to another computer before the next run: the run fails, nothing sent", async () => {
    await start([{ id: "here", type: "lmstudio", url: MAC }]);
    const c = await client();
    llm.reply({ text: ["first"] }, { text: ["must not leave"] });
    c.send({ t: "create", reqId: "r1", cwd: repo, prompt: "review", inPlace: true, model: "fake-model", connectionId: "here", localOnly: true });
    const { id } = await c.waitFor("created", (m) => m.reqId === "r1");
    await c.waitFor("session", (m) => m.session.id === id && m.session.status === "done", 5000);
    await registry.update("here", { url: LAN });
    c.send({ t: "prompt", id, text: "again" });
    await c.waitFor("session", (m) => m.session.id === id && m.session.status === "error", 5000);
    expect(manager.get(id)!.error).toMatchObject({ code: "cloud_needs_connection" });
    expect(llm.calls).toHaveLength(1);
  });
});
