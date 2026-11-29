// UI languages (SPEC 8.1), shared by the renderer's i18n and main's notification texts (CHIP-029).

export const LANGUAGES = ["ru", "en"] as const;
export type Language = (typeof LANGUAGES)[number];

/** `ru` for any Russian locale (`ru`, `ru-RU`), else English. */
export function pickLanguage(locales: readonly string[]): Language {
  for (const l of locales) {
    const base = l.toLowerCase().split(/[-_]/)[0];
    if (base === "ru" || base === "en") return base;
  }
  return "en";
}

/** The «Язык» setting (POLISH-075): the system's language, or one picked in settings. */
export const LANGUAGE_CHOICES = ["system", ...LANGUAGES] as const;
export type LanguageChoice = (typeof LANGUAGE_CHOICES)[number];

export const isLanguageChoice = (x: unknown): x is LanguageChoice => typeof x === "string" && (LANGUAGE_CHOICES as readonly string[]).includes(x);

/** The language the UI shows for a choice; `system` (or none) picks from the system's locales. */
export function resolveLanguage(choice: LanguageChoice | undefined, systemLocales: readonly string[]): Language {
  return choice && choice !== "system" ? choice : pickLanguage(systemLocales);
}
