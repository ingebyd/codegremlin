// DaemonClient against a real daemon (fake LLM, temporary GREMLIN_HOME).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { CommandError, DaemonClient } from "./client.ts";
import type { ClientState, DaemonClientOptions } from "./types.ts";
import {
  MODELS,
  TEST_TOKEN,
  deferred,
  makeHome,
  startFakeModelsServer,
  type DaemonOptions,
  type FakeModelsServer,
  record,
  startDaemon,
  waitFor,
  type TestDaemon,
  type TestHome,
} from "./testing/daemon.ts";

let home: TestHome;
const daemons: TestDaemon[] = [];
const clients: DaemonClient[] = [];
let savedGremlinHome: string | undefined;

beforeEach(async () => {
  home = await makeHome();
  savedGremlinHome = process.env.GREMLIN_HOME;
  process.env.GREMLIN_HOME = home.home;
});

afterEach(async () => {
  for (const c of clients.splice(0)) c.stop();
  for (const d of daemons.splice(0)) await d.stop();
  if (savedGremlinHome === undefined) delete process.env.GREMLIN_HOME;
  else process.env.GREMLIN_HOME = savedGremlinHome;
  await home.dispose();
});

async function daemon(port = 0, opts: DaemonOptions = {}): Promise<TestDaemon> {
  const d = await startDaemon(home, port, undefined, opts);
  daemons.push(d);
  return d;
}

function client(d: { port: number }, opts: Partial<DaemonClientOptions> = {}): DaemonClient {
  const c = new DaemonClient({ port: d.port, token: TEST_TOKEN, backoff: { initialMs: 20, maxMs: 200 }, ...opts });
  clients.push(c);
  return c;
}

async function connected(d: { port: number }, opts: Partial<DaemonClientOptions> = {}): Promise<DaemonClient> {
  const c = client(d, opts);
  c.start();
  await waitFor(c, (s) => s.connection.status === "connected", "connected");
  return c;
}

const sessionDone = (id: string) => (s: ClientState) =>
  s.sessions.some((x) => x.id === id && x.status === "done");

async function rejection(p: Promise<unknown>): Promise<CommandError> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(CommandError);
    return err as CommandError;
  }
  throw new Error("expected a rejection");
}

