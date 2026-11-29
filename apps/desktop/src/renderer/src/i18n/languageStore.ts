// «Язык» in settings (POLISH-075): `system` (the default) follows macOS, `ru` and `en` are fixed. The
// choice lives in the window's prefs (userData), applies at once and comes back after a restart.
import { useEffect } from "react";
import type { i18n as I18n } from "i18next";
import { create } from "zustand";
import { resolveLanguage, type Language, type LanguageChoice } from "../../../shared/language";

interface LanguageState {
  choice: LanguageChoice;
  /** The system's preferred languages from main (the notifications' source); null outside Electron. */
  system: readonly string[] | null;
}

export const useLanguageStore = create<LanguageState>(() => ({ choice: "system", system: null }));

/**
 * The system's locales: main's `app.getPreferredSystemLanguages()` in the app, even an empty list (then
 * the window falls back to English, as main's notifications do); `navigator.languages` only without the
 * preload (the stand in a browser), as Chromium puts the app locale first there.
 */
export function systemLocales(): readonly string[] {
  const system = useLanguageStore.getState().system ?? window.agent?.systemLanguages;
  if (system) return system;
  if (typeof navigator === "undefined") return [];
  return navigator.languages?.length ? navigator.languages : [navigator.language];
}

/** The language the UI shows now. */
export const currentLanguage = (): Language => resolveLanguage(useLanguageStore.getState().choice, systemLocales());

export const languageActions = {
  /** The remembered choice (prefs load); absent is `system`. */
  load(choice: LanguageChoice | undefined) {
    useLanguageStore.setState({ choice: choice ?? "system" });
  },
  set(choice: LanguageChoice) {
    useLanguageStore.setState({ choice });
    window.agent?.prefs.save({ language: choice });
  },
  /** The system's languages changed in macOS (main says so). */
  setSystem(languages: readonly string[]) {
    useLanguageStore.setState({ system: languages });
  },
};

/** Keeps `i18n` and `<html lang>` on the chosen language, and on the system's while it is `system`. */
export function useLanguageSync(i18n: I18n) {
  useEffect(() => {
    const apply = () => {
      const lng = currentLanguage();
      if (i18n.language !== lng) void i18n.changeLanguage(lng);
      document.documentElement.lang = lng;
    };
    apply();
    const unsubscribe = useLanguageStore.subscribe(apply);
    const stopSystem = window.agent?.onSystemLanguages?.(languageActions.setSystem);
    return () => {
      unsubscribe();
      stopSystem?.();
    };
  }, [i18n]);
}
