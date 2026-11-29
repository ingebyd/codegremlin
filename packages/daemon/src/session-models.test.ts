// Session model hooks (CONN-035, CONN-042): context sizes from scans reach the session's model.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConnectionRegistry } from "./connection-registry.ts";
import { MemoryKeyStore } from "./keystore.ts";
import type { ModelsProbe } from "./models.ts";
import { sessionModelHooks } from "./session-models.ts";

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
