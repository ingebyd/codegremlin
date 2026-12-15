// The summary method (M6, the default): the session's own model retells the older messages of the context
// in a summary; the latest messages go to the model as they are.
import type { AgentMessage } from "@mariozechner/pi-agent-core";
import type { AssistantMessage } from "@mariozechner/pi-ai";
import { DaemonError, llmError } from "../errors.ts";
import type { TokenUsage } from "../protocol.ts";
import { pendingStart, type CompactionInput, type CompactionMethod, type CompactionResult } from "./core.ts";

/** Model-facing, so English. Tests recognize summary requests by it. */
export const SUMMARY_SYSTEM_PROMPT = `You compact the history of a coding agent's session, so that the agent can go on with its work in a smaller context.
You get the earlier part of the conversation between the user and the agent, with the agent's tool calls and their results (long results are cut), and maybe a summary of an even earlier part.
Write one summary that replaces all of it. The agent reads only your summary and the latest messages, so keep everything it needs to continue:

## Task
What the user asked for, in their words where it matters, and every later change of the request.
## Done so far
What the agent did and found, step by step, briefly.
## Decisions
Choices made and why, constraints and preferences the user stated.
## Files
Every file path read, created or changed, and what changed in it.
## Errors
Errors met, with the exact message text and the command that gave it, and whether they were fixed.
## Open questions and next steps
What is unfinished, what the user still has to answer, what the agent was about to do.

Be exact: keep names, paths, commands, numbers and error texts verbatim. Leave out greetings and filler.
Do not call tools. Do not continue the work. Answer with the summary only.`;

/** The mark of a summary message in a view (ignored by providers). */
export interface SummaryMark {
  compactionSummary?: true;
}

/** Share of the window the latest messages may keep verbatim. */
const KEEP_SHARE = 0.25;
/**
 * Share of one summary request a single tool result may fill (its start and end; the rest is cut). Generous:
 * a fact in the middle of a file is lost when cut, and long transcripts go in several requests anyway.
 */
const RESULT_SHARE = 0.25;
/** Characters of a tool call's arguments the summary request gets. */
const ARGS_MAX = 1500;
/**
 * Characters of a reply's reasoning the summary request gets. Reasoning models keep their findings there
 * (often with no reply text at all), so it goes in, cut.
 */
const THINKING_MAX = 2000;

export interface SummaryOptions {
  /** Share of the window kept verbatim (default 0.25). */
  keepShare?: number;
}

export function createSummaryMethod(opts: SummaryOptions = {}): CompactionMethod {
  const keepShare = opts.keepShare ?? KEEP_SHARE;
  return {
    id: "summary",
    async compact(input: CompactionInput): Promise<CompactionResult> {
      const { messages, window, signal } = input;
      // At most half of the history stays verbatim (COMPACT-062): with a low threshold or a large window the
      // whole history fits a quarter of the window, and only the first prompt would be summarized (no gain).
      const keepTokens = Math.min(Math.floor(window * keepShare), Math.floor(input.estimate(messages) / 2));
      const cut = pickBoundary(messages, input.estimate, keepTokens);
      if (cut <= 0) throw new DaemonError("nothing_to_compact");
      const older = messages.slice(0, cut);
      // The request the turn is carrying out stays verbatim (after the summary), also when its turn is cut.
      const active = findLastIndex(older, (m) => m.role === "user" && !(m as SummaryMark).compactionSummary);
      const tail = messages.slice(cut);
      // Only in the middle of that turn: the tail has no user message of its own and ends with a tool result.
      const midTurn = tail.at(-1)?.role === "toolResult" && !tail.some((m) => m.role === "user");
      const kept = active >= 0 && midTurn ? [older[active]!, ...tail] : tail;
      // Everything before the boundary stays anyway (the request of a turn whose first batch filled the
      // context): nothing to remove yet, no summary request; it is tried again once the history grew.
      if (older.every((m) => kept.includes(m))) throw new DaemonError("nothing_to_compact");
      // The answer's room: a long summary plus the reasoning a reasoning model does first.
      const maxTokens = Math.max(512, Math.min(16384, Math.floor(window * 0.25)));
      // The request: system prompt, instructions and one chunk of the transcript, within the window (300 tokens
      // for the instructions). Counted in tokens of the text itself (COMPACT-062): 3 characters a token for
      // ASCII (code and logs take more tokens than prose), 1.5 for other text (Russian took 1.84 on qwen; at 3
      // for all, a chunk of it came to more than the window and the server refused the summary request).
      const chunkTokens = window - maxTokens - summaryTokens(SUMMARY_SYSTEM_PROMPT) - 300;
      const resultTokens = Math.floor(chunkTokens * RESULT_SHARE);
      let summary = "";
      let usage: TokenUsage | undefined;
      const entries = older.flatMap((m) => entryOf(m, resultTokens));
      while (entries.length > 0) {
        // Each request carries the summary so far: the chunk gets what is left of the budget.
        const room = chunkTokens - summaryTokens(summary);
        // Too small a window for a summary request: nothing is changed.
        if (room < 200) throw new DaemonError("compaction_failed", { method: "summary", reason: "window_too_small" });
        const chunk = takeChunk(entries, room);
        let text = "";
        // A reply with no text (all reasoning) or cut at its length limit gets one more try, told to be quick and short.
        for (let attempt = 0; attempt < 2 && !text; attempt++) {
          const reply = await input.complete(
            {
              systemPrompt: SUMMARY_SYSTEM_PROMPT,
              messages: [{ role: "user", content: requestText(summary, chunk, attempt > 0), timestamp: Date.now() }],
            },
            { maxTokens, ...(signal ? { signal } : {}) },
          );
          usage = addUsage(usage, reply);
          if (reply.stopReason === "aborted" || signal?.aborted) throw new DaemonError("aborted");
          if (reply.stopReason === "error") {
            const e = llmError(reply.errorMessage, "");
            const reason = e.code === "llm_unreachable" ? "llm_unreachable" : "llm_error";
            throw new DaemonError("compaction_failed", { method: "summary", reason }, reply.errorMessage);
          }
          const got = replyText(reply);
          // A summary cut off at the length limit may miss its last sections: never used as it is.
          const cutOff = reply.stopReason === "length";
          if (got && !cutOff) {
            text = got;
            break;
          }
          if (attempt > 0) {
            const thinking = reply.content.filter((c) => c.type === "thinking").reduce((n, c) => n + (c as { thinking: string }).thinking.length, 0);
            const reason = got ? "summary_cut" : "empty_summary";
            throw new DaemonError("compaction_failed", { method: "summary", reason }, `stopReason ${reply.stopReason}, ${thinking} characters of reasoning, ${got.length} characters of text`);
          }
        }
        summary = text;
      }
      return { messages: [summaryMessage(summary), ...kept], summary, ...(usage ? { usage } : {}) };
    },
  };
}

