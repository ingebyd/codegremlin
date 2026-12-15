// The built-in browser (BRW-154, docs/prd/browser.md): real Chromium tabs (`WebContentsView`) main lays over the
// «Браузер» tab of the right panel. One browser per app window, its tabs in a persistent profile of their own
// (`persist:gremlin-browser`), never the app window's session or the HTML preview's. A browser tab has no preload and
// no Node, runs sandboxed with context isolation, navigates only to http(s) (and `about:blank`), opens a target=_blank
// link as another tab of this browser and a sign-in popup as a small window that keeps `opener` (BRW-161), asks for
// every download, and is refused every permission but the harmless ones. The page of the app only steers it through `browserIpc.ts`; it never reaches a tab's contents.
// Electron is behind small interfaces here, so the logic is tested with fakes (browser.test.ts).
import { randomBytes } from "node:crypto";
import { basename, extname, join } from "node:path";
import { existsSync } from "node:fs";
import { hostPlatform } from "@code-gremlin/client/node";
import type { MessageBoxOptions } from "electron";
import type { BrowserBounds, BrowserState, BrowserTabState } from "../shared/api";
import type { Language } from "../shared/language";
import { webUrl } from "../shared/webUrl";
import { brw154En, brw154Ru } from "../renderer/src/i18n/locales/brw154";
import { drawingSubframeAllowed } from "./drawingPages";
import { SCROLLBAR_CSS } from "./browserScrollbars";

/** The browser's own persistent profile (Decisions): cookies and logins live here, apart from the app window. */
export const BROWSER_PARTITION = "persist:gremlin-browser";

/**
 * Permissions a page gets without asking: none that reach a device, the location, notifications and the like. Not
 * `fullscreen` either: a page over the whole window could pass for the app's own UI; it stays inside the panel.
 */
export const ALLOWED_PERMISSIONS: ReadonlySet<string> = new Set(["clipboard-sanitized-write"]);

/** The largest site icon main fetches for the tab strip, bytes. */
export const FAVICON_MAX_BYTES = 256 * 1024;

/** Web preferences of a browser tab: no preload, no Node, sandbox, isolation, the browser's profile. */
export const BROWSER_WEB_PREFERENCES = {
  partition: BROWSER_PARTITION,
  sandbox: true,
  contextIsolation: true,
  nodeIntegration: false,
  nodeIntegrationInSubFrames: false,
  nodeIntegrationInWorker: false,
  webviewTag: false,
  safeDialogs: true,
  navigateOnDragDrop: false,
  spellcheck: false,
} as const;

/** Whether a browser tab may load `url`: http(s) (no login in it) or an empty page. */
export function navigationAllowed(url: string): boolean {
  return url === "about:blank" || webUrl(url) !== null;
}

/**
 * The user agent of the browser's profile: Electron's without the `Electron/…` token and the app's own, so sites see
 * the Chrome it is (some refuse to sign in on an unknown browser).
 */
export function browserUserAgent(ua: string, appName: string): string {
  const app = appName.replace(/\s+/g, "");
  let out = ua.replace(/\sElectron\/\S+/g, "");
  if (app) out = out.replace(new RegExp(`\\s${app.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/\\S+`, "gi"), "");
  return out.replace(/\s{2,}/g, " ").trim();
}

/** A file name in `dir` that is not taken yet: `name.ext`, then `name (1).ext` and so on; null when none is free. */
export function freeDownloadPath(dir: string, filename: string, exists: (path: string) => boolean = existsSync): string | null {
  const safe = hostPlatform.paths.fileName(basename(filename.replace(/[/\\]/g, "_")).replace(/^\.+/, "")) || "download";
  const ext = extname(safe);
  const stem = ext ? safe.slice(0, -ext.length) : safe;
  let path = join(dir, safe);
  for (let n = 1; exists(path); n++) {
    if (n >= 10000) return null;
    path = join(dir, `${stem} (${n})${ext}`);
  }
  return path;
}

// --- Electron, as far as the browser uses it -------------------------------------------------------------------

type Listener = (...args: any[]) => void;

/** What a page's `window.open` (or a target=_blank link) asks for. */
export interface WindowOpenDetails {
  url: string;
  /** Chromium's: `new-window` when the page gave window features (a size, `popup`), the typical sign-in popup. */
  disposition: string;
  /** A form sent with `method="post"` to a new tab: its body (BRW-164), as Electron gives it. */
  postBody?: { data: unknown[]; contentType: string; boundary?: string };
  /** The page that opened it: its address and referrer policy. */
  referrer?: { url: string; policy: string };
}

