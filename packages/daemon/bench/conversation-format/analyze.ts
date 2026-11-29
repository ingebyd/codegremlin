// Analysis of one run of the conversation format experiment (CONN-041): what the server sent (raw
// SSE recorded by the proxy), what the agent kept (the saved session messages) and what went back
// to the server on the next calls. Pure functions, so the test can feed them made-up runs.
import type { AgentMessage } from "@mariozechner/pi-agent-core";
import type { AssistantMessage, ToolResultMessage } from "@mariozechner/pi-ai";
import type { Exchange } from "./proxy.ts";

export type Format = "chat" | "responses" | "messages";

export const FORMATS: readonly Format[] = ["chat", "responses", "messages"];

/**
 * What a run is measured in: a format as the daemon ships it, or `messages+thinking`, a diagnostic
 * variant of Messages where the proxy adds `thinking: {type: "enabled"}` to each request (LM Studio
 * streams no thinking blocks on Messages without it; the daemon does not send it today).
 */
export type Variant = Format | "messages+thinking";

export const VARIANTS: readonly Variant[] = [...FORMATS, "messages+thinking"];

export function formatOfVariant(v: Variant): Format {
  return v === "messages+thinking" ? "messages" : v;
}

/** Path of the generation endpoint of each format, relative to the `/v1` base. */
export const ENDPOINTS: Record<Format, string> = {
  chat: "/chat/completions",
  responses: "/responses",
  messages: "/messages",
};

/** One tool call as the server streamed it. */
export interface RawToolCall {
  name: string;
  /** Arguments text exactly as streamed (concatenated deltas). */
  args: string;
}

/** What one generation response held, read from the raw stream. */
export interface RawResponse {
  toolCalls: RawToolCall[];
  /** The server streamed reasoning in its format's reasoning field (not inside the text). */
  reasoning: boolean;
  /** Visible text the server streamed. */
  text: string;
  /** Prompt tokens the server reported, cached ones included; absent when it reported none. */
  promptTokens?: number;
  outputTokens?: number;
}

export interface FailureCounts {
  /** Tool call arguments that are not a JSON object (as streamed, before pi repairs them). */
  invalidJson: number;
  /** Tool calls naming a tool the request did not offer. */
  unknownTool: number;
  /** Tool calls that pi rejected because the arguments do not fit the schema. */
  badArgs: number;
  /** Assistant replies with no text and no tool call (not an error or a stop). */
  emptyResponse: number;
  /** Generation calls the server answered with an HTTP error, and replies that ended in an error. */
  apiErrors: number;
}

export interface ReasoningReport {
  /** Generation responses whose stream carried reasoning in the format's own field. */
  serverSent: number;
  /** Assistant messages in the saved history with a non-empty thinking block. */
  inHistory: number;
  /** Assistant messages whose text holds `<think>` tags (reasoning the server did not split off). */
  thinkTagsInText: number;
  /** History messages with thinking that a later request could carry (all but the last call). */
  checked: number;
  /** Of `checked`: the whole thinking text was found in the next request body. */
  sentBack: number;
  /** Where the thinking was found in the request, indices dropped (`messages[].reasoning_content`). */
  sentBackAs: string[];
}

export interface RunAnalysis {
  /** LLM calls: assistant messages in the history. */
  turns: number;
  promptTokens: number;
  maxPromptTokens: number;
  outputTokens: number;
  /** Tool calls by name, from the history. */
  toolCalls: Record<string, number>;
  /** Tool results with an error that is not a format failure (a failed edit, a non-zero exit). */
  toolErrors: number;
  failures: FailureCounts;
  reasoning: ReasoningReport;
}

/** Generation exchanges of a format, in order. */
export function generationExchanges(exchanges: Exchange[], format: Format): Exchange[] {
  const suffix = ENDPOINTS[format];
  return exchanges.filter((e) => e.method === "POST" && e.path.split("?")[0]!.endsWith(suffix));
}

interface SseEvent {
  event?: string;
  data: unknown;
}

