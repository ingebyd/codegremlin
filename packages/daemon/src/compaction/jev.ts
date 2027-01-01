// The `jev` compaction method (COMPACT-058): Jev through OpenRouter (`packages/fast-jev-compaction`) decides,
// for every older tool call, whether the call and its result still matter; stale ones are removed together,
// or the result is cut to its start. The first calls after each request of the user stay whatever Jev says
// (`firstCalls`). Every text of the user and the model stays verbatim. Without a key, on
// an error of Jev, or when it removes less than 25%, the compaction is a summary instead (`fallback`).
import type { AgentMessage } from "@mariozechner/pi-agent-core";
import type { AssistantMessage, ToolResultMessage } from "@mariozechner/pi-ai";
import {
  collectToolCalls,
  compact,
  messageChars,
  resolveOptions,
  type CompactOptions,
  type CompactResult,
  type JevAsker,
  type Message as JevMessage,
  type ToolUse,
} from "@code-gremlin/fast-jev-compaction";
import { DaemonError, toUserError } from "../errors.ts";
import type { CompactionFallback, JevCompactionStats, UserError } from "../protocol.ts";
import { estimateMessages, pairsIntact, pendingStart, type CompactionInput, type CompactionMethod, type CompactionResult } from "./core.ts";
import { openRouterError, type OpenRouter } from "./openrouter.ts";
import { createSummaryMethod, type SummaryMark } from "./summary.ts";

/** Below this share of the context removed, Jev did not help: a summary is made instead (user decision). */
export const MIN_REDUCTION = 0.25;
/** Calls right after a request of the user that stay: a login, ids and instructions the rest of the work needs. */
export const FIRST_CALLS = 3;
/** Share of the history those calls may take together; a call over what is left of it is Jev's to judge. */
export const FIRST_CALLS_SHARE = 0.1;
/** Characters of a removed call's arguments kept for the transcript bar. */
const DROPPED_INPUT_CHARS = 160;
/** Entries of the list of removed calls kept for the transcript bar. */
const DROPPED_MAX = 200;

export interface JevMethodOptions {
  openRouter: OpenRouter;
  /** The method of the fallback: the summary. */
  summary: CompactionMethod;
  /** Options of the package's `compact` (thresholds, budgets); its defaults otherwise. */
  compact?: CompactOptions;
}

/** Why Jev did not make the view; a summary is made instead. */
class JevFallback extends Error {
  constructor(readonly error: UserError) {
    super(error.code);
  }
}

export function createJevMethod(opts: JevMethodOptions): CompactionMethod {
  return {
    id: "jev",
    async compact(input: CompactionInput): Promise<CompactionResult> {
      let error: UserError;
      try {
        return await jevCompact(input, opts);
      } catch (err) {
        if (input.signal?.aborted || (err instanceof DaemonError && err.code === "aborted")) throw new DaemonError("aborted");
        // Not a failure of Jev: a fault of the adapter (`internal`). The summary still has its chance.
        error = err instanceof JevFallback ? err.error : toUserError(err);
      }
      const fallback: CompactionFallback = { from: "jev", error };
      input.onFallback?.(fallback, "summary");
      const result = await opts.summary.compact(input);
      return { ...result, method: "summary", fallback };
    },
  };
}

