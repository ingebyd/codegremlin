// Composer drafts. The new session's draft: text, the pending `create` and its error. Kept outside
// the component, so leaving the new session (opening another one) while `create` is pending loses
// neither the text nor a late error, and a late success does not take the window away from what the
// user opened. Each open session has its own draft text (GUI-019), so switching sessions keeps what
// was typed. Both survive a restart: they go into `ui-state.json` a moment after the last keystroke.
import { create } from "zustand";
import type { ClientError } from "@code-gremlin/client";
import type { DraftPrefs } from "../../../../shared/api";
import { draftImagesSnapshot, loadDraftImages, pruneSessionAttachments, useAttachmentsStore } from "./attachments";

interface DraftState {
  text: string;
  /** `create` (or `gitInit` before it) is in flight: the text is what will be sent. */
  creating: boolean;
  error: ClientError | null;
  /** Folder of the request that failed with `error`; git errors offer their actions only for it. */
  errorCwd?: string | null;
}

export const useNewSessionDraft = create<DraftState>(() => ({ text: "", creating: false, error: null, errorCwd: null }));

export const setDraftText = (text: string) => useNewSessionDraft.setState({ text });

interface SessionDraftsState {
  /** Text per session id; a session without a draft has no key. */
  drafts: Readonly<Record<string, string>>;
}

export const useSessionDrafts = create<SessionDraftsState>(() => ({ drafts: {} }));

/** The draft of a session, "" without one (own keys only: a session id may be «constructor»). */
export function sessionDraftOf(drafts: Readonly<Record<string, string>>, sessionId: string): string {
  return Object.hasOwn(drafts, sessionId) ? drafts[sessionId]! : "";
}

export function useSessionDraft(sessionId: string): string {
  return useSessionDrafts((s) => sessionDraftOf(s.drafts, sessionId));
}

export function setSessionDraft(sessionId: string, text: string) {
  useSessionDrafts.setState((s) => {
    if (sessionDraftOf(s.drafts, sessionId) === text) return s;
    if (text) return { drafts: { ...s.drafts, [sessionId]: text } };
    const { [sessionId]: _gone, ...rest } = s.drafts;
    return { drafts: rest };
  });
}

/** Drops the drafts of sessions that no longer exist, their pictures too (POLISH-176). */
export function pruneSessionDrafts(exists: (sessionId: string) => boolean) {
  pruneSessionAttachments(exists);
  useSessionDrafts.setState((s) => {
    const gone = Object.keys(s.drafts).filter((id) => !exists(id));
    if (gone.length === 0) return s;
    const drafts = { ...s.drafts };
    for (const id of gone) delete drafts[id];
    return { drafts };
  });
}

/** Puts remembered drafts into the stores (at launch, before saving starts). */
export function loadDrafts(prefs: DraftPrefs | undefined) {
  useNewSessionDraft.setState({ text: prefs?.newSession ?? "" });
  useSessionDrafts.setState({ drafts: { ...prefs?.sessions } });
  loadDraftImages(prefs?.images);
}

/** Delay after the last change before the drafts are written. */
export const DRAFT_SAVE_DELAY_MS = 500;

function snapshot(): DraftPrefs {
  const newSession = useNewSessionDraft.getState().text;
  return { ...(newSession ? { newSession } : {}), sessions: { ...useSessionDrafts.getState().drafts } };
}

/**
 * Writes the drafts to the remembered window state a moment after they change, and right away when
 * the window goes away. Start it after the remembered state is loaded, so an empty store never
 * overwrites saved drafts. Returns the stop function.
 */
export function startDraftSaving(): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  // The pictures (POLISH-176) go only when they changed: a keystroke does not send them again.
  let imagesChanged = false;
  const flush = () => {
    if (timer === undefined) return;
    clearTimeout(timer);
    timer = undefined;
    const images = imagesChanged ? { draftImages: draftImagesSnapshot() ?? null } : {};
    imagesChanged = false;
    window.agent?.prefs.save({ drafts: snapshot(), ...images });
  };
  const schedule = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(flush, DRAFT_SAVE_DELAY_MS);
  };
  const offNew = useNewSessionDraft.subscribe((s, prev) => {
    if (s.text !== prev.text) schedule();
  });
  const offSessions = useSessionDrafts.subscribe((s, prev) => {
    if (s.drafts !== prev.drafts) schedule();
  });
  // The drafts' pictures (POLISH-176), in their own file.
  const offImages = useAttachmentsStore.subscribe((s, prev) => {
    if (s === prev) return;
    imagesChanged = true;
    schedule();
  });
  window.addEventListener("beforeunload", flush);
  return () => {
    offNew();
    offSessions();
    offImages();
    window.removeEventListener("beforeunload", flush);
    flush();
  };
}
