import type { CSSProperties, ReactNode } from "react";
import type { Rect } from "./types";
import s from "./Patch.module.css";

export interface PatchProps {
  at: Rect;
  /** CSS background behind the fixture (what design.pen has there). */
  backdrop?: string;
  /** Or a class that sets that background (for theme-dependent tints). */
  backdropClass?: string;
  children: ReactNode;
  style?: CSSProperties;
}

/**
 * Places a fixture at its design.pen position (window coordinates) over a backdrop that stands for
 * whatever the design has behind it, so the patch can be compared with a preview on its own. The
 * backdrop reaches a few pixels past the box, under the outer half of a stroke.
 */
export function Patch({ at, backdrop, backdropClass, children, style }: PatchProps) {
  const [x, y, w, h] = at;
  // Layout rounds fractional offsets; a transform keeps the half pixels design.pen has (145.5).
  const [ix, iy] = [Math.floor(x), Math.floor(y)];
  const shift = x !== ix || y !== iy ? `translate(${x - ix}px, ${y - iy}px)` : undefined;
  return (
    <div className={s.patch} style={{ left: ix, top: iy, width: w, height: h, transform: shift, ...style }}>
      {(backdrop || backdropClass) && <div className={`${s.backdrop} ${backdropClass ?? ""}`} style={{ background: backdrop }} />}
      <div className={s.content}>{children}</div>
    </div>
  );
}

/**
 * Preview pixels covered by a design box at `at`, including a centered stroke: the preview is the
 * design shifted by 0.5px, and the stroke adds 0.5px on each side.
 */
export function previewRect([x, y, w, h]: Rect, grow = 0): Rect {
  const x0 = Math.floor(x - grow);
  const y0 = Math.floor(y - grow);
  return [x0, y0, Math.ceil(x + w + 1 + grow) - x0, Math.ceil(y + h + 1 + grow) - y0];
}
