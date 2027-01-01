// The «Контекст» block of «Среда» (DESIGN-SPEC 8.1, PANEL-090): how full the model's window is, by category,
// as the daemon measured it (`SessionMeta.context`). Presentational: connected.tsx gives the data and the
// «Сжать сессию» action (the path of «Сжать контекст» in the session menu).
import { useRef, useState } from "react";
import { COMPACT_AT_MAX, COMPACT_AT_MIN, CommandError, type ContextCategories, type ContextUsage } from "@code-gremlin/client";
import { useTranslation } from "react-i18next";
import { Button } from "@/ui";
import { useFormat, type Formatters } from "@/i18n/format";
import { PanelBlock } from "./RightPanel";
import s from "./ContextBlock.module.css";

type Category = keyof ContextCategories;

/** Bar and legend order (design.pen «Section Контекст»), MCP tools next to the own ones. */
export const CONTEXT_CATEGORIES: readonly Category[] = ["messages", "toolOutput", "tools", "mcpTools", "systemPrompt", "buffer", "free"];

/** Tokens as «545,8 тыс.» / «545.8K», «1 млн» / «1M». */
export function formatTokens(f: Formatters, n: number): string {
  return f.number(n, { notation: "compact", maximumFractionDigits: 1 });
}

export interface ContextBlockProps {
  context: ContextUsage;
  collapsed?: boolean;
  onToggle?(): void;
  /** «Сжать сессию» is active (the session menu's «Сжать контекст» is). */
  canCompact?: boolean;
  onCompact?(): void;
  /**
   * Saves a new threshold of this session's automatic compaction, percent (the handle on the bar). Absent: no handle (a
   * daemon before protocol 64).
   */
  onCompactAt?(percent: number): Promise<unknown>;
  /** The handle cannot be moved now (no connection). */
  compactAtDisabled?: boolean;
}

export function ContextBlock({ context, collapsed, onToggle, canCompact, onCompact, onCompactAt, compactAtDisabled }: ContextBlockProps) {
  const { t } = useTranslation();
  const f = useFormat();
  const { window, tokens, categories } = context;
  const memory = context.memory ?? 0;
  const whole = Math.max(window, tokens, 1);
  const used = window > 0 ? tokens / window : 0;
  const usedText = f.percent(used, 0);
  // The handle's place while it is dragged and until the daemon took it; then the session's own threshold again.
  const [draft, setDraft] = useState<number | null>(null);
  const [failed, setFailed] = useState<"compactAtFailed" | "compactAtHeld" | null>(null);
  // The threshold sent and not answered yet: what the next choice is compared with, not the session's older one.
  const sent = useRef<{ percent: number } | null>(null);
  const threshold = draft ?? context.threshold;
  // The level may stand below the threshold (room for the reply after tool results): a higher threshold does not lift it.
  const levelOf = (percent: number) => Math.ceil((window * percent) / 100);
  const cap = context.autoCompactAt < levelOf(context.threshold) ? context.autoCompactAt : Infinity;
  const compactAt = draft === null ? context.autoCompactAt : Math.min(levelOf(draft), cap);
  const save = () => {
    if (draft === null || !onCompactAt) return;
    if (draft === (sent.current?.percent ?? context.threshold)) {
      if (!sent.current) setDraft(null);
      return;
    }
    const request = { percent: draft };
    sent.current = request;
    // Answered: the session's own threshold again, unless the handle moved on meanwhile. False: a later request is out.
    const settle = () => {
      if (sent.current !== request) return false;
      sent.current = null;
      setDraft((d) => (d === request.percent ? null : d));
      return true;
    };
    onCompactAt(draft).then(
      () => void settle(),
      (e: unknown) => {
        if (!settle()) return;
        setFailed(e instanceof CommandError && e.error.code === "save_failed" ? "compactAtHeld" : "compactAtFailed");
      },
    );
  };
  // MCP tools only for a session that has them.
  const legend = CONTEXT_CATEGORIES.filter((c) => c !== "mcpTools" || categories.mcpTools > 0);
  return (
    <PanelBlock title={t("contextBlock.title")} collapsed={collapsed} onToggle={onToggle} meta={collapsed ? usedText : undefined}>
      <div className={s.usage}>
        <span className={s.used}>{t("contextBlock.used", { percent: usedText })}</span>
        <span className={s.total}>
          {formatTokens(f, tokens)} / {formatTokens(f, window)}
        </span>
      </div>
      <div className={s.track}>
        <div className={s.bar} role="img" aria-label={t("contextBlock.used", { percent: usedText })}>
          {CONTEXT_CATEGORIES.filter((c) => c !== "free" && categories[c] > 0).map((c) => (
            <span key={c} className={s.segment} data-category={c} style={{ width: `${(categories[c] / whole) * 100}%` }} />
          ))}
        </div>
        {onCompactAt && (
          <input
            type="range"
            className={s.handle}
            min={COMPACT_AT_MIN}
            max={COMPACT_AT_MAX}
            step={1}
            value={Math.min(COMPACT_AT_MAX, Math.max(COMPACT_AT_MIN, threshold))}
            disabled={compactAtDisabled}
            aria-label={t("contextBlock.compactAtHint")}
            aria-valuetext={t("contextBlock.compactAt", { percent: f.percent(threshold / 100, 0) })}
            title={t("contextBlock.compactAtHint")}
            onChange={(e) => {
              setFailed(null);
              setDraft(Number(e.target.value));
            }}
            onPointerUp={save}
            onKeyUp={save}
            onBlur={save}
          />
        )}
      </div>
      {onCompactAt && (
        <div className={s.threshold} role={failed ? "alert" : undefined} data-failed={failed ? "" : undefined}>
          {failed ? t(`contextBlock.${failed}`) : t("contextBlock.compactAt", { percent: f.percent(threshold / 100, 0) })}
        </div>
      )}
      <ul className={s.legend}>
        {legend.map((c) => (
          <li key={c} className={s.item} data-category={c}>
            <span className={s.swatch} data-category={c} />
            <span className={s.label}>{t(`contextBlock.categories.${c}`)}</span>
            <span className={s.value}>{formatTokens(f, categories[c])}</span>
            <span className={s.pct}>{f.percent(window > 0 ? categories[c] / window : 0, 1)}</span>
          </li>
        )).flatMap((row, i) =>
          // The memory digest (MEM-128, MEM-130) is a part of the system prompt: a line under it, not another segment.
          legend[i] === "systemPrompt" && memory > 0
            ? [
                row,
                <li key="memory" className={s.item} data-category="memory" data-part="">
                  <span className={s.swatch} data-category="memory" />
                  <span className={s.label}>{t("contextMemory")}</span>
                  <span className={s.value}>{formatTokens(f, memory)}</span>
                  <span className={s.pct}>{f.percent(window > 0 ? memory / window : 0, 1)}</span>
                </li>,
              ]
            : [row],
        )}
      </ul>
      <div className={s.compact}>
        <span className={s.until}>{t("contextBlock.untilCompact", { tokens: formatTokens(f, Math.max(0, compactAt - tokens)) })}</span>
        <Button variant="secondary" size="xs" disabled={!canCompact} onClick={onCompact}>
          {t("contextBlock.compact")}
        </Button>
      </div>
    </PanelBlock>
  );
}
