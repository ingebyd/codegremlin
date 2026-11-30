// Text loop guard (POLISH-088): a small local model (LFM3-Omni-2B) wrote the same list line 74 times until
// the user stopped it. The daemon watches each text block and each thinking block of a reply as it streams;
// it fires when one non-empty line (list numbers, markers and spaces normalized) comes `TEXT_LOOP_REPEATS`
// times in a row, or when the block ends with the same piece of `TEXT_LOOP_MIN_CHUNK` or more characters
// `TEXT_LOOP_REPEATS` times in a row (a loop without line breaks). The reply is cut before the second copy.

import type { AssistantMessage, AssistantMessageEventStream } from "@mariozechner/pi-ai";
import { createAssistantMessageEventStream } from "@mariozechner/pi-ai";
import { DaemonError, encodeUserError } from "./errors.ts";

/** Copies in a row that make a loop (lines or pieces). */
export const TEXT_LOOP_REPEATS = 8;
/** Shortest piece the tail rule looks for. */
export const TEXT_LOOP_MIN_CHUNK = 40;
/** Longest piece the tail rule looks for (each character costs this many comparisons). */
export const TEXT_LOOP_MAX_CHUNK = 1000;
/** Longest `sample` of the error. */
export const TEXT_LOOP_SAMPLE = 80;

/** A loop found in a block: how many copies, the repeated text, and where the block is cut (before copy 2). */
export interface TextLoopHit {
  repeats: number;
  sample: string;
  cut: number;
}

/** A list number or marker at a line's start: `1.`, `2)`, `a.`, `-`, `*`, `+`, `•`, or one alone on its line. */
const LIST_MARK = /(?:\d+[.)]|[a-zA-Z][.)]|[-*+•·–])(?:\s+|$)/y;
/** Quote marks at a line's start (`>`, `> >`). */
const QUOTE_MARK = /(?:>\s*)+/y;

/** A line as the line rule compares it: list number or marker gone, spaces collapsed. Empty: not counted. */
export function normalizeLine(line: string): string {
  const s = line.trim();
  // `1. - foo`: every leading mark goes, read once from the start (a line of 100k `- ` costs no more than it is long).
  let at = 0;
  for (;;) {
    QUOTE_MARK.lastIndex = at;
    if (QUOTE_MARK.test(s)) at = QUOTE_MARK.lastIndex;
    LIST_MARK.lastIndex = at;
    if (!LIST_MARK.test(s)) break;
    at = LIST_MARK.lastIndex;
  }
  return s.slice(at).replace(/\s+/g, " ").trim();
}

/** A piece worth calling a loop: it has a letter or a digit (a long `=====` rule is not one). */
const MEANINGFUL = /[\p{L}\p{N}]/u;

function sampleOf(text: string): string {
  const s = text.replace(/\s+/g, " ").trim();
  if (s.length <= TEXT_LOOP_SAMPLE) return s;
  // Not half a surrogate pair at the end.
  return s.slice(0, SURROGATE_HI(s.charCodeAt(TEXT_LOOP_SAMPLE - 1)) ? TEXT_LOOP_SAMPLE - 1 : TEXT_LOOP_SAMPLE);
}

const SURROGATE_HI = (c: number) => c >= 0xd800 && c <= 0xdbff;
const SURROGATE_LO = (c: number) => c >= 0xdc00 && c <= 0xdfff;

/** Whether the code point `cp` is a letter or a digit; ASCII without a regex. */
function meaningful(cp: number): boolean {
  if (cp < 0x80) return (cp >= 0x30 && cp <= 0x39) || ((cp | 0x20) >= 0x61 && (cp | 0x20) <= 0x7a);
  return MEANINGFUL.test(String.fromCodePoint(cp));
}

let graphemes: Intl.Segmenter | undefined;

/**
 * The nearest place at or before `cut` that splits neither a surrogate pair nor (where `Intl.Segmenter` sees it)
 * a grapheme such as an emoji with modifiers.
 */
