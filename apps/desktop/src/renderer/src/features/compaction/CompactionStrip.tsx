// Context compaction in the transcript (M6, COMPACT-059; no design: built from the transcript's own parts).
// The strip where the context was compacted is the chips' divider (a line, mono text, a line) with a
// chevron: «Контекст сжат: было 27.9k, стало 6.3k, пересказ». Expanded, it shows what the model gets
// since: how many messages were retold and how many go as they are, and the summary in the dimmed quote
// of the reasoning block; for Jev (COMPACT-060) what it removed, and when Jev did not help, why by code. A compaction under way is the same divider with the running ring and its
// seconds; a failed one is a line by its code (texts here, codes from the daemon).
import { useEffect, useState } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { ChevronDown, ChevronRight } from "lucide-react";
import type { ClientError, CompactionInfo, CompactionTrigger, JevCompactionStats } from "@code-gremlin/client";
import { useNow } from "@/features/chips/context";
import { Spinner } from "@/features/transcript/ToolCallRow";
import type { CompactionFailureView } from "@/features/transcript/model";
import { useFormat, type Formatters } from "@/i18n/format";
import { Icon } from "@/ui";
import { jevReasonCode, jevReasonText } from "./reasons";
import s from "./Compaction.module.css";

/** «27.9k»; below a thousand the number itself. */
export function tokensLabel(t: TFunction, f: Formatters, n: number): string {
  if (n < 1000) return f.number(Math.max(0, Math.round(n)));
  return t("compaction.tokensK", { value: f.number(n / 1000, { maximumFractionDigits: 1 }) });
}

/** The method's name; one this client does not know goes by its id. */
export function methodLabel(t: TFunction, method: string): string {
  return t(`compaction.method.${method}`, { defaultValue: method });
}

export interface CompactionStripProps {
  /** `info.fallback`: the settings asked for Jev, it did not help, a summary did the compaction (COMPACT-060). */
  info: CompactionInfo;
  /** Open at first (the stand shows both states). */
  defaultExpanded?: boolean;
}

/** Entries of Jev's list shown before «Показать все». */
const DROPPED_SHOWN = 10;

