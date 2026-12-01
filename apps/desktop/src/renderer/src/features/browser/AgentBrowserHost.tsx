// The window's side of the agent's browser tools (BRW-157): this window runs the daemon's browser actions in its
// built-in browser (`window.agent.browser.act`, BRW-156) and answers them. When the agent opens a page in the session
// the window shows, the right panel opens on «Браузер», so the user sees it; another session's navigation does not
// take the panel away from what the user looks at (its line in the transcript still opens the tab).
import { useEffect } from "react";
import { useDaemonClient } from "@code-gremlin/client/react";
import type { BrowserActionRequest as AppRequest } from "../../../../shared/api";
import { getOpenSessionId } from "@/app/openSession";
import { panelActions } from "@/features/right-panel/panelStore";

export function AgentBrowserHost() {
  const client = useDaemonClient();
  useEffect(() => {
    const api = window.agent?.browser;
    if (!api?.act) return;
    client.setBrowserHost(async (request, sessionId) => {
      if (request.action === "navigate" && sessionId === getOpenSessionId()) panelActions.showBrowser();
      // The daemon's request has the shape main checks again (`runBrowserAction`); main never rejects.
      return await api.act(request as AppRequest);
    }, (id) => api.cancel?.(id));
    return () => client.setBrowserHost(null);
  }, [client]);
  return null;
}
