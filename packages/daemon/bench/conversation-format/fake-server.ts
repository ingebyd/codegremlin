// A stand-in for LM Studio's three conversation endpoints (CONN-041 test): streams scripted turns
// as Chat Completions, Responses or Messages, shaped like the streams LM Studio 0.4 sends for a
// reasoning model. As in LM Studio, Messages carries thinking blocks (without a signature) only when
// the request turns thinking on.

export interface FakeTurn {
  reasoning?: string;
  text?: string;
  /** `args` is sent as is, so a test can send broken JSON. */
  toolCalls?: { name: string; args: string }[];
}

export interface FakeFormatServer {
  /** Base URL (`http://127.0.0.1:<port>/v1`). */
  url: string;
  /** Generation requests served so far. */
  requests: number;
  stop(): Promise<void>;
}

const sse = (events: { event?: string; data: unknown }[]) =>
  events.map((e) => `${e.event ? `event: ${e.event}\n` : ""}data: ${JSON.stringify(e.data)}\n\n`).join("");

/** Prompt tokens the fake reports for call `i` (0-based). */
export const fakePromptTokens = (i: number) => 100 * (i + 1);
export const FAKE_OUTPUT_TOKENS = 10;

function chat(turn: FakeTurn, i: number): string {
  const chunk = (delta: unknown, finish: string | null = null) => ({
    data: { id: `c${i}`, object: "chat.completion.chunk", model: "fake", choices: [{ index: 0, delta, finish_reason: finish }] },
  });
  const events = [];
  if (turn.reasoning) events.push(chunk({ role: "assistant", reasoning_content: turn.reasoning }));
  if (turn.text) events.push(chunk({ content: turn.text }));
  (turn.toolCalls ?? []).forEach((tc, index) =>
    events.push(chunk({ tool_calls: [{ index, id: `call_${i}_${index}`, type: "function", function: { name: tc.name, arguments: tc.args } }] })),
  );
  events.push(chunk({}, turn.toolCalls?.length ? "tool_calls" : "stop"));
  events.push({
    data: { id: `c${i}`, object: "chat.completion.chunk", model: "fake", choices: [], usage: { prompt_tokens: fakePromptTokens(i), completion_tokens: FAKE_OUTPUT_TOKENS } },
  });
  return `${sse(events)}data: [DONE]\n\n`;
}

function responses(turn: FakeTurn, i: number): string {
  const events: { event: string; data: Record<string, unknown> }[] = [];
  const push = (data: Record<string, unknown>) => events.push({ event: data.type as string, data });
  const output: unknown[] = [];
  push({ type: "response.created", response: { id: `resp_${i}`, status: "in_progress", output: [] } });
  if (turn.reasoning) {
    const index = output.length;
    const item = { id: `rs_${i}`, type: "reasoning", status: "completed", summary: [], content: [{ type: "reasoning_text", text: turn.reasoning }] };
    push({ type: "response.output_item.added", output_index: index, item: { ...item, status: "in_progress", content: [] } });
    push({ type: "response.content_part.added", item_id: item.id, output_index: index, content_index: 0, part: { type: "reasoning_text", text: "" } });
    push({ type: "response.reasoning_text.delta", item_id: item.id, output_index: index, content_index: 0, delta: turn.reasoning });
    push({ type: "response.reasoning_text.done", item_id: item.id, output_index: index, content_index: 0, text: turn.reasoning });
    push({ type: "response.content_part.done", item_id: item.id, output_index: index, content_index: 0, part: { type: "reasoning_text", text: turn.reasoning } });
    push({ type: "response.output_item.done", output_index: index, item });
    output.push(item);
  }
  if (turn.text) {
    const index = output.length;
    const part = { type: "output_text", text: turn.text, annotations: [] };
    const item = { id: `msg_${i}`, type: "message", status: "completed", role: "assistant", content: [part] };
    push({ type: "response.output_item.added", output_index: index, item: { ...item, status: "in_progress", content: [] } });
    push({ type: "response.content_part.added", item_id: item.id, output_index: index, content_index: 0, part: { ...part, text: "" } });
    push({ type: "response.output_text.delta", item_id: item.id, output_index: index, content_index: 0, delta: turn.text });
    push({ type: "response.output_text.done", item_id: item.id, output_index: index, content_index: 0, text: turn.text });
    push({ type: "response.content_part.done", item_id: item.id, output_index: index, content_index: 0, part });
    push({ type: "response.output_item.done", output_index: index, item });
    output.push(item);
  }
  (turn.toolCalls ?? []).forEach((tc, n) => {
    const index = output.length;
    const item = { id: `fc_${i}_${n}`, type: "function_call", status: "completed", arguments: tc.args, call_id: `call_${i}_${n}`, name: tc.name };
    push({ type: "response.output_item.added", output_index: index, item: { ...item, status: "in_progress", arguments: "" } });
    push({ type: "response.function_call_arguments.done", item_id: item.id, output_index: index, arguments: tc.args });
    push({ type: "response.output_item.done", output_index: index, item });
    output.push(item);
  });
  push({
    type: "response.completed",
    response: {
      id: `resp_${i}`,
      status: "completed",
      output,
      usage: { input_tokens: fakePromptTokens(i), output_tokens: FAKE_OUTPUT_TOKENS, input_tokens_details: { cached_tokens: 0 } },
    },
  });
  return sse(events);
}

