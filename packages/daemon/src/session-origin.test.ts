// CLI-234: a session the command line created carries the origin `cli`: stored with the session, sent to clients,
// kept across a restart; chips and the app's sessions carry none, and an unknown value is dropped.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "./cli.ts";
import { localModel } from "./models.ts";
import { PROTOCOL_VERSION, type SessionMeta } from "./protocol.ts";
import { startServer, type DaemonServer } from "./server.ts";
import { SessionManager, type SessionRecord, type SessionStoreLike } from "./sessions.ts";
import { createFakeLlm, type FakeLlm } from "./testing/fake-llm.ts";
import { TEST_TOKEN, TestClient } from "./testing/ws-client.ts";

/** A store in memory: what the manager saved, as copies. */
function memoryStore(records = new Map<string, SessionRecord>()): SessionStoreLike<SessionRecord> & { records: Map<string, SessionRecord> } {
  return {
    records,
    load: async () => [...records.values()].map((r) => structuredClone(r)),
    save: async (r) => void records.set(r.id, structuredClone(r)),
    delete: async (id) => void records.delete(id),
  };
}

async function settled(manager: SessionManager, id: string): Promise<void> {
  for (let i = 0; i < 500; i++) {
    const s = manager.get(id);
    if (s && ["done", "error", "stopped"].includes(s.status)) return;
    await Bun.sleep(2);
  }
  throw new Error(`session ${id} did not settle`);
}

test("the protocol number went up for the origin mark", () => {
  expect(PROTOCOL_VERSION).toBeGreaterThanOrEqual(55);
});

describe("SessionManager: origin", () => {
  test("a root session keeps `cli`, survives a restart; without it there is none", async () => {
    const llm = createFakeLlm();
    const store = memoryStore();
    const manager = new SessionManager({ streamFn: llm.streamFn, modelFactory: (id) => localModel(id, 4096, "http://llm.test/v1"), store });
    llm.reply({ text: ["a"] }, { text: ["b"] });
    const cli = await manager.create({ cwd: "/tmp/p", prompt: "from the cli", model: "m", inPlace: true, origin: "cli" });
    const app = await manager.create({ cwd: "/tmp/p", prompt: "from the app", model: "m", inPlace: true });
    expect(cli.origin).toBe("cli");
    expect(app.origin).toBeUndefined();
    expect("origin" in app).toBe(false);
    await settled(manager, cli.id);
    await settled(manager, app.id);
    await manager.shutdown();
    expect(store.records.get(cli.id)?.origin).toBe("cli");

    const reborn = new SessionManager({ modelFactory: (id) => localModel(id, 4096, "http://llm.test/v1"), store });
    await reborn.restore();
    expect(reborn.get(cli.id)?.origin).toBe("cli");
    expect(reborn.get(app.id)?.origin).toBeUndefined();
    await reborn.shutdown();
  });

  test("a saved unknown origin, or one on a chip, is dropped at restore", async () => {
    const llm = createFakeLlm();
    const store = memoryStore();
    const manager = new SessionManager({ streamFn: llm.streamFn, modelFactory: (id) => localModel(id, 4096, "http://llm.test/v1"), store });
    llm.reply({ text: ["a"] }, { text: ["b"] });
    const a = await manager.create({ cwd: "/tmp/p", prompt: "one", model: "m", inPlace: true });
    const b = await manager.create({ cwd: "/tmp/p", prompt: "two", model: "m", inPlace: true });
    await settled(manager, a.id);
    await settled(manager, b.id);
    await manager.shutdown();
    // Written by hand (or a future daemon): an origin this daemon does not know; `cli` on a session with a parent.
    (store.records.get(a.id) as unknown as { origin: string }).origin = "gui";
    store.records.set(b.id, { ...store.records.get(b.id)!, parentId: a.id, origin: "cli" });

    const reborn = new SessionManager({ modelFactory: (id) => localModel(id, 4096, "http://llm.test/v1"), store });
    await reborn.restore();
    expect(reborn.get(a.id)?.origin).toBeUndefined();
    expect(reborn.get(b.id)?.origin).toBeUndefined();
    await reborn.shutdown();
  });
});

describe("the daemon over the socket: origin", () => {
  let dir: string;
  let llm: FakeLlm;
  let manager: SessionManager;
  let server: DaemonServer;

  beforeEach(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), "origin-")));
    llm = createFakeLlm();
    manager = new SessionManager({ streamFn: llm.streamFn, modelFactory: (id) => localModel(id, 4096, "http://llm.test/v1") });
    server = startServer({
      manager,
      port: 0,
      probeModels: async () => ({ online: true, models: [{ id: "fake-model", contextWindow: 4096 }] }),
      llmUrl: "http://llm.test/v1",
      token: TEST_TOKEN,
    });
  });

  afterEach(async () => {
    const drained = manager.shutdown();
    await server.stop();
    await drained;
    await rm(dir, { recursive: true, force: true });
  });

  test("the CLI's create carries `cli`: another client sees it in the session event and in init", async () => {
    const app = await TestClient.connect(server.url);
    app.send({ t: "hello", token: TEST_TOKEN });
    await app.waitFor("init");
    llm.reply({ text: ["ok"] });
    expect(await runCli({ kind: "create", cwd: dir, task: "review it", inPlace: true }, { url: server.url, token: TEST_TOKEN, out: () => {} })).toBe(0);
    const id = manager.list()[0]!.id;
    expect(manager.get(id)?.origin).toBe("cli");
    const event = await app.waitFor("session", (m) => m.session.id === id);
    expect(event.session.origin).toBe("cli");
    app.close();

    const later = await TestClient.connect(server.url);
    later.send({ t: "hello", token: TEST_TOKEN });
    const init = await later.waitFor("init");
    expect(init.sessions.find((s: SessionMeta) => s.id === id)?.origin).toBe("cli");
    later.close();
  });

  test("a create without origin, or with an unknown one, makes a session without it", async () => {
    const app = await TestClient.connect(server.url);
    app.send({ t: "hello", token: TEST_TOKEN });
    await app.waitFor("init");
    llm.reply({ text: ["a"] }, { text: ["b"] });
    app.send({ t: "create", reqId: "r1", cwd: dir, prompt: "plain", inPlace: true });
    app.send({ t: "create", reqId: "r2", cwd: dir, prompt: "odd", inPlace: true, origin: "gui" });
    const r1 = await app.waitFor("created", (m) => m.reqId === "r1");
    const r2 = await app.waitFor("created", (m) => m.reqId === "r2");
    expect(manager.get(r1.id)?.origin).toBeUndefined();
    expect(manager.get(r2.id)?.origin).toBeUndefined();
    app.close();
  });
});
