// i18n setup (SPEC 8.1): i18next with ru and en, the system's language or the one set in settings
// (POLISH-075), Russian plural forms through Intl.PluralRules, numbers and dates through Intl for the
// active language.
import i18next, { type i18n as I18n } from "i18next";
import { initReactI18next } from "react-i18next";
import { en } from "./locales/en";
import { ru, type Dictionary } from "./locales/ru";
import { LANGUAGES, pickLanguage, type Language } from "../../../shared/language";
import { systemLocales } from "./languageStore";

export { LANGUAGES, pickLanguage, type Language };

declare module "i18next" {
  interface CustomTypeOptions {
    defaultNS: "translation";
    resources: { translation: Dictionary };
  }
}

/** Creates an initialized i18next instance. Separate instances keep tests independent. */
export function createI18n(lng: Language): I18n {
  const instance = i18next.createInstance();
  void instance.use(initReactI18next).init({
    lng,
    fallbackLng: "en",
    supportedLngs: [...LANGUAGES],
    resources: { ru: { translation: ru }, en: { translation: en } },
    interpolation: { escapeValue: false },
    initAsync: false,
    returnNull: false,
  });
  return instance;
}

export function systemLanguage(): Language {
  return pickLanguage(systemLocales());
}
