// Electron main: one window, the daemon behind it, the daemon address for the renderer, and main's own
// daemon connection for the macOS notifications (CHIP-029).
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { DaemonClient } from "@code-gremlin/client";
import { designRoot, designsDir, strictDesignRoot } from "@code-gremlin/client/node";
import { app, clipboard, ClipboardItem, dialog, ipcMain, Menu, nativeImage, nativeTheme, net, protocol, session, shell, systemPreferences, type IpcMainEvent } from "electron";
import { IPC, type DaemonStatus, type UpdateInstallResult, type UpdateState } from "../shared/api";
import { resolveLanguage } from "../shared/language";
import { webUrl } from "../shared/webUrl";
import dockIcon from "./assets/code-gremlin-icon.png?asset";
import { daemonCommand, DaemonController, daemonLaunch, gremlinHome } from "./daemon";
import { DaemonUpgrade } from "./daemonUpgrade";
import { registerFolderHandlers } from "./folders";
import { createElectronNotifier } from "./notifications";
import { migratePrefsFile, PrefsFile } from "./prefs";
import { appWindows } from "./appWindows";
import { BROWSER_PARTITION, downloadDialog } from "./browser";
import { registerBrowserHandlers, windowOfBrowserTab, type BrowserHandlers } from "./browserIpc";
import { DRAWING_PARTITION, DRAWING_SCHEME, DrawingPages } from "./drawingPages";
import { registerCanvasSnapshotHandler, registerHtmlExportHandler } from "./htmlExportIpc";
import { registerHtmlPreviewHandlers } from "./htmlPreviewIpc";
import { imageCopyHandler } from "./imageClipboard";
import { readHtml } from "./htmlPreview";
import { runShutdown } from "./shutdown";
import { openAsText, plainPath } from "./openFile";
import { PREVIEW_FRAME_CSP, PREVIEW_SCHEME, PreviewSnapshots } from "./previewScheme";
import { SessionWatcher } from "./sessionWatcher";
import { registerTerminalHandlers } from "./terminalIpc";
import { TerminalManager, userShell } from "./terminals";
import { applyTheme } from "./theme";
import { appMenuTemplate, createUpdateMenuAction, updateFailureMessage } from "./updateMenu";
import { bundleTeamId, CliCommand, loginShellPath } from "./cliCommand";
import { WindowsCliCommand } from "./cliCommandWindows";
import { bundleOf, cleanupLeftovers, GITHUB_API, UPDATE_API_ENV, Updater } from "./updater";
import { startProblem, WindowsUpdate } from "./updaterWindows";
import { desktopPlatform } from "./platform";
import { answerProbe, asksToQuit, packagedManifest } from "./startup";
import { createMainWindow, isAppUrl } from "./window";

// A new Windows version is asked whether it starts at all before it takes the old one's place (WIN-249): nothing below runs.
if (desktopPlatform.id === "windows") answerProbe(process.argv, app.getVersion());

/** What the build wrote into the packaged app about itself (scripts/win-build.ts); empty on macOS and in a dev run. */
const manifest = packagedManifest(app.isPackaged && desktopPlatform.id === "windows" ? app.getAppPath() : null);
// The id of the shortcut the installer made: Windows shows notifications only of an app it knows by it.
if (manifest.appUserModelId) app.setAppUserModelId(manifest.appUserModelId);

/** electron-vite sets this in dev: the renderer comes from the Vite server. */
const rendererUrl = process.env.ELECTRON_RENDERER_URL;

/**
 * Origin of the renderer, sent to the daemon in GREMLIN_ALLOWED_ORIGINS (GUI-011): the Vite server in
 * dev, `file://` for the built app loaded from disk.
 */
const rendererOrigin = rendererUrl ? new URL(rendererUrl).origin : "file://";

const launch = daemonLaunch({ isPackaged: app.isPackaged, appPath: app.getAppPath(), resourcesPath: process.resourcesPath });
const daemon = new DaemonController({
  ...launch,
  allowedOrigins: [rendererOrigin],
  log: (line) => console.log(`[daemon] ${line}`),
  // A daemon of an older app version (one an older CLI started) is replaced once idle (CLI-234).
  appVersion: app.getVersion(),
  // Before that, a daemon without `drain` is replaced only when no other process is connected to it (REL-240): the windows'
  // and main's own connections are this app's, from these processes.
  ownPids: () => app.getAppMetrics().map((m) => m.pid),
});

