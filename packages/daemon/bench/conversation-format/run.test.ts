// The conversation format harness against a fake LM Studio (no live model): the same scripted
// turns go through each format, and the metrics say what the stream and the history held.
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import type { AgentMessage } from "@mariozechner/pi-agent-core";
import { analyzeRun, isJsonObject, readResponse, reasoningPaths, type RawResponse } from "./analyze.ts";
import type { Exchange } from "./proxy.ts";
import { FAKE_OUTPUT_TOKENS, fakePromptTokens, startFakeFormatServer, type FakeFormatServer, type FakeTurn } from "./fake-server.ts";
import { replayBody, stripReasoning } from "./probe.ts";
import { removeBenchHome, runOne, THINKING_BUDGET } from "./run.ts";
import type { BenchTask } from "./tasks.ts";

const servers: FakeFormatServer[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await s.stop();
});
afterAll(removeBenchHome);

const TASK: BenchTask = {
  id: "fake-readme",
  kind: "search",
  prompt: "Read README.md and name the project.",
  async check(_dir, answer) {
    return answer.includes("shopkit") ? { ok: true } : { ok: false, note: "no name" };
  },
};

const R0 = "Planning: the README should name the project, so I read it first.";
const R1 = "The README was read; one more look with a few odd calls to see how they fail.";
const R2 = "The README says shopkit, so that is the answer.";

/** Three calls: a good tool call; broken JSON, an unknown tool and a schema miss; the answer. */
const TURNS: FakeTurn[] = [
  { reasoning: R0, text: "\n\n", toolCalls: [{ name: "read", args: '{"path":"README.md"}' }] },
  {
    reasoning: R1,
    toolCalls: [
      { name: "read", args: '{"path": "README.md"' },
      { name: "grep", args: '{"pattern":"shopkit"}' },
      { name: "read", args: '{"file":"README.md"}' },
    ],
  },
  { reasoning: R2, text: "The project is shopkit." },
];

async function run(format: Parameters<typeof runOne>[0]["format"], turns = TURNS) {
  const fake = startFakeFormatServer(turns);
  servers.push(fake);
  const m = await runOne({ url: fake.url, model: "fake-model", contextWindow: 32768, task: TASK, format, timeoutSec: 30 });
  return { m, fake };
}

describe("runOne against a fake LM Studio", () => {
  test("chat: reasoning goes back in reasoning_content; failures counted from the raw stream", async () => {
    const { m, fake } = await run("chat");
    expect(fake.requests).toBe(3);
    expect(m.solved).toBe(true);
    expect(m.turns).toBe(3);
    expect(m.promptTokens).toBe(fakePromptTokens(0) + fakePromptTokens(1) + fakePromptTokens(2));
    expect(m.maxPromptTokens).toBe(fakePromptTokens(2));
    expect(m.outputTokens).toBe(3 * FAKE_OUTPUT_TOKENS);
    expect(m.toolCalls).toEqual({ read: 3, grep: 1 });
    expect(m.failures).toEqual({ invalidJson: 1, unknownTool: 1, badArgs: 1, emptyResponse: 0, apiErrors: 0 });
    expect(m.reasoning).toEqual({
      serverSent: 3,
      inHistory: 3,
      thinkTagsInText: 0,
      checked: 2,
      sentBack: 2,
      sentBackAs: ["messages[].reasoning_content"],
    });
  });

  test("responses: reasoning goes back as a reasoning item", async () => {
    const { m } = await run("responses");
    expect(m.solved).toBe(true);
    expect(m.turns).toBe(3);
    expect(m.failures).toEqual({ invalidJson: 1, unknownTool: 1, badArgs: 1, emptyResponse: 0, apiErrors: 0 });
    expect(m.reasoning.serverSent).toBe(3);
    expect(m.reasoning.inHistory).toBe(3);
    expect(m.reasoning.sentBack).toBe(2);
    expect(m.reasoning.sentBackAs).toEqual(["input[](type=reasoning).content[](type=reasoning_text).text"]);
  });

  test("messages as the daemon sends it: no thinking asked, none streamed, none kept", async () => {
    const { m } = await run("messages");
    expect(m.solved).toBe(true);
    expect(m.failures).toEqual({ invalidJson: 1, unknownTool: 1, badArgs: 1, emptyResponse: 0, apiErrors: 0 });
    expect(m.reasoning).toEqual({ serverSent: 0, inHistory: 0, thinkTagsInText: 0, checked: 0, sentBack: 0, sentBackAs: [] });
  });

  test("messages+thinking: the proxy asks for thinking; unsigned thinking goes back as plain text", async () => {
    const { m } = await run("messages+thinking");
    expect(m.format).toBe("messages+thinking");
    expect(m.solved).toBe(true);
    expect(m.reasoning.serverSent).toBe(3);
    expect(m.reasoning.inHistory).toBe(3);
    expect(m.reasoning.sentBack).toBe(2);
    expect(m.reasoning.sentBackAs).toEqual(["messages[].content[](type=text).text"]);
  });

  test("a call the Auto rules ask about is denied and counted, the run goes on", async () => {
    const turns: FakeTurn[] = [
      { text: "\n\n", toolCalls: [{ name: "bash", args: '{"command":"node unknown-script.js"}' }] },
      { toolCalls: [{ name: "read", args: '{"path":"README.md"}' }] },
      { text: "The project is shopkit." },
    ];
    const { m, fake } = await run("chat", turns);
    expect(fake.requests).toBe(3);
    expect(m.status).toBe("done");
    expect(m.note).toBe("permission denied: 1");
  });

  test("a stop signal ends a run that waits on the model and cleans up", async () => {
    // A server that answers only when the request is dropped: only the signal can end the run.
    const hung = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (req) => new Promise<Response>((resolve) => req.signal.addEventListener("abort", () => resolve(new Response(null, { status: 499 })))),
    });
    try {
      const stop = new AbortController();
      setTimeout(() => stop.abort(), 300);
      const m = await runOne({ url: `http://127.0.0.1:${hung.port}/v1`, model: "fake-model", contextWindow: 32768, task: TASK, format: "chat", timeoutSec: 30, signal: stop.signal });
      expect(m.solved).toBe(false);
      expect(m.note).toBe("interrupted");
      expect(m.status).toBe("stopped");
    } finally {
      await hung.stop(true);
    }
  });

  test("an empty reply is counted and the task is not solved", async () => {
    const { m } = await run("chat", [{}]);
    expect(m.solved).toBe(false);
    expect(m.turns).toBe(1);
    expect(m.failures.emptyResponse).toBe(1);
  });
});