async function jevCompact(input: CompactionInput, opts: JevMethodOptions): Promise<CompactionResult> {
  let key: string | null;
  try {
    key = await opts.openRouter.key();
  } catch (err) {
    throw new JevFallback(openRouterError(err, null));
  }
  if (!key) throw new JevFallback({ code: "openrouter_no_key" });
  const { messages: source, ids } = toJevMessages(input.messages);
  const asker = opts.openRouter.asker(key, input.signal);
  const options = pinPendingBatch(input.messages, opts.compact ?? {});
  // The questions about the first calls are answered here (the package has no option to pin a call).
  const first = firstCalls(input.messages, input.estimate);
  const pinned = new Set<string>();
  for (const c of collectToolCalls(source, resolveOptions(options).preserveRecentMessages)) {
    if (first.has(c.tool_use_id)) pinned.add(`call_${c.id}`).add(`result_${c.id}`);
  }
  let asked = 0;
  // Each request checked first (`beforeRequest`): the history goes out only while the session may send it.
  const guarded: JevAsker = {
    ask: async (state, questions) => {
      const open = Object.entries(questions).filter(([name]) => !pinned.has(name));
      const kept = Object.fromEntries(Object.keys(questions).filter((name) => pinned.has(name)).map((name) => [name, { noul: 1 }]));
      if (open.length === 0) return { answers: kept };
      input.beforeRequest?.();
      asked++;
      const reply = await asker.ask(state, Object.fromEntries(open));
      return { ...reply, answers: { ...reply.answers, ...kept } };
    },
  };
  let result: CompactResult;
  try {
    result = await compact(source, guarded, options);
  } catch (err) {
    if (err instanceof DaemonError) throw new JevFallback(openRouterError(err, key));
    const detail = err instanceof Error ? err.message : String(err);
    // The package throws plain errors of its own: a bad answer, or a history that does not fit.
    if (/Invalid Jev answer/.test(detail)) throw new JevFallback({ code: "openrouter_invalid_answer", detail });
    throw new JevFallback({ code: "jev_history_too_long", detail });
  }
  const held = new Set<string>();
  // Results Jev decided to drop: an image one is the short `[image]` in the package, which it leaves as it is.
  const byId = new Map(collectToolCalls(source, resolveOptions(options).preserveRecentMessages).map((c) => [c.id, c.tool_use_id]));
  const dropResults = new Set(result.decisions.filter((d) => d.action === "drop_result").map((d) => byId.get(d.id)!).filter(Boolean));
  const messages = fromJevMessages(input.messages, ids, result.messages, held, dropResults);
  // The share removed: by characters (as the package counts them) or by the tokens of the model's view,
  // whichever is larger (an image result counts as `[image]` in characters, about 1000 tokens in the view).
  // Both of the view the model gets: calls held back for signed reasoning count as kept (COMPACT-062).
  const before = input.estimate(input.messages);
  const tokenRatio = before > 0 ? (before - input.estimate(messages)) / before : 0;
  const charsBefore = charsOf(source);
  const charRatio = charsBefore > 0 ? (charsBefore - charsOf(toJevMessages(messages).messages)) / charsBefore : 0;
  const ratio = Math.max(charRatio, tokenRatio);
  const reduction = Math.max(0, Math.min(100, Math.floor(ratio * 100)));
  // `reason` tells a client which case it is, so it does not guess by the percentage (COMPACT-062):
  // `no_calls` (no older tool call Jev could judge, so it was not asked), `low` (under 25% removed),
  // `window` (enough removed, but the view still does not fit the window).
  if (!(ratio >= MIN_REDUCTION)) {
    throw new JevFallback({ code: "jev_low_gain", params: { reduction, reason: asked === 0 ? "no_calls" : "low" } });
  }
  // A view that still does not fit the window (an overflow, or a context far over it) would spend the one
  // retry for nothing: the summary gets its chance instead. Overhead: the prompt and tools, as measured.
  const overhead = Math.max(0, input.tokens - input.estimate(input.messages));
  if (overhead + input.estimate(messages) >= input.window) throw new JevFallback({ code: "jev_low_gain", params: { reduction, reason: "window" } });
  if (!pairsIntact(input.messages, messages)) {
    throw new JevFallback({ code: "compaction_failed", params: { method: "jev", reason: "invalid_view" } });
  }
  if (estimateMessages(messages) >= estimateMessages(input.messages)) {
    throw new JevFallback({ code: "compaction_failed", params: { method: "jev", reason: "no_gain" } });
  }
  // Results with an image, by their package id: Jev's drop replaces any of them with a note (astra round 1).
  const images = new Set<string>();
  input.messages.forEach((m, i) => {
    if (m.role === "toolResult" && (m as ToolResultMessage).content.some((c) => c.type === "image") && ids[i]?.[0]) images.add(ids[i]![0]!);
  });
  const dropped = droppedCalls(source, result, options, held, dropResults, images);
  const stats: JevCompactionStats = {
    calls: result.stats.calls,
    kept: result.stats.calls - dropped.calls - dropped.results,
    resultsDropped: dropped.results,
    callsDropped: dropped.calls,
    reduction,
    requests: asked,
    dropped: dropped.list,
  };
  if (asker.usage.input > 0 || asker.usage.output > 0) stats.usage = { ...asker.usage };
  return { messages, jev: stats };
}