const quitsFor = (argv: readonly string[]) => desktopPlatform.id === "windows" && asksToQuit(argv);

// One app per user: a second launch focuses the first window instead of starting another daemon
// against the same GREMLIN_HOME.
for (const [name, value] of desktopPlatform.switches) app.commandLine.appendSwitch(name, value);
if (!app.requestSingleInstanceLock()) app.exit(0);
// The installer asks a running app to quit; this is the app itself when none runs.
else if (quitsFor(process.argv)) process.exit(0);
app.on("second-instance", (_event, argv) => {
  if (quitsFor(argv)) return app.quit();
  const win = appWindows()[0];
  if (!win) {
    // macOS keeps the app running with no window; a second launch opens one.
    if (app.isReady()) createMainWindow(rendererUrl);
    return;
  }
  if (win.isMinimized()) win.restore();
  win.focus();
});

// Main's own daemon connection for the notifications (CHIP-029), set up below. Every daemon status
// main hands out goes to it too: after a restart or a rediscover it follows the daemon's new address.
let watcher: SessionWatcher | null = null;
const tracked = (status: Promise<DaemonStatus>): Promise<DaemonStatus> => watcher?.track(status) ?? status;

// The token goes only to the app's own page, never to another document a frame may load.
ipcMain.handle(IPC.daemonStatus, (event) => {
  const url = event.senderFrame?.url;
  if (!url || !isAppUrl(url, rendererUrl)) throw new Error("daemon status is for the app window only");
  // A window that loads during a restart gets the restarted daemon's address.
  const status = tracked(daemon.current());
  // The page runs and has its answer: an update's new version works, or why not (WIN-249).
  void status.then((s) => windowsUpdate?.reportStart(startProblem(s)));
  return status;
});

const fromAppPage = (event: Pick<IpcMainEvent, "senderFrame">) => {
  const url = event.senderFrame?.url;
  return !!url && isAppUrl(url, rendererUrl);
};

// «Перезапустить демон» of the «Нет связи с демоном» strip (GUI-015).
ipcMain.handle(IPC.daemonRestart, (event) => {
  if (!fromAppPage(event)) throw new Error("daemon restart is for the app window only");
  return tracked(daemon.restart());
});
ipcMain.handle(IPC.daemonRediscover, (event) => {
  if (!fromAppPage(event)) throw new Error("daemon status is for the app window only");
  return tracked(daemon.rediscover());
});

// An attached daemon of an older app version is restarted with this app's once idle (CLI-234); the windows show a
// short status meanwhile, and get the new daemon's status when it is up.
const upgrade = new DaemonUpgrade({
  outdated: () => daemon.outdated,
  upgrade: (stillIdle) => tracked(daemon.upgrade(stillIdle)),
  onPhase: (phase, status) => {
    // The status carries the token: only to a window that shows the app page.
    for (const win of appWindows()) if (isAppUrl(win.webContents.getURL(), rendererUrl)) win.webContents.send(IPC.daemonUpgradeChanged, phase, status ?? null);
  },
  log: (line) => console.log(`[daemon] ${line}`),
});
ipcMain.handle(IPC.daemonUpgradePhase, (event) => {
  if (!fromAppPage(event)) throw new Error("daemon status is for the app window only");
  return upgrade.current();
});

// «Показать в Finder» of a session (GUI-012): reveals its folder.
ipcMain.on(IPC.reveal, (event, path: unknown) => {
  if (!fromAppPage(event) || typeof path !== "string") return;
  const item = plainPath(path);
  if (item) shell.showItemInFolder(item);
});

// A line of the changes view (PANEL-093): the file in the system's text editor. `open -t`, not
// `shell.openPath`: a file the agent made (a script, an app) must open as text, never run.
ipcMain.on(IPC.openFile, (event, path: unknown) => {
  if (!fromAppPage(event) || typeof path !== "string") return;
  void openAsText(path);
});

// A link of a web search result or a read page (WEB-136): in the system's browser, only http(s).
ipcMain.on(IPC.openUrl, (event, url: unknown) => {
  const href = webUrl(url);
  if (!fromAppPage(event) || !href) return;
  // The URL may carry a query worth keeping private: only its origin goes to the log.
  shell.openExternal(href).catch((err: unknown) => console.error(`cannot open ${new URL(href).origin} in the browser:`, err));
});

