// Composer of an open session or chip (screen 1): text and send / stop in the box, permission mode (a
// menu since CONN-038) and model of the session (a menu since POLISH-085) in the row under it (GUI-031), ⌘↵ into the queue and the
// queue bar, the preview comments waiting to go with the next message (DES-149), and the draft's pictures (POLISH-176:
// ⌘V, a drop onto the box, «+»). Goes into ChatCard's `composer`.
import { useRef, useState, type KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import { CommandError, MAX_PROMPT_IMAGES, type SessionStatus } from "@code-gremlin/client";
import { useConnection, useDaemonClient, useSession, useSessions } from "@code-gremlin/client/react";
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
import { WebTaintMark } from "@/features/web/WebTaintMark";
import { RoleErrorLine, useRoleChange, useSessionRole } from "@/features/roles/SessionRole";
import { saveLastMcpOff, useMcpControl, useMcpPicks } from "@/features/mcp-session/McpControl";
import { useQueue, useQueueStore } from "./queue";
import { CommentQueue } from "@/features/html-preview/comments/CommentQueue";
import { composeMessage, useCommentsStore, useSessionComments } from "@/features/html-preview/comments/model";
import s from "./Composer.module.css";
import { sendPrompt } from "./send";
import { addAttachments, attachmentsOf, preparingOf, promptImages, setAttachments, useAttachmentsStore } from "./attachments";
import { AttachmentStrip, useImageAttach, useImagesSupported, useModelSeesImages } from "./ImageAttach";
import { hasActiveSubagents } from "@/features/right-panel/SubagentsBlock";
import { useOpenSummaries } from "@/features/turn-summary/answers";
import { stopSession } from "./sent";

/** Statuses in which the agent works on the session: the send button is «stop». */
const BUSY: readonly SessionStatus[] = ["queued", "running", "waiting"];

export interface SessionComposerProps {
  sessionId: string;
}

export function SessionComposer({ sessionId }: SessionComposerProps) {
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
  // So does a role change (ROLE-187): a turn must not run in the old role after the change was refused.
  const modelChanging = useModelChange((x) => x.changing.has(sessionId));
  const roleChanging = useRoleChange((x) => x.changing.has(sessionId));
  const changing = modelChanging || roleChanging;
  // Preview comments queued over the box (DES-149): they go with the next message, typed text first.
  const commentFiles = useSessionComments(sessionId);
  // Pictures (POLISH-176): «+» once the daemon takes them; the mark when the session's model does not see them.
  const imagesOk = useImagesSupported();
  const attach = useImageAttach(sessionId, imagesOk);
  const sees = useModelSeesImages(session ? (session.pendingModel ?? session.model) : null);
  const hasContent = text.trim() !== "" || commentFiles.length > 0 || attach.attachments.length > 0;
  // A picture still being prepared (POLISH-176) goes with the message: send waits for it.
  // Its subagents still work after its turn ended (REL-220): with nothing typed the button stops them; a message still
  // goes the moment there is one to send.
  const helpers = !busy && hasActiveSubagents(session?.subagents);
  // `waiting` for a subagent's card (CHIP-217) whatever the session itself does: typed text is sent, not a stop (REL-220).
  const subagentAsk = session?.status === "waiting" && !!session.permissionRequest?.subagent;
  const stops = busy && !(subagentAsk && hasContent);
  const sendState: SendState = !connected || !session ? "disabled" : stops ? "running" : changing || attach.preparing ? "disabled" : hasContent ? "ready" : helpers ? "running" : "empty";

  /**
   * The message of the box: the text, the queued comments and the pictures; the comments it carries leave the queue
   * with it, the pictures leave the draft.
   */
  const outgoing = () => ({
    message: composeMessage(text, commentFiles),
    ids: commentFiles.flatMap((f) => f.comments.map((c) => c.id)),
    images: promptImages(attach.attachments),
  });
  const sent = (ids: readonly string[]) => {
    setText("");
    setAttachments(sessionId, []);
    if (ids.length > 0) useCommentsStore.getState().removeIds(sessionId, ids);
  };
  const send = () => {
    if (!connected || !session || !hasContent || changing || attach.preparing) return;
    const out = outgoing();
    if (sendPrompt(client, sessionId, out.message, out.images, { show: true })) sent(out.ids);
  };
  const enqueue = () => {
    if (!hasContent || attach.preparing) return;
    const out = outgoing();
    useQueueStore.getState().add(sessionId, out.message, out.images);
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
  // A queued turn summary answer whose question is no longer the open one (REL-224): it waits, and says why.
  const openSummary = useOpenSummaries((x) => (Object.hasOwn(x.open, sessionId) ? x.open[sessionId] : undefined));
  const staleAnswer = first?.answers !== undefined && openSummary !== undefined && openSummary !== first.answers;
  const sendNow = () => {
    const msg = useQueueStore.getState().queues[sessionId]?.[0];
    if (connected && !changing && msg && sendPrompt(client, sessionId, msg.text, msg.images, { onSent: msg.onSent })) useQueueStore.getState().shift(sessionId);
  };
  const edit = () => {
    const queued = useQueueStore.getState().queues[sessionId]?.[0];
    if (!queued) return;
    // Its pictures and the draft's must fit together (POLISH-176): else it stays queued and the draft says why.
    if ((queued.images?.length ?? 0) + attachmentsOf(useAttachmentsStore.getState(), sessionId).length + preparingOf(sessionId) > MAX_PROMPT_IMAGES) {
      attach.report("count");
      return;
    }
    const msg = useQueueStore.getState().shift(sessionId);
    if (!msg) return;
    const cur = sessionDraftOf(useSessionDrafts.getState().drafts, sessionId);
    setText(cur.trim() ? `${msg.text}\n${cur}` : msg.text);
    // Its pictures come back before the draft's own (POLISH-176), as its text does.
    if (msg.images?.length) {
      const own = promptImages(attachmentsOf(useAttachmentsStore.getState(), sessionId));
      setAttachments(sessionId, []);
      addAttachments(sessionId, [...msg.images, ...own]);
    }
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
  const shownMode = knowsModes ? (session?.permissionMode ?? "auto") : "bypass";
  const mode = useModeControl(shownMode, isChip || !connected || !knowsModes ? undefined : changeMode, {
    title: !knowsModes ? t("modeMenu.unsupported") : isChip ? t("modeMenu.inherited") : undefined,
  });

  // The model, changed from its menu on a daemon of protocol 6 (POLISH-085); an older one only shows it.
  const model = useSessionModel(sessionId);
  // The role (ROLE-187): next to the mode; none with an old daemon or one role for the session's kind.
  const role = useSessionRole(sessionId);
  // The MCP servers of the session (MCP-184): a change applies from the next message.
  // A chip lists its parent's `.mcp.json`, the servers it gets (codex round 1).
  const mcpParent = useSessions().find((x) => x.id === session?.parentId);
  const mcpCwd = session?.cwd ?? null;
  const mcpPicks = useMcpPicks(
    session?.chat ? { chat: true } : { chat: false, cwd: mcpCwd, ...(mcpParent && mcpCwd && mcpParent.cwd !== mcpCwd ? { configCwd: mcpParent.cwd } : {}) },
  );
  const mcpKind = session?.chat ? "chat" : "code";
  // The list sent and not yet saved: a second pick builds on it, not on the session's older list (codex round 1).
  const [mcpSent, setMcpSent] = useState<{ id: string; off: string[] } | null>(null);
  // A change that failed (`save_failed`: it holds until the daemon restarts): a line under the composer until the next one.
  const [mcpError, setMcpError] = useState<{ id: string; held: boolean } | null>(null);
  const mcpSeq = useRef(0);
  const mcp = useMcpControl({
    // A read-only review gets no MCP at all (REL-241): nothing to turn on or off.
    picks: session?.review ? null : mcpPicks.picks,
    off: mcpSent?.id === sessionId ? mcpSent.off : (session?.mcpOff ?? []),
    onOpen: mcpPicks.refresh,
    note: t("mcpSession.nextTurn"),
    onChange: connected
      ? (off) => {
          const seq = ++mcpSeq.current;
          setMcpSent({ id: sessionId, off });
          setMcpError(null);
          const done = () => {
            if (mcpSeq.current === seq) setMcpSent(null);
          };
          client.setMcpOff(sessionId, off).then(
            (saved) => {
              // Remembered for the next new session once the daemon took it (codex round 3).
              saveLastMcpOff(mcpKind, session?.chat ? null : session?.repoRoot || mcpCwd, saved);
              done();
            },
            (e: unknown) => {
              if (mcpSeq.current === seq) setMcpError({ id: sessionId, held: e instanceof CommandError && e.error.code === "save_failed" });
              done();
            },
          );
        }
      : undefined,
  });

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
      {first && (
        <QueueBar
          count={queue.length}
          first={first.text.trim() || (first.images?.length ? t("images.queued", { count: first.images.length }) : first.text)}
          onSendNow={sendNow}
          onEdit={edit}
          onRemove={remove}
          note={staleAnswer ? t("composer.queue.staleAnswer") : undefined}
        />
      )}
      {/* While a turn runs on the model its load shows in the chat instead (CONN-140). */}
      <ModelLoadLine model={session ? (session.pendingModel ?? (busy ? null : session.model)) : null} />
      <CommentQueue sessionId={sessionId} className={s.column} />
      <ComposerColumn
        overlay={
          <>
            {model.menu}
            {mode.menu}
            {role?.menu}
            {mcp.menu}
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
          top={<AttachmentStrip attach={attach} noVision={sees === false} />}
          onPaste={attach.onPaste}
          dropHandlers={attach.dropHandlers}
          dragging={attach.dragging}
          leading={
            imagesOk ? (
              <>
                <AttachButton onClick={attach.pick} disabled={!connected} />
                {attach.input}
              </>
            ) : undefined
          }
          send={<SendButton state={sendState} onSend={send} onStop={() => stopSession(client, sessionId)} />}
        />
        <ComposerBar
          dimmed={!connected}
          left={
            session && (
              <>
                {mode.button}
                {/* Web data in the context (POLISH-184): a shield next to the mode, its tooltip says what it means. */}
                <WebTaintMark sessionId={sessionId} bypass={shownMode === "bypass"} />
                {role?.button}
                {mcp.button}
              </>
            )
          }
          right={model.button}
        />
      </ComposerColumn>
      <RunErrorLine sessionId={sessionId} />
      <PermissionErrorLine sessionId={sessionId} />
      <ModelChangeErrorLine sessionId={sessionId} />
      <RoleErrorLine sessionId={sessionId} />
      {mcpError?.id === sessionId && (
        <div className={s.error} role="alert">
          {t(mcpError.held ? "mcpSession.notSaved" : "mcpSession.failed")}
        </div>
      )}
    </ComposerWrap>
  );
}
