// The app's own updates in the window (REL-129): main's updater state (`window.agent.updates`) and the
// «Проверять автоматически» choice, kept in the window's prefs with the rest (on by default). Without
// `window.agent` (the stand, a browser) the updater is `disabled`.
import { create } from "zustand";
import type { UpdateState } from "../../../../shared/api";
import { settingsActions } from "@/features/settings/settingsStore";

export const useUpdateStore = create<{ update: UpdateState; auto: boolean }>(() => ({ update: { state: "disabled" }, auto: true }));

const setUpdate = (update: UpdateState) => useUpdateStore.setState({ update });

/** The badge's props for `Sidebar` while an update is downloaded (the connected window and the one without a daemon). */
export function useUpdateBadge(): { version: string; onInstall(): void } | undefined {
  const update = useUpdateStore((x) => x.update);
  return update.state === "ready" ? { version: update.version, onInstall: () => void updateActions.install(update.version) } : undefined;
}

/**
 * The app's version for the «Настройки» row (POLISH-138): the one «Обновления» in «Общие» shows
 * (`window.agent.appVersion`, main's `app.getVersion()`); a dev run (Vite's dev server) is marked. Absent without
 * `window.agent` (the stand, a browser) or while main did not hand it over.
 */
export function useAppVersion(): { version: string; dev: boolean } | undefined {
  const version = window.agent?.appVersion;
  return version ? { version, dev: import.meta.env.DEV } : undefined;
}

export const updateActions = {
  /** The remembered choice (prefs load); absent is on. */
  loadAuto(auto: boolean | undefined) {
    useUpdateStore.setState({ auto: auto !== false });
  },
  setAuto(auto: boolean) {
    useUpdateStore.setState({ auto });
    window.agent?.prefs.save({ autoUpdate: auto });
  },
  check() {
    void window.agent?.updates.check().then(setUpdate, () => {});
  },
  /**
   * The badge and «Обновить и перезапустить»: main replaces the app and restarts it. When it cannot, the
   * reason is in «Обновления» of «Общие», which opens.
   */
  async install(version: string) {
    const result = await window.agent?.updates.install(version).catch(() => null);
    if (result && !result.ok) settingsActions.open("general");
  },
  /** Follows main's state from now on. Returns the unsubscribe. */
  follow(): () => void {
    const updates = window.agent?.updates;
    if (!updates) return () => {};
    const off = updates.onState(setUpdate);
    void updates.state().then(setUpdate, () => {});
    return off;
  },
};
