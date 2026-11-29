// «Тема» in settings (POLISH-116): `system` (the default) follows macOS, `light` and `dark` are fixed.
// The choice lives in the window's prefs (userData); main applies it to `nativeTheme.themeSource`, so the
// whole window switches at once through `prefers-color-scheme`, and comes back after a restart.
import { create } from "zustand";
import type { ThemeChoice } from "../../../../shared/theme";

export const useThemeStore = create<{ choice: ThemeChoice }>(() => ({ choice: "system" }));

export const themeActions = {
  /** The remembered choice (prefs load); absent is `system`. */
  load(choice: ThemeChoice | undefined) {
    useThemeStore.setState({ choice: choice ?? "system" });
  },
  set(choice: ThemeChoice) {
    useThemeStore.setState({ choice });
    window.agent?.prefs.save({ theme: choice });
  },
};