function messages(turn: FakeTurn, i: number, thinking: boolean): string {
  const events: { event: string; data: Record<string, unknown> }[] = [];
  const push = (data: Record<string, unknown>) => events.push({ event: data.type as string, data });
  push({
    type: "message_start",
    message: { id: `msg_${i}`, type: "message", role: "assistant", content: [], model: "fake", usage: { input_tokens: fakePromptTokens(i), output_tokens: 0 } },
  });
  let index = 0;
  if (turn.reasoning && thinking) {
    push({ type: "content_block_start", index, content_block: { type: "thinking", thinking: "" } });
    push({ type: "content_block_delta", index, delta: { type: "thinking_delta", thinking: turn.reasoning } });
    push({ type: "content_block_stop", index: index++ });
  }
  if (turn.text) {
    push({ type: "content_block_start", index, content_block: { type: "text", text: "" } });
    push({ type: "content_block_delta", index, delta: { type: "text_delta", text: turn.text } });
    push({ type: "content_block_stop", index: index++ });
  }
  (turn.toolCalls ?? []).forEach((tc, n) => {
    push({ type: "content_block_start", index, content_block: { type: "tool_use", id: `call_${i}_${n}`, name: tc.name, input: {} } });
    push({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: tc.args } });
    push({ type: "content_block_stop", index: index++ });
  });
  push({
    type: "message_delta",
    delta: { stop_reason: turn.toolCalls?.length ? "tool_use" : "end_turn", stop_sequence: null },
    usage: { input_tokens: fakePromptTokens(i), output_tokens: FAKE_OUTPUT_TOKENS },
  });
  push({ type: "message_stop" });
  return sse(events);
}

/** Serves `turns` in order, whatever the format of each request; past the end, the last turn repeats. */
export function startFakeFormatServer(turns: FakeTurn[]): FakeFormatServer {
  const fake: FakeFormatServer = { url: "", requests: 0, stop: async () => {} };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      if (req.method !== "POST") return new Response("not found", { status: 404 });
      const body = (await req.json()) as Record<string, any>;
      const i = fake.requests++;
      const turn = turns[Math.min(i, turns.length - 1)]!;
      let text: string;
      if (path === "/v1/chat/completions") text = chat(turn, i);
      else if (path === "/v1/responses") text = responses(turn, i);
      else if (path === "/v1/messages") text = messages(turn, i, body.thinking?.type === "enabled");
      else return new Response("not found", { status: 404 });
      return new Response(text, { headers: { "content-type": "text/event-stream" } });
    },
  });
  fake.url = `http://127.0.0.1:${server.port}/v1`;
  fake.stop = () => server.stop(true);
  return fake;
}
