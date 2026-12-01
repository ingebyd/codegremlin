// The tabs of the built-in browser (BRW-154) as main reports them: one browser per app window, so one store for the
// page, fed from the first time the «Браузер» tab shows (main then opens a tab on the last address).
import { create } from "zustand";
import type { BrowserState } from "../../../../shared/api";

interface BrowserStore {
  state: BrowserState;
  /** Main answered at least once. */
  loaded: boolean;
}

const EMPTY: BrowserState = { tabs: [], activeId: null };

export const useBrowserStore = create<BrowserStore>(() => ({ state: EMPTY, loaded: false }));

let unsubscribe: (() => void) | null = null;

/** Whether this window has the built-in browser (Electron main): not in a plain browser. */
export const browserAvailable = () => !!window.agent?.browser;

/** Subscribes to main's state once and asks for it (the first ask opens the first tab). */
export function startBrowser(): void {
  const api = window.agent?.browser;
  if (!api || unsubscribe) return;
  unsubscribe = api.onState((state) => useBrowserStore.setState({ state, loaded: true }));
  api.state().then(
    (state) => useBrowserStore.setState({ state, loaded: true }),
    () => useBrowserStore.setState({ loaded: true }),
  );
}

/** Tests: forgets the subscription and the tabs. */
export function resetBrowserStore(): void {
  unsubscribe?.();
  unsubscribe = null;
  useBrowserStore.setState({ state: EMPTY, loaded: false });
}
