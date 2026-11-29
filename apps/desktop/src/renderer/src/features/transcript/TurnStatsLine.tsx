// The quiet line under a finished turn's last reply (POLISH-083): on the right, «4,2 с · 38 т/с» in the style of
// the transcript's time labels; hovering (or focusing) it shows output tokens, time to the first token and the
// number of model requests.
import { useState } from "react";
import { useTranslation } from "react-i18next";
import type { TurnStats } from "@code-gremlin/client";
import { useFormat } from "@/i18n/format";
import { Tooltip } from "@/ui";
import { turnStatsText } from "./turnStats";
import s from "./Transcript.module.css";

/** `open`: the tooltip shown from the start (the stand). */
export function TurnStatsLine({ stats, open: initiallyOpen = false }: { stats: TurnStats; open?: boolean }) {
  const { t } = useTranslation();
  const f = useFormat();
  const [open, setOpen] = useState(initiallyOpen);
  const { line, details } = turnStatsText(stats, t, f);
  return (
    <div className={s.turnStats}>
      <span
        className={s.turnStatsText}
        tabIndex={0}
        aria-label={[t("turnStats.label", { line }), ...details].join(". ")}
        onMouseEnter={() => setOpen(true)}
        onMouseLeave={() => setOpen(false)}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
      >
        {line}
        {open && (
          <Tooltip className={s.turnStatsTip}>
            <span className={s.turnStatsLines}>
              {details.map((d) => (
                <span key={d}>{d}</span>
              ))}
            </span>
          </Tooltip>
        )}
      </span>
    </div>
  );
}