// «Скопировать картинку» of a chat image (POLISH-212): its bytes, never a path, written to the clipboard as an image.
ipcMain.handle(
  IPC.copyImage,
  imageCopyHandler(fromAppPage, {
    fromBuffer: (buffer) => nativeImage.createFromBuffer(buffer),
    writePng: (png) => clipboard.write([new ClipboardItem({ "image/png": new Blob([new Uint8Array(png)], { type: "image/png" }) })]),
  }),
);

/** userData folder of the app before the rename to Code Gremlin (GUI-018): it took the package name. */
const LEGACY_USER_DATA = "desktop";

// Remembered window state (last open session, project order) in userData. The file of the app
// before the rename moves here once.
const userData = app.getPath("userData");
const legacyUserData = join(app.getPath("appData"), LEGACY_USER_DATA);
try {
  const moved = migratePrefsFile(legacyUserData, userData);
  if (moved === "moved") console.log(`moved window state from ${legacyUserData} to ${userData}`);
  if (moved === "exists") console.log(`window state of ${legacyUserData} left as it is: ${userData} has its own`);
} catch (err) {
  console.error("cannot move window state:", err);
}
const prefs = PrefsFile.in(userData);
// «Тема» (POLISH-116): the saved choice before the first window, so it opens in that theme.
applyTheme(nativeTheme, prefs.load().theme);
ipcMain.handle(IPC.prefsLoad, (event) => {
  if (!fromAppPage(event)) throw new Error("prefs are for the app window only");
  return prefs.load();
});
ipcMain.on(IPC.prefsSave, (event, patch: unknown) => {
  if (!fromAppPage(event)) return;
  try {
    prefs.save(patch);
  } catch (err) {
    console.error("cannot save window state:", err);
  }
  // A new «Тема» applies at once, even if the file could not be written.
  if (patch && typeof patch === "object" && "theme" in patch) applyTheme(nativeTheme, prefs.load().theme);
  // «Проверять автоматически» (REL-129) applies at once too.
  if (patch && typeof patch === "object" && "autoUpdate" in patch) updater?.setAuto(prefs.load().autoUpdate !== false);
  // «Язык» renames «Check for Updates…» of the app menu (POLISH-139).
  if (patch && typeof patch === "object" && "language" in patch && app.isReady()) setAppMenu();
});

// «Системный» (POLISH-075): the page asks for the system's languages on every load, from the same source
// as the notifications (not navigator.languages: Chromium puts the app locale first there).
// The saved choice comes with them (POLISH-076): the first render is in the chosen language.
ipcMain.on(IPC.languageGet, (event) => {
  event.returnValue = fromAppPage(event) ? { system: app.getPreferredSystemLanguages(), choice: prefs.load().language ?? "system" } : { system: [], choice: "system" };
});

/** The UI language, as the renderer picks it (SPEC 8.1): the one set in settings or the system's. */
const uiLanguage = () => resolveLanguage(prefs.load().language, app.getPreferredSystemLanguages());

registerFolderHandlers(rendererUrl);
// A click on a notification remembers its session as the open one: a window that is still loading, or
// a new one after the last was closed, starts on it (`lastSessionId`).
const rememberSession = (sessionId: string) => {
  try {
    prefs.save({ lastSessionId: sessionId });
  } catch (err) {
    console.error("cannot save window state:", err);
  }
};
const notifier = createElectronNotifier({
  remember: rememberSession,
  reopen: () => {
    if (app.isReady()) createMainWindow(rendererUrl);
  },
});
watcher = new SessionWatcher({
  createClient: ({ url, token }) => new DaemonClient({ url, token }),
  // A daemon the app attached to may come back on another address while no window is open.
  rediscover: () => daemon.rediscover(),
  notify: (n) => notifier.show(n),
  // The UI language, as the renderer picks it (SPEC 8.1): the one set in settings or the system's.
  language: () => uiLanguage(),
  // A deleted session takes its shells with it (PANEL-094).
  onSessions: (sessions) => {
    terminals.retainSessions(new Set(sessions.map((s) => s.id)));
    upgrade.sessions(sessions);
  },
});

