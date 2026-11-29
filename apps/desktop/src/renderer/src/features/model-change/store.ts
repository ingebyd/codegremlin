// The model of an open session (POLISH-085): the latest failed change of each session (a line under its
// composer until the next change or the menu opens again) and the requests of the model server block
// (GUI-015) to open the composer's model menu.
import { create } from "zustand";
import type { ClientError } from "@code-gremlin/client";

export interface ModelChangeError {
  error: ClientError;
  /** Name of the connection the change went to, for the text. */
  connection: string;
}

interface ModelChangeStore {
  errors: ReadonlyMap<string, ModelChangeError>;
  /** A counter per session: every request of «Сменить модель» opens the menu once. */
  openRequests: ReadonlyMap<string, number>;
  /**
   * Sessions with a change on its way (codex round 2): nothing is sent until the daemon answers, so a message
   * never goes to the old model after the change was refused.
   */
  changing: ReadonlySet<string>;
}

export const useModelChange = create<ModelChangeStore>(() => ({ errors: new Map(), openRequests: new Map(), changing: new Set() }));

export function setModelChanging(sessionId: string, on: boolean) {
  const cur = useModelChange.getState().changing;
  if (cur.has(sessionId) === on) return;
  const next = new Set(cur);
  if (on) next.add(sessionId);
  else next.delete(sessionId);
  useModelChange.setState({ changing: next });
}

export function setModelChangeError(sessionId: string, error: ModelChangeError | null) {
  const cur = useModelChange.getState().errors;
  if (!error && !cur.has(sessionId)) return;
  const next = new Map(cur);
  if (error) next.set(sessionId, error);
  else next.delete(sessionId);
  useModelChange.setState({ errors: next });
}

/** «Сменить модель» of the model server block: the session's composer opens its model menu. */
export function requestModelMenu(sessionId: string) {
  const next = new Map(useModelChange.getState().openRequests);
  next.set(sessionId, (next.get(sessionId) ?? 0) + 1);
  useModelChange.setState({ openRequests: next });
}
