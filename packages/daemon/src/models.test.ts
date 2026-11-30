import { afterEach, describe, expect, test } from "bun:test";
import { getModels } from "@mariozechner/pi-ai";
import { DaemonError } from "./errors.ts";
import { DEFAULT_CONTEXT_WINDOW, connectionModel, localModel, probeModels } from "./models.ts";

let stub: ReturnType<typeof Bun.serve> | undefined;
afterEach(async () => {
  await stub?.stop(true);
  stub = undefined;
});

function serveModels(body: unknown, status = 200): string {
  stub = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req) =>
      new URL(req.url).pathname === "/v1/models" ? Response.json(body, { status }) : new Response("no", { status: 404 }),
  });
  return `http://127.0.0.1:${stub.port}/v1`;
}

describe("probeModels", () => {
  test("reads ids and context sizes from GET /models", async () => {
    const url = serveModels({ data: [{ id: "lfm3-2b", context_length: 65536 }, { id: "qwen" }, { nope: 1 }] });
    expect(await probeModels(url)).toEqual({
      online: true,
      models: [
        { id: "lfm3-2b", contextWindow: 65536, contextKnown: true },
        { id: "qwen", contextWindow: 32768, contextKnown: false },
      ],
      reachable: true,
    });
  });

  test("reports loaded, unloaded and loading models when the server says so (llama.app status.value)", async () => {
    const url = serveModels({
      data: [
        { id: "a", status: { value: "loaded", args: [] } },
        { id: "b", status: { value: "unloaded" } },
        { id: "c", status: { value: "loading" } },
        { id: "d", status: "weird" },
        { id: "e", status: null },
        { id: "f", status: { value: "mystery" } },
      ],
    });
    expect((await probeModels(url)).models).toEqual([
      { id: "a", contextWindow: 32768, contextKnown: false, loaded: true },
      { id: "b", contextWindow: 32768, contextKnown: false, loaded: false },
      { id: "c", contextWindow: 32768, contextKnown: false, loaded: false, loading: true },
      { id: "d", contextWindow: 32768, contextKnown: false },
      { id: "e", contextWindow: 32768, contextKnown: false },
      { id: "f", contextWindow: 32768, contextKnown: false },
    ]);
  });

  test("an empty list from a live server is online", async () => {
    expect(await probeModels(serveModels({ data: [] }))).toEqual({ online: true, models: [], reachable: true });
  });

  test("HTTP errors, bad bodies and dead servers are offline; only a dead one is unreachable", async () => {
    const offline = { online: false, models: [] };
    const answered = { ...offline, reachable: true };
    expect(await probeModels(serveModels({ error: "x" }, 500))).toEqual(answered);
    await stub!.stop(true);
    expect(await probeModels(serveModels({ data: "nope" }))).toEqual(answered);
    await stub!.stop(true);
    expect(await probeModels(serveModels(null))).toEqual(answered);
    await stub!.stop(true);
    stub = undefined;
    expect(await probeModels("http://127.0.0.1:1/v1", 500)).toEqual(offline);
  });
});

describe("localModel", () => {
  test("builds an openai-completions model with local compat flags", () => {
    const m = localModel("lfm3-2b", 65536, "http://127.0.0.1:9931/v1");
    expect(m).toMatchObject({
      id: "lfm3-2b",
      api: "openai-completions",
      baseUrl: "http://127.0.0.1:9931/v1",
      contextWindow: 65536,
      compat: {
        supportsDeveloperRole: false,
        supportsReasoningEffort: false,
        supportsStore: false,
        supportsStrictMode: false,
        maxTokensField: "max_tokens",
      },
    });
  });
});

test("a server that answers with a broken model list is reachable, not online", async () => {
  const { startFakeModelsServer } = await import("./testing/fake-models-server.ts");
  const fake = startFakeModelsServer([]);
  try {
    expect(await probeModels(fake.url)).toEqual({ online: true, models: [], reachable: true });
    (fake as { models: unknown }).models = "broken";
    expect(await probeModels(fake.url)).toEqual({ online: false, models: [], reachable: true });
    await fake.down();
    expect(await probeModels(fake.url)).toEqual({ online: false, models: [] });
  } finally {
    await fake.stop();
  }
});

