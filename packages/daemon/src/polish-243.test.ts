// POLISH-243: a reply the model ended at the reply length limit (stop reason `length` that is not a context overflow).
// The turn still ends `done`, but the cut reply is marked (`ChatMessage.lengthCut`, saved with the transcript) and so is
// the turn's outcome (`SessionMeta.lengthCut`, saved with the session); a chip's report says so too.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage, Model } from "@mariozechner/pi-ai";
import { localModel } from "./models.ts";
import { PROTOCOL_VERSION, type ChatMessage, type SessionMeta } from "./protocol.ts";
import { startServer, type DaemonServer } from "./server.ts";
import type { RunSettings } from "./profiles.ts";
import { SessionManager, adaptiveThinking, lengthCutOf, lengthCutText, replyLengthCut, subagentReportText, taskReportText, type SessionRecord } from "./sessions.ts";
import { streamSimpleAnthropic } from "@mariozechner/pi-ai/anthropic";
import { SessionStore } from "./store.ts";
import { createFakeLlm, type FakeLlm } from "./testing/fake-llm.ts";
import { TEST_TOKEN, TestClient } from "./testing/ws-client.ts";
import { createTools } from "./tools/index.ts";

function reply(content: AssistantMessage["content"], output = 0): AssistantMessage {
  return {
    role: "assistant",
    content,
    api: "openai-completions",
    provider: "local",
    model: "m",
    usage: { input: 0, output, cacheRead: 0, cacheWrite: 0, totalTokens: output, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "length",
    timestamp: 0,
  };
}

describe("length cut: pure helpers", () => {
  test("tokens: the server's output count, else the request's reply length, else none", () => {
    expect(replyLengthCut(reply([{ type: "text", text: "half a sent" }], 8192), 4096)).toEqual({ tokens: 8192 });
    expect(replyLengthCut(reply([{ type: "text", text: "half a sent" }]), 4096)).toEqual({ tokens: 4096 });
    expect(replyLengthCut(reply([{ type: "text", text: "half a sent" }]), undefined)).toEqual({});
  });

  test("the whole limit went to reasoning: thinking with no or almost no visible text", () => {
    // The real case: 24k characters of thinking, 46 of text.
    const thinking = "x".repeat(24_000);
    expect(replyLengthCut(reply([{ type: "thinking", thinking }, { type: "text", text: "a".repeat(46) }], 8192), 8192)).toEqual({ tokens: 8192, reasoning: true });
    expect(replyLengthCut(reply([{ type: "thinking", thinking }]), 8192)).toEqual({ tokens: 8192, reasoning: true });
    // A real answer after the thinking: cut, but not by reasoning.
    expect(replyLengthCut(reply([{ type: "thinking", thinking }, { type: "text", text: "a".repeat(201) }]), 8192)).toEqual({ tokens: 8192 });
    // A signed reasoning block without its text still counts (codex round 2); an empty unsigned one does not.
    expect(replyLengthCut(reply([{ type: "thinking", thinking: "", thinkingSignature: "sig" }]), 8192)).toEqual({ tokens: 8192, reasoning: true });
    expect(replyLengthCut(reply([{ type: "thinking", thinking: "  " }]), 8192)).toEqual({ tokens: 8192 });
    // No thinking at all: a plain cut, however short the text.
    expect(replyLengthCut(reply([{ type: "text", text: "" }]), 8192)).toEqual({ tokens: 8192 });
  });

  test("reasoning left in the text (<think>) is reasoning, not visible text (REL-242)", () => {
    const thinking = "x".repeat(24_000);
    expect(replyLengthCut(reply([{ type: "text", text: `<think>${thinking}` }], 8192), 8192)).toEqual({ tokens: 8192, reasoning: true });
    expect(replyLengthCut(reply([{ type: "text", text: `<think>${thinking}</think>\nSure, here` }], 8192), 8192)).toEqual({ tokens: 8192, reasoning: true });
    // A real answer after it, or an empty block: an ordinary cut.
    expect(replyLengthCut(reply([{ type: "text", text: `<think>${thinking}</think>${"a".repeat(201)}` }], 8192), 8192)).toEqual({ tokens: 8192 });
    expect(replyLengthCut(reply([{ type: "text", text: "<think>\n</think>Half" }], 8192), 8192)).toEqual({ tokens: 8192 });
  });

  test("a reply with a tool call is no cut: the turn went on with the call", () => {
    expect(replyLengthCut(reply([{ type: "text", text: "a" }, { type: "toolCall", id: "c", name: "read", arguments: {} }]), 8192)).toBeUndefined();
  });

  test("a saved cut is checked field by field", () => {
    expect(lengthCutOf({ tokens: 8192, reasoning: true })).toEqual({ tokens: 8192, reasoning: true });
    expect(lengthCutOf({})).toEqual({});
    // A bad field: not a cut of unknown length, no cut at all (REL-242).
    expect(lengthCutOf({ tokens: -1 })).toBeUndefined();
    expect(lengthCutOf({ tokens: 1.5 })).toBeUndefined();
    expect(lengthCutOf({ tokens: "8192" })).toBeUndefined();
    expect(lengthCutOf({ tokens: 8192, reasoning: "yes" })).toBeUndefined();
    expect(lengthCutOf(null)).toBeUndefined();
    expect(lengthCutOf("cut")).toBeUndefined();
    expect(lengthCutOf([])).toBeUndefined();
  });

  test("a chip's report tells the parent the result is cut", () => {
    const base = { kind: "taskReport" as const, taskId: "c1", title: "Chip", status: "done" as const, branch: null, recap: "Half of it" };
    expect(taskReportText(base)).not.toContain("length limit");
    const cut = taskReportText({ ...base, lengthCut: { tokens: 8192 } });
    expect(cut).toContain("The reply hit the reply length limit (8192 tokens): the result below is cut mid-reply.");
    expect(cut).toContain("Result:\nHalf of it");
    expect(lengthCutText({ tokens: 8192, reasoning: true })).toContain("spent the whole limit on reasoning");
    expect(lengthCutText({})).toBe("The reply hit the reply length limit: the result below is cut mid-reply.");
    // A subagent's report says so too (codex round 1).
    expect(subagentReportText({ ...base, subagent: true, lengthCut: { tokens: 50, reasoning: true } })).toContain("spent the whole limit on reasoning");
    expect(subagentReportText({ ...base, subagent: true })).not.toContain("length limit");
  });
});

let root: string;
let project: string;
let store: SessionStore<SessionRecord>;
const servers: DaemonServer[] = [];
const clients: TestClient[] = [];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "agent-polish-243-"));
  project = join(root, "project");
  store = new SessionStore<SessionRecord>(join(root, "home", "sessions"));
});