/** Parses an SSE stream into its JSON events (`[DONE]` and non-JSON data are skipped). */
export function parseSse(text: string): SseEvent[] {
  const events: SseEvent[] = [];
  for (const block of text.replace(/\r\n/g, "\n").split("\n\n")) {
    let event: string | undefined;
    const data: string[] = [];
    for (const line of block.split("\n")) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
    }
    if (data.length === 0) continue;
    const joined = data.join("\n");
    if (joined.trim() === "[DONE]") continue;
    try {
      events.push({ event, data: JSON.parse(joined) });
    } catch {
      // Not JSON: nothing to read.
    }
  }
  return events;
}

type Obj = Record<string, any>;

/** Reads the tool calls, reasoning and text of one streamed response. */
export function readResponse(format: Format, raw: string): RawResponse {
  const out: RawResponse = { toolCalls: [], reasoning: false, text: "" };
  const calls = new Map<string, RawToolCall>();
  /** Messages tool calls whose arguments so far are the input of their start block. */
  const startInput = new Set<string>();
  const callOf = (key: string) => {
    let c = calls.get(key);
    if (!c) calls.set(key, (c = { name: "", args: "" }));
    return c;
  };
  for (const { data } of parseSse(raw)) {
    const d = data as Obj;
    if (format === "chat") {
      if (d?.usage) {
        out.promptTokens = d.usage.prompt_tokens;
        out.outputTokens = d.usage.completion_tokens;
      }
      const delta = d?.choices?.[0]?.delta as Obj | undefined;
      if (!delta) continue;
      for (const field of ["reasoning_content", "reasoning", "reasoning_text"]) {
        if (typeof delta[field] === "string" && delta[field].length > 0) out.reasoning = true;
      }
      if (typeof delta.content === "string") out.text += delta.content;
      for (const tc of (delta.tool_calls as Obj[] | undefined) ?? []) {
        const c = callOf(String(tc.index ?? 0));
        if (tc.function?.name) c.name += tc.function.name;
        if (typeof tc.function?.arguments === "string") c.args += tc.function.arguments;
      }
    } else if (format === "responses") {
      const type = d?.type as string | undefined;
      const index = String(d?.output_index ?? d?.item_id ?? 0);
      if (type === "response.completed" && d.response?.usage) {
        out.promptTokens = d.response.usage.input_tokens;
        out.outputTokens = d.response.usage.output_tokens;
      }
      if (type === "response.output_item.added" && d.item?.type === "function_call") {
        const c = callOf(index);
        c.name = d.item.name ?? "";
        c.args = d.item.arguments ?? "";
      } else if (type === "response.function_call_arguments.delta") {
        callOf(index).args += d.delta ?? "";
      } else if (type === "response.function_call_arguments.done" && typeof d.arguments === "string") {
        callOf(index).args = d.arguments;
      } else if (type === "response.output_item.done" && d.item?.type === "function_call") {
        const c = callOf(index);
        if (d.item.name) c.name = d.item.name;
        if (typeof d.item.arguments === "string") c.args = d.item.arguments;
      } else if (type === "response.reasoning_text.delta" || type === "response.reasoning_summary_text.delta") {
        if (d.delta) out.reasoning = true;
      } else if (type === "response.output_text.delta") {
        out.text += d.delta ?? "";
      }
    } else {
      const type = d?.type as string | undefined;
      const index = String(d?.index ?? 0);
      // LM Studio's `input_tokens` already includes the cached part (Anthropic's does not).
      const usage = (type === "message_start" ? d.message?.usage : type === "message_delta" ? d.usage : undefined) as Obj | undefined;
      if (usage) {
        if (typeof usage.input_tokens === "number") out.promptTokens = usage.input_tokens;
        if (typeof usage.output_tokens === "number") out.outputTokens = usage.output_tokens;
      }
      if (type === "content_block_start" && d.content_block?.type === "tool_use") {
        const c = callOf(index);
        c.name = d.content_block.name ?? "";
        // The input of the start is the arguments unless deltas follow (they replace it): an input
        // `{}` with no deltas is a real empty object, unlike blank streamed arguments.
        c.args = JSON.stringify(d.content_block.input ?? {});
        startInput.add(index);
      } else if (type === "content_block_delta" && d.delta?.type === "input_json_delta") {
        const c = callOf(index);
        if (startInput.delete(index)) c.args = "";
        c.args += d.delta.partial_json ?? "";
      } else if (type === "content_block_delta" && d.delta?.type === "thinking_delta") {
        if (d.delta.thinking) out.reasoning = true;
      } else if (type === "content_block_delta" && d.delta?.type === "text_delta") {
        out.text += d.delta.text ?? "";
      }
    }
  }
  out.toolCalls = [...calls.values()];
  return out;
}