// The user's shells of the «Терминал» tab (PANEL-094): in the session's folder as main's daemon connection
// knows it. node-pty (native) loads on the first shell: an app without it still starts, a shell then fails
// with `spawn_failed`.
const requireNative = createRequire(import.meta.url);
const terminals = new TerminalManager({
  spawn: (file, args, options) => (requireNative("node-pty") as typeof import("node-pty")).spawn(file, args, { ...options, ...desktopPlatform.ptyOptions }),
  folderOf: (sessionId) => watcher?.session(sessionId)?.cwd ?? null,
  shell: (folder) => desktopPlatform.shell(daemonCommand(launch), folder),
  end: desktopPlatform.endShell,
  release: desktopPlatform.releaseShell,
});
registerTerminalHandlers(terminals, fromAppPage);

// The preview's frame loads its page from a scheme of its own (DES-144, `previewScheme.ts`); registered before ready.
// A drawing in the built-in browser (BRW-158, `drawingPages.ts`) has a scheme of its own, served in the drawings'
// session only.
protocol.registerSchemesAsPrivileged([
  { scheme: PREVIEW_SCHEME, privileges: { standard: true, secure: true } },
  { scheme: DRAWING_SCHEME, privileges: { standard: true, secure: true } },
]);
// With Trusted Types required: the window's preload gives the frame's documents their guard (DES-147).
const previewSnapshots = new PreviewSnapshots(PREVIEW_FRAME_CSP);

// The HTML preview of the right panel (DES-144): `.html` files of a session's drawings root only (its working folder;
// a chat's `<GREMLIN_HOME>/designs/<id>`), the root the daemon uses for `design_show`.
/** A session's drawings root, absolute, as the daemon makes it (a relative GREMLIN_HOME included). */
const designFolderOf = (sessionId: string) => {
  const meta = watcher?.session(sessionId);
  return meta ? { root: designRoot(meta, resolve(designsDir(gremlinHome(process.env)))), strict: strictDesignRoot(meta) } : null;
};
// The drawings the built-in browser shows (BRW-158): each load reads the file again with the preview's checks.
const drawings = new DrawingPages((sessionId, path) => readHtml(designFolderOf(sessionId), path));
/** Set once the browser's handlers are registered (below). */
let browserHandlers: BrowserHandlers | null = null;
const htmlPreview = registerHtmlPreviewHandlers({
  drawings,
  openDrawing: (sender, url) => browserHandlers?.openDrawing(sender, url) ?? Promise.resolve(false),
  folderOf: designFolderOf,
  fromAppPage,
  openExternal: (url) => shell.openExternal(url),
  showItemInFolder: (path) => shell.showItemInFolder(path),
  snapshots: previewSnapshots,
  tempDir: () => app.getPath("temp"),
});
// «PNG» / «PDF» of the preview (DES-145): the same root, rendered in a hidden window of its own session.
registerHtmlExportHandler({ folderOf: designFolderOf, fromAppPage, language: uiLanguage });
// Snapshots of the canvas's frames (CNV-169): the same root and the same hidden window, no network.
registerCanvasSnapshotHandler({ folderOf: designFolderOf, fromAppPage });

/**
 * The browser's last address (BRW-154): a page that rewrites its address as the user types or scrolls must not rewrite
 * the prefs file each time, so the latest one waits a second (a repeat writes nothing) and the quit writes what is left.
 */
const browserUrlSaver = (() => {
  let written: string | null | undefined;
  let next: string | null | undefined;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const flush = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    if (next === undefined || next === written) return;
    written = next;
    try {
      prefs.save({ browser: next ? { lastUrl: next } : {} });
    } catch (err) {
      console.error("cannot save window state:", err);
    }
  };
  return {
    set(url: string | null) {
      next = url;
      // «Очистить данные браузера» forgets it at once.
      if (url === null) return flush();
      timer ??= setTimeout(flush, 1000);
    },
    flush,
  };
})();

// The built-in browser of the right panel (BRW-154): its own persistent profile, the last address in the prefs, every
// download asked in a dialog on the window of the tab that started it.
browserHandlers = registerBrowserHandlers({
  fromAppPage,
  session: () => session.fromPartition(BROWSER_PARTITION),
  drawingSession: () => session.fromPartition(DRAWING_PARTITION, { cache: false }),
  drawings,
  scrollbarDir: join(userData, "browser-scrollbars"),
  lastUrl: () => prefs.load().browser?.lastUrl ?? null,
  saveUrl: (url) => browserUrlSaver.set(url),
  openExternal: (url) => {
    shell.openExternal(url).catch((err: unknown) => console.error(`cannot open ${new URL(url).origin} in the browser:`, err));
  },
  sessionDeps: {
    appName: app.name,
    downloadsDir: () => app.getPath("downloads"),
    confirmDownload: async (request) => {
      const options = downloadDialog(uiLanguage(), request);
      const win = windowOfBrowserTab(request.contentsId);
      const { response } = win ? await dialog.showMessageBox(win, options) : await dialog.showMessageBox(options);
      return response === 0;
    },
  },
});

