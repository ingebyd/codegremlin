// A waiting message taken back with its «×» (POLISH-244). At once, without a confirmation: the daemon takes it out of
// the queue (`waiting.remove`) and its `waiting` event drops it from the list. Its text and pictures come back into
// the session's input when the input is empty (no text, no pictures, none being prepared, no preview comments queued);
// otherwise the message is only removed. A removal the daemon could not save says so in the same line (REL-242). A refusal keeps the message as sent and shows a short line at the transcript's end for a while: the
// model already read it (`waiting_gone`), or the removal failed (no link, the session went).
import { create } from "zustand";
import { CommandError, type DaemonClient, type RemovedWaiting } from "@code-gremlin/client";
import { attachmentsOf, preparingOf, setAttachments, useAttachmentsStore } from "@/features/composer/attachments";
import { sessionComments, useCommentsStore } from "@/features/html-preview/comments/model";
import { sessionDraftOf, setSessionDraft, useSessionDrafts } from "@/features/composer/draft";

/** How long the line about a refused removal stays, ms. */
export const REMOVE_NOTICE_MS = 6_000;

export interface RemoveNotice {
  /**
   * `taken`: the model already read it; `failed`: anything else; `unsaved`: removed, but the daemon could not save that, so
   * after its restart the message may come back (REL-242).
   */
  code: "taken" | "failed" | "unsaved";
  /** Tells two refusals in a row apart (the newer one's timer clears it). */
  seq: number;
}

export const useRemoveNotices = create<{ notices: Readonly<Record<string, RemoveNotice>> }>(() => ({ notices: {} }));

let nextSeq = 1;

/** The line about a refused removal in session `sessionId`, if one shows now (own keys only). */
export function removeNoticeOf(notices: Readonly<Record<string, RemoveNotice>>, sessionId: string): RemoveNotice | undefined {
  return Object.hasOwn(notices, sessionId) ? notices[sessionId] : undefined;
}

function showNotice(sessionId: string, code: RemoveNotice["code"]): void {
  const seq = nextSeq++;
  useRemoveNotices.setState((s) => ({ notices: { ...s.notices, [sessionId]: { code, seq } } }));
  setTimeout(() => {
    useRemoveNotices.setState((s) => {
      if (removeNoticeOf(s.notices, sessionId)?.seq !== seq) return s;
      const { [sessionId]: _gone, ...rest } = s.notices;
      return { notices: rest };
    });
  }, REMOVE_NOTICE_MS);
}

/** Puts a removed message back into the session's input when the input is empty. */
function restoreToInput(sessionId: string, removed: RemovedWaiting): void {
  const text = sessionDraftOf(useSessionDrafts.getState().drafts, sessionId);
  const pictures = attachmentsOf(useAttachmentsStore.getState(), sessionId);
  if (text.trim() || pictures.length > 0 || preparingOf(sessionId) > 0) return;
  // Queued preview comments are a draft too (REL-242): the next message takes them along.
  if (sessionComments(useCommentsStore.getState().byFile, sessionId).length > 0) return;
  if (removed.text) setSessionDraft(sessionId, removed.text);
  if (removed.images.length > 0) setAttachments(sessionId, removed.images);
}

/** Takes back waiting message `waitingId` of session `sessionId` (its `ChatMessage.waitingId`). */
export async function removeWaiting(client: DaemonClient, sessionId: string, waitingId: string): Promise<void> {
  try {
    const removed = await client.removeWaiting(sessionId, waitingId);
    restoreToInput(sessionId, removed);
    if (removed.saveFailed) showNotice(sessionId, "unsaved");
  } catch (err) {
    showNotice(sessionId, err instanceof CommandError && err.error.code === "waiting_gone" ? "taken" : "failed");
  }
}
