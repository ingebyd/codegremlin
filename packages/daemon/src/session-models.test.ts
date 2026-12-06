// Session model hooks (CONN-035, CONN-042): context sizes from scans reach the session's model.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConnectionRegistry } from "./connection-registry.ts";
import { MemoryKeyStore } from "./keystore.ts";
import { scanModels } from "./model-scan.ts";
import type { ModelsProbe } from "./models.ts";
import { ProfileRegistry } from "./profiles.ts";
import { sessionModelHooks } from "./session-models.ts";
import { lmModel, startFakeServer, type FakeServer } from "./testing/fake-servers.ts";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "gremlin-session-models-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

test("a scan of a connection whose URL changed meanwhile does not set the context size", async () => {
  const path = join(dir, "config.json");
  await writeFile(path, JSON.stringify({ connections: [{ id: "lm", type: "lmstudio", url: "http://127.0.0.1:1111/v1" }] }));
  const { registry } = await ConnectionRegistry.load({ path, keys: new MemoryKeyStore(), llmUrl: "http://127.0.0.1:9931/v1" });
  const pending: { url: string; resolve: (p: ModelsProbe) => void }[] = [];
  const hooks = sessionModelHooks(registry, {
    probe: (c) => new Promise<ModelsProbe>((resolve) => pending.push({ url: c.url!, resolve })),
  });
  const oldScan = hooks.probeConnection(registry.get("lm")!);
  await registry.update("lm", { url: "http://127.0.0.1:2222/v1" });
  const newScan = hooks.probeConnection(registry.get("lm")!);
  while (pending.length < 2) await Bun.sleep(1);
  // The new server answers first, the old one late.
  pending[1]!.resolve({ online: true, models: [{ id: "m", contextWindow: 65536 }] });
  await newScan;
  pending[0]!.resolve({ online: true, models: [{ id: "m", contextWindow: 4096 }] });
  await oldScan;
  expect((await hooks.prepareRun("lm", "m")).model.contextWindow).toBe(65536);
  expect(hooks.profileDefaults("lm", "m").contextWindow).toBe(65536);
});

test("a model its server says sees images takes images (BRW-157); others stay text-only", async () => {
  const path = join(dir, "config.json");
  await writeFile(path, JSON.stringify({ connections: [{ id: "lm", type: "lmstudio", url: "http://127.0.0.1:1111/v1" }] }));
  const { registry } = await ConnectionRegistry.load({ path, keys: new MemoryKeyStore(), llmUrl: "http://127.0.0.1:9931/v1" });
  let vision = true;
  const hooks = sessionModelHooks(registry, {
    probe: async () => ({ online: true, models: [{ id: "eye", contextWindow: 8192, capabilities: { vision } }, { id: "plain", contextWindow: 8192 }] }),
  });
  expect(hooks.modelFactory("eye", "lm").input).toEqual(["text"]);
  await hooks.probeConnection(registry.get("lm")!);
  expect(hooks.modelFactory("eye", "lm").input).toEqual(["text", "image"]);
  expect((await hooks.prepareRun("lm", "eye")).model.input).toEqual(["text", "image"]);
  expect(hooks.modelFactory("plain", "lm").input).toEqual(["text"]);
  vision = false;
  await hooks.probeConnection(registry.get("lm")!);
  expect(hooks.modelFactory("eye", "lm").input).toEqual(["text"]);
});

test("vision holds only for the server the scan saw: a repointed connection is text-only until a scan says otherwise", async () => {
  const path = join(dir, "config.json");
  await writeFile(path, JSON.stringify({ connections: [{ id: "lm", type: "lmstudio", url: "http://127.0.0.1:1111/v1" }] }));
  const { registry } = await ConnectionRegistry.load({ path, keys: new MemoryKeyStore(), llmUrl: "http://127.0.0.1:9931/v1" });
  const hooks = sessionModelHooks(registry, { probe: async () => ({ online: true, models: [{ id: "eye", contextWindow: 8192, capabilities: { vision: true } }] }) });
  await hooks.probeConnection(registry.get("lm")!);
  expect(hooks.modelFactory("eye", "lm").input).toEqual(["text", "image"]);
  await registry.update("lm", { url: "http://127.0.0.1:2222/v1" });
  expect(hooks.modelFactory("eye", "lm").input).toEqual(["text"]);
  expect((await hooks.prepareRun("lm", "eye")).model.input).toEqual(["text"]);
});

test("a session's window is what each local server gives requests now; a profile's contextWindow wins (CONN-178)", async () => {
  const fakes: FakeServer[] = [];
  try {
    const lm = startFakeServer("lmstudio", {
      lmModels: [
        // Loaded with 16k although the model takes 256k.
        { ...lmModel("qwen"), loaded_instances: [{ id: "qwen", config: { context_length: 16384 } }] },
        lmModel("gpt-oss"),
      ],
    });
    const app = startFakeServer("llama.app", {
      models: [{ id: "gemma", status: { value: "loaded", args: ["--ctx-size", "65536", "--parallel", "2"] }, context_length: 1048576 }],
    });
    const omlx = startFakeServer("omlx", {
      token: "k",
      omlxModels: [
        { id: "flash", max_model_len: 32768, model_context_length: 1048576, loaded: true },
        { id: "nolimit", model_context_length: 1048576, loaded: false },
      ],
    });
    fakes.push(lm, app, omlx);
    const path = join(dir, "config.json");
    await writeFile(
      path,
      JSON.stringify({
        connections: [
          { id: "lm", type: "lmstudio", url: lm.url },
          { id: "app", type: "llama.app", url: app.url },
          { id: "omlx", type: "omlx", url: omlx.url },
        ],
        profiles: [{ connectionId: "omlx", modelId: "nolimit", contextWindow: 131072 }],
      }),
    );
    const { registry } = await ConnectionRegistry.load({ path, keys: new MemoryKeyStore(), llmUrl: app.url });
    const { registry: profiles } = await ProfileRegistry.load({ path, connections: registry });
    const hooks = sessionModelHooks(registry, {
      probe: (c) => scanModels(c, c.id === "omlx" ? "k" : undefined, { timeoutMs: 500, installed: () => false }),
      profiles,
    });
    for (const id of ["lm", "app", "omlx"]) await hooks.probeConnection(registry.get(id)!);
    const window = async (c: string, m: string) => (await hooks.prepareRun(c, m)).model.contextWindow;
    expect(await window("lm", "qwen")).toBe(16384);
    // Not loaded: a guess until a load says (the model takes 256k).
    expect(await window("lm", "gpt-oss")).toBe(32768);
    expect(await window("app", "gemma")).toBe(32768);
    expect(await window("omlx", "flash")).toBe(32768);
    // No limit from the server, a profile of 128k: the profile.
    expect(await window("omlx", "nolimit")).toBe(131072);
    await profiles.set("lm", "qwen", { contextWindow: 8192 });
    expect(await window("lm", "qwen")).toBe(8192);
  } finally {
    for (const f of fakes) await f.stop();
  }
});