/** How a tab's first load goes when it is not a plain GET (a form's POST to a new tab, BRW-164): Electron's options. */
export interface TabLoadOptions {
  postData?: unknown[];
  extraHeaders?: string;
  httpReferrer?: { url: string; policy: string };
}

/** The load of a new tab that keeps a POST form's body, content type and referrer (BRW-164); none for a plain open. */
export function formLoadOptions(details: Pick<WindowOpenDetails, "postBody" | "referrer">): TabLoadOptions | undefined {
  const body = details.postBody;
  if (!body || !Array.isArray(body.data)) return undefined;
  // One header line: nothing from the page may add another.
  const clean = (v: string) => v.replace(/[\r\n]/g, "");
  const type = clean(String(body.contentType ?? "")) + (body.boundary ? `; boundary=${clean(String(body.boundary))}` : "");
  return {
    postData: body.data,
    ...(type ? { extraHeaders: `Content-Type: ${type}` } : {}),
    ...(details.referrer && typeof details.referrer.url === "string" && details.referrer.url ? { httpReferrer: details.referrer } : {}),
  };
}

/** The answer to `window.open`: refused (a tab may open instead), or a popup window main makes itself (BRW-161). */
export type WindowOpenAnswer = { action: "deny" } | { action: "allow"; outlivesOpener: false; overrideBrowserWindowOptions?: object; createWindow: (options: any) => unknown };

/** Whether a page may open a popup window on `url`: http(s), or an empty page it fills in later (`window.open("")`). */
export function popupUrlAllowed(url: string): boolean {
  return url === "" || navigationAllowed(url);
}

/** The part of `WebContents` a browser tab uses. */
export interface TabContents {
  readonly id: number;
  on(event: string, listener: Listener): unknown;
  loadURL(url: string, options?: TabLoadOptions): Promise<void>;
  getURL(): string;
  getTitle(): string;
  isLoading(): boolean;
  isDestroyed(): boolean;
  reload(): void;
  stop(): void;
  close(): void;
  setWindowOpenHandler(handler: (details: WindowOpenDetails) => WindowOpenAnswer): void;
  /** A user style sheet into the open document (BRW-163): never a node of the page. */
  insertCSS(css: string, options: { cssOrigin: "user" }): Promise<string>;
  navigationHistory: { canGoBack(): boolean; canGoForward(): boolean; goBack(): void; goForward(): void };
}

/** The part of `WebContentsView` a browser tab uses. */
export interface TabView {
  readonly webContents: TabContents;
  setBounds(bounds: BrowserBounds): void;
  setVisible(visible: boolean): void;
}

/** The app window that holds the browser. */
export interface BrowserHost {
  addChildView(view: TabView): void;
  removeChildView(view: TabView): void;
  /** The app page's zoom: its CSS px times this are the view's px. */
  zoomFactor(): number;
  /** Sends the state to the app page. */
  send(state: BrowserState): void;
}

/** What a tab shows: the web (the browser's profile), or a drawing of the HTML preview (BRW-158, `drawingPages.ts`). */
export type TabKind = "web" | "drawing";

export interface BrowserDeps {
  host: BrowserHost;
  /** A tab's view: a web page in the browser's profile, or a drawing in the drawings' session, without network. */
  createView(kind: TabKind): TabView;
  /** The address remembered from the last run (`BrowserPrefs.lastUrl`). */
  lastUrl(): string | null;
  /** Remembers the open tab's address. */
  saveUrl(url: string): void;
  /** The site's icon as a `data:` URL, fetched in the browser's profile; null when there is none worth showing. */
  fetchFavicon(url: string): Promise<string | null>;
  /** Opens an http(s) address in the system's browser. */
  openExternal(url: string): void;
  /**
   * A popup window for a page's `window.open` with window features (BRW-161): the `allow` answer that makes it, its
   * own `window.open` answered by `openHandler`; null when none may open now (refused: never a tab the agent could
   * read). Without it, popups open as tabs.
   */
  popup?(openHandler: (details: WindowOpenDetails) => WindowOpenAnswer): WindowOpenAnswer | null;
}

