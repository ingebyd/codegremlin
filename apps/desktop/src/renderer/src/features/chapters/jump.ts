// A click on a chapter of the «Главы» block (PANEL-092, DESIGN-SPEC 8.1) scrolls the transcript to where the chapter
// starts. The panel and the transcript are apart: the panel puts the request here, the transcript takes it.
import { create } from "zustand";
import type { ChatMessage } from "@code-gremlin/client";
import type { ShownItem } from "@/features/transcript/steps";
import { CHAPTER } from "@/features/transcript/model";

export interface ChapterJump {
  sessionId: string;
  /** The `chapter` call that started the chapter (`Chapter.toolCallId`) and its occurrence (`Chapter.nth`). */
  toolCallId: string;
  nth: number;
  /** A chapter the daemon set after a chat turn (POLISH-124): the `timestamp` of that turn's user message. */
  userAt?: number;
  /** Grows with every click: a second click on the same chapter scrolls again. */
  seq: number;
}

export const useChapterJump = create<{ jump: ChapterJump | null }>(() => ({ jump: null }));

let seq = 0;

/**
 * Asks the open transcript of session `sessionId` to scroll to the start of the chapter of call `toolCallId`, or
 * (`userAt`, POLISH-124) of the user message with that `timestamp`.
 */
export function requestChapterJump(sessionId: string, toolCallId: string, nth = 0, userAt?: number): void {
  useChapterJump.setState({ jump: { sessionId, toolCallId, nth, ...(userAt !== undefined ? { userAt } : {}), seq: ++seq } });
}

/** The transcript scrolled to the chapter `done` asked for: the request is used up (another visit does not scroll). */
export function chapterJumpDone(done: number): void {
  if (useChapterJump.getState().jump?.seq === done) useChapterJump.setState({ jump: null });
}

/**
 * The chapter the reader is in (POLISH-127): set by the transcript as it scrolls (the last chapter whose start went
 * past the top of the view, the last one at the bottom) and by a click on a chapter. The block falls back to the
 * last chapter while the open session has none here.
 */
export const useActiveChapter = create<{ active: { sessionId: string; n: number } | null }>(() => ({ active: null }));

export function setActiveChapter(sessionId: string, n: number): void {
  const now = useActiveChapter.getState().active;
  if (now?.sessionId === sessionId && now.n === n) return;
  useActiveChapter.setState({ active: { sessionId, n } });
}

/** The index of the message an item of the transcript comes from (`m3`, `m3-text`, `3:id`, `3.1:id`, `chips-3:id`). */
function messageOf(key: string): number | null {
  const m = /^(?:m|chips-)?(\d+)(?:[-:.]|$)/.exec(key);
  return m ? Number(m[1]) : null;
}

/** The messages a shown item comes from: a step group covers each of its steps, a chips table each launch. */
function messagesOf(item: ShownItem): number[] {
  const keys = item.kind === "steps" ? item.steps.map((x) => x.key) : item.kind === "chips" ? item.chips.map((x) => x.key) : [item.key];
  return keys.map(messageOf).filter((x): x is number => x !== null);
}

/**
 * Where the chapter of call `toolCallId` starts among the shown items: the first item of the `nth` (0-based) reply
 * with a `chapter` call of that id (or the step group that holds it). A reply that shows nothing else (only the
 * hidden call): the first item after it. -1 when the call is not in the messages (still loading) or nothing follows.
 * With `userAt` (a chapter the daemon set, POLISH-124): the `nth` user message with that `timestamp` instead.
 */
export function chapterItemIndex(items: readonly ShownItem[], messages: readonly ChatMessage[], toolCallId: string, nth = 0, userAt?: number): number {
  let at = -1;
  let seen = 0;
  const starts = (m: ChatMessage): boolean =>
    userAt !== undefined
      ? m.role === "user" && m.timestamp === userAt
      : m.role === "assistant" && m.toolCalls.some((c) => c.name === CHAPTER && c.id === toolCallId);
  for (const [i, m] of messages.entries()) {
    if (!starts(m)) continue;
    if (seen++ === nth) {
      at = i;
      break;
    }
  }
  if (at < 0) return -1;
  return items.findIndex((item) => messagesOf(item).some((i) => i >= at));
}