afterEach(async () => {
  for (const c of clients.splice(0)) c.close();
  for (const s of servers.splice(0)) await s.stop();
  await rm(root, { recursive: true, force: true });
});

async function startDaemon(llm: FakeLlm) {
  const manager = new SessionManager({
    streamFn: llm.streamFn,
    modelFactory: (id) => localModel(id, 32_768, "http://llm.test/v1"),
    toolsFactory: createTools,
    store,
    taskTools: false,
  });
  await manager.restore();
  const server = startServer({
    manager,
    port: 0,
    probeModels: async () => ({ online: true, models: [{ id: "fake-model", contextWindow: 32_768 }] }),
    llmUrl: "http://llm.test/v1",
    token: TEST_TOKEN,
  });
  servers.push(server);
  const client = await TestClient.connect(server.url);
  clients.push(client);
  client.send({ t: "hello", token: TEST_TOKEN });
  const init = await client.waitFor("init");
  return { manager, server, client, init };
}

async function stopDaemon(d: Awaited<ReturnType<typeof startDaemon>>): Promise<void> {
  const drained = d.manager.shutdown();
  await d.server.stop();
  await drained;
}

type Assistant = Extract<ChatMessage, { role: "assistant" }>;
const assistants = (messages: ChatMessage[]): Assistant[] => messages.filter((m): m is Assistant => m.role === "assistant");

