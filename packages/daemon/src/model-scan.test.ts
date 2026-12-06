import { afterEach, describe, expect, test } from "bun:test";
import type { ConnectionConfig } from "./connections.ts";
import { DaemonError } from "./errors.ts";
import { loadModel, lmStudioModelInfo, offHint, scanModels, unloadModel, withServable } from "./model-scan.ts";
import { contextOf, openAIModelInfo, windowOf } from "./models.ts";
import { lmModel, startFakeServer, type FakeServer } from "./testing/fake-servers.ts";

const servers: FakeServer[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await s.stop();
});
function serve(...args: Parameters<typeof startFakeServer>): FakeServer {
  const s = startFakeServer(...args);
  servers.push(s);
  return s;
}

const conn = (type: ConnectionConfig["type"], url: string): ConnectionConfig => ({ id: "c", type, url });
const never = () => false;
const always = () => true;

describe("contextOf: the context size from every field servers use", () => {
  test.each([
    ["llama.app / OpenRouter context_length", { context_length: 65536 }, 65536],
    ["vLLM max_model_len", { max_model_len: 40960 }, 40960],
    ["LM Studio max_context_length", { max_context_length: 131072 }, 131072],
    ["llama-server meta.n_ctx_train", { meta: { n_ctx_train: 262144 } }, 262144],
    ["runtime n_ctx before the trained size", { n_ctx: 8192, meta: { n_ctx_train: 262144 } }, 8192],
    ["meta.n_ctx before n_ctx_train", { meta: { n_ctx: 16384, n_ctx_train: 262144 } }, 16384],
    ["--ctx-size in llama.app status.args", { status: { value: "loaded", args: ["--model", "x.gguf", "--ctx-size", "16384"] } }, 16384],
    ["--ctx-size=N", { status: { args: ["--ctx-size=12000"] } }, 12000],
    ["-c N", { status: { args: ["-c", "2048"] } }, 2048],
    ["--ctx-size split over --parallel slots", { status: { args: ["--ctx-size", "32768", "--parallel", "4"] } }, 8192],
    ["-c split over -np slots", { status: { args: ["-c", "32768", "-np", "2"] } }, 16384],
    ["a unified KV cache is not split", { status: { args: ["-c", "32768", "-np", "4", "--kv-unified"] } }, 32768],
    ["the loaded size before the advertised one", { context_length: 262144, status: { args: ["-c", "32768"] } }, 32768],
    ["--kv-unified-per-slot caps each slot", { status: { args: ["-c", "65536", "-kvu", "-np", "4", "--kv-unified-per-slot", "16384"] } }, 16384],
    ["--kv-unified-per-slot without --ctx-size sizes the pool by it", { status: { args: ["-np", "4", "--kv-unified-per-slot", "8192"] } }, 8192],
    ["--kv-unified-per-slot above the split slot has no effect", { status: { args: ["-c", "32768", "-np", "4", "--kv-unified-per-slot", "16384"] } }, 8192],
    ["a slot never above the trained size", { context_length: 8192, status: { args: ["-c", "32768"] } }, 8192],
    ["no --ctx-size with --fit off: the trained size, split over slots", { context_length: 131072, status: { args: ["--fit", "off", "-np", "2"] } }, 65536],
    ["-c 0 with -fit false: the trained size", { meta: { n_ctx_train: 65536 }, status: { args: ["-c", "0", "-fit", "false"] } }, 65536],
    ["--fit 0 and --fit disabled are off too", { context_length: 65536, status: { args: ["--fit", "0"] } }, 65536],
    ["another server's status object does not hide its limit", { status: { ready: true }, max_model_len: 4096 }, 4096],
    ["no size, --fit off and a per-slot size: the pool is sized by it, not split", { context_length: 8192, status: { args: ["--fit", "off", "-np", "4", "--kv-unified-per-slot", "8192"] } }, 8192],
    ["context_window", { context_window: 200000 }, 200000],
    ["OpenRouter top_provider.context_length", { top_provider: { context_length: 1000000 } }, 1000000],
    ["max_input_tokens", { max_input_tokens: 128000 }, 128000],
    ["a numeric string", { context_length: "4096" }, 4096],
  ])("%s", (_, entry, ctx) => {
    expect(contextOf(entry)).toBe(ctx);
  });

  test("nothing usable: undefined (the caller shows 32k as a guess)", () => {
    for (const entry of [{}, { context_length: 0 }, { context_length: -1 }, { context_length: "lots" }, { status: { args: ["-c", "0"] } }, null, "x"]) {
      expect(contextOf(entry)).toBeUndefined();
    }
    // `--ctx-size 0` (the trained size, lowered by --fit to fit memory): not known, a guess of the trained size or 32k.
    expect(contextOf({ status: { args: ["--ctx-size", "0"] }, meta: { n_ctx_train: 4096 } })).toBeUndefined();
    expect(windowOf({ status: { args: ["--ctx-size", "0"] }, meta: { n_ctx_train: 4096 } })).toEqual({ contextWindow: 4096, contextKnown: false });
  });
});