/** Tool names a request offered, in any of the three formats. */
export function offeredTools(request: unknown): string[] {
  const tools = (request as Obj | null)?.tools as Obj[] | undefined;
  if (!Array.isArray(tools)) return [];
  return tools.map((t) => t?.function?.name ?? t?.name).filter((n): n is string => typeof n === "string");
}

/** Arguments text that is a JSON object (blank text is not: the model sent no JSON). */
export function isJsonObject(args: string): boolean {
  try {
    const v = JSON.parse(args);
    return typeof v === "object" && v !== null && !Array.isArray(v);
  } catch {
    return false;
  }
}

/**
 * Every string in `value` (except `type` fields) with its path, array indices dropped and the `type` of each object on the
 * way noted (`input[](type=reasoning).content[](type=reasoning_text).text`).
 */
export function stringsOf(value: unknown, path = ""): { path: string; text: string }[] {
  if (typeof value === "string") return [{ path, text: value }];
  if (Array.isArray(value)) return value.flatMap((v) => stringsOf(v, `${path}[]`));
  if (value && typeof value === "object") {
    const o = value as Obj;
    const here = typeof o.type === "string" ? `${path}(type=${o.type})` : path;
    // `type` is noted in the path, not a string of the content.
    return Object.entries(o).flatMap(([k, v]) => (k === "type" ? [] : stringsOf(v, here ? `${here}.${k}` : k)));
  }
  return [];
}

/** Paths of the strings in `value` that contain `needle`. */
export function findText(value: unknown, needle: string, path = ""): string[] {
  return stringsOf(value, path)
    .filter((s) => s.text.includes(needle))
    .map((s) => s.path);
}

const isAssistantItem = (item: Obj) =>
  item?.role === "assistant" || item?.type === "reasoning" || item?.type === "function_call";

/**
 * The last assistant turn of a request's history, as the format carries it: the last assistant
 * message (chat, messages) or the last run of assistant items (responses: reasoning, message,
 * function_call), with the path prefix of its list.
 */
export function lastAssistantTurn(format: Format, request: unknown): { items: unknown[]; prefix: string } {
  const body = (request ?? {}) as Obj;
  const list = (format === "responses" ? body.input : body.messages) as Obj[] | undefined;
  const prefix = format === "responses" ? "input" : "messages";
  if (!Array.isArray(list)) return { items: [], prefix };
  let end = list.length - 1;
  while (end >= 0 && !isAssistantItem(list[end]!)) end--;
  if (end < 0) return { items: [], prefix };
  if (format !== "responses") return { items: [list[end]], prefix };
  let start = end;
  while (start > 0 && isAssistantItem(list[start - 1]!)) start--;
  return { items: list.slice(start, end + 1), prefix };
}

const squash = (text: string) => text.replace(/\s+/g, " ").trim();

/**
 * Where a thinking text sits in an assistant turn of a request: the paths of the strings that make
 * it up (a reasoning split into parts still counts), or none when the turn does not carry it whole.
 */
export function reasoningPaths(format: Format, request: unknown, thinking: string): string[] {
  const want = squash(thinking);
  if (!want) return [];
  const { items, prefix } = lastAssistantTurn(format, request);
  const strings = stringsOf(items, prefix).map((s) => ({ ...s, text: squash(s.text) })).filter((s) => s.text);
  const whole = strings.filter((s) => s.text.includes(want));
  if (whole.length > 0) return [...new Set(whole.map((s) => s.path))];
  if (!squash(strings.map((s) => s.text).join(" ")).includes(want)) return [];
  // Split into parts: the strings inside the thinking (long enough not to be a stray word).
  const min = Math.min(20, want.length);
  return [...new Set(strings.filter((s) => s.text.length >= min && want.includes(s.text)).map((s) => s.path))];
}

