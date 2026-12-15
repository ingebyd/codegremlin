// «Общие» and «Уведомления» (CONN-039, the orchestrator's decision): «Язык» is a switch (POLISH-075:
// «Системный» by default, applied at once), so is «Тема» (POLISH-116: «Как в системе» by default);
// notifications are on, shown as a read-only row. «Обновления» (REL-129) is a block of «Общие».
import { useSyncExternalStore } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { LANGUAGE_CHOICES, type Language, type LanguageChoice } from "../../../../shared/language";
import { THEME_CHOICES, type ThemeChoice } from "../../../../shared/theme";
import { systemLanguage } from "@/i18n";
import { languageActions, useLanguageStore } from "@/i18n/languageStore";
import { Dropdown } from "./Dropdown";
import { themeActions, useThemeStore } from "./themeStore";
import { Button, Toggle } from "@/ui";
import type { UpdateState } from "../../../../shared/api";
import { updateActions, useUpdateStore } from "@/features/updates/updateStore";
import { SettingsBlock, SettingsPage, SettingsRow, TextValue } from "./SettingsRows";
import rs from "./SettingsRows.module.css";

const rowActions = rs.actions;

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
  /** «Обновления» (REL-129); absent: only the «Версия» row, as before. */
  updates?: Omit<UpdatesBlockProps, "version">;
}

export interface UpdatesBlockProps {
  version?: string;
  update: UpdateState;
  /** «Проверять автоматически». */
  auto: boolean;
  onAuto(on: boolean): void;
  onCheck(): void;
  onInstall(): void;
}

/** The text of the «Состояние» row. */
export function updateStatusText(t: TFunction, u: UpdateState): string {
  switch (u.state) {
    case "disabled":
      return t(u.reason === "system" ? "updates.system" : "updates.dev");
    case "idle":
      if (u.checkedAt === undefined) return t("updates.states.never");
      return u.latest ? t("updates.states.idleLatest", { version: u.latest }) : t("updates.states.idle");
    case "checking":
      return t("updates.states.checking");
    case "downloading":
      return u.total > 0
        ? t("updates.states.downloadingPercent", { version: u.version, percent: Math.min(100, Math.floor((u.received / u.total) * 100)) })
        : t("updates.states.downloading", { version: u.version });
    case "ready":
      return t("updates.states.ready", { version: u.version });
    case "installing":
      return t("updates.states.installing", { version: u.version });
    case "error":
      return t(`updates.errors.${u.code}`, { version: u.detail ?? "" });
  }
}

/**
 * «Обновления» of «Общие» (REL-129): the version, the updater's state, «Проверить обновления» and «Проверять
 * автоматически». A dev run says that updates are off there and shows no controls.
 */
export function UpdatesBlock({ version, update, auto, onAuto, onCheck, onInstall }: UpdatesBlockProps) {
  const { t } = useTranslation();
  const disabled = update.state === "disabled";
  const busy = update.state === "checking" || update.state === "downloading" || update.state === "installing";
  return (
    <SettingsBlock title={t("updates.title")} id="updates">
      {version && (
        <SettingsRow label={t("updates.version")}>
          <TextValue>{version}</TextValue>
        </SettingsRow>
      )}
      <SettingsRow label={t("updates.status")}>
        <span data-update-status={update.state}>
          <TextValue>{updateStatusText(t, update)}</TextValue>
        </span>
      </SettingsRow>
      {!disabled && (
        <>
          <SettingsRow label={t("updates.auto")} hint={t("updates.autoHint")}>
            <Toggle checked={auto} onChange={onAuto} label={t("updates.auto")} />
          </SettingsRow>
          <div className={rowActions}>
            <Button size="sm" disabled={busy} onClick={onCheck}>
              {t("updates.check")}
            </Button>
            {update.state === "ready" && (
              <Button size="sm" variant="primary" onClick={onInstall}>
                {t("updates.install")}
              </Button>
            )}
          </div>
        </>
      )}
    </SettingsBlock>
  );
}

export function GeneralSection({ version, language, systemLanguage, onLanguage, theme = "system", onTheme, updates }: GeneralSectionProps) {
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
        {version && !updates && (
          <SettingsRow label={t("settingsGeneral.version")}>
            <TextValue>{version}</TextValue>
          </SettingsRow>
        )}
      </SettingsBlock>
      {updates && <UpdatesBlock version={version} {...updates} />}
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
  const update = useUpdateStore((x) => x.update);
  const auto = useUpdateStore((x) => x.auto);
  return (
    <GeneralSection
      version={version}
      language={choice}
      systemLanguage={system}
      onLanguage={languageActions.set}
      theme={theme}
      onTheme={themeActions.set}
      updates={{ update, auto, onAuto: updateActions.setAuto, onCheck: updateActions.check, onInstall: () => update.state === "ready" && void updateActions.install(update.version) }}
    />
  );
}
