// @vitest-environment node
// BRW-154: the built-in browser in main, with Electron's views, contents, session and downloads faked: tabs open and
// close, the page follows the area the app page reports, `window.open` opens a tab, navigation stays on http(s), the
// profile is its own and refuses permissions, downloads wait for the user, the last address is remembered.
import { EventEmitter } from "node:events";
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import type { BrowserBounds, BrowserState } from "../shared/api";
import {
  formLoadOptions,
  ALLOWED_PERMISSIONS,
  BROWSER_PARTITION,
  BROWSER_WEB_PREFERENCES,
  browserUserAgent,
  downloadDialog,
  fetchFaviconData,
  freeDownloadPath,
  navigationAllowed,
  setupBrowserSession,
  WindowBrowser,
  type BrowserSessionLike,
  type DownloadLike,
  type TabView,
  type WindowOpenAnswer,
  type WindowOpenDetails,
} from "./browser";
import { parseBounds, runBrowserCommand } from "./browserIpc";
import { SCROLLBAR_CSS } from "./browserScrollbars";

let nextContentsId = 100;

class FakeContents extends EventEmitter {
  readonly id = nextContentsId++;
  url = "";
  title = "";
  loading = false;
  destroyed = false;
  history: string[] = [];
  at = -1;
  loads: string[] = [];
  openHandler: ((d: WindowOpenDetails) => WindowOpenAnswer) | null = null;
  reloads = 0;
  stops = 0;
  navigationHistory = {
    canGoBack: () => this.at > 0,
    canGoForward: () => this.at < this.history.length - 1,
    goBack: () => this.go(this.at - 1),
    goForward: () => this.go(this.at + 1),
  };
  loadOptions: unknown[] = [];
  loadURL(url: string, options?: unknown) {
    this.loads.push(url);
    this.loadOptions.push(options);
    return Promise.resolve();
  }
  /** What Chromium does when a load commits. */
  commit(url: string) {
    this.history = [...this.history.slice(0, this.at + 1), url];
    this.at = this.history.length - 1;
    this.url = url;
    this.emit("did-navigate", {}, url);
  }
  private go(i: number) {
    this.at = i;
    this.url = this.history[i]!;
    this.emit("did-navigate", {}, this.url);
  }
  getURL() {
    return this.url;
  }
  getTitle() {
    return this.title;
  }
  isLoading() {
    return this.loading;
  }
  isDestroyed() {
    return this.destroyed;
  }
  reload() {
    this.reloads++;
  }
  stop() {
    this.stops++;
  }
  close() {
    this.destroyed = true;
  }
  setWindowOpenHandler(h: FakeContents["openHandler"]) {
    this.openHandler = h;
  }
  inserted: { css: string; origin: string }[] = [];
  insertCSS(css: string, options: { cssOrigin: "user" }) {
    this.inserted.push({ css, origin: options.cssOrigin });
    return Promise.resolve(`key${this.inserted.length}`);
  }
}

class FakeView implements TabView {
  readonly webContents = new FakeContents();
  bounds: BrowserBounds | null = null;
  visible = true;
  setBounds(b: BrowserBounds) {
    this.bounds = b;
  }
  setVisible(v: boolean) {
    this.visible = v;
  }
}

function setup(opts: { lastUrl?: string | null; zoom?: number; favicon?: string | null; popup?: (openHandler: (d: WindowOpenDetails) => WindowOpenAnswer) => WindowOpenAnswer | null } = {}) {
  const views: FakeView[] = [];
  const attached = new Set<FakeView>();
  const sent: BrowserState[] = [];
  const saved: string[] = [];
  const external: string[] = [];
  const browser = new WindowBrowser({
    host: {
      addChildView: (v) => attached.add(v as FakeView),
      removeChildView: (v) => attached.delete(v as FakeView),
      zoomFactor: () => opts.zoom ?? 1,
      send: (s) => sent.push(s),
    },
    createView: () => {
      const v = new FakeView();
      views.push(v);
      return v;
    },
    lastUrl: () => opts.lastUrl ?? null,
    saveUrl: (u) => saved.push(u),
    fetchFavicon: async () => opts.favicon ?? null,
    openExternal: (u) => external.push(u),
    popup: opts.popup,
  });
  return { browser, views, attached, sent, saved, external };
}

