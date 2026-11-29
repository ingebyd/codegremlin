// Prompt cache of cloud connections (CONN-044): what reaches a stand-in Anthropic / OpenAI server through
// the real pi-ai providers, the start of a request across turns, and the cache usage a client gets.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { completeSimple, getModel, Type, type Context } from "@mariozechner/pi-ai";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConnectionRegistry } from "./connection-registry.ts";
import type { ConnectionConfig } from "./connections.ts";
import { gitOk } from "./git.ts";
import { MemoryKeyStore } from "./keystore.ts";
import { ProfileRegistry, profiledModel } from "./profiles.ts";
import { systemPromptBuilder } from "./prompts/index.ts";
import type { ChatMessage, ModelProfile, ModelProfileInput } from "./protocol.ts";
import { startServer, type DaemonServer } from "./server.ts";
import { sessionModelHooks } from "./session-models.ts";
import { SessionManager, stableContext } from "./sessions.ts";
import { TEST_TOKEN, TestClient } from "./testing/ws-client.ts";

const CLAUDE = "claude-sonnet-4-5";
const GPT = "gpt-5";

const GIT_ENV: Record<string, string> = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.invalid",
};
const savedEnv: Record<string, string | undefined> = {};
beforeAll(() => {
  for (const [k, v] of Object.entries(GIT_ENV)) {
    savedEnv[k] = process.env[k];
    process.env[k] = v;
  }
});
afterAll(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

/** One request the stand-in server got. */
interface Seen {
  path: string;
  headers: Record<string, string>;
  body: Record<string, any>;
}

function sse(events: { event?: string; data: unknown }[]): string {
  return events
    .map((e) => `${e.event ? `event: ${e.event}\n` : ""}data: ${typeof e.data === "string" ? e.data : JSON.stringify(e.data)}\n\n`)
    .join("");
}

/** Anthropic Messages: "ok", with 100 tokens read from the cache and 20 written to it. */
const ANTHROPIC_REPLY = sse([
  {
    event: "message_start",
    data: {
      type: "message_start",
      message: {
        id: "msg_1",
        type: "message",
        role: "assistant",
        model: CLAUDE,
        content: [],
        stop_reason: null,
        usage: { input_tokens: 5, output_tokens: 0, cache_read_input_tokens: 100, cache_creation_input_tokens: 20 },
      },
    },
  },
  { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } },
  { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } } },
  { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
  { event: "message_delta", data: { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } } },
  { event: "message_stop", data: { type: "message_stop" } },
]);

/** Anthropic Messages: a `read` call of a.txt, with thinking before it. */
const ANTHROPIC_TOOL_CALL = sse([
  {
    event: "message_start",
    data: {
      type: "message_start",
      message: { id: "msg_t", type: "message", role: "assistant", model: CLAUDE, content: [], stop_reason: null, usage: { input_tokens: 5, output_tokens: 0 } },
    },
  },
  { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } } },
  { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Read it." } } },
  { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig-1" } } },
  { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
  { event: "content_block_start", data: { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_1", name: "read", input: {} } } },
  { event: "content_block_delta", data: { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"path":"a.txt"}' } } },
  { event: "content_block_stop", data: { type: "content_block_stop", index: 1 } },
  { event: "message_delta", data: { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 7 } } },
  { event: "message_stop", data: { type: "message_stop" } },
]);

/** OpenAI Responses: "ok", 150 prompt tokens of which 100 cached. */
const RESPONSES_REPLY = sse([
  { data: { type: "response.created", response: { id: "resp_1" } } },
  {
    data: {
      type: "response.output_item.added",
      output_index: 0,
      item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] },
    },
  },
  {
    data: {
      type: "response.content_part.added",
      item_id: "msg_1",
      output_index: 0,
      content_index: 0,
      part: { type: "output_text", text: "", annotations: [] },
    },
  },
  { data: { type: "response.output_text.delta", item_id: "msg_1", output_index: 0, content_index: 0, delta: "ok" } },
  {
    data: {
      type: "response.output_item.done",
      output_index: 0,
      item: { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "ok", annotations: [] }] },
    },
  },
  {
    data: {
      type: "response.completed",
      response: {
        id: "resp_1",
        status: "completed",
        usage: { input_tokens: 150, input_tokens_details: { cached_tokens: 100 }, output_tokens: 3, total_tokens: 153 },
      },
    },
  },
]);

