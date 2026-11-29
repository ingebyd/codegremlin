import { useMemo, useSyncExternalStore } from "react";
import { I18nextProvider } from "react-i18next";
import { createI18n } from "@/i18n";
import { currentLanguage, languageActions, useLanguageSync } from "@/i18n/languageStore";
import { Stand } from "@/stand/Stand";
import { AppRoot } from "./AppRoot";

function subscribeHash(cb: () => void) {
  window.addEventListener("hashchange", cb);
  return () => window.removeEventListener("hashchange", cb);
}

/** `#/stand...` opens the stand (gallery and visual check), anything else the app. */
export function App() {
  const hash = useSyncExternalStore(subscribeHash, () => window.location.hash);
  const i18n = useMemo(() => {
    // The saved choice comes with the preload (POLISH-076): the shell is not drawn in the system's language
    // first and switched once the prefs load.
    if (window.agent?.languageChoice) languageActions.load(window.agent.languageChoice);
    return createI18n(currentLanguage());
  }, []);
  useLanguageSync(i18n);
  if (hash.startsWith("#/stand")) return <Stand path={hash.slice("#/stand".length)} />;
  return (
    <I18nextProvider i18n={i18n}>
      <AppRoot />
    </I18nextProvider>
  );
}
