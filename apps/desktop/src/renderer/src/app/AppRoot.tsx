// The app root (GUI-012): asks the preload for the daemon, connects the client and renders the
// window. Until the daemon is ready the window is the shell; a daemon that failed to start shows the
// «Нет связи с демоном» strip with the reason (GUI-015).
import { useEffect, useState } from "react";
import { DaemonProvider } from "@code-gremlin/client/react";
import { loadDrafts, startDraftSaving } from "@/features/composer/draft";
import { panelActions } from "@/features/right-panel/panelStore";
import { defaultsActions } from "@/features/settings/defaults/defaultsStore";
import { themeActions } from "@/features/settings/themeStore";
import { useSidebarStore } from "@/features/sidebar/sidebarStore";
import { updateActions } from "@/features/updates/updateStore";
import { languageActions } from "@/i18n/languageStore";
import type { UiPrefs } from "../../../shared/api";
import { followDaemonUpgrade, loadDaemonStatus, useDaemonStatus } from "./daemonStatus";
import { ConnectedMainWindow, MainWindow } from "./MainWindow";
import { useOpenSessionStore } from "./openSession";

/** Puts the remembered window state (last open session, project order and collapsed projects, sidebar mode, right panel, drafts, language, theme, automatic update checks) into the stores. */
function applyPrefs(prefs: UiPrefs) {
  if (prefs.lastSessionId) useOpenSessionStore.setState({ openSessionId: prefs.lastSessionId });
  if (prefs.projectOrder) useSidebarStore.setState({ projectOrder: prefs.projectOrder });
  if (prefs.collapsedProjects) useSidebarStore.setState({ collapsedProjects: prefs.collapsedProjects });
  if (prefs.sidebarMode) useSidebarStore.setState({ mode: prefs.sidebarMode });
  panelActions.load(prefs.rightPanel);
  loadDrafts(prefs.drafts);
  defaultsActions.load(prefs.defaults);
  languageActions.load(prefs.language);
  themeActions.load(prefs.theme);
  updateActions.loadAuto(prefs.autoUpdate);
}

export function AppRoot() {
  const status = useDaemonStatus();
  const [prefsLoaded, setPrefsLoaded] = useState(false);
  useEffect(() => {
    let live = true;
    let stopSaving: (() => void) | undefined;
    void loadDaemonStatus();
    const stopUpgrade = followDaemonUpgrade();
    const stopUpdates = updateActions.follow();
    void (window.agent?.prefs.load() ?? Promise.resolve({}))
      .then((p) => {
        if (!live) return;
        applyPrefs(p);
        // Drafts are saved only once the remembered ones are in the stores: after a failed load the
        // empty stores would overwrite the saved drafts of every session.
        stopSaving = startDraftSaving();
      })
      .catch(() => {})
      .finally(() => live && setPrefsLoaded(true));
    return () => {
      stopUpgrade();
      live = false;
      stopSaving?.();
      stopUpdates();
    };
  }, []);
  if (!prefsLoaded) return <MainWindow />;
  if (status.state !== "ready") return <MainWindow failure={status.state === "failed" ? status : undefined} />;
  const { port, token } = status.connection;
  return (
    <DaemonProvider port={port} token={token}>
      <ConnectedMainWindow />
    </DaemonProvider>
  );
}