/** Chat Completions: "ok", 150 prompt tokens of which 100 cached. */
const CHAT_REPLY = sse([
  { data: { id: "c1", object: "chat.completion.chunk", model: "m", choices: [{ index: 0, delta: { content: "ok" } }] } },
  {
    data: {
      id: "c1",
      object: "chat.completion.chunk",
      model: "m",
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage: { prompt_tokens: 150, completion_tokens: 3, total_tokens: 153, prompt_tokens_details: { cached_tokens: 100 } },
    },
  },
  { data: "[DONE]" },
]);

/** A stand-in for Anthropic, OpenAI and OpenAI-compatible servers: records every POST, answers "ok". */
function startCloud() {
  const seen: Seen[] = [];
  /** Anthropic replies served before the default "ok", in order. */
  const anthropicQueue: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      if (req.method === "GET" && path.endsWith("/models")) return Response.json({ object: "list", data: [{ id: "m" }] });
      if (req.method !== "POST") return new Response("not found", { status: 404 });
      const headers: Record<string, string> = {};
      req.headers.forEach((v, k) => (headers[k] = v));
      seen.push({ path, headers, body: (await req.json()) as Record<string, any> });
      const reply = path.endsWith("/messages") ? (anthropicQueue.shift() ?? ANTHROPIC_REPLY) : path.endsWith("/responses") ? RESPONSES_REPLY : CHAT_REPLY;
      return new Response(reply, { headers: { "content-type": "text/event-stream" } });
    },
  });
  return { seen, anthropicQueue, origin: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) };
}

let root: string;
let repo: string;
let cloud: ReturnType<typeof startCloud>;
let manager: SessionManager | undefined;
let server: DaemonServer | undefined;
const clients: TestClient[] = [];

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "gremlin-cache-")));
  repo = join(root, "repo");
  await mkdir(repo);
  await gitOk(repo, ["init", "-q", "-b", "main"]);
  await writeFile(join(repo, "a.txt"), "base\n");
  await gitOk(repo, ["add", "-A"]);
  await gitOk(repo, ["commit", "-q", "-m", "initial"]);
  cloud = startCloud();
});

afterEach(async () => {
  for (const c of clients.splice(0)) c.close();
  const drained = manager?.shutdown();
  await server?.stop();
  await drained;
  manager = undefined;
  server = undefined;
  await cloud.stop();
  await rm(root, { recursive: true, force: true });
});

/** The daemon as `index.ts` wires it, with the real pi-ai providers (no `streamFn`), on `connections`. */
async function start(connections: ConnectionConfig[], profiles: { connectionId: string; modelId: string; changes: ModelProfileInput }[] = []) {
  const path = join(root, "config.json");
  await writeFile(path, JSON.stringify({ connections }));
  const keys = new MemoryKeyStore();
  for (const c of connections) if (c.keyRef) keys.keys.set(c.keyRef, `sk-${c.id}`);
  const { registry } = await ConnectionRegistry.load({ path, keys, llmUrl: `${cloud.origin}/v1` });
  const profileRegistry = ProfileRegistry.inMemory(registry);
  for (const p of profiles) await profileRegistry.set(p.connectionId, p.modelId, p.changes);
  const hooks = sessionModelHooks(registry, { profiles: profileRegistry, probe: async () => ({ online: true, models: [] }) });
  manager = new SessionManager({
    connections: registry.all(),
    modelFactory: hooks.modelFactory,
    prepareRun: hooks.prepareRun,
    systemPrompt: systemPromptBuilder(),
    worktreesDir: join(root, "home", "worktrees"),
    maxConcurrent: 10,
  });
  await manager.restore();
  server = startServer({
    manager,
    port: 0,
    connections: registry,
    profiles: profileRegistry,
    probeConnection: hooks.probeConnection,
    llmUrl: `${cloud.origin}/v1`,
    token: TEST_TOKEN,
  });
  const client = await TestClient.connect(server.url);
  clients.push(client);
  client.send({ t: "hello", token: TEST_TOKEN });
  await client.waitFor("init");
  return { manager, client };
}

