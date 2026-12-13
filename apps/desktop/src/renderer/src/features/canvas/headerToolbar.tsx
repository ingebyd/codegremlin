// The canvas's toolbar in the right panel's header (POLISH-231), as the browser's tabs and the terminal's shells: the
// header holds an empty slot (RightPanel's `lead`) while «Холст» is open, and the tab portals its toolbar into it. A
// portal keeps the buttons in the tab's React tree, so they drive its React Flow instance and its reads as before; the
// slot names its session, so a canvas of another session never puts its controls there.
import { useCallback, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { create } from "zustand";
import { scrollSideways } from "@/features/right-panel/HeaderTabStrip";
import s from "./Canvas.module.css";

interface CanvasHeaderState {
  /** The session whose canvas tab the header shows now, and its slot; null while the header has none. */
  slot: { sessionId: string; el: HTMLElement } | null;
}

export const useCanvasHeader = create<CanvasHeaderState>(() => ({ slot: null }));

/**
 * The slot in the header (RightPanel's `lead`) for session `sessionId`'s canvas toolbar: as wide as the toolbar, at
 * most the header's width, then it scrolls sideways (the wheel too), like the tab strips. Keyed by session where used.
 */
export function CanvasHeaderSlot({ sessionId }: { sessionId: string }) {
  // The element this slot put in the store: taken out on unmount only if still there (a new slot may have come first).
  const own = useRef<HTMLElement | null>(null);
  const ref = useCallback(
    (el: HTMLDivElement | null) => {
      const was = own.current;
      own.current = el;
      // The wheel as a DOM listener: React bubbles a portaled button's events through the tab's tree, never to this
      // slot, so an `onWheel` here would miss the wheel over the tools (codex round 1).
      was?.removeEventListener("wheel", scrollSideways);
      if (el) {
        el.addEventListener("wheel", scrollSideways, { passive: true });
        useCanvasHeader.setState({ slot: { sessionId, el } });
      } else useCanvasHeader.setState((st) => (st.slot && st.slot.el === was ? { slot: null } : st));
    },
    [sessionId],
  );
  return <div ref={ref} className={s.headerToolbar} data-canvas-toolbar="" data-canvas-session={sessionId} />;
}

/** The canvas toolbar of session `sessionId`, drawn in the header's slot; nothing while the header has no slot for this session. */
export function CanvasHeaderToolbar({ sessionId, children }: { sessionId: string; children: ReactNode }) {
  const el = useCanvasHeader((st) => (st.slot?.sessionId === sessionId ? st.slot.el : null));
  return el ? createPortal(children, el) : null;
}
