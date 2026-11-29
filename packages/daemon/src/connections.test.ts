import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { updateConfig } from "./config-file.ts";
import { ConnectionRegistry } from "./connection-registry.ts";
import {
  applyInput,
  connectionInfo,
  connectionLimit,
  connectionName,
  defaultFormat,
  formatsOf,
  guessType,
  kindOf,
  loadConnections,
} from "./connections.ts";
import { DaemonError } from "./errors.ts";
import { MemoryKeyStore, checkKey } from "./keystore.ts";
import { PermissionRules } from "./permissions/store.ts";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "gremlin-config-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const write = async (body: string) => {
  const path = join(dir, "config.json");
  await writeFile(path, body);
  return path;
};
const readJson = async (path: string) => JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;

/** The error code (and params) a promise or function fails with. */
async function failure(op: Promise<unknown> | (() => unknown)): Promise<{ code: string; params?: unknown }> {
  try {
    await (typeof op === "function" ? op() : op);
  } catch (err) {
    if (err instanceof DaemonError) return { code: err.code, ...(err.params ? { params: err.params } : {}) };
    throw err;
  }
  throw new Error("did not fail");
}

describe("connection rules (SPEC 4.1, 4.4)", () => {
  test("limits: 2 local, 8 cloud, the connection's own setting first, then the manager's fallback", () => {
    expect(connectionLimit(undefined)).toBe(2);
    expect(connectionLimit({ id: "local" })).toBe(2);
    expect(connectionLimit({ id: "a", kind: "cloud" })).toBe(8);
    expect(connectionLimit({ id: "a", type: "anthropic" })).toBe(8);
    expect(connectionLimit({ id: "a", kind: "cloud" }, 3)).toBe(3);
    expect(connectionLimit({ id: "a", kind: "cloud", maxConcurrent: 5 }, 3)).toBe(5);
    expect(connectionLimit({ id: "a", maxConcurrent: 0 })).toBe(1);
  });

  test("kind: Anthropic and OpenAI are cloud; an OpenAI-compatible server is local only on a loopback host", () => {
    expect(kindOf({ id: "a", type: "openai" })).toBe("cloud");
    expect(kindOf({ id: "a", type: "lmstudio", url: "http://127.0.0.1:1234/v1" })).toBe("local");
    expect(kindOf({ id: "a", type: "openai-compatible", url: "http://localhost:8080/v1" })).toBe("local");
    expect(kindOf({ id: "a", type: "openai-compatible", url: "http://[::1]:8080/v1" })).toBe("local");
    expect(kindOf({ id: "a", type: "openai-compatible", url: "https://openrouter.ai/api/v1" })).toBe("cloud");
    // An entry's own kind (written before M4) wins.
    expect(kindOf({ id: "a", type: "openai-compatible", url: "https://x.test/v1", kind: "local" })).toBe("local");
  });

  test("formats and their defaults by type; the type of an old entry from its port", () => {
    expect(formatsOf("anthropic")).toEqual(["messages"]);
    expect(formatsOf("openai")).toEqual(["responses"]);
    expect(formatsOf("lmstudio")).toEqual(["chat", "responses", "messages"]);
    expect(defaultFormat("llama.app")).toBe("chat");
    expect(defaultFormat("openai-compatible")).toBe("chat");
    expect(defaultFormat("anthropic")).toBe("messages");
    expect(defaultFormat("openai")).toBe("responses");
    expect(guessType("http://127.0.0.1:9931/v1")).toBe("llama.app");
    expect(guessType("http://127.0.0.1:1234/v1")).toBe("lmstudio");
    expect(guessType("http://127.0.0.1:11434/v1")).toBe("openai-compatible");
    expect(guessType(undefined)).toBe("openai-compatible");
  });

  test("display name: its own, else the host of its URL (cloud: the provider's), else the id", () => {
    expect(connectionName("local", { id: "local", name: "llama.app", url: "http://127.0.0.1:9931/v1" })).toBe("llama.app");
    expect(connectionName("local", { id: "local", url: "http://127.0.0.1:9931/v1" })).toBe("127.0.0.1:9931");
    expect(connectionName("c", { id: "c", type: "anthropic" })).toBe("api.anthropic.com");
    expect(connectionName("local", { id: "local", url: "not a url" })).toBe("local");
    expect(connectionName("x", undefined)).toBe("x");
  });

  test("wire form: effective values, never the key itself", () => {
    expect(connectionInfo({ id: "claude", type: "anthropic", keyRef: "claude", name: "Claude" })).toEqual({
      id: "claude",
      type: "anthropic",
      name: "Claude",
      displayName: "Claude",
      url: "https://api.anthropic.com",
      format: "messages",
      formats: ["messages"],
      kind: "cloud",
      limit: 8,
      hasKey: true,
    });
    expect(connectionInfo({ id: "lm", type: "lmstudio", url: "http://127.0.0.1:1234/v1", format: "responses", maxConcurrent: 1 })).toMatchObject({
      format: "responses",
      maxConcurrent: 1,
      limit: 1,
      hasKey: false,
    });
  });

  test("applyInput checks every field and clears optional ones with null or blank", async () => {
    const lm = applyInput({ id: "lm" }, { type: "lmstudio", url: " http://127.0.0.1:1234/v1/ ", name: " LM\nStudio ", format: "responses", maxConcurrent: 3 });
    expect(lm).toEqual({ id: "lm", type: "lmstudio", url: "http://127.0.0.1:1234/v1", name: "LM Studio", format: "responses", maxConcurrent: 3 });
    expect(applyInput(lm, { name: "", format: null, maxConcurrent: null })).toEqual({ id: "lm", type: "lmstudio", url: "http://127.0.0.1:1234/v1" });
    // A cloud connection needs no URL; a local one does.
    expect(applyInput({ id: "c" }, { type: "openai" })).toEqual({ id: "c", type: "openai" });
    expect(await failure(() => applyInput({ id: "x" }, { type: "lmstudio" }))).toEqual({ code: "connection_invalid", params: { field: "url" } });
    expect(await failure(() => applyInput({ id: "x" }, { type: "lmstudio", url: "ftp://h/v1" }))).toMatchObject({ params: { field: "url" } });
    // Credentials in the URL are refused: they would be written to config.json and sent to clients.
    expect(await failure(() => applyInput({ id: "x" }, { type: "openai-compatible", url: "https://user:secret@gw.example/v1" }))).toMatchObject({ params: { field: "url" } });
    expect(await failure(() => applyInput({ id: "x" }, { type: "openai-compatible", url: "https://token@gw.example/v1" }))).toMatchObject({ params: { field: "url" } });
    expect(await failure(() => applyInput({ id: "x" }, { type: "gpu" as never }))).toMatchObject({ params: { field: "type" } });
    expect(await failure(() => applyInput(lm, { maxConcurrent: 0 }))).toMatchObject({ params: { field: "maxConcurrent" } });
    expect(await failure(() => applyInput(lm, { format: "xml" as never }))).toMatchObject({ params: { field: "format" } });
    // A format the type does not take: refused when asked for, dropped when only the type changed.
    expect(await failure(() => applyInput({ id: "c" }, { type: "anthropic", format: "chat" }))).toEqual({
      code: "connection_invalid",
      params: { field: "format", type: "anthropic" },
    });
    expect(applyInput(lm, { type: "anthropic", url: null })).toEqual({ id: "lm", type: "anthropic", name: "LM Studio", maxConcurrent: 3 });
  });

  test("a key is one line of printable text", async () => {
    expect(checkKey("  sk-abc  ")).toBe("sk-abc");
    for (const bad of ["", "   ", "a\nb", "a\u0000b", 42]) expect(await failure(() => checkKey(bad))).toMatchObject({ code: "connection_invalid" });
  });
});