interface Tab {
  id: string;
  view: TabView;
  /** A drawing's tab (BRW-158): it only ever shows its drawing. */
  drawing: boolean;
  title: string;
  favicon: string | null;
  error: string | null;
  /** The address asked for, until the page commits one (a load that fails still shows what was typed). */
  pending: string;
}

/** The size of a tab never shown yet, window px (a common laptop viewport). */
export const HIDDEN_TAB_BOUNDS: BrowserBounds = { x: 0, y: 0, width: 1280, height: 800 };

/** Chromium's error code of a load the user (or a new load) stopped: not an error to show. */
const ERR_ABORTED = -3;

/** This launch of the app, in tab ids: an id from an earlier launch, kept in a transcript, names no tab now (BRW-164). */
const LAUNCH_TAG = randomBytes(6).toString("hex");
/** Tabs of every window of this launch: an id from one window's browser names no tab of another (BRW-164). */
let tabSeq = 0;

/** The browser of one app window: its tabs, which one is open, where the open one's page goes. */
export class WindowBrowser {
  private readonly tabs = new Map<string, Tab>();
  private order: string[] = [];
  private active: string | null = null;
  private bounds: BrowserBounds | null = null;
  /** The last place a page was shown, window px: a new tab gets this size while hidden. */
  private viewBounds: BrowserBounds | null = null;
  private started = false;
  private destroyed = false;
  private sendQueued = false;
  /** Off after «Очистить данные браузера» until the user goes somewhere: the reloads must not remember an address again. */
  private remember = true;

  constructor(private readonly deps: BrowserDeps) {}

  /** The tabs; the first call opens one on the remembered address (the browser stays empty until the tab shows). */
  state(): BrowserState {
    if (!this.started && !this.destroyed) {
      this.started = true;
      if (this.tabs.size === 0) this.newTab(this.deps.lastUrl() ?? undefined);
    }
    return this.snapshot();
  }

  /**
   * A new tab, on `url` when it is an http(s) address, else empty; the open one unless `background`. `options`: how
   * that first load goes (a form's POST, BRW-164).
   */
  newTab(url?: string, background = false, options?: TabLoadOptions): string | null {
    if (this.destroyed) return null;
    this.remember = true;
    this.started = true;
    const tab = this.addTab("web", background);
    const href = url === undefined ? null : webUrl(url);
    if (href) this.load(tab, href, options);
    this.layout();
    this.changed();
    return tab.id;
  }

  /**
   * A drawing of the HTML preview (BRW-158), `url` from `DrawingPages`, made the open tab: the tab that shows it already
   * loads it again (the agent may have changed the file), else a new drawing tab opens on it. Null when the browser is
   * closed.
   */
  openDrawing(url: string): string | null {
    if (this.destroyed) return null;
    this.started = true;
    // The drawing's address without a fragment: a deck that moved to `#slide-3` is still the same drawing.
    const bare = (u: string) => u.split("#")[0];
    for (const tab of this.tabs.values()) {
      if (!tab.drawing || bare(this.urlOf(tab)) !== bare(url)) continue;
      this.active = tab.id;
      this.load(tab, url);
      this.layout();
      this.changed();
      return tab.id;
    }
    const tab = this.addTab("drawing", false);
    this.load(tab, url);
    this.layout();
    this.changed();
    return tab.id;
  }

  /**
   * An http(s) address from the app's UI (BRW-158): the web tab already on it is selected and loads it again (the agent
   * may have changed the project), else a new tab opens on it. The browser counts as started: the remembered address of
   * the last run does not open as well. Null when the address is not http(s) or the browser is closed.
   */
  openUrl(url: string): string | null {
    const href = webUrl(url);
    if (!href || this.destroyed) return null;
    this.started = true;
    for (const tab of this.tabs.values()) {
      if (tab.drawing || this.urlOf(tab) !== href) continue;
      this.selectTab(tab.id);
      this.reload(tab.id);
      return tab.id;
    }
    return this.newTab(href);
  }

  /** Whether tab `id` shows a drawing (BRW-158): an address for it opens in a new web tab instead. */
  isDrawing(id: string): boolean {
    return this.tabs.get(id)?.drawing ?? false;
  }

