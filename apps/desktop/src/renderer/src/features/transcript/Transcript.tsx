// Transcript slot of the chat card, connected to the daemon client (GUI-010). Which session is open
// is decided by the app root (GUI-012, app/openSession.ts): the root opens it in the client
// (`client.open`) and passes the id here; this component draws the client's transcript of that
// session. A refused open shows as an error block (the root leaves a deleted session by itself).
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { useConnection, useDaemonClient, useDaemonState, useSession, useSessions, useTranscript } from "@code-gremlin/client/react";
import { modelLoadKey, supportsRoleSwitch, supportsStartChip, type ClientError, type ModelLoadState, type SessionStatus, type TranscriptState } from "@code-gremlin/client";
import { openSession } from "@/app/openSession";
import { ChipDataContext, type ChipData } from "@/features/chips/context";
import { startChipFromSelection } from "@/features/chips/startChip";
import { retryImages, sendPrompt } from "@/features/composer/send";
import { useQueue, useQueueStore } from "@/features/composer/queue";
import { shownSent, useSent } from "@/features/composer/sent";
import { shownFailure, useCompactErrors } from "@/features/compaction/actions";
import {
  historyItems,
  reuseItems,
  streamingItems,
  turnEnd,
  withChipStop,
  withCompacting,
  withOpenError,
  withParentNote,
  withPermission,
  withRoleSwitch,
  withPlans,
  withSummaries,
  withQuestion,
  withSessionError,
  withModelLoad,
  withWaiting,
  withSent,
  lengthCutKey,
  type TranscriptItem,
} from "./model";
import { TranscriptView } from "./TranscriptView";
import { removeNoticeOf, useRemoveNotices } from "./waitingRemove";
import { groupSteps, type ShownItem } from "./steps";
import { chapterItemIndex, chapterJumpDone, setActiveChapter, useChapterJump } from "@/features/chapters/jump";
import { homeDir } from "@/features/composer/models";
import { replyMessage } from "./quote";
import type { SelectionActions } from "./SelectionMenu";
import { TurnErrorContext, type TurnErrorActions } from "./TurnError";
import { LengthCutContext, type LengthCutActions } from "./LengthCutLine";
import { settingsActions } from "@/features/settings/settingsStore";
import { useCanChangeModel } from "@/features/model-change/SessionModel";
import { requestModelMenu, useModelChange } from "@/features/model-change/store";
import { useRoleChange } from "@/features/roles/SessionRole";
import { PermissionActionsContext } from "@/features/permissions/PermissionCard";
import { QuestionActionsContext } from "@/features/questions/QuestionCard";
import { useQuestionActions } from "@/features/questions/connected";
import { ChipProposalContext } from "@/features/chip-proposal/ChipProposalCard";
import { useChipProposalActions } from "@/features/chip-proposal/connected";
import { TurnSummaryContext, type TurnSummaryActions } from "@/features/turn-summary/TurnSummaryBlock";
import { answerTakenBack, useOpenSummaries, useSummaryAnswers } from "@/features/turn-summary/answers";
import { TurnChangesContext, type TurnChangesActions } from "@/features/turn-changes/TurnChangesBlock";
import { useChangesOpenable } from "@/features/changes/Changes";
import { changesActions } from "@/features/changes/store";
import { panelActions } from "@/features/right-panel/panelStore";
import { usePermissionActions, usePermissionKeys } from "@/features/permissions/connected";
import { RoleSwitchActionsContext } from "@/features/roles/RoleSwitchCard";
import { useRoleSwitchActions } from "@/features/roles/roleSwitch";

export interface TranscriptProps {
  /** The open session. */
  sessionId: string;
}

/** Statuses in which a turn is under way: «Повторить» waits (it would start a second one). */
const BUSY: readonly SessionStatus[] = ["queued", "running", "waiting"];