// The app's own updates (REL-129): only in the packaged app; a dev run checks nothing. The release server is
// GitHub's API unless the process was started with UPDATE_API_ENV (the live check's local server).
// On Windows only a test build obeys that variable (`testBuild`, scripts/win-build.ts): nothing signs an update there, so
// what is released takes updates from GitHub alone.
const updateBundle = app.isPackaged ? bundleOf(process.execPath) : null;
const windowsUpdate: WindowsUpdate | null =
  app.isPackaged && desktopPlatform.id === "windows"
    ? new WindowsUpdate({
        execPath: process.execPath,
        version: app.getVersion(),
        language: () => uiLanguage(),
        log: (line) => console.log(`[update] ${line}`),
        abandoned: () => updater?.notInstalled(),
      })
    : null;
const updateFailure = windowsUpdate?.takeFailure() ?? null;
const updater = app.isPackaged
  ? new Updater({
      currentVersion: app.getVersion(),
      arch: process.arch,
      cacheDir: windowsUpdate?.files.downloads ?? join(userData, "updates"),
      bundlePath: updateBundle,
      apiBase: (windowsUpdate && !manifest.testBuild ? null : process.env[UPDATE_API_ENV]) || GITHUB_API,
      ...(windowsUpdate ? { target: windowsUpdate } : {}),
      fetch: (url, init) => net.fetch(url, init),
      log: (line) => console.log(`[update] ${line}`),
    })
  : null;
updater?.onState((state) => {
  for (const win of appWindows()) win.webContents.send(IPC.updateChanged, state);
});
const updateState = (): UpdateState => updater?.state ?? { state: "disabled" };
ipcMain.handle(IPC.updateState, (event) => {
  if (!fromAppPage(event)) throw new Error("updates are for the app window only");
  return updateState();
});
ipcMain.handle(IPC.updateCheck, (event) => {
  if (!fromAppPage(event)) throw new Error("updates are for the app window only");
  return updater ? updater.check(true) : updateState();
});
/** Installs the downloaded update and restarts into it: the badge, «Обновления» and the app menu. */
const installUpdate = async (version: string | undefined): Promise<UpdateInstallResult> => {
  if (!updater) return { ok: false, code: "install_failed", detail: "updates are off in this run" };
  const result = await updater.install(version);
  if (!result.ok) return result;
  // The new app is in place: quit the usual way (the windows save their drafts, `before-quit` stops the shells
  // and the daemon of this one), then the new version starts. On Windows it goes in its place after the quit, and the
  // helper starts it.
  console.log("[update] restarting into the new version");
  if (!windowsUpdate) app.relaunch();
  app.quit();
  return result;
};
ipcMain.handle(IPC.updateInstall, (event, version: unknown): Promise<UpdateInstallResult> => {
  if (!fromAppPage(event)) throw new Error("updates are for the app window only");
  return installUpdate(typeof version === "string" ? version : undefined);
});

// «Командная строка» (CLI-237): the `gremlin` command in ~/.local/bin, only for the packaged app (the dev run shows the
// section off). On start an installed wrapper of this app follows an update or a move of the bundle.
const macCliCommand = new CliCommand({
  home: app.getPath("home"),
  bundle: updateBundle,
  version: app.getVersion(),
  shellPath: () => loginShellPath(userShell()),
  teamId: () => (updateBundle ? bundleTeamId(updateBundle) : Promise.resolve(null)),
});
macCliCommand
  .refresh()
  .then((rewrote) => rewrote && console.log(`[cli] updated ${macCliCommand.target} for this app`))
  .catch((err: unknown) => console.error("[cli] cannot update the gremlin command:", err));
// Windows: the folder of `gremlin.exe` in the user's PATH (WIN-249).
const cliCommand = desktopPlatform.id === "windows" ? new WindowsCliCommand(app.isPackaged ? process.execPath : null, app.getVersion()) : macCliCommand;
ipcMain.handle(IPC.cliState, (event) => {
  if (!fromAppPage(event)) throw new Error("the command line settings are for the app window only");
  return cliCommand.state();
});
ipcMain.handle(IPC.cliInstall, (event) => {
  if (!fromAppPage(event)) throw new Error("the command line settings are for the app window only");
  return cliCommand.install();
});
ipcMain.handle(IPC.cliRemove, (event) => {
  if (!fromAppPage(event)) throw new Error("the command line settings are for the app window only");
  return cliCommand.remove();
});

