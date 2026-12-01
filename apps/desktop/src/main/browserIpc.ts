// IPC and Electron wiring of the built-in browser (BRW-154, `browser.ts`): only the app's own page steers its
// window's browser (tabs, addresses, where the page goes); one browser per app window, made on the first ask and
// closed with the window. The page never gets a tab's `webContents`: `browserTabContents` is main's own test hook.
// The agent's actions (BRW-156) come from the app page as plain requests (`IPC.browserAction`) and run here, in main,
// through each tab's debugger (`browserAutomation.ts`); the page gets plain JSON results, never the debugger.
import { BrowserWindow, ipcMain, WebContentsView, type IpcMainEvent, type Session, type WebContents } from "electron";
import { BROWSER_COMMANDS, IPC, type BrowserActionResult, type BrowserBounds, type BrowserCommand, type BrowserState } from "../shared/api";
import { BROWSER_WEB_PREFERENCES, fetchFaviconData, setupBrowserSession, WindowBrowser, type BrowserSessionDeps, type TabContents, type TabKind, type TabView } from "./browser";
import { cancelBrowserAction, pageActionTracker, runBrowserAction } from "./browserActions";
import { TabAutomation, type AutomationContents } from "./browserAutomation";
import { BrowserPopups } from "./browserPopup";
import { setupBrowserScrollbars } from "./browserScrollbars";
import { DEAD_PROXY, DRAWING_PROTOCOLS, DRAWING_SCHEME, type DrawingPages } from "./drawingPages";

type FromAppPage = (event: Pick<IpcMainEvent, "senderFrame">) => boolean;

export interface BrowserIpcDeps {
  fromAppPage: FromAppPage;
  /** The browser's profile (`session.fromPartition(BROWSER_PARTITION)`), asked once the app is ready. */
  session(): Session;
  lastUrl(): string | null;
  saveUrl(url: string | null): void;
  openExternal(url: string): void;
  sessionDeps: BrowserSessionDeps;
  /** The drawings' session (`session.fromPartition(DRAWING_PARTITION)`) and what it serves (BRW-158). */
  drawingSession(): Session;
  drawings: DrawingPages;
  /** Where the browser's scrollbar style (BRW-163, `browserScrollbars.ts`) is written for its profile to load. */
  scrollbarDir: string;
}

/** The browser of each app window, by the window's id. */
const browsers = new Map<number, WindowBrowser>();
/** The sign-in popups of each app window's browser (BRW-161), by the window's id: never tabs, never automated. */
const popups = new Map<number, BrowserPopups>();
/** The page's area a window reported before its browser existed (the area is measured before the first state ask). */
const pendingBounds = new Map<number, BrowserBounds | null>();

/** The automation of each browser tab, by its `webContents` id: made with the tab, so its console and network are kept from the start. */
const automations = new Map<number, TabAutomation>();

/** The automation of a browser tab's `webContents`, if it is one. */
export function automationOf(contentsId: number): TabAutomation | null {
  return automations.get(contentsId) ?? null;
}

/** Runs an agent's action on a window's browser. */
export function runWindowBrowserAction(browser: WindowBrowser, request: unknown): Promise<BrowserActionResult> {
  return runBrowserAction(browser, automationOf, request);
}

/** The `webContents` of a browser tab by its id in a window (test hook; never reaches a page). */
export function browserTabContents(win: BrowserWindow, tabId: string): TabContents | null {
  return browsers.get(win.id)?.webContentsOf(tabId) ?? null;
}

/** The sign-in popups of a window's browser (test hook; never reaches a page or the agent). */
export function browserPopupsOf(win: BrowserWindow): BrowserPopups | null {
  return popups.get(win.id) ?? null;
}

/** The browser that holds the tab `contentsId`, if any. */
function browserOf(contentsId: number): { win: BrowserWindow | null; browser: WindowBrowser } | null {
  for (const [winId, browser] of browsers) if (browser.owns(contentsId)) return { win: BrowserWindow.fromId(winId), browser };
  return null;
}

/** The app window a download came from, for its dialog. */
export function windowOfBrowserTab(contentsId: number | null): BrowserWindow | null {
  if (contentsId === null) return null;
  // A sign-in popup's download: its question goes on the popup, where the user is.
  for (const p of popups.values()) {
    const win = p.windowOf(contentsId);
    if (win) return win;
  }
  return browserOf(contentsId)?.win ?? null;
}

