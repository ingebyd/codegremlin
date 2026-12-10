// Messages queued with ⌘↵ while the agent works (DESIGN-SPEC 7.3). The queue lives in the renderer,
// per session: the daemon takes a `prompt` to a busy session as a follow-up at once and cannot edit
// or drop it later, so the GUI holds them and sends one after each finished turn.
import { create } from "zustand";
import type { PromptImage } from "@code-gremlin/client";

export interface QueuedMessage {
  id: number;
  text: string;
  /** Pictures sent with it (POLISH-176); absent: none. */
  images?: readonly PromptImage[];
  /** The turn summary this message answers, by its item key (POLISH-221): queued by a click on its button. */
  answers?: string;
  /** Runs when the message is sent from the queue (not when the user takes it out), with its request id. */
  onSent?: (reqId: string | null) => void;
}

/** What a queued turn summary answer carries (POLISH-221). */
export type QueuedAnswer = Pick<QueuedMessage, "answers" | "onSent">;

interface QueueState {
  queues: Readonly<Record<string, readonly QueuedMessage[]>>;
  add(sessionId: string, text: string, images?: readonly PromptImage[], answer?: QueuedAnswer): void;
  /** Removes and returns the first message. */
  shift(sessionId: string): QueuedMessage | undefined;
  clear(sessionId: string): void;
}

let nextId = 1;
const EMPTY: readonly QueuedMessage[] = [];
/** The session's queue. Own keys only: a session id may be an Object.prototype name. */
const queueOf = (queues: QueueState["queues"], sessionId: string): readonly QueuedMessage[] => (Object.hasOwn(queues, sessionId) ? queues[sessionId]! : EMPTY);

export const useQueueStore = create<QueueState>((set, get) => ({
  queues: {},
  add: (sessionId, text, images, answer) =>
    set((s) => ({
      queues: { ...s.queues, [sessionId]: [...queueOf(s.queues, sessionId), { id: nextId++, text, ...(images && images.length > 0 ? { images } : {}), ...answer }] },
    })),
  shift: (sessionId) => {
    const [first, ...rest] = queueOf(get().queues, sessionId);
    if (!first) return undefined;
    set((s) => ({ queues: { ...s.queues, [sessionId]: rest } }));
    return first;
  },
  clear: (sessionId) =>
    set((s) => {
      const { [sessionId]: _gone, ...rest } = s.queues;
      return { queues: rest };
    }),
}));

export function useQueue(sessionId: string): readonly QueuedMessage[] {
  return useQueueStore((s) => queueOf(s.queues, sessionId));
}
