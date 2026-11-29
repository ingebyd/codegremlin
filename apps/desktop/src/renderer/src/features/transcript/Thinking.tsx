// Reasoning of a reply (DESIGN-SPEC 5.5, element 06): collapsed by default; expanded, the text is
// dimmed and set off by a line on the left so it is not taken for the answer.
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { ChevronDown, ChevronRight } from "lucide-react";
import { Icon } from "@/ui";
import s from "./Transcript.module.css";

export interface ThinkingProps {
  text: string;
  /** Still being streamed. */
  live?: boolean;
  /** Open at first (the stand shows both states). */
  defaultExpanded?: boolean;
  /** Row text instead of the derived one, and the mono note after it (the stand's design text). */
  label?: string;
  meta?: string;
}

export function Thinking({ text, live, defaultExpanded = false, label, meta }: ThinkingProps) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(defaultExpanded);
  return (
    <div className={s.thinking}>
      <button type="button" className={s.thinkingHead} aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        <Icon icon={expanded ? ChevronDown : ChevronRight} size={14} />
        <span>{label ?? t(live ? "transcript.thinking.live" : "transcript.thinking.done")}</span>
        {meta && <span className={s.thinkingMeta}>{meta}</span>}
      </button>
      {expanded && (
        <div className={s.thinkingBody}>
          <div className={s.quote} data-stroke="line-strong" data-edge="left">
            {text.trim()}
          </div>
        </div>
      )}
    </div>
  );
}