export function safeCut(text: string, cut: number): number {
  if (cut <= 0 || cut >= text.length) return cut;
  let at = SURROGATE_HI(text.charCodeAt(cut - 1)) && SURROGATE_LO(text.charCodeAt(cut)) ? cut - 1 : cut;
  const from = Math.max(0, cut - 64);
  graphemes ??= new Intl.Segmenter(undefined, { granularity: "grapheme" });
  let best = -1;
  for (const s of graphemes.segment(text.slice(from, Math.min(text.length, cut + 64)))) {
    const b = from + s.index;
    if (b > cut) break;
    best = b;
  }
  // The window's first boundary is only its start: trusted when the window starts the text.
  if (best > from || (best === 0 && from === 0)) at = Math.min(at, best);
  return at;
}

/** Drops lone surrogates (a sample cut out of the middle of a pair). */
function wholeChars(s: string): string {
  return s.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "");
}

/**
 * Watches one block's text as it grows. The work is linear in the text: each code unit is compared only with
 * the earlier units of the same value within `maxChunk` (kept in a bounded ring), and the text itself is kept
 * as whole deltas, never re-read.
 */
export class TextLoopDetector {
  /** The deltas as they came (joined when the text is asked for). */
  private parts: string[] = [];
  /** Code units seen. */
  private n = 0;
  /** The line being written: where it starts, its text so far. */
  private lineStart = 0;
  private lineText = "";
  /** The line rule: the normalized line of the run, its copies, where its second copy starts. */
  private runKey = "";
  private runCount = 0;
  private runSecond = 0;
  private runSample = "";
  /** The last letter or digit (the tail rule takes only pieces with one): index of its last unit, -1 before any. */
  private lastMeaningful = -1;
  /** The high half of a surrogate pair that ended the last delta (its low half comes next), -1 if none. */
  private pendingHigh = -1;
  /** The tail rule. `lastOf[c]`: the last index of unit `c`; `prevSame[i & mask]`: the one before `i` with its value. */
  private lastOf = new Int32Array(0x10000).fill(-1);
  private prevSame: Int32Array;
  private readonly mask: number;
  /**
   * For each distance `p`, the run of units equal to the one `p` before: its first index and its last index
   * (a run whose last index is not the unit before is over).
   */
  private runFrom: Int32Array;
  private runTo: Int32Array;
  /** Earlier units the tail rule compared, in all (the work it did; tests bound it per unit, POLISH-134). */
  comparisons = 0;

  constructor(
    private readonly repeats = TEXT_LOOP_REPEATS,
    private readonly minChunk = TEXT_LOOP_MIN_CHUNK,
    private readonly maxChunk = TEXT_LOOP_MAX_CHUNK,
  ) {
    let size = 1;
    while (size <= maxChunk) size <<= 1;
    this.mask = size - 1;
    this.prevSame = new Int32Array(size);
    this.runFrom = new Int32Array(maxChunk + 1);
    this.runTo = new Int32Array(maxChunk + 1).fill(-2);
  }

  /** The block's text so far. */
  get value(): string {
    if (this.parts.length > 1) this.parts = [this.parts.join("")];
    return this.parts[0] ?? "";
  }

  /** The block ended: its last line counts even without a line break. */
  finish(): TextLoopHit | null {
    if (this.lineStart >= this.n) return null;
    const raw = this.lineText;
    const start = this.lineStart;
    this.lineText = "";
    this.lineStart = this.n + 1;
    return this.line(raw, start);
  }

  /**
   * The block ended with `content` (its whole text). What the deltas did not bring is checked too (a server may
   * send the text only at the end); a text that is not the deltas plus more (a provider replaced the streamed
   * text, as the Responses reasoning summary does) is checked from its start instead. Then the last line.
   */
  end(content: string): TextLoopHit | null {
    const seen = this.value;
    if (content !== seen) {
      if (!content.startsWith(seen)) this.reset();
      const hit = this.feed(content.slice(this.n));
      if (hit) return hit;
    }
    return this.finish();
  }

