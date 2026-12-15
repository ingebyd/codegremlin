// Chip parts of a transcript (DESIGN-SPEC 5.2, screens 17 and 18): the brief from the parent, the
// note that the turn's result goes to the parent, the divider of a stopped chip, and in a parent the
// reports of its chips.
import { CornerDownRight, CornerLeftUp, Split } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { MessageOrigin, MessageSource, StopReasonCode } from "@code-gremlin/client";
import { useFormat } from "@/i18n/format";
import { Icon } from "@/ui";
import { turnErrorText } from "@/features/transcript/TurnError";
import { splitQuote } from "@/features/transcript/quote";
import q from "@/features/transcript/SelectionMenu.module.css";
import { useChipData, useSessionMeta } from "./context";
import s from "./Chips.module.css";

/** Title of a session for the chip texts; a deleted one is named as such. */
function useTitle(id: string): string {
  const { t } = useTranslation();
  return useSessionMeta(id)?.title ?? t("chips.unknown");
}

/**
 * The session a message came from (TALK-120): its icon and «От родителя «X»» or «От чипа «X»»; a click opens that
 * session. The title is the session's current one, else the one the message was sent with; a session that is gone
 * is not a link.
 */
export function SourceBadge({ source }: { source: MessageSource }) {
  const { t } = useTranslation();
  const { onOpen } = useChipData();
  // A subagent (CHIP-217) has no session to open, and is not a chip (REL-220): named as a subagent, not a link.
  const sub = source.kind === "chip" && source.subagent === true;
  const meta = useSessionMeta(sub ? null : source.sessionId);
  const title = meta?.title ?? (source.title || t("chips.unknown"));
  const text = sub ? t("rel220.subagentSource", { title }) : t(source.kind === "chip" ? "talkSource.chip" : "talkSource.parent", { title });
  return (
    <span className={s.source} data-kind={source.kind} data-subagent={sub ? "" : undefined}>
      <Icon icon={source.kind === "chip" ? Split : CornerDownRight} size={14} />
      {onOpen && meta ? (
        <button type="button" className={s.sourceName} onClick={() => onOpen(source.sessionId)}>
          {text}
        </button>
      ) : (
        <span className={s.sourceName}>{text}</span>
      )}
    </span>
  );
}

export interface BriefCardProps {
  text: string;
  parentId: string;
  /** The message's source (protocol 22): the head names the parent as a link. Older messages have none. */
  source?: MessageSource;
  /** Message time. */
  at: number;
  /** The brief of `start_task` (the chip's first message); later ones came with `message_task`. */
  first: boolean;
}

/**
 * «Задание от «родитель»» with the brief: a card with a line stroke. A brief that opens with a markdown quote
 * (a chip started from selected text, POLISH-080) shows the quote as a quote, as the user bubble does.
 */
export function BriefCard({ text, parentId, at, first, source }: BriefCardProps) {
  const { t } = useTranslation();
  const { time } = useFormat();
  const parent = useTitle(parentId);
  const split = splitQuote(text);
  return (
    <div className={s.brief} data-stroke="line">
      <div className={s.briefHead}>
        {source ? (
          <SourceBadge source={source} />
        ) : (
          <>
            <Icon icon={Split} size={14} />
            <span className={s.briefTitle}>{t(first ? "chips.brief" : "chips.message", { parent })}</span>
          </>
        )}
        <span className={s.briefMeta}>{t(first ? "chips.briefMeta" : "chips.messageMeta", { time: time(new Date(at)) })}</span>
      </div>
      <div className={s.briefText}>
        {split ? (
          <>
            <blockquote className={q.userQuote}>{split.quote}</blockquote>
            {split.rest}
          </>
        ) : (
          text
        )}
      </div>
    </div>
  );
}

/** «Итог хода уйдёт в «родитель»» under the chip's running turn. */
export function ParentNote({ parentId }: { parentId: string }) {
  const { t } = useTranslation();
  const parent = useTitle(parentId);
  return (
    <div className={s.parentNote}>
      <Icon icon={CornerLeftUp} size={13} />
      <span>{t("chips.parentNote", { parent })}</span>
    </div>
  );
}

/**
 * The divider of a stopped chip: «остановлен вами · 14:41 · родитель уведомлён» only when the user
 * stopped it (the parent was told), «остановлен при перезапуске · 14:41» when the daemon stopped or
 * died, «остановлен при удалении» when a failed delete stopped it; an unknown stop says only when.
 */
export function ChipStopped({ at, reason }: { at: number; reason?: StopReasonCode }) {
  const { t } = useTranslation();
  const { time } = useFormat();
  const key = reason === "user" ? "chips.stopped" : reason === "restart" ? "chips.stoppedRestart" : reason === "delete" ? "chips.stoppedDelete" : "chips.stoppedOther";
  return (
    <div className={s.divider} role="separator">
      {t(key, { time: time(new Date(at)) })}
    </div>
  );
}