  private addTab(kind: TabKind, background: boolean): Tab {
    const id = `t${LAUNCH_TAG}-${++tabSeq}`;
    const view = this.deps.createView(kind);
    const tab: Tab = { id, view, drawing: kind === "drawing", title: "", favicon: null, error: null, pending: "" };
    this.tabs.set(id, tab);
    this.order.push(id);
    this.wire(tab);
    view.setVisible(false);
    // A size before it is ever shown: the agent may read, click and capture a tab the user does not look at (BRW-156).
    view.setBounds(this.viewBounds ?? HIDDEN_TAB_BOUNDS);
    this.deps.host.addChildView(view);
    if (!background || this.active === null) this.active = id;
    return tab;
  }

  closeTab(id: string): void {
    const tab = this.tabs.get(id);
    if (!tab) return;
    const at = this.order.indexOf(id);
    this.order.splice(at, 1);
    this.tabs.delete(id);
    if (this.active === id) this.active = this.order[Math.min(at, this.order.length - 1)] ?? null;
    this.dispose(tab);
    this.layout();
    this.rememberActive();
    this.changed();
  }

  selectTab(id: string): void {
    if (!this.tabs.has(id) || this.active === id) return;
    this.remember = true;
    this.active = id;
    this.layout();
    this.rememberActive();
    this.changed();
  }

  /**
   * Loads `url` in the tab when it is an http(s) address; anything else is ignored. True when the load started. A
   * drawing's tab keeps its drawing: the address opens in a new web tab.
   */
  navigate(id: string, url: string): boolean {
    const tab = this.tabs.get(id);
    const href = webUrl(url);
    if (!tab || !href) return false;
    if (tab.drawing) return this.newTab(href) !== null;
    this.remember = true;
    this.load(tab, href);
    return true;
  }

  /** True when there was a page to go back to. */
  back(id: string): boolean {
    const h = this.contents(id)?.navigationHistory;
    if (!h?.canGoBack()) return false;
    h.goBack();
    return true;
  }

  /** True when there was a page to go forward to. */
  forward(id: string): boolean {
    const h = this.contents(id)?.navigationHistory;
    if (!h?.canGoForward()) return false;
    h.goForward();
    return true;
  }

  /** The open tab's id, or null when there is none. */
  activeTabId(): string | null {
    return this.active;
  }

  reload(id: string): void {
    const tab = this.tabs.get(id);
    if (!tab) return;
    // A page that failed to load, or a first load stopped before anything opened: try the address again.
    const wc = this.contents(id);
    const opened = wc ? wc.getURL() !== "" && wc.getURL() !== "about:blank" : false;
    if (tab.pending && (tab.error || !opened)) this.load(tab, tab.pending);
    else wc?.reload();
  }

  stop(id: string): void {
    this.contents(id)?.stop();
  }

  /** «Открыть в системном браузере»: the tab's address, only http(s). */
  openExternal(id: string): void {
    const tab = this.tabs.get(id);
    const href = tab ? webUrl(this.urlOf(tab)) : null;
    if (href) this.deps.openExternal(href);
  }

  /** Where the open tab's page goes, CSS px of the app page; null hides it. */
  setBounds(bounds: BrowserBounds | null): void {
    this.bounds = bounds;
    this.layout();
  }

  /**
   * The `webContents` of a tab by its id, or null (test hook for the automation of BRW-156: main only, never
   * exposed to a page).
   */
  webContentsOf(id: string): TabContents | null {
    return this.contents(id);
  }

  /** Whether `contentsId` is the `webContents` of one of this browser's tabs. */
  owns(contentsId: number): boolean {
    for (const tab of this.tabs.values()) if (!tab.view.webContents.isDestroyed() && tab.view.webContents.id === contentsId) return true;
    return false;
  }

  /** Every tab loads its page again (after «Очистить данные браузера»). */
  reloadAll(): void {
    this.remember = false;
    for (const tab of this.tabs.values()) {
      const wc = tab.view.webContents;
      if (wc.isDestroyed()) continue;
      if (tab.error && tab.pending) this.load(tab, tab.pending);
      else if (wc.getURL()) wc.reload();
    }
  }