describe("connectionModel (SPEC 4.1)", () => {
  const lm = { id: "lm", type: "lmstudio" as const, url: "http://127.0.0.1:1234/v1" };

  test("local servers: one pi API per format, provider = connection id, compat off", () => {
    const chat = connectionModel(lm, "qwen", 65536);
    expect(chat).toMatchObject({ id: "qwen", api: "openai-completions", provider: "lm", baseUrl: "http://127.0.0.1:1234/v1", contextWindow: 65536 });
    expect(chat.compat).toMatchObject({ supportsDeveloperRole: false, supportsStore: false, maxTokensField: "max_tokens" });
    const responses = connectionModel({ ...lm, format: "responses" }, "qwen");
    expect(responses).toMatchObject({ api: "openai-responses", provider: "lm", baseUrl: "http://127.0.0.1:1234/v1", contextWindow: DEFAULT_CONTEXT_WINDOW });
    expect(responses.compat).toEqual({ sendSessionIdHeader: false, supportsLongCacheRetention: false });
    // The Anthropic SDK adds `/v1/messages` itself.
    const messages = connectionModel({ ...lm, format: "messages" }, "qwen");
    expect(messages).toMatchObject({ api: "anthropic-messages", provider: "lm", baseUrl: "http://127.0.0.1:1234" });
    expect(messages.compat).toEqual({ supportsEagerToolInputStreaming: false, supportsLongCacheRetention: false });
  });

  test("llama.app and any OpenAI-compatible URL work the same way", () => {
    expect(connectionModel({ id: "local", type: "llama.app", url: "http://127.0.0.1:9931/v1" }, "m")).toMatchObject({ api: "openai-completions", provider: "local" });
    expect(connectionModel({ id: "or", type: "openai-compatible", url: "https://openrouter.ai/api/v1", format: "chat" }, "x/y")).toMatchObject({
      api: "openai-completions",
      baseUrl: "https://openrouter.ai/api/v1",
    });
    // A connection named like a pi provider must not switch on that provider's transport.
    expect(connectionModel({ id: "cloudflare-ai-gateway", type: "openai-compatible", url: "https://gw.test/v1" }, "m").provider).toBe("gremlin:cloudflare-ai-gateway");
    expect(connectionModel({ id: "openai", type: "openai-compatible", url: "https://gw.test/v1", format: "responses" }, "m").provider).toBe("gremlin:openai");
    // An entry from before M4 without a type: by its port.
    expect(connectionModel({ id: "local", url: "http://127.0.0.1:9931/v1" }, "m").api).toBe("openai-completions");
  });

  test("cloud: the model from pi-ai's catalog, the connection's own URL when it has one", () => {
    const sonnet = getModels("anthropic")[0]!;
    expect(connectionModel({ id: "claude", type: "anthropic" }, sonnet.id)).toEqual(sonnet);
    expect(connectionModel({ id: "claude", type: "anthropic", url: "https://proxy.test/v1" }, sonnet.id).baseUrl).toBe("https://proxy.test");
    const gpt = getModels("openai").find((m) => m.api === "openai-responses")!;
    expect(connectionModel({ id: "oa", type: "openai" }, gpt.id)).toMatchObject({ id: gpt.id, api: "openai-responses", baseUrl: "https://api.openai.com/v1" });
    let code = "";
    try {
      connectionModel({ id: "oa", type: "openai" }, "no-such-model");
    } catch (err) {
      code = err instanceof DaemonError ? `${err.code} ${JSON.stringify(err.params)}` : "other";
    }
    expect(code).toBe('unknown_model {"connectionId":"oa","modelId":"no-such-model"}');
  });
});