describe("connection", () => {
  test("hello with the token gets init: connected, sessions and models", async () => {
    const d = await daemon();
    const c = client(d);
    const states = record(c);
    expect(c.getState().connection).toEqual({ status: "idle" });
    c.start();
    expect(c.getState().connection).toEqual({ status: "connecting", attempt: 1 });
    const s = await waitFor(c, (s) => s.connection.status === "connected");
    expect(s.sessions).toEqual([]);
    expect(s.models).toEqual({ loaded: true, models: MODELS, defaultModel: "fake-model", llmUrl: "http://llm.test/v1", llmOnline: true });
    expect(states.map((x) => x.connection.status)).toEqual(["connecting", "connected"]);
  });

  test("a wrong token ends offline with auth_failed and no retries", async () => {
    const d = await daemon();
    const c = client(d, { token: "wrong" });
    const states = record(c);
    c.start();
    const s = await waitFor(c, (s) => s.connection.status === "offline");
    expect(s.connection).toEqual({ status: "offline", reason: "auth_failed" });
    // Several backoff periods later: still offline, never retried, no state from the daemon.
    await Bun.sleep(150);
    expect(c.getState().connection).toEqual({ status: "offline", reason: "auth_failed" });
    expect(states.filter((x) => x.connection.status === "connecting")).toHaveLength(1);
    expect(c.getState().models.loaded).toBe(false);
    expect(c.getState().errors).toEqual([]);
  });

  test("no daemon: reconnecting with a growing delay, then connects when it appears", async () => {
    // Take a free port, then close it so nothing listens there.
    const probe = await daemon();
    const port = probe.port;
    await probe.stop();
    daemons.splice(0);

    let now = 1000;
    const c = client({ port }, { backoff: { initialMs: 30, factor: 2, maxMs: 120 }, now: () => now });
    const states = record(c);
    c.start();
    await waitFor(c, (s) => s.connection.status === "reconnecting" && s.connection.attempt === 4, "4th attempt");
    const waits = states
      .map((s) => s.connection)
      .filter((x) => x.status === "reconnecting")
      .map((x) => (x.status === "reconnecting" ? { attempt: x.attempt, delay: x.nextAttemptAt - now, reason: x.reason } : null));
    expect(waits).toEqual([
      { attempt: 2, delay: 30, reason: "connect_failed" },
      { attempt: 3, delay: 60, reason: "connect_failed" },
      { attempt: 4, delay: 120, reason: "connect_failed" },
    ]);

    await daemon(port);
    await waitFor(c, (s) => s.connection.status === "connected", "connected after the daemon starts");
  });

  test("reconnectNow skips the wait; commands without a connection fail with not_connected", async () => {
    const d = await daemon();
    const port = d.port;
    const c = await connected(d, { backoff: { initialMs: 60_000 } });
    await d.stop();
    await waitFor(c, (s) => s.connection.status === "reconnecting");
    expect(c.getState().connection).toMatchObject({ status: "reconnecting", attempt: 1, reason: "connection_lost" });

    expect((await rejection(c.create({ cwd: home.project, inPlace: true, prompt: "x" }))).error).toEqual({ code: "not_connected" });
    expect((await rejection(c.delete("nope"))).error).toEqual({ code: "not_connected" });
    c.prompt("s1", "hi");
    expect(c.getState().errors).toMatchObject([{ error: { code: "not_connected" }, command: "prompt", sessionId: "s1" }]);
    c.dismissError(c.getState().errors[0]!.id);
    expect(c.getState().errors).toEqual([]);

    await daemon(port);
    c.reconnectNow();
    await waitFor(c, (s) => s.connection.status === "connected", "connected", 1000);
  });

  test("stop() goes offline and pending commands fail with connection_lost", async () => {
    const d = await daemon();
    d.llm.reply({ hang: true });
    const c = await connected(d);
    const created = c.create({ cwd: home.project, inPlace: true, prompt: "hi" });
    c.stop();
    expect(c.getState().connection).toEqual({ status: "offline", reason: "stopped" });
    expect((await rejection(created)).error).toEqual({ code: "connection_lost" });
  });
});

