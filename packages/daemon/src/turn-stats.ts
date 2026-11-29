// How long a turn took and how fast the model wrote (POLISH-083). The session manager times every request to
// the model (sent, first token, end) and sums them up when the turn ends `done`; pure helpers live here.
import type { AssistantMessage, AssistantMessageEvent } from "@mariozechner/pi-ai";
import { estimateText } from "./compaction/core.ts";
import type { TurnStats } from "./protocol.ts";

/** One request to the model, timed by the daemon. */
export interface RequestTiming {
  /** `Date.now()` when the request went to the stream function. */
  sentAt: number;
  /** When its first output arrived (text, reasoning or a tool call); absent: none came. */
  firstTokenAt?: number;
  /**
   * When its last output arrived. Generation is first to last output: what comes after (the usage, the end) is
   * not generation, and a reply that came in one piece has none to measure (codex round 1).
   */
  lastOutputAt?: number;
  /** When its reply ended. */
  endAt: number;
  /** Output tokens of the reply: the server's count, else the estimate. */
  outputTokens: number;
  /** `outputTokens` is the daemon's estimate. */
  estimated: boolean;
}

/** A stream event that is the reply's first output: a piece of text or reasoning, or a tool call begun. */
export function isOutput(e: AssistantMessageEvent): boolean {
  switch (e.type) {
    case "text_delta":
    case "thinking_delta":
    case "toolcall_delta":
      return e.delta !== "";
    case "toolcall_start":
      return true;
    default:
      return false;
  }
}

/**
 * Output tokens of a reply: what the server counted, else an estimate from its text, reasoning and tool calls
 * (`estimated`). An estimate of nothing is 0 and not an estimate; of something, at least 1 (codex round 1).
 */
export function outputTokensOf(m: AssistantMessage): { tokens: number; estimated: boolean } {
  const counted = m.usage?.output;
  if (typeof counted === "number" && Number.isFinite(counted) && counted > 0) return { tokens: counted, estimated: false };
  let estimate = 0;
  for (const c of m.content ?? []) {
    if (c.type === "text") estimate += estimateText(c.text);
    else if (c.type === "thinking") estimate += estimateText(c.thinking);
    else if (c.type === "toolCall") estimate += estimateText(c.name + JSON.stringify(c.arguments ?? {}));
  }
  if (estimate <= 0) return { tokens: 0, estimated: false };
  return { tokens: Math.max(1, Math.round(estimate)), estimated: true };
}

/**
 * The turn's stats from its requests: `start` is when the message that started it was sent. Null for a turn
 * with no output (no request, or every reply empty): there is nothing to tell about the model's speed.
 */
export function summarizeTurn(start: number, requests: readonly RequestTiming[]): TurnStats | null {
  if (requests.length === 0) return null;
  let outputTokens = 0;
  let generationMs = 0;
  let estimated = false;
  for (const r of requests) {
    outputTokens += r.outputTokens;
    if (r.estimated) estimated = true;
    if (r.firstTokenAt !== undefined && r.lastOutputAt !== undefined) generationMs += Math.max(0, r.lastOutputAt - r.firstTokenAt);
  }
  if (outputTokens <= 0) return null;
  const first = requests[0]!;
  const end = requests.at(-1)!.endAt;
  // The wait for the first token: of the first request that wrote something (one that failed before any output,
  // a server gone down, has no first token, codex round 2); a reply that came only at its end waited all of it.
  // The earliest request with output counts, also one whose output came only at its end (codex round 1 of POLISH-084).
  const wrote = requests.find((r) => r.firstTokenAt !== undefined || r.outputTokens > 0) ?? first;
  return {
    durationMs: Math.max(0, end - Math.min(start, first.sentAt)),
    outputTokens,
    generationMs,
    firstTokenMs: Math.max(0, (wrote.firstTokenAt ?? wrote.endAt) - wrote.sentAt),
    requests: requests.length,
    estimated,
  };
}

/** Stats read back from a session file: every field checked, else none. */
export function turnStatsOf(v: unknown): TurnStats | undefined {
  if (!v || typeof v !== "object") return undefined;
  const r = v as Partial<Record<keyof TurnStats, unknown>>;
  const ms = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x) && x >= 0;
  if (!ms(r.durationMs) || !ms(r.outputTokens) || !ms(r.generationMs) || !ms(r.firstTokenMs) || typeof r.estimated !== "boolean") return undefined;
  if (typeof r.requests !== "number" || !Number.isSafeInteger(r.requests) || r.requests < 1 || r.outputTokens <= 0) return undefined;
  return {
    durationMs: r.durationMs,
    outputTokens: r.outputTokens,
    generationMs: r.generationMs,
    firstTokenMs: r.firstTokenMs,
    requests: r.requests,
    estimated: r.estimated,
  };
}
