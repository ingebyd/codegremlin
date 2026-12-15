// `setModel` over the socket (POLISH-085): its answer and errors, and a history with signed reasoning carried
// between the three formats (Anthropic Messages, OpenAI Responses, Chat Completions) through the real pi-ai
// providers to a stand-in server.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConnectionRegistry } from "./connection-registry.ts";
import type { ConnectionConfig } from "./connections.ts";
import { MemoryKeyStore } from "./keystore.ts";
import { ProfileRegistry } from "./profiles.ts";
import { systemPromptBuilder } from "./prompts/index.ts";
import type { ModelInfo, ServerMessage } from "./protocol.ts";
import { startServer, type DaemonServer } from "./server.ts";
import { sessionModelHooks } from "./session-models.ts";
import { SessionManager } from "./sessions.ts";
import { TEST_TOKEN, TestClient } from "./testing/ws-client.ts";

const CLAUDE = "claude-sonnet-4-5";
const GPT = "gpt-5";

function sse(events: { event?: string; data: unknown }[]): string {
  return events
    .map((e) => `${e.event ? `event: ${e.event}\n` : ""}data: ${typeof e.data === "string" ? e.data : JSON.stringify(e.data)}\n\n`)
    .join("");
}

/** Anthropic Messages: signed thinking «Plan A.», then «One.». */
const ANTHROPIC_SIGNED = sse([
  {
    event: "message_start",
    data: {
      type: "message_start",
      message: { id: "msg_1", type: "message", role: "assistant", model: CLAUDE, content: [], stop_reason: null, usage: { input_tokens: 5, output_tokens: 0 } },
    },
  },
  { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } } },
  { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Plan A." } } },
  { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "SIG-ANTHROPIC" } } },
  { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
  { event: "content_block_start", data: { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } } },
  { event: "content_block_delta", data: { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "One." } } },
  { event: "content_block_stop", data: { type: "content_block_stop", index: 1 } },
  { event: "message_delta", data: { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } } },
  { event: "message_stop", data: { type: "message_stop" } },
]);

/** Anthropic Messages: «Four.». */
const ANTHROPIC_PLAIN = sse([
  {
    event: "message_start",
    data: {
      type: "message_start",
      message: { id: "msg_4", type: "message", role: "assistant", model: CLAUDE, content: [], stop_reason: null, usage: { input_tokens: 5, output_tokens: 0 } },
    },
  },
  { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } },
  { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Four." } } },
  { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
  { event: "message_delta", data: { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } } },
  { event: "message_stop", data: { type: "message_stop" } },
]);

/** OpenAI Responses: an encrypted reasoning item (summary «Plan B.»), then «Two.». */
const RESPONSES_SIGNED = sse([
  { data: { type: "response.created", response: { id: "resp_1" } } },
  { data: { type: "response.output_item.added", output_index: 0, item: { type: "reasoning", id: "rs_1", summary: [] } } },
  { data: { type: "response.reasoning_summary_part.added", item_id: "rs_1", output_index: 0, summary_index: 0, part: { type: "summary_text", text: "" } } },
  { data: { type: "response.reasoning_summary_text.delta", item_id: "rs_1", output_index: 0, summary_index: 0, delta: "Plan B." } },
  {
    data: {
      type: "response.output_item.done",
      output_index: 0,
      item: { type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: "Plan B." }], encrypted_content: "ENC-OPENAI" },
    },
  },
  { data: { type: "response.output_item.added", output_index: 1, item: { type: "message", id: "msg_2", role: "assistant", status: "in_progress", content: [] } } },
  { data: { type: "response.content_part.added", item_id: "msg_2", output_index: 1, content_index: 0, part: { type: "output_text", text: "", annotations: [] } } },
  { data: { type: "response.output_text.delta", item_id: "msg_2", output_index: 1, content_index: 0, delta: "Two." } },
  {
    data: {
      type: "response.output_item.done",
      output_index: 1,
      item: { type: "message", id: "msg_2", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Two.", annotations: [] }] },
    },
  },
  {
    data: {
      type: "response.completed",
      response: { id: "resp_1", status: "completed", usage: { input_tokens: 10, output_tokens: 3, total_tokens: 13 } },
    },
  },
]);

/** Chat Completions: `reasoning_content` «Plan C.», then «Three.». */
const CHAT_REASONING = sse([
  { data: { id: "c1", object: "chat.completion.chunk", model: "m", choices: [{ index: 0, delta: { reasoning_content: "Plan C." } }] } },
  { data: { id: "c1", object: "chat.completion.chunk", model: "m", choices: [{ index: 0, delta: { content: "Three." } }] } },
  { data: { id: "c1", object: "chat.completion.chunk", model: "m", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 } } },
  { data: "[DONE]" },
]);

