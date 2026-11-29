// Tool results of one step that do not fit the model's window (COMPACT-063).
//
// When the results of the latest step are larger than the window even after a compaction (a compaction never
// splits a tool call from its result, so a fresh batch stays as it is), the request would go out longer than
// the window: a server refuses it, or (LM Studio) cuts it silently and the model invents what it lost. The
// daemon then cuts the largest results of that step down to the free room: the model gets the head and the
// tail of each with a note in the middle on what was cut and how to read it in parts. The transcript keeps the
// whole result; the record keeps how each one was cut (`TruncationRecord`), so the model gets the same cut
// version in later requests and after a restart.
import type { AgentMessage } from "@mariozechner/pi-agent-core";
import type { ImageContent, TextContent, ToolResultMessage } from "@mariozechner/pi-ai";
import type { ToolResultTruncation } from "../protocol.ts";
import { estimateText, IMAGE_TOKENS } from "./core.ts";

/** How one tool result of the transcript was cut, as the session record keeps it. */
export interface TruncationRecord extends ToolResultTruncation {
  /** The result's index in the transcript. */
  index: number;
  /** Its call's id (a check that the index still points at it). */
  toolCallId: string;
  /** Characters of its text (text blocks joined by "\n") the model gets from the start, and from the end. */
  head: number;
  tail: number;
  /** Images of the result, in order, the model still gets (the others are replaced by a note). */
  images: number;
  /** When it was cut (ms since epoch). */
  timestamp: number;
}

/** Fewest tokens a cut result gets: its note and a little of the text around it. */
export const MIN_RESULT_TOKENS = 96;
/** Share of a cut text kept from its start; the rest comes from its end (errors and summaries are often last). */
const HEAD_SHARE = 0.7;

/** The text of a result's text blocks, joined as the model would read them. */
export function resultText(m: ToolResultMessage): string {
  return m.content
    .filter((c): c is TextContent => c.type === "text")
    .map((c) => c.text)
    .join("\n");
}

function resultImages(m: ToolResultMessage): ImageContent[] {
  return m.content.filter((c): c is ImageContent => c.type === "image");
}

/**
 * Token budgets for the results of one step, so that together they fit `budget`: results that fit an equal
 * share are not touched, the room they leave goes to the larger ones; each larger one gets the same share.
 * `sizes` are the results' tokens. Returns a budget per result, `undefined` for one that stays whole.
 */
export function shareBudget(sizes: readonly number[], budget: number): (number | undefined)[] {
  const out: (number | undefined)[] = sizes.map(() => undefined);
  const total = sizes.reduce((a, b) => a + b, 0);
  if (total <= budget) return out;
  const order = sizes.map((size, i) => ({ size, i })).sort((a, b) => a.size - b.size);
  let left = Math.max(0, budget);
  let k = 0;
  // The smaller ones that fit the share of what is left stay whole.
  while (k < order.length) {
    const share = left / (order.length - k);
    if (order[k]!.size > share) break;
    left -= order[k]!.size;
    k++;
  }
  const share = Math.max(MIN_RESULT_TOKENS, Math.floor(left / Math.max(1, order.length - k)));
  for (; k < order.length; k++) out[order[k]!.i] = share;
  return out;
}

/**
 * How to cut `m` to about `tokens` (`scale`: the server's tokens per estimated token, for the text), or
 * `undefined` when it fits as it is. Images stay whole while they take at most half of the budget (all of it
 * for a result without text); the others are left out with a note. The text keeps its head and tail at line
 * breaks where it can.
 */