describe("loadConnections", () => {
  test("a missing file is no settings, without warnings", async () => {
    expect(await loadConnections(join(dir, "config.json"))).toEqual({ connections: [], warnings: [] });
  });

  test("reads the M4 fields and the old ones (id, kind, name, url, maxConcurrent)", async () => {
    const path = await write(
      JSON.stringify({
        connections: [
          { id: "local", name: " llama.app ", maxConcurrent: 3 },
          { id: "anthropic", kind: "cloud", url: "https://api.anthropic.com", extra: true },
          { id: "lm", type: "lmstudio", url: "http://127.0.0.1:1234/v1/", format: "responses", keyRef: "lm" },
        ],
        other: {},
      }),
    );
    expect(await loadConnections(path)).toEqual({
      connections: [
        { id: "local", name: "llama.app", maxConcurrent: 3 },
        { id: "anthropic", kind: "cloud", url: "https://api.anthropic.com" },
        { id: "lm", type: "lmstudio", url: "http://127.0.0.1:1234/v1", format: "responses", keyRef: "lm" },
      ],
      warnings: [],
    });
  });

  test("broken entries are skipped or fixed with a warning; a broken file is no settings", async () => {
    const path = await write(
      JSON.stringify({
        connections: [
          { name: "no id" },
          { id: "a", maxConcurrent: 1.5, kind: "gpu" },
          { id: "a" },
          "junk",
          { id: "t", type: "gpu" },
          { id: "c", type: "anthropic", format: "chat", url: "nope" },
        ],
      }),
    );
    const { connections, warnings } = await loadConnections(path);
    expect(connections).toEqual([{ id: "a" }, { id: "c", type: "anthropic" }]);
    expect(warnings).toHaveLength(8);

    expect((await loadConnections(await write("{ not json"))).connections).toEqual([]);
    expect((await loadConnections(await write("{ not json"))).warnings[0]).toContain("is not JSON");
    expect((await loadConnections(await write(JSON.stringify({ connections: {} })))).warnings[0]).toContain("not a list");
    expect(await loadConnections(await write("null"))).toEqual({ connections: [], warnings: [] });
  });
});

