// Right panel (DESIGN-SPEC 8, 8.1). GUI-009 gives the card and the header row ([0,12,0,16], gap 4);
// GUI-015 adds the tabs, the blocks of «Среда», collapsing and the resizable left edge. Presentational:
// connected.tsx feeds it from the client and remembers its state.
import { useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import { ChevronDown, ChevronRight, type LucideIcon } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Card } from "@/shell/Card";
import { Icon } from "@/ui";
import s from "./RightPanel.module.css";

const HEADER_STYLE = { padding: "0 12px 0 16px", gap: 4 } as const;

export interface RightPanelProps {
  tabs?: ReactNode;
  children?: ReactNode;
  /** No connection to the daemon (9.3): the panel at 0.45 opacity, as on screen 16. */
  offline?: boolean;
  /** The left edge drags the width: its handle, with the current width and its bounds. */
  resize?: PanelResizeProps;
}

export function RightPanel({ tabs, children, offline, resize }: RightPanelProps) {
  return (
    <div className={s.panel} data-offline={offline || undefined}>
      <Card header={tabs ? <div className={s.tabs}>{tabs}</div> : null} headerStyle={HEADER_STYLE}>
        {children}
      </Card>
      {resize && <PanelResizeHandle {...resize} />}
    </div>
  );
}

/** A tab of the header: «Среда» on raised when it is the open one. */
export function PanelTab({ active, children, onClick }: { active?: boolean; children: ReactNode; onClick?(): void }) {
  return (
    <button type="button" role="tab" aria-selected={!!active} className={active ? `${s.tab} ${s.tabActive}` : s.tab} onClick={onClick}>
      {children}
    </button>
  );
}

/** The scrolling body of a tab: padding 16, blocks 20 apart. */
export function PanelBody({ children }: { children: ReactNode }) {
  return (
    <div className={s.body} role="tabpanel">
      {children}
    </div>
  );
}

export interface PanelBlockProps {
  title: string;
  collapsed?: boolean;
  onToggle?(): void;
  /** Summary on the right of the head (shown collapsed too, «50 вызовов»). */
  meta?: string;
  children?: ReactNode;
}

/** A block of «Среда» (8.1): the head with its arrow (⌄ open, › collapsed) folds the rows under it. */
export function PanelBlock({ title, collapsed, onToggle, meta, children }: PanelBlockProps) {
  return (
    <section className={s.block}>
      <button type="button" className={s.head} aria-expanded={!collapsed} onClick={onToggle}>
        <Icon icon={collapsed ? ChevronRight : ChevronDown} size={13} className={s.chevron} />
        <span className={s.headTitle}>{title}</span>
        {meta && <span className={s.headMeta}>{meta}</span>}
      </button>
      {!collapsed && children}
    </section>
  );
}

export interface EnvRowProps {
  icon: LucideIcon;
  label: string;
  /** Mono label (branch, model), 12 instead of 13. */
  mono?: boolean;
  /** Mono note after the label, text-3 («~/dev», «llama.app»). */
  meta?: string;
  /** In the warning color («Коннекторы: нужно переподключить N»). */
  warn?: boolean;
  /** The row is a link. */
  onClick?(): void;
  /** Tooltip of a link row. */
  title?: string;
}

/** A row of the «Среда» block: 24 tall, a 15 icon, the label, a note. With `onClick` a link (LINK-105). */
export function EnvRow({ icon, label, mono, meta, warn, onClick, title }: EnvRowProps) {
  const body = (
    <>
      <Icon icon={icon} size={15} className={warn ? `${s.rowIcon} ${s.rowWarn}` : s.rowIcon} />
      <span className={[s.rowLabel, mono && s.mono, warn && s.rowWarn].filter(Boolean).join(" ")}>{label}</span>
      {meta && <span className={s.rowMeta}>{meta}</span>}
    </>
  );
  return onClick ? (
    <button type="button" className={`${s.row} ${s.rowLink}`} title={title} onClick={onClick}>
      {body}
    </button>
  ) : (
    <div className={s.row}>{body}</div>
  );
}

export interface PanelResizeProps {
  width: number;
  min: number;
  max: number;
  /** Live while dragging; `done` once the drag (or a key press) ends. */
  onResize(width: number, done: boolean): void;
}

const KEY_STEP = 16;

/**
 * The left edge of the panel (DESIGN-SPEC 8): `col-resize` cursor, a thin line shows under the
 * pointer. Dragging left widens the panel. Also a keyboard separator (arrows).
 */
function PanelResizeHandle({ width, min, max, onResize }: PanelResizeProps) {
  const { t } = useTranslation();
  const drag = useRef<{ x: number; width: number; last: number } | null>(null);
  const [dragging, setDragging] = useState(false);
  const clamp = (w: number) => Math.min(max, Math.max(min, Math.round(w)));
  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { x: e.clientX, width, last: width };
    setDragging(true);
  };
  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d) return;
    const next = clamp(d.width + d.x - e.clientX);
    if (next === d.last) return;
    d.last = next;
    onResize(next, false);
  };
  const end = () => {
    const d = drag.current;
    if (!d) return;
    drag.current = null;
    setDragging(false);
    onResize(d.last, true);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = e.key === "ArrowLeft" ? KEY_STEP : e.key === "ArrowRight" ? -KEY_STEP : 0;
    if (!step) return;
    e.preventDefault();
    onResize(clamp(width + step), true);
  };
  return (
    <div
      className={s.resize}
      role="separator"
      aria-orientation="vertical"
      aria-label={t("rightPanel.resize")}
      aria-valuenow={width}
      aria-valuemin={min}
      aria-valuemax={max}
      tabIndex={0}
      data-dragging={dragging || undefined}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={end}
      onPointerCancel={end}
      onLostPointerCapture={end}
      onKeyDown={onKeyDown}
    />
  );
}