test("llama-server metadata: size from meta.size, vision from architecture.input_modalities", () => {
  expect(openAIModelInfo({ id: "g", owned_by: "llamacpp", meta: { n_ctx_train: 8192, size: 4920739232 }, architecture: { input_modalities: ["text", "image"] } })).toEqual({
    id: "g",
    contextWindow: 8192,
    contextKnown: true,
    sizeBytes: 4920739232,
    capabilities: { vision: true },
  });
  expect(openAIModelInfo({ id: "t", architecture: { input_modalities: ["text"] } })?.capabilities).toEqual({ vision: false });
  expect(openAIModelInfo({ id: "n" })).toEqual({ id: "n", contextWindow: 32768, contextKnown: false });
});

describe("withServable: LM Studio's inventory joined with what it serves now", () => {
  const inventory = [
    lmStudioModelInfo({ ...lmModel("qwen"), loaded_instances: [{ id: "my-qwen", config: { context_length: 16384 } }] })!,
    lmStudioModelInfo(lmModel("gpt-oss"))!,
  ];
  test("just-in-time loading off: only loaded ids are served; a custom identifier is an entry of its own", () => {
    const out = withServable(inventory, [{ id: "my-qwen", contextWindow: 32768, contextKnown: false }]);
    expect(out.map((m) => [m.id, m.servable, m.instanceOf, m.loaded, m.contextWindow])).toEqual([
      ["qwen", false, undefined, true, 16384],
      ["gpt-oss", false, undefined, false, 32768],
      ["my-qwen", true, "qwen", true, 16384],
    ]);
    expect(out[2]!.instances).toEqual([{ id: "my-qwen", contextLength: 16384 }]);
  });
  test("just-in-time on: every downloaded model is served; an unknown served id is kept as is", () => {
    const out = withServable(inventory, [
      { id: "qwen", contextWindow: 1 },
      { id: "gpt-oss", contextWindow: 1 },
      { id: "my-qwen", contextWindow: 1 },
      { id: "mystery", contextWindow: 32768, contextKnown: false },
    ]);
    expect(out.map((m) => [m.id, m.servable])).toEqual([
      ["qwen", true],
      ["gpt-oss", true],
      ["my-qwen", true],
      ["mystery", true],
    ]);
  });
});