describe("updateConfig", () => {
  test("changes only what the writer touches, keeps other keys, writes owner-only, one write at a time", async () => {
    const path = await write(JSON.stringify({ rules: { auto: ["ls"] }, connections: [] }));
    await Promise.all([
      updateConfig(path, (b) => void (b.connections = [{ id: "a" }])),
      updateConfig(path, (b) => void (b.profiles = { x: 1 })),
    ]);
    expect(await readJson(path)).toEqual({ rules: { auto: ["ls"] }, connections: [{ id: "a" }], profiles: { x: 1 } });
    expect((await stat(path)).mode & 0o777).toBe(0o600);
  });

  test("connections and permission rules written at the same time keep each other", async () => {
    const path = await write(JSON.stringify({ theme: "dark" }));
    const { registry } = await ConnectionRegistry.load({ path, keys: new MemoryKeyStore(), llmUrl: "http://127.0.0.1:9931/v1" });
    const { rules } = await PermissionRules.load(path);
    // Interleaved, none awaited before the next starts: each write reads what the previous one wrote.
    await Promise.all([
      registry.add(undefined, { type: "lmstudio", url: "http://127.0.0.1:1234/v1" }),
      rules.addProjectRules("/repo", [{ kind: "command", prefix: "bun test" }]),
      registry.add(undefined, { type: "lmstudio", url: "http://127.0.0.1:1235/v1" }),
      rules.addAutoRule("allow", "node gen.js"),
      rules.setDefaultMode("ask"),
    ]);
    const body = (await readJson(path)) as any;
    expect(body.theme).toBe("dark");
    expect(body.connections.map((c: { id: string }) => c.id)).toEqual(["local", "lmstudio", "lmstudio-2"]);
    expect(body.permissions.defaultMode).toBe("ask");
    expect(body.permissions.auto.allow).toContain("node gen.js");
    expect(body.permissions.projects["/repo"]).toEqual([expect.objectContaining({ kind: "command", prefix: "bun test" })]);
    // And both load back from the file.
    expect((await PermissionRules.load(path)).rules.state()).toEqual(rules.state());
    expect((await ConnectionRegistry.load({ path, keys: new MemoryKeyStore(), llmUrl: "x" })).registry.all().map((c) => c.id)).toEqual([
      "local",
      "lmstudio",
      "lmstudio-2",
    ]);
  });

  test("a missing file starts empty; a broken one is never overwritten", async () => {
    const path = join(dir, "sub", "config.json");
    await updateConfig(path, (b) => void (b.connections = []));
    expect(await readJson(path)).toEqual({ connections: [] });
    const broken = await write("{ not json");
    expect(await failure(updateConfig(broken, (b) => void (b.connections = [])))).toMatchObject({ code: "config_write_failed", params: { path: broken } });
    expect(await readFile(broken, "utf8")).toBe("{ not json");
  });
});

