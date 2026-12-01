// Composer of an open session or chip (screen 1): text and send / stop in the box, permission mode (a
// menu since CONN-038) and model of the session (a menu since POLISH-085) in the row under it (GUI-031), ⌘↵ into the queue and the
// queue bar, and the preview comments waiting to go with the next message (DES-149). Goes into ChatCard's `composer`.
import { useRef, type KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import type { SessionStatus } from "@code-gremlin/client";
import { useConnection, useDaemonClient, useSession } from "@code-gremlin/client/react";
import { RunErrorLine } from "@/features/chat-header/RunErrorLine";
import { ModelChangeErrorLine, useSessionModel } from "@/features/model-change/SessionModel";
import { useModelChange } from "@/features/model-change/store";
import { PermissionErrorLine } from "@/features/permissions/connected";
import { useDaemonKnowsModes, useModeControl, useSessionModeChange } from "@/features/permissions/ModeControl";
import { ComposerFrame, type ComposerFrameHandle } from "./ComposerFrame";
import { AttachButton, QueueBar, SendButton, type SendState } from "./controls";
import { sessionDraftOf, setSessionDraft, useSessionDraft, useSessionDrafts } from "./draft";
import { enterAction } from "./keys";
import { ComposerBar, ComposerColumn, ComposerWrap } from "./layout";
import { ModelLoadLine } from "./ModelLoadLine";
import { WebTaintLine } from "@/features/web/WebTaintLine";
import { useQueue, useQueueStore } from "./queue";
import { CommentQueue } from "@/features/html-preview/comments/CommentQueue";
import { composeMessage, useCommentsStore, useSessionComments } from "@/features/html-preview/comments/model";
import s from "./Composer.module.css";
import { sendPrompt } from "./send";

/** Statuses in which the agent works on the session: the send button is «stop». */
const BUSY: readonly SessionStatus[] = ["queued", "running", "waiting"];

export interface SessionComposerProps {
  sessionId: string;
  /** «+» for attachments (M4). */
  showAttach?: boolean;
}

export function SessionComposer({ sessionId, showAttach = false }: SessionComposerProps) {
  const { t } = useTranslation();
  const client = useDaemonClient();
  const session = useSession(sessionId);
  const connected = useConnection().status === "connected";
  const queue = useQueue(sessionId);
  // Per session (GUI-019): switching sessions keeps the text, a restart brings it back.
  const text = useSessionDraft(sessionId);
  const setText = (next: string) => setSessionDraft(sessionId, next);
  const frame = useRef<ComposerFrameHandle>(null);

  const busy = session ? BUSY.includes(session.status) : false;
  // A model change on its way (POLISH-085): sent after the daemon answered it.
  const changing = useModelChange((x) => x.changing.has(sessionId));
  // Preview comments queued over the box (DES-149): they go with the next message, typed text first.
  const commentFiles = useSessionComments(sessionId);
  const hasContent = text.trim() !== "" || commentFiles.length > 0;
  const sendState: SendState = !connected || !session ? "disabled" : busy ? "running" : changing ? "disabled" : hasContent ? "ready" : "empty";

  /** The message of the box: the text and the queued comments; the comments it carries leave the queue with it. */
  const outgoing = () => ({ message: composeMessage(text, commentFiles), ids: commentFiles.flatMap((f) => f.comments.map((c) => c.id)) });
  const sent = (ids: readonly string[]) => {
    setText("");
    if (ids.length > 0) useCommentsStore.getState().removeIds(sessionId, ids);
  };
  const send = () => {
    if (!connected || !session || !hasContent || changing) return;
    const out = outgoing();
    if (sendPrompt(client, sessionId, out.message)) sent(out.ids);
  };
  const enqueue = () => {
    if (!hasContent) return;
    const out = outgoing();
    useQueueStore.getState().add(sessionId, out.message);
    sent(out.ids);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    const action = enterAction(e);
    if (!action) return;
    e.preventDefault();
    // ⌘↵ queues only while the agent works; on an idle session it just sends.
    if (action === "queue" && busy) enqueue();
    else send();
  };

  const first = queue[0];
  const sendNow = () => {
    const msg = useQueueStore.getState().queues[sessionId]?.[0];
    if (connected && !changing && msg && sendPrompt(client, sessionId, msg.text)) useQueueStore.getState().shift(sessionId);
  };
  const edit = () => {
    const msg = useQueueStore.getState().shift(sessionId);
    if (!msg) return;
    const cur = sessionDraftOf(useSessionDrafts.getState().drafts, sessionId);
    setText(cur.trim() ? `${msg.text}\n${cur}` : msg.text);
    frame.current?.focus();
  };
  const remove = () => {
    useQueueStore.getState().shift(sessionId);
  };

  // The mode of a root session changes here (CONN-038); a chip follows its parent's (`mode_follows_parent`).
  const changeMode = useSessionModeChange(sessionId);
  const isChip = !!session?.parentId;
  // A daemon without modes runs every session in Bypass (POLISH-065): it shows so, with no choice.
  const knowsModes = useDaemonKnowsModes();
  const mode = useModeControl(knowsModes ? (session?.permissionMode ?? "auto") : "bypass", isChip || !connected || !knowsModes ? undefined : changeMode, {
    title: !knowsModes ? t("modeMenu.unsupported") : isChip ? t("modeMenu.inherited") : undefined,
  });

  // The model, changed from its menu on a daemon of protocol 6 (POLISH-085); an older one only shows it.
  const model = useSessionModel(sessionId);

  // After a turn error the agent waits for word on how to go on (DESIGN-SPEC 5.6, CHAT-096); the model
  // server block keeps the usual text (screen 15).
  const turnFailed = session?.status === "error" && session.error?.code !== "llm_unreachable";
  const placeholder = !connected
    ? t("composer.placeholderOffline")
    : busy
      ? t("composer.placeholderRunning")
      : turnFailed
        ? t("chat096.placeholderAfterError")
        : t("composer.placeholder");

  return (
    <ComposerWrap>
      {first && <QueueBar count={queue.length} first={first.text} onSendNow={sendNow} onEdit={edit} onRemove={remove} />}
      {/* While a turn runs on the model its load shows in the chat instead (CONN-140). */}
      <ModelLoadLine model={session ? (session.pendingModel ?? (busy ? null : session.model)) : null} />
      <WebTaintLine sessionId={sessionId} />
      <CommentQueue sessionId={sessionId} className={s.column} />
      <ComposerColumn
        overlay={
          <>
            {model.menu}
            {mode.menu}
          </>
        }
      >
        <ComposerFrame
          ref={frame}
          value={text}
          onChange={setText}
          placeholder={placeholder}
          onKeyDown={onKeyDown}
          dimmed={!connected}
          leading={showAttach ? <AttachButton /> : undefined}
          send={<SendButton state={sendState} onSend={send} onStop={() => client.abort(sessionId)} />}
        />
        <ComposerBar
          dimmed={!connected}
          left={session && mode.button}
          right={model.button}
        />
      </ComposerColumn>
      <RunErrorLine sessionId={sessionId} />
      <PermissionErrorLine sessionId={sessionId} />
      <ModelChangeErrorLine sessionId={sessionId} />
    </ComposerWrap>
  );
}