export function planCut(
  m: ToolResultMessage,
  index: number,
  tokens: number,
  scale: number,
  window: number,
  now: number,
): TruncationRecord | undefined {
  const text = resultText(m);
  const images = resultImages(m);
  const textTokens = scale * estimateText(text);
  // An image costs what the fitter counts for it: scaled like the text (astra round 2).
  const image = scale * IMAGE_TOKENS;
  if (textTokens + images.length * image <= tokens) return undefined;
  const room = Math.max(MIN_RESULT_TOKENS, tokens);
  const imageRoom = text.length > 0 ? Math.max(room / 2, room - textTokens) : room;
  let kept = 0;
  while (kept < images.length && (kept + 1) * image <= imageRoom) kept++;
  // The note takes some of the room too.
  const textRoom = Math.max(0, room - kept * image - NOTE_TOKENS);
  let head = text.length;
  let tail = 0;
  if (textTokens > textRoom) {
    const perChar = textTokens / Math.max(1, text.length);
    [head, tail] = cutPoints(text, Math.floor(textRoom / perChar));
    // The kept head and tail by their own text: denser than the whole (Cyrillic around an ASCII middle) they
    // would take more than the room (astra round 1). Shrink until they fit.
    for (let k = 0; k < 12 && head + tail > 0; k++) {
      const kept = scale * (estimateText(text.slice(0, head)) + estimateText(text.slice(text.length - tail)));
      if (kept <= textRoom) break;
      [head, tail] = cutPoints(text, Math.floor(((head + tail) * textRoom) / kept) - 1);
    }
  }
  const removed = text.slice(head, text.length - tail);
  if (removed.length === 0 && kept === images.length) return undefined;
  return {
    index,
    toolCallId: m.toolCallId,
    head,
    tail,
    images: kept,
    totalChars: text.length,
    removedChars: removed.length,
    removedLines: lineCount(removed),
    removedImages: images.length - kept,
    window,
    timestamp: now,
  };
}

/**
 * A cut of `m` at most as large as both `prev` and `next` in every part (head, tail, images): a result is only
 * ever cut further, never given back. `undefined` when it keeps nothing less than `prev`.
 */
export function tighterCut(m: ToolResultMessage, prev: TruncationRecord, next: TruncationRecord): TruncationRecord | undefined {
  const head = Math.min(prev.head, next.head);
  const tail = Math.min(prev.tail, next.tail);
  const images = Math.min(prev.images, next.images);
  if (head === prev.head && tail === prev.tail && images === prev.images) return undefined;
  const text = resultText(m);
  const removed = text.slice(head, text.length - tail);
  return {
    ...next,
    head,
    tail,
    images,
    removedChars: removed.length,
    removedLines: lineCount(removed),
    removedImages: resultImages(m).length - images,
  };
}

/** Rough tokens of the note in the middle of a cut result. */
const NOTE_TOKENS = 90;

/** Where a text cut to `chars` characters ends its head and starts its tail (lengths), at line breaks where it can. */
function cutPoints(text: string, chars: number): [number, number] {
  if (chars <= 0) return [0, 0];
  let head = Math.floor(chars * HEAD_SHARE);
  let tail = chars - head;
  // Whole lines, unless that would lose more than half of the part (one huge line).
  const nl = text.lastIndexOf("\n", head);
  if (nl >= head / 2) head = nl + 1;
  const start = text.length - tail;
  const nl2 = text.indexOf("\n", start);
  if (nl2 >= 0 && text.length - (nl2 + 1) >= tail / 2) tail = text.length - (nl2 + 1);
  if (head + tail > text.length) return [text.length, 0];
  return [head, tail];
}

/** Lines of a removed piece: those it touches. */
function lineCount(s: string): number {
  if (s.length === 0) return 0;
  let n = 1;
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) === 10) n++;
  // A piece that ends with its line break does not touch the next line.
  return s.endsWith("\n") ? n - 1 : n;
}

/**
 * The message the model gets for `m` cut by `rec`: the head, the note, the tail, then the images kept and a
 * note for those left out. `args` are its call's arguments (a `read` note names the file lines to read).
 */
export function applyCut(m: ToolResultMessage, rec: TruncationRecord, args?: Record<string, unknown>): ToolResultMessage {
  const text = resultText(m);
  const removed = text.slice(rec.head, text.length - rec.tail);
  const content: (TextContent | ImageContent)[] = [];
  const parts: string[] = [];
  if (rec.head > 0) parts.push(text.slice(0, rec.head));
  if (removed.length > 0) parts.push(cutNote(m.toolName, removed, rec, args));
  if (rec.tail > 0) parts.push(text.slice(text.length - rec.tail));
  if (parts.length > 0) content.push({ type: "text", text: parts.join(parts[0]!.endsWith("\n") ? "" : "\n") });
  const images = resultImages(m);
  content.push(...images.slice(0, rec.images));
  if (images.length > rec.images) {
    content.push({
      type: "text",
      text: `[${images.length - rec.images} image(s) of this result left out: they did not fit in the model's context window.]`,
    });
  }
  return { ...m, content };
}

