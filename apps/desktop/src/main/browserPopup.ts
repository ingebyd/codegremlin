// Sign-in popups of the built-in browser (BRW-161, docs/prd/browser.md): a page's `window.open` with window features
// («Sign in with Google», GitHub, Apple) becomes a small window of its own over the app window, so `window.opener`
// stays and the sign-in can answer the page that opened it. The popup's page is the same kind of page as a tab: the
// browser's profile, no preload, no Node, sandbox, context isolation, http(s) only, no fullscreen, every permission
// refused (the profile's handlers). Above it, a strip main draws shows the page's address, read only, so the user sees
// on which site a password goes in; the page never reaches the strip. The popup closes on `window.close()`, by the
// user, with the tab that opened it and with the app window. The agent never sees it: no automation, not a tab.
import { BrowserWindow, nativeTheme, WebContentsView, type BrowserWindowConstructorOptions, type WebContents } from "electron";
import { markHelperWindow } from "./appWindows";
import { BROWSER_WEB_PREFERENCES, navigationAllowed, type WindowOpenAnswer, type WindowOpenDetails } from "./browser";

/** The height of the address strip above the popup's page, px. */
export const POPUP_STRIP_HEIGHT = 34;
/** At most this many popups of one app window are open at once; a page that asks for more gets tabs. */
export const MAX_POPUPS = 4;
/** The profile of the address strip: in memory, apart from the app window and the browser's. */
const STRIP_PARTITION = "gremlin-popup-strip";

const DEFAULT_SIZE = { width: 520, height: 640 };
const MIN_SIZE = { width: 320, height: 240 };
const MAX_SIZE = { width: 1000, height: 900 };

const clamp = (n: unknown, min: number, max: number, fallback: number): number =>
  typeof n === "number" && Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fallback;

/** The page's size a popup asked for (window features), kept to a sane one. */
export function popupPageSize(options: { width?: unknown; height?: unknown }): { width: number; height: number } {
  return {
    width: clamp(options.width, MIN_SIZE.width, MAX_SIZE.width, DEFAULT_SIZE.width),
    height: clamp(options.height, MIN_SIZE.height, MAX_SIZE.height, DEFAULT_SIZE.height),
  };
}

const escapeHtml = (s: string): string => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/**
 * The strip's page for `url`: a static document (the strip runs no script), the host in bold, the rest of the address
 * after it, a lock for https and the scheme spelled out for anything else. An empty document shows the origin it runs
 * in (`blankOrigin`, the page that opened or wrote it).
 */
export function popupStripHtml(url: string, blankOrigin?: string): string {
  let scheme = "";
  let host = "";
  let rest = url;
  let secure = false;
  // An empty document (`about:blank`) belongs to the page that made it: its origin is the site in control there.
  const shownAs = !/^https?:/i.test(url) && blankOrigin && /^https?:\/\//i.test(blankOrigin) ? blankOrigin : url;
  try {
    const u = new URL(shownAs);
    if (u.protocol === "http:" || u.protocol === "https:") {
      host = u.host;
      secure = u.protocol === "https:";
      rest = shownAs === url ? `${u.pathname}${u.search}` : ` ${url}`;
      if (!secure) scheme = "http://";
    }
  } catch {
    host = "";
  }
  const lock = secure
    ? `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>`
    : "";
  // The host is what tells the site: the path gives way first, and a host too long for the window loses its start, so
  // the registrable domain at its end stays in sight.
  const addr = host
    ? `${scheme ? `<i>${scheme}</i>` : ""}<b><bdi>${escapeHtml(host)}</bdi></b><span>${escapeHtml(rest)}</span>`
    : `<span>${escapeHtml(url)}</span>`;
  return `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(scheme + host || url || "about:blank")}</title><style>
:root { color-scheme: light dark; --bg: #f2f2f0; --fg: #1d1d1f; --dim: #8a8a8e; --line: #d8d8d4; }
@media (prefers-color-scheme: dark) { :root { --bg: #2a2a2d; --fg: #ececec; --dim: #8e8e93; --line: #3a3a3e; } }
html, body { margin: 0; background: var(--bg); overflow: hidden; }
/* The window's own page fills the window; the popup's page covers all of it below the strip. */
body { height: ${POPUP_STRIP_HEIGHT}px; display: flex; align-items: center; gap: 6px; padding: 0 12px; box-sizing: border-box; border-bottom: 1px solid var(--line);
  font: 12px -apple-system, BlinkMacSystemFont, "Helvetica Neue", sans-serif; color: var(--fg); user-select: text; cursor: default; }
svg { flex: none; color: var(--dim); }
.addr { display: flex; min-width: 0; white-space: nowrap; }
i { flex: none; font-style: normal; color: var(--dim); }
b { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; direction: rtl; text-align: left; font-weight: 600; }
span { flex: 0 100000 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; color: var(--dim); }
</style></head><body>${lock}<div class="addr" title="${escapeHtml(url)}">${addr}</div></body></html>`;
}