describe("raw stream reading", () => {
  test("the fake's three formats read the same", async () => {
    const turn: FakeTurn = { reasoning: "think", text: "hi", toolCalls: [{ name: "bash", args: '{"command":"ls"}' }] };
    const want: RawResponse = { reasoning: true, text: "hi", toolCalls: [{ name: "bash", args: '{"command":"ls"}' }], promptTokens: 100, outputTokens: FAKE_OUTPUT_TOKENS };
    const fake = startFakeFormatServer([turn]);
    servers.push(fake);
    for (const [format, path, extra] of [
      ["chat", "/chat/completions", {}],
      ["responses", "/responses", {}],
      ["messages", "/messages", { thinking: { type: "enabled", budget_tokens: THINKING_BUDGET } }],
    ] as const) {
      const res = await fetch(`${fake.url}${path}`, { method: "POST", body: JSON.stringify({ stream: true, ...extra }) });
      // The fake counts prompt tokens up by call: only the first is 100.
      const got: RawResponse = { ...readResponse(format, await res.text()), promptTokens: 100 };
      expect(got).toEqual(want);
    }
  });
});

describe("probe", () => {
  test("stripReasoning takes out only the reasoning of each format", () => {
    const chat = { messages: [{ role: "user", content: "q" }, { role: "assistant", content: "a", reasoning_content: "r" }] };
    expect(stripReasoning("chat", chat)).toEqual({ messages: [{ role: "user", content: "q" }, { role: "assistant", content: "a" }] });
    expect(stripReasoning("chat", { messages: [{ role: "assistant", content: "a" }] })).toBeNull();

    const responses = { input: [{ role: "user", content: "q" }, { type: "reasoning", content: [] }, { type: "function_call", name: "x" }] };
    expect(stripReasoning("responses", responses)).toEqual({ input: [{ role: "user", content: "q" }, { type: "function_call", name: "x" }] });

    const messages = { messages: [{ role: "assistant", content: [{ type: "thinking", thinking: "r" }, { type: "text", text: "a" }] }] };
    expect(stripReasoning("messages", messages)).toEqual({ messages: [{ role: "assistant", content: [{ type: "text", text: "a" }] }] });
  });

  test("replayBody turns streaming off and limits the output", () => {
    expect(replayBody("chat", { stream: true, stream_options: { include_usage: true }, max_tokens: 8192 })).toEqual({ stream: false, max_tokens: 16 });
    expect(replayBody("responses", { stream: true, max_output_tokens: 8192 })).toEqual({ stream: false, max_output_tokens: 16 });
  });
});

