// DaemonClient and loads on a pick (CONN-120) against a real daemon with a fake LM Studio: `autoloadModel`,
// `modelLoads` from the events and from `init`, a failure with its reason.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ConnectionRegistry } from "@code-gremlin/daemon/src/connection-registry.ts";
import { MemoryKeyStore } from "@code-gremlin/daemon/src/keystore.ts";
import { scanModels } from "@code-gremlin/daemon/src/model-scan.ts";
import { DaemonClient, modelLoadKey } from "./client.ts";
import { TEST_TOKEN, lmModel, makeHome, startDaemon, startFakeServer, waitFor, type FakeServer, type TestDaemon, type TestHome } from "./testing/daemon.ts";

let home: TestHome | undefined;
let d: TestDaemon | undefined;
let lm: FakeServer | undefined;
const clients: DaemonClient[] = [];

afterEach(async () => {
  for (const c of clients.splice(0)) c.stop();
  await d?.stop();
  await lm?.stop();
  await home?.dispose();
  d = home = lm = undefined;
});

async function connect() {
  home = await makeHome();
  lm = startFakeServer("lmstudio", { lmModels: [lmModel("qwen"), lmModel("gemma")] });
  const path = join(home.home, "config.json");
  await mkdir(home.home, { recursive: true });
  await writeFile(path, JSON.stringify({ connections: [{ id: "lm", type: "lmstudio", url: lm.url }] }));
  const { registry } = await ConnectionRegistry.load({ path, keys: new MemoryKeyStore(), llmUrl: lm.url });
  d = await startDaemon(home, 0, undefined, {
    connections: registry,
    probeConnection: async (c) => scanModels(c, undefined, { timeoutMs: 500, installed: () => false }),
  });
  const client = async () => {
    const c = new DaemonClient({ port: d!.port, token: TEST_TOKEN, backoff: { initialMs: 20, maxMs: 200 } });
    clients.push(c);
    c.start();
    await waitFor(c, (s) => s.connection.status === "connected", "connected");
    return c;
  };
  return { client };
}

const QWEN = modelLoadKey("lm", "qwen");

describe("loads on a pick (CONN-120)", () => {
  test("autoloadModel: the load shows in modelLoads while it runs, also to a client that connects meanwhile, then goes", async () => {
    const { client } = await connect();
    const a = await client();
    lm!.loadDelayMs = 300;
    a.autoloadModel({ connectionId: "lm", modelId: "qwen" });
    const s = await waitFor(a, (st) => st.modelLoads[QWEN]?.status === "loading", "loading");
    // With its start time (CONN-140, protocol 32), the same from the event and from `init`.
    expect(s.modelLoads[QWEN]).toEqual({ connectionId: "lm", modelId: "qwen", status: "loading", since: expect.any(Number) });
    const b = await client();
    expect(b.getState().modelLoads[QWEN]).toEqual(s.modelLoads[QWEN]!);
    await waitFor(a, (st) => st.modelLoads[QWEN] === undefined, "load over");
    await waitFor(b, (st) => st.modelLoads[QWEN] === undefined, "load over (b)");
    expect(lm!.lmModels[0]!.loaded_instances).toHaveLength(1);
  });

  test("a failed load stays with its reason until the model is picked again", async () => {
    const { client } = await connect();
    const a = await client();
    lm!.failLoad = { status: 500, message: "out of memory" };
    a.autoloadModel({ connectionId: "lm", modelId: "qwen" });
    const s = await waitFor(a, (st) => st.modelLoads[QWEN]?.status === "failed", "failed");
    expect(s.modelLoads[QWEN]!.error).toMatchObject({ code: "model_load_failed", detail: "out of memory" });
    a.autoloadModel({ connectionId: "lm", modelId: "qwen" });
    await waitFor(a, (st) => st.modelLoads[QWEN] === undefined, "loaded on the second pick");
  });
});