// «Check for Updates…» of the app menu (POLISH-139): the same check and install, answered in native dialogs.
const checkUpdatesFromMenu = createUpdateMenuAction({
  updater,
  install: (version) => installUpdate(version),
  showMessageBox: (options) => dialog.showMessageBox(options),
  language: uiLanguage,
  icon: nativeImage.createFromPath(dockIcon),
  log: (line) => console.log(`[update] ${line}`),
});
const setAppMenu = () => {
  const { menu } = desktopPlatform;
  Menu.setApplicationMenu(Menu.buildFromTemplate(menu === "app" ? appMenuTemplate(app.name, uiLanguage(), () => void checkUpdatesFromMenu()) : menu));
};

let quitting = false;
/** Main's own connection, the shells and the daemon this app started. */
const shutdown = () =>
  runShutdown({
    stop: [() => updater?.stop(), () => watcher?.stop(), () => browserUrlSaver.flush()],
    // The browser's snapshots of the HTML preview (DES-144) go with the app: the quit waits for the opens under way and
    // their cleanup (DES-150).
    wait: [() => terminals.closeAll(), () => daemon.stop(), () => htmlPreview.close()],
  });
/** Whether the shutdown has finished: until then every quit waits for it (a second ⌘Q included, codex round 2). */
let shutDown = false;
app.on("before-quit", (e) => {
  if (shutDown) return;
  // Stop our daemon first; the app quits once it has exited.
  e.preventDefault();
  if (quitting) return;
  quitting = true;
  void shutdown().finally(() => {
    shutDown = true;
    app.quit();
  });
});

app.on("window-all-closed", () => {
  if (desktopPlatform.id !== "macos") app.quit();
});

void app.whenReady().then(() => {
  // One icon (POLISH-230): the built app's Dock shows the bundle icon build/icon.icns, made from this
  // same PNG by scripts/make-icon.sh (checks/app-icon.test.ts keeps them equal). In dev the bundle is
  // Electron's own, so its icon is replaced here.
  if (!app.isPackaged) app.dock?.setIcon(dockIcon);
  app.setAboutPanelOptions({ applicationName: app.name });
  setAppMenu();
  protocol.handle(PREVIEW_SCHEME, (request) => previewSnapshots.respond(request.url));
  // «Системный» follows macOS (POLISH-075): a change of the preferred languages goes to the windows;
  // the notifications read the list each time.
  if (desktopPlatform.id === "macos") {
    systemPreferences.subscribeNotification("AppleLanguagePreferencesChangedNotification", () => {
      const languages = app.getPreferredSystemLanguages();
      for (const win of appWindows()) win.webContents.send(IPC.systemLanguages, languages);
      setAppMenu();
    });
  }
  void tracked(daemon.start()).then((status) => {
    if (status.state === "failed") console.error(`daemon: ${status.code}${status.detail ? ` (${status.detail})` : ""}`);
  });
  const win = createMainWindow(rendererUrl);
  if (windowsUpdate) {
    // Before the page has asked for the daemon these mean that this version does not work (`reportStart` takes the first word).
    win.webContents.once("render-process-gone", (_e, { reason }) => windowsUpdate.reportStart(`the page ended: ${reason}`));
    win.webContents.once("preload-error", (_e, _path, err) => windowsUpdate.reportStart(`the page did not start: ${err.message}`));
    win.webContents.once("did-fail-load", (_e, _code, text) => windowsUpdate.reportStart(`the page did not load: ${text}`));
    void windowsUpdate.cleanUp();
    if (updateFailure) void dialog.showMessageBox(win, updateFailureMessage(uiLanguage(), updateFailure));
  }
  if (updater) {
    // The old app an update put aside, removed now that the new one runs.
    void updater.pruneInstalled();
    if (updateBundle) void cleanupLeftovers(updateBundle).then((gone) => gone.forEach((p) => console.log(`[update] removed ${p}`)));
    updater.setAuto(prefs.load().autoUpdate !== false);
  }
  app.on("activate", () => {
    if (appWindows().length === 0) createMainWindow(rendererUrl);
  });
});
