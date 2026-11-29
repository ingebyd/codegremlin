// «Общие» and «Уведомления» (CONN-039, the orchestrator's decision): «Язык» is a switch (POLISH-075:
// «Системный» by default, applied at once), so is «Тема» (POLISH-116: «Как в системе» by default);
// notifications are on, shown as a read-only row.
import { useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { LANGUAGE_CHOICES, type Language, type LanguageChoice } from "../../../../shared/language";
import { THEME_CHOICES, type ThemeChoice } from "../../../../shared/theme";
import { systemLanguage } from "@/i18n";
import { languageActions, useLanguageStore } from "@/i18n/languageStore";
import { Dropdown } from "./Dropdown";
import { themeActions, useThemeStore } from "./themeStore";
import { SettingsBlock, SettingsPage, SettingsRow, TextValue } from "./SettingsRows";

const darkQuery = () => (typeof window !== "undefined" && window.matchMedia ? window.matchMedia("(prefers-color-scheme: dark)") : null);
function subscribeTheme(cb: () => void) {
  const q = darkQuery();
  q?.addEventListener("change", cb);
  return () => q?.removeEventListener("change", cb);
}
const isDark = () => darkQuery()?.matches ?? false;

export interface GeneralSectionProps {
  version?: string;
  /** «Язык»: `system` follows macOS. */
  language: LanguageChoice;
  /** The language `system` stands for now. */
  systemLanguage: Language;
  onLanguage(choice: LanguageChoice): void;
  /** «Тема»: `system` follows macOS (POLISH-116). Absent: `system`. */
  theme?: ThemeChoice;
  onTheme?(choice: ThemeChoice): void;
}

export function GeneralSection({ version, language, systemLanguage, onLanguage, theme = "system", onTheme }: GeneralSectionProps) {
  const { t } = useTranslation();
  const dark = useSyncExternalStore(subscribeTheme, isDark);
  const themeLabel = (c: ThemeChoice) => t(`settingsGeneral.themes.${c}`);
  const label = (c: LanguageChoice) => (c === "system" ? t("settingsGeneral.languageSystem") : t(`settingsGeneral.languages.${c}`));
  return (
    <SettingsPage title={t("settings.sections.general")}>
      <SettingsBlock>
        <SettingsRow label={t("settingsGeneral.language")} hint={t("settingsGeneral.languageHint")}>
          <Dropdown
            label={t("settingsGeneral.language")}
            items={LANGUAGE_CHOICES.map((c) => ({ id: c, label: label(c), checked: c === language }))}
            selected={language}
            menuWidth={200}
            onSelect={(id) => onLanguage(id as LanguageChoice)}
          >
            <TextValue>
              {language === "system"
                ? t("settingsGeneral.languageSystemValue", { value: t(`settingsGeneral.languages.${systemLanguage}`) })
                : label(language)}
            </TextValue>
          </Dropdown>
        </SettingsRow>
        <SettingsRow label={t("settingsGeneral.theme")} hint={t("settingsGeneral.themeHint")}>
          <Dropdown
            label={t("settingsGeneral.theme")}
            items={THEME_CHOICES.map((c) => ({ id: c, label: themeLabel(c), checked: c === theme }))}
            selected={theme}
            menuWidth={200}
            onSelect={(id) => onTheme?.(id as ThemeChoice)}
          >
            <TextValue>
              {/* Under `system` the media query is the system's own theme. */}
              {theme === "system" ? t("settingsGeneral.themeSystemValue", { value: themeLabel(dark ? "dark" : "light") }) : themeLabel(theme)}
            </TextValue>
          </Dropdown>
        </SettingsRow>
        {version && (
          <SettingsRow label={t("settingsGeneral.version")}>
            <TextValue>{version}</TextValue>
          </SettingsRow>
        )}
      </SettingsBlock>
    </SettingsPage>
  );
}

export function NotificationsSection() {
  const { t } = useTranslation();
  return (
    <SettingsPage title={t("settings.sections.notifications")}>
      <SettingsBlock>
        <SettingsRow label={t("settingsNotifications.macos")} hint={t("settingsNotifications.hint")}>
          <TextValue>{t("settingsNotifications.when")}</TextValue>
        </SettingsRow>
      </SettingsBlock>
    </SettingsPage>
  );
}

/** «Общие» wired to the language and theme choices of the window's prefs. */
export function ConnectedGeneralSection({ version }: { version?: string }) {
  const choice = useLanguageStore((x) => x.choice);
  // Re-read when main reports new system languages.
  useLanguageStore((x) => x.system);
  const system = systemLanguage();
  const theme = useThemeStore((x) => x.choice);
  return <GeneralSection version={version} language={choice} systemLanguage={system} onLanguage={languageActions.set} theme={theme} onTheme={themeActions.set} />;
}