interface Seen {
  path: string;
  body: Record<string, any>;
}

/** A stand-in for the three formats: records every POST, answers from a queue per path. */
function startCloud() {
  const seen: Seen[] = [];
  const queues: Record<string, string[]> = { messages: [], responses: [], chat: [] };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      if (req.method !== "POST") return new Response("not found", { status: 404 });
      seen.push({ path, body: (await req.json()) as Record<string, any> });
      const kind = path.endsWith("/messages") ? "messages" : path.endsWith("/responses") ? "responses" : "chat";
      const reply = queues[kind]!.shift();
      if (!reply) return new Response("no reply queued", { status: 500 });
      return new Response(reply, { headers: { "content-type": "text/event-stream" } });
    },
  });
  return { seen, queues, origin: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) };
}

let root: string;
let cloud: ReturnType<typeof startCloud>;
let manager: SessionManager | undefined;
let server: DaemonServer | undefined;
const clients: TestClient[] = [];

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "gremlin-setmodel-")));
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

const model = (id: string): ModelInfo => ({ id, contextWindow: 200_000 });

/**
 * The daemon as `index.ts` wires it, with the real pi-ai providers, on `connections`; each connection's server
 * lists the models in `lists` (absent: it does not answer).
 */
async function start(connections: ConnectionConfig[], lists: Record<string, string[]>, slow: Record<string, number> = {}) {
  const path = join(root, "config.json");
  await writeFile(path, JSON.stringify({ connections }));
  const keys = new MemoryKeyStore();
  for (const c of connections) if (c.keyRef) keys.keys.set(c.keyRef, `sk-${c.id}`);
  const { registry } = await ConnectionRegistry.load({ path, keys, llmUrl: `${cloud.origin}/v1` });
  const profiles = ProfileRegistry.inMemory(registry);
  const hooks = sessionModelHooks(registry, {
    profiles,
    probe: async (c) => {
      if (slow[c.id]) await Bun.sleep(slow[c.id]!);
      return lists[c.id] ? { online: true, models: lists[c.id]!.map(model) } : { online: false, models: [] };
    },
  });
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
    profiles,
    probeConnection: hooks.probeConnection,
    llmUrl: `${cloud.origin}/v1`,
    token: TEST_TOKEN,
  });
  const client = await TestClient.connect(server.url);
  clients.push(client);
  client.send({ t: "hello", token: TEST_TOKEN });
  const init = await client.waitFor("init");
  return { manager, client, init };
}

async function settled(m: SessionManager, id: string): Promise<void> {
  for (let i = 0; i < 400; i++) {
    const s = m.get(id)?.status;
    if (s === "done" || s === "error") return;
    await Bun.sleep(5);
  }
  throw new Error(`session ${id} did not finish: ${m.get(id)?.status}`);
}

let req = 0;
/** Sends `setModel` and waits for its answer: `modelSet` or the error with its `reqId`. */
async function setModel(client: TestClient, id: string, connectionId: string, modelId: string): Promise<ServerMessage> {
  const reqId = `r${++req}`;
  client.send({ t: "setModel", reqId, id, connectionId, modelId });
  return Promise.race([client.waitFor("modelSet", (m) => m.reqId === reqId, 5000), client.waitFor("error", (m) => m.reqId === reqId, 5000)]);
}

const conns = (): Record<"claude" | "oa" | "nokey" | "local", ConnectionConfig> => ({
  claude: { id: "claude", type: "anthropic", url: cloud.origin, keyRef: "claude" },
  oa: { id: "oa", type: "openai", url: `${cloud.origin}/v1`, keyRef: "oa" },
  nokey: { id: "nokey", type: "openai", url: `${cloud.origin}/v1` },
  local: { id: "local", type: "openai-compatible", url: `${cloud.origin}/v1`, format: "chat" },
});