describe("analyzeRun", () => {
  const assistant = (thinking: string, stopReason = "toolUse"): AgentMessage =>
    ({
      role: "assistant",
      content: [{ type: "thinking", thinking }, { type: "toolCall", id: "c", name: "read", arguments: { path: "a" } }],
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason,
      api: "openai-completions",
      provider: "bench",
      model: "m",
      timestamp: 0,
    }) as AgentMessage;
  const call = (status: number, history: string[]): Exchange => ({
    method: "POST",
    path: "/v1/chat/completions",
    request: { messages: history.map((r) => ({ role: "assistant", content: null, reasoning_content: r })) },
    status,
    response: status < 400 ? 'data: {"choices":[],"usage":{"prompt_tokens":5,"completion_tokens":1}}\n\n' : "busy",
    ms: 0,
  });
  const prefix = "x".repeat(100);

  test("reasoning counts as sent back only when the whole text is in the next request", () => {
    // Two turns share their first 100 characters; the third request drops the second turn's reasoning.
    const messages = [assistant(`${prefix} first`), assistant(`${prefix} second`), assistant("last")];
    const exchanges = [call(200, []), call(200, [`${prefix} first`]), call(200, [`${prefix} first`])];
    const a = analyzeRun("chat", messages, exchanges);
    expect(a.reasoning.checked).toBe(2);
    expect(a.reasoning.sentBack).toBe(1);
  });

  test("a refused attempt that was retried is one API error and does not shift the turns", () => {
    const messages = [assistant("one"), assistant("two")];
    const exchanges = [call(200, []), call(500, ["one"]), call(200, ["one"])];
    const a = analyzeRun("chat", messages, exchanges);
    expect(a.failures.apiErrors).toBe(1);
    expect(a.promptTokens).toBe(10);
    expect(a.reasoning.checked).toBe(1);
    expect(a.reasoning.sentBack).toBe(1);
  });

  test("a broken stream and a last refused attempt are two API errors", () => {
    const messages = [assistant("one", "error")];
    expect(analyzeRun("chat", messages, [call(200, [])]).failures.apiErrors).toBe(1);
    expect(analyzeRun("chat", messages, [call(500, [])]).failures.apiErrors).toBe(1);
    const two = [assistant("one", "error"), assistant("two", "error")];
    expect(analyzeRun("chat", two, [call(200, []), call(500, ["one"])]).failures.apiErrors).toBe(2);
  });

  test("reasoning echoed in a tool result but dropped from its turn does not count", () => {
    const request = {
      messages: [
        { role: "assistant", content: null, tool_calls: [{ id: "c", type: "function", function: { name: "read", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "c", content: "I will read the README first, then answer." },
      ],
    };
    expect(reasoningPaths("chat", request, "I will read the README first, then answer.")).toEqual([]);
  });

  test("a Responses reasoning split into parts still counts, in that turn only", () => {
    const request = {
      input: [
        { role: "user", content: "q" },
        { type: "reasoning", content: [{ type: "reasoning_text", text: "First part of the thought." }, { type: "reasoning_text", text: "Second part of it." }] },
        { type: "function_call", call_id: "c", name: "read", arguments: "{}" },
        { type: "function_call_output", call_id: "c", output: "file" },
      ],
    };
    expect(reasoningPaths("responses", request, "First part of the thought.\nSecond part of it.")).toEqual([
      "input[](type=reasoning).content[](type=reasoning_text).text",
    ]);
  });

  test("blank tool arguments are malformed; a Messages start input {} without deltas is not", () => {
    expect(isJsonObject("")).toBe(false);
    expect(isJsonObject("  ")).toBe(false);
    expect(isJsonObject("{}")).toBe(true);
    const start = (input: unknown) =>
      `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t", name: "bash", input } })}\n\n`;
    expect(readResponse("messages", start({})).toolCalls).toEqual([{ name: "bash", args: "{}" }]);
    const delta = `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"command":"ls"}' } })}\n\n`;
    expect(readResponse("messages", start({}) + delta).toolCalls).toEqual([{ name: "bash", args: '{"command":"ls"}' }]);
    const chat = `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "c", function: { name: "bash", arguments: "" } }] } }] })}\n\n`;
    expect(isJsonObject(readResponse("chat", chat).toolCalls[0]!.args)).toBe(false);
  });
});
