// Which session the window shows (GUI-012). Shared by the sidebar, the chat header, the transcript
// (GUI-013) and the composer (GUI-014): read it with `useOpenSessionId()`, change it with
// `openSession(id)`. `null` means no session is open: the chat shows the new session state.
// The app root (`AppRoot`) follows this id with `client.open(id)` / `client.closeSession()`, so
// `useTranscript()` of the client is the transcript of this session.
import { create } from "zustand";

/** A new session asked for in a given place (POLISH-109): a project folder, or null for none. */
export interface NewSessionAsk {
  cwd: string | null;
  /** Grows with each ask, so asking for the same folder again resets the form to it. */
  seq: number;
}

interface OpenSessionState {
  openSessionId: string | null;
  /** The «+» of a project row while its new session state is on screen; the form takes its folder. */
  newSessionAsk?: NewSessionAsk | null;
}

export const useOpenSessionStore = create<OpenSessionState>(() => ({ openSessionId: null, newSessionAsk: null }));

/** The open session id, or null (new session). */
export const useOpenSessionId = (): string | null => useOpenSessionStore((s) => s.openSessionId);

/** Opens a session (or, with null, leaves the window on the new session state). */
export function openSession(id: string | null): void {
  if (useOpenSessionStore.getState().openSessionId === id) return;
  // A session opened ends the «+» ask: the next new session follows that session's project again.
  useOpenSessionStore.setState(id === null ? { openSessionId: id } : { openSessionId: id, newSessionAsk: null });
}

/** The new session state with its folder set to `cwd` (a project's «+», POLISH-109); null: no folder. */
export function openNewSessionIn(cwd: string | null): void {
  useOpenSessionStore.setState((s) => ({ openSessionId: null, newSessionAsk: { cwd, seq: (s.newSessionAsk?.seq ?? 0) + 1 } }));
}

export const getOpenSessionId = (): string | null => useOpenSessionStore.getState().openSessionId;
