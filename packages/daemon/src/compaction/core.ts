// Context compaction (M6): what the model gets of a session's transcript, and how full that is.
//
// The transcript (`agent.state.messages`) keeps every message. A compaction adds a record: from its point
// on (`at`, the transcript length then) the model gets the record's `view` in place of the first `at`
// messages, then the messages after it. A method (`CompactionMethod`) turns the current view into a
// smaller one; the core keeps the messages it took unchanged as references into the transcript.
import type { AgentMessage } from "@mariozechner/pi-agent-core";
import type { AssistantMessage, Context } from "@mariozechner/pi-ai";
import type {
  CompactionFallback,
  CompactionInfo,
  CompactionMethodId,
  CompactionTrigger,
  JevCompactionStats,
  TokenUsage,
} from "../protocol.ts";

/** One request to the session's own model and connection (its key, its profile's URL and format). */
export type CompleteFn = (context: Context, opts: { maxTokens: number; signal?: AbortSignal }) => Promise<AssistantMessage>;

/** What a method gets. */
export interface CompactionInput {
  /** What the model gets now (earlier compactions applied), oldest first. Not to be changed in place. */
  messages: readonly AgentMessage[];
  /** The model's context window, tokens. */
  window: number;
  /** Fill of the context now, tokens (system prompt and tools included). */
  tokens: number;
  /** Tokens of some messages, scaled to the server's own count where one is known. */
  estimate: (messages: readonly AgentMessage[]) => number;
  /** A stop of the session. A method passes it to its requests and gives up when it fires. */
  signal?: AbortSignal;
  /** Requests to the session's model (the summary). */
  complete: CompleteFn;
  /**
   * Called before each request a method sends elsewhere (Jev to OpenRouter): throws when the session may not
   * send its history now (a session without a folder whose folder was replaced, POLISH-084).
   */
  beforeRequest?: () => void;
  /**
   * A method that gives up its own way and goes on with another (Jev to the summary) says so here, before it
   * goes on: clients see the method at work and why.
   */
  onFallback?: (fallback: CompactionFallback, method: CompactionMethodId) => void;
}

/** What a method gives back. A method that cannot help throws (a `DaemonError` with the code the client shows). */
export interface CompactionResult {
  /**
   * The new view, oldest first. Messages of the input that go unchanged must be the same objects (`===`):
   * they stay references into the transcript. A tool call and its result stay together or go together.
   */
  messages: AgentMessage[];
  /** The text that replaced older messages, shown to the user (the `summary` method). */
  summary?: string;
  /** Tokens of the method's own requests (to the session's model). */
  usage?: TokenUsage;
  /** The method that made the view, when not the one asked (a fallback). Default: the method's `id`. */
  method?: CompactionMethodId;
  /** The `jev` method: what it removed. */
  jev?: JevCompactionStats;
  /** Why the method asked did not make the view (with `method`). */
  fallback?: CompactionFallback;
}

/** A way to make the context smaller (`summary`, `jev`). */
export interface CompactionMethod {
  readonly id: CompactionMethodId;
  compact(input: CompactionInput): Promise<CompactionResult>;
}

/** A message of a saved view: the transcript's message at `ref`, or a message of its own (a summary). */
export type ViewItem = { ref: number } | { message: AgentMessage };

/** A compaction as the session record keeps it. */
export interface CompactionRecord extends Omit<CompactionInfo, "at"> {
  /** Transcript length when it happened: the view stands for the messages before this index. */
  at: number;
  /** When it ended (ms since epoch). */
  timestamp: number;
  /** The model's view of the first `at` messages. Only the latest record keeps it (older ones are history). */
  view?: ViewItem[];
}

/** The latest compaction that has a view, if any. */
export function latestView(records: readonly CompactionRecord[]): CompactionRecord | undefined {
  for (let i = records.length - 1; i >= 0; i--) if (records[i]!.view) return records[i];
  return undefined;
}

/**
 * What the model gets of `messages` (the transcript, or the loop's copy of it, which has the same order).
 * Without a compaction: the messages themselves.
 */
export function modelView(messages: readonly AgentMessage[], latest: CompactionRecord | undefined): AgentMessage[] {
  if (!latest?.view || latest.at > messages.length) return messages.slice();
  const head: AgentMessage[] = [];
  for (const item of latest.view) {
    if ("ref" in item) {
      const m = item.ref < latest.at ? messages[item.ref] : undefined;
      if (m) head.push(m);
    } else head.push(item.message);
  }
  return [...head, ...messages.slice(latest.at)];
}

/**
 * The view `result` as a record keeps it: messages of the current view become references again, others
 * (a summary) are kept as they are.
 */
