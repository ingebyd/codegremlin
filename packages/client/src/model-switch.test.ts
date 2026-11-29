// DaemonClient's `setModel` against a real daemon (POLISH-085): the session's model in the state, the change
// in the open transcript, a change during a turn, an error.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { deferred } from "@code-gremlin/daemon/src/testing/fake-llm.ts";
import { CommandError, DaemonClient } from "./client.ts";
import type { ClientState } from "./types.ts";
import { MODELS, TEST_TOKEN, makeHome, startDaemon, waitFor, type TestDaemon, type TestHome } from "./testing/daemon.ts";

let home: TestHome;
let d: TestDaemon;
let c: DaemonClient;
let savedGremlinHome: string | undefined;

beforeEach(async () => {
  home = await makeHome();
  savedGremlinHome = process.env.GREMLIN_HOME;
  process.env.GREMLIN_HOME = home.home;
  d = await startDaemon(home, 0, undefined, {
    probeConnection: async () => ({ online: true, models: [...MODELS, { id: "other-model", contextWindow: 8192 }] }),
  });
  c = new DaemonClient({ port: d.port, token: TEST_TOKEN, backoff: { initialMs: 20, maxMs: 200 } });
  c.start();
  await waitFor(c, (s) => s.connection.status === "connected", "connected");
});

afterEach(async () => {
  c.stop();
  await d.stop();
  if (savedGremlinHome === undefined) delete process.env.GREMLIN_HOME;
  else process.env.GREMLIN_HOME = savedGremlinHome;
  await home.dispose();
});

const done = (id: string) => (s: ClientState) => s.sessions.find((x) => x.id === id)?.status === "done";
const sessionOf = (id: string) => c.getState().sessions.find((x) => x.id === id);

async function rejection(p: Promise<unknown>): Promise<CommandError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof CommandError) return e;
    throw e;
  }
  throw new Error("expected a rejection");
}

describe("setModel (POLISH-085)", () => {
  test("between turns: the session's model changes and the open transcript gets the change", async () => {
    const id = await c.create({ cwd: home.project, prompt: "hi", inPlace: true, model: "fake-model" });
    await waitFor(c, done(id), "done");
    await c.open(id);
    expect(await c.setModel(id, { connectionId: "local", modelId: "other-model" })).toEqual({ model: { connectionId: "local", modelId: "other-model" }, pending: false });
    await waitFor(c, (s) => sessionOf(id)?.model.modelId === "other-model", "model in the state");
    const s = await waitFor(c, (st) => st.transcript?.messages.some((m) => m.role === "modelChange") === true, "transcript entry");
    expect(s.transcript!.messages.at(-1)).toEqual({
      role: "modelChange",
      from: { connectionId: "local", modelId: "fake-model" },
      to: { connectionId: "local", modelId: "other-model" },
      timestamp: expect.any(Number),
    });
    // A new open has it too.
    await c.open(id);
    expect(c.getState().transcript!.messages.map((m) => m.role)).toEqual(["user", "assistant", "modelChange"]);
  });

  test("during a turn: pending until the turn ends", async () => {
    const gate = deferred();
    d.llm.reply({ gate: gate.promise, text: ["slow"] });
    const id = await c.create({ cwd: home.project, prompt: "hi", inPlace: true, model: "fake-model" });
    await waitFor(c, (s) => sessionOf(id)?.status === "running", "running");
    expect(await c.setModel(id, { connectionId: "local", modelId: "other-model" })).toEqual({ model: { connectionId: "local", modelId: "fake-model" }, pending: true });
    await waitFor(c, (s) => sessionOf(id)?.pendingModel?.modelId === "other-model", "pending in the state");
    gate.resolve();
    await waitFor(c, (s) => done(id)(s) && sessionOf(id)?.model.modelId === "other-model" && sessionOf(id)?.pendingModel === undefined, "applied");
  });

  test("a model the server does not list is refused with its code", async () => {
    const id = await c.create({ cwd: home.project, prompt: "hi", inPlace: true, model: "fake-model" });
    await waitFor(c, done(id), "done");
    const err = await rejection(c.setModel(id, { connectionId: "local", modelId: "missing" }));
    expect(err.command).toBe("setModel");
    expect(err.error).toEqual({ code: "model_not_found", params: { connectionId: "local", modelId: "missing" } });
    expect(sessionOf(id)!.model.modelId).toBe("fake-model");
  });
});