  /** The window closes: every tab goes with it. */
  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    for (const tab of this.tabs.values()) this.dispose(tab, false);
    this.tabs.clear();
    this.order = [];
    this.active = null;
  }

  private contents(id: string): TabContents | null {
    const wc = this.tabs.get(id)?.view.webContents;
    return wc && !wc.isDestroyed() ? wc : null;
  }

  private load(tab: Tab, href: string, options?: TabLoadOptions): void {
    tab.pending = href;
    tab.error = null;
    const wc = tab.view.webContents;
    if (wc.isDestroyed()) return;
    // A refused or failed load comes back as `did-fail-load`; the promise only says the same again.
    (options ? wc.loadURL(href, options) : wc.loadURL(href)).catch(() => undefined);
    this.layout();
    this.changed();
  }

  private urlOf(tab: Tab): string {
    const wc = tab.view.webContents;
    const url = wc.isDestroyed() ? "" : wc.getURL();
    return url && url !== "about:blank" ? url : tab.pending;
  }

  private wire(tab: Tab): void {
    const wc = tab.view.webContents;
    const update = () => this.changed();
    if (tab.drawing) {
      // A drawing stays the text main gave it (BRW-158): nothing the page starts loads another document, in the tab or
      // in a frame, and it opens no window (a link with the page's data in its address would carry it out).
      const refuse = (e: { preventDefault(): void }) => e.preventDefault();
      wc.on("will-navigate", refuse);
      wc.on("will-redirect", refuse);
      wc.on("will-frame-navigate", (e: { preventDefault(): void; isMainFrame: boolean; url: string }) => {
        if (e.isMainFrame || !drawingSubframeAllowed(e.url)) e.preventDefault();
      });
      wc.setWindowOpenHandler(() => ({ action: "deny" }));
      // The app's scrollbars (BRW-163): no extension matches a drawing's address, so each document gets the sheet here.
      wc.on("did-navigate", () => {
        if (!wc.isDestroyed()) wc.insertCSS(SCROLLBAR_CSS, { cssOrigin: "user" }).catch(() => undefined);
      });
    } else {
      // Only http(s) in a tab: a link or a script never loads a `file:`, an app scheme or the like there.
      const guard = (e: { preventDefault(): void }, url: string) => {
        if (!navigationAllowed(url)) e.preventDefault();
      };
      wc.on("will-navigate", guard);
      wc.on("will-redirect", guard);
      wc.setWindowOpenHandler(this.openWindow);
    }
    wc.on("did-start-loading", () => {
      tab.error = null;
      update();
    });
    wc.on("did-stop-loading", update);
    wc.on("did-navigate", (_e: unknown, url: string) => {
      tab.pending = url;
      tab.favicon = null;
      if (tab.id === this.active) this.rememberActive();
      this.layout();
      update();
    });
    wc.on("did-navigate-in-page", (_e: unknown, url: string, isMainFrame: boolean) => {
      if (!isMainFrame) return;
      tab.pending = url;
      if (tab.id === this.active) this.rememberActive();
      update();
    });
    wc.on("did-fail-load", (_e: unknown, code: number, description: string, url: string, isMainFrame: boolean) => {
      if (!isMainFrame || code === ERR_ABORTED) return;
      tab.error = description || `ERR_${code}`;
      if (url) tab.pending = url;
      this.layout();
      update();
    });
    wc.on("page-title-updated", (_e: unknown, title: string) => {
      tab.title = title;
      update();
    });
    wc.on("page-favicon-updated", (_e: unknown, icons: string[]) => {
      // A drawing's icon only from its own text (`data:`): main fetching an address the page named would take the page
      // to the network (BRW-158).
      const icon = icons.find((u) => (!tab.drawing && webUrl(u) !== null) || u.startsWith("data:image/"));
      if (!icon) return;
      const forUrl = this.urlOf(tab);
      void this.deps.fetchFavicon(icon).then((data) => {
        // Still the same page of a tab that is still open.
        if (!this.tabs.has(tab.id) || this.urlOf(tab) !== forUrl) return;
        tab.favicon = data;
        update();
      });
    });
    wc.on("render-process-gone", () => {
      tab.error = "ERR_RENDERER_GONE";
      this.layout();
      update();
    });
  }

  /**
   * A page's `window.open` (a tab's or a popup's). With window features (a sign-in popup, BRW-161): a small window of
   * its own that keeps `window.opener`, so the sign-in can answer the page; none when none may open now. A
   * target=_blank link: another tab of this browser. Anything but http(s) opens nothing.
   */
  private readonly openWindow = ({ url, disposition, postBody, referrer }: WindowOpenDetails): WindowOpenAnswer => {
    if (this.destroyed) return { action: "deny" };
    if (disposition === "new-window" && this.deps.popup) {
      // A sign-in page never becomes a tab: there it would lose its opener and be open to the agent.
      return (popupUrlAllowed(url) && this.deps.popup(this.openWindow)) || { action: "deny" };
    }
    // A form's POST keeps its body in the tab (BRW-164): denied here, it would be sent again as a GET without its data.
    const options = formLoadOptions({ postBody, referrer });
    if (webUrl(url)) queueMicrotask(() => this.newTab(url, disposition === "background-tab", options));
    return { action: "deny" };
  };

  /** Shows the open tab's page where the app page says, hides the others. */
  private layout(): void {
    if (this.destroyed) return;
    for (const tab of this.tabs.values()) {
      const shown = tab.id === this.active && this.bounds !== null && !tab.error && this.urlOf(tab) !== "";
      if (shown) {
        const zoom = this.deps.host.zoomFactor() || 1;
        const b = this.bounds!;
        this.viewBounds = { x: Math.round(b.x * zoom), y: Math.round(b.y * zoom), width: Math.max(0, Math.round(b.width * zoom)), height: Math.max(0, Math.round(b.height * zoom)) };
        tab.view.setBounds(this.viewBounds);
      }
      tab.view.setVisible(shown);
    }
  }

  private rememberActive(): void {
    if (!this.remember) return;
    const tab = this.active ? this.tabs.get(this.active) : undefined;
    const href = tab ? webUrl(this.urlOf(tab)) : null;
    if (href) this.deps.saveUrl(href);
  }

  private dispose(tab: Tab, detach = true): void {
    if (detach) this.deps.host.removeChildView(tab.view);
    const wc = tab.view.webContents;
    if (!wc.isDestroyed()) wc.close();
  }

  /** Sends the state once per turn of the event loop, however many events came. */
  private changed(): void {
    if (this.sendQueued || this.destroyed) return;
    this.sendQueued = true;
    queueMicrotask(() => {
      this.sendQueued = false;
      if (!this.destroyed) this.deps.host.send(this.snapshot());
    });
  }

  private snapshot(): BrowserState {
    const tabs: BrowserTabState[] = this.order.map((id) => {
      const tab = this.tabs.get(id)!;
      const wc = tab.view.webContents;
      const alive = !wc.isDestroyed();
      return {
        id,
        url: this.urlOf(tab),
        title: tab.title,
        favicon: tab.favicon,
        loading: alive && wc.isLoading(),
        canGoBack: alive && wc.navigationHistory.canGoBack(),
        canGoForward: alive && wc.navigationHistory.canGoForward(),
        error: tab.error,
      };
    });
    return { tabs, activeId: this.active };
  }
}