/** Starts a session with `prompt` and waits for its turn to end `done`: the session as the client got it then. */
async function turn(d: Awaited<ReturnType<typeof startDaemon>>, prompt: string): Promise<SessionMeta> {
  d.client.send({ t: "create", inPlace: true, reqId: "r1", cwd: project, prompt });
  const { id } = await d.client.waitFor("created");
  return (await d.client.waitFor("session", (m) => m.session.id === id && m.session.status === "done")).session;
}

async function snapshot(d: Awaited<ReturnType<typeof startDaemon>>, id: string): Promise<ChatMessage[]> {
  d.client.send({ t: "open", id });
  return (await d.client.waitFor("snapshot", (m) => m.id === id)).messages;
}

describe("length cut: the request's limit with reasoning on (REL-242)", () => {
  const claude = (id: string): Model<"anthropic-messages"> => ({ ...localModel(id, 200_000, "http://llm.test"), api: "anthropic-messages", provider: "anthropic", reasoning: true, maxTokens: 64_000 }) as Model<"anthropic-messages">;

  test("pi's own requests: only a model without adaptive thinking gets more than the reply length", async () => {
    for (const id of ["claude-opus-4-7", "claude-opus-4-6-20260101", "claude-opus-4.6", "claude-sonnet-4-6", "claude-sonnet-4-5", "claude-opus-4-5", "claude-haiku-4-5"]) {
      let sent: number | undefined;
      const stream = streamSimpleAnthropic(claude(id), { messages: [{ role: "user", content: "hi", timestamp: 0 }] }, {
        apiKey: "test",
        reasoning: "medium",
        maxTokens: 5000,
        maxRetries: 0,
        onPayload: (p) => {
          sent = (p as { max_tokens: number }).max_tokens;
          throw new Error("not sent");
        },
      });
      await stream.result();
      expect([id, sent]).toEqual([id, adaptiveThinking(claude(id)) ? 5000 : 5000 + 8192]);
    }
    const bedrock = { ...claude("arn:aws:bedrock:eu:1:application-inference-profile/x"), api: "bedrock-converse-stream" } as Model<any>;
    expect(adaptiveThinking({ ...bedrock, name: "Claude Opus 4.7" })).toBe(true);
    expect(adaptiveThinking({ ...bedrock, name: "Claude Sonnet 4.5" })).toBe(false);
  });

  for (const [id, cut] of [
    ["claude-opus-4-7", { tokens: 5000 }],
    ["claude-sonnet-4-5", {}],
  ] as const) {
    test(`${id}, no count from the server: ${"tokens" in cut ? "the limit is known" : "no number"}`, async () => {
      const llm = createFakeLlm();
      llm.reply({ text: ["Half"], length: true });
      const manager = new SessionManager({
        streamFn: llm.streamFn,
        modelFactory: () => claude(id),
        prepareRun: async () => ({ model: claude(id), run: { reasoning: true, editMode: "edit", maxTokens: 5000 } as RunSettings }),
        toolsFactory: createTools,
        taskTools: false,
      });
      try {
        const s = await manager.create({ cwd: root, prompt: "go", model: id, inPlace: true });
        for (let i = 0; i < 500 && manager.get(s.id)!.status !== "done"; i++) await Bun.sleep(5);
        expect(manager.get(s.id)!.lengthCut).toEqual(cut);
      } finally {
        await manager.shutdown();
      }
    });
  }
});