export function CompactionStrip({ info, defaultExpanded = false }: CompactionStripProps) {
  const { t } = useTranslation();
  const f = useFormat();
  const [expanded, setExpanded] = useState(defaultExpanded);
  const values = {
    before: tokensLabel(t, f, info.tokensBefore),
    after: tokensLabel(t, f, info.tokensAfter),
    method: methodLabel(t, info.method),
  };
  const fallback = info.fallback;
  const label = fallback ? t("compaction.stripFallback", { ...values, from: methodLabel(t, fallback.from) }) : t("compaction.strip", values);
  const summary = info.summary?.trim();
  const jev = info.method === "jev" ? info.jev : undefined;
  const counts = [
    info.method === "jev" ? t("compaction.changed", { count: info.summarized }) : t("compaction.summarized", { count: info.summarized }),
    ...(info.kept > 0 ? [t("compaction.kept", { count: info.kept })] : []),
  ];
  return (
    <div className={s.strip}>
      <div className={s.divider} role="separator">
        <button type="button" className={s.head} aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          <Icon icon={expanded ? ChevronDown : ChevronRight} size={14} />
          <span className={s.label}>{label}</span>
        </button>
      </div>
      {expanded && (
        <div className={s.body}>
          <div className={s.meta}>
            {t("compaction.meta", {
              trigger: t(`compaction.trigger.${info.trigger}`, { defaultValue: info.trigger }),
              time: f.time(new Date(info.at)),
              window: tokensLabel(t, f, info.window),
            })}
          </div>
          <div className={s.meta}>{counts.join(", ")}</div>
          {fallback && (
            <div className={s.fallback}>
              <span>{t("compaction.fallback", { from: methodLabel(t, fallback.from), reason: jevReasonText(t, fallback.error) })}</span>
              <span className={s.code}>{jevReasonCode(fallback.error)}</span>
            </div>
          )}
          {jev && <JevDetails jev={jev} />}
          {summary && (
            <>
              <div className={s.summaryTitle}>{t("compaction.summaryTitle")}</div>
              <div className={s.quote} data-stroke="line-strong" data-edge="left">
                {summary}
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}

/** What Jev removed: the counts, its requests, and the list of removed calls and cut results. */
function JevDetails({ jev }: { jev: JevCompactionStats }) {
  const { t } = useTranslation();
  const f = useFormat();
  const [all, setAll] = useState(false);
  // A saved record is read back as it was: entries that are not a call are skipped, not drawn.
  const list = (Array.isArray(jev.dropped) ? jev.dropped : []).filter(
    (d): d is JevCompactionStats["dropped"][number] => !!d && typeof d === "object" && typeof d.tool === "string" && typeof d.input === "string",
  );
  const shown = all ? list : list.slice(0, DROPPED_SHOWN);
  // The daemon lists up to 200: the rest is only counted.
  const rest = Math.max(0, (Number(jev.callsDropped) || 0) + (Number(jev.resultsDropped) || 0) - list.length);
  const n = (x: number) => f.number(x);
  return (
    <>
      <div className={s.meta}>
        {t("compaction.jevCalls", { calls: n(jev.calls), callsDropped: n(jev.callsDropped), resultsDropped: n(jev.resultsDropped), kept: n(jev.kept), reduction: n(jev.reduction) })}
      </div>
      <div className={s.meta}>
        {jev.usage
          ? t("compaction.jevUsage", { requests: n(jev.requests), input: tokensLabel(t, f, jev.usage.input), output: tokensLabel(t, f, jev.usage.output) })
          : t("compaction.jevRequests", { requests: n(jev.requests) })}
      </div>
      {list.length > 0 && (
        <>
          <div className={s.summaryTitle}>{t("compaction.droppedTitle")}</div>
          <ul className={s.dropped} aria-label={t("compaction.droppedTitle")} data-stroke="line-strong" data-edge="left">
            {shown.map((d, i) => (
              <li key={i} className={s.droppedRow}>
                <span className={s.droppedTool}>{d.tool}</span>
                <span className={s.droppedInput}>{d.input}</span>
                <span className={s.droppedAction}>{t(`compaction.droppedAction.${d.action}`, { defaultValue: d.action })}</span>
              </li>
            ))}
          </ul>
          {!all && list.length > DROPPED_SHOWN && (
            <button type="button" className={s.more} onClick={() => setAll(true)}>
              {t("compaction.droppedAll", { count: list.length })}
            </button>
          )}
          {(all || list.length <= DROPPED_SHOWN) && rest > 0 && <div className={s.meta}>{t("compaction.droppedRest", { count: rest })}</div>}
        </>
      )}
    </>
  );
}

/**
 * «Контекст сжимается: пересказ · 12 s» with the running ring, while `SessionMeta.compacting` is set; «Сжатие
 * контекста ждёт очереди: пересказ · 3 s» while it waits for a run slot (`queued`, POLISH-069). Only the text
 * without the seconds is the live region: a screen reader hears the start, not every second.
 */
export function CompactionRunning({ method, startedAt, queued }: { method: string; startedAt: number; queued?: boolean }) {
  const { t } = useTranslation();
  const { number } = useFormat();
  const now = useNow(true);
  const seconds = Math.max(0, Math.floor((now - startedAt) / 1000));
  const text = useAnnounced(t(queued ? "compaction.queued" : "compaction.running", { method: methodLabel(t, method) }));
  return (
    <div className={s.divider}>
      <span className={s.running}>
        <Spinner />
        <span className={s.label}>
          <span role="status">{text}</span>
          <span aria-hidden>{t("compaction.runningSeconds", { seconds: number(seconds) })}</span>
        </span>
      </span>
    </div>
  );
}

/**
 * `text` once the element is mounted: a live region mounted with its text already in is not announced by
 * every screen reader; mounted empty and then filled, it is.
 */
function useAnnounced(text: string): string {
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  return mounted ? text : "";
}

/** Codes that are an outcome, not a failure of the method: no «не удалось», a muted line. */
const QUIET = ["nothing_to_compact", "aborted"];

/** The text of a failed compaction by its code (and `params.reason` of `compaction_failed`). */
export function compactionFailureText(t: TFunction, error: Pick<ClientError, "code" | "params">, trigger?: CompactionTrigger): string {
  switch (error.code) {
    case "nothing_to_compact":
      return t("compaction.nothingToCompact");
    case "aborted":
      return t("compaction.aborted");
    case "save_failed":
      return t("compaction.saveFailed");
    case "not_connected":
      return t("compaction.notConnected");
    case "connection_lost":
      return t("compaction.connectionLost");
    case "unknown_session":
      return t("compaction.unknownSession");
    case "compaction_failed": {
      const reason = typeof error.params?.reason === "string" ? error.params.reason : "";
      const text = t(`compaction.reason.${reason}`, { defaultValue: "" }) || t("compaction.reason.other", { reason: reason || error.code });
      return t(`compaction.failed.${trigger ?? "manual"}`, { reason: text });
    }
    default:
      return t(`compaction.failed.${trigger ?? "manual"}`, { reason: error.code });
  }
}

/** The session's last failed compaction: a line in red, a muted one for «nothing to compact» and a stop. */
export function CompactionFailed({ failure }: { failure: CompactionFailureView }) {
  const { t } = useTranslation();
  const quiet = QUIET.includes(failure.error.code);
  const text = useAnnounced(compactionFailureText(t, failure.error, failure.trigger));
  const notice = (
    <div className={s.notice} role={quiet ? "status" : "alert"} data-failed={quiet ? undefined : ""}>
      <span className={s.label}>{text}</span>
      {!quiet && <span className={s.code}>{failure.error.code === "compaction_failed" ? String(failure.error.params?.reason ?? failure.error.code) : failure.error.code}</span>}
    </div>
  );
  const fallback = failure.fallback;
  if (!fallback) return notice;
  // The summary failed after Jev did not help: why Jev was not used (a key to replace, say), as the CLI says.
  // After a cut of the step's results only that reason is left (POLISH-070).
  return (
    <div>
      {!failure.onlyFallback && notice}
      <div className={s.fallback}>
        <span>{t("compaction.fallback", { from: methodLabel(t, fallback.from), reason: jevReasonText(t, fallback.error) })}</span>
        <span className={s.code}>{jevReasonCode(fallback.error)}</span>
      </div>
    </div>
  );
}
