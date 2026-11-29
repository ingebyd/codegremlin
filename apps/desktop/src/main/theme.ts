// «Тема» (POLISH-116): main puts the saved choice into `nativeTheme.themeSource`. Chromium then
// reports it as `prefers-color-scheme`, so the CSS, the code colors and the terminal (which listens
// to that media query) follow it without a reload.
import type { ThemeChoice } from "../shared/theme";

/** The part of Electron's `nativeTheme` this needs. */
export interface ThemeTarget {
  themeSource: "system" | "light" | "dark";
}

/** Applies a choice; absent is `system`. Only sets the source when it changes. */
export function applyTheme(target: ThemeTarget, choice: ThemeChoice | undefined): void {
  const source = choice ?? "system";
  if (target.themeSource !== source) target.themeSource = source;
}
