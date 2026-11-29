import type { ReactNode } from "react";

/** A rectangle in preview pixels: x, y, width, height (the preview is 1441x901, the window at 0.5). */
export type Rect = readonly [x: number, y: number, w: number, h: number];

/**
 * One stand screen. To add a screen to the visual check, give it `preview`; that is the whole
 * registration (`pnpm --filter @code-gremlin/desktop visual` reads this list from the running stand).
 */
export interface StandScreen {
  /** URL id: `#/stand/<id>`. */
  id: string;
  /** Shown in the gallery. Stand-only text, Russian like the design. */
  title: string;
  /** Owner task, for the gallery and the report. */
  task: string;
  /**
   * Preview to compare with, without theme and extension: `20-first-launch` compares with
   * `design/previews/dark-20-first-launch.png` and `light-20-first-launch.png`.
   */
  preview?: string;
  /**
   * For a preview taller than the window (the board of screen 6, 1441x2915): the top-left corner of
   * the 1441x901 part to compare with, in preview pixels. Rects are then relative to that part.
   */
  previewOrigin?: readonly [x: number, y: number];
  /** Compare only these areas (e.g. one primitive on a screen of another task). */
  only?: readonly Rect[];
  /** Leave these areas out (content that belongs to later tasks). */
  ignore?: readonly Rect[];
  /** The window content, rendered inside the simulated 1440x900 window. */
  render(): ReactNode;
}

/** Metadata the visual check reads from `window.__stand`. */
export interface StandManifestEntry {
  id: string;
  title: string;
  task: string;
  preview?: string;
  previewOrigin?: readonly [x: number, y: number];
  only?: readonly Rect[];
  ignore?: readonly Rect[];
}

declare global {
  interface Window {
    __stand?: { screens: StandManifestEntry[] };
  }
}