export function encodeView(
  result: readonly AgentMessage[],
  messages: readonly AgentMessage[],
  latest: CompactionRecord | undefined,
): ViewItem[] {
  const sources = new Map<AgentMessage, ViewItem>();
  if (latest?.view && latest.at <= messages.length) {
    for (const item of latest.view) {
      const m = "ref" in item ? messages[item.ref] : item.message;
      if (m) sources.set(m, item);
    }
  }
  const from = latest?.view && latest.at <= messages.length ? latest.at : 0;
  for (let i = from; i < messages.length; i++) sources.set(messages[i]!, { ref: i });
  return result.map((m) => sources.get(m) ?? { message: m });
}

/** Messages of the view that are the transcript's own (references), counted the way clients see them. */
export function keptCount(view: readonly ViewItem[]): number {
  return view.filter((v) => "ref" in v).length;
}

/**
 * Whether `next` keeps every tool call with its result as `prev` had them: a result never comes without the
 * reply that made its call, and a reply that goes as it was keeps the results that followed it. Results
 * follow their reply right after it (pi's order), so pairs are found by place: ids may repeat or be "".
 */
export function pairsIntact(prev: readonly AgentMessage[], next: readonly AgentMessage[]): boolean {
  const resultsAfter = (list: readonly AgentMessage[]): Map<AgentMessage, number> => {
    const counts = new Map<AgentMessage, number>();
    let owner: AgentMessage | null = null;
    for (const m of list) {
      if (m.role === "toolResult") {
        if (owner) counts.set(owner, (counts.get(owner) ?? 0) + 1);
      } else owner = m.role === "assistant" ? m : null;
    }
    return counts;
  };
  let owner: AssistantMessage | null = null;
  for (const m of next) {
    if (m.role === "toolResult") {
      if (!owner || !owner.content.some((c) => c.type === "toolCall" && c.id === m.toolCallId)) return false;
    } else owner = m.role === "assistant" ? (m as AssistantMessage) : null;
  }
  const before = resultsAfter(prev);
  const after = resultsAfter(next);
  for (const m of next) {
    if (m.role !== "assistant") continue;
    if ((before.get(m) ?? 0) !== (after.get(m) ?? 0) && before.has(m)) return false;
  }
  return true;
}

/**
 * Where the batch the model has not seen yet starts: the latest reply with tool calls when only its results
 * and user messages (a parent's steering of a chip, queued prompts) came after it, else -1. A compaction keeps
 * that reply and everything after it as it is (astra round 2).
 */
export function pendingStart(messages: readonly AgentMessage[]): number {
  let i = messages.length - 1;
  let results = 0;
  for (; i >= 0; i--) {
    const role = messages[i]!.role;
    if (role === "toolResult") results++;
    else if (role !== "user") break;
  }
  return i >= 0 && results > 0 && messages[i]!.role === "assistant" ? i : -1;
}

// ---- token counts ----

/** Tokens of an image in a request, roughly (servers count 500 to 1600 for common sizes). */
export const IMAGE_TOKENS = 1000;
/** Characters per token for code and English text (ASCII), roughly. */
const CHARS_PER_TOKEN = 4;
/**
 * Characters per token for everything else, on the safe side (COMPACT-062): Russian text with numbers came to
 * 1.84 characters per token on qwen, so a 4-character estimate let a context past the window slip under the
 * threshold. An estimate counts what the server has not counted yet (messages after its last reply).
 */
const OTHER_CHARS_PER_TOKEN = 1.5;

/** Rough tokens of text: ASCII at 4 characters per token, other characters at 1.5. */
export function estimateText(text: string): number {
  let other = 0;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) > 0x7f) other++;
  return (text.length - other) / CHARS_PER_TOKEN + other / OTHER_CHARS_PER_TOKEN;
}

/** Rough tokens of one message: its text, thinking, tool call arguments and images. */
export function estimateMessage(m: AgentMessage): number {
  let tokens = 16 / CHARS_PER_TOKEN;
  let images = 0;
  const content = (m as { content?: unknown }).content;
  if (typeof content === "string") tokens += estimateText(content);
  else if (Array.isArray(content)) {
    for (const c of content as { type?: string; text?: string; thinking?: string; arguments?: unknown; name?: string }[]) {
      if (c.type === "text") tokens += estimateText(c.text ?? "");
      else if (c.type === "thinking") tokens += estimateText(c.thinking ?? "");
      else if (c.type === "toolCall") tokens += estimateText((c.name ?? "") + JSON.stringify(c.arguments ?? {}));
      else if (c.type === "image") images++;
    }
  }
  return Math.ceil(tokens) + images * IMAGE_TOKENS;
}

