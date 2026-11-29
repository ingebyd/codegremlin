// The «Тема» setting (POLISH-116): follow macOS, or a fixed light or dark theme. Main applies it with
// `nativeTheme.themeSource`, so every `prefers-color-scheme` style and the terminal follow it.

export const THEME_CHOICES = ["system", "light", "dark"] as const;
export type ThemeChoice = (typeof THEME_CHOICES)[number];

export const isThemeChoice = (x: unknown): x is ThemeChoice => typeof x === "string" && (THEME_CHOICES as readonly string[]).includes(x);