const flush = () => new Promise<void>((r) => setTimeout(r, 0));
const AREA = { x: 900, y: 120, width: 400, height: 600 };

describe("tabs", () => {
  test("the first ask opens one tab on the last address; nothing before it", () => {
    const { browser, views } = setup({ lastUrl: "https://example.com/docs" });
    expect(views).toHaveLength(0);
    const st = browser.state();
    expect(st.tabs).toHaveLength(1);
    expect(st.activeId).toBe(st.tabs[0]!.id);
    expect(views[0]!.webContents.loads).toEqual(["https://example.com/docs"]);
    expect(st.tabs[0]!.url).toBe("https://example.com/docs");
    // Asked again: no second tab.
    expect(browser.state().tabs).toHaveLength(1);
  });

  test("without a remembered address the first tab is empty and its page stays hidden", () => {
    const { browser, views } = setup();
    const st = browser.state();
    expect(st.tabs[0]!.url).toBe("");
    browser.setBounds(AREA);
    expect(views[0]!.webContents.loads).toEqual([]);
    expect(views[0]!.visible).toBe(false);
  });

  test("«+» opens and selects a tab, «×» closes it and its contents, the neighbour becomes the open one", async () => {
    const { browser, views, attached, sent } = setup();
    const first = browser.state().activeId!;
    const second = browser.newTab("https://a.test/")!;
    expect(browser.state().activeId).toBe(second);
    expect(attached.size).toBe(2);
    const third = browser.newTab()!;
    browser.selectTab(second);
    browser.closeTab(second);
    expect(views[1]!.webContents.destroyed).toBe(true);
    expect(attached.has(views[1]!)).toBe(false);
    expect(browser.state().tabs.map((x) => x.id)).toEqual([first, third]);
    expect(browser.state().activeId).toBe(third);
    browser.closeTab(third);
    browser.closeTab(first);
    expect(browser.state()).toEqual({ tabs: [], activeId: null });
    await flush();
    expect(sent.at(-1)).toEqual({ tabs: [], activeId: null });
  });

  test("only http(s) addresses load: a file:, a javascript: or a login in the URL are ignored", () => {
    const { browser, views } = setup();
    const id = browser.state().activeId!;
    for (const bad of ["file:///etc/passwd", "javascript:alert(1)", "https://user:pw@example.com/", "gremlin-preview://x/", "chrome://gpu"]) browser.navigate(id, bad);
    expect(browser.newTab("file:///etc/hosts")).not.toBeNull();
    expect(views.flatMap((v) => v.webContents.loads)).toEqual([]);
    browser.navigate(id, "http://localhost:5173/");
    expect(views[0]!.webContents.loads).toEqual(["http://localhost:5173/"]);
  });

  test("back, forward, reload and stop reach the open tab; the state says what is possible", async () => {
    const { browser, views, sent } = setup();
    const id = browser.state().activeId!;
    const wc = views[0]!.webContents;
    wc.commit("https://one.test/");
    wc.commit("https://two.test/");
    await flush();
    expect(sent.at(-1)!.tabs[0]).toMatchObject({ url: "https://two.test/", canGoBack: true, canGoForward: false });
    browser.back(id);
    expect(wc.url).toBe("https://one.test/");
    browser.forward(id);
    expect(wc.url).toBe("https://two.test/");
    browser.reload(id);
    browser.stop(id);
    expect([wc.reloads, wc.stops]).toEqual([1, 1]);
  });

  test("title, loading and a failed load show in the state; the page hides over a failure; reload tries again", async () => {
    const { browser, views, sent } = setup();
    const id = browser.state().activeId!;
    browser.setBounds(AREA);
    const wc = views[0]!.webContents;
    browser.navigate(id, "https://nope.invalid/");
    wc.loading = true;
    wc.emit("did-start-loading");
    await flush();
    expect(sent.at(-1)!.tabs[0]).toMatchObject({ loading: true, url: "https://nope.invalid/" });
    wc.loading = false;
    wc.emit("did-fail-load", {}, -105, "ERR_NAME_NOT_RESOLVED", "https://nope.invalid/", true);
    await flush();
    expect(sent.at(-1)!.tabs[0]).toMatchObject({ loading: false, error: "ERR_NAME_NOT_RESOLVED" });
    expect(views[0]!.visible).toBe(false);
    browser.reload(id);
    expect(wc.loads).toEqual(["https://nope.invalid/", "https://nope.invalid/"]);
    wc.commit("https://nope.invalid/");
    wc.emit("page-title-updated", {}, "Hello");
    await flush();
    expect(sent.at(-1)!.tabs[0]).toMatchObject({ error: null, title: "Hello" });
    expect(views[0]!.visible).toBe(true);
    // An aborted load (another load replaced it) is no error.
    wc.emit("did-fail-load", {}, -3, "ERR_ABORTED", "https://x.test/", true);
    await flush();
    expect(sent.at(-1)!.tabs[0]!.error).toBeNull();
  });

  test("a site icon comes as a data: URL from the fetch, not the remote address", async () => {
    const { browser, views, sent } = setup({ favicon: "data:image/png;base64,AAAA" });
    browser.state();
    const wc = views[0]!.webContents;
    wc.commit("https://site.test/");
    wc.emit("page-favicon-updated", {}, ["https://site.test/favicon.ico"]);
    await flush();
    await flush();
    expect(sent.at(-1)!.tabs[0]!.favicon).toBe("data:image/png;base64,AAAA");
  });

  test("«Открыть в системном браузере» opens the tab's http(s) address only", () => {
    const { browser, views, external } = setup();
    const id = browser.state().activeId!;
    browser.openExternal(id);
    expect(external).toEqual([]);
    views[0]!.webContents.commit("https://docs.test/page?q=1");
    browser.openExternal(id);
    expect(external).toEqual(["https://docs.test/page?q=1"]);
  });

  test("the last address: remembered on navigation and tab switches of the open tab, never a non-web one", () => {
    const { browser, views, saved } = setup();
    browser.state();
    views[0]!.webContents.commit("https://first.test/");
    const other = browser.newTab()!;
    views[1]!.webContents.commit("https://second.test/");
    browser.selectTab(browser.state().tabs[0]!.id);
    views[1]!.webContents.commit("https://background.test/");
    expect(saved).toEqual(["https://first.test/", "https://second.test/", "https://first.test/"]);
    expect(other).toBeTruthy();
  });

  test("after the data is cleared every open page loads again; a failed one tries its address again", () => {
    const { browser, views } = setup({ lastUrl: "https://a.test/" });
    const id = browser.state().activeId!;
    views[0]!.webContents.commit("https://a.test/");
    browser.newTab("https://b.test/");
    views[1]!.webContents.emit("did-fail-load", {}, -105, "ERR_NAME_NOT_RESOLVED", "https://b.test/", true);
    browser.newTab();
    browser.reloadAll();
    expect(views[0]!.webContents.reloads).toBe(1);
    expect(views[1]!.webContents.loads).toEqual(["https://b.test/", "https://b.test/"]);
    expect(views[2]!.webContents.reloads + views[2]!.webContents.loads.length).toBe(0);
    expect(browser.state().tabs[0]!.id).toBe(id);
  });

  test("tab ids are unique across the windows of the app: one window's id names no tab of another (BRW-164)", () => {
    const a = setup({ lastUrl: "https://a.test/" });
    const b = setup({ lastUrl: "https://a.test/" });
    const idA = a.browser.state().activeId!;
    const idB = b.browser.state().activeId!;
    expect(idA).toMatch(/^t[0-9a-f]{12}-\d+$/);
    expect(idB).not.toBe(idA);
    expect(b.browser.webContentsOf(idA)).toBeNull();
    expect(a.browser.webContentsOf(idB)).toBeNull();
  });

  test("after clearing, the reloads remember no address; the user's next step does", () => {
    const { browser, views, saved } = setup({ lastUrl: "https://a.test/" });
    const id = browser.state().activeId!;
    views[0]!.webContents.commit("https://a.test/");
    saved.length = 0;
    browser.reloadAll();
    views[0]!.webContents.commit("https://a.test/");
    expect(saved).toEqual([]);
    browser.navigate(id, "https://b.test/");
    views[0]!.webContents.commit("https://b.test/");
    expect(saved).toEqual(["https://b.test/"]);
  });

  test("a first load stopped before the page opened: reload loads the address again", () => {
    const { browser, views } = setup();
    const id = browser.state().activeId!;
    browser.navigate(id, "https://slow.test/");
    views[0]!.webContents.emit("did-fail-load", {}, -3, "ERR_ABORTED", "https://slow.test/", true);
    browser.reload(id);
    expect(views[0]!.webContents.loads).toEqual(["https://slow.test/", "https://slow.test/"]);
    expect(views[0]!.webContents.reloads).toBe(0);
  });

  test("the window closes: every tab's contents close and the browser stops", () => {
    const { browser, views } = setup();
    browser.state();
    browser.newTab("https://a.test/");
    browser.destroy();
    expect(views.every((v) => v.webContents.destroyed)).toBe(true);
    expect(browser.newTab("https://b.test/")).toBeNull();
  });

  test("test hook: a tab's webContents by its id, null for an unknown or closed one", () => {
    const { browser, views } = setup();
    const id = browser.state().activeId!;
    expect(browser.webContentsOf(id)).toBe(views[0]!.webContents);
    expect(browser.owns(views[0]!.webContents.id)).toBe(true);
    expect(browser.webContentsOf("t999")).toBeNull();
    browser.closeTab(id);
    expect(browser.webContentsOf(id)).toBeNull();
  });
});