describe("length cut: the session manager", () => {
  test("protocol 58 says so", async () => {
    expect(PROTOCOL_VERSION).toBeGreaterThanOrEqual(58);
  });

  test("a reply with some text cut at the limit: the turn ends done, the reply and the session say cut", async () => {
    const llm = createFakeLlm();
    llm.reply({ text: ["The plan is to first look at the"], length: true, usage: { output: 4096 } });
    const d = await startDaemon(llm);
    const session = await turn(d, "explain");
    expect(session.status).toBe("done");
    expect(session.error).toBeUndefined();
    expect(session.lengthCut).toEqual({ tokens: 4096 });
    // The live reply carries the mark before the turn is done.
    const live = d.client.received.find((m) => m.t === "message" && m.id === session.id && m.message.role === "assistant");
    expect(live?.t === "message" && live.message.role === "assistant" && live.message.lengthCut).toEqual({ tokens: 4096 });
    const [cut] = assistants(await snapshot(d, session.id));
    expect(cut!.text).toBe("The plan is to first look at the");
    expect(cut!.lengthCut).toEqual({ tokens: 4096 });
    expect(cut!.error).toBeUndefined();
  });

  test("only thinking, no usage from the server: the cut says reasoning, with the request's reply length", async () => {
    const llm = createFakeLlm();
    const thinking = Array.from({ length: 300 }, (_, i) => `step ${i}: weigh option ${i * 7} against ${i * 13}.`).join(" ");
    llm.reply({ thinking: [thinking], text: ["Sure, here"], length: true });
    const d = await startDaemon(llm);
    const session = await turn(d, "go");
    // `localModel` asks for 8192 tokens a reply (pi's default for its ceiling).
    expect(session.lengthCut).toEqual({ tokens: 8192, reasoning: true });
    expect(assistants(await snapshot(d, session.id))[0]!.lengthCut).toEqual({ tokens: 8192, reasoning: true });
  });

  test("a write cut at the limit does not run: the file stays, the model is told and may retry", async () => {
    await mkdir(project, { recursive: true });
    await writeFile(join(project, "a.ts"), "original\n");
    const llm = createFakeLlm();
    llm.reply({ toolCalls: [{ name: "write", args: { path: "a.ts", content: "line 1\nlin" } }], length: true }, { text: ["Sorry"] });
    const d = await startDaemon(llm);
    const session = await turn(d, "go");
    expect(await readFile(join(project, "a.ts"), "utf8")).toBe("original\n");
    expect(JSON.stringify(await snapshot(d, session.id))).toContain("was not executed");
  });

  test("one cut reply with many calls does not stop the turn", async () => {
    await mkdir(project, { recursive: true });
    const llm = createFakeLlm();
    const toolCalls = Array.from({ length: 6 }, (_, i) => ({ name: "write", args: { path: `f${i}.ts`, content: "x" } }));
    llm.reply({ toolCalls, length: true }, { text: ["Smaller steps then"] });
    const d = await startDaemon(llm);
    const session = await turn(d, "go");
    expect(session.error).toBeUndefined();
  });

  test("a cut reply starts the count of equal calls again", async () => {
    await mkdir(project, { recursive: true });
    await writeFile(join(project, "a.ts"), "text\n");
    const read = { toolCalls: [{ name: "read", args: { path: "a.ts" } }] };
    const llm = createFakeLlm();
    llm.reply(read, read, { toolCalls: [{ name: "write", args: { path: "b.ts", content: "x" } }], length: true }, read, { text: ["ok"] });
    const d = await startDaemon(llm);
    const session = await turn(d, "go");
    const results = JSON.stringify(await snapshot(d, session.id));
    expect(results).toContain("was not executed");
    expect(results).not.toContain("in a row");
  });

  test("a model that keeps hitting the limit in a tool call stops, though each cut is elsewhere", async () => {
    await mkdir(project, { recursive: true });
    const llm = createFakeLlm();
    for (let i = 0; i < 8; i++) llm.reply({ toolCalls: [{ name: i % 2 ? "write" : "bash", args: { path: "a.ts", content: "x".repeat(i + 1) } }], length: true });
    const d = await startDaemon(llm);
    d.client.send({ t: "create", inPlace: true, reqId: "r1", cwd: project, prompt: "go" });
    const { id } = await d.client.waitFor("created");
    const { session } = await d.client.waitFor("session", (m) => m.session.id === id && !["running", "queued"].includes(m.session.status));
    expect(JSON.stringify(session.error)).toContain("tool_loop");
    expect(JSON.stringify(session.error)).toContain('"reason":"length"');
    expect(assistants(await snapshot(d, id)).filter((m) => m.toolCalls?.length).length).toBe(5);
  });

  test("a normal end has no cut, and the next normal turn clears the last one's", async () => {
    const llm = createFakeLlm();
    llm.reply({ text: ["cut he"], length: true, usage: { output: 100 } }, { text: ["All done."] });
    const d = await startDaemon(llm);
    const first = await turn(d, "go");
    expect(first.lengthCut).toEqual({ tokens: 100 });
    const seen = d.client.received.length;
    d.client.send({ t: "prompt", id: first.id, text: "продолжай" });
    const second = await d.client.waitFor("session", (m) => d.client.received.indexOf(m) >= seen && m.session.id === first.id && m.session.status === "done");
    // Only the second turn's events (REL-242: the first turn's `running` never had a cut). Gone as soon as it runs.
    const running = d.client.received.slice(seen).flatMap((m) => (m.t === "session" && m.session.id === first.id && m.session.status === "running" ? [m.session] : []));
    expect(running.length).toBeGreaterThan(0);
    expect(running.map((x) => x.lengthCut)).toEqual(running.map(() => undefined));
    expect(second.session.lengthCut).toBeUndefined();
    const list = assistants(await snapshot(d, first.id));
    expect(list.map((m) => m.lengthCut)).toEqual([{ tokens: 100 }, undefined]);
  });

  test("a cut reply with a tool call is no cut: the turn goes on and ends normally", async () => {
    const llm = createFakeLlm();
    llm.reply({ text: ["Reading."], toolCalls: [{ name: "bash", args: { command: "true" } }], length: true, usage: { output: 50 } }, { text: ["Done."] });
    const d = await startDaemon(llm);
    const session = await turn(d, "go");
    expect(session.lengthCut).toBeUndefined();
    expect(assistants(await snapshot(d, session.id)).every((m) => m.lengthCut === undefined)).toBe(true);
  });

  test("the cut survives a restart: on the session and on its reply", async () => {
    const llm = createFakeLlm();
    llm.reply({ thinking: ["hmm"], length: true, usage: { output: 8192 } });
    const d1 = await startDaemon(llm);
    const session = await turn(d1, "go");
    expect(session.lengthCut).toEqual({ tokens: 8192, reasoning: true });
    await stopDaemon(d1);
    const d2 = await startDaemon(createFakeLlm());
    const meta = d2.init.sessions.find((x) => x.id === session.id);
    expect(meta?.status).toBe("done");
    expect(meta?.lengthCut).toEqual({ tokens: 8192, reasoning: true });
    expect(assistants(await snapshot(d2, session.id))[0]!.lengthCut).toEqual({ tokens: 8192, reasoning: true });
  });

  test("a saved cut on a session that is not done is dropped on restore", async () => {
    const llm = createFakeLlm();
    llm.reply({ text: ["cut"], length: true, usage: { output: 10 } });
    const d1 = await startDaemon(llm);
    const session = await turn(d1, "go");
    await stopDaemon(d1);
    const rec = (await store.load()).find((r) => r.id === session.id)!;
    expect(rec.lengthCut).toEqual({ tokens: 10 });
    await store.save({ ...rec, status: "error", error: { code: "internal" } });
    const d2 = await startDaemon(createFakeLlm());
    expect(d2.init.sessions.find((x) => x.id === session.id)?.lengthCut).toBeUndefined();
  });
});