/** «продолжен вами · 14:52»: the `resume` message, instead of its model-facing text. */
export function Resumed({ at }: { at: number }) {
  const { t } = useTranslation();
  const { time } = useFormat();
  return (
    <div className={s.divider} role="separator">
      {t("chips.resumed", { time: time(new Date(at)) })}
    </div>
  );
}

export type TaskReportOrigin = Extract<MessageOrigin, { kind: "taskReport" }>;

const REPORT_STATUSES: readonly string[] = ["done", "stopped", "error", "deleted"];

/**
 * In a parent: a chip ended a turn (decided 2026-11-23, no design): one line without a frame, the chip
 * icon, «Чип «X» завершён / остановлен / упал / удалён · ветка» (a click opens the chip), the result
 * under it dimmed in at most 2 lines; a failure in red. `deleted` (CHIP-030): the user deleted the
 * chip, its last result stays here. A status this client does not know reads as stopped.
 */
export function TaskReport({ report, source }: { report: TaskReportOrigin; at: number; source?: MessageSource }) {
  const { t } = useTranslation();
  const { onOpen } = useChipData();
  const chipExists = !!useSessionMeta(report.taskId);
  const status = REPORT_STATUSES.includes(report.status) ? report.status : "stopped";
  const title = t(`chips.report.${status}`, { title: report.title });
  // A subagent's report (CHIP-217) is named as one even without a source (REL-220).
  const badge: MessageSource | undefined = source ?? (report.subagent ? { kind: "chip", sessionId: report.taskId, title: report.title, subagent: true } : undefined);
  return (
    <div className={s.report} data-status={status}>
      <div className={s.reportHead}>
        {badge ? (
          <>
            <SourceBadge source={badge} />
            <span className={s.reportStatus}>· {t(`talkSource.status.${status}`)}</span>
          </>
        ) : (
          <>
            <Icon icon={Split} size={14} />
            {onOpen && chipExists ? (
              <button type="button" className={s.reportTitle} onClick={() => onOpen(report.taskId)}>
                {title}
              </button>
            ) : (
              <span className={s.reportTitle}>{title}</span>
            )}
          </>
        )}
        {report.branch && <span className={s.reportBranch}>· {report.branch}</span>}
      </div>
      {report.recap && <div className={s.reportText}>{report.recap}</div>}
      {report.status === "error" && report.error && <div className={`${s.reportText} ${s.reportError}`}>{turnErrorText(t, report.error)}</div>}
      {report.status === "done" && report.lengthCut && <div className={s.reportText} data-length-cut="">{t(report.subagent || badge?.subagent ? "lengthCut.reportSubagent" : "lengthCut.report")}</div>}
    </div>
  );
}

export type TaskQuestionOrigin = Extract<MessageOrigin, { kind: "taskQuestion" }>;

/**
 * In a parent (TALK-121): one of its chips asks it a question (`ask_parent`) and waits. The chip's source badge
 * (a click opens the chip), «Чип спрашивает: <вопрос>», and its options under it, dimmed. The parent's model
 * answers with `message_task`; the user can answer in the chip's own card.
 */
export function TaskQuestion({ question, source }: { question: TaskQuestionOrigin; source?: MessageSource }) {
  const { t } = useTranslation();
  const badge: MessageSource = source ?? { kind: "chip", sessionId: question.taskId, title: question.title };
  return (
    <div className={s.report} data-task-question="">
      <div className={s.reportHead}>
        <SourceBadge source={badge} />
      </div>
      <div className={s.questionText}>{t("talkQuestion.asks", { question: question.question })}</div>
      {question.options.length > 0 && (
        <ol className={s.questionOptions}>
          {question.options.map((o, i) => (
            <li key={i}>{o}</li>
          ))}
        </ol>
      )}
    </div>
  );
}

export type TaskNoteOrigin = Extract<MessageOrigin, { kind: "taskNote" }>;

/**
 * In a parent (TALK-122): a progress note of one of its chips (`notify_parent`). The chip's source badge (a click
 * opens the chip) and «Чип сообщает: <текст>». The note woke nobody and waits for no answer.
 */
export function TaskNote({ note, source }: { note: TaskNoteOrigin; source?: MessageSource }) {
  const { t } = useTranslation();
  const badge: MessageSource = source ?? { kind: "chip", sessionId: note.taskId, title: note.title };
  return (
    <div className={s.report} data-task-note="">
      <div className={s.reportHead}>
        <SourceBadge source={badge} />
      </div>
      <div className={s.questionText}>{t("talkNote.says", { text: note.text })}</div>
    </div>
  );
}
