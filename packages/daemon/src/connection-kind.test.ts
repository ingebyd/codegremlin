// Local or cloud set in an OpenAI-compatible connection (POLISH-066): the flag is stored and read back,
// entries without it behave as before, and a server made local gets the local rules (no cloud cache
// parameters, no usage in streaming unless LM Studio or llama.app, the local run limit).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConnectionRegistry } from "./connection-registry.ts";
import { applyInput, connectionInfo, connectionLimit, kindOf, type ConnectionConfig } from "./connections.ts";
import { DaemonError } from "./errors.ts";
import { MemoryKeyStore } from "./keystore.ts";
import { ProfileRegistry, profileDefaults, profiledModel } from "./profiles.ts";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "gremlin-kind-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const LAN = "http://192.168.1.5:8080/v1";
const LLM = "http://127.0.0.1:9931/v1";

async function failure(op: Promise<unknown> | (() => unknown)): Promise<{ code: string; params?: unknown }> {
  try {
    await (typeof op === "function" ? op() : op);
  } catch (err) {
    if (err instanceof DaemonError) return { code: err.code, ...(err.params ? { params: err.params } : {}) };
    throw err;
  }
  throw new Error("did not fail");
}

async function load(body?: unknown, llmUrl = LLM) {
  const path = join(dir, "config.json");
  if (body !== undefined) await writeFile(path, JSON.stringify(body));
  const keys = new MemoryKeyStore();
  const { registry } = await ConnectionRegistry.load({ path, keys, llmUrl });
  return { registry, path, keys };
}
const fileOf = async (path: string) => (JSON.parse(await readFile(path, "utf8")) as { connections: Record<string, unknown>[] }).connections;

describe("kind of an OpenAI-compatible connection (POLISH-066)", () => {
  test("applyInput sets it, null clears it, and only an OpenAI-compatible server takes it", async () => {
    const lan = applyInput({ id: "lan" }, { type: "openai-compatible", url: LAN, kind: "local" });
    expect(lan).toEqual({ id: "lan", type: "openai-compatible", url: LAN, kind: "local" });
    expect(kindOf(lan)).toBe("local");
    expect(applyInput(lan, { kind: "cloud" }).kind).toBe("cloud");
    expect(applyInput(lan, { kind: null })).toEqual({ id: "lan", type: "openai-compatible", url: LAN });
    expect(kindOf(applyInput(lan, { kind: null }))).toBe("local");
    // Loopback made cloud (a tunnel to a provider): cloud rules.
    expect(kindOf(applyInput({ id: "t" }, { type: "openai-compatible", url: "http://127.0.0.1:8080/v1", kind: "cloud" }))).toBe("cloud");
    expect(await failure(() => applyInput(lan, { kind: "gpu" as never }))).toEqual({ code: "connection_invalid", params: { field: "kind" } });
    expect(await failure(() => applyInput({ id: "c" }, { type: "anthropic", kind: "local" }))).toEqual({
      code: "connection_invalid",
      params: { field: "kind", type: "anthropic" },
    });
    expect(await failure(() => applyInput({ id: "l" }, { type: "lmstudio", url: "http://127.0.0.1:1234/v1", kind: "cloud" }))).toMatchObject({
      params: { field: "kind", type: "lmstudio" },
    });
  });

  test("a new URL or type drops the old kind; one asked for with it stays", () => {
    const lan: ConnectionConfig = { id: "lan", type: "openai-compatible", url: LAN, kind: "local" };
    expect(applyInput(lan, { url: "http://192.168.1.6:8080/v1" })).not.toHaveProperty("kind");
    expect(applyInput(lan, { url: "http://192.168.1.6:8080/v1", kind: "local" }).kind).toBe("local");
    // The same URL (with a slash) is no change of server.
    expect(applyInput(lan, { url: `${LAN}/` }).kind).toBe("local");
    expect(applyInput(lan, { name: "Box" }).kind).toBe("local");
    expect(applyInput(lan, { type: "lmstudio" })).not.toHaveProperty("kind");
    // The same type sent again (a client that sends every field) is no change of type.
    expect(applyInput(lan, { type: "openai-compatible", name: "Box" }).kind).toBe("local");
  });

  test("the wire form shows the kind in effect and the one set (ownKind)", () => {
    expect(connectionInfo({ id: "lan", type: "openai-compatible", url: LAN, kind: "local" })).toMatchObject({ kind: "local", ownKind: "local", limit: 2 });
    const byAddress = connectionInfo({ id: "lan", type: "openai-compatible", url: LAN });
    expect(byAddress).toMatchObject({ kind: "local", limit: 2 });
    expect(byAddress).not.toHaveProperty("ownKind");
  });

  test("stored in config.json and read back after a restart", async () => {
    const { registry, path, keys } = await load({ theme: "dark" });
    const info = await registry.add("lan", { type: "openai-compatible", url: LAN, kind: "local" });
    expect(info).toMatchObject({ id: "lan", kind: "local", ownKind: "local", limit: 2, hasKey: false });
    expect((await fileOf(path)).find((c) => c.id === "lan")).toEqual({ id: "lan", type: "openai-compatible", url: LAN, kind: "local" });

    const again = await ConnectionRegistry.load({ path, keys, llmUrl: LLM });
    expect(again.registry.get("lan")).toEqual({ id: "lan", type: "openai-compatible", url: LAN, kind: "local" });
    expect(again.registry.kindOf("lan")).toBe("local");
    expect(again.registry.infoOf("lan")).toMatchObject({ kind: "local", ownKind: "local" });

    // Back to the address: the field leaves the file.
    await again.registry.update("lan", { kind: null });
    expect((await fileOf(path)).find((c) => c.id === "lan")).toEqual({ id: "lan", type: "openai-compatible", url: LAN });
    expect(again.registry.kindOf("lan")).toBe("local");
  });

  test("entries without the flag: by type and address, a private one is local (CONN-252)", async () => {
    const { registry } = await load({
      connections: [
        { id: "local", type: "llama.app", url: LLM },
        { id: "lan", type: "openai-compatible", url: LAN },
        { id: "box", type: "openai-compatible", url: "http://localhost:8080/v1" },
        { id: "lm-lan", type: "lmstudio", url: "http://192.168.1.7:1234/v1" },
      ],
    });
    expect(registry.all().map((c) => [c.id, kindOf(c), connectionLimit(c)])).toEqual([
      ["local", "local", 2],
      ["lan", "local", 2],
      ["box", "local", 2],
      ["lm-lan", "local", 2],
    ]);
    for (const id of ["local", "lan", "box", "lm-lan"]) expect(registry.infoOf(id)).not.toHaveProperty("ownKind");
  });

  test("the implicit `local` on a LAN URL can be made cloud and stays so through later changes", async () => {
    const { registry, path } = await load({ connections: [{ id: "local", type: "openai-compatible" }] }, LAN);
    expect(registry.infoOf("local")).toMatchObject({ kind: "local", ownKind: "local" });
    await registry.update("local", { kind: "cloud" });
    expect(registry.kindOf("local")).toBe("cloud");
    expect((await fileOf(path))[0]).toEqual({ id: "local", type: "openai-compatible", kind: "cloud" });
    await registry.update("local", { maxConcurrent: 3 });
    expect(registry.kindOf("local")).toBe("cloud");
  });
});