// ---- the adapter: session messages (pi) to the package's messages and back ----

/**
 * The package's form of the session's messages, one for one in the same order. Tool calls get ids of their
 * own (`m<message>c<block>`): session ids may repeat or be empty, and the package pairs calls and results by
 * id. A result pairs with a call of the reply right before it (pi's order), like `pairsIntact`; one without
 * such a call gets an id no call has, so the package never touches it. `ids[i]`: the ids of message `i`'s
 * calls (a reply) or of its result (a tool result).
 */
export function toJevMessages(messages: readonly AgentMessage[]): { messages: JevMessage[]; ids: string[][] } {
  const out: JevMessage[] = [];
  const ids: string[][] = [];
  let owner: { id: string; sid: string; used: boolean }[] | null = null;
  messages.forEach((m, i) => {
    if (m.role === "assistant") {
      const a = m as AssistantMessage;
      const toolUses: ToolUse[] = [];
      const calls: { id: string; sid: string; used: boolean }[] = [];
      a.content.forEach((c, k) => {
        if (c.type !== "toolCall") return;
        const sid = `m${i}c${k}`;
        calls.push({ id: c.id, sid, used: false });
        toolUses.push({ tool_use_id: sid, tool: c.name, input: argumentsOf(c.arguments) });
      });
      owner = calls;
      ids.push(calls.map((c) => c.sid));
      out.push({ role: "assistant", text: textOf(m), toolUses });
      return;
    }
    if (m.role === "toolResult") {
      const r = m as ToolResultMessage;
      const call: { id: string; sid: string; used: boolean } | undefined = owner?.find((c) => !c.used && c.id === r.toolCallId);
      if (call) call.used = true;
      const sid = call?.sid ?? `m${i}r`;
      ids.push([sid]);
      out.push({ role: "user", text: "", toolUses: [], toolResults: [{ tool_use_id: sid, text: textOf(m), isError: r.isError === true }] });
      return;
    }
    owner = null;
    ids.push([]);
    out.push({ role: "user", text: textOf(m), toolUses: [] });
  });
  return { messages: out, ids };
}

/**
 * The session's messages with the package's decisions applied: a removed call goes from its reply together
 * with its result message; a cut result keeps the package's text. A reply left with no text and no calls
 * goes (as the package removes it). Messages it did not touch are the same objects.
 */
export function fromJevMessages(
  messages: readonly AgentMessage[],
  ids: readonly string[][],
  compacted: readonly JevMessage[],
  held: Set<string> = new Set(),
  dropResults: ReadonlySet<string> = new Set(),
): AgentMessage[] {
  const calls = new Set<string>();
  const results = new Map<string, string>();
  for (const m of compacted) {
    for (const t of m.toolUses) calls.add(t.tool_use_id);
    for (const r of m.toolResults ?? []) results.set(r.tool_use_id, r.text);
  }
  // A reply with signed reasoning (OpenAI Responses, Anthropic) goes back as it was: its reasoning belongs to
  // its calls, and a server refuses one without the other. A call Jev removed from it keeps a note for a result.
  messages.forEach((m, i) => {
    if (m.role !== "assistant" || !signedReasoning(m as AssistantMessage)) return;
    for (const sid of ids[i] ?? []) {
      if (calls.has(sid)) continue;
      calls.add(sid);
      held.add(sid);
      results.set(sid, REMOVED_NOTE);
    }
  });
  const out: AgentMessage[] = [];
  messages.forEach((m, i) => {
    const own = ids[i] ?? [];
    if (m.role === "assistant") {
      if (own.every((sid) => calls.has(sid))) {
        out.push(m);
        return;
      }
      const a = m as AssistantMessage;
      let n = 0;
      const content = a.content.filter((c) => c.type !== "toolCall" || calls.has(own[n++]!));
      const left = content.some((c) => c.type === "toolCall" || (c.type === "text" && c.text.trim().length > 0));
      if (left) out.push({ ...a, content });
      return;
    }
    if (m.role === "toolResult") {
      const sid = own[0];
      const text = sid === undefined ? undefined : results.get(sid);
      if (text === undefined) return;
      // An image result Jev dropped (COMPACT-062): the package cannot cut `[image]`, so a note stands for it.
      const image = (m as ToolResultMessage).content.some((c) => c.type === "image");
      if (image && sid !== undefined && dropResults.has(sid) && !held.has(sid)) {
        out.push({ ...(m as ToolResultMessage), content: [{ type: "text", text: IMAGE_NOTE }] });
        return;
      }
      if (text === textOf(m)) out.push(m);
      else out.push({ ...(m as ToolResultMessage), content: [{ type: "text", text }] });
      return;
    }
    out.push(m);
  });
  return out;
}