  /** Adds `delta` and says whether the block loops now (the first hit only matters). */
  feed(delta: string): TextLoopHit | null {
    if (typeof delta !== "string" || !delta) return null;
    this.parts.push(delta);
    let lineFrom = 0;
    for (let k = 0; k < delta.length; ) {
      // One code point: one unit, or a surrogate pair (each unit is compared on its own).
      const c = delta.charCodeAt(k);
      const pair = SURROGATE_HI(c) && k + 1 < delta.length && SURROGATE_LO(delta.charCodeAt(k + 1));
      const units = pair ? 2 : 1;
      let cp = pair ? (c - 0xd800) * 0x400 + (delta.charCodeAt(k + 1) - 0xdc00) + 0x10000 : c;
      // The low half of a pair split between deltas: the code point is the two halves.
      if (k === 0 && this.pendingHigh >= 0 && SURROGATE_LO(c)) cp = (this.pendingHigh - 0xd800) * 0x400 + (c - 0xdc00) + 0x10000;
      if (meaningful(cp)) this.lastMeaningful = this.n + units - 1;
      for (let u = 0; u < units; u++) {
        const hit = this.push(delta.charCodeAt(k + u));
        if (hit) return hit;
      }
      k += units;
      if (c === 10) {
        const hit = this.line(this.lineText + delta.slice(lineFrom, k - 1), this.lineStart);
        this.lineText = "";
        this.lineStart = this.n;
        lineFrom = k;
        if (hit) return hit;
      }
    }
    this.lineText += delta.slice(lineFrom);
    const lastUnit = delta.charCodeAt(delta.length - 1);
    this.pendingHigh = SURROGATE_HI(lastUnit) ? lastUnit : -1;
    return null;
  }

  private reset(): void {
    this.parts = [];
    this.n = 0;
    this.lineStart = 0;
    this.lineText = "";
    this.runKey = "";
    this.runCount = 0;
    this.runSecond = 0;
    this.runSample = "";
    this.lastMeaningful = -1;
    this.pendingHigh = -1;
    this.lastOf.fill(-1);
    this.runTo.fill(-2);
  }

  /** The tail rule after unit `c` came at index `n`. */
  private push(c: number): TextLoopHit | null {
    const i = this.n++;
    const prev = this.lastOf[c]!;
    this.lastOf[c] = i;
    this.prevSame[i & this.mask] = prev;
    // `maxChunk` units without a letter or digit: every run (each needs one per copy) is over and none can
    // fire; the walk is skipped (a long `=====` rule costs nothing).
    if (i - this.lastMeaningful > this.maxChunk) return null;
    let hit: TextLoopHit | null = null;
    // The earlier units equal to this one, nearest first: distance `p` ascending.
    for (let j = prev; j >= 0; j = this.prevSame[j & this.mask]!) {
      const p = i - j;
      if (p > this.maxChunk) break;
      this.comparisons++;
      if (this.runTo[p] !== i - 1) this.runFrom[p] = i;
      this.runTo[p] = i;
      if (hit || p < this.minChunk) continue;
      // The last `repeats` copies of a `p`-long piece: `(repeats - 1) * p` units equal to the one `p` before.
      const match = i + 1 - this.runFrom[p]!;
      if (match < (this.repeats - 1) * p) continue;
      // A piece without a letter or digit (a long rule) is no loop; known without reading it.
      if (this.lastMeaningful < i + 1 - p) continue;
      // The run goes back `match` units past its first copy: the second copy starts there.
      const text = this.value;
      const cut = safeCut(text, this.runFrom[p]!);
      hit = { repeats: this.repeats, sample: sampleOf(wholeChars(text.slice(Math.max(0, cut - p), cut))), cut };
    }
    return hit;
  }

  /** The line rule after the line `raw` (starting at `start`) ended. */
  private line(raw: string, start: number): TextLoopHit | null {
    const key = normalizeLine(raw);
    // An empty line (or one of marks only) neither counts nor breaks the run.
    if (!key) return null;
    if (key === this.runKey) {
      this.runCount++;
      if (this.runCount === 2) this.runSecond = start;
    } else {
      this.runKey = key;
      this.runCount = 1;
      this.runSample = raw;
    }
    if (this.runCount >= this.repeats) return { repeats: this.runCount, sample: sampleOf(this.runSample), cut: this.runSecond };
    return null;
  }
}

/** The error text of a reply the guard stopped (`text_loop`). */
export function textLoopError(hit: Pick<TextLoopHit, "repeats" | "sample">): string {
  return encodeUserError(new DaemonError("text_loop", { repeats: hit.repeats, sample: hit.sample }));
}

/**
 * The reply stream with the guard on: events pass as they come; when a text or thinking block loops, the
 * request is aborted (`abort`), the reply ends with `text_loop` and keeps its blocks up to the looping one,
 * that one cut before the second copy (the
 * blocks after it stay as they came).
 */