describe("a LAN server made local gets the local rules", () => {
  const lan: ConnectionConfig = { id: "lan", type: "openai-compatible", url: LAN, kind: "cloud" };
  const local: ConnectionConfig = { ...lan, kind: "local" };

  test("without a kind a private address gives the same as a chosen `local` (CONN-252)", () => {
    const { kind: _, ...byAddress } = lan;
    for (const format of ["chat", "responses", "messages"] as const) {
      expect(profiledModel({ ...byAddress, format }, "qwen", undefined)).toEqual(profiledModel({ ...local, format }, "qwen", undefined));
    }
    expect(connectionLimit(byAddress)).toBe(2);
  });

  test("no cloud cache parameters and no usage in streaming, in every format", () => {
    for (const format of ["chat", "responses", "messages"] as const) {
      const cloud = profiledModel({ ...lan, format }, "qwen", undefined);
      const mine = profiledModel({ ...local, format }, "qwen", undefined);
      expect(cloud.run.cacheRetention).toBe("short");
      // Local: the session key stays where LM Studio caches by it (Responses), nothing else.
      expect(mine.run.cacheRetention).toBe(format === "messages" ? "none" : "short");
      if (format === "chat") {
        expect(cloud.model.compat).toMatchObject({ supportsUsageInStreaming: true });
        expect(mine.model.compat).toMatchObject({ supportsUsageInStreaming: false });
      }
    }
    expect(profileDefaults(lan, "qwen")).toMatchObject({ cacheRetention: "short", format: "chat" });
    expect(profileDefaults(local, "qwen")).toMatchObject({ cacheRetention: "none", format: "chat" });
  });

  test("Claude through a local OpenRouter-like proxy gets no Anthropic markers", () => {
    const router: ConnectionConfig = { id: "or", type: "openai-compatible", url: "https://openrouter.ai/api/v1", kind: "local" };
    const { model, run } = profiledModel(router, "anthropic/claude-sonnet-4.5", undefined);
    expect(model.compat).not.toHaveProperty("cacheControlFormat");
    expect(run.cacheRetention).toBe("short");
  });

  test("the local run limit; its own limit still wins", () => {
    expect(connectionLimit(lan)).toBe(8);
    expect(connectionLimit(local)).toBe(2);
    expect(connectionLimit({ ...local, maxConcurrent: 4 })).toBe(4);
  });

  test("a profile cannot ask a local one for the cloud cache", async () => {
    const { registry } = await load({ connections: [{ ...lan, kind: "local" }] });
    const profiles = ProfileRegistry.inMemory(registry);
    expect(await failure(profiles.set("lan", "qwen", { cacheRetention: "short" }))).toMatchObject({
      code: "profile_invalid",
      params: { field: "cacheRetention", kind: "local" },
    });
  });
});