export function Transcript({ sessionId }: TranscriptProps) {
  const { t } = useTranslation();
  const client = useDaemonClient();
  const connected = useConnection().status === "connected";
  const transcript = useTranscript();
  const session = useSession(sessionId);
  const current = transcript?.sessionId === sessionId ? transcript : null;
  const sessions = useSessions();
  // A removal of a waiting message the daemon refused (POLISH-244): a short line at the end for a while.
  const removeNotice = useRemoveNotices((st) => removeNoticeOf(st.notices, sessionId));
  const chip = !!session?.parentId;
  // A chat (POLISH-222): its HTML file writes are tool rows, the preview opens only its drawings.
  const chat = session?.chat === true;

  // The session's last failed compaction (COMPACT-059): the daemon's or a refused `compact`.
  // Own keys only: a session id may be an Object.prototype name.
  const reportedFailure = useDaemonState((st) => (Object.hasOwn(st.compaction.failed, sessionId) ? st.compaction.failed[sessionId] : undefined));
  const commandFailure = useCompactErrors((x) => x.errors.get(sessionId));
  const lastCompactionAt = useMemo(() => current?.messages.findLast((m) => m.role === "compaction")?.timestamp, [current?.messages]);
  const compactionFailure = shownFailure(reportedFailure, commandFailure, session, lastCompactionAt, connected);

  // An old daemon (before protocol 47) has no role switch requests: no card (ROLE-198).
  const roleSwitchSupported = useDaemonState((st) => supportsRoleSwitch(st.protocol));
  // The later calls of a reply waiting for the role switch answer are left out (ROLE-199).
  // An ask from the user's words before the turn (ROLE-204) has no call.
  const roleSwitchCall = roleSwitchSupported && session?.status === "waiting" && session.roleSwitchRequest?.source !== "words" ? session.roleSwitchRequest?.toolCallId : undefined;
  // The history is rebuilt only when a message or a call changes; a delta touches the tail alone.
  const history = useMemo(
    () => (current ? historyItems(current, { chip, ...(chat ? { chat } : {}), ...(compactionFailure ? { compactionFailure } : {}), ...(roleSwitchCall !== undefined ? { roleSwitchCall } : {}) }) : []),
    [current?.messages, current?.toolCalls, chip, chat, compactionFailure, roleSwitchCall],
  );
  // The load of the session's model (CONN-140): in place of the reply's caret while the turn waits.
  const busyTurn = session ? BUSY.includes(session.status) : false;
  const loadKey = session ? modelLoadKey(session.model.connectionId, session.model.modelId) : null;
  const modelLoad = useDaemonState((st) => (loadKey && Object.hasOwn(st.modelLoads, loadKey) ? st.modelLoads[loadKey] : undefined));
  const loadSeen = useFirstSeen(modelLoad);
  // Messages just sent from the composer the daemon has not shown back yet (POLISH-225): drawn at once.
  const ownSent = useSent(sessionId);
  const sent = useMemo(() => shownSent(ownSent.sent, current, ownSent.claims), [ownSent.sent, ownSent.claims, current]);
  const previous = useRef<TranscriptItem[]>([]);
  const items = useMemo(() => {
    if (!current) return (previous.current = []);
    // The daemon's ask from the user's words (ROLE-204) is about a message still waiting: its card goes after it.
    const wordsAsk = roleSwitchSupported && session?.roleSwitchRequest?.source === "words";
    // Messages the model has not read yet (POLISH-121): last, after the reply under way and its cards.
    const waited = withSent(withWaiting(withModelLoad(withSent(withParentNote(
      withRoleSwitch(withPermission(
        withCompacting(
          withQuestion(
            // The turns' plans (CHAT-098): after the error and stop items, which the plan card goes before.
            withPlans(
              // The turns' summaries (CHAT-100): at each turn's end, after its plan.
              withSummaries(
                withOpenError(withSessionError(withChipStop([...history, ...streamingItems(current.messages.length, current.streaming)], session), session), current),
              ),
              session,
            ),
            session,
          ),
          // While the link is down the session's `compacting` is the last one heard: the outcome is unknown.
          connected ? session : undefined,
        ),
        session,
      ), roleSwitchSupported && !wordsAsk ? session : undefined),
      session,
    ), sent, false), connected ? modelLoad : undefined, busyTurn, current.streaming, loadSeen, current.messages), current.waiting, sessionId), sent, true);
    const asked = wordsAsk ? withRoleSwitch(waited, session) : waited;
    const next: TranscriptItem[] = removeNotice ? [...asked, { kind: "waitingRemoveNotice", key: `waiting-remove-${removeNotice.seq}`, code: removeNotice.code }] : asked;
    previous.current = reuseItems(previous.current, next);
    return previous.current;
  }, [current, history, session, connected, modelLoad, busyTurn, loadSeen, roleSwitchSupported, sent, removeNotice]);
  // Steps between two texts of the model as one block (POLISH-087); groups that did not change are kept.
  const folder = session?.cwd ?? null;
  const shownBefore = useRef<ShownItem[]>([]);
  const shown = useMemo(
    () => (shownBefore.current = groupSteps(items, { sessionId, busy: busyTurn, folder, home: homeDir() }, shownBefore.current)),
    [items, sessionId, busyTurn, folder],
  );
  const { since: runningSince, ended: endedAt } = useCallTimes(current);
  // A click on a chapter of the «Главы» block (PANEL-092): where the chapter starts among the shown items. Waits
  // while the call is not in the transcript yet (still loading).
  const chapterJump = useChapterJump((x) => (x.jump?.sessionId === sessionId ? x.jump : null));
  const jump = useMemo(() => {
    if (!chapterJump || !current) return null;
    const index = chapterItemIndex(shown, current.messages, chapterJump.toolCallId, chapterJump.nth, chapterJump.userAt);
    return index < 0 ? null : { index, seq: chapterJump.seq };
  }, [chapterJump, shown, current?.messages]);
  // Where the session's chapters start (POLISH-127): the view tells the «Главы» block which one the reader is in.
  // A chapter whose start is not in the transcript (still loading) has no mark.
  const chapters = session?.chapters;
  const chapterMarks = useMemo(() => {
    if (!chapters || chapters.length === 0 || !current) return undefined;
    return chapters
      .map((c) => ({ index: chapterItemIndex(shown, current.messages, c.toolCallId, c.nth, c.userAt), n: c.n }))
      .filter((x) => x.index >= 0)
      .sort((a, b) => a.index - b.index || a.n - b.n);
  }, [chapters, shown, current?.messages]);
  const onChapter = useCallback((n: number) => setActiveChapter(sessionId, n), [sessionId]);
  const chipData = useMemo<ChipData>(() => ({ sessions, sessionId, onOpen: openSession }), [sessions, sessionId]);

  // The turn error block that ends the transcript gets «Повторить» (model server, DESIGN-SPEC 9.2, GUI-015)
  // or «Повторить ход» (any other, 5.6, CHAT-096): the last user message once more, through `prompt`,
  // when no turn is under way.
  // The last turn's end: a deleted chip's report after a failed turn does not take its block's place.
  const last = items[turnEnd(items) - 1];
  // The input of the failed turn: the user message before the failed reply (`m<i>-error`), or before the end
  // for the session's own error. A turn a chip's report started cannot be replayed as the user's message: null.
  const errorAt = last?.kind === "turnError" ? /^m(\d+)-error$/.exec(last.key) : null;
  const errorIndex = errorAt ? Number(errorAt[1]) : null;
  const lastUser = useMemo(() => {
    const messages = current?.messages ?? [];
    for (let i = (errorIndex ?? messages.length) - 1; i >= 0; i--) {
      const m = messages[i]!;
      if (m.role === "user") {
        if (m.origin?.kind === "taskReport" || m.origin?.kind === "taskQuestion" || m.origin?.kind === "taskNote") return null;
        // Its pictures go again too (POLISH-176).
        return { text: m.text, images: m.images ?? [] };
      }
    }
    return null;
  }, [current?.messages, errorIndex]);
  const lastUserText = lastUser?.text ?? null;
  const busy = session ? BUSY.includes(session.status) : true;
  const modelDown = last?.kind === "turnError" && last.error.code === "llm_unreachable";
  // «Повторить ход» only where sending the input again is a retry: on a failed reply (not on a session error
  // without one, e.g. a missing worktree), not after a failed save (the turn ran, its tools too; a resend
  // would run them twice) and not when the input was not the user's message.
  const lastKey =
    last?.kind === "turnError" && (modelDown || (errorIndex !== null && last.error.code !== "save_failed" && lastUserText !== null))
      ? last.key
      : null;
  // Sent from this block: no second send before the daemon's answer reaches the window.
  const [retried, setRetried] = useState<string | null>(null);
  // Released once the turn started (or a queued one was dropped: the block is the last again), when
  // the daemon answered the prompt with an error, or when the link dropped.
  const promptErrors = useDaemonState((st) => st.errors);
  useEffect(() => {
    if (busy) setRetried(null);
  }, [busy]);
  // A prompt sent just before the link dropped may never have reached the daemon: after the
  // reconnect the session's state says again whether a turn started.
  useEffect(() => {
    if (!connected) setRetried(null);
  }, [connected]);
  useEffect(() => {
    if (promptErrors.some((e) => e.command === "prompt" && e.sessionId === sessionId)) setRetried(null);
  }, [promptErrors, sessionId]);
  // «Сменить модель» (POLISH-085): the composer's model menu, also while the session waits for the server.
  const canChangeModel = useCanChangeModel();
  const changingModel = useModelChange((x) => x.changing.has(sessionId));
  // A role change on its way (ROLE-187) holds a retry as a model change does.
  const changingRole = useRoleChange((x) => x.changing.has(sessionId));
  const canRetry = connected && !busy && !changingModel && !changingRole && lastUserText !== null && !current?.streaming && retried !== `${sessionId}:${lastKey}`;
  const actions = useMemo<TurnErrorActions | null>(
    () =>
      lastKey === null
        ? null
        : {
            itemKey: lastKey,
            onRetry:
              canRetry && lastUser !== null
                ? () => {
                    const key = `${sessionId}:${lastKey}`;
                    // Its pictures with their data: sent at once.
                    if (lastUser.images.every((x) => x.data)) {
                      const images = lastUser.images.map((x) => ({ name: x.name, mimeType: x.mimeType, data: x.data! }));
                      if (sendPrompt(client, sessionId, lastUser.text, images, { restore: false })) setRetried(key);
                      return;
                    }
                    setRetried(key);
                    // A picture the snapshot sent without its data is read from the daemon first (POLISH-176).
                    void retryImages(client, sessionId, lastUser.images).then(
                      (images) => {
                        if (!sendPrompt(client, sessionId, lastUser.text, images, { restore: false })) setRetried((r) => (r === key ? null : r));
                      },
                      () => setRetried((r) => (r === key ? null : r)),
                    );
                  }
                : undefined,
            ...(modelDown && canChangeModel ? { onChangeModel: () => requestModelMenu(sessionId) } : {}),
            ...(modelDown ? { onOpenConnections: () => settingsActions.open("connections") } : {}),
          },
    [lastKey, modelDown, canRetry, lastUser, client, sessionId, canChangeModel],
  );

  // A reply cut at the reply length limit (POLISH-243): «Продолжить» under the transcript's last reply when it is the
  // cut one, the model's profile from any cut line.
  // Entries that start no reply (a compaction, a model or role change, a notice, codex round 1; a deleted chip's last
  // result, which only joins the history of an idle parent, codex round 2) do not count.
  const lastIndex =
    current?.messages.findLastIndex(
      (m) => (m.role === "user" && !(m.origin?.kind === "taskReport" && m.origin.status === "deleted")) || m.role === "assistant" || m.role === "toolResult",
    ) ?? -1;
  const lastMessage = current?.messages[lastIndex];
  const continueKey = lastMessage?.role === "assistant" && lastMessage.lengthCut && !lastMessage.error ? lengthCutKey(lastIndex) : null;
  // Sent from the line: no second send before the turn starts (released like a retry's).
  const [continued, setContinued] = useState<string | null>(null);
  useEffect(() => {
    if (busy || !connected) setContinued(null);
  }, [busy, connected]);
  useEffect(() => {
    if (promptErrors.some((e) => e.command === "prompt" && e.sessionId === sessionId)) setContinued(null);
  }, [promptErrors, sessionId]);
  const continuePrompt = t("lengthCut.continuePrompt");
  const canContinue = connected && !busy && !changingModel && !changingRole && !current?.streaming && continueKey !== null && continued !== `${sessionId}:${continueKey}`;
  const modelRef = session?.model;
  const lengthCutActions = useMemo<LengthCutActions>(
    () => ({
      continueKey,
      ...(canContinue
        ? {
            onContinue: () => {
              if (sendPrompt(client, sessionId, continuePrompt, undefined, { restore: false })) setContinued(`${sessionId}:${continueKey}`);
            },
          }
        : {}),
      ...(modelRef ? { onOpenSettings: () => settingsActions.openProfile({ connectionId: modelRef.connectionId, modelId: modelRef.modelId }) } : {}),
    }),
    [continueKey, canContinue, client, sessionId, continuePrompt, modelRef],
  );

  // A reply to selected text (POLISH-079): one message, the quote and the text, sent like the composer's.
  // A chip with that context (POLISH-080): only in a root session with a folder, on a daemon that has
  // `startChip` (protocol 4); a chip has no chips, a session without a folder no repository for one.
  const startChipOk = useDaemonState((st) => supportsStartChip(st.protocol));
  const canStartChip = startChipOk && !!session && session.parentId === null && !session.scratch && !session.chat;
  // Sent replies whose refusal is still heard (POLISH-084), by request id: one listener for all of them, the
  // oldest forgotten past a few (an accepted prompt gets no answer to end its watch).
  const replyWatches = useRef(new Map<string, (error: ClientError) => void>());
  // The turn summary's option sent at once (no queue), until its message is taken back (REL-242).
  const answerWatch = useRef<{ option: string; sentAt: number; onTakenBack: () => void } | null>(null);
  useEffect(() => {
    let seen = client.getState().waitingRemoval?.seq ?? 0;
    const unsubscribe = client.subscribe(() => {
      const st = client.getState();
      if ((st.waitingRemoval?.seq ?? 0) <= seen) return;
      seen = st.waitingRemoval!.seq;
      const answer = answerWatch.current;
      if (!answer || !answerTakenBack(st, sessionId, answer)) return;
      answerWatch.current = null;
      answer.onTakenBack();
    });
    return () => {
      unsubscribe();
      answerWatch.current = null;
    };
  }, [client, sessionId]);
  useEffect(() => {
    const watches = replyWatches.current;
    let seen = client.getState().errors.reduce((m, e) => Math.max(m, e.id), 0);
    const unsubscribe = client.subscribe(() => {
      const errors = client.getState().errors;
      const last = errors.at(-1)?.id ?? seen;
      if (last <= seen) return;
      for (const e of errors) {
        if (e.id <= seen) continue;
        const heard = e.reqId !== undefined ? watches.get(e.reqId) : undefined;
        if (heard) {
          watches.delete(e.reqId!);
          heard(e.error);
        }
      }
      seen = last;
    });
    return () => {
      unsubscribe();
      watches.clear();
    };
  }, [client, sessionId]);
  const selection = useMemo<SelectionActions>(
    () => ({
      onReply: (quote, text, onRejected) => {
        if (!connected || !session) return false;
        const reqId = client.prompt(sessionId, replyMessage(quote, text));
        if (reqId === null) return false;
        if (onRejected) {
          const watches = replyWatches.current;
          watches.set(reqId, (error) => onRejected(replyErrorText(error, t)));
          while (watches.size > MAX_REPLY_WATCHES) watches.delete(watches.keys().next().value!);
        }
        return true;
      },
      ...(canStartChip ? { onStartChip: (quote: string, text: string) => startChipFromSelection(client, sessionId, quote, text, t) } : {}),
    }),
    [connected, session, client, sessionId, canStartChip, t],
  );

  // The pending permission request: its buttons and keys (CONN-038).
  const permission = usePermissionActions(sessionId);
  // The agent's pending role switch: its card's answers (ROLE-198).
  const roleSwitch = useRoleSwitchActions(sessionId);
  usePermissionKeys(session?.status === "waiting" ? session.permissionRequest : undefined, permission);
  // The pending question: its card's answers (CHAT-097).
  const question = useQuestionActions(sessionId);
  // The agent's chip proposals: their cards' answers (CHAT-099).
  const proposals = useChipProposalActions(sessionId);
  // The turn summary's decision buttons (CHAT-100): the option goes as the user's next message, when no turn is
  // under way; a refusal of the daemon is heard like a reply's (POLISH-084), so the buttons come back. While the turn
  // still runs (the agent called `turn_summary` beside a long tool) the option joins the composer's queue and goes
  // when the turn ends (POLISH-221): the buttons are never held by a busy session, only by a lost connection.
  // By its `turn_summary` call: a second call in the same turn is another question.
  const openSummary = useMemo(() => items.findLast((it): it is Extract<TranscriptItem, { kind: "turnSummary" }> => it.kind === "turnSummary" && it.open)?.call ?? null, [items]);
  // The question a queued answer may go to (REL-224): told to the queue while this transcript shows the session.
  // Only a fresh snapshot counts (codex round 2): after a reconnect the old messages show while the new ones load, and
  // the turn may have asked another question meanwhile.
  const fresh = current?.status === "ready";
  useEffect(() => {
    if (fresh) useOpenSummaries.getState().set(sessionId, openSummary);
    else useOpenSummaries.getState().drop(sessionId);
  }, [fresh, sessionId, openSummary]);
  useEffect(() => () => useOpenSummaries.getState().drop(sessionId), [sessionId]);
  const queue = useQueue(sessionId);
  // Own keys only: a session id may be an Object.prototype name.
  const sentAnswer = useSummaryAnswers((x) => (Object.hasOwn(x.sent, sessionId) ? x.sent[sessionId] : undefined));
  // Waiting in the queue, or sent from it and not in the transcript yet. Taken out of the queue by the user: neither.
  const queuedAnswer = openSummary === null ? null : (queue.find((m) => m.answers === openSummary)?.text ?? (sentAnswer?.summary === openSummary ? sentAnswer.option : null));
  // The mark of a sent answer is over once its summary is answered (the next turn is in the loaded transcript), the daemon
  // refused the message (it is back in the draft) or the link dropped (the session's state says again what happened).
  useEffect(() => {
    if (!sentAnswer) return;
    const refused = sentAnswer.reqId !== null && promptErrors.some((e) => e.reqId === sentAnswer.reqId);
    if (!connected || refused || (current?.status === "ready" && openSummary !== sentAnswer.summary)) useSummaryAnswers.getState().clear(sessionId);
  }, [sentAnswer, connected, promptErrors, current?.status, openSummary, sessionId]);
  const free = !busy && !current?.streaming;
  const summaryActions = useMemo<TurnSummaryActions>(
    () => ({
      // A reply still streaming on a session that is not busy is neither: no turn end would send a queued option.
      canSend: connected && !!session && (busy || free),
      queued: queuedAnswer,
      send: (option, onRejected) => {
        if (!free) {
          if (!connected || !busy || openSummary === null) return false;
          const summary = openSummary;
          useQueueStore.getState().add(sessionId, option, undefined, {
            answers: summary,
            onSent: (reqId) => useSummaryAnswers.getState().mark(sessionId, { summary, option, reqId, sentAt: Date.now() }),
          });
          return "queued";
        }
        const sentAt = Date.now();
        const reqId = client.prompt(sessionId, option);
        if (reqId === null) return false;
        answerWatch.current = { option, sentAt, onTakenBack: onRejected };
        const watches = replyWatches.current;
        watches.set(reqId, () => onRejected());
        while (watches.size > MAX_REPLY_WATCHES) watches.delete(watches.keys().next().value!);
        return true;
      },
    }),
    [connected, session, busy, free, queuedAnswer, openSummary, client, sessionId],
  );

  // A turn's changed files (CHAT-101): a click opens the «Изменения» tab on the file. Only where the session can have
  // the tab (a root session in git, also before the closed panel loaded its changes); elsewhere the files are plain text.
  const changesAvailable = useChangesOpenable(session);
  const turnChanges = useMemo<TurnChangesActions | null>(
    () =>
      changesAvailable
        ? {
            open: (path) => {
              if (path) changesActions.focus(sessionId, path);
              panelActions.showChanges();
            },
          }
        : null,
    [changesAvailable, sessionId],
  );

  return (
    <ChipDataContext.Provider value={chipData}>
      <TurnErrorContext.Provider value={actions}>
        <LengthCutContext.Provider value={lengthCutActions}>
        <PermissionActionsContext.Provider value={permission}>
          <RoleSwitchActionsContext.Provider value={roleSwitch}>
          <QuestionActionsContext.Provider value={question}>
            <ChipProposalContext.Provider value={proposals}>
              <TurnSummaryContext.Provider value={summaryActions}>
                <TurnChangesContext.Provider value={turnChanges}>
                  <TranscriptView items={shown} runningSince={runningSince} endedAt={endedAt} scrollKey={sessionId} chip={chip} selection={selection} jump={jump} onJumped={chapterJumpDone} chapters={chapterMarks} onChapter={onChapter} />
                </TurnChangesContext.Provider>
              </TurnSummaryContext.Provider>
            </ChipProposalContext.Provider>
          </QuestionActionsContext.Provider>
          </RoleSwitchActionsContext.Provider>
        </PermissionActionsContext.Provider>
        </LengthCutContext.Provider>
      </TurnErrorContext.Provider>
    </ChipDataContext.Provider>
  );
}

