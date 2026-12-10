// A turn summary's answer on its way to the daemon out of the composer's queue (POLISH-221). While the option waits
// in the queue the queue itself says so (`QueuedMessage.answers`); once it was sent the item is gone, and until
// the next turn shows in the transcript only this mark tells a sent answer from one the user took out of the queue.
import { create } from "zustand";

export interface SentAnswer {
  /** The summary's item key. */
  summary: string;
  option: string;
  /** Its `prompt` request: an error that answers it is the daemon's refusal. */
  reqId: string | null;
}

interface AnswersState {
  sent: Readonly<Record<string, SentAnswer>>;
  mark(sessionId: string, answer: SentAnswer): void;
  clear(sessionId: string): void;
  /** Forgets every mark: the link dropped (REL-224), the sessions' state says again what happened. */
  clearAll(): void;
}

export const useSummaryAnswers = create<AnswersState>((set) => ({
  sent: {},
  mark: (sessionId, answer) => set((s) => ({ sent: { ...s.sent, [sessionId]: answer } })),
  clear: (sessionId) =>
    set((s) => {
      if (!Object.hasOwn(s.sent, sessionId)) return s;
      const { [sessionId]: _gone, ...rest } = s.sent;
      return { sent: rest };
    }),
  clearAll: () => set((s) => (Object.keys(s.sent).length === 0 ? s : { sent: {} })),
}));

/**
 * The open turn summary of each session whose transcript is shown, by its `turn_summary` call (REL-224); absent: the
 * transcript is not open, so nobody knows which question is the last one. A queued answer goes only while its own call is
 * the open summary: the turn may ask another question before it ends, and the answer must not reach the model as one
 * to that question.
 */
interface OpenSummariesState {
  open: Readonly<Record<string, string | null>>;
  set(sessionId: string, call: string | null): void;
  drop(sessionId: string): void;
}

export const useOpenSummaries = create<OpenSummariesState>((set) => ({
  open: {},
  set: (sessionId, call) => set((s) => (Object.hasOwn(s.open, sessionId) && s.open[sessionId] === call ? s : { open: { ...s.open, [sessionId]: call } })),
  drop: (sessionId) =>
    set((s) => {
      if (!Object.hasOwn(s.open, sessionId)) return s;
      const { [sessionId]: _gone, ...rest } = s.open;
      return { open: rest };
    }),
}));

/** Whether a queued answer to `call` may go now (REL-224): its call is the session's open summary in a shown transcript. */
export function answerStillOpen(sessionId: string, call: string): boolean {
  const open = useOpenSummaries.getState().open;
  return Object.hasOwn(open, sessionId) && open[sessionId] === call;
}
