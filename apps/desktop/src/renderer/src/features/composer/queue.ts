// Messages queued with ⌘↵ while the agent works (DESIGN-SPEC 7.3). The queue lives in the renderer,
// per session: the daemon takes a `prompt` to a busy session as a follow-up at once and cannot edit
// or drop it later, so the GUI holds them and sends one after each finished turn.
import { create } from "zustand";

export interface QueuedMessage {
  id: number;
  text: string;
}

interface QueueState {
  queues: Readonly<Record<string, readonly QueuedMessage[]>>;
  add(sessionId: string, text: string): void;
  /** Removes and returns the first message. */
  shift(sessionId: string): QueuedMessage | undefined;
  clear(sessionId: string): void;
}

let nextId = 1;
const EMPTY: readonly QueuedMessage[] = [];

export const useQueueStore = create<QueueState>((set, get) => ({
  queues: {},
  add: (sessionId, text) =>
    set((s) => ({ queues: { ...s.queues, [sessionId]: [...(s.queues[sessionId] ?? EMPTY), { id: nextId++, text }] } })),
  shift: (sessionId) => {
    const [first, ...rest] = get().queues[sessionId] ?? EMPTY;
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
  return useQueueStore((s) => s.queues[sessionId] ?? EMPTY);
}