function charsOf(messages: readonly JevMessage[]): number {
  return messages.reduce((n, m) => n + messageChars(m), 0);
}

/** Model-facing, so English: what stands for an image result Jev dropped. */
const IMAGE_NOTE = "[context compaction removed this image result; re-run the tool if needed]";

/** Model-facing, so English: what stands for a removed result whose call has to stay. */
const REMOVED_NOTE = "[context compaction removed this tool result; re-run the tool if needed]";

/**
 * Whether a reply's reasoning is bound to its calls (OpenAI Responses, Anthropic). In Chat Completions pi keeps
 * the wire field's name (`reasoning_content`, `reasoning`) in `thinkingSignature`: no signature, nothing a
 * server checks, so such a reply's calls can go like any other (COMPACT-062). Encrypted reasoning that pi
 * keeps on a call (`thoughtSignature`) does bind the reply, in any format.
 */
function signedReasoning(a: AssistantMessage): boolean {
  // Encrypted reasoning a Chat gateway (OpenRouter `reasoning_details`) bound to a call: pi keeps it on the call.
  if (a.content.some((c) => c.type === "toolCall" && !!c.thoughtSignature)) return true;
  if (a.api === "openai-completions") return false;
  return a.content.some((c) => c.type === "thinking" && (!!c.thinkingSignature || c.redacted === true));
}

/**
 * Whether a message is a request: the user's, or a parent session's to its chip. Not one: a compaction's summary and
 * what the daemon wrote itself (a resume, a report, a note), which come with the same role.
 */
function isRequest(m: AgentMessage): boolean {
  if (m.role !== "user" || (m as SummaryMark).compactionSummary) return false;
  const origin = (m as { origin?: { kind?: string } }).origin;
  return !origin || origin.kind === "parent";
}

/**
 * The calls (by package id, `m<message>c<block>`) that stay whatever Jev says: the first `FIRST_CALLS` after each
 * request of the user. Jev takes any call for one that can be run again, which a login or a join is not. Together
 * they take at most `FIRST_CALLS_SHARE` of the history: the first request's come first, then the newest requests'.
 */
export function firstCalls(messages: readonly AgentMessage[], estimate: (m: readonly AgentMessage[]) => number): Set<string> {
  const { ids } = toJevMessages(messages);
  const requests: { sid: string; tokens: number }[][] = [];
  messages.forEach((m, i) => {
    if (isRequest(m)) requests.push([]);
    const own = requests.at(-1);
    if (m.role !== "assistant" || !own) return;
    const a = m as AssistantMessage;
    const calls = a.content.filter((c) => c.type === "toolCall");
    for (const [n, sid] of ids[i]!.entries()) {
      if (own.length >= FIRST_CALLS) break;
      // Of a reply with several calls each counts alone; its text stays in any case.
      const alone: AgentMessage = { ...a, content: [calls[n]!] };
      const result = messages.find((r, k) => k > i && r.role === "toolResult" && ids[k]![0] === sid);
      own.push({ sid, tokens: estimate(result ? [alone, result] : [alone]) });
    }
  });
  let left = estimate(messages) * FIRST_CALLS_SHARE;
  const out = new Set<string>();
  for (const calls of [...requests.slice(0, 1), ...requests.slice(1).reverse()]) {
    for (const c of calls) {
      if (c.tokens > left) continue;
      left -= c.tokens;
      out.add(c.sid);
    }
  }
  return out;
}

