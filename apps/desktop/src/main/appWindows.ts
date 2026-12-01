// The app's own windows, apart from hidden helpers (DES-145: the export's hidden window). Whatever looks for "the app
// window" (a second launch, the Dock, a notification's click, messages to the pages) takes it from here, so a hidden
// helper is never shown, focused or taken for the UI.
import { BrowserWindow } from "electron";

const helpers = new WeakSet<BrowserWindow>();

/** Marks a hidden helper window: `appWindows` leaves it out. */
export function markHelperWindow(win: BrowserWindow): void {
  helpers.add(win);
}

/** The app's windows, without hidden helpers. */
export function appWindows(): BrowserWindow[] {
  return BrowserWindow.getAllWindows().filter((w) => !helpers.has(w));
}
