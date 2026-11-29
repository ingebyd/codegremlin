// The «Главы» block of «Среда» (DESIGN-SPEC 8.1, PANEL-092): the stages of the agent's work the model marked with
// `chapter`. A row per chapter: the number, the title, the time it started; the current chapter (the one the reader
// is in, POLISH-127; the last by default) with an accent bar on the left. A click scrolls the transcript to the chapter's start. The head carries the count, open
// and folded. Presentational: connected.tsx gives the chapters and the click.
import { useTranslation } from "react-i18next";
import type { Chapter } from "@code-gremlin/client";
import { useFormat } from "@/i18n/format";
import { PanelBlock } from "@/features/right-panel/RightPanel";
import s from "./ChaptersBlock.module.css";

export interface ChaptersBlockProps {
  chapters: readonly Chapter[];
  /** The number (`Chapter.n`) of the chapter the reader is in; the last one when absent or unknown. */
  current?: number;
  collapsed?: boolean;
  onToggle?(): void;
  onOpen?(chapter: Chapter): void;
}

export function ChaptersBlock({ chapters, current: currentN, collapsed, onToggle, onOpen }: ChaptersBlockProps) {
  const { t } = useTranslation();
  const f = useFormat();
  const current = chapters.find((c) => c.n === currentN) ?? chapters.at(-1);
  return (
    <PanelBlock title={t("chaptersBlock.title")} collapsed={collapsed} onToggle={onToggle} meta={f.number(chapters.length)}>
      <ol className={s.list}>
        {chapters.map((c) => (
          <li key={c.n}>
            <button
              type="button"
              className={s.row}
              data-current={c === current || undefined}
              aria-current={c === current ? "step" : undefined}
              title={c.title}
              onClick={() => onOpen?.(c)}
            >
              <span className={s.num}>{f.number(c.n)}</span>
              <span className={s.title}>{c.title}</span>
              <span className={s.time}>{f.time(new Date(c.at))}</span>
            </button>
          </li>
        ))}
      </ol>
    </PanelBlock>
  );
}