// --- The profile --------------------------------------------------------------------------------------------------

/** The part of `DownloadItem` the confirmation uses. */
export interface DownloadLike {
  getFilename(): string;
  getURL(): string;
  getTotalBytes(): number;
  /** `done`: finished, cancelled or interrupted. */
  once(event: "done", listener: () => void): unknown;
  setSavePath(path: string): void;
  pause(): void;
  resume(): void;
  cancel(): void;
}

/** The part of `Session` the browser sets up. */
export interface BrowserSessionLike {
  setPermissionRequestHandler(handler: ((wc: unknown, permission: string, callback: (granted: boolean) => void) => void) | null): void;
  setPermissionCheckHandler(handler: ((wc: unknown, permission: string) => boolean) | null): void;
  setDevicePermissionHandler(handler: ((details: unknown) => boolean) | null): void;
  setDisplayMediaRequestHandler(handler: ((request: unknown, callback: (streams: Record<string, never>) => void) => void) | null): void;
  setUserAgent(ua: string): void;
  getUserAgent(): string;
  on(event: "will-download", listener: (event: { preventDefault(): void }, item: DownloadLike, wc: { id: number } | null) => void): unknown;
}

export interface DownloadRequest {
  filename: string;
  url: string;
  /** Bytes, 0 when the server did not say. */
  size: number;
  /** Where it would be saved. */
  path: string;
  /** The tab that started it. */
  contentsId: number | null;
}

