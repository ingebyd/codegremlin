// «По умолчанию для новых сессий» (CONN-039, decision of the orchestrator): the main model and the
// chips' model live in the window's prefs (userData), not in the daemon; the new session form starts
// with them. The permission mode is the daemon's (`permissions.setDefaultMode`).
import { create } from "zustand";
import type { DefaultsPrefs, ModelRefPrefs } from "../../../../../shared/api";

export type ModelRef = ModelRefPrefs;

export const useDefaultsStore = create<DefaultsPrefs>(() => ({}));

export const defaultsActions = {
  load(prefs: DefaultsPrefs | undefined) {
    useDefaultsStore.setState({ model: prefs?.model, chipModel: prefs?.chipModel }, true);
  },
  /** `null` forgets the choice. */
  set(which: "model" | "chipModel", ref: ModelRef | null) {
    const next: DefaultsPrefs = { ...useDefaultsStore.getState() };
    if (ref) next[which] = ref;
    else delete next[which];
    useDefaultsStore.setState(next, true);
    window.agent?.prefs.save({ defaults: next });
  },
};