describe("sessions and transcripts", () => {
  test("create streams thinking and text into the open transcript", async () => {
    const d = await daemon();
    const gate = deferred();
    d.llm.reply({ thinking: ["Let me ", "think"], text: ["Hel", "lo"], gate: gate.promise });
    const c = await connected(d);

    const id = await c.create({ cwd: home.project, inPlace: true, prompt: "say hello" });
    expect(c.getState().sessions.map((s) => s.id)).toContain(id);
    await c.open(id);
    // Thinking streamed, text held back by the gate.
    let s = await waitFor(c, (s) => s.transcript?.streaming?.thinking === "Let me think", "thinking");
    expect(s.transcript).toMatchObject({ sessionId: id, status: "ready", streaming: { text: "" } });
    expect(s.transcript!.messages).toMatchObject([{ role: "user", text: "say hello" }]);
    expect(s.sessions.find((x) => x.id === id)?.status).toBe("running");

    const states = record(c);
    gate.resolve();
    s = await waitFor(c, sessionDone(id), "done");
    expect(states.map((x) => x.transcript?.streaming?.text)).toContain("Hel");
    expect(s.transcript!.streaming).toBeNull();
    expect(s.transcript!.messages).toMatchObject([
      { role: "user", text: "say hello" },
      { role: "assistant", text: "Hello", thinking: "Let me think" },
    ]);
    expect(s.sessions.find((x) => x.id === id)?.recap).toBe("Hello");
  });

  test("token usage with the prompt cache: on each reply and summed on the session (CONN-044)", async () => {
    const d = await daemon();
    d.llm.reply(
      { text: ["one"], usage: { input: 5, output: 2, cacheRead: 100, cacheWrite: 20, totalTokens: 127 } },
      { text: ["two"], usage: { input: 3, output: 1, cacheRead: 120, cacheWrite: 0, totalTokens: 124 } },
    );
    const c = await connected(d);
    const id = await c.create({ cwd: home.project, inPlace: true, prompt: "first" });
    await waitFor(c, sessionDone(id), "done");
    expect(c.getState().sessions.find((x) => x.id === id)?.usage).toEqual({ input: 5, output: 2, cacheRead: 100, cacheWrite: 20, totalTokens: 127 });
    await c.open(id);
    await c.prompt(id, "second");
    const s = await waitFor(c, (s) => s.sessions.some((x) => x.id === id && x.status === "done" && x.usage?.cacheRead === 220), "summed");
    expect(s.sessions.find((x) => x.id === id)?.usage).toEqual({ input: 8, output: 3, cacheRead: 220, cacheWrite: 20, totalTokens: 251 });
    expect(s.transcript!.messages.flatMap((m) => (m.role === "assistant" ? [m.usage] : []))).toEqual([
      { input: 5, output: 2, cacheRead: 100, cacheWrite: 20, totalTokens: 127 },
      { input: 3, output: 1, cacheRead: 120, cacheWrite: 0, totalTokens: 124 },
    ]);
    // A restarted daemon counts the saved replies again.
    const port = d.port;
    await d.stop();
    daemons.splice(daemons.indexOf(d), 1);
    const d2 = await daemon(port);
    const c2 = await connected(d2);
    expect(c2.getState().sessions.find((x) => x.id === id)?.usage).toEqual({ input: 8, output: 3, cacheRead: 220, cacheWrite: 20, totalTokens: 251 });
  });

  test("a stream started before open shows in the transcript once opened", async () => {
    const d = await daemon();
    const gate = deferred();
    d.llm.reply({ thinking: ["hmm"], gate: gate.promise, text: ["done"] });
    const c = await connected(d);
    const id = await c.create({ cwd: home.project, inPlace: true, prompt: "go" });
    await d.llm.waitForCall(1);
    await Bun.sleep(20);
    await c.open(id);
    expect(c.getState().transcript).toMatchObject({ status: "ready", streaming: { thinking: "hmm", text: "" } });
    gate.resolve();
    await waitFor(c, sessionDone(id));
  });

  test("open gives a snapshot of an existing session; a second client sees events live", async () => {
    const d = await daemon();
    d.llm.reply({ text: ["first"] }, { text: ["second"] });
    const a = await connected(d);
    const id = await a.create({ cwd: home.project, inPlace: true, prompt: "one" });
    await waitFor(a, sessionDone(id));

    const b = await connected(d);
    expect(b.getState().sessions.map((s) => s.id)).toEqual([id]);
    expect(b.getState().transcript).toBeNull();
    const opening = b.open(id);
    expect(b.getState().transcript).toMatchObject({ sessionId: id, status: "loading", messages: [] });
    await opening;
    expect(b.getState().transcript!.messages).toMatchObject([
      { role: "user", text: "one" },
      { role: "assistant", text: "first" },
    ]);

    a.prompt(id, "two");
    const s = await waitFor(b, (s) => s.transcript!.messages.length === 4, "4 messages");
    expect(s.transcript!.messages.slice(2)).toMatchObject([
      { role: "user", text: "two" },
      { role: "assistant", text: "second" },
    ]);
    await waitFor(b, sessionDone(id));

    b.closeSession();
    expect(b.getState().transcript).toBeNull();
  });

  test("open of an unknown session rejects and marks the transcript as failed", async () => {
    const d = await daemon();
    const c = await connected(d);
    const err = await rejection(c.open("missing"));
    expect(err.command).toBe("open");
    expect(err.error).toEqual({ code: "unknown_session", params: { id: "missing" } });
    expect(c.getState().transcript).toMatchObject({ sessionId: "missing", status: "error", error: { code: "unknown_session" } });
  });

  test("tool calls go running, then done or error, with their results", async () => {
    const d = await daemon();
    d.llm.reply(
      {
        toolCalls: [
          { name: "bash", args: { command: "sleep 0.2; echo hi" } },
          { name: "read", args: { path: "missing.txt" } },
        ],
      },
      { text: ["all done"] },
    );
    const c = await connected(d);
    const states = record(c);
    // `sleep` is not on Auto's allowlist: bypass, so this test sees the tool states only.
    const id = await c.create({ cwd: home.project, inPlace: true, prompt: "run tools", permissionMode: "bypass" });
    await c.open(id);
    const s = await waitFor(c, sessionDone(id), "done");

    const calls = Object.values(s.transcript!.toolCalls);
    expect(calls).toHaveLength(2);
    const bash = calls.find((x) => x.name === "bash")!;
    const read = calls.find((x) => x.name === "read")!;
    expect(bash).toMatchObject({ status: "done", args: { command: "sleep 0.2; echo hi" } });
    expect(bash.result).toContain("hi");
    expect(read.status).toBe("error");
    expect(read.result).toBeTruthy();
    // The bash call was seen running before it finished.
    const bashStatuses = states.map((x) => x.transcript?.toolCalls[bash.key]?.status).filter(Boolean);
    expect(bashStatuses[0]).toBe("running");
    expect(bashStatuses.at(-1)).toBe("done");
    expect(s.transcript!.messages.map((m) => m.role)).toEqual(["user", "assistant", "toolResult", "toolResult", "assistant"]);
  });

  test("tool call state is rebuilt from a snapshot", async () => {
    const d = await daemon();
    d.llm.reply({ toolCalls: [{ name: "write", args: { path: "a.txt", content: "A" } }] }, { text: ["ok"] });
    const a = await connected(d);
    const id = await a.create({ cwd: home.project, inPlace: true, prompt: "write" });
    await waitFor(a, sessionDone(id));
    expect(await readFile(join(home.project, "a.txt"), "utf8")).toBe("A");

    const b = await connected(d);
    await b.open(id);
    expect(Object.values(b.getState().transcript!.toolCalls)).toMatchObject([
      { name: "write", args: { path: "a.txt", content: "A" }, status: "done" },
    ]);
  });

  test("abort stops a run; a failing prompt lands in errors", async () => {
    const d = await daemon();
    d.llm.reply({ hang: true });
    const c = await connected(d);
    const id = await c.create({ cwd: home.project, inPlace: true, prompt: "hang" });
    await d.llm.waitForCall(1);
    c.abort(id);
    await waitFor(c, (s) => s.sessions.some((x) => x.id === id && x.status === "stopped"), "stopped");

    c.prompt(id, "   ");
    let s = await waitFor(c, (s) => s.errors.length === 1, "error");
    expect(s.errors[0]).toMatchObject({ error: { code: "text_required" }, command: "prompt", sessionId: id });

    c.abort("missing");
    s = await waitFor(c, (s) => s.errors.length === 2, "second error");
    expect(s.errors[1]).toMatchObject({ error: { code: "unknown_session" }, command: "abort", sessionId: "missing" });
  });

  test("create errors reject with the daemon code", async () => {
    const d = await daemon();
    const c = await connected(d);
    const err = await rejection(c.create({ cwd: "  ", prompt: "x" }));
    expect(err.error).toEqual({ code: "cwd_required" });
    expect(c.getState().errors).toEqual([]);
  });

  test("delete removes the session and closes its transcript", async () => {
    const d = await daemon();
    const c = await connected(d);
    const id = await c.create({ cwd: home.project, inPlace: true, prompt: "x" });
    await waitFor(c, sessionDone(id));
    await c.open(id);
    await c.delete(id);
    expect(c.getState().sessions).toEqual([]);
    expect(c.getState().transcript).toBeNull();
    const err = await rejection(c.delete(id));
    expect(err.error).toEqual({ code: "unknown_session", params: { id } });
  });

  test("a reply with an LLM error keeps the session error and the message error as codes", async () => {
    const d = await daemon();
    d.llm.reply({ error: "model exploded" });
    const c = await connected(d);
    const id = await c.create({ cwd: home.project, inPlace: true, prompt: "x" });
    await c.open(id);
    const s = await waitFor(c, (s) => s.sessions.some((x) => x.id === id && x.status === "error"), "error");
    expect(s.sessions[0]!.error).toEqual({ code: "llm_error", detail: "model exploded" });
    const reply = s.transcript!.messages.find((m) => m.role === "assistant");
    expect(reply).toMatchObject({ error: { code: "llm_error" } });
  });
});