/** The note in the middle of a cut text, for the model (English, like the tools' own notes). */
function cutNote(tool: string, removed: string, rec: TruncationRecord, args?: Record<string, unknown>): string {
  const what = `${rec.removedLines} line(s), ${removed.length} characters`;
  const lines = readLines(removed);
  let how: string;
  if (tool === "read" && lines) {
    const path = typeof args?.path === "string" ? ` path=${JSON.stringify(args.path)}` : "";
    how = `File lines ${lines[0]}-${lines[1]} are not shown. Read them with the read tool in parts:${path} offset=${lines[0]} limit=200, then go on from the next offset; do not guess their content.`;
  } else {
    how = "Do not guess what was cut. Get it in smaller parts: for a file, the read tool with offset and limit; for a command, run it again with less output (head, tail, grep, sed -n).";
  }
  return `\n[... ${what} of this tool result were cut here: all the results of this step together did not fit in the model's context window. ${how}]\n`;
}

/** The first and last line numbers of a piece of `read` output (lines "  12\ttext"), when it has them. */
function readLines(removed: string): [number, number] | undefined {
  const all = removed.split("\n");
  const num = (line: string | undefined) => {
    const m = line === undefined ? null : /^\s*(\d+)\t/.exec(line);
    return m ? Number(m[1]) : undefined;
  };
  // The piece may start inside a line: the first whole numbered line, or the one before the second.
  let first = num(all[0]);
  if (first === undefined) {
    const second = num(all[1]);
    if (second !== undefined) first = Math.max(1, second - 1);
  }
  let last: number | undefined;
  for (let i = all.length - 1; i >= 0 && last === undefined; i--) last = num(all[i]);
  return first !== undefined && last !== undefined && last >= first ? [first, last] : undefined;
}

/** Results of the latest step: the tool results right after the transcript's last assistant message. */
export function latestStep(messages: readonly AgentMessage[]): number[] {
  let i = messages.length - 1;
  while (i >= 0 && messages[i]!.role !== "assistant") i--;
  const out: number[] = [];
  for (let j = i + 1; j < messages.length; j++) if (messages[j]!.role === "toolResult") out.push(j);
  return out;
}

/** The truncations of a saved record that still point at a tool result of `messages` (records come from disk). */
export function restoreTruncations(raw: unknown, messages: readonly AgentMessage[]): TruncationRecord[] {
  if (!Array.isArray(raw)) return [];
  const out: TruncationRecord[] = [];
  const num = (v: unknown) => typeof v === "number" && Number.isInteger(v) && v >= 0;
  for (const r of raw as Partial<TruncationRecord>[]) {
    if (!r || typeof r !== "object" || typeof r.toolCallId !== "string") continue;
    const keys = ["index", "head", "tail", "images", "totalChars", "removedChars", "removedLines", "removedImages", "window", "timestamp"] as const;
    if (!keys.every((k) => num(r[k]))) continue;
    const m = messages[r.index!];
    if (!m || m.role !== "toolResult" || m.toolCallId !== r.toolCallId) continue;
    const text = resultText(m);
    if (r.head! + r.tail! > text.length) continue;
    out.push({
      index: r.index!,
      toolCallId: r.toolCallId,
      head: r.head!,
      tail: r.tail!,
      images: r.images!,
      totalChars: r.totalChars!,
      removedChars: r.removedChars!,
      removedLines: r.removedLines!,
      removedImages: r.removedImages!,
      window: r.window!,
      timestamp: r.timestamp!,
    });
  }
  return out;
}

/** What clients get of a truncation. */
export function truncationInfo(r: TruncationRecord): ToolResultTruncation {
  return {
    totalChars: r.totalChars,
    removedChars: r.removedChars,
    removedLines: r.removedLines,
    removedImages: r.removedImages,
    window: r.window,
  };
}
