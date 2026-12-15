// Preload (sandboxed, contextIsolation on, nodeIntegration off): exposes only `window.agent`, to the app page alone.
// It runs in every frame of the app window (`nodeIntegrationInSubFrames`, DES-147): a subframe is the HTML preview or a
// document nested in it, which gets no API, only the guard that takes WebRTC away before its scripts run.
import { contextBridge, ipcRenderer } from "electron";
import { APP_VERSION_ARG, HOME_DIR_ARG, IPC, type AgentApi, type BrowserActionResult, type BrowserState, type DaemonStatus, type DaemonUpgradePhase, type HtmlExportResult, type HtmlSnapshotResult, type HtmlPreviewRead, type HtmlPreviewStat, type ImageCopyResult, type TerminalOpenResult, type UiPrefs, type UpdateInstallResult, type UpdateState, type CliCommandResult, type CliCommandState } from "../shared/api";
import { isLanguageChoice, type LanguageChoice } from "../shared/language";
import { languageFeed } from "./languageFeed";
import { BLOCKED_GLOBALS, previewFrameGuard } from "../shared/previewFrameGuard";

// The app page is the window's main frame; anything else (or a process that cannot tell) is a page of the preview.
if ((process as { isMainFrame?: boolean }).isMainFrame === true) exposeAgentApi();
else contextBridge.executeInMainWorld({ func: previewFrameGuard, args: [[...BLOCKED_GLOBALS]] });