describe("the page's area", () => {
  test("the open tab's page follows the reported area (zoomed), the others stay hidden, null hides it", () => {
    const { browser, views } = setup({ lastUrl: "https://a.test/", zoom: 1.25 });
    browser.state();
    browser.newTab("https://b.test/");
    browser.setBounds(AREA);
    expect(views[1]!.visible).toBe(true);
    expect(views[1]!.bounds).toEqual({ x: 1125, y: 150, width: 500, height: 750 });
    expect(views[0]!.visible).toBe(false);
    // The panel's edge was dragged.
    browser.setBounds({ ...AREA, x: 700, width: 600 });
    expect(views[1]!.bounds).toEqual({ x: 875, y: 150, width: 750, height: 750 });
    browser.selectTab(browser.state().tabs[0]!.id);
    expect([views[0]!.visible, views[1]!.visible]).toEqual([true, false]);
    browser.setBounds(null);
    expect([views[0]!.visible, views[1]!.visible]).toEqual([false, false]);
  });

  test("parseBounds takes only a sane rectangle", () => {
    expect(parseBounds(AREA)).toEqual(AREA);
    for (const bad of [null, "x", { ...AREA, width: 0 }, { ...AREA, x: Number.NaN }, { ...AREA, height: 1e9 }, { x: 1, y: 2 }]) expect(parseBounds(bad)).toBeNull();
  });
});