describe("setModel over the socket", () => {
  test("answers modelSet; every client hears the session and the transcript entry", async () => {
    const c = conns();
    const { manager: m, client } = await start([c.local, c.oa], { local: ["m", "m2"], oa: [GPT] });
    cloud.queues.chat!.push(CHAT_REASONING);
    const s = await m.create({ cwd: root, prompt: "hi", model: "m", connectionId: "local", inPlace: true });
    await settled(m, s.id);
    const answer = await setModel(client, s.id, "local", "m2");
    expect(answer).toEqual({ t: "modelSet", reqId: expect.any(String), id: s.id, model: { connectionId: "local", modelId: "m2" }, pending: false });
    await client.waitFor("session", (e) => e.session.id === s.id && e.session.model.modelId === "m2");
    await client.waitFor("message", (e) => e.id === s.id && e.message.role === "modelChange");
  });

  test("a prompt sent right after setModel waits for the change (codex round 1)", async () => {
    const c = conns();
    const { manager: m, client } = await start([c.local, { ...c.local, id: "slow" }], { local: ["m"], slow: ["m"] }, { slow: 300 });
    cloud.queues.chat!.push(CHAT_REASONING, CHAT_REASONING);
    const s = await m.create({ cwd: root, prompt: "hi", model: "m", connectionId: "local", inPlace: true });
    await settled(m, s.id);
    client.send({ t: "setModel", reqId: "change", id: s.id, connectionId: "slow", modelId: "m" });
    client.send({ t: "prompt", reqId: "p", id: s.id, text: "next" });
    await client.waitFor("modelSet", (x) => x.reqId === "change", 5000);
    for (let i = 0; i < 400 && cloud.seen.length < 2; i++) await Bun.sleep(5);
    await settled(m, s.id);
    // The prompt's turn ran on the new connection: its user message comes after the change in the transcript.
    expect(m.snapshot(s.id).map((x) => x.role)).toEqual(["user", "assistant", "modelChange", "user", "assistant"]);
  });

  test("an abort drops a prompt waiting behind a model change (codex round 2)", async () => {
    const c = conns();
    const { manager: m, client } = await start([c.local, { ...c.local, id: "slow" }], { local: ["m"], slow: ["m"] }, { slow: 300 });
    cloud.queues.chat!.push(CHAT_REASONING, CHAT_REASONING);
    const s = await m.create({ cwd: root, prompt: "hi", model: "m", connectionId: "local", inPlace: true });
    await settled(m, s.id);
    client.send({ t: "setModel", reqId: "change", id: s.id, connectionId: "slow", modelId: "m" });
    client.send({ t: "prompt", reqId: "p", id: s.id, text: "next" });
    client.send({ t: "abort", reqId: "a", id: s.id });
    await client.waitFor("modelSet", (x) => x.reqId === "change", 5000);
    await Bun.sleep(100);
    expect(cloud.seen).toHaveLength(1);
    expect(m.snapshot(s.id).map((x) => x.role)).toEqual(["user", "assistant", "modelChange"]);
  });

  test("an abort drops a resume waiting behind a model change: the asking client gets an error with its reqId (REL-242)", async () => {
    const c = conns();
    const { manager: m, client } = await start([c.local, { ...c.local, id: "slow" }], { local: ["m"], slow: ["m"] }, { slow: 300 });
    cloud.queues.chat!.push(CHAT_REASONING, CHAT_REASONING);
    const s = await m.create({ cwd: root, prompt: "hi", model: "m", connectionId: "local", inPlace: true });
    await settled(m, s.id);
    (m as unknown as { setStatus(s: unknown, st: string): void }).setStatus((m as unknown as { require(id: string): unknown }).require(s.id), "stopped");
    client.send({ t: "setModel", reqId: "change", id: s.id, connectionId: "slow", modelId: "m" });
    client.send({ t: "resume", reqId: "r", id: s.id });
    client.send({ t: "abort", reqId: "a", id: s.id });
    expect(await client.waitFor("error", (x) => x.reqId === "r", 5000)).toMatchObject({ code: "aborted" });
    await Bun.sleep(50);
    expect(client.received.some((x) => x.t === "resumed")).toBe(false);
    expect(cloud.seen).toHaveLength(1);
    expect(m.get(s.id)!.status).toBe("stopped");
  });

  test("errors by code: unknown session and connection, a model the server does not list, no key, a cloud model not in the catalog", async () => {
    const c = conns();
    const { manager: m, client } = await start([c.local, c.oa, c.nokey], { local: ["m"], oa: [GPT], nokey: [GPT] });
    cloud.queues.chat!.push(CHAT_REASONING);
    const s = await m.create({ cwd: root, prompt: "hi", model: "m", connectionId: "local", inPlace: true });
    await settled(m, s.id);
    expect(await setModel(client, "nope", "local", "m")).toMatchObject({ t: "error", code: "unknown_session", params: { id: "nope" } });
    expect(await setModel(client, s.id, "gone", "m")).toMatchObject({ t: "error", code: "unknown_connection", params: { id: "gone" } });
    expect(await setModel(client, s.id, "local", "other")).toMatchObject({ t: "error", code: "model_not_found", params: { connectionId: "local", modelId: "other" } });
    expect(await setModel(client, s.id, "nokey", GPT)).toMatchObject({ t: "error", code: "api_key_required", params: { id: "nokey" } });
    expect(await setModel(client, s.id, "oa", "gpt-nope")).toMatchObject({ t: "error", code: "unknown_model", params: { connectionId: "oa", modelId: "gpt-nope" } });
    expect(m.get(s.id)!.model).toEqual({ connectionId: "local", modelId: "m" });
  });

  test("a server that does not answer: the change is taken, the session waits for it", async () => {
    const c = conns();
    const { manager: m, client } = await start([c.local, { ...c.local, id: "down" }], { local: ["m"] });
    cloud.queues.chat!.push(CHAT_REASONING);
    const s = await m.create({ cwd: root, prompt: "hi", model: "m", connectionId: "local", inPlace: true });
    await settled(m, s.id);
    expect(await setModel(client, s.id, "down", "m")).toMatchObject({ t: "modelSet", model: { connectionId: "down", modelId: "m" } });
  });
});