describe("lmStudioModelInfo", () => {
  test("every field of the native list (as LM Studio 0.4 sends it)", () => {
    const info = lmStudioModelInfo({
      ...lmModel("qwen3.8-27b-uncensored-mlx", { display_name: "Qwen3.8 27B Uncensored" }),
      loaded_instances: [{ id: "qwen3.8-27b-uncensored-mlx", config: { context_length: 32768, parallel: 4 } }],
      description: null,
    });
    expect(info).toEqual({
      id: "qwen3.8-27b-uncensored-mlx",
      contextWindow: 32768,
      contextKnown: true,
      maxContextWindow: 262144,
      loaded: true,
      instances: [{ id: "qwen3.8-27b-uncensored-mlx", contextLength: 32768 }],
      name: "Qwen3.8 27B Uncensored",
      type: "llm",
      quantization: "4bit",
      bitsPerWeight: 4,
      sizeBytes: 16081498475,
      params: "27B",
      format: "mlx",
      capabilities: { vision: true, tools: true },
    });
  });

  test("the instance under the model's own id decides its context, not one with an identifier of its own", () => {
    const info = lmStudioModelInfo({
      ...lmModel("qwen"),
      loaded_instances: [
        { id: "my-qwen", config: { context_length: 4096 } },
        { id: "qwen", config: { context_length: 32768 } },
      ],
    });
    expect(info?.contextWindow).toBe(32768);
  });

  test("not loaded: a guess of 32k or the most it takes when smaller (CONN-178); no context at all: 32k marked as a guess", () => {
    expect(lmStudioModelInfo(lmModel("a"))).toMatchObject({ contextWindow: 32768, contextKnown: false, maxContextWindow: 262144, loaded: false, instances: [] });
    expect(lmStudioModelInfo({ ...lmModel("small"), max_context_length: 8192 })).toMatchObject({ contextWindow: 8192, contextKnown: false, loaded: false });
    expect(lmStudioModelInfo({ key: "b" })).toEqual({ id: "b", contextWindow: 32768, contextKnown: false });
  });

  test("reasoning as a flag or an options object; a vlm without capabilities takes images", () => {
    expect(lmStudioModelInfo(lmModel("a", { capabilities: { reasoning: { allowed_options: ["on", "off"] } } }))?.capabilities).toEqual({ reasoning: true });
    expect(lmStudioModelInfo(lmModel("a", { capabilities: { reasoning: false, vision: false } }))?.capabilities).toEqual({ vision: false, reasoning: false });
    expect(lmStudioModelInfo({ key: "v", type: "vlm" })?.capabilities).toEqual({ vision: true });
  });

  test("an embedding model keeps its type; entries without an id are skipped", () => {
    expect(lmStudioModelInfo({ key: "nomic", type: "embedding", max_context_length: 2048 })).toMatchObject({ type: "embedding", contextWindow: 2048 });
    expect(lmStudioModelInfo({ type: "llm" })).toBeNull();
    expect(lmStudioModelInfo(null)).toBeNull();
  });
});

