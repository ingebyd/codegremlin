// CONN-169: oMLX found by its own answers (not its port), "found, needs a key" without one, its models with a key,
// their load state from `GET /v1/models/status` (or none without it), and load / unload by its API.
import { afterEach, describe, expect, test } from "bun:test";
import { DISCOVERY_PORTS, detectServer, discoverServers } from "./discovery.ts";
import { connectionName } from "./connections.ts";
import { DaemonError } from "./errors.ts";
import { scanModels } from "./model-scan.ts";
import { isOmlxHealth, omlxLoad, omlxModelState, omlxWindow, withOmlxState } from "./omlx.ts";
import { openAIModelInfo } from "./models.ts";
import { PROTOCOL_VERSION } from "./protocol.ts";
import { startFakeServer, type FakeServer } from "./testing/fake-servers.ts";

const KEY = "omlx-test-key";

const servers: FakeServer[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await s.stop();
});
function serve(...args: Parameters<typeof startFakeServer>): FakeServer {
  const s = startFakeServer(...args);
  servers.push(s);
  return s;
}

const omlxModels = () => [
  { id: "qwen-mlx", model_type: "llm", max_model_len: 65536, loaded: true },
  { id: "gemma-vlm", model_type: "vlm", loaded: false, is_loading: true },
  { id: "mistral", loaded: false },
];

test("protocol 43: connection type and server kind omlx", () => {
  expect(PROTOCOL_VERSION).toBeGreaterThanOrEqual(43);
});

describe("discovery", () => {
  test("port 8000 is asked", () => {
    expect(DISCOVERY_PORTS).toContain(8000);
  });

  test("oMLX with a key and none given: found, needs a key", async () => {
    const o = serve("omlx", { omlxModels: omlxModels(), token: KEY });
    expect(await detectServer("127.0.0.1", o.port)).toEqual({ url: o.url, port: o.port, type: "omlx", server: "omlx", authRequired: true });
    // Its health answer was asked, no key went anywhere.
    expect(o.log.map((r) => r.path)).toContain("/health");
    expect(o.log.every((r) => r.auth === null)).toBe(true);
  });

  test("oMLX that lists models without a key: found with the count", async () => {
    const o = serve("omlx", { omlxModels: omlxModels() });
    expect(await detectServer("127.0.0.1", o.port)).toEqual({ url: o.url, port: o.port, type: "omlx", server: "omlx", modelCount: 3 });
  });

  test("another server on the same kind of port is not oMLX", async () => {
    // A FastAPI app with a health route of its own and a key on its OpenAI-style API.
    const other = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (req) => {
        const path = new URL(req.url).pathname;
        if (path === "/health") return Response.json({ status: "ok" });
        if (path === "/v1/models") return Response.json({ detail: "Not authenticated" }, { status: 401 });
        return Response.json({ detail: "Not Found" }, { status: 404 });
      },
    });
    try {
      expect(await detectServer("127.0.0.1", other.port!)).toMatchObject({ type: "openai-compatible", server: "openai-compatible", authRequired: true });
    } finally {
      await other.stop(true);
    }
    // vLLM-like and a plain web server: not oMLX either.
    const v = serve("openai-compatible", { models: [{ id: "m", owned_by: "vllm" }] });
    expect(await detectServer("127.0.0.1", v.port)).toMatchObject({ type: "openai-compatible", server: "openai-compatible" });
    const web = serve("web");
    expect(await detectServer("127.0.0.1", web.port)).toBeNull();
  });

  test("a health answer of another shape is not oMLX's", () => {
    expect(isOmlxHealth({ status: "healthy", default_model: null, engine_pool: { model_count: 1 }, mcp: null, pid: 1 })).toBe(true);
    expect(isOmlxHealth({ status: "loading", default_model: "m", engine_pool: null })).toBe(true);
    expect(isOmlxHealth({ status: "ok" })).toBe(false);
    expect(isOmlxHealth({ status: "healthy", engine_pool: "x", default_model: null })).toBe(false);
    expect(isOmlxHealth([])).toBe(false);
  });

  test("models owned by omlx tell oMLX when its health answer is not there, also on llama.app's port", async () => {
    const v = serve("openai-compatible", { models: [{ id: "m", owned_by: "omlx" }] });
    expect(await detectServer("127.0.0.1", v.port)).toEqual({ url: v.url, port: v.port, type: "omlx", server: "omlx", modelCount: 1 });
    expect(await detectServer("127.0.0.1", v.port, { portApps: { [v.port]: "llama.app" } })).toMatchObject({ type: "omlx", server: "omlx" });
  });

  test("discoverServers lists oMLX by its answers on any port; no hint for a silent oMLX port", async () => {
    const o = serve("omlx", { omlxModels: omlxModels(), token: KEY });
    const silent = startFakeServer("web");
    await silent.stop();
    const result = await discoverServers({ ports: [silent.port, o.port], installed: () => true, timeoutMs: 500 });
    expect(result).toEqual({ servers: [{ url: o.url, port: o.port, type: "omlx", server: "omlx", authRequired: true }], hints: [] });
  });
});