describe("signed reasoning across formats", () => {
  test("Messages → Responses → Chat → Messages: no provider gets another's signature; reasoning goes as text", async () => {
    const c = conns();
    const { manager: m, client } = await start([c.claude, c.oa, c.local], { claude: [CLAUDE], oa: [GPT], local: ["m"] });
    cloud.queues.messages!.push(ANTHROPIC_SIGNED, ANTHROPIC_PLAIN);
    cloud.queues.responses!.push(RESPONSES_SIGNED);
    cloud.queues.chat!.push(CHAT_REASONING);

    const s = await m.create({ cwd: root, prompt: "one", model: CLAUDE, connectionId: "claude", inPlace: true });
    await settled(m, s.id);
    expect(m.get(s.id)!.status).toBe("done");

    // Responses: Anthropic's signed thinking is no reasoning item, its text is there.
    expect(await setModel(client, s.id, "oa", GPT)).toMatchObject({ t: "modelSet" });
    m.prompt(s.id, "two");
    await settled(m, s.id);
    expect(m.get(s.id)!.status).toBe("done");
    const responses = cloud.seen.at(-1)!;
    expect(responses.path).toBe("/v1/responses");
    const responsesText = JSON.stringify(responses.body);
    expect(responsesText).not.toContain("SIG-ANTHROPIC");
    expect(responsesText).toContain("Plan A.");
    expect((responses.body.input as any[]).filter((i) => i.type === "reasoning")).toEqual([]);
    // Each item of the input has its own id (codex round 2: thinking and text of one reply were both `msg_1`).
    const itemIds = (responses.body.input as any[]).map((i) => i.id).filter(Boolean);
    expect(new Set(itemIds).size).toBe(itemIds.length);

    // Chat: neither signature, both reasonings as text, no reasoning field of another model.
    expect(await setModel(client, s.id, "local", "m")).toMatchObject({ t: "modelSet" });
    m.prompt(s.id, "three");
    await settled(m, s.id);
    expect(m.get(s.id)!.status).toBe("done");
    const chat = cloud.seen.at(-1)!;
    expect(chat.path).toBe("/v1/chat/completions");
    const chatText = JSON.stringify(chat.body);
    expect(chatText).not.toContain("SIG-ANTHROPIC");
    expect(chatText).not.toContain("ENC-OPENAI");
    expect(chatText).toContain("Plan A.");
    expect(chatText).toContain("Plan B.");
    for (const msg of chat.body.messages as any[]) {
      expect(msg.reasoning_content).toBeUndefined();
      expect(msg.reasoning_details).toBeUndefined();
    }

    // Back to Messages: its own signed thinking goes back signed (the same model), the others as text only.
    expect(await setModel(client, s.id, "claude", CLAUDE)).toMatchObject({ t: "modelSet" });
    m.prompt(s.id, "four");
    await settled(m, s.id);
    expect(m.get(s.id)!.status).toBe("done");
    const messages = cloud.seen.at(-1)!;
    expect(messages.path).toBe("/v1/messages");
    const messagesText = JSON.stringify(messages.body);
    expect(messagesText).not.toContain("ENC-OPENAI");
    const blocks = (messages.body.messages as any[]).filter((x) => x.role === "assistant").flatMap((x) => (Array.isArray(x.content) ? x.content : []));
    const thinking = blocks.filter((b) => b.type === "thinking");
    expect(thinking).toEqual([{ type: "thinking", thinking: "Plan A.", signature: "SIG-ANTHROPIC" }]);
    expect(messagesText).toContain("Plan B.");
    expect(messagesText).toContain("Plan C.");
    expect(blocks.some((b) => b.type === "redacted_thinking")).toBe(false);

    // The transcript has the three changes where they happened.
    expect(m.snapshot(s.id).map((x) => x.role)).toEqual([
      "user",
      "assistant",
      "modelChange",
      "user",
      "assistant",
      "modelChange",
      "user",
      "assistant",
      "modelChange",
      "user",
      "assistant",
    ]);
  });
});