describe("ConnectionRegistry", () => {
  const LLM = "http://127.0.0.1:9931/v1";
  async function load(body?: unknown, keys = new MemoryKeyStore()) {
    const path = join(dir, "config.json");
    if (body !== undefined) await writeFile(path, JSON.stringify(body));
    const { registry, warnings } = await ConnectionRegistry.load({ path, keys, llmUrl: LLM });
    const changes: { ids: string[]; defaultChanged: boolean }[] = [];
    registry.subscribe((c) => changes.push({ ids: c.connections.map((x) => x.id), defaultChanged: c.defaultChanged }));
    return { registry, warnings, keys, path, changes };
  }

  test("no connections in the file: the implicit `local` of GREMLIN_LLM_URL, written out by the first change", async () => {
    const { registry, path, changes } = await load({ theme: "dark" });
    expect(registry.all()).toEqual([{ id: "local", type: "llama.app", url: LLM, kind: "local" }]);
    expect(registry.defaultId()).toBe("local");
    await registry.add(undefined, { type: "lmstudio", url: "http://127.0.0.1:1234/v1" });
    expect(await readJson(path)).toEqual({
      theme: "dark",
      connections: [
        { id: "local", type: "llama.app", url: LLM, kind: "local" },
        { id: "lmstudio", type: "lmstudio", url: "http://127.0.0.1:1234/v1" },
      ],
    });
    expect(changes).toEqual([{ ids: ["local", "lmstudio"], defaultChanged: false }]);
  });

  test("an old `local` entry without a URL keeps following GREMLIN_LLM_URL through changes", async () => {
    const { registry, path } = await load({ connections: [{ id: "local", name: "llama.app", maxConcurrent: 3 }] });
    expect(registry.get("local")).toEqual({ id: "local", kind: "local", type: "llama.app", url: LLM, name: "llama.app", maxConcurrent: 3 });
    await registry.update("local", { maxConcurrent: 4 });
    // Written in the M4 form (with its type), still without a URL of its own.
    expect(await readJson(path)).toEqual({ connections: [{ id: "local", type: "llama.app", name: "llama.app", maxConcurrent: 4 }] });
  });

  test("a key on `local` without a URL of its own pins GREMLIN_LLM_URL: a restart with another URL does not get the key", async () => {
    const { registry, path, keys } = await load({ connections: [{ id: "local", type: "lmstudio" }] });
    await registry.update("local", { apiKey: "lm-key" });
    const saved = (await readJson(path)) as { connections: { url?: string; keyRef?: string }[] };
    expect(saved.connections[0]!.url).toBe(LLM);
    expect(saved.connections[0]!.keyRef).toBeDefined();
    const after = await ConnectionRegistry.load({ path, keys, llmUrl: "http://127.0.0.1:7777/v1" });
    expect(after.registry.get("local")!.url).toBe(LLM);
    expect(await after.registry.apiKey("local")).toBe("lm-key");
  });

  test("pinning keeps the kind of a LAN `local`, and refuses an inherited URL with credentials", async () => {
    const path = join(dir, "config.json");
    await writeFile(path, JSON.stringify({ connections: [{ id: "local", type: "openai-compatible" }] }));
    const lan = await ConnectionRegistry.load({ path, keys: new MemoryKeyStore(), llmUrl: "http://192.168.1.5:8080/v1" });
    expect(lan.registry.get("local")!.kind).toBe("local");
    await lan.registry.update("local", { apiKey: "k" });
    expect(((await readJson(path)) as { connections: unknown[] }).connections[0]).toMatchObject({ url: "http://192.168.1.5:8080/v1", kind: "local" });

    await writeFile(path, JSON.stringify({ connections: [{ id: "local", type: "openai-compatible" }] }));
    const keys = new MemoryKeyStore();
    const cred = await ConnectionRegistry.load({ path, keys, llmUrl: "http://u:secret@127.0.0.1:8080/v1" });
    expect(await failure(cred.registry.update("local", { apiKey: "k" }))).toMatchObject({ code: "connection_invalid", params: { field: "url" } });
    expect(await readFile(path, "utf8")).not.toContain("secret");
    expect(keys.keys.size).toBe(0);
  });

  test("a saved URL that is refused (credentials in it) takes the key out of use", async () => {
    const keys = new MemoryKeyStore();
    keys.keys.set("gw.1", "gateway-key");
    const { registry, warnings } = await load({ connections: [{ id: "gw", type: "openai", url: "https://u:p@gw.example/v1", keyRef: "gw.1" }] }, keys);
    expect(registry.get("gw")!.url).toBeUndefined();
    expect(registry.get("gw")!.keyRef).toBeUndefined();
    expect(await registry.apiKey("gw")).toBeUndefined();
    expect(warnings.some((w) => w.includes("key is not used"))).toBe(true);
  });

  test("ids: made from the type, unique; a taken or malformed one is refused", async () => {
    const { registry } = await load();
    expect((await registry.add(undefined, { type: "lmstudio", url: "http://127.0.0.1:1234/v1" })).id).toBe("lmstudio");
    expect((await registry.add(undefined, { type: "lmstudio", url: "http://127.0.0.1:1235/v1" })).id).toBe("lmstudio-2");
    expect(await failure(registry.add("local", { type: "openai" }))).toEqual({ code: "connection_exists", params: { id: "local" } });
    expect(await failure(registry.add("a b", { type: "openai" }))).toEqual({ code: "connection_invalid", params: { field: "id" } });
    expect(await failure(registry.add("x", {}))).toEqual({ code: "connection_invalid", params: { field: "type" } });
    expect(await failure(registry.update("nope", {}))).toEqual({ code: "unknown_connection", params: { id: "nope" } });
  });

  test("keys go to the key store, the file keeps only a reference, the client sees only hasKey", async () => {
    const { registry, keys, path } = await load();
    const info = await registry.add("claude", { type: "anthropic", apiKey: " sk-ant-1 " });
    expect(info.hasKey).toBe(true);
    expect(JSON.stringify(info)).not.toContain("sk-ant");
    // Under its own account: unique per key, so two data folders of one user never share one.
    const ref = registry.get("claude")!.keyRef!;
    expect(ref).toMatch(/^claude\.[0-9a-f]{8}$/);
    expect(keys.keys.get(ref)).toBe("sk-ant-1");
    const file = await readFile(path, "utf8");
    expect(file).not.toContain("sk-ant");
    expect(JSON.parse(file).connections[1]).toEqual({ id: "claude", type: "anthropic", keyRef: ref });
    expect(await registry.apiKey("claude")).toBe("sk-ant-1");
    // Read once, then from memory.
    expect(await registry.apiKey("claude")).toBe("sk-ant-1");
    expect(keys.reads).toBe(0);

    await registry.update("claude", { apiKey: "sk-ant-2" });
    expect(await registry.apiKey("claude")).toBe("sk-ant-2");
    await registry.update("claude", { apiKey: null });
    expect(keys.keys.size).toBe(0);
    expect(registry.infoOf("claude").hasKey).toBe(false);
    expect(await registry.apiKey("claude")).toBeUndefined();
    expect((await readJson(path)).connections).toEqual([
      { id: "local", type: "llama.app", url: LLM, kind: "local" },
      { id: "claude", type: "anthropic" },
    ]);
  });

  test("moving a connection to another server or type drops its key unless a new one comes with it", async () => {
    const { registry, keys } = await load();
    await registry.add("c", { type: "openai-compatible", url: "https://x.test/v1", apiKey: "k1" });
    await registry.update("c", { url: "https://x.test/api/v1" });
    expect(registry.infoOf("c").hasKey).toBe(true);
    await registry.update("c", { url: "https://y.test/v1", apiKey: "k2" });
    expect(await registry.apiKey("c")).toBe("k2");
    await registry.update("c", { url: "https://z.test/v1" });
    expect(registry.infoOf("c").hasKey).toBe(false);
    expect(await registry.apiKey("c")).toBeUndefined();
    expect(keys.keys.size).toBe(0);
  });

  test("removing `local` from a file from before M4 sticks: the file is in the M4 form after any change", async () => {
    const { registry, path } = await load({ connections: [{ id: "remote", kind: "cloud", url: "https://x.test/v1" }] });
    await registry.remove("local", () => 0);
    expect(registry.all().map((c) => c.id)).toEqual(["remote"]);
    expect((await readJson(path)).connections).toEqual([{ id: "remote", type: "openai-compatible", url: "https://x.test/v1", kind: "cloud" }]);
    const again = await load();
    expect(again.registry.all().map((c) => c.id)).toEqual(["remote"]);
  });

  test("a connection being removed is not offered to new sessions; a failed removal offers it again", async () => {
    const { registry, path } = await load({ connections: [{ id: "a", type: "openai" }, { id: "b", type: "openai" }] });
    let during: boolean | undefined;
    const removed = registry.remove("a", () => 0);
    // The check is done and the write is under way.
    await Bun.sleep(0);
    during = registry.has("a");
    await removed;
    expect(during).toBe(false);
    await writeFile(path, "{ broken");
    expect(await failure(registry.remove("b", () => 0))).toMatchObject({ code: "config_write_failed" });
    expect(registry.has("b")).toBe(true);
  });

  test("a key rotated while a read was under way is never paired with the new settings", async () => {
    const keys = new MemoryKeyStore();
    const { registry } = await load(undefined, keys);
    await registry.add("c", { type: "openai-compatible", url: "https://x.test/v1", apiKey: "first-key" });
    const before = registry.get("c")!;
    await registry.update("c", { url: "https://y.test/v1", apiKey: "second-key" });
    // A run that took its snapshot before the change gets that snapshot's key (gone by now), never the new one.
    expect(await registry.keyOf(before)).toBeUndefined();
    expect(await registry.keyOf(registry.get("c"))).toBe("second-key");
  });

  test("a cloud `local` goes to its provider, never to GREMLIN_LLM_URL", async () => {
    const { registry } = await load({ connections: [{ id: "local", type: "openai", keyRef: "local" }] });
    expect(registry.get("local")).toEqual({ id: "local", type: "openai", keyRef: "local" });
    const lm = await load({ connections: [{ id: "local", type: "lmstudio" }] });
    expect(lm.registry.get("local")?.url).toBe(LLM);
  });

  test("a file from before M4 without `local` keeps the implicit one; an M4 file does not get it back", async () => {
    const legacy = await load({ connections: [{ id: "remote", kind: "cloud", url: "https://x.test/v1", maxConcurrent: 4 }] });
    expect(legacy.registry.all().map((c) => c.id)).toEqual(["local", "remote"]);
    expect(legacy.registry.defaultId()).toBe("local");
    const m4 = await load({ connections: [{ id: "remote", type: "openai-compatible", url: "https://x.test/v1" }] });
    expect(m4.registry.all().map((c) => c.id)).toEqual(["remote"]);
  });

  test("a new key and a new URL switch together; a failed write leaves the old pair, the old key goes after success", async () => {
    const { registry, keys, path } = await load();
    await registry.add("c", { type: "openai-compatible", url: "https://x.test/v1", apiKey: "old-key-1" });
    await writeFile(path, "{ broken");
    expect(await failure(registry.update("c", { url: "https://y.test/v1", apiKey: "new-key-2" }))).toMatchObject({ code: "config_write_failed" });
    const oldRef = registry.get("c")!.keyRef!;
    expect(registry.get("c")).toMatchObject({ url: "https://x.test/v1" });
    expect(await registry.apiKey("c")).toBe("old-key-1");
    expect([...keys.keys.values()]).toEqual(["old-key-1"]);
    await writeFile(path, "{}");
    await registry.update("c", { url: "https://y.test/v1", apiKey: "new-key-2" });
    const ref = registry.get("c")!.keyRef!;
    expect(ref).not.toBe(oldRef);
    expect([...keys.keys.entries()]).toEqual([[ref, "new-key-2"]]);
    expect(await registry.apiKey("c")).toBe("new-key-2");
  });

  test("a key saved before the restart is read from the store when first needed", async () => {
    const keys = new MemoryKeyStore();
    keys.keys.set("lm", "token");
    const { registry } = await load({ connections: [{ id: "lm", type: "lmstudio", url: "http://127.0.0.1:1234/v1", keyRef: "lm" }] }, keys);
    expect(registry.infoOf("lm").hasKey).toBe(true);
    expect(await registry.apiKey("lm")).toBe("token");
    expect(keys.reads).toBe(1);
  });

  test("a reference whose key the store does not have: no key, a warning at load, no failure", async () => {
    const keys = new MemoryKeyStore();
    const path = join(dir, "config.json");
    await writeFile(path, JSON.stringify({ connections: [{ id: "c", type: "openai", keyRef: "c.lost" }] }));
    const { registry, warnings } = await ConnectionRegistry.load({ path, keys, llmUrl: LLM });
    expect(warnings).toEqual([expect.stringContaining("connection c")]);
    expect(registry.infoOf("c").hasKey).toBe(false);
    expect(registry.info()[0]!.hasKey).toBe(false);
    expect(await registry.apiKey("c")).toBeUndefined();
    // A new key heals it.
    await registry.update("c", { apiKey: "k" });
    expect(registry.infoOf("c").hasKey).toBe(true);
    expect(await registry.apiKey("c")).toBe("k");
  });

  test("a key the store no longer has is not used, even after it was read once", async () => {
    const keys = new MemoryKeyStore();
    keys.keys.set("c.k", "sk-1");
    const { registry } = await load({ connections: [{ id: "c", type: "openai", keyRef: "c.k" }] }, keys);
    expect(await registry.apiKey("c")).toBe("sk-1");
    keys.keys.delete("c.k");
    expect(registry.infoOf("c").hasKey).toBe(false);
    expect(await registry.apiKey("c")).toBeUndefined();
  });

  test("a key store failure changes nothing; a failed file write takes the new key back", async () => {
    const { registry, keys, path } = await load();
    keys.fail = true;
    expect(await failure(registry.add("c", { type: "openai", apiKey: "k" }))).toMatchObject({ code: "keychain_failed" });
    expect(registry.has("c")).toBe(false);
    keys.fail = false;
    await writeFile(path, "{ broken");
    expect(await failure(registry.add("c", { type: "openai", apiKey: "k" }))).toMatchObject({ code: "config_write_failed" });
    expect(registry.has("c")).toBe(false);
    expect(keys.keys.size).toBe(0);
  });

  test("remove: refused while sessions use it, else the entry and its key go; the default moves on", async () => {
    const { registry, keys, path, changes } = await load({
      connections: [
        { id: "local", type: "llama.app", url: LLM },
        { id: "c", type: "openai", keyRef: "c" },
      ],
    });
    keys.keys.set("c", "k");
    expect(await failure(registry.remove("local", () => 2))).toEqual({ code: "connection_in_use", params: { id: "local", count: 2 } });
    await registry.remove("local", () => 0);
    expect(registry.defaultId()).toBe("c");
    expect(changes.at(-1)).toEqual({ ids: ["c"], defaultChanged: true });
    await registry.remove("c", () => 0);
    expect(keys.keys.size).toBe(0);
    expect((await readJson(path)).connections).toEqual([]);
    // No connections left: the implicit `local` again (Decisions of M4).
    expect(registry.all().map((c) => c.id)).toEqual(["local"]);
  });

  test("a test draft: a new connection, or changes over a saved one that reuse its key", async () => {
    const keys = new MemoryKeyStore();
    keys.keys.set("c", "saved");
    const { registry } = await load({ connections: [{ id: "c", type: "openai-compatible", url: "https://x.test/v1", keyRef: "c" }] }, keys);
    expect(await registry.draft("c", undefined)).toEqual({ connection: registry.get("c")!, apiKey: "saved" });
    expect(await registry.draft("c", { url: "https://x.test/api/v1" })).toMatchObject({ connection: { url: "https://x.test/api/v1" }, apiKey: "saved" });
    // Another server never gets the stored key.
    expect(await registry.draft("c", { url: "https://y.test/v1" })).toEqual({ connection: expect.objectContaining({ url: "https://y.test/v1" }), apiKey: undefined });
    expect((await registry.draft("c", { type: "lmstudio" })).apiKey).toBeUndefined();
    expect(await registry.draft("c", { apiKey: "new" })).toMatchObject({ apiKey: "new" });
    expect(await registry.draft("c", { apiKey: null })).toMatchObject({ apiKey: undefined });
    expect(await registry.draft(undefined, { type: "lmstudio", url: "http://127.0.0.1:1234/v1" })).toMatchObject({ connection: { type: "lmstudio" } });
    expect(await failure(registry.draft(undefined, { url: "http://h/v1" }))).toMatchObject({ params: { field: "type" } });
  });

  test("without a file: in memory only", async () => {
    const registry = ConnectionRegistry.inMemory({ llmUrl: "http://llm.test/v1" });
    expect(registry.all()).toEqual([{ id: "local", type: "openai-compatible", url: "http://llm.test/v1", kind: "local" }]);
    await registry.add("x", { type: "openai-compatible", url: "http://127.0.0.1:8080/v1" });
    expect(registry.has("x")).toBe(true);
    // No key store: keys are refused, not dropped silently.
    expect(await failure(registry.add("y", { type: "openai", apiKey: "k" }))).toMatchObject({ code: "keychain_failed" });
  });
});