interface Popup {
  win: BrowserWindow;
  contents: WebContents;
}

export interface BrowserPopupsOptions {
  /** Shows a popup as it opens (the app); false keeps it hidden (the tests on real Electron). */
  show: boolean;
}

/** The sign-in popups of one app window's browser. */
export class BrowserPopups {
  private readonly popups = new Set<Popup>();
  /** Popups asked for whose window is not made yet: they count toward the limit. */
  private pending = 0;
  private closed = false;
  /** Clears of the browser's data under way: no popup opens meanwhile. */
  private suspended = 0;

  constructor(
    private readonly parent: BrowserWindow,
    private readonly options: BrowserPopupsOptions,
  ) {}

  /** The answer that opens a popup on `url`, its own `window.open` answered by `openHandler`; null past the limit. */
  answer(openHandler: (details: WindowOpenDetails) => WindowOpenAnswer): WindowOpenAnswer | null {
    if (this.closed || this.suspended > 0 || this.parent.isDestroyed() || this.popups.size + this.pending >= MAX_POPUPS) return null;
    // Counted from the answer on: a page that opens many at once never gets past the limit. Chromium calls
    // `createWindow` soon after the answer, or never when the open fails; then the count is given back a bit later.
    this.pending++;
    let counted = true;
    const release = () => {
      if (!counted) return;
      counted = false;
      this.pending--;
    };
    const timer = setTimeout(release, 5000);
    return {
      action: "allow",
      outlivesOpener: false,
      // The page's preferences: a tab's, all of them (Electron would only carry over the opener's security ones).
      overrideBrowserWindowOptions: { webPreferences: { ...BROWSER_WEB_PREFERENCES } },
      createWindow: (options: BrowserWindowConstructorOptions & { webContents?: WebContents }) => {
        clearTimeout(timer);
        release();
        if (this.closed || this.suspended > 0 || this.parent.isDestroyed()) {
          // The app window went, or a clear of the data began, in between: no window for it, the page closes.
          const wc = options.webContents!;
          queueMicrotask(() => {
            if (!wc.isDestroyed()) wc.close();
          });
          return wc;
        }
        return this.create(options, openHandler);
      },
    };
  }

  /** The open popups: each one's window and page (test hook; never reaches a page or the agent). */
  list(): { win: BrowserWindow; contents: WebContents }[] {
    return [...this.popups].filter((p) => !p.win.isDestroyed() && !p.contents.isDestroyed()).map((p) => ({ win: p.win, contents: p.contents }));
  }

  /**
   * «Очистить данные браузера» begins: the open popups close (none keeps a login in memory) and none opens until the
   * returned function says the clear is over.
   */
  suspend(): () => void {
    this.suspended++;
    for (const p of [...this.popups]) if (!p.win.isDestroyed()) p.win.destroy();
    let done = false;
    return () => {
      if (done) return;
      done = true;
      this.suspended--;
    };
  }

  /** The window of the popup whose page is `contentsId` (a download's dialog goes on it), if one is. */
  windowOf(contentsId: number): BrowserWindow | null {
    for (const p of this.popups) if (!p.win.isDestroyed() && !p.contents.isDestroyed() && p.contents.id === contentsId) return p.win;
    return null;
  }

  /** The app window closes: every popup goes with it. */
  closeAll(): void {
    this.closed = true;
    for (const p of [...this.popups]) if (!p.win.isDestroyed()) p.win.destroy();
    this.popups.clear();
  }

