// «Запустил N чипов» and the table of the chips (DESIGN-SPEC 5.2, screen 1): Чип (status and title),
// Ветка, Прогресс, Время. The rows follow the chips' sessions, so the table updates in place.
import { Split } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { SessionMeta, SessionStatus } from "@code-gremlin/client";
import { Icon, StatusSign } from "@/ui";
import type { ChipLaunch } from "@/features/transcript/model";
import { BUSY_STATUSES, formatDuration, sessionDuration, useChipData, useNow } from "./context";
import s from "./Chips.module.css";

export interface ChipRowView {
  key: string;
  status: SessionStatus;
  title: string;
  branch: string;
  /** Progress text (mono). */
  progress: string;
  /** Share done, 0..1: the bar before the text. No bar without it. */
  fraction?: number;
  /** The chip's latest progress note to the parent (TALK-122), under its title. */
  note?: string;
  time: string;
  /** Opens the chip (its title is then a button). */
  onOpen?(): void;
}

/** The table as drawn: the stand fills it with the design's rows. */
export function ChipsTableView({ rows }: { rows: readonly ChipRowView[] }) {
  const { t } = useTranslation();
  return (
    <div className={s.chips}>
      <div className={s.head}>
        <Icon icon={Split} size={14} />
        <span>{t("chips.launched", { count: rows.length })}</span>
      </div>
      <div className={s.table} role="table">
        <div className={`${s.row} ${s.columns}`} role="row" data-stroke="line" data-edge="bottom">
          <span className={s.name} role="columnheader">
            {t("chips.columns.chip")}
          </span>
          <span className={s.branch} role="columnheader">
            {t("chips.columns.branch")}
          </span>
          <span className={s.progress} role="columnheader">
            {t("chips.columns.progress")}
          </span>
          <span className={s.time} role="columnheader">
            {t("chips.columns.time")}
          </span>
        </div>
        {rows.map((r) => (
          <div key={r.key} className={s.row} role="row" data-stroke="line" data-edge="bottom" data-status={r.status}>
            <span className={s.name} role="cell">
              <span className={s.sign}>
                <StatusSign status={r.status} label={t(`chipTab.statuses.${r.status}`)} />
              </span>
              {r.onOpen ? (
                <button type="button" className={s.title} onClick={r.onOpen}>
                  {r.title}
                </button>
              ) : (
                <span className={s.title}>{r.title}</span>
              )}
              {r.note && (
                <span className={s.note} data-chip-note="" title={r.note}>
                  {t("talkNote.latest", { text: r.note })}
                </span>
              )}
            </span>
            <span className={`${s.branch} ${s.mono}`} role="cell">
              {r.branch}
            </span>
            <span className={s.progress} role="cell">
              {r.fraction !== undefined && (
                <span className={s.bar}>
                  <span className={s.fill} style={{ width: `${Math.round(Math.min(1, Math.max(0, r.fraction)) * 100)}%` }} />
                </span>
              )}
              <span className={s.progressText}>{r.progress}</span>
            </span>
            <span className={`${s.time} ${s.mono}`} role="cell">
              {r.time}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

/** The table of a transcript item: each launch joined with its chip's session. */
export function ChipsTable({ chips }: { chips: readonly ChipLaunch[] }) {
  const { t } = useTranslation();
  const { sessions, onOpen } = useChipData();
  const resolved = chips.map((c) => ({ launch: c, session: findChip(sessions, c) }));
  const now = useNow(resolved.some((r) => (!r.session && !r.launch.id) || (r.session && BUSY_STATUSES.includes(r.session.status))));
  const rows = resolved.map(({ launch, session }): ChipRowView => {
    // A launch with an id whose session is gone: the chip was deleted.
    if (!session && launch.id) return { key: launch.key, status: "done", title: launch.title, branch: "", progress: t("chips.deleted"), time: "" };
    if (!session) return { key: launch.key, status: "queued", title: launch.title, branch: "", progress: t("chips.starting"), time: "" };
    return {
      key: launch.key,
      status: session.status,
      title: session.title,
      branch: session.branch ?? "",
      progress: firstLine(session.recap),
      time: formatDuration(sessionDuration(session, now)),
      onOpen: onOpen ? () => onOpen(session.id) : undefined,
      ...(session.parentNote ? { note: session.parentNote.text } : {}),
    };
  });
  return <ChipsTableView rows={rows} />;
}

/**
 * The chip a launch started, by the id in the call's result. Until the call returns there is no id:
 * the row stays «запускается» (a same-titled older chip must not lend it its status).
 */
export function findChip(sessions: readonly SessionMeta[], launch: ChipLaunch): SessionMeta | undefined {
  return launch.id ? sessions.find((x) => x.id === launch.id) : undefined;
}

function firstLine(text: string): string {
  return text.split("\n").find((l) => l.trim())?.trim() ?? "";
}