describe("reconnect", () => {
  test("after the daemon restarts, init and the open transcript are restored", async () => {
    const first = await daemon();
    const port = first.port;
    first.llm.reply({ text: ["before"] });
    // Manual retries only, so the test decides when the client comes back.
    const c = await connected(first, { backoff: { initialMs: 60_000 } });
    const id = await c.create({ cwd: home.project, inPlace: true, prompt: "one" });
    await c.open(id);
    await waitFor(c, sessionDone(id));

    await first.stop();
    let s = await waitFor(c, (s) => s.connection.status === "reconnecting", "reconnecting");
    // The old transcript stays visible, marked as waiting for fresh data.
    expect(s.transcript).toMatchObject({ sessionId: id, status: "loading" });
    expect(s.transcript!.messages).toHaveLength(2);

    // While the client is away, the restarted daemon moves the session on and gets a new one.
    const second = await daemon(port);
    second.llm.reply({ text: ["after"] }, { text: ["other"] });
    const other = await connected(second);
    other.prompt(id, "two");
    const otherId = await other.create({ cwd: home.project, inPlace: true, prompt: "new" });
    await waitFor(other, (s) => sessionDone(id)(s) && sessionDone(otherId)(s), "both done");

    c.reconnectNow();
    s = await waitFor(c, (s) => s.connection.status === "connected" && s.transcript?.status === "ready", "restored");
    expect(s.sessions.map((x) => x.id).sort()).toEqual([id, otherId].sort());
    expect(s.transcript!.messages).toMatchObject([
      { role: "user", text: "one" },
      { role: "assistant", text: "before" },
      { role: "user", text: "two" },
      { role: "assistant", text: "after" },
    ]);

    // Live again: events reach the restored transcript.
    second.llm.reply({ text: ["live"] });
    c.prompt(id, "three");
    s = await waitFor(c, (s) => s.transcript!.messages.length === 6, "live message");
    expect(s.transcript!.messages[5]).toMatchObject({ role: "assistant", text: "live" });
  });

  test("a dropped connection reconnects on its own and the state follows", async () => {
    const first = await daemon();
    const port = first.port;
    const c = await connected(first, { backoff: { initialMs: 20, maxMs: 50 } });
    const id = await c.create({ cwd: home.project, inPlace: true, prompt: "x" });
    await c.open(id);
    await waitFor(c, sessionDone(id));

    await first.stop();
    await waitFor(c, (s) => s.connection.status === "reconnecting", "reconnecting");
    await daemon(port);
    const s = await waitFor(c, (s) => s.connection.status === "connected" && s.transcript?.status === "ready", "back");
    expect(s.transcript!.messages).toHaveLength(2);
    expect(s.sessions.map((x) => x.id)).toEqual([id]);
  });

  test("an open session deleted while away ends as unknown_session after reconnect", async () => {
    const first = await daemon();
    const port = first.port;
    const c = await connected(first, { backoff: { initialMs: 60_000 } });
    const id = await c.create({ cwd: home.project, inPlace: true, prompt: "x" });
    await c.open(id);
    await waitFor(c, sessionDone(id));
    await first.stop();
    await waitFor(c, (s) => s.connection.status === "reconnecting");

    const second = await daemon(port);
    const other = await connected(second);
    await other.delete(id);

    c.reconnectNow();
    const s = await waitFor(c, (s) => s.transcript?.status === "error", "transcript error");
    expect(s.sessions).toEqual([]);
    expect(s.transcript!.error).toEqual({ code: "unknown_session", params: { id } });
  });
});

