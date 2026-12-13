// A tab strip for the right panel's header, left of its icons (RightPanel's `lead`): the browser's tabs (BRW-162) and
// the terminal's shells (POLISH-165). The tabs shrink to their least width, then the strip scrolls sideways (the wheel
// too); the open tab is kept in view.
import { useEffect, useRef, type ReactNode } from "react";
import { Plus, X } from "lucide-react";
import { Icon } from "@/ui";
import s from "./HeaderTabStrip.module.css";

export interface HeaderTab {
  id: string;
  /** The tab's name, on its button. */
  label: string;
  /** 13 px, left of the name. */
  icon: ReactNode;
  /** The tooltip of the whole tab. */
  title?: string;
  /** The `aria-label` of its «×». */
  closeLabel: string;
}

export interface HeaderTabStripProps {
  /** The strip's `aria-label`. */
  label: string;
  tabs: readonly HeaderTab[];
  activeId: string | null;
  onSelect(id: string): void;
  onClose(id: string): void;
  /** «+»: its `aria-label` and tooltip. */
  addLabel: string;
  onAdd(): void;
  addDisabled?: boolean;
  /** Extra attributes on the strip (`data-*`, for tests and live checks). */
  data?: Record<`data-${string}`, string>;
}

/** The wheel scrolls a strip that does not fit sideways (also the canvas toolbar, POLISH-231). */
export function scrollSideways(e: { currentTarget: EventTarget | null; deltaX: number; deltaY: number }) {
  const el = e.currentTarget;
  if (!(el instanceof HTMLElement)) return;
  if (Math.abs(e.deltaY) <= Math.abs(e.deltaX) || el.scrollWidth <= el.clientWidth) return;
  el.scrollLeft += e.deltaY;
}

export function HeaderTabStrip({ label, tabs, activeId, onSelect, onClose, addLabel, onAdd, addDisabled, data }: HeaderTabStripProps) {
  const strip = useRef<HTMLDivElement>(null);
  // The open tab in view: when it changes, a tab comes or goes, or the strip narrows (the panel's edge). Only the
  // strip scrolls (scrollIntoView would move the card's clipped ancestors too).
  useEffect(() => {
    const box = strip.current;
    if (!box) return;
    const reveal = () => {
      const tab = box.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.parentElement;
      if (!tab) return;
      const left = tab.offsetLeft - box.offsetLeft;
      if (left < box.scrollLeft) box.scrollLeft = left;
      else if (left + tab.offsetWidth > box.scrollLeft + box.clientWidth) box.scrollLeft = left + tab.offsetWidth - box.clientWidth;
    };
    reveal();
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(reveal);
    ro?.observe(box);
    return () => ro?.disconnect();
  }, [activeId, tabs.length]);
  return (
    <div ref={strip} className={s.tabs} role="tablist" aria-label={label} onWheel={scrollSideways} {...data}>
      {tabs.map((tab) => (
        <div key={tab.id} className={tab.id === activeId ? `${s.tab} ${s.tabActive}` : s.tab} title={tab.title}>
          <button type="button" role="tab" aria-selected={tab.id === activeId} className={s.tabButton} onClick={() => onSelect(tab.id)}>
            <span className={s.tabIcon}>{tab.icon}</span>
            <span className={s.tabLabel}>{tab.label}</span>
          </button>
          <button type="button" className={s.close} aria-label={tab.closeLabel} onClick={() => onClose(tab.id)}>
            <Icon icon={X} size={12} />
          </button>
        </div>
      ))}
      <button type="button" className={s.add} aria-label={addLabel} title={addLabel} disabled={addDisabled} onClick={onAdd}>
        <Icon icon={Plus} size={13} />
      </button>
    </div>
  );
}