export interface BrowserSessionDeps {
  appName: string;
  /** The user's Downloads folder. */
  downloadsDir(): string;
  /** Asks the user; resolves true to save. */
  confirmDownload(request: DownloadRequest): Promise<boolean>;
  exists?(path: string): boolean;
}

/**
 * Sets up the browser's profile once: every permission but `ALLOWED_PERMISSIONS` refused (requests, checks, devices,
 * screen capture), Chrome's user agent, and every download held until the user says to save it in Downloads.
 */
export function setupBrowserSession(ses: BrowserSessionLike, deps: BrowserSessionDeps): void {
  ses.setPermissionRequestHandler((_wc, permission, callback) => callback(ALLOWED_PERMISSIONS.has(permission)));
  ses.setPermissionCheckHandler((_wc, permission) => ALLOWED_PERMISSIONS.has(permission));
  ses.setDevicePermissionHandler(() => false);
  // No screen or window to share: an empty answer refuses the capture.
  ses.setDisplayMediaRequestHandler((_request, callback) => callback({}));
  ses.setUserAgent(browserUserAgent(ses.getUserAgent(), deps.appName));
  // Paths of the downloads under way: two files of the same name never get the same path.
  const reserved = new Set<string>();
  const exists = deps.exists ?? existsSync;
  ses.on("will-download", (event, item, wc) => {
    // The path has to be set now (Electron would show its own dialog otherwise); the bytes wait until the user says.
    const path = freeDownloadPath(deps.downloadsDir(), item.getFilename(), (p) => reserved.has(p) || exists(p));
    if (!path) {
      event.preventDefault();
      return;
    }
    reserved.add(path);
    item.once("done", () => reserved.delete(path));
    item.setSavePath(path);
    item.pause();
    const request: DownloadRequest = { filename: basename(path), url: item.getURL(), size: item.getTotalBytes(), path, contentsId: wc?.id ?? null };
    deps.confirmDownload(request).then(
      (ok) => (ok ? item.resume() : item.cancel()),
      () => item.cancel(),
    );
  });
}

/** Fetches a site icon in the browser's profile as a `data:` URL: an image, at most `FAVICON_MAX_BYTES`. */
export async function fetchFaviconData(url: string, fetch: (url: string) => Promise<Response>): Promise<string | null> {
  if (url.startsWith("data:image/")) return url.length <= FAVICON_MAX_BYTES * 2 ? url : null;
  if (!webUrl(url)) return null;
  try {
    const res = await fetch(url);
    if (!res.ok) return null;
    const type = (res.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
    if (!type.startsWith("image/")) return null;
    const length = Number(res.headers.get("content-length") ?? 0);
    if (length > FAVICON_MAX_BYTES) return null;
    // Read up to the limit and no further: a body larger than it says never fills main's memory.
    const reader = res.body?.getReader();
    if (!reader) return null;
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > FAVICON_MAX_BYTES) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
    const bytes = Buffer.concat(chunks);
    if (bytes.length === 0) return null;
    return `data:${type};base64,${bytes.toString("base64")}`;
  } catch {
    return null;
  }
}

/** A size for the download question: «1.4 MB», «820 KB», «312 B» (the units read the same in both languages). */
export function downloadSize(bytes: number): string {
  if (!(bytes > 0)) return "";
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

/** The native dialog that asks for a download: «Сохранить» first (the answer 0), «Отмена» the cancel. */
export function downloadDialog(lang: Language, request: DownloadRequest): MessageBoxOptions {
  const t = (lang === "en" ? brw154En : brw154Ru).browserDownload;
  let host = "";
  try {
    const u = new URL(request.url);
    // A `blob:` URL carries the page's origin inside it.
    host = u.host || (u.protocol === "blob:" ? new URL(u.pathname).host : "");
  } catch {
    host = "";
  }
  // No host (a `data:` URL): the address itself, cut short.
  if (!host) host = request.url.slice(0, 80);
  const size = downloadSize(request.size);
  return {
    type: "question",
    message: t.title,
    // One pass with a callback: a file name with `$&` or `{{host}}` in it shows as it is.
    detail: t.detail.replace(/\{\{(name|size|host)\}\}/g, (_m, key: string) => (key === "name" ? request.filename : key === "size" ? (size ? ` (${size})` : "") : host)),
    buttons: [t.save, t.cancel],
    defaultId: 0,
    cancelId: 1,
    noLink: true,
  };
}