const finite = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);
/** The page's area from the page, or null when it is not a sane rectangle. */
export function parseBounds(raw: unknown): BrowserBounds | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (!finite(r.x) || !finite(r.y) || !finite(r.width) || !finite(r.height)) return null;
  if (r.width <= 0 || r.height <= 0 || r.width > 100000 || r.height > 100000 || Math.abs(r.x) > 100000 || Math.abs(r.y) > 100000) return null;
  return { x: r.x, y: r.y, width: r.width, height: r.height };
}

/** Runs a command of the page on its browser; anything malformed is ignored. */
export function runBrowserCommand(browser: WindowBrowser, command: unknown, a: unknown, b: unknown): void {
  if (typeof command !== "string" || !(BROWSER_COMMANDS as readonly string[]).includes(command)) return;
  const cmd = command as BrowserCommand;
  if (cmd === "new") {
    browser.newTab(typeof a === "string" ? a : undefined);
    return;
  }
  if (cmd === "open") {
    if (typeof a === "string") browser.openUrl(a);
    return;
  }
  if (typeof a !== "string") return;
  switch (cmd) {
    case "close":
      return browser.closeTab(a);
    case "select":
      return browser.selectTab(a);
    case "navigate":
      if (typeof b === "string") browser.navigate(a, b);
      return;
    case "back":
      browser.back(a);
      return;
    case "forward":
      browser.forward(a);
      return;
    case "reload":
      return browser.reload(a);
    case "stop":
      return browser.stop(a);
    case "external":
      return browser.openExternal(a);
  }
}

/**
 * Sets up the browser's profile once: `setupBrowserSession` (permissions, user agent, downloads) and the network log
 * of each tab's automation (`session.webRequest`, by the request's `webContentsId`).
 */
export function setupBrowserProfile(ses: Session, sessionDeps: BrowserSessionDeps): void {
  setupBrowserSession(ses as never, sessionDeps);
  ses.webRequest.onCompleted((d) => {
    if (d.webContentsId !== undefined) automations.get(d.webContentsId)?.recordRequest({ method: d.method, url: d.url, resourceType: d.resourceType, statusCode: d.statusCode, fromCache: d.fromCache, timestamp: d.timestamp, frameUrl: frameUrlOf(d) });
  });
  ses.webRequest.onErrorOccurred((d) => {
    if (d.webContentsId !== undefined) automations.get(d.webContentsId)?.recordRequest({ method: d.method, url: d.url, resourceType: d.resourceType, error: d.error, fromCache: d.fromCache, timestamp: d.timestamp, frameUrl: frameUrlOf(d) });
  });
}