  private create(options: BrowserWindowConstructorOptions & { webContents?: WebContents }, openHandler: (details: WindowOpenDetails) => WindowOpenAnswer): WebContents {
    const page = popupPageSize(options);
    const size = { width: page.width, height: page.height + POPUP_STRIP_HEIGHT };
    const at = this.parent.getBounds();
    const win = new BrowserWindow({
      parent: this.parent,
      x: Math.round(at.x + (at.width - size.width) / 2),
      y: Math.round(at.y + Math.max(0, (at.height - size.height) / 3)),
      width: size.width,
      height: size.height,
      minWidth: MIN_SIZE.width,
      minHeight: MIN_SIZE.height + POPUP_STRIP_HEIGHT,
      show: false,
      fullscreenable: false,
      useContentSize: true,
      minimizable: false,
      skipTaskbar: true,
      focusable: this.options.show,
      backgroundColor: nativeTheme.shouldUseDarkColors ? "#2a2a2d" : "#f2f2f0",
      // The strip: a static page, no script, no preload, its own throwaway profile.
      webPreferences: {
        partition: STRIP_PARTITION,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        javascript: false,
        webviewTag: false,
        spellcheck: false,
        navigateOnDragDrop: false,
      },
    });
    // Not an app window: a second launch, the Dock, notifications and messages to the pages never take it for the UI.
    markHelperWindow(win);
    const strip = win.webContents;
    strip.setWindowOpenHandler(() => ({ action: "deny" }));
    strip.on("will-navigate", (e) => e.preventDefault());

    // The page: the `webContents` Chromium made for the popup, with the opener's (the tab's) preferences.
    const view = new WebContentsView({ webContents: options.webContents, webPreferences: options.webPreferences });
    const wc = view.webContents;
    win.contentView.addChildView(view);
    const popup: Popup = { win, contents: wc };
    this.popups.add(popup);

    const layout = () => {
      if (win.isDestroyed()) return;
      const b = win.getContentBounds();
      view.setBounds({ x: 0, y: POPUP_STRIP_HEIGHT, width: b.width, height: Math.max(0, b.height - POPUP_STRIP_HEIGHT) });
    };
    layout();
    win.on("resize", layout);

    // The strip says which site the page is. When the site changes, the page stays hidden (no typing into it) until the
    // strip shows the new one; a strip that cannot show it closes the popup.
    let shown = "";
    let shownSite = "";
    let wanted: { url: string; site: string } | null = null;
    const originOf = (): string => {
      try {
        return wc.mainFrame?.origin ?? "";
      } catch {
        return "";
      }
    };
    const showUrl = (href: string) => {
      if (win.isDestroyed()) return;
      const blankOrigin = /^https?:/i.test(href) ? "" : originOf();
      const key = `${href} ${blankOrigin}`;
      if (key === shown) return;
      shown = key;
      let site = blankOrigin;
      try {
        site = /^https?:/i.test(href) ? new URL(href).origin : blankOrigin;
      } catch {
        site = "";
      }
      wanted = { url: `data:text/html;charset=utf-8,${encodeURIComponent(popupStripHtml(href, blankOrigin))}`, site };
      if (site !== shownSite) view.setVisible(false);
      // Its promise may answer for a load it replaced: the strip's own events say when this one is shown.
      strip.loadURL(wanted.url).catch(() => undefined);
    };
    const close = () => {
      if (!win.isDestroyed()) win.destroy();
    };
    strip.on("did-finish-load", () => {
      if (!wanted || strip.getURL() !== wanted.url || win.isDestroyed()) return;
      shownSite = wanted.site;
      view.setVisible(true);
    });
    strip.on("did-fail-load", (_e, code, _d, url, isMainFrame) => {
      // A load replaced by the next one (-3) is no failure; the strip that cannot show the site closes the popup.
      if (isMainFrame && code !== -3 && wanted && url === wanted.url) close();
    });
    // Nothing but what the page has committed: until then (or for good, when the address answers with no page) the
    // window holds an empty document of the page that opened it, not the site asked for.
    showUrl("about:blank");

    // Only http(s) in the popup, as in a tab.
    const guard = (e: { preventDefault(): void }, href: string) => {
      if (!navigationAllowed(href)) e.preventDefault();
    };
    wc.on("will-navigate", guard);
    wc.on("will-redirect", guard);
    wc.setWindowOpenHandler(openHandler as never);
    wc.on("did-navigate", (_e, href) => showUrl(href));
    wc.on("did-navigate-in-page", (_e, href, isMainFrame) => {
      if (isMainFrame) showUrl(href);
    });
    // `window.close()`, the opener's tab closed, the page crashed: the window goes too.
    wc.once("destroyed", close);
    wc.on("render-process-gone", close);
    // The user closed the window: the page goes with it.
    win.once("closed", () => {
      this.popups.delete(popup);
      if (!wc.isDestroyed()) wc.close();
    });
    if (this.options.show) win.show();
    return wc;
  }
}
