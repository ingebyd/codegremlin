// Whether the window shows the settings (CONN-039, DESIGN-SPEC 11.2) and which section. Opening the
// settings keeps the open session (app/openSession.ts): «Назад к сессиям» and esc return to it.
import { create } from "zustand";

export const SETTINGS_SECTIONS = ["general", "connections", "profiles", "autoRules", "mcp", "connectors", "compaction", "memory", "web", "notifications"] as const;
export type SettingsSection = (typeof SETTINGS_SECTIONS)[number];

/** The model «Профили моделей» shows (CONN-040); without `modelId` the connection's first one. */
export interface ProfileTarget {
  connectionId: string;
  modelId?: string;
}

interface SettingsState {
  open: boolean;
  section: SettingsSection;
  /** Null: the section picks (the default main model, else the first model it lists). */
  profile: ProfileTarget | null;
}

export const useSettingsStore = create<SettingsState>(() => ({ open: false, section: "connections", profile: null }));

export const settingsActions = {
  /** Opens the settings, on `section` when given, else where they were left. */
  open(section?: SettingsSection) {
    useSettingsStore.setState((s) => ({ open: true, section: section ?? s.section }));
  },
  close() {
    useSettingsStore.setState({ open: false });
  },
  select(section: SettingsSection) {
    useSettingsStore.setState({ section });
  },
  /** «Профили моделей» on a model («Профиль модели» of a connection). */
  openProfile(profile: ProfileTarget) {
    useSettingsStore.setState({ open: true, section: "profiles", profile });
  },
  /** The connection or model picked in «Профили моделей». */
  setProfile(profile: ProfileTarget) {
    useSettingsStore.setState({ profile });
  },
};
