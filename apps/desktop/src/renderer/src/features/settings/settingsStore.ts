// Whether the window shows the settings (CONN-039, DESIGN-SPEC 11.2) and which section. Opening the
// settings keeps the open session (app/openSession.ts): «Назад к сессиям» and esc return to it.
import type { ConnectionType } from "@code-gremlin/client";
import { create } from "zustand";

export const SETTINGS_SECTIONS = ["general", "connections", "profiles", "autoRules", "mcp", "connectors", "compaction", "memory", "web", "images", "cli", "notifications"] as const;
export type SettingsSection = (typeof SETTINGS_SECTIONS)[number];

/** The model «Профили моделей» shows (CONN-040); without `modelId` the connection's first one. */
export interface ProfileTarget {
  connectionId: string;
  modelId?: string;
}

/** A new connection's form opened with a found server's type and address (CONN-169: oMLX that wants a key). */
export interface ConnectionDraft {
  type: ConnectionType;
  url: string;
}

interface SettingsState {
  open: boolean;
  section: SettingsSection;
  /** Null: the section picks (the default main model, else the first model it lists). */
  profile: ProfileTarget | null;
  /** «Подключения» opens a new connection's form with these; taken (and cleared) by the section. */
  draft: ConnectionDraft | null;
}

export const useSettingsStore = create<SettingsState>(() => ({ open: false, section: "connections", profile: null, draft: null }));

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
  /** «Подключения» with a new connection's form that has `draft`'s type and address (the user types the key). */
  openNewConnection(draft: ConnectionDraft) {
    useSettingsStore.setState({ open: true, section: "connections", draft });
  },
  /** The section took the draft into its form. */
  clearDraft() {
    useSettingsStore.setState({ draft: null });
  },
  /** The connection or model picked in «Профили моделей». */
  setProfile(profile: ProfileTarget) {
    useSettingsStore.setState({ profile });
  },
};