function exposeAgentApi(): void {
  const homeArg = process.argv.find((a) => a.startsWith(HOME_DIR_ARG));
  const versionArg = process.argv.find((a) => a.startsWith(APP_VERSION_ARG));

  const stringList = (x: unknown): string[] => (Array.isArray(x) ? x.filter((l): l is string => typeof l === "string") : []);
  /**
   * Asked on every load (a reload too), synchronously, so the first render is already in the right language:
   * the system's languages and the «Язык» choice saved in the prefs.
   */
  function currentLanguages(): { system: string[]; choice: LanguageChoice } {
    try {
      const r = ipcRenderer.sendSync(IPC.languageGet) as { system?: unknown; choice?: unknown } | null;
      return { system: stringList(r?.system), choice: isLanguageChoice(r?.choice) ? r.choice : "system" };
    } catch {
      return { system: [], choice: "system" };
    }
  }
  const languages = currentLanguages();
  // Changes of the system's languages: listened to from here on, so one that comes while the page loads is kept.
  const systemFeed = languageFeed(
    (onChange) => ipcRenderer.on(IPC.systemLanguages, (_e: unknown, list: unknown) => onChange(stringList(list))),
    () => languages.system,
  );

  const api: AgentApi = {
    daemon: () => ipcRenderer.invoke(IPC.daemonStatus) as Promise<DaemonStatus>,
    restartDaemon: () => ipcRenderer.invoke(IPC.daemonRestart) as Promise<DaemonStatus>,
    rediscoverDaemon: () => ipcRenderer.invoke(IPC.daemonRediscover) as Promise<DaemonStatus>,
    daemonUpgradePhase: () => ipcRenderer.invoke(IPC.daemonUpgradePhase) as Promise<DaemonUpgradePhase>,
    onDaemonUpgrade: (listener) => {
      const handler = (_e: unknown, phase: unknown, status: unknown) => {
        if (phase === null || phase === "waiting" || phase === "restarting") listener(phase, (status ?? undefined) as DaemonStatus | undefined);
      };
      ipcRenderer.on(IPC.daemonUpgradeChanged, handler);
      return () => ipcRenderer.removeListener(IPC.daemonUpgradeChanged, handler);
    },
    platform: process.platform === "win32" ? "windows" : "macos",
    homeDir: homeArg ? homeArg.slice(HOME_DIR_ARG.length) : "",
    appVersion: versionArg ? versionArg.slice(APP_VERSION_ARG.length) : "",
    systemLanguages: systemFeed.initial,
    languageChoice: languages.choice,
    onSystemLanguages: (listener) => systemFeed.subscribe(listener),
    reveal: (path: string) => ipcRenderer.send(IPC.reveal, path),
    openFile: (path: string) => ipcRenderer.send(IPC.openFile, path),
    openUrl: (url: string) => ipcRenderer.send(IPC.openUrl, url),
    copyImage: (mimeType, data) => ipcRenderer.invoke(IPC.copyImage, mimeType, data) as Promise<ImageCopyResult>,
    prefs: {
      load: () => ipcRenderer.invoke(IPC.prefsLoad) as Promise<UiPrefs>,
      save: (patch: UiPrefs) => ipcRenderer.send(IPC.prefsSave, patch),
    },
    pickFolder: (defaultPath) => ipcRenderer.invoke(IPC.pickFolder, defaultPath) as Promise<string | null>,
    onNotificationClick: (listener) => {
      const handler = (_e: unknown, sessionId: unknown) => {
        if (typeof sessionId === "string") listener(sessionId);
      };
      ipcRenderer.on(IPC.notificationClick, handler);
      return () => ipcRenderer.removeListener(IPC.notificationClick, handler);
    },
    terminal: {
      open: (sessionId, cols, rows) => ipcRenderer.invoke(IPC.terminalOpen, sessionId, cols, rows) as Promise<TerminalOpenResult>,
      write: (id, data) => ipcRenderer.send(IPC.terminalWrite, id, data),
      ack: (id, count) => ipcRenderer.send(IPC.terminalAck, id, count),
      resize: (id, cols, rows) => ipcRenderer.send(IPC.terminalResize, id, cols, rows),
      close: (id) => ipcRenderer.send(IPC.terminalClose, id),
      closeSession: (sessionId) => ipcRenderer.invoke(IPC.terminalCloseSession, sessionId) as Promise<void>,
      onData: (listener) => {
        const handler = (_e: unknown, id: unknown, data: unknown) => {
          if (typeof id === "string" && typeof data === "string") listener(id, data);
        };
        ipcRenderer.on(IPC.terminalData, handler);
        return () => ipcRenderer.removeListener(IPC.terminalData, handler);
      },
      onExit: (listener) => {
        const handler = (_e: unknown, id: unknown, code: unknown) => {
          if (typeof id === "string") listener(id, typeof code === "number" ? code : 0);
        };
        ipcRenderer.on(IPC.terminalExit, handler);
        return () => ipcRenderer.removeListener(IPC.terminalExit, handler);
      },
    },
    htmlPreview: {
      stat: (sessionId, path) => ipcRenderer.invoke(IPC.htmlStat, sessionId, path) as Promise<HtmlPreviewStat>,
      read: (sessionId, path) => ipcRenderer.invoke(IPC.htmlRead, sessionId, path) as Promise<HtmlPreviewRead>,
      openInBrowser: (sessionId, path) => ipcRenderer.invoke(IPC.htmlOpen, sessionId, path) as Promise<boolean>,
      openInAppBrowser: (sessionId, path) => ipcRenderer.invoke(IPC.htmlOpenInApp, sessionId, path) as Promise<boolean>,
      reveal: (sessionId, path) => ipcRenderer.invoke(IPC.htmlReveal, sessionId, path) as Promise<boolean>,
      export: (sessionId, path, format, width) => ipcRenderer.invoke(IPC.htmlExport, sessionId, path, format, width) as Promise<HtmlExportResult>,
      snapshot: (sessionId, path, width, height, requestId) => ipcRenderer.invoke(IPC.htmlSnapshot, sessionId, path, width, height, requestId) as Promise<HtmlSnapshotResult>,
      cancelSnapshot: (requestId) => ipcRenderer.send(IPC.htmlSnapshotCancel, requestId),
    },
    browser: {
      state: () => ipcRenderer.invoke(IPC.browserState) as Promise<BrowserState>,
      onState: (listener) => {
        const handler = (_e: unknown, state: unknown) => {
          if (state && typeof state === "object" && Array.isArray((state as { tabs?: unknown }).tabs)) listener(state as BrowserState);
        };
        ipcRenderer.on(IPC.browserChanged, handler);
        return () => ipcRenderer.removeListener(IPC.browserChanged, handler);
      },
      newTab: (url) => ipcRenderer.send(IPC.browserCommand, "new", url),
      open: (url) => ipcRenderer.send(IPC.browserCommand, "open", url),
      closeTab: (id) => ipcRenderer.send(IPC.browserCommand, "close", id),
      selectTab: (id) => ipcRenderer.send(IPC.browserCommand, "select", id),
      navigate: (id, url) => ipcRenderer.send(IPC.browserCommand, "navigate", id, url),
      back: (id) => ipcRenderer.send(IPC.browserCommand, "back", id),
      forward: (id) => ipcRenderer.send(IPC.browserCommand, "forward", id),
      reload: (id) => ipcRenderer.send(IPC.browserCommand, "reload", id),
      stop: (id) => ipcRenderer.send(IPC.browserCommand, "stop", id),
      openExternal: (id) => ipcRenderer.send(IPC.browserCommand, "external", id),
      setBounds: (bounds) => ipcRenderer.send(IPC.browserBounds, bounds),
      clearData: () => ipcRenderer.invoke(IPC.browserClear) as Promise<boolean>,
      act: (request) => ipcRenderer.invoke(IPC.browserAction, request) as Promise<BrowserActionResult>,
      cancel: (id) => ipcRenderer.send(IPC.browserCancel, id),
    },
    updates: {
      state: () => ipcRenderer.invoke(IPC.updateState) as Promise<UpdateState>,
      check: () => ipcRenderer.invoke(IPC.updateCheck) as Promise<UpdateState>,
      install: (version) => ipcRenderer.invoke(IPC.updateInstall, version) as Promise<UpdateInstallResult>,
      onState: (listener) => {
        const handler = (_e: unknown, state: unknown) => {
          if (state && typeof state === "object" && typeof (state as { state?: unknown }).state === "string") listener(state as UpdateState);
        };
        ipcRenderer.on(IPC.updateChanged, handler);
        return () => ipcRenderer.removeListener(IPC.updateChanged, handler);
      },
    },
    cliCommand: {
      state: () => ipcRenderer.invoke(IPC.cliState) as Promise<CliCommandState>,
      install: () => ipcRenderer.invoke(IPC.cliInstall) as Promise<CliCommandResult>,
      remove: () => ipcRenderer.invoke(IPC.cliRemove) as Promise<CliCommandResult>,
    },
  };

  contextBridge.exposeInMainWorld("agent", api);
}
