// Positioning layer for popovers of the window (session menu, sidebar overlay, tooltip). A popover
// is placed with `position: absolute` in the window root, at coordinates relative to it, so it lands
// in the same place in the app and in the stand (where the window is a shifted frame on the page).
import { createContext, useContext, useRef, type ReactNode, type RefObject } from "react";
import s from "./WindowLayer.module.css";

const LayerContext = createContext<RefObject<HTMLDivElement | null> | null>(null);

export function WindowLayer({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  return (
    <div ref={ref} className={s.layer}>
      <LayerContext.Provider value={ref}>{children}</LayerContext.Provider>
    </div>
  );
}

/** Converts viewport coordinates to coordinates in the window root. */
export function useToLayer(): (x: number, y: number) => { x: number; y: number } {
  const ref = useContext(LayerContext);
  return (x, y) => {
    const r = ref?.current?.getBoundingClientRect();
    return r ? { x: x - r.left, y: y - r.top } : { x, y };
  };
}
