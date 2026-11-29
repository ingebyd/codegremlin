// `prepareRun`: the model and key of a session's connection before each turn (CONN-034).
import { afterEach, expect, test } from "bun:test";
import type { StreamFn } from "@mariozechner/pi-agent-core";
import { DaemonError } from "./errors.ts";
import { localModel } from "./models.ts";
import { SessionManager, type SessionManagerOptions, type SessionRecord } from "./sessions.ts";
import { createFakeLlm, deferred } from "./testing/fake-llm.ts";

const managers: SessionManager[] = [];
afterEach(async () => {
  for (const m of managers.splice(0)) await m.shutdown();
});

function setup(prepareRun: SessionManagerOptions["prepareRun"], store?: SessionManagerOptions["store"]) {
  const llm = createFakeLlm();
  const keys: (string | undefined)[] = [];
  const streamFn: StreamFn = (model, context, options) => {
    keys.push(options?.apiKey);
    return llm.streamFn(model, context, options);
  };
  const manager = new SessionManager({ streamFn, modelFactory: (id) => localModel(id, 4096, "http://llm.test/v1"), prepareRun, store });
  managers.push(manager);
  return { llm, manager, keys };
}

async function settled(m: SessionManager, id: string): Promise<string> {
  for (let i = 0; i < 400; i++) {
    const s = m.get(id)?.status;
    if (s === "done" || s === "error" || s === "stopped") return s;
    await Bun.sleep(5);
  }
  throw new Error(`not settled: ${m.get(id)?.status}`);
}

test("a stop while the key is being read starts nothing; the prompt stays in the transcript", async () => {
  const gate = deferred();
  let calls = 0;
  const { manager, llm } = setup(async () => {
    calls++;
    await gate.promise;
    return { model: localModel("m", 4096, "http://llm.test/v1"), apiKey: "k" };
  });
  const s = await manager.create({ cwd: "/tmp", prompt: "do it", model: "m", inPlace: true });
  for (let i = 0; i < 100 && calls === 0; i++) await Bun.sleep(2);
  manager.abort(s.id);
  gate.resolve();
  expect(await settled(manager, s.id)).toBe("stopped");
  expect(llm.calls).toHaveLength(0);
  expect(manager.snapshot(s.id)).toMatchObject([{ role: "user", text: "do it" }]);
});

test("a failed preparation keeps a follow-up once and never runs it later by itself", async () => {
  const gate = deferred();
  let fail = true;
  const { manager, llm } = setup(async () => {
    await gate.promise;
    if (fail) throw new DaemonError("keychain_failed", undefined, "locked");
    return { model: localModel("m", 4096, "http://llm.test/v1") };
  });
  const s = await manager.create({ cwd: "/tmp", prompt: "first", model: "m", inPlace: true });
  await Bun.sleep(10);
  manager.prompt(s.id, "follow-up");
  gate.resolve();
  expect(await settled(manager, s.id)).toBe("error");
  expect(manager.get(s.id)?.error).toMatchObject({ code: "keychain_failed" });
  fail = false;
  llm.reply({ text: ["answer"] });
  manager.prompt(s.id, "again");
  for (let i = 0; i < 200 && manager.get(s.id)?.status !== "done"; i++) await Bun.sleep(5);
  // One call for "again"; the old follow-up is history, not a queued prompt.
  expect(llm.calls).toHaveLength(1);
  const texts = manager.snapshot(s.id).map((m) => (m.role === "user" ? m.text : m.role));
  expect(texts.filter((t) => t === "follow-up")).toHaveLength(1);
});

test("the connection's key never shows in an error the provider echoes it in", async () => {
  const key = "k7";
  const { manager, llm, keys } = setup(async () => ({ model: localModel("m", 4096, "http://llm.test/v1"), apiKey: key }));
  llm.reply({ error: `401: invalid key ${key}` });
  const s = await manager.create({ cwd: "/tmp", prompt: "x", model: "m", inPlace: true });
  expect(await settled(manager, s.id)).toBe("error");
  expect(keys).toEqual([key]);
  expect(JSON.stringify(manager.get(s.id))).not.toContain(key);
  expect(JSON.stringify(manager.snapshot(s.id))).not.toContain(key);
  expect(manager.get(s.id)?.error?.detail).toContain("[api key]");
});

test("a session being created holds its connections", () => {
  const { manager } = setup(undefined);
  const release = manager.reserveConnections(["lm", "cloud"]);
  expect(manager.sessionsOn("lm")).toBe(1);
  expect(manager.sessionsOn("cloud")).toBe(1);
  release();
  release();
  expect(manager.sessionsOn("lm")).toBe(0);
});

test("while the key is read, a save keeps the task: a crash then still has it", async () => {
  const gate = deferred();
  const saved = new Map<string, SessionRecord>();
  const store = {
    load: async () => [],
    save: async (r: SessionRecord) => void saved.set(r.id, structuredClone(r)),
    delete: async () => {},
  };
  const { manager } = setup(async () => {
    await gate.promise;
    return { model: localModel("m", 4096, "http://llm.test/v1") };
  }, store);
  const s = await manager.create({ cwd: "/tmp", prompt: "the task", model: "m", inPlace: true });
  await Bun.sleep(10);
  // A follow-up while preparing checkpoints the session.
  manager.prompt(s.id, "and this");
  for (let i = 0; i < 100 && !saved.get(s.id)?.messages?.length; i++) await Bun.sleep(2);
  const texts = (saved.get(s.id)?.messages ?? []).map((m) => (m.role === "user" ? m.content : m.role));
  expect(JSON.stringify(texts)).toContain("the task");
  gate.resolve();
  expect(await settled(manager, s.id)).toBe("done");
});