function thinkingOf(m: AssistantMessage): string {
  return m.content
    .map((c) => (c.type === "thinking" ? c.thinking : ""))
    .join("\n")
    .trim();
}

function textOf(m: AssistantMessage): string {
  return m.content.map((c) => (c.type === "text" ? c.text : "")).join("");
}

export function analyzeRun(format: Format, messages: AgentMessage[], exchanges: Exchange[]): RunAnalysis {
  const calls = generationExchanges(exchanges, format);
  const assistants = messages.filter((m): m is AssistantMessage => m.role === "assistant");
  const results = messages.filter((m): m is ToolResultMessage => m.role === "toolResult");

  const a: RunAnalysis = {
    turns: assistants.length,
    promptTokens: 0,
    maxPromptTokens: 0,
    outputTokens: 0,
    toolCalls: {},
    toolErrors: 0,
    failures: { invalidJson: 0, unknownTool: 0, badArgs: 0, emptyResponse: 0, apiErrors: 0 },
    reasoning: { serverSent: 0, inHistory: 0, thinkTagsInText: 0, checked: 0, sentBack: 0, sentBackAs: [] },
  };

  // Each answered call (2xx) made one assistant message, in order; an attempt the server refused
  // (pi's SDKs retry some) made none, except a last refused one, which ends the run as an error message.
  const answered = calls.filter((c) => c.status < 400);
  a.failures.apiErrors = calls.length - answered.length;

  assistants.forEach((m, i) => {
    const toolCalls = m.content.filter((c) => c.type === "toolCall");
    for (const c of toolCalls) a.toolCalls[c.name] = (a.toolCalls[c.name] ?? 0) + 1;
    // An error after a 2xx answer is a broken stream; one past the answered calls is a refused
    // attempt, already counted.
    if (m.stopReason === "error") {
      if (i < answered.length) a.failures.apiErrors++;
    } else if (m.stopReason !== "aborted" && toolCalls.length === 0 && textOf(m).trim() === "") a.failures.emptyResponse++;
    if (/<\/?think>/.test(textOf(m))) a.reasoning.thinkTagsInText++;
    if (thinkingOf(m)) a.reasoning.inHistory++;
  });

  // Tokens as the server reported them: pi's usage adds LM Studio's cached tokens to Messages'
  // `input_tokens` a second time. pi's numbers only when the server reported none.
  answered.forEach((call, i) => {
    const raw = readResponse(format, call.response);
    const pi = assistants[i]?.usage;
    const prompt = raw.promptTokens ?? (pi ? pi.input + pi.cacheRead + pi.cacheWrite : 0);
    a.promptTokens += prompt;
    a.maxPromptTokens = Math.max(a.maxPromptTokens, prompt);
    a.outputTokens += raw.outputTokens ?? pi?.output ?? 0;
  });

  for (const call of answered) {
    const offered = new Set(offeredTools(call.request));
    const raw = readResponse(format, call.response);
    if (raw.reasoning) a.reasoning.serverSent++;
    for (const tc of raw.toolCalls) {
      if (!isJsonObject(tc.args)) a.failures.invalidJson++;
      if (offered.size > 0 && !offered.has(tc.name)) a.failures.unknownTool++;
    }
  }

  for (const r of results) {
    if (!r.isError) continue;
    const text = r.content.map((c) => (c.type === "text" ? c.text : "")).join("");
    if (text.startsWith("Validation failed for tool")) a.failures.badArgs++;
    else if (/^Tool .* not found$/.test(text)) continue; // counted from the stream as unknownTool
    else a.toolErrors++;
  }

  // Reasoning kept between tool calls: the thinking of assistant message i, whole, must be in the
  // last assistant turn of the next answered call (its history ends with message i and its results).
  const paths = new Set<string>();
  assistants.forEach((m, i) => {
    const thinking = thinkingOf(m);
    if (!thinking || i + 1 >= answered.length) return;
    a.reasoning.checked++;
    const found = reasoningPaths(format, answered[i + 1]!.request, thinking);
    if (found.length > 0) {
      a.reasoning.sentBack++;
      for (const p of found) paths.add(p);
    }
  });
  a.reasoning.sentBackAs = [...paths].sort();
  return a;
}
