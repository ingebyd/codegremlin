// The «Инструменты» block of «Среда» (DESIGN-SPEC 8.1, PANEL-091): calls of the session by tool. The head
// carries the total («50 вызовов»), open and folded; below, a row per tool: the name (mono), a bar against the
// most called tool, the count. Presentational: connected.tsx counts the calls (toolCounts.ts).
import { useTranslation } from "react-i18next";
import { useFormat } from "@/i18n/format";
import { PanelBlock } from "./RightPanel";
import type { ToolCounts } from "./toolCounts";
import s from "./ToolsBlock.module.css";

export interface ToolsBlockProps {
  counts: ToolCounts;
  collapsed?: boolean;
  onToggle?(): void;
}

export function ToolsBlock({ counts, collapsed, onToggle }: ToolsBlockProps) {
  const { t } = useTranslation();
  const f = useFormat();
  const most = Math.max(1, ...counts.tools.map((x) => x.count));
  return (
    <PanelBlock
      title={t("toolsBlock.title")}
      collapsed={collapsed}
      onToggle={onToggle}
      meta={t("toolsBlock.calls", { count: counts.total, n: f.number(counts.total) })}
    >
      <ul className={s.list}>
        {counts.tools.map((x) => (
          <li key={x.name} className={s.row}>
            <span className={s.name} title={x.name}>
              {x.name}
            </span>
            <span className={s.bar} aria-hidden>
              <span className={s.fill} style={{ width: `${(x.count / most) * 100}%` }} />
            </span>
            <span className={s.count}>{f.number(x.count)}</span>
          </li>
        ))}
      </ul>
    </PanelBlock>
  );
}
