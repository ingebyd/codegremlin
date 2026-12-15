// «Check for Updates…» of the app menu (POLISH-139): the manual check of «Обновления» (REL-129) from the
// «Code Gremlin» menu, its outcome in a native dialog. The updater and the install path are the ones the
// settings and the badge use; this module only asks and answers. No Electron import: index.ts hands in
// `dialog.showMessageBox` and `Menu`, the tests a fake of each.
import type { MenuItemConstructorOptions, MessageBoxOptions } from "electron";
import type { UpdateErrorCode, UpdateInstallResult, UpdateState } from "../shared/api";
import type { Language } from "../shared/language";
import { rel129En, rel129Ru } from "../renderer/src/i18n/locales/rel129";

const TEXTS = {
  ru: {
    menuItem: "Проверить обновления…",
    upToDate: "У вас установлена последняя версия.",
    available: (version: string) => `Доступна версия ${version}`,
    update: "Обновить",
    close: "Закрыть",
    ok: "OK",
    checkFailed: "Не удалось проверить обновления",
    installFailed: "Не удалось установить обновление",
    notUpdated: (version: string) => `Обновление до версии ${version} не установлено`,
    details: "Подробности:",
    updates: rel129Ru.updates,
  },
  en: {
    menuItem: "Check for Updates…",
    upToDate: "You have the latest version.",
    available: (version: string) => `Version ${version} is available`,
    update: "Update",
    close: "Close",
    ok: "OK",
    checkFailed: "Could not check for updates",
    installFailed: "Could not install the update",
    notUpdated: (version: string) => `The update to version ${version} was not installed`,
    details: "Details:",
    updates: rel129En.updates,
  },
} satisfies Record<Language, unknown>;

export const updateMenuTexts = (lang: Language) => TEXTS[lang];

/** The reason of an error code, in the wording of «Обновления» (`updates.errors.*`). */
export function updateErrorText(lang: Language, code: UpdateErrorCode, detail?: string): string {
  return TEXTS[lang].updates.errors[code].replace("{{version}}", detail ?? "");
}

/** What the old version says once when it is back after an update that failed (Windows, WIN-249). */
export function updateFailureMessage(lang: Language, { code, to, detail }: { code: UpdateErrorCode; to: string; detail?: string }): MessageBoxOptions {
  const t = TEXTS[lang];
  return { type: "warning", message: t.notUpdated(to), detail: `${updateErrorText(lang, code)}${detail ? `\n\n${t.details} ${detail}` : ""}`, buttons: [t.ok], defaultId: 0 };
}

export interface UpdateMenuDeps {
  /** The app's `Updater`; null in a dev run (no updater, as for the settings button). */
  updater: { check(manual: boolean): Promise<UpdateState>; readonly state: UpdateState } | null;
  /** The install path of the badge and the settings button: installs, then relaunches the app. */
  install(version: string): Promise<UpdateInstallResult>;
  /** `dialog.showMessageBox` without a window: a dialog of its own, like «About». */
  showMessageBox(options: MessageBoxOptions): Promise<{ response: number }>;
  /** The UI language, as the renderer picks it. */
  language(): Language;
  /** The app icon for the dialogs. */
  icon?: MessageBoxOptions["icon"];
  log?(line: string): void;
  /** The clock of the updater's `checkedAt` (`Date.now`). */
  now?(): number;
}

/**
 * The click handler of the menu item. While a click is being answered (the check, the download behind it,
 * the dialog, the install) another click does nothing: one check and one dialog at a time.
 */
export function createUpdateMenuAction(deps: UpdateMenuDeps): () => Promise<void> {
  let busy = false;
  const box = (options: Omit<MessageBoxOptions, "icon">) => deps.showMessageBox({ ...options, icon: deps.icon });
  const info = async (message: string, detail?: string) => {
    const t = TEXTS[deps.language()];
    await box({ type: "info", message, detail, buttons: [t.ok], defaultId: 0 });
  };

  const run = async () => {
    if (!deps.updater) {
      // A dev run: the same answer as the settings show in dev.
      await info(TEXTS[deps.language()].updates.dev);
      return;
    }
    // A check already running (at launch or on the timer) is a quiet one: `check(true)` joins it, and its
    // network error or API limit would come back as the last `idle`. Once it ends, a manual check of our own.
    // A quiet failure is told apart by `checkedAt`: the last good check's, older than this click. An error, an
    // update or a fresh `idle` is the joined check's real answer and is shown as it is.
    const clickedAt = (deps.now ?? Date.now)();
    const joined = deps.updater.state.state === "checking" || deps.updater.state.state === "downloading";
    let state = await deps.updater.check(true);
    if (joined && state.state === "idle" && (state.checkedAt ?? -Infinity) < clickedAt) state = await deps.updater.check(true);
    const t = TEXTS[deps.language()];
    switch (state.state) {
      case "idle":
        await info(t.upToDate);
        return;
      case "error":
        await info(t.checkFailed, updateErrorText(deps.language(), state.code, state.detail));
        return;
      case "ready": {
        const { response } = await box({
          type: "info",
          message: t.available(state.version),
          buttons: [t.update, t.close],
          defaultId: 0,
          cancelId: 1,
        });
        if (response !== 0) return;
        const result = await deps.install(state.version);
        // On success the app is restarting.
        if (!result.ok) {
          const lang = deps.language();
          await info(TEXTS[lang].installFailed, updateErrorText(lang, result.code, result.detail));
        }
        return;
      }
      default:
        // `installing` (an install is under way, it restarts the app) or `disabled`: nothing to ask.
        return;
    }
  };

  return async () => {
    if (busy) return;
    busy = true;
    try {
      await run();
    } catch (err) {
      deps.log?.(`update menu check failed: ${String(err)}`);
    } finally {
      busy = false;
    }
  };
}

/**
 * The app menu: the «Code Gremlin» menu of macOS with «Check for Updates…» right after «About», then the
 * standard File, Edit, View and Window menus Electron's default menu has.
 */
export function appMenuTemplate(appName: string, lang: Language, onCheckUpdates: () => void): MenuItemConstructorOptions[] {
  return [
    {
      label: appName,
      submenu: [
        { role: "about" },
        { label: TEXTS[lang].menuItem, click: () => onCheckUpdates() },
        { type: "separator" },
        { role: "services" },
        { type: "separator" },
        { role: "hide" },
        { role: "hideOthers" },
        { role: "unhide" },
        { type: "separator" },
        { role: "quit" },
      ],
    },
    { role: "fileMenu" },
    { role: "editMenu" },
    { role: "viewMenu" },
    { role: "windowMenu" },
  ];
}
