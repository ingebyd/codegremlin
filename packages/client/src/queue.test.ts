// DaemonClient sees why a session waits in the queue (SPEC 4.4, CHIP-024), against a real daemon.
import { afterEach, describe, expect, test } from "bun:test";
import { DaemonClient } from "./client.ts";
import type { ClientState, QueueReason } from "./types.ts";
import {
  TEST_TOKEN,
  deferred,
  makeHome,
  startDaemon,
  startFakeModelsServer,
  waitFor,
  type FakeModelsServer,
  type TestDaemon,
  type TestHome,
} from "./testing/daemon.ts";

let home: TestHome | undefined;
let d: TestDaemon | undefined;
let c: DaemonClient | undefined;
let models: FakeModelsServer | undefined;

afterEach(async () => {
  c?.stop();
  await d?.stop();
  await models?.stop();
  await home?.dispose();
  c = d = models = home = undefined;
});

async function connect(opts: { llmUrl?: string; modelPollMs?: number } = {}) {
  home = await makeHome();
  d = await startDaemon(home, 0, undefined, opts);
  c = new DaemonClient({ port: d.port, token: TEST_TOKEN, backoff: { initialMs: 20, maxMs: 200 } });
  c.start();
  await waitFor(c, (s) => s.connection.status === "connected", "connected");
  return { d, c, home };
}

const session = (s: ClientState, id: string) => s.sessions.find((x) => x.id === id);

describe("queue reasons in the client state", () => {
  test("a session over the connection's limit is queued with connection_busy, then runs", async () => {
    const { d, c, home } = await connect();
    const gate = deferred();
    d.llm.reply({ gate: gate.promise }, { gate: gate.promise });
    const a = await c.create({ cwd: home.project, prompt: "a", inPlace: true });
    const b = await c.create({ cwd: home.project, prompt: "b", inPlace: true });
    const third = await c.create({ cwd: home.project, prompt: "c", inPlace: true });
    const busy: QueueReason = { code: "connection_busy", params: { connectionId: "local", connection: "llm.test", limit: 2 } };
    const s = await waitFor(c, (st) => session(st, third)?.queueReason?.code === "connection_busy", "third waits");
    expect(session(s, third)).toMatchObject({ status: "queued", queueReason: busy });
    gate.resolve();
    const end = await waitFor(c, (st) => [a, b, third].every((id) => session(st, id)?.status === "done"), "all done");
    expect(session(end, third)?.queueReason).toBeUndefined();
  });

  test("a session whose model server is down waits with connection_offline and continues when it is back", async () => {
    models = startFakeModelsServer([{ id: "fake-model" }]);
    const { d, c, home } = await connect({ llmUrl: models.url, modelPollMs: 20 });
    // The turn starts first, then the server goes down under it.
    const gate = deferred();
    d.llm.reply({ gate: gate.promise, error: "fetch failed: ECONNREFUSED" }, { text: ["back again"] });
    const id = await c.create({ cwd: home.project, prompt: "work", inPlace: true, model: "fake-model" });
    await d.llm.waitForCall(1);
    await models.down();
    gate.resolve();
    const s = await waitFor(c, (st) => session(st, id)?.queueReason?.code === "connection_offline", "waits for the server");
    expect(session(s, id)).toMatchObject({
      status: "queued",
      queueReason: { code: "connection_offline", params: { connectionId: "local", connection: new URL(models.url).host } },
    });
    expect(s.models.llmOnline).toBe(false);
    models.up();
    const end = await waitFor(c, (st) => session(st, id)?.status === "done", "continues");
    expect(session(end, id)).toMatchObject({ recap: "back again" });
    expect(session(end, id)?.queueReason).toBeUndefined();
  });
});