async function settled(m: SessionManager, id: string): Promise<void> {
  for (let i = 0; i < 400; i++) {
    const s = m.get(id)?.status;
    if (s === "done" || s === "error") return;
    await Bun.sleep(5);
  }
  throw new Error(`session ${id} did not finish: ${m.get(id)?.status}`);
}

/** Two turns of one session: the first request and the second. */
async function twoTurns(m: SessionManager, connectionId: string, model: string, cwd = repo): Promise<{ id: string; first: Seen; second: Seen }> {
  const before = cloud.seen.length;
  const s = await m.create({ cwd, prompt: "List the files.", model, connectionId, inPlace: true });
  await settled(m, s.id);
  m.prompt(s.id, "Now read a.txt.");
  await settled(m, s.id);
  expect(m.get(s.id)?.status).toBe("done");
  const mine = cloud.seen.slice(before);
  expect(mine.length).toBe(2);
  return { id: s.id, first: mine[0]!, second: mine[1]! };
}

/** A request with every `cache_control` marker taken out: markers move to the newest message each turn. */
function withoutMarkers(v: unknown): unknown {
  return JSON.parse(JSON.stringify(v, (k, x) => (k === "cache_control" ? undefined : x)));
}

/** Every `cache_control` in a request body, with where it sits. */
function markers(body: unknown): string[] {
  const out: string[] = [];
  const walk = (v: unknown, at: string) => {
    if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${at}[${i}]`));
    else if (v && typeof v === "object") {
      for (const [k, x] of Object.entries(v)) {
        if (k === "cache_control") out.push(`${at}: ${JSON.stringify(x)}`);
        else walk(x, at ? `${at}.${k}` : k);
      }
    }
  };
  walk(body, "");
  return out;
}

const anthropic: ConnectionConfig = { id: "claude", type: "anthropic", url: "", keyRef: "claude" };
const openai: ConnectionConfig = { id: "oa", type: "openai", url: "", keyRef: "oa" };

function conns(): { claude: ConnectionConfig; oa: ConnectionConfig } {
  return {
    claude: { ...anthropic, url: cloud.origin },
    oa: { ...openai, url: `${cloud.origin}/v1` },
  };
}

/** The body pi-ai would send for one user message on `c` (session "s1"), stopped before the network. */
async function payloadOf(c: ConnectionConfig, modelId: string, profile?: ModelProfile): Promise<Record<string, any>> {
  const { model, run } = profiledModel(c, modelId, profile);
  let seen: Record<string, any> | undefined;
  const context: Context = {
    systemPrompt: "You are a coding agent.",
    messages: [{ role: "user", content: "hi", timestamp: 0 }],
    tools: [{ name: "read", description: "Read a file.", parameters: Type.Object({ path: Type.String() }) }],
  };
  await completeSimple(model, stableContext(model, context), {
    apiKey: "k",
    sessionId: "s1",
    cacheRetention: run.cacheRetention,
    onPayload: (p) => {
      // As on the wire: a field set to undefined is not sent.
      seen = JSON.parse(JSON.stringify(p)) as Record<string, any>;
      throw new Error("stop before the network");
    },
  });
  if (!seen) throw new Error("no payload");
  return seen;
}

describe("cloud prompt cache (CONN-044)", () => {
  test("the catalog models exist", () => {
    expect(getModel("anthropic", CLAUDE as never)).toBeDefined();
    expect((getModel("openai", GPT as never) as { api?: string } | undefined)?.api).toBe("openai-responses");
  });

  test("Anthropic: cache_control on the system prompt, the last tool and the last message; the start is the same next turn", async () => {
    const { claude } = conns();
    const { manager: m } = await start([claude]);
    const { first, second } = await twoTurns(m, "claude", CLAUDE);
    expect(first.path).toBe("/v1/messages");
    expect(first.headers["x-api-key"]).toBe("sk-claude");
    const short = JSON.stringify({ type: "ephemeral" });
    const lastTool = first.body.tools.length - 1;
    expect(markers(first.body).sort()).toEqual([
      `messages[0].content[0]: ${short}`,
      `system[${first.body.system.length - 1}]: ${short}`,
      `tools[${lastTool}]: ${short}`,
    ]);
    // Next turn the marker moves to the newest user message; the earlier ones stay.
    expect(markers(second.body).sort()).toEqual([
      `messages[2].content[0]: ${short}`,
      `system[${second.body.system.length - 1}]: ${short}`,
      `tools[${lastTool}]: ${short}`,
    ]);
    // The start of the request, byte for byte: system prompt and tools as sent, the first turn's messages
    // without the moving marker.
    expect(JSON.stringify(second.body.system)).toBe(JSON.stringify(first.body.system));
    expect(JSON.stringify(second.body.tools)).toBe(JSON.stringify(first.body.tools));
    const n = first.body.messages.length;
    expect(JSON.stringify(withoutMarkers(second.body.messages.slice(0, n)))).toBe(JSON.stringify(withoutMarkers(first.body.messages)));
    expect(second.body.messages[n]).toMatchObject({ role: "assistant" });
  });

  test("Anthropic: a tool call and thinking in the history keep the start of the request across turns", async () => {
    const { claude } = conns();
    const { manager: m } = await start([claude]);
    cloud.anthropicQueue.push(ANTHROPIC_TOOL_CALL);
    const s = await m.create({ cwd: repo, prompt: "Show a.txt.", model: CLAUDE, connectionId: "claude", inPlace: true });
    await settled(m, s.id);
    m.prompt(s.id, "Thanks.");
    await settled(m, s.id);
    expect(m.get(s.id)?.status).toBe("done");
    // The call, the reply after the tool result, the next turn.
    expect(cloud.seen.length).toBe(3);
    const [a, b, c] = cloud.seen;
    expect(b!.body.messages[2].content[0]).toMatchObject({ type: "tool_result", tool_use_id: "toolu_1" });
    for (const [earlier, later] of [[a!, b!], [b!, c!], [a!, c!]] as const) {
      expect(JSON.stringify(later.body.system)).toBe(JSON.stringify(earlier.body.system));
      expect(JSON.stringify(later.body.tools)).toBe(JSON.stringify(earlier.body.tools));
      const n = earlier.body.messages.length;
      expect(JSON.stringify(withoutMarkers(later.body.messages.slice(0, n)))).toBe(JSON.stringify(withoutMarkers(earlier.body.messages)));
    }
    // The thinking went back with its signature, the same both times.
    expect(c!.body.messages[1].content[0]).toMatchObject({ type: "thinking", thinking: "Read it.", signature: "sig-1" });
  });

  test("OpenAI: prompt_cache_key is the session's, the same every turn and another for another session", async () => {
    const { oa } = conns();
    const { manager: m } = await start([oa]);
    const a = await twoTurns(m, "oa", GPT);
    const b = await twoTurns(m, "oa", GPT);
    expect(a.first.path).toBe("/v1/responses");
    expect(a.first.body.prompt_cache_key).toBe(a.id);
    expect(a.second.body.prompt_cache_key).toBe(a.id);
    expect(b.first.body.prompt_cache_key).toBe(b.id);
    expect(a.id).not.toBe(b.id);
    // Short retention: OpenAI's default in-memory cache, no `prompt_cache_retention`.
    expect(a.first.body).not.toHaveProperty("prompt_cache_retention");
    expect(a.first.headers["session_id"]).toBe(a.id);
    // The start of the request, byte for byte: instructions and tools, then the first turn's input.
    expect(JSON.stringify(a.second.body.instructions)).toBe(JSON.stringify(a.first.body.instructions));
    expect(JSON.stringify(a.second.body.tools)).toBe(JSON.stringify(a.first.body.tools));
    const n = a.first.body.input.length;
    expect(JSON.stringify(a.second.body.input.slice(0, n))).toBe(JSON.stringify(a.first.body.input));
  });

  test("a chip has its own cache key, stable across its turns", async () => {
    const { oa } = conns();
    const { manager: m } = await start([oa]);
    const parent = await m.create({ cwd: repo, prompt: "Hi.", model: GPT, connectionId: "oa" });
    await settled(m, parent.id);
    const chip = await m.startTask(parent.id, { title: "Chip", brief: "Do a thing." });
    await settled(m, chip.id);
    m.prompt(chip.id, "Again.");
    await settled(m, chip.id);
    // The chip's requests start with its brief; the parent's (its turn and the chip's reports) do not.
    const isChip = (r: Seen) => JSON.stringify(r.body.input[1]).includes("Do a thing.");
    const chipKeys = cloud.seen.filter(isChip).map((r) => r.body.prompt_cache_key);
    const parentKeys = cloud.seen.filter((r) => !isChip(r)).map((r) => r.body.prompt_cache_key);
    expect(chipKeys).toEqual([chip.id, chip.id]);
    expect(parentKeys.length).toBeGreaterThan(0);
    expect(new Set(parentKeys)).toEqual(new Set([parent.id]));
    expect(chip.id).not.toBe(parent.id);
  });

  test("the profile's retention: long asks for 1 hour (Anthropic) and 24 hours (OpenAI), none sends nothing", async () => {
    const { claude, oa } = conns();
    const { manager: m } = await start(
      [claude, oa],
      [
        { connectionId: "claude", modelId: CLAUDE, changes: { cacheRetention: "long" } },
        { connectionId: "oa", modelId: GPT, changes: { cacheRetention: "long" } },
        { connectionId: "oa", modelId: "gpt-4.1", changes: { cacheRetention: "none" } },
      ],
    );
    for (const [connectionId, model] of [["claude", CLAUDE], ["oa", GPT], ["oa", "gpt-4.1"]] as const) {
      const s = await m.create({ cwd: repo, prompt: "Hi.", model, connectionId, inPlace: true });
      await settled(m, s.id);
    }
    const [claudeLong, gptLong, gptNone] = cloud.seen;
    expect(markers(claudeLong!.body).every((x) => x.endsWith(JSON.stringify({ type: "ephemeral", ttl: "1h" })))).toBe(true);
    expect(markers(claudeLong!.body).length).toBe(3);
    expect(gptLong!.body).toMatchObject({ prompt_cache_retention: "24h" });
    expect(gptLong!.body.prompt_cache_key).toBeString();
    expect(gptNone!.body).not.toHaveProperty("prompt_cache_key");
    expect(gptNone!.body).not.toHaveProperty("prompt_cache_retention");
    expect(gptNone!.headers).not.toHaveProperty("session_id");
  });

  test("a cloud OpenAI-compatible URL gets what pi does for its format", async () => {
    const base = { type: "openai-compatible" as const, url: `${cloud.origin}/v1`, kind: "cloud" as const, keyRef: "k" };
    const { manager: m } = await start([
      { ...base, id: "or-msg", format: "messages" },
      { ...base, id: "or-resp", format: "responses" },
    ]);
    const msg = await twoTurns(m, "or-msg", "some/model");
    const resp = await twoTurns(m, "or-resp", "some/model");
    expect(markers(msg.first.body).length).toBe(3);
    expect(resp.first.body.prompt_cache_key).toBe(resp.id);
    expect(resp.second.body.prompt_cache_key).toBe(resp.id);
  });

  test("Claude on OpenRouter's Chat API: Anthropic markers, and the earlier user text keeps its form next turn", async () => {
    const router: ConnectionConfig = { id: "or", type: "openai-compatible", url: "https://openrouter.ai/api/v1", keyRef: "k" };
    const { model, run } = profiledModel(router, "anthropic/claude-sonnet-4.5", undefined);
    expect(run.cacheRetention).toBe("short");
    const payload = async (messages: Context["messages"]): Promise<Record<string, any>> => {
      let seen: Record<string, any> | undefined;
      const context: Context = { systemPrompt: "You are a coding agent.", messages, tools: [{ name: "read", description: "Read a file.", parameters: Type.Object({ path: Type.String() }) }] };
      await completeSimple(model, stableContext(model, context), {
        apiKey: "k",
        sessionId: "s1",
        cacheRetention: run.cacheRetention,
        onPayload: (p) => {
          seen = structuredClone(p) as Record<string, any>;
          throw new Error("stop before the network");
        },
      });
      return seen!;
    };
    const user = (text: string) => ({ role: "user" as const, content: text, timestamp: 0 });
    const reply = {
      role: "assistant" as const,
      content: [{ type: "text" as const, text: "" }],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "stop" as const,
      timestamp: 0,
    };
    const first = await payload([user("one")]);
    const second = await payload([user("one"), reply, user("two")]);
    expect(markers(first).length).toBe(3);
    expect(markers(second).length).toBe(3);
    expect(JSON.stringify(withoutMarkers(second.messages.slice(0, 2)))).toBe(JSON.stringify(withoutMarkers(first.messages)));
    expect(JSON.stringify(second.tools)).toBe(JSON.stringify(first.tools));
  });

  test("a cloud OpenAI-compatible Chat asks for usage in streaming, and the cached tokens reach the session", async () => {
    const { manager: m } = await start([{ id: "or", type: "openai-compatible", url: `${cloud.origin}/v1`, kind: "cloud", keyRef: "k" }]);
    const s = await twoTurns(m, "or", "some/model");
    expect(s.first.body.stream_options).toEqual({ include_usage: true });
    // A cloud Chat that is neither OpenAI nor OpenRouter gets no cache key by default (POLISH-072).
    expect(s.first.body).not.toHaveProperty("prompt_cache_key");
  });

  test("a profile flag turns the Chat cache key on for a cloud proxy, the session's on every turn (POLISH-072)", async () => {
    const { manager: m } = await start(
      [{ id: "px", type: "openai-compatible", url: `${cloud.origin}/v1`, kind: "cloud", keyRef: "k" }],
      [{ connectionId: "px", modelId: "gpt-5", changes: { compat: { sendPromptCacheKey: true } } }],
    );
    const s = await twoTurns(m, "px", "gpt-5");
    expect(s.first.body.prompt_cache_key).toBe(s.id);
    expect(s.second.body.prompt_cache_key).toBe(s.id);
    expect(m.get(s.id)?.usage).toEqual({ input: 100, output: 6, cacheRead: 200, cacheWrite: 0, totalTokens: 306 });
  });

  test("local connections get no cloud cache parameters, in any format", async () => {
    const base = { type: "openai-compatible" as const, url: `${cloud.origin}/v1` };
    const { manager: m } = await start([
      { ...base, id: "local", format: "chat" },
      { ...base, id: "loc-resp", format: "responses" },
      { ...base, id: "loc-msg", format: "messages" },
    ]);
    for (const connectionId of ["local", "loc-resp", "loc-msg"]) await twoTurns(m, connectionId, "qwen");
    expect(cloud.seen.map((r) => r.path)).toEqual([
      "/v1/chat/completions",
      "/v1/chat/completions",
      "/v1/responses",
      "/v1/responses",
      "/v1/messages",
      "/v1/messages",
    ]);
    // Usage in streaming stays off for local servers (SPEC 4.3).
    expect(cloud.seen[0]!.body).not.toHaveProperty("stream_options");
    for (const r of cloud.seen) {
      expect(markers(r.body)).toEqual([]);
      expect(r.body).not.toHaveProperty("prompt_cache_retention");
      for (const h of ["session_id", "x-session-affinity"]) expect(r.headers).not.toHaveProperty(h);
      // Responses keeps the session's key as before CONN-044: LM Studio caches by it.
      if (r.path.endsWith("/responses")) expect(r.body.prompt_cache_key).toBeString();
      else expect(r.body).not.toHaveProperty("prompt_cache_key");
    }
    // The start of a local request is stable too (llama.cpp and LM Studio reuse their KV cache by prefix).
    const [c1, c2] = cloud.seen;
    const n = c1!.body.messages.length;
    expect(JSON.stringify(c2!.body.messages.slice(0, n))).toBe(JSON.stringify(c1!.body.messages));
    expect(JSON.stringify(c2!.body.tools)).toBe(JSON.stringify(c1!.body.tools));
  });

  test("a local connection on an OpenAI URL gets no cloud cache parameters, in any format (POLISH-072)", async () => {
    const local: ConnectionConfig = { id: "proxy", type: "openai-compatible", url: "https://api.openai.com/v1", kind: "local" };
    const chat = await payloadOf(local, "gpt-5", { format: "chat" });
    expect(chat.prompt_cache_key).toBeUndefined();
    // A profile saved while the connection was cloud, with the flag on, does not bring the key back.
    expect((await payloadOf(local, "gpt-5", { format: "chat", compat: { sendPromptCacheKey: true } })).prompt_cache_key).toBeUndefined();
    expect(chat.prompt_cache_retention).toBeUndefined();
    expect(markers(chat)).toEqual([]);
    const messages = await payloadOf(local, "gpt-5", { format: "messages" });
    expect(markers(messages)).toEqual([]);
    // Responses keeps the session's routing key as for any local server (CONN-044), with no retention.
    const responses = await payloadOf(local, "gpt-5", { format: "responses" });
    expect(responses.prompt_cache_key).toBe("s1");
    expect(responses.prompt_cache_retention).toBeUndefined();
  });

  test("cloud Chat: OpenAI gets the cache key, Groq does not, a proxy by the profile flag (POLISH-072)", async () => {
    const openaiChat: ConnectionConfig = { id: "oc", type: "openai-compatible", url: "https://api.openai.com/v1", keyRef: "k" };
    expect((await payloadOf(openaiChat, "gpt-5")).prompt_cache_key).toBe("s1");
    const groq: ConnectionConfig = { id: "groq", type: "openai-compatible", url: "https://api.groq.com/openai/v1", keyRef: "k" };
    const groqChat = await payloadOf(groq, "llama-3.3-70b");
    expect(groqChat).not.toHaveProperty("prompt_cache_key");
    expect(groqChat).not.toHaveProperty("prompt_cache_retention");
    expect(markers(groqChat)).toEqual([]);
    const proxy: ConnectionConfig = { id: "proxy", type: "openai-compatible", url: "https://llm-proxy.example.com/v1", kind: "cloud", keyRef: "k" };
    expect(await payloadOf(proxy, "gpt-5")).not.toHaveProperty("prompt_cache_key");
    const chat = await payloadOf(proxy, "gpt-5", { compat: { sendPromptCacheKey: true } });
    expect(chat.prompt_cache_key).toBe("s1");
    expect(chat).not.toHaveProperty("prompt_cache_retention");
    expect(markers(chat)).toEqual([]);
    // Long retention: the key, and 24 hours where the profile says the server supports it.
    const long = await payloadOf(proxy, "gpt-5", { cacheRetention: "long", compat: { sendPromptCacheKey: true, supportsLongCacheRetention: true } });
    expect(long.prompt_cache_key).toBe("s1");
    expect(long.prompt_cache_retention).toBe("24h");
    // A profile with long retention its server supports keeps the key it had before, without the flag;
    // the flag off takes it away.
    const longOnly = await payloadOf(proxy, "gpt-5", { cacheRetention: "long", compat: { supportsLongCacheRetention: true } });
    expect(longOnly.prompt_cache_key).toBe("s1");
    expect(longOnly.prompt_cache_retention).toBe("24h");
    const longOff = await payloadOf(proxy, "gpt-5", { cacheRetention: "long", compat: { sendPromptCacheKey: false, supportsLongCacheRetention: true } });
    expect(longOff).not.toHaveProperty("prompt_cache_key");
  });

  test("LM Studio gets nothing cloud in Chat, Claude on OpenRouter's Chat its markers and the key (POLISH-072)", async () => {
    const lm: ConnectionConfig = { id: "lm", type: "lmstudio", url: "http://127.0.0.1:1234/v1" };
    const chat = await payloadOf(lm, "qwen");
    expect(chat.prompt_cache_key).toBeUndefined();
    expect(chat.prompt_cache_retention).toBeUndefined();
    expect(markers(chat)).toEqual([]);
    const router: ConnectionConfig = { id: "or", type: "openai-compatible", url: "https://openrouter.ai/api/v1", keyRef: "k" };
    const claude = await payloadOf(router, "anthropic/claude-sonnet-4.5");
    expect(markers(claude).length).toBe(3);
    expect(claude.prompt_cache_key).toBe("s1");
  });

  test("a profile cannot turn the cloud cache on for a local connection", async () => {
    const { manager: _m, client } = await start([{ id: "local", type: "openai-compatible", url: `${cloud.origin}/v1` }]);
    client.send({ t: "profiles.set", reqId: "p1", connectionId: "local", modelId: "qwen", changes: { cacheRetention: "short" } });
    const err = await client.waitFor("error", (x) => x.reqId === "p1");
    expect(err).toMatchObject({ code: "profile_invalid", params: { field: "cacheRetention", kind: "local" } });
    client.send({ t: "profiles.get", reqId: "p2", connectionId: "local", modelId: "qwen" });
    expect((await client.waitFor("profile", (x) => x.reqId === "p2")).defaults?.cacheRetention).toBe("none");
    // Nor the Chat cache key (POLISH-072); turning it off is fine.
    client.send({ t: "profiles.set", reqId: "p3", connectionId: "local", modelId: "qwen", changes: { compat: { sendPromptCacheKey: true } } });
    expect(await client.waitFor("error", (x) => x.reqId === "p3")).toMatchObject({ code: "profile_invalid", params: { field: "compat.sendPromptCacheKey", kind: "local" } });
    client.send({ t: "profiles.set", reqId: "p4", connectionId: "local", modelId: "qwen", changes: { compat: { sendPromptCacheKey: false } } });
    await client.waitFor("profile", (x) => x.reqId === "p4");
  });

  test("cache usage reaches the client: on each reply and summed on the session", async () => {
    const { claude, oa } = conns();
    const { manager: m, client } = await start([claude, oa]);
    const a = await twoTurns(m, "claude", CLAUDE);
    const replies = client.received.flatMap((x) =>
      x.t === "message" && x.id === a.id && x.message.role === "assistant" ? [x.message as Extract<ChatMessage, { role: "assistant" }>] : [],
    );
    expect(replies.map((r) => r.usage)).toEqual([
      { input: 5, output: 3, cacheRead: 100, cacheWrite: 20, totalTokens: 128 },
      { input: 5, output: 3, cacheRead: 100, cacheWrite: 20, totalTokens: 128 },
    ]);
    const last = client.received.filter((x) => x.t === "session" && x.session.id === a.id).at(-1);
    expect(last).toMatchObject({ session: { usage: { input: 10, output: 6, cacheRead: 200, cacheWrite: 40, totalTokens: 256 } } });
    expect(m.snapshot(a.id).filter((x) => x.role === "assistant").map((x) => (x as { usage?: unknown }).usage)).toHaveLength(2);

    // OpenAI counts cached tokens inside the prompt: pi splits them out.
    const b = await twoTurns(m, "oa", GPT);
    expect(m.get(b.id)?.usage).toEqual({ input: 100, output: 6, cacheRead: 200, cacheWrite: 0, totalTokens: 306 });
  });
});