describe("scanModels by server type (fake servers)", () => {
  test("LM Studio: native list with the key as LM_API_TOKEN; loading possible", async () => {
    const lm = serve("lmstudio", { token: "lm-token", lmModels: [lmModel("qwen"), lmModel("nomic", { type: "embedding", max_context_length: 2048 })] });
    const state = await scanModels(conn("lmstudio", lm.url), "lm-token", { installed: never });
    expect(state).toMatchObject({ online: true, reachable: true, canLoad: true });
    expect(state.models.map((m) => [m.id, m.type, m.contextWindow, m.loaded])).toEqual([
      ["qwen", "llm", 32768, false],
      ["nomic", "embedding", 2048, false],
    ]);
    expect(lm.log).toEqual([
      { method: "GET", path: "/api/v1/models", auth: "Bearer lm-token" },
      { method: "GET", path: "/v1/models", auth: "Bearer lm-token" },
    ]);
    expect(state.models.map((m) => m.servable)).toEqual([true, true]);
  });

  test("LM Studio that wants a token it was not given: reachable, auth_required, no fallback", async () => {
    const lm = serve("lmstudio", { token: "lm-token", lmModels: [lmModel("qwen")] });
    expect(await scanModels(conn("lmstudio", lm.url), undefined, { installed: always })).toEqual({
      online: false,
      reachable: true,
      models: [],
      hint: { code: "auth_required", params: { port: lm.port } },
    });
    expect(await scanModels(conn("lmstudio", lm.url), "wrong", { installed: always })).toMatchObject({ hint: { code: "auth_required" } });
  });

  test("an LM Studio without the native API (before 0.4): GET /v1/models, no loading", async () => {
    const old = serve("llama-server", { models: [{ id: "qwen", owned_by: "organization_owner" }] });
    const state = await scanModels(conn("lmstudio", old.url), undefined, { installed: never });
    expect(state).toEqual({ online: true, reachable: true, models: [{ id: "qwen", contextWindow: 32768, contextKnown: false }] });
    expect(old.log.map((r) => r.path)).toEqual(["/api/v1/models", "/v1/models"]);
  });

  test("LM Studio behind a proxy whose native API does not answer: the chat API's list still counts", async () => {
    const proxy = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (req) => {
        if (new URL(req.url).pathname === "/v1/models") return Response.json({ data: [{ id: "qwen" }] });
        await Bun.sleep(400);
        return new Response("late", { status: 504 });
      },
    });
    try {
      const state = await scanModels(conn("lmstudio", `http://127.0.0.1:${proxy.port}/v1`), undefined, { timeoutMs: 100, installed: never });
      expect(state).toEqual({ online: true, reachable: true, models: [{ id: "qwen", contextWindow: 32768, contextKnown: false }] });
    } finally {
      await proxy.stop(true);
    }
  });

  test("llama.app: GET /v1/models with loaded state and the context of status.args", async () => {
    const app = serve("llama.app", {
      models: [
        { id: "qwen", status: { value: "loaded", args: ["--ctx-size", "65536"] } },
        { id: "lfm", owned_by: "llamacpp", status: { value: "unloaded" }, context_length: 32000 },
        { id: "bare", status: { value: "unloaded" } },
      ],
    });
    const state = await scanModels(conn("llama.app", app.url), undefined, { installed: never });
    expect(state).toEqual({
      online: true,
      reachable: true,
      models: [
        { id: "qwen", contextWindow: 65536, contextKnown: true, loaded: true },
        // No command line: llama.app does not say the size requests get, its own 32000 is a guess (CONN-178).
        { id: "lfm", contextWindow: 32000, contextKnown: false, loaded: false },
        { id: "bare", contextWindow: 32768, contextKnown: false, loaded: false },
      ],
    });
    expect(app.log.map((r) => r.path)).toEqual(["/v1/models"]);
  });

  test("llama.app as it answers (build 12970): the preset's --ctx-size, not the model's 1M; split over --parallel (CONN-178)", async () => {
    const preset = (id: string, extra: string[]) => ({
      id,
      aliases: [],
      tags: ["chat"],
      object: "model",
      owned_by: "llamacpp",
      created: 1796553941,
      status: {
        value: "unloaded",
        args: ["/Users/u/.llama-app/llama", "serve", "--host", "127.0.0.1", "--port", "0", "--sleep-idle-seconds", "3600", "--alias", id, "--agent", "--ctx-size", "65536", ...extra, "--fit-target", "1024", "--model", "/m.gguf"],
      },
      architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] },
      source: "preset",
      can_remove: false,
      context_length: 1048576,
      memory: { status: "measured", min: { n_ctx: 65536 }, max: { n_ctx: 65536 }, effective: null },
    });
    const sized = preset("no-size", []);
    // A preset without a size: llama.cpp takes the trained 1M and --fit may lower it, so it is a guess, not 1M.
    const noSize = { ...sized, status: { ...sized.status, args: sized.status.args.filter((a, i, all) => a !== "--ctx-size" && all[i - 1] !== "--ctx-size") } };
    const app = serve("llama.app", { models: [preset("ggml-org/Inkling-2-Mini-GGUF:Q8_0", []), preset("four-slots", ["--parallel", "4"]), preset("four-shared", ["--parallel", "4", "--kv-unified"]), noSize] });
    const state = await scanModels(conn("llama.app", app.url), undefined, { installed: never });
    expect(state.models.map((m) => [m.id, m.contextWindow, m.contextKnown])).toEqual([
      ["ggml-org/Inkling-2-Mini-GGUF:Q8_0", 65536, true],
      ["four-slots", 16384, true],
      ["four-shared", 65536, true],
      ["no-size", 32768, false],
    ]);
  });

  test("Ollama: GET /v1/models; it reports no context, so 32k is a guess", async () => {
    const o = serve("ollama", { models: [{ id: "qwen3:8b", object: "model", created: 1, owned_by: "library" }] });
    expect(await scanModels(conn("openai-compatible", o.url), undefined, { installed: never })).toEqual({
      online: true,
      reachable: true,
      models: [{ id: "qwen3:8b", contextWindow: 32768, contextKnown: false }],
    });
  });

  test("llama-server: meta.n_ctx_train; vLLM-like: max_model_len; the key goes as a bearer token", async () => {
    const ls = serve("llama-server", { models: [{ id: "gemma", owned_by: "llamacpp", meta: { n_ctx_train: 131072 } }] });
    expect((await scanModels(conn("openai-compatible", ls.url), undefined)).models).toEqual([{ id: "gemma", contextWindow: 131072, contextKnown: true }]);
    const v = serve("openai-compatible", { models: [{ id: "Qwen/Qwen3-32B", max_model_len: 40960 }] });
    expect((await scanModels(conn("openai-compatible", v.url), "sk-x")).models).toEqual([{ id: "Qwen/Qwen3-32B", contextWindow: 40960, contextKnown: true }]);
    expect(v.log[0]!.auth).toBe("Bearer sk-x");
  });

  test("a server that is off: the hint when its app is installed here, none otherwise", async () => {
    const lm = serve("lmstudio");
    await lm.down();
    expect(await scanModels(conn("lmstudio", lm.url), undefined, { installed: (app) => app === "lmstudio", timeoutMs: 500 })).toEqual({
      online: false,
      models: [],
      hint: { code: "lmstudio_server_off", params: { port: lm.port } },
    });
    expect(await scanModels(conn("lmstudio", lm.url), undefined, { installed: never, timeoutMs: 500 })).toEqual({ online: false, models: [] });
    expect((await scanModels(conn("llama.app", lm.url), undefined, { installed: (app) => app === "llama.app", timeoutMs: 500 })).hint).toEqual({
      code: "llama_app_off",
      params: { port: lm.port },
    });
    // Another program's server that is off: nothing to say about it.
    expect((await scanModels(conn("openai-compatible", lm.url), undefined, { installed: always, timeoutMs: 500 })).hint).toBeUndefined();
  });

  test("offHint only for loopback servers: an app here says nothing about another machine", () => {
    expect(offHint("lmstudio", "http://192.168.1.5:1234/v1", always)).toBeUndefined();
    expect(offHint("lmstudio", "http://localhost:1234/v1", always)).toEqual({ code: "lmstudio_server_off", params: { port: 1234 } });
    expect(offHint("llama.app", "http://[::1]:9931/v1", always)).toEqual({ code: "llama_app_off", params: { port: 9931 } });
  });
});