export function estimateMessages(messages: readonly AgentMessage[]): number {
  let n = 0;
  for (const m of messages) n += estimateMessage(m);
  return n;
}

/** Rough tokens of the system prompt and the tool definitions that go with every request. */
export function estimateOverhead(systemPrompt: string, tools: readonly { name: string; description?: string; parameters?: unknown }[]): number {
  let tokens = estimateText(systemPrompt);
  for (const t of tools) tokens += estimateText(t.name + (t.description ?? "") + JSON.stringify(t.parameters ?? {}));
  return Math.ceil(tokens);
}

/** Every token of a reply's request and the reply itself, as the server counted them; 0 when it counted none. */
function requestTokens(m: AgentMessage): number {
  if (m.role !== "assistant") return 0;
  const u = (m as AssistantMessage).usage as Partial<AssistantMessage["usage"]> | undefined;
  if (!u || typeof u !== "object") return 0;
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);
  return n(u.input) + n(u.cacheRead) + n(u.cacheWrite) + n(u.output);
}

export interface Fill {
  /** Tokens the next request would have. */
  tokens: number;
  /** The server's count over the estimate (1 when the server counted nothing yet), for estimates of other messages. */
  scale: number;
}

/**
 * How full the next request is: the server's count of the last reply whose request had this view (`trustFrom`:
 * the view's index from which replies were made with it; earlier ones saw a larger context), plus an estimate
 * of what came after it. Without such a reply: an estimate of all of it, or the last compaction's result plus
 * what came since.
 */
export function measureFill(
  view: readonly AgentMessage[],
  overhead: number,
  trustFrom: number,
  latest?: { tokensAfter: number; tail: number },
): Fill {
  // Never below an estimate of the whole request now: the system prompt or the tools (MCP) may have grown
  // since the counted reply.
  const whole = overhead + estimateMessages(view);
  for (let i = view.length - 1; i >= Math.max(0, trustFrom); i--) {
    const counted = requestTokens(view[i]!);
    if (counted <= 0) continue;
    const estimated = overhead + estimateMessages(view.slice(0, i + 1));
    const scale = Math.min(4, Math.max(0.5, counted / Math.max(1, estimated)));
    return { tokens: Math.max(whole, counted + Math.round(scale * estimateMessages(view.slice(i + 1)))), scale };
  }
  if (latest) {
    return { tokens: Math.max(whole, latest.tokensAfter + estimateMessages(view.slice(view.length - latest.tail))), scale: 1 };
  }
  return { tokens: whole, scale: 1 };
}

/** A compaction trigger and method of a record, as clients get it. */
export function compactionInfo(r: CompactionRecord): CompactionInfo {
  const info: CompactionInfo = {
    id: r.id,
    method: r.method,
    trigger: r.trigger,
    tokensBefore: r.tokensBefore,
    tokensAfter: r.tokensAfter,
    window: r.window,
    kept: r.kept,
    summarized: r.summarized,
    at: r.timestamp,
  };
  if (r.summary !== undefined) info.summary = r.summary;
  if (r.usage) info.usage = r.usage;
  if (r.jev) info.jev = r.jev;
  if (r.fallback) info.fallback = r.fallback;
  return info;
}

const TRIGGERS: readonly CompactionTrigger[] = ["auto", "manual", "overflow"];

/** The compactions of a saved record that can be used (records come from disk: checked field by field). */
export function restoreCompactions(raw: unknown, transcript: number | readonly AgentMessage[]): CompactionRecord[] {
  if (!Array.isArray(raw)) return [];
  const messages = typeof transcript === "number" ? transcript : transcript.length;
  const out: CompactionRecord[] = [];
  const num = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v >= 0;
  for (const r of raw as Partial<CompactionRecord>[]) {
    if (!r || typeof r !== "object" || typeof r.id !== "string" || typeof r.method !== "string") continue;
    if (!TRIGGERS.includes(r.trigger as CompactionTrigger)) continue;
    if (![r.at, r.tokensBefore, r.tokensAfter, r.window, r.kept, r.summarized, r.timestamp].every(num)) continue;
    if (r.at! > messages || (out.length > 0 && r.at! < out[out.length - 1]!.at)) continue;
    const rec: CompactionRecord = {
      id: r.id,
      method: r.method as CompactionMethodId,
      trigger: r.trigger as CompactionTrigger,
      at: r.at!,
      tokensBefore: r.tokensBefore!,
      tokensAfter: r.tokensAfter!,
      window: r.window!,
      kept: r.kept!,
      summarized: r.summarized!,
      timestamp: r.timestamp!,
    };
    if (typeof r.summary === "string") rec.summary = r.summary;
    if (r.usage && typeof r.usage === "object") rec.usage = r.usage;
    const jev = restoreJevStats(r.jev);
    if (jev) rec.jev = jev;
    if (isFallback(r.fallback)) rec.fallback = r.fallback;
    // An empty view stands for nothing (no method makes one): it would drop the first `at` messages (astra round 1).
    if (Array.isArray(r.view) && (r.view.length > 0 || r.at === 0) && r.view.every((v) => isViewItem(v, r.at!))) {
      // With the transcript at hand: every result of the view comes with its call (astra round 2).
      const resolved = typeof transcript === "number" ? null : r.view.map((v) => ("ref" in v ? transcript[v.ref]! : v.message));
      if (!resolved || pairsIntact(resolved, resolved)) rec.view = r.view;
    }
    out.push(rec);
  }
  // Only the latest one is used: an older view is history.
  for (let i = 0; i < out.length - 1; i++) delete out[i]!.view;
  // A latest record without a usable view: the model gets the transcript as it is (nothing is lost).
  return out;
}

