// Right panel (DESIGN-SPEC 8, 8.1). GUI-009 gives the card and the header row ([0,12,0,16], gap 4);
// GUI-015 adds the tabs, the blocks of «Среда», collapsing and the resizable left edge. BRW-160 turns the tabs
// into a row of icons (as the right panel of Claude Code); the open tab is named by its icon's tooltip and
// `aria-label` (POLISH-165: no heading over any tab's content). BRW-162: the browser's tabs go in the header, left of
// the icons (`lead`); POLISH-165: the terminal's shells too; POLISH-167: the summary of «Изменения». POLISH-168 moves
// the row of icons into the chat header (`PanelTabRow`): the panel's header holds only `lead`, across its width.
// POLISH-231: the canvas's toolbar there too.
// Presentational: connected.tsx feeds it from the client and remembers its state.
import { createContext, useContext, useRef, useState, type FocusEvent, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import { ChevronDown, ChevronRight, type LucideIcon } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Card } from "@/shell/Card";
import { Icon, Tooltip } from "@/ui";
import s from "./RightPanel.module.css";

const HEADER_STYLE = { padding: "0 12px 0 16px", gap: 4 } as const;

export interface RightPanelProps {
  /** The header (the browser's tabs, BRW-162; the shells, POLISH-165): as wide as its content, at most the header's width, then it scrolls. */
  lead?: ReactNode;
  /** `lead` takes the whole header (the changes' summary, POLISH-167), not just its content's width. */
  leadFill?: boolean;
  children?: ReactNode;
  /** No connection to the daemon (9.3): the panel at 0.45 opacity, as on screen 16. */
  offline?: boolean;
  /** The left edge drags the width: its handle, with the current width and its bounds. */
  resize?: PanelResizeProps;
}

export function RightPanel({ lead, leadFill, children, offline, resize }: RightPanelProps) {
  return (
    <div className={s.panel} data-offline={offline || undefined}>
      <Card
        // The header stays on every tab (POLISH-168), empty where the tab puts nothing in it.
        header={lead ? <div className={leadFill ? `${s.lead} ${s.leadFill}` : s.lead}>{lead}</div> : null}
        headerStyle={HEADER_STYLE}
      >
        {children}
      </Card>
      {resize && <PanelResizeHandle {...resize} />}
    </div>
  );
}

/**
 * The row of the panel's tabs (BRW-160), in the chat header since POLISH-168: icon buttons, one tooltip at a time
 * (the hovered tab's over the focused one's), the arrows move along it.
 */
export function PanelTabRow({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  const [hovered, setHovered] = useState<string | null>(null);
  return (
    <TabRowContext.Provider value={{ hovered, setHovered }}>
      <div className={s.tabs} role="tablist" aria-label={t("rightPanel.tabsLabel")} onKeyDown={onTabKey}>
        {children}
      </div>
    </TabRowContext.Provider>
  );
}

const TabRowContext = createContext<{ hovered: string | null; setHovered(label: string | null): void } | null>(null);

/** Arrows (and Home, End) move the focus along the row, as a tablist does; Enter or Space opens the focused tab. */
function onTabKey(e: KeyboardEvent<HTMLDivElement>) {
  const tabs = [...e.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]')];
  const at = tabs.indexOf(document.activeElement as HTMLElement);
  if (at < 0 || !tabs.length) return;
  const next =
    e.key === "ArrowRight" ? (at + 1) % tabs.length
    : e.key === "ArrowLeft" ? (at - 1 + tabs.length) % tabs.length
    : e.key === "Home" ? 0
    : e.key === "End" ? tabs.length - 1
    : -1;
  if (next < 0) return;
  e.preventDefault();
  tabs[next]!.focus();
}

export interface PanelTabProps {
  icon: LucideIcon;
  /** The tab's name: its `aria-label` and the tooltip under the icon. */
  label: string;
  active?: boolean;
  /** In the Tab order: the open tab, or the row's first one while the panel is closed (no tab open). */
  focusable?: boolean;
  onClick?(): void;
}

/**
 * A tab of the header (BRW-160): a 28 icon button, the open one on the pressed fill. The pointer over it or
 * keyboard focus shows its name in a tooltip under it (one per row: the hovered tab's wins). Only one tab (`focusable`)
 * is in the Tab order; the arrows reach the others.
 */
export function PanelTab({ icon, label, active, focusable = active, onClick }: PanelTabProps) {
  const row = useContext(TabRowContext);
  const [ownHover, setOwnHover] = useState(false);
  const [focus, setFocus] = useState(false);
  const hovered = row ? row.hovered : ownHover ? label : null;
  const setHover = (on: boolean) => {
    if (row) row.setHovered(on ? label : row.hovered === label ? null : row.hovered);
    else setOwnHover(on);
  };
  const onFocus = (e: FocusEvent<HTMLButtonElement>) => setFocus(focusVisible(e.currentTarget));
  const tip = hovered === label || (focus && hovered === null);
  return (
    <span className={s.tabWrap}>
      <button
        type="button"
        role="tab"
        aria-selected={!!active}
        aria-label={label}
        tabIndex={focusable ? 0 : -1}
        data-stroke=""
        className={active ? `${s.tab} ${s.tabActive}` : s.tab}
        onClick={() => {
          setHover(false);
          setFocus(false);
          onClick?.();
        }}
        onPointerEnter={() => setHover(true)}
        onPointerLeave={() => setHover(false)}
        onFocus={onFocus}
        onBlur={() => setFocus(false)}
      >
        <Icon icon={icon} size={16} />
      </button>
      {tip && <Tooltip className={s.tabTip}>{label}</Tooltip>}
    </span>
  );
}

/** Focus from the keyboard, not from a click (a click leaves no tooltip behind). */
function focusVisible(el: HTMLElement): boolean {
  try {
    return el.matches(":focus-visible");
  } catch {
    return false;
  }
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