/** The address of the frame that made a request (BRW-158), when Electron says; a main-frame load is its tab's. */
function frameUrlOf(d: { frame?: { url?: string } | null; resourceType: string }): string | undefined {
  if (d.resourceType === "mainFrame") return undefined;
  try {
    const url = d.frame?.url;
    return typeof url === "string" && url ? url : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Sets up the drawings' session once (BRW-158, `drawingPages.ts`): its scheme serves the drawings; nothing else loads
 * (every other request cancelled, the proxy goes nowhere); no permission, no download.
 */
export async function setupDrawingSession(ses: Session, drawings: DrawingPages): Promise<void> {
  await ses.setProxy({ mode: "fixed_servers", proxyRules: DEAD_PROXY, proxyBypassRules: "<-loopback>" });
  ses.protocol.handle(DRAWING_SCHEME, (request) => drawings.respond(request.url));
  ses.webRequest.onBeforeRequest((details, callback) => {
    let allowed = false;
    try {
      allowed = DRAWING_PROTOCOLS.has(new URL(details.url).protocol);
    } catch {
      // not a URL
    }
    callback({ cancel: !allowed });
  });
  // The drawing tab's network log (`browser_network`): what it loaded and what was refused.
  ses.webRequest.onCompleted((d) => {
    if (d.webContentsId !== undefined) automations.get(d.webContentsId)?.recordRequest({ method: d.method, url: d.url, resourceType: d.resourceType, statusCode: d.statusCode, fromCache: d.fromCache, timestamp: d.timestamp });
  });
  ses.webRequest.onErrorOccurred((d) => {
    if (d.webContentsId !== undefined) automations.get(d.webContentsId)?.recordRequest({ method: d.method, url: d.url, resourceType: d.resourceType, error: d.error, fromCache: d.fromCache, timestamp: d.timestamp });
  });
  ses.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  ses.setPermissionCheckHandler(() => false);
  ses.setDevicePermissionHandler(() => false);
  ses.setDisplayMediaRequestHandler((_request, callback) => callback({}));
  ses.on("will-download", (event) => event.preventDefault());
}

export interface WindowBrowserDeps {
  /** The browser's profile, set up (`setupBrowserProfile`). */
  session: Session;
  /** The drawings' session once set up (`setupDrawingSession`); a drawing tab is never made without it. */
  drawingSession?: () => Session | undefined;
  lastUrl(): string | null;
  saveUrl(url: string | null): void;
  openExternal(url: string): void;
  /** Shows a sign-in popup as it opens (default); false keeps it hidden (the tests on real Electron). */
  showPopups?: boolean;
}

/** The browser of an app window: made once, closed with the window. */
export function windowBrowser(win: BrowserWindow, deps: WindowBrowserDeps): WindowBrowser {
  let browser = browsers.get(win.id);
  if (browser) return browser;
  const ses = deps.session;
  const winId = win.id;
  const windowPopups = new BrowserPopups(win, { show: deps.showPopups ?? true });
  popups.set(winId, windowPopups);
  browser = new WindowBrowser({
    host: {
      addChildView: (view) => win.contentView.addChildView(view as unknown as WebContentsView),
      removeChildView: (view) => {
        if (!win.isDestroyed()) win.contentView.removeChildView(view as unknown as WebContentsView);
      },
      zoomFactor: () => (win.webContents.isDestroyed() ? 1 : win.webContents.getZoomFactor()),
      send: (state: BrowserState) => {
        if (!win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send(IPC.browserChanged, state);
      },
    },
    createView: (kind: TabKind) => {
      const view = new WebContentsView({ webPreferences: kind === "drawing" ? drawingWebPreferences(deps.drawingSession?.()) : { ...BROWSER_WEB_PREFERENCES } });
      const wc = view.webContents;
      // No WebRTC past the drawings' proxy, which goes nowhere (BRW-158, as the export window, DES-145).
      if (kind === "drawing") wc.setWebRTCIPHandlingPolicy("disable_non_proxied_udp");
      const contentsId = wc.id;
      automations.set(contentsId, new TabAutomation(wc as unknown as AutomationContents));
      wc.once("destroyed", () => automations.delete(contentsId));
      return view as unknown as TabView;
    },
    lastUrl: deps.lastUrl,
    saveUrl: deps.saveUrl,
    fetchFavicon: (url) => fetchFaviconData(url, (u) => ses.fetch(u)),
    openExternal: deps.openExternal,
    popup: (openHandler) => windowPopups.answer(openHandler),
  });
  browsers.set(winId, browser);
  const early = pendingBounds.get(winId);
  pendingBounds.delete(winId);
  if (early) browser.setBounds(early);
  win.once("closed", () => {
    popups.get(winId)?.closeAll();
    popups.delete(winId);
    browsers.get(winId)?.destroy();
    browsers.delete(winId);
  });
  // The app page loads again (a reload): its area is unknown until it says.
  win.webContents.on("did-start-navigation", (details) => {
    if (details.isMainFrame && !details.isSameDocument) browsers.get(winId)?.setBounds(null);
  });
  return browser;
}

/**
 * A drawing tab's web preferences: a browser tab's, in the drawings' session (never the web profile). Throws without
 * that session set up: a drawing never loads where the network is open.
 */
function drawingWebPreferences(ses: Session | undefined) {
  if (!ses) throw new Error("the drawings' session is not set up");
  const { partition: _web, ...rest } = BROWSER_WEB_PREFERENCES;
  return { ...rest, session: ses };
}

/** What `registerBrowserHandlers` gives the rest of main. */
export interface BrowserHandlers {
  /**
   * Opens a drawing's address (`DrawingPages.put`) in the browser of the window of `sender`, as its open tab (BRW-158).
   * False when there is no such window.
   */
  openDrawing(sender: WebContents, url: string): Promise<boolean>;
}

export function registerBrowserHandlers(deps: BrowserIpcDeps): BrowserHandlers {
  let ready = false;
  /** The profile has the scrollbar style (it never rejects): the first tab waits for it, so its page has the bars too. */
  let scrollbars: Promise<void> = Promise.resolve();
  /** The style is loaded (or failed for good): commands run at once again. */
  let styled = false;
  const profile = () => {
    const ses = deps.session();
    if (!ready) {
      ready = true;
      setupBrowserProfile(ses, deps.sessionDeps);
      scrollbars = setupBrowserScrollbars(ses, deps.scrollbarDir).then(() => {
        styled = true;
      });
    }
    return ses;
  };
  /** `browserFor` once the profile is set up in full: for the asks that may open the first tab. */
  const browserReady = async (sender: WebContents): Promise<WindowBrowser | null> => {
    profile();
    await scrollbars;
    return sender.isDestroyed() ? null : browserFor(sender);
  };
  // The drawings' session is set up before its first tab (its proxy is set asynchronously).
  let drawingReady: Promise<Session> | null = null;
  const drawingProfile = () => {
    drawingReady ??= (async () => {
      const ses = deps.drawingSession();
      await setupDrawingSession(ses, deps.drawings);
      return ses;
    })().catch((err: unknown) => {
      drawingReady = null;
      throw err;
    });
    return drawingReady;
  };
  let drawingSession: Session | undefined;

  const browserFor = (sender: WebContents): WindowBrowser | null => {
    const win = BrowserWindow.fromWebContents(sender);
    if (!win || win.isDestroyed()) return null;
    return windowBrowser(win, { session: profile(), drawingSession: () => drawingSession, lastUrl: deps.lastUrl, saveUrl: deps.saveUrl, openExternal: deps.openExternal });
  };

  ipcMain.handle(IPC.browserState, async (event) => {
    if (!deps.fromAppPage(event)) throw new Error("the browser is for the app window only");
    const browser = await browserReady(event.sender);
    return browser ? browser.state() : { tabs: [], activeId: null };
  });
  ipcMain.on(IPC.browserCommand, (event, command: unknown, a: unknown, b: unknown) => {
    if (!deps.fromAppPage(event)) return;
    const sender = event.sender;
    // A command may open the first tab (`open` from the chat comes before the panel asks): it waits for the profile's
    // scrollbar style too, the commands of the meantime in the order they came (codex round 1).
    if (!styled) {
      void browserReady(sender).then((browser) => {
        if (browser) runBrowserCommand(browser, command, a, b);
      });
      return;
    }
    const browser = browserFor(sender);
    if (browser) runBrowserCommand(browser, command, a, b);
  });
  const trackAction = pageActionTracker(cancelBrowserAction);
  ipcMain.on(IPC.browserCancel, (event, id: unknown) => {
    if (!deps.fromAppPage(event) || typeof id !== "string") return;
    cancelBrowserAction(id);
  });
  ipcMain.on(IPC.browserBounds, (event, raw: unknown) => {
    if (!deps.fromAppPage(event)) return;
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win) return;
    const bounds = parseBounds(raw);
    const browser = browsers.get(win.id);
    if (browser) {
      browser.setBounds(bounds);
      return;
    }
    // No browser yet (the area comes before the first `state`): kept until it is made.
    const winId = win.id;
    if (!pendingBounds.has(winId)) win.once("closed", () => pendingBounds.delete(winId));
    pendingBounds.set(winId, bounds);
  });
  ipcMain.handle(IPC.browserAction, async (event, request: unknown): Promise<BrowserActionResult> => {
    if (!deps.fromAppPage(event)) return { ok: false, error: { code: "failed", message: "the browser is for the app window only" } };
    // The app page that asked holds the daemon connection: when it reloads or its process dies, its actions still
    // waiting in a tab's queue must not run (BRW-164, codex round 1); the daemon already counts them as failed.
    const id = request && typeof request === "object" ? (request as { id?: unknown }).id : undefined;
    const untrack = typeof id === "string" ? trackAction(event.sender, id) : () => {};
    try {
      const browser = await browserReady(event.sender);
      if (!browser) return { ok: false, error: { code: "no_tab", message: "the app window is closed" } };
      return await runWindowBrowserAction(browser, request);
    } finally {
      untrack();
    }
  });
  ipcMain.handle(IPC.browserClear, async (event) => {
    if (!deps.fromAppPage(event)) throw new Error("the browser is for the app window only");
    try {
      const ses = profile();
      // A sign-in popup may hold a login in memory and has no page to load again: it closes first, and none opens
      // until the clear is over.
      const resume = [...popups.values()].map((p) => p.suspend());
      try {
        await ses.clearStorageData();
        await ses.clearCache();
        await ses.clearAuthCache();
      } finally {
        for (const r of resume) r();
      }
      // The open pages may hold a login in memory: each loads again, in a fresh context, on the cleared profile.
      for (const browser of browsers.values()) browser.reloadAll();
      deps.saveUrl(null);
      return true;
    } catch (err) {
      console.error("cannot clear the browser's data:", err);
      return false;
    }
  });
  return {
    async openDrawing(sender, url) {
      try {
        drawingSession = await drawingProfile();
      } catch (err) {
        console.error("cannot set up the drawings' session:", err);
        return false;
      }
      const browser = browserFor(sender);
      if (!browser) return false;
      try {
        return browser.openDrawing(url) !== null;
      } catch (err) {
        console.error("cannot open the drawing in the browser:", err);
        return false;
      }
    },
  };
}