test("an oMLX connection without a name of its own is named oMLX", () => {
  expect(connectionName("omlx", { id: "omlx", type: "omlx", url: "http://127.0.0.1:8000/v1" })).toBe("oMLX");
  expect(connectionName("omlx", { id: "omlx", type: "omlx", name: "Mine", url: "http://127.0.0.1:8000/v1" })).toBe("Mine");
});

describe("models of an oMLX connection", () => {
  const conn = (o: FakeServer) => ({ id: "omlx", type: "omlx" as const, url: o.url });

  test("with the key: models, context, type and load state", async () => {
    const o = serve("omlx", { omlxModels: omlxModels(), token: KEY });
    const scan = await scanModels(conn(o), KEY, { timeoutMs: 500 });
    expect(scan.online).toBe(true);
    expect(scan.models).toEqual([
      { id: "qwen-mlx", contextWindow: 65536, contextKnown: true, type: "llm", loaded: true },
      { id: "gemma-vlm", contextWindow: 32768, contextKnown: false, type: "vlm", capabilities: { vision: true }, loaded: false, loading: true },
      { id: "mistral", contextWindow: 32768, contextKnown: false, type: "llm", loaded: false },
    ]);
    expect(o.log.filter((r) => r.path.startsWith("/v1/")).every((r) => r.auth === `Bearer ${KEY}`)).toBe(true);
  });

  test("without the key or with a wrong one: needs a key", async () => {
    const o = serve("omlx", { omlxModels: omlxModels(), token: KEY });
    for (const key of [undefined, "wrong"]) {
      const scan = await scanModels(conn(o), key, { timeoutMs: 500 });
      expect(scan).toMatchObject({ online: false, reachable: true, models: [], hint: { code: "auth_required", params: { port: o.port } } });
    }
  });

  test("context: the server's limit, no more than the model's own window; without a limit a guess of 32768 (CONN-178)", async () => {
    const o = serve("omlx", {
      token: KEY,
      omlxModels: [
        // The global cap (`max_context_window_policy`) or a per-model setting below a 1M model.
        { id: "qwen-1m", max_model_len: 32768, model_context_length: 1048576, loaded: true },
        // No limit from the server (an older oMLX): never the native 1M.
        { id: "flash-1m", model_context_length: 1048576, loaded: false },
        // No limit, a native window below the guess.
        { id: "small", model_context_length: 8192, loaded: false },
        // A per-model setting above the native window: what the model holds.
        { id: "stretched", max_model_len: 2097152, model_context_length: 1048576, loaded: false },
      ],
    });
    const scan = await scanModels(conn(o), KEY, { timeoutMs: 500 });
    expect(scan.models.map((m) => [m.id, m.contextWindow, m.contextKnown])).toEqual([
      ["qwen-1m", 32768, true],
      ["flash-1m", 32768, false],
      ["small", 8192, false],
      ["stretched", 1048576, true],
    ]);
    // Without the status list: the listed limit alone.
    o.noStatus = true;
    const bare = await scanModels(conn(o), KEY, { timeoutMs: 500 });
    expect(bare.models.map((m) => [m.id, m.contextWindow, m.contextKnown])).toEqual([
      ["qwen-1m", 32768, true],
      ["flash-1m", 32768, false],
      ["small", 32768, false],
      ["stretched", 2097152, true],
    ]);
  });

  test("context from oMLX 0.8.5 answers as they are: list limit first, else the status limit", () => {
    // `GET /v1/models` entries of oMLX 0.8.5 (`ModelInfo.model_dump()`), `GET /v1/models/status` entries trimmed.
    const raw = [
      { id: "Qwen3.6-35B-A3B-4bit", object: "model", created: 1796553941, owned_by: "omlx", model_type: "llm", max_model_len: 262144 },
      { id: "dflash-Flash-Next", object: "model", created: 1796553941, owned_by: "omlx", model_type: "llm", max_model_len: null },
    ];
    const models = raw.map((e) => openAIModelInfo(e)!);
    const status = new Map([
      ["Qwen3.6-35B-A3B-4bit", { loaded: true, loading: false, physicalId: "Qwen3.6-35B-A3B-4bit", limit: 262144, native: 262144 }],
      ["dflash-Flash-Next", { loaded: false, loading: false, physicalId: "dflash-Flash-Next", limit: 65536, native: 1048576 }],
    ]);
    expect(withOmlxState(models, raw, status).map((m) => [m.id, m.contextWindow, m.contextKnown])).toEqual([
      ["Qwen3.6-35B-A3B-4bit", 262144, true],
      ["dflash-Flash-Next", 65536, true],
    ]);
    expect(omlxWindow(undefined, undefined)).toEqual({ contextWindow: 32768, contextKnown: false });
    expect(omlxWindow(40000, undefined)).toEqual({ contextWindow: 40000, contextKnown: true });
    // The status is read after the list: a Splash load that lowered the limit in between wins.
    expect(omlxWindow(131072, { loaded: true, loading: false, physicalId: "x", limit: 32768, native: 1048576 })).toEqual({ contextWindow: 32768, contextKnown: true });
  });

  test("an oMLX without the status list: models without load state, as on Ollama", async () => {
    const o = serve("omlx", { omlxModels: omlxModels(), token: KEY });
    o.noStatus = true;
    const scan = await scanModels(conn(o), KEY, { timeoutMs: 500 });
    expect(scan.online).toBe(true);
    expect(scan.models.map((m) => [m.id, m.loaded, m.loading])).toEqual([
      ["qwen-mlx", undefined, undefined],
      ["gemma-vlm", undefined, undefined],
      ["mistral", undefined, undefined],
    ]);
    expect(await omlxModelState(conn(o), KEY, "qwen-mlx", 500)).toBeNull();
  });

  test("model state, load and unload by oMLX's API", async () => {
    const o = serve("omlx", { omlxModels: omlxModels(), token: KEY });
    const c = conn(o);
    expect(await omlxModelState(c, KEY, "qwen-mlx", 500)).toBe("loaded");
    expect(await omlxModelState(c, KEY, "gemma-vlm", 500)).toBe("loading");
    expect(await omlxModelState(c, KEY, "mistral", 500)).toBe("unloaded");
    expect(await omlxModelState(c, KEY, "nope", 500)).toBeNull();
    expect(await omlxLoad(c, KEY, "mistral")).toBe("loaded");
    expect(await omlxModelState(c, KEY, "mistral", 500)).toBe("loaded");
    expect(await omlxLoad(c, KEY, "mistral")).toBe("already");
    await expect(omlxLoad(c, KEY, "nope")).rejects.toMatchObject({ code: "model_not_found" });
    await expect(omlxLoad(c, "wrong", "mistral")).rejects.toMatchObject({ code: "connection_auth_failed" });
    o.noLoadRoute = true;
    expect(await omlxLoad(c, KEY, "mistral")).toBe("unsupported");
  });

  test("an alias and an exposed profile: state and load by the physical id, listed by the public one", async () => {
    const o = serve("omlx", {
      token: KEY,
      omlxModels: [
        { id: "Qwen3-8B-4bit", alias: "qwen", loaded: false },
        { id: "gemma-base", loaded: false },
        { id: "gemma-fast", profileOf: "gemma-base", loaded: false },
      ],
    });
    const c = conn(o);
    const scan = await scanModels(c, KEY, { timeoutMs: 500 });
    expect(scan.models.map((m) => [m.id, m.loaded])).toEqual([
      ["qwen", false],
      ["gemma-base", false],
      ["gemma-fast", false],
    ]);
    expect(await omlxModelState(c, KEY, "qwen", 500)).toBe("unloaded");
    expect(await omlxLoad(c, KEY, "qwen")).toBe("loaded");
    expect(await omlxModelState(c, KEY, "qwen", 500)).toBe("loaded");
    expect(await omlxLoad(c, KEY, "gemma-fast")).toBe("loaded");
    expect(await omlxModelState(c, KEY, "gemma-fast", 500)).toBe("loaded");
    expect(o.log.filter((r) => r.method === "POST").map((r) => r.path)).toEqual(["/v1/models/Qwen3-8B-4bit/load", "/v1/models/gemma-base/load"]);
  });

  test("a Claude Desktop tier alias: state and load by the model it names", async () => {
    const o = serve("omlx", { token: KEY, omlxModels: [{ id: "Qwen3-8B", loaded: false }, { id: "claude-sonnet", tierOf: "Qwen3-8B", loaded: false }] });
    const c = conn(o);
    const scan = await scanModels(c, KEY, { timeoutMs: 500 });
    expect(scan.models.map((m) => [m.id, m.loaded])).toEqual([
      ["Qwen3-8B", false],
      ["claude-sonnet", false],
    ]);
    expect(await omlxModelState(c, KEY, "claude-sonnet", 500)).toBe("unloaded");
    expect(await omlxLoad(c, KEY, "claude-sonnet")).toBe("loaded");
    expect(await omlxModelState(c, KEY, "claude-sonnet", 500)).toBe("loaded");
    expect(o.log.filter((r) => r.method === "POST").map((r) => r.path)).toEqual(["/v1/models/Qwen3-8B/load"]);
  });

    test("models a chat cannot use (embedding, reranker, audio) are left out", async () => {
    const o = serve("omlx", {
      token: KEY,
      omlxModels: [
        { id: "chat", model_type: "llm", loaded: true },
        { id: "emb", model_type: "embedding", loaded: true },
        { id: "rerank", model_type: "reranker", loaded: true },
        { id: "say", model_type: "audio_tts", loaded: false },
      ],
    });
    expect((await scanModels(conn(o), KEY, { timeoutMs: 500 })).models.map((m) => m.id)).toEqual(["chat"]);
  });

  test("a failed load says why; the key never reaches the error's detail", async () => {
    const o = serve("omlx", { omlxModels: omlxModels(), token: KEY });
    o.failLoad = { status: 507, message: `Model too large (key ${KEY})` };
    const err = await omlxLoad(conn(o), KEY, "mistral").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DaemonError);
    expect(err).toMatchObject({ code: "model_load_failed", detail: "Model too large (key [api key])" });
  });
});