describe("navigation guards", () => {
  test("will-navigate and will-redirect stop anything but http(s) and about:blank", () => {
    const { browser, views } = setup();
    browser.state();
    const wc = views[0]!.webContents;
    const tryNav = (event: string, url: string) => {
      const e = { preventDefault: vi.fn() };
      wc.emit(event, e, url);
      return e.preventDefault.mock.calls.length === 0;
    };
    expect(tryNav("will-navigate", "https://ok.test/")).toBe(true);
    expect(tryNav("will-navigate", "about:blank")).toBe(true);
    expect(tryNav("will-navigate", "file:///Users/me/.ssh/id_rsa")).toBe(false);
    expect(tryNav("will-navigate", "vscode://open")).toBe(false);
    expect(tryNav("will-redirect", "file:///etc/passwd")).toBe(false);
    expect(navigationAllowed("http://127.0.0.1:3000/")).toBe(true);
    expect(navigationAllowed("data:text/html,hi")).toBe(false);
  });

  test("window.open opens another tab of the browser, never a window; a background tab leaves the open one", async () => {
    const { browser, views } = setup();
    const first = browser.state().activeId!;
    const open = views[0]!.webContents.openHandler!;
    expect(open({ url: "https://popup.test/", disposition: "new-window" })).toEqual({ action: "deny" });
    await flush();
    const st = browser.state();
    expect(st.tabs).toHaveLength(2);
    expect(st.activeId).toBe(st.tabs[1]!.id);
    expect(views[1]!.webContents.loads).toEqual(["https://popup.test/"]);
    browser.selectTab(first);
    expect(open({ url: "https://bg.test/", disposition: "background-tab" })).toEqual({ action: "deny" });
    await flush();
    expect(browser.state().activeId).toBe(first);
    expect(browser.state().tabs).toHaveLength(3);
    // A non-web popup: refused, no tab.
    expect(open({ url: "file:///etc/passwd", disposition: "new-window" })).toEqual({ action: "deny" });
    await flush();
    expect(browser.state().tabs).toHaveLength(3);
  });

  test("a POST form with target=_blank opens its tab with the body, content type and referrer (BRW-164)", async () => {
    const { browser, views } = setup();
    browser.state();
    const open = views[0]!.webContents.openHandler!;
    const data = [{ type: "rawData", bytes: Buffer.from("q=report&year=2026") }];
    const referrer = { url: "https://form.test/", policy: "strict-origin-when-cross-origin" };
    expect(open({ url: "https://form.test/report", disposition: "foreground-tab", postBody: { data, contentType: "application/x-www-form-urlencoded" }, referrer })).toEqual({ action: "deny" });
    await flush();
    expect(browser.state().tabs).toHaveLength(2);
    expect(views[1]!.webContents.loads).toEqual(["https://form.test/report"]);
    expect(views[1]!.webContents.loadOptions).toEqual([{ postData: data, extraHeaders: "Content-Type: application/x-www-form-urlencoded", httpReferrer: referrer }]);
    // Multipart keeps its boundary; a line break from the page adds no header.
    expect(formLoadOptions({ postBody: { data, contentType: "multipart/form-data", boundary: "----x\r\nX-Evil: 1" } })).toEqual({ postData: data, extraHeaders: "Content-Type: multipart/form-data; boundary=----xX-Evil: 1" });
    // A plain link: a plain load.
    open({ url: "https://link.test/", disposition: "foreground-tab" });
    await flush();
    expect(views[2]!.webContents.loadOptions).toEqual([undefined]);
  });

  test("a popup with window features opens as a popup window (BRW-161); a link to a new tab stays a tab", async () => {
    let asked = 0;
    let left = 2;
    const allow = { action: "allow", outlivesOpener: false, createWindow: () => null } as const;
    let nested: ((d: WindowOpenDetails) => WindowOpenAnswer) | null = null;
    const { browser, views } = setup({
      popup: (openHandler) => {
        asked++;
        nested = openHandler;
        return left-- > 0 ? allow : null;
      },
    });
    browser.state();
    const open = views[0]!.webContents.openHandler!;
    expect(open({ url: "https://accounts.test/signin", disposition: "new-window" })).toBe(allow);
    // An empty popup the page fills in later is a popup too.
    expect(open({ url: "", disposition: "new-window" })).toBe(allow);
    expect(asked).toBe(2);
    // target=_blank: a tab, no popup asked for.
    expect(open({ url: "https://link.test/", disposition: "foreground-tab" })).toEqual({ action: "deny" });
    // Not a web address: neither.
    expect(open({ url: "file:///etc/passwd", disposition: "new-window" })).toEqual({ action: "deny" });
    expect(open({ url: "javascript:alert(1)", disposition: "new-window" })).toEqual({ action: "deny" });
    expect(asked).toBe(2);
    // Past the limit (the popup's own window.open goes the same way): refused, and never a tab the agent could read.
    expect(nested!({ url: "https://second.test/", disposition: "new-window" })).toEqual({ action: "deny" });
    expect(asked).toBe(3);
    await flush();
    expect(browser.state().tabs.map((t) => t.url)).toEqual(["", "https://link.test/"]);
    browser.destroy();
    expect(nested!({ url: "https://after.test/", disposition: "new-window" })).toEqual({ action: "deny" });
  });

  test("the page's commands: only known ones with string arguments", () => {
    const { browser, views } = setup();
    const id = browser.state().activeId!;
    runBrowserCommand(browser, "navigate", id, "https://cmd.test/");
    runBrowserCommand(browser, "navigate", id, 42);
    runBrowserCommand(browser, "eval", id, "x");
    runBrowserCommand(browser, "new", "https://new.test/", undefined);
    expect(views[0]!.webContents.loads).toEqual(["https://cmd.test/"]);
    expect(views[1]!.webContents.loads).toEqual(["https://new.test/"]);
    runBrowserCommand(browser, "close", id, undefined);
    expect(browser.state().tabs).toHaveLength(1);
  });
});