/** When this window first saw the load (CONN-140): the start of one whose daemon did not send it. */
function useFirstSeen(load: ModelLoadState | undefined): number {
  const seen = useRef<{ load: ModelLoadState | undefined; at: number }>({ load: undefined, at: 0 });
  if (load && (!seen.current.load || seen.current.load.status !== load.status || seen.current.load.modelId !== load.modelId)) {
    seen.current = { load, at: Date.now() };
  } else if (!load) {
    seen.current = { load: undefined, at: 0 };
  }
  return seen.current.at;
}

/**
 * When each call was first seen running: the protocol has no start time, so «идёт · N s» counts from
 * the moment this window learned about the call (for a call already running when the session was
 * opened, from the opening). `ended`: when a call seen running stopped running, for «прерван на N s».
 */
function useCallTimes(t: TranscriptState | null): { since: Readonly<Record<string, number>>; ended: Readonly<Record<string, number>> } {
  const seen = useRef<{ sessionId: string | null; since: Record<string, number>; ended: Record<string, number> }>({ sessionId: null, since: {}, ended: {} });
  return useMemo(() => {
    if (!t) return { since: {}, ended: {} };
    if (seen.current.sessionId !== t.sessionId) seen.current = { sessionId: t.sessionId, since: {}, ended: {} };
    const since: Record<string, number> = {};
    const ended: Record<string, number> = {};
    const now = Date.now();
    for (const call of Object.values(t.toolCalls)) {
      const start = seen.current.since[call.key];
      if (call.status === "running") since[call.key] = start ?? now;
      else if (start !== undefined) {
        since[call.key] = start;
        ended[call.key] = seen.current.ended[call.key] ?? now;
      }
    }
    seen.current.since = since;
    seen.current.ended = ended;
    return { since, ended };
  }, [t]);
}

/** Sent replies whose refusal is still heard: a refusal comes within a round trip, so a few are plenty. */
const MAX_REPLY_WATCHES = 8;

/** Why the daemon refused a reply to selected text (POLISH-084), for its field. */
export function replyErrorText(error: ClientError, t: TFunction): string {
  const path = String((error.params as { path?: unknown } | undefined)?.path ?? "");
  switch (error.code) {
    case "scratch_failed":
      return t("replyError.scratchFailed", { path });
    case "worktree_missing":
      return t("replyError.worktreeMissing", { path });
    case "unknown_session":
      return t("replyError.unknownSession");
    case "shutting_down":
      return t("replyError.shuttingDown");
    case "not_connected":
    case "connection_lost":
      return t("replyError.notConnected");
    default:
      return t("replyError.other", { code: error.code });
  }
}