/** The message that stands for the older ones in the model's view. Model-facing, so English. */
export function summaryMessage(summary: string): AgentMessage {
  const m: AgentMessage & SummaryMark = {
    role: "user",
    content:
      `[Context summary] The earlier part of this session was compacted to save context. This summary replaces it; ` +
      `the messages after it are verbatim.\n\n${summary}`,
    timestamp: Date.now(),
  };
  m.compactionSummary = true;
  return m;
}

/**
 * Where the verbatim tail starts: the earliest place whose tail fits `keepTokens`, else the latest place;
 * 0 when nothing can be summarized. A place is before a user message or a reply: never between a reply and
 * the results of its tool calls. At least one message stays.
 */
export function pickBoundary(messages: readonly AgentMessage[], estimate: (m: readonly AgentMessage[]) => number, keepTokens: number): number {
  // From the end, one message at a time: the tail grows as the place moves back. Never inside the batch the
  // model has not seen yet, also with a steering message after it (astra round 2).
  const pending = pendingStart(messages);
  let tail = 0;
  let best = 0;
  let latest = 0;
  for (let i = messages.length - 1; i >= 1; i--) {
    tail += estimate([messages[i]!]);
    if (messages[i]!.role === "toolResult" || (pending >= 0 && i > pending)) continue;
    if (latest === 0) latest = i;
    if (tail <= keepTokens) best = i;
    else break;
  }
  return best || latest;
}

function findLastIndex<T>(list: readonly T[], pred: (x: T) => boolean): number {
  for (let i = list.length - 1; i >= 0; i--) if (pred(list[i]!)) return i;
  return -1;
}

/** The answer text of a reply, without inline reasoning (`<think>` blocks some servers leave in the text). */
function replyText(reply: AssistantMessage): string {
  const text = reply.content
    .filter((c) => c.type === "text")
    .map((c) => (c as { text: string }).text)
    .join("");
  return splitInlineThinking(text).text;
}

/** `text` without the reasoning some servers leave in it (`<think>` blocks, the last one maybe not closed), and that reasoning. */
export function splitInlineThinking(text: string): { text: string; thinking: string } {
  let thinking = "";
  const rest = text.replace(/<think>([\s\S]*?)(?:<\/think>|$)/g, (_m, t: string) => ((thinking += t), ""));
  return { text: rest.trim(), thinking: thinking.trim() };
}