export function guardTextLoop(source: AssistantMessageEventStream, abort: () => void): AssistantMessageEventStream {
  const out = createAssistantMessageEventStream();
  void (async () => {
    /** The open blocks' detectors (a block's goes when it ends) and the blocks already checked whole. */
    const blocks = new Map<number, TextLoopDetector>();
    const checked = new Set<number>();
    /** The text and thinking blocks of a whole reply that no end event checked: checked now; the reply cut at a loop. */
    const checkWhole = (message: AssistantMessage): AssistantMessage | null => {
      for (const [i, c] of message.content.entries()) {
        if (checked.has(i) || (c.type !== "text" && c.type !== "thinking")) continue;
        const d = blocks.get(i) ?? new TextLoopDetector();
        const hit = d.end(c.type === "text" ? c.text : c.thinking);
        checked.add(i);
        blocks.delete(i);
        if (hit) return cutReply(message, i, d.value.slice(0, hit.cut), hit);
      }
      return null;
    };
    let ended = false;
    /** A terminal event (or the result) went out: only then is the reply settled; a throw before it still answers. */
    let settled = false;
    /** The reply as the last event had it (for an error of the guard itself). */
    let last: AssistantMessage | undefined;
    try {
      for await (const e of source) {
        last = "partial" in e ? e.partial : e.type === "done" ? e.message : e.error;
        if (e.type === "error") ended = true;
        if (e.type === "done") {
          ended = true;
          // A server may send a block's text only in the final reply, without its events.
          const cut = checkWhole(e.message);
          if (cut) {
            out.push({ type: "error", reason: "error", error: cut });
            settled = true;
            break;
          }
        }
        const delta = e.type === "text_delta" || e.type === "thinking_delta";
        if (delta || e.type === "text_end" || e.type === "thinking_end") {
          let d = blocks.get(e.contentIndex);
          if (!d) blocks.set(e.contentIndex, (d = new TextLoopDetector()));
          const hit = delta ? d.feed(e.delta) : d.end(e.content);
          if (!delta) {
            checked.add(e.contentIndex);
            blocks.delete(e.contentIndex);
          }
          if (hit) {
            ended = true;
            abort();
            out.push({ type: "error", reason: "error", error: cutReply(e.partial, e.contentIndex, d.value.slice(0, hit.cut), hit) });
            settled = true;
            break;
          }
        }
        out.push(e);
        if (e.type === "done" || e.type === "error") settled = true;
      }
      // pi reads the result after the stream ends: one that ended without `done` or `error` passes its result on
      // (checked whole like a `done` one).
      if (!ended) {
        const result = await source.result();
        out.end(result.stopReason === "error" || result.stopReason === "aborted" ? result : (checkWhole(result) ?? result));
        settled = true;
      }
    } catch (err) {
      // The guard itself failed (a malformed event, a malformed final reply): the request stops and the turn ends
      // with the error, never hangs.
      if (!settled) {
        abort();
        const reply: AssistantMessage = last ?? {
          role: "assistant",
          content: [],
          api: "unknown",
          provider: "unknown",
          model: "unknown",
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: "error",
          timestamp: Date.now(),
        };
        out.push({ type: "error", reason: "error", error: { ...reply, stopReason: "error", errorMessage: err instanceof Error ? err.message : String(err) } });
      }
    } finally {
      out.end();
    }
  })();
  return out;
}

/**
 * The reply as it is kept: every block as it came, the block at `index` with `kept` as its text. Blocks after it
 * stay too (blocks may stream interleaved: an answer at a later index may have come before the loop).
 */
function cutReply(partial: AssistantMessage, index: number, kept: string, hit: TextLoopHit): AssistantMessage {
  const text = kept.trimEnd();
  const content = partial.content.map((c, i) => {
    if (i !== index) return c;
    // Without its signature: a provider's copy of the whole block (the Responses reasoning item) would keep the loop.
    if (c.type === "text") {
      const { textSignature: _, ...rest } = c;
      return { ...rest, text };
    }
    if (c.type === "thinking") {
      const { thinkingSignature: _, ...rest } = c;
      return { ...rest, thinking: text };
    }
    return c;
  });
  return { ...partial, content, stopReason: "error", errorMessage: textLoopError(hit) };
}
