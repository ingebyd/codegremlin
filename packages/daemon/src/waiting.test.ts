// POLISH-121: a message sent during a turn is shown to clients at once, as waiting, and becomes an ordinary
// message (without a copy) when the agent takes it.
import { expect, test } from "bun:test";
import type { ChatMessage, ServerMessage, SessionMeta, SessionStatus } from "./protocol.ts";
import { localModel } from "./models.ts";
import { SessionManager, type SessionManagerOptions } from "./sessions.ts";
import { createFakeLlm, deferred } from "./testing/fake-llm.ts";

function setup(opts: Partial<SessionManagerOptions> = {}) {
  const llm = createFakeLlm();
  const manager = new SessionManager({
    streamFn: llm.streamFn,
    modelFactory: (id) => localModel(id, 4096, "http://llm.test/v1"),
    ...opts,
  });
  const events: ServerMessage[] = [];
  manager.subscribe((m) => events.push(m));
  const waitStatus = (id: string, status: SessionStatus): Promise<void> =>
    new Promise((resolve) => {
      if (manager.get(id)?.status === status) return resolve();
      const off = manager.subscribe((m) => {
        if (m.t === "session" && m.session.id === id && m.session.status === status) {
          off();
          resolve();
        }
      });
    });
  const create = (prompt: string): SessionMeta => {
    manager.create({ inPlace: true, cwd: "/tmp/project", prompt, model: "fake-model" }).catch(() => {});
    return manager.list().at(-1)!;
  };
  return { llm, manager, events, waitStatus, create };
}

const texts = (messages: ChatMessage[]) => messages.map((m) => (m.role === "user" ? m.text : m.role));

test("a follow-up is waiting at once, then an ordinary message once, without a copy", async () => {
  const { llm, manager, events, waitStatus, create } = setup();
  const gate = deferred();
  llm.reply({ text: ["one"], gate: gate.promise }, { text: ["two"] });
  const { id } = create("first");
  await llm.waitForCall(1);

  const before = events.length;
  manager.prompt(id, "also this");
  // At once: the event with it, and a client that opens the session now gets it with the snapshot.
  const sent = events.slice(before).filter((e) => e.t === "waiting");
  expect(sent).toEqual([{ t: "waiting", id, messages: [expect.objectContaining({ role: "user", text: "also this" })] }]);
  expect(texts(manager.waiting(id))).toEqual(["also this"]);
  expect(texts(manager.snapshot(id))).toEqual(["first"]);

  gate.resolve();
  await waitStatus(id, "done");

  // The agent took it: `message` first, then the list without it.
  const after = events.slice(before);
  const taken = after.findIndex((e) => e.t === "message" && e.message.role === "user" && e.message.text === "also this");
  const cleared = after.findIndex((e) => e.t === "waiting" && e.messages.length === 0);
  expect(taken).toBeGreaterThanOrEqual(0);
  expect(cleared).toBeGreaterThan(taken);
  expect(after.filter((e) => e.t === "waiting")).toHaveLength(2);
  expect(manager.waiting(id)).toEqual([]);
  expect(texts(manager.snapshot(id))).toEqual(["first", "assistant", "also this", "assistant"]);
  // The model got it as before: a follow-up of the same run.
  expect(llm.calls).toHaveLength(2);
});

test("a stopped turn keeps a message the model never read in the transcript, not waiting", async () => {
  const { llm, manager, events, waitStatus, create } = setup();
  llm.reply({ hang: true });
  const { id } = create("first");
  await llm.waitForCall(1);
  manager.prompt(id, "later");
  expect(texts(manager.waiting(id))).toEqual(["later"]);

  manager.abort(id);
  await waitStatus(id, "stopped");
  expect(manager.waiting(id)).toEqual([]);
  expect(texts(manager.snapshot(id)).filter((t) => t === "later")).toHaveLength(1);
  expect(events.filter((e) => e.t === "waiting").at(-1)).toEqual({ t: "waiting", id, messages: [] });
});

test("a prompt to an idle session is not shown as waiting", async () => {
  const { llm, manager, events, waitStatus, create } = setup();
  llm.reply({ text: ["one"] }, { text: ["two"] });
  const { id } = create("first");
  await waitStatus(id, "done");
  manager.prompt(id, "next");
  await waitStatus(id, "done");
  expect(events.filter((e) => e.t === "waiting")).toEqual([]);
});

test("a turn waiting for its server keeps the prompts it goes on with waiting, also while its run prepares", async () => {
  const preparing = deferred();
  let gated = false;
  const { llm, manager, waitStatus, create } = setup({
    prepareRun: async () => {
      if (gated) await preparing.promise;
      return { model: localModel("fake-model", 4096, "http://llm.test/v1") };
    },
  });
  let online = false;
  manager.setConnectionProbe("local", async () => online);
  llm.reply({ text: ["one"], gate: deferred().promise }, { error: "fetch failed: ECONNREFUSED" }, { text: ["answered"] });
  const { id } = create("first");
  await llm.waitForCall(1);
  // A stopped turn first, so the next turn is the one the outage cuts.
  manager.prompt(id, "also this");
  manager.abort(id);
  await waitStatus(id, "stopped");
  expect(texts(manager.waiting(id))).toEqual([]);

  // A new turn the outage cuts: the user's next message waits for the server, shown as waiting.
  manager.prompt(id, "second");
  for (let i = 0; i < 200 && manager.get(id)?.queueReason?.code !== "connection_offline"; i++) await Bun.sleep(2);
  expect(manager.get(id)?.queueReason?.code).toBe("connection_offline");
  manager.prompt(id, "third");
  expect(texts(manager.waiting(id))).toEqual(["third"]);

  // Back: while the run prepares the prompt is still waiting, then in the transcript once.
  gated = true;
  online = true;
  manager.setConnectionOnline("local", true);
  await waitStatus(id, "running");
  expect(texts(manager.waiting(id))).toEqual(["third"]);
  preparing.resolve();
  await waitStatus(id, "done");
  expect(manager.waiting(id)).toEqual([]);
  expect(texts(manager.snapshot(id)).filter((t) => t === "third")).toHaveLength(1);
});