describe("the app's scrollbars (BRW-163)", () => {
  test("a drawing's tab inserts the style as a user sheet after each load; a web tab leaves it to the profile", async () => {
    const { browser, views } = setup();
    const web = browser.newTab("https://example.com/")!;
    browser.openDrawing("gremlin-drawing://drawing/x/index.html");
    const [webView, drawingView] = views as [FakeView, FakeView];
    expect(browser.isDrawing(web)).toBe(false);
    webView.webContents.commit("https://example.com/");
    drawingView.webContents.commit("gremlin-drawing://drawing/x/index.html");
    expect(webView.webContents.inserted).toEqual([]);
    expect(drawingView.webContents.inserted).toEqual([{ css: SCROLLBAR_CSS, origin: "user" }]);
    drawingView.webContents.commit("gremlin-drawing://drawing/x/index.html");
    expect(drawingView.webContents.inserted).toHaveLength(2);
    // A tab closed before the load commits inserts nothing.
    drawingView.webContents.destroyed = true;
    drawingView.webContents.commit("gremlin-drawing://drawing/x/index.html");
    expect(drawingView.webContents.inserted).toHaveLength(2);
  });
});

describe("the profile", () => {
  test("a tab's web preferences: the browser's partition, sandbox, isolation, no Node, no preload, no webview", () => {
    expect(BROWSER_PARTITION).toBe("persist:gremlin-browser");
    expect(BROWSER_WEB_PREFERENCES).toMatchObject({ partition: "persist:gremlin-browser", sandbox: true, contextIsolation: true, nodeIntegration: false, nodeIntegrationInSubFrames: false, webviewTag: false });
    expect("preload" in BROWSER_WEB_PREFERENCES).toBe(false);
  });

  class FakeSession implements BrowserSessionLike {
    request: Parameters<BrowserSessionLike["setPermissionRequestHandler"]>[0] = null;
    check: Parameters<BrowserSessionLike["setPermissionCheckHandler"]>[0] = null;
    device: Parameters<BrowserSessionLike["setDevicePermissionHandler"]>[0] = null;
    display: Parameters<BrowserSessionLike["setDisplayMediaRequestHandler"]>[0] = null;
    ua = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) CodeGremlin/0.5.0 Chrome/140.0.0.0 Electron/45.4.1 Safari/537.36";
    download: ((e: { preventDefault(): void }, item: DownloadLike, wc: { id: number } | null) => void) | null = null;
    setPermissionRequestHandler(h: FakeSession["request"]) {
      this.request = h;
    }
    setPermissionCheckHandler(h: FakeSession["check"]) {
      this.check = h;
    }
    setDevicePermissionHandler(h: FakeSession["device"]) {
      this.device = h;
    }
    setDisplayMediaRequestHandler(h: FakeSession["display"]) {
      this.display = h;
    }
    setUserAgent(ua: string) {
      this.ua = ua;
    }
    getUserAgent() {
      return this.ua;
    }
    on(_event: "will-download", listener: NonNullable<FakeSession["download"]>) {
      this.download = listener;
    }
  }

  class FakeItem implements DownloadLike {
    path = "";
    state: "pending" | "paused" | "resumed" | "cancelled" = "pending";
    constructor(
      private readonly name: string,
      private readonly url = "https://files.test/report.pdf",
    ) {}
    getFilename() {
      return this.name;
    }
    getURL() {
      return this.url;
    }
    getTotalBytes() {
      return 2_400_000;
    }
    setSavePath(p: string) {
      this.path = p;
    }
    pause() {
      this.state = "paused";
    }
    resume() {
      this.state = "resumed";
    }
    cancel() {
      this.state = "cancelled";
      this.finish();
    }
    private ended: (() => void)[] = [];
    once(_e: "done", l: () => void) {
      this.ended.push(l);
    }
    finish() {
      for (const l of this.ended.splice(0)) l();
    }
  }

  function profile(answer: boolean | Error, exists: (p: string) => boolean = () => false) {
    const ses = new FakeSession();
    const asked: unknown[] = [];
    setupBrowserSession(ses, {
      appName: "Code Gremlin",
      downloadsDir: () => "/Users/me/Downloads",
      confirmDownload: async (r) => {
        asked.push(r);
        if (answer instanceof Error) throw answer;
        return answer;
      },
      exists,
    });
    return { ses, asked };
  }

  test("permissions are refused (camera, microphone, location, notifications, devices, screen, fullscreen); clipboard writes are allowed", () => {
    const { ses } = profile(false);
    for (const p of ["media", "geolocation", "notifications", "midi", "midiSysex", "pointerLock", "openExternal", "hid", "serial", "usb", "clipboard-read", "idle-detection", "display-capture", "fullscreen"]) {
      let granted: boolean | null = null;
      ses.request!({}, p, (g) => (granted = g));
      expect([p, granted]).toEqual([p, false]);
      expect([p, ses.check!({}, p)]).toEqual([p, false]);
    }
    for (const p of ALLOWED_PERMISSIONS) {
      let granted: boolean | null = null;
      ses.request!({}, p, (g) => (granted = g));
      expect(granted).toBe(true);
    }
    expect(ses.device!({})).toBe(false);
    let streams: unknown = "none";
    ses.display!({}, (s) => (streams = s));
    expect(streams).toEqual({});
  });

  test("the user agent is Chrome's: no Electron token, no app token", () => {
    const { ses } = profile(false);
    expect(ses.ua).toBe("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36");
    expect(browserUserAgent("A Code-Gremlin/1 Chrome/1 Electron/2 B", "Code Gremlin")).toBe("A Code-Gremlin/1 Chrome/1 B");
  });

  test("a download waits paused until the user says; yes resumes into Downloads, no cancels", async () => {
    const { ses, asked } = profile(true);
    const yes = new FakeItem("report.pdf");
    ses.download!({ preventDefault: vi.fn() }, yes, { id: 7 });
    expect(yes.state).toBe("paused");
    expect(yes.path).toBe(join("/Users/me/Downloads", "report.pdf"));
    await flush();
    expect(yes.state).toBe("resumed");
    expect(asked[0]).toMatchObject({ filename: "report.pdf", url: "https://files.test/report.pdf", size: 2_400_000, contentsId: 7 });

    const { ses: ses2 } = profile(false);
    const no = new FakeItem("evil.dmg");
    ses2.download!({ preventDefault: vi.fn() }, no, null);
    expect(no.state).toBe("paused");
    await flush();
    expect(no.state).toBe("cancelled");

    const { ses: ses3 } = profile(new Error("no window"));
    const failed = new FakeItem("x.zip");
    ses3.download!({ preventDefault: vi.fn() }, failed, null);
    await flush();
    expect(failed.state).toBe("cancelled");
  });

  test("two downloads of the same name get two paths; the path is free again once the first is done", async () => {
    const { ses } = profile(true);
    const a = new FakeItem("same.zip");
    const b = new FakeItem("same.zip");
    ses.download!({ preventDefault: vi.fn() }, a, null);
    ses.download!({ preventDefault: vi.fn() }, b, null);
    expect([a.path, b.path]).toEqual([join("/Users/me/Downloads", "same.zip"), join("/Users/me/Downloads", "same (1).zip")]);
    a.finish();
    const c = new FakeItem("same.zip");
    ses.download!({ preventDefault: vi.fn() }, c, null);
    expect(c.path).toBe(join("/Users/me/Downloads", "same.zip"));
    // Every name taken: the download is refused, never pointed at a taken file.
    const { ses: full } = profile(true, () => true);
    const d = new FakeItem("x.bin");
    const refuse = vi.fn();
    full.download!({ preventDefault: refuse }, d, null);
    expect(refuse).toHaveBeenCalled();
    expect(d.path).toBe("");
  });

  test("a download never overwrites a file and never leaves Downloads", () => {
    const taken = new Set([join("/d", "a.txt"), join("/d", "a (1).txt")]);
    expect(freeDownloadPath("/d", "a.txt", (p) => taken.has(p))).toBe(join("/d", "a (2).txt"));
    expect(freeDownloadPath("/d", "../../etc/passwd", () => false)).toBe(join("/d", ".._.._etc_passwd".replace(/^\.+/, "")));
    expect(freeDownloadPath("/d", "", () => false)).toBe(join("/d", "download"));
    expect(freeDownloadPath("/d", ".bashrc", () => false)).toBe(join("/d", "bashrc"));
  });

  test("the download question names the file, its size and the site, in the UI language", () => {
    const req = { filename: "report.pdf", url: "https://files.test/x/report.pdf", size: 2_400_000, path: "/d/report.pdf", contentsId: 1 };
    const ru = downloadDialog("ru", req);
    expect(ru).toMatchObject({ message: "Сохранить файл?", buttons: ["Сохранить", "Отмена"], defaultId: 0, cancelId: 1 });
    expect(ru.detail).toContain("report.pdf (2.3 MB)");
    expect(ru.detail).toContain("files.test");
    expect(downloadDialog("en", { ...req, filename: "a$&{{host}}.txt", size: 0 }).detail).toBe("a$&{{host}}.txt\nfrom files.test\n\nThe file goes to Downloads");
    expect(downloadDialog("en", { ...req, url: "blob:https://app.test/1234", size: 0 }).detail).toBe("report.pdf\nfrom app.test\n\nThe file goes to Downloads");
  });

  test("a site icon: only an image, small enough, fetched only from http(s)", async () => {
    const res = (body: string, type: string, status = 200) => new Response(body, { status, headers: { "content-type": type } });
    expect(await fetchFaviconData("https://s.test/i.png", async () => res("PNG", "image/png"))).toBe(`data:image/png;base64,${Buffer.from("PNG").toString("base64")}`);
    expect(await fetchFaviconData("https://s.test/i.png", async () => res("<html>", "text/html"))).toBeNull();
    expect(await fetchFaviconData("https://s.test/i.png", async () => res("x", "image/png", 404))).toBeNull();
    expect(await fetchFaviconData("https://s.test/i.png", async () => res("x".repeat(300 * 1024), "image/png"))).toBeNull();
    // No length said, and a body that never ends: the read stops at the limit.
    let pulled = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull(c) {
        pulled++;
        c.enqueue(new Uint8Array(64 * 1024));
      },
    });
    expect(await fetchFaviconData("https://s.test/i.png", async () => new Response(endless, { headers: { "content-type": "image/png" } }))).toBeNull();
    expect(pulled).toBeLessThan(10);
    const fetch = vi.fn();
    expect(await fetchFaviconData("file:///etc/icon.png", fetch)).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
    expect(await fetchFaviconData("data:image/svg+xml;base64,AA", fetch)).toBe("data:image/svg+xml;base64,AA");
  });
});