/**
 * The package's options with the newest messages it keeps widened to the latest reply's tool batch when the
 * view ends in its results: the model has not seen them yet, so none of them is a candidate.
 */
export function pinPendingBatch(messages: readonly AgentMessage[], options: CompactOptions): CompactOptions {
  // Steering messages after the results (a parent's to a chip) do not make the batch seen (astra round 2).
  const i = pendingStart(messages);
  if (i < 0) return options;
  const batch = messages.length - i;
  const preserve = resolveOptions(options).preserveRecentMessages;
  return batch > preserve ? { ...options, preserveRecentMessages: batch } : options;
}

/**
 * The calls Jev removed or whose results it cut, oldest first, for the transcript bar: as applied to the
 * messages (a result too short to cut stays as it was and is not counted).
 */
function droppedCalls(
  source: readonly JevMessage[],
  result: CompactResult,
  options: CompactOptions,
  held: ReadonlySet<string>,
  dropResults: ReadonlySet<string> = new Set(),
  images: ReadonlySet<string> = new Set(),
): { calls: number; results: number; list: JevCompactionStats["dropped"] } {
  const calls = new Map(collectToolCalls(source, resolveOptions(options).preserveRecentMessages).map((c) => [c.id, c]));
  const before = new Map<string, string>();
  for (const m of source) for (const r of m.toolResults ?? []) before.set(r.tool_use_id, r.text);
  const after = new Map<string, string>();
  for (const m of result.messages) for (const r of m.toolResults ?? []) after.set(r.tool_use_id, r.text);
  const out = { calls: 0, results: 0, list: [] as JevCompactionStats["dropped"] };
  for (const d of result.decisions) {
    const call = calls.get(d.id);
    if (d.action === "keep" || !call) continue;
    // A call kept for its signed reasoning: only its result went.
    const action = d.action === "drop_call" && !held.has(call.tool_use_id) ? "call" : "result";
    // An image result (a caption or several images too) goes as a note, whatever its text (`fromJevMessages`).
    const image = images.has(call.tool_use_id) && dropResults.has(call.tool_use_id) && !held.has(call.tool_use_id);
    if (action === "result" && !image && after.get(call.tool_use_id) === before.get(call.tool_use_id)) continue;
    if (action === "call") out.calls++;
    else out.results++;
    if (out.list.length < DROPPED_MAX) out.list.push({ tool: d.tool, action, input: oneLine(call.input) });
  }
  return out;
}

function oneLine(input: Record<string, unknown>): string {
  let text: string;
  try {
    text = JSON.stringify(input) ?? "";
  } catch {
    text = "";
  }
  text = text.replace(/\s+/g, " ");
  return text.length > DROPPED_INPUT_CHARS ? `${text.slice(0, DROPPED_INPUT_CHARS - 3)}...` : text;
}

function argumentsOf(args: unknown): Record<string, unknown> {
  return args && typeof args === "object" && !Array.isArray(args) ? (args as Record<string, unknown>) : { arguments: args ?? null };
}

/** The text of a message: its text blocks (an image as `[image]`); a reply's reasoning is not text. */
function textOf(m: AgentMessage): string {
  const content = (m as { content?: unknown }).content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return (content as { type?: string; text?: string }[])
    .map((c) => (c.type === "text" ? (c.text ?? "") : c.type === "image" ? "[image]" : ""))
    .join("");
}

/** The method of each compaction from the settings: `jev` (with its fallback to the summary) or the summary. */
export function selectCompactionMethod(method: () => "summary" | "jev", openRouter: OpenRouter): () => CompactionMethod {
  const summary = createSummaryMethod();
  const jev = createJevMethod({ openRouter, summary });
  return () => (method() === "jev" ? jev : summary);
}
