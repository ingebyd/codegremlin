// `prompt` reports no success; a command it could not even send (no ready socket) lands in the
// client's `errors` as `not_connected` right away. Callers keep the text in that case, so a message
// is never dropped before it left the app. One the daemon refuses after it left (a picture it could
// not save, POLISH-176) comes back into the session's draft (`restoreRejected`).
import type { DaemonClient, PromptImage, UserImage } from "@code-gremlin/client";
import { MAX_PROMPT_IMAGES } from "@code-gremlin/client";
import { readImageData } from "@/features/transcript/imageReads";
import { attachmentsOf, preparingOf, promptImages, setAttachments, useAttachmentsStore } from "./attachments";
import { sessionDraftOf, setSessionDraft, useSessionDrafts } from "./draft";
import { copiesBefore, sessionBusy, trackSent } from "./sent";

/** How long a sent message waits for a refusal to bring it back, ms (a model change before it may take a while). */
const REJECT_WATCH_MS = 10 * 60_000;

export interface SendOptions {
  /** Bring the message back into the draft when the daemon refuses it (default true). */
  restore?: boolean;
  /** Draw the message in the transcript at once, until the daemon shows its own copy (POLISH-225; default false). */
  show?: boolean;
  /** Runs once the message left for the daemon, with its request id (POLISH-221). */
  onSent?: ((reqId: string | null) => void) | undefined;
}

/** Sends `text` (and its pictures, POLISH-176) to the session; false when the client had no connection to send it on. */
export function sendPrompt(client: DaemonClient, sessionId: string, text: string, images?: readonly PromptImage[], opts: SendOptions = {}): boolean {
  const before = client.getState().errors;
  // Before the command leaves: the daemon stamps its copy when it takes it, never earlier.
  const sentAt = Date.now();
  const followUp = opts.show === true && sessionBusy(client, sessionId);
  const shownBefore = opts.show === true ? copiesBefore(client, sessionId) : [];
  const reqId = client.prompt(sessionId, text, images && images.length > 0 ? images : undefined);
  const after = client.getState().errors;
  if (after !== before) {
    const seen = new Set(before.map((e) => e.id));
    // Pictures an older daemon would drop (POLISH-176) are not sent either: the draft keeps them.
    const unsent = after.some((e) => !seen.has(e.id) && e.command === "prompt" && e.sessionId === sessionId && (e.error.code === "not_connected" || e.error.code === "unsupported_by_daemon"));
    if (unsent) return false;
  }
  if (reqId && opts.show === true) trackSent(client, sessionId, text, images ?? [], { reqId, sentAt, followUp, before: shownBefore });
  if (reqId && opts.restore !== false) restoreRejected(client, sessionId, reqId, text, images ?? []);
  opts.onSent?.(reqId);
  return true;
}

/**
 * Brings a message back into the session's draft when the daemon answers its `prompt` (`reqId`) with an error: its text
 * before what was typed since, its pictures before the draft's own (as many as fit beside them). Watches until that answer, the
 * link drops or `REJECT_WATCH_MS` passed.
 */
function restoreRejected(client: DaemonClient, sessionId: string, reqId: string, text: string, images: readonly PromptImage[]): void {
  let done = false;
  const stop = () => {
    done = true;
    off();
    clearTimeout(timer);
  };
  const check = () => {
    if (done) return;
    const st = client.getState();
    if (st.connection.status !== "connected") return stop();
    if (!st.errors.some((e) => e.reqId === reqId)) return;
    stop();
    const cur = sessionDraftOf(useSessionDrafts.getState().drafts, sessionId);
    if (text.trim()) setSessionDraft(sessionId, cur.trim() ? `${text}\n${cur}` : text);
    if (images.length > 0) {
      // Before the draft's own; those added since are never pushed out: of the refused, what fits comes back.
      // Places held by pictures still being prepared count as taken: those come in after.
      const own = promptImages(attachmentsOf(useAttachmentsStore.getState(), sessionId));
      setAttachments(sessionId, [...images.slice(0, Math.max(0, MAX_PROMPT_IMAGES - own.length - preparingOf(sessionId))), ...own]);
    }
  };
  const off = client.subscribe(check);
  const timer = setTimeout(stop, REJECT_WATCH_MS);
  check();
}

/**
 * The pictures of a message to send again («Повторить ход», POLISH-176): each with its data, read from the daemon
 * (`image.read`) for one the snapshot sent without.
 */
export async function retryImages(client: DaemonClient, sessionId: string, images: readonly UserImage[]): Promise<PromptImage[]> {
  return Promise.all(
    images.map(async (x) => {
      if (x.data) return { name: x.name, mimeType: x.mimeType, data: x.data };
      // Through the transcript's reads: one limit, and a read already on its way is not asked again.
      const r = await readImageData(client, sessionId, x.name);
      return { name: x.name, mimeType: r.mimeType, data: r.data };
    }),
  );
}
