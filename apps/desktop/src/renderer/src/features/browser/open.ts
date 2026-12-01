// Opens an address in the «Браузер» tab from the app's own UI (BRW-158): a dev server's URL from its transcript line.
// Main finds a web tab already on that address (selected and loaded again: the agent may have changed the project) or
// opens a new one; the page's store may not know the tabs yet. Only http(s) (`webUrl`), and main checks it again.
import { panelActions } from "@/features/right-panel/panelStore";
import { webUrl } from "../../../../shared/webUrl";

/** True when the address went to the browser (the panel then shows «Браузер»). */
export function openInBrowserTab(url: string): boolean {
  const api = window.agent?.browser;
  const href = webUrl(url);
  if (!api || !href) return false;
  if (api.open) api.open(href);
  else api.newTab(href);
  panelActions.showBrowser();
  return true;
}