/** One message as text for the summary request; a tool result keeps at most about `resultTokens`. */
function entryOf(m: AgentMessage, resultTokens: number): string[] {
  if ((m as SummaryMark).compactionSummary) return [`[earlier summary]\n${textOf(m)}`];
  switch (m.role) {
    case "user":
      return [`[user]\n${textOf(m)}`];
    case "assistant": {
      const a = m as AssistantMessage;
      const parts: string[] = [];
      const thinking = a.content
        .filter((c) => c.type === "thinking")
        .map((c) => (c as { thinking: string }).thinking)
        .join("")
        .trim();
      if (thinking) parts.push(`[reasoning] ${cut(thinking, THINKING_MAX - 500, 500)}`);
      const text = a.content
        .filter((c) => c.type === "text")
        .map((c) => (c as { text: string }).text)
        .join("")
        .trim();
      if (text) parts.push(text);
      for (const c of a.content) {
        if (c.type !== "toolCall") continue;
        parts.push(`[tool call ${c.name}] ${cut(JSON.stringify(c.arguments ?? {}), ARGS_MAX, 0)}`);
      }
      if (a.stopReason === "error" && a.errorMessage) parts.push(`[request failed] ${a.errorMessage}`);
      return parts.length ? [`[assistant]\n${parts.join("\n")}`] : [];
    }
    case "toolResult":
    {
      const text = textOf(m);
      const chars = Math.floor(resultTokens * charsPerToken(text));
      return [`[tool result ${m.toolName}${m.isError ? ", error" : ""}]\n${cut(text, Math.floor(chars * 0.75), Math.floor(chars * 0.25))}`];
    }
    default:
      return [];
  }
}

/** Tokens of `text` in a summary request, on the safe side: ASCII at 3 characters a token, other characters at 1.5. */
export function summaryTokens(text: string): number {
  let other = 0;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) > 0x7f) other++;
  return Math.ceil((text.length - other) / 3 + other / 1.5);
}

/** Characters a token of `text` for a summary request (3 for no text). */
export function charsPerToken(text: string): number {
  const tokens = summaryTokens(text);
  return tokens > 0 ? text.length / tokens : 3;
}

function textOf(m: AgentMessage): string {
  const content = (m as { content?: unknown }).content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return (content as { type?: string; text?: string }[])
    .map((c) => (c.type === "text" ? (c.text ?? "") : c.type === "image" ? "[image]" : ""))
    .join("");
}

function cut(text: string, head: number, tail: number): string {
  if (text.length <= head + tail + 40) return text;
  return `${text.slice(0, head)}\n[... ${text.length - head - tail} characters cut ...]\n${tail > 0 ? text.slice(-tail) : ""}`;
}

/**
 * Takes the first entries that fit in `maxTokens` out of `entries` (at least one). A longer user message (or
 * an earlier summary) is split, the rest goes first into the next chunk: what the user asked must reach a
 * summary whole (COMPACT-062). Any other longer entry is cut to fit (its start and end).
 */
function takeChunk(entries: string[], maxTokens: number): string {
  let current = "";
  let used = 0;
  while (entries.length > 0) {
    const raw = entries[0]!;
    const tokens = summaryTokens(raw);
    if (current && used + tokens + 1 > maxTokens) break;
    if (tokens <= maxTokens) {
      entries.shift();
      current = current ? `${current}\n\n${raw}` : raw;
      used += tokens + 1;
      continue;
    }
    // Longer than a whole chunk (and the chunk is empty): split, or cut to its start and end, measured by the
    // text that is sent (COMPACT-062): an average over the whole entry does not bound a part of it.
    const split = /^\[(user|earlier summary)[^\]]*\]\n/.exec(raw);
    if (split) {
      const head = raw.slice(0, Math.max(split[0].length + 1, fitPrefix(raw, maxTokens - 10)));
      entries[0] = `[${split[1]}, continued]\n${raw.slice(head.length)}`;
      return head;
    }
    entries.shift();
    const head = fitPrefix(raw, Math.floor(maxTokens * 0.7));
    const tail = fitPrefix(raw.slice(head).split("").reverse().join(""), Math.floor(maxTokens * 0.2));
    return cut(raw, head, tail);
  }
  return current;
}

/** The longest start of `text` within `maxTokens` (as `summaryTokens` counts it), in characters. */
export function fitPrefix(text: string, maxTokens: number): number {
  let n = Math.min(text.length, Math.floor(Math.max(0, maxTokens) * 3));
  for (;;) {
    const tokens = summaryTokens(text.slice(0, n));
    if (tokens <= maxTokens || n === 0) return n;
    n = Math.max(0, Math.min(n - 1, Math.floor((n * maxTokens) / tokens)));
  }
}

function requestText(earlier: string, chunk: string, hurry: boolean): string {
  const head = earlier ? `Summary of the part before this one:\n<summary>\n${earlier}\n</summary>\n\n` : "";
  const now = hurry ? " Answer with the summary text right away: keep any reasoning very short, and keep the summary well within your answer's length." : "";
  return `${head}The conversation to summarize:\n<conversation>\n${chunk}\n</conversation>\n\nWrite the summary now${earlier ? ", one that covers the earlier summary too" : ""}.${now}`;
}

function addUsage(sum: TokenUsage | undefined, reply: AssistantMessage): TokenUsage | undefined {
  const u = reply.usage;
  if (!u) return sum;
  const base = sum ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 };
  return {
    input: base.input + (u.input || 0),
    output: base.output + (u.output || 0),
    cacheRead: base.cacheRead + (u.cacheRead || 0),
    cacheWrite: base.cacheWrite + (u.cacheWrite || 0),
    totalTokens: base.totalTokens + (u.totalTokens || 0),
  };
}