describe("rename", () => {
  test("rename resolves once every client has the new title, as the daemon normalizes it", async () => {
    const d = await daemon();
    const a = await connected(d);
    const b = await connected(d);
    const id = await a.create({ cwd: home.project, inPlace: true, prompt: "first prompt" });
    await waitFor(a, sessionDone(id));

    await a.rename(id, "  New\nname  ");
    expect(a.getState().sessions.find((s) => s.id === id)?.title).toBe("New name");
    await waitFor(b, (s) => s.sessions.some((x) => x.id === id && x.title === "New name"), "title on b");
    // Same title again: the daemon sends no session event, the call still resolves.
    await a.rename(id, "New name");
    expect(a.getState().errors).toEqual([]);
  });

  test("rename errors reject with codes", async () => {
    const d = await daemon();
    const c = await connected(d);
    const id = await c.create({ cwd: home.project, inPlace: true, prompt: "x" });
    await waitFor(c, sessionDone(id));
    let err = await rejection(c.rename(id, " \n "));
    expect(err.command).toBe("rename");
    expect(err.error).toEqual({ code: "title_required" });
    err = await rejection(c.rename("missing", "t"));
    expect(err.error).toEqual({ code: "unknown_session", params: { id: "missing" } });
    expect(c.getState().errors).toEqual([]);
  });

  test("reportError puts an awaited rejection into errors, with its command and session", async () => {
    const d = await daemon();
    const c = await connected(d);
    const err = await rejection(c.rename("missing", "t"));
    expect(c.getState().errors).toEqual([]);
    expect(c.reportError(err, "missing")).toBe(true);
    expect(c.getState().errors).toMatchObject([{ error: { code: "unknown_session", params: { id: "missing" } }, command: "rename", sessionId: "missing" }]);
    // Anything but a CommandError is not recorded.
    expect(c.reportError(new Error("x"))).toBe(false);
    expect(c.reportError("x")).toBe(false);
    expect(c.getState().errors).toHaveLength(1);
    // Without a connection: not_connected of delete, without a session id.
    c.stop();
    const offline = await rejection(c.delete("s1"));
    c.reportError(offline);
    expect(c.getState().errors.at(-1)).toMatchObject({ error: { code: "not_connected" }, command: "delete" });
    expect(c.getState().errors.at(-1)).not.toHaveProperty("sessionId");
  });

  test("a save that fails after the new title went out lands in errors as rename", async () => {
    const d = await daemon();
    const c = await connected(d);
    const id = await c.create({ cwd: home.project, inPlace: true, prompt: "x" });
    await waitFor(c, sessionDone(id));
    // A failing store, independent of file permissions (and of running as root).
    const save = home.store.save.bind(home.store);
    home.store.save = async () => {
      throw new Error("disk full");
    };
    try {
      await c.rename(id, "Unsaved");
      const s = await waitFor(c, (s) => s.errors.length === 1, "save_failed");
      expect(s.errors[0]).toMatchObject({ error: { code: "save_failed", params: { id } }, command: "rename", sessionId: id });
      expect(s.sessions.find((x) => x.id === id)?.title).toBe("Unsaved");
      expect(s.errors[0]!.error.detail).toContain("disk full");
    } finally {
      home.store.save = save;
    }
  });
});