describe("loadModel / unloadModel (LM Studio)", () => {
  test("load with a context size, then unload the instance", async () => {
    const lm = serve("lmstudio", { token: "t", lmModels: [lmModel("qwen")] });
    const c = conn("lmstudio", lm.url);
    expect(await loadModel(c, "t", "qwen", 32768)).toEqual({ instanceId: "qwen", contextLength: 32768 });
    expect(lm.log.at(-1)).toEqual({ method: "POST", path: "/api/v1/models/load", auth: "Bearer t", body: { model: "qwen", context_length: 32768 } });
    const scanned = await scanModels(c, "t");
    expect(scanned.models[0]).toMatchObject({ loaded: true, contextWindow: 32768, instances: [{ id: "qwen", contextLength: 32768 }] });

    await unloadModel(c, "t", "qwen");
    expect(lm.log.at(-1)).toMatchObject({ path: "/api/v1/models/unload", body: { instance_id: "qwen" } });
    expect((await scanModels(c, "t")).models[0]).toMatchObject({ loaded: false, contextWindow: 32768, contextKnown: false });
  });

  test("errors come as codes: unknown model, not loaded, refused key, server failure, dead server, other types", async () => {
    const lm = serve("lmstudio", { token: "lm-key-123", lmModels: [lmModel("qwen")] });
    const c = conn("lmstudio", lm.url);
    const code = async (p: Promise<unknown>) => {
      try {
        await p;
        return "ok";
      } catch (err) {
        return err instanceof DaemonError ? [err.code, err.params] : String(err);
      }
    };
    expect(await code(loadModel(c, "lm-key-123", "nope"))).toEqual(["model_not_found", { connectionId: "c", modelId: "nope" }]);
    expect(await code(unloadModel(c, "lm-key-123", "qwen"))).toEqual(["model_not_found", { connectionId: "c", modelId: "qwen" }]);
    expect(await code(loadModel(c, "bad", "qwen"))).toEqual(["connection_auth_failed", { id: "c" }]);
    lm.failLoad = { status: 500, message: "Not enough memory" };
    const err = await loadModel(c, "lm-key-123", "qwen").catch((e) => e as DaemonError);
    expect(err).toMatchObject({ code: "model_load_failed", params: { connectionId: "c", modelId: "qwen" }, detail: "Not enough memory" });
    // A key echoed in an error never reaches the client.
    lm.failLoad = { status: 500, message: "bad header Bearer lm-key-123" };
    expect(await loadModel(c, "lm-key-123", "qwen").catch((e) => (e as DaemonError).detail)).toBe("bad header Bearer [api key]");
    lm.loadDelayMs = 300;
    expect(await code(loadModel(c, "lm-key-123", "qwen", undefined, { timeoutMs: 50 }))).toEqual(["model_load_failed", { connectionId: "c", modelId: "qwen" }]);
    expect(await code(loadModel(conn("llama.app", lm.url), undefined, "qwen"))).toEqual(["model_control_unsupported", { id: "c", type: "llama.app" }]);
    expect(await code(unloadModel(conn("openai-compatible", lm.url), undefined, "qwen"))).toEqual(["model_control_unsupported", { id: "c", type: "openai-compatible" }]);
    await lm.down();
    expect(await code(loadModel(c, "lm-key-123", "qwen"))).toEqual(["llm_unreachable", { url: lm.url }]);
  });

  test("an answer that is not LM Studio's (a proxy's 200 page): failure, never a made-up instance", async () => {
    const page = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("<html>welcome</html>", { headers: { "content-type": "text/html" } }) });
    try {
      const c = conn("lmstudio", `http://127.0.0.1:${page.port}/v1`);
      expect(await loadModel(c, undefined, "qwen").catch((e) => e as DaemonError)).toMatchObject({ code: "model_load_failed", params: { connectionId: "c", modelId: "qwen" } });
      expect(await unloadModel(c, undefined, "qwen").catch((e) => e as DaemonError)).toMatchObject({ code: "model_load_failed" });
    } finally {
      await page.stop(true);
    }
  });

  test("an LM Studio without the native API: unsupported, not 'model not found' and not a success", async () => {
    const other = serve("llama-server", { models: [{ id: "qwen" }] });
    expect(await loadModel(conn("lmstudio", other.url), undefined, "qwen").catch((e) => e as DaemonError)).toMatchObject({ code: "model_control_unsupported" });
    // LM Studio before 0.4 answers unknown paths with 200 and an error.
    const old = serve("lmstudio", { lmModels: [lmModel("qwen")] });
    old.noNative = true;
    expect(await loadModel(conn("lmstudio", old.url), undefined, "qwen").catch((e) => e as DaemonError)).toMatchObject({ code: "model_control_unsupported" });
    expect(await unloadModel(conn("lmstudio", old.url), undefined, "qwen").catch((e) => e as DaemonError)).toMatchObject({ code: "model_control_unsupported" });
    const state = await scanModels(conn("lmstudio", old.url), undefined, { installed: never });
    expect(state).toEqual({ online: true, reachable: true, models: [{ id: "qwen", contextWindow: 32768, contextKnown: false }] });
  });
});