/**
 * The Jev stats of a saved record, checked field by field (COMPACT-062): counters are numbers, every removed
 * call has a tool name, an action and a start of its arguments. A broken item of `dropped` is skipped; broken
 * counters drop the stats (the bar then shows the record without them).
 */
function restoreJevStats(v: unknown): JevCompactionStats | undefined {
  if (!v || typeof v !== "object") return undefined;
  const j = v as Record<string, unknown>;
  const num = (x: unknown) => typeof x === "number" && Number.isFinite(x) && x >= 0;
  if (!["calls", "kept", "resultsDropped", "callsDropped", "reduction", "requests"].every((k) => num(j[k]))) return undefined;
  if (!Array.isArray(j.dropped)) return undefined;
  const dropped: JevCompactionStats["dropped"] = [];
  for (const d of j.dropped as unknown[]) {
    if (!d || typeof d !== "object") continue;
    const x = d as Record<string, unknown>;
    if (typeof x.tool !== "string" || typeof x.input !== "string" || (x.action !== "call" && x.action !== "result")) continue;
    dropped.push({ tool: x.tool, action: x.action, input: x.input });
  }
  const out: JevCompactionStats = {
    calls: j.calls as number,
    kept: j.kept as number,
    resultsDropped: j.resultsDropped as number,
    callsDropped: j.callsDropped as number,
    reduction: j.reduction as number,
    requests: j.requests as number,
    dropped,
  };
  const u = j.usage as Record<string, unknown> | undefined;
  if (u && typeof u === "object" && num(u.input) && num(u.output)) out.usage = { input: u.input as number, output: u.output as number };
  return out;
}

function isFallback(v: unknown): v is CompactionFallback {
  if (!v || typeof v !== "object") return false;
  const f = v as { from?: unknown; error?: { code?: unknown } };
  return f.from === "jev" && !!f.error && typeof f.error === "object" && typeof f.error.code === "string";
}

function isViewItem(v: unknown, at: number): v is ViewItem {
  if (!v || typeof v !== "object") return false;
  const x = v as { ref?: unknown; message?: unknown };
  if (typeof x.ref === "number") return Number.isInteger(x.ref) && x.ref >= 0 && x.ref < at;
  return isViewMessage(x.message);
}

/**
 * A message of a saved view that a provider can take (COMPACT-062): a known role with its content in shape.
 * A damaged one would silently drop the prefix it stands for, or fail the request.
 */
function isViewMessage(v: unknown): boolean {
  if (!v || typeof v !== "object") return false;
  const m = v as { role?: unknown; content?: unknown; toolCallId?: unknown };
  const blocks = (allowed: readonly string[]) => Array.isArray(m.content) && (m.content as unknown[]).every((c) => isBlock(c, allowed));
  if (m.role === "user") return typeof m.content === "string" || blocks(["text", "image"]);
  if (m.role === "assistant") return blocks(["text", "thinking", "toolCall"]);
  if (m.role === "toolResult") return blocks(["text", "image"]) && typeof m.toolCallId === "string";
  return false;
}

/** A content block of a role's `allowed` types with the fields a provider reads (COMPACT-062). */
function isBlock(v: unknown, allowed: readonly string[]): boolean {
  if (!v || typeof v !== "object") return false;
  const b = v as Record<string, unknown>;
  if (typeof b.type !== "string" || !allowed.includes(b.type)) return false;
  switch (b.type) {
    case "text":
      return typeof b.text === "string";
    case "thinking":
      return typeof b.thinking === "string";
    case "image":
      return typeof b.data === "string" && typeof b.mimeType === "string";
    case "toolCall":
      return typeof b.id === "string" && typeof b.name === "string" && !!b.arguments && typeof b.arguments === "object";
    default:
      return false;
  }
}