describe("model server", () => {
  let fake: FakeModelsServer | undefined;
  afterEach(async () => {
    await fake?.stop();
    fake = undefined;
  });

  const llamaModels = () => [
    { id: "big", context_length: 8192, status: { value: "loaded" } },
    { id: "small", context_length: 2048, status: { value: "unloaded" } },
  ];

  test("init carries llmOnline and the loaded flags; refreshModels picks up a new list", async () => {
    fake = startFakeModelsServer(llamaModels());
    const d = await daemon(0, { llmUrl: fake.url, modelPollMs: 60_000 });
    const c = await connected(d);
    expect(c.getState().models).toEqual({
      loaded: true,
      models: [
        { id: "big", contextWindow: 8192, contextKnown: true, loaded: true },
        { id: "small", contextWindow: 2048, contextKnown: true, loaded: false },
      ],
      defaultModel: "big",
      llmUrl: fake.url,
      llmOnline: true,
    });

    fake.models = [{ id: "small", context_length: 2048, status: { value: "loaded" } }];
    await c.refreshModels();
    expect(c.getState().models).toMatchObject({
      models: [{ id: "small", contextWindow: 2048, loaded: true }],
      defaultModel: "small",
      llmOnline: true,
      llmUrl: fake.url,
    });
  });

  test("the server going down and up reaches every client as llmOnline", async () => {
    fake = startFakeModelsServer(llamaModels());
    const d = await daemon(0, { llmUrl: fake.url, modelPollMs: 20 });
    const a = await connected(d);
    const b = await connected(d);

    await fake.down();
    for (const c of [a, b]) {
      const s = await waitFor(c, (s) => !s.models.llmOnline, "offline");
      expect(s.models.models).toEqual([]);
    }
    fake.up();
    for (const c of [a, b]) {
      const s = await waitFor(c, (s) => s.models.llmOnline, "online again");
      expect(s.models.models.map((m) => m.id)).toEqual(["big", "small"]);
    }
  });

  test("refreshModels without a connection rejects", async () => {
    const d = await daemon();
    const c = client(d);
    expect((await rejection(c.refreshModels())).error).toEqual({ code: "not_connected" });
    expect((await rejection(c.rename("s", "t"))).error).toEqual({ code: "not_connected" });
  });
});
