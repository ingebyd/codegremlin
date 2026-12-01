// @vitest-environment node
// BRW-158: a drawing of the HTML preview in the built-in browser. Its address serves the file read again with the
// preview's checks and policy; a drawing tab only ever shows its drawing (no navigation, frames, windows, remote icons;
// an address goes to a new web tab); «Открыть во встроенном браузере» opens only a checked file. Electron is faked here;
// the isolation on real Electron is in drawingPages.electron.test.ts.
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { BrowserBounds } from "../shared/api";
import { WindowBrowser, type TabKind, type TabView, type WindowOpenAnswer, type WindowOpenDetails } from "./browser";
import { runBrowserAction, type ActionBrowser } from "./browserActions";
import { DRAWING_PROTOCOLS, drawingSubframeAllowed, DrawingPages, isDrawingUrl, MAX_DRAWINGS } from "./drawingPages";
import { readHtml } from "./htmlPreview";
import { htmlPreviewHandlers } from "./htmlPreviewIpc";
import { PREVIEW_CSP, PreviewSnapshots } from "./previewScheme";

let root: string;
let folder: string;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "gremlin-drawing-")));
  folder = join(root, "project");
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, "index.html"), "<h1>hi</h1>");
  await writeFile(join(root, "secret.html"), "<h1>secret</h1>");
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const pages = () => new DrawingPages((sessionId, path) => readHtml(sessionId === "s1" ? folder : null, path));

describe("the drawing's address", () => {
  test("serves the file read now, with the preview's policy; the same drawing keeps its address", async () => {
    const d = pages();
    const file = join(folder, "index.html");
    const url = d.put("7:", "s1", file);
    expect(url).toMatch(/^gremlin-drawing:\/\/drawing\/[0-9a-f-]{36}\/index\.html$/);
    expect(isDrawingUrl(url)).toBe(true);
    expect(d.put("7:", "s1", file)).toBe(url);
    // Another window gets an address of its own.
    expect(d.put("8:", "s1", file)).not.toBe(url);
    const res = await d.respond(url);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-security-policy")).toBe(PREVIEW_CSP);
    expect(res.headers.get("cache-control")).toBe("no-store");
    // The file itself, without the preview frame's comment bridge.
    expect(await res.text()).toBe("<h1>hi</h1>");
    // A reload shows the agent's last edit.
    await writeFile(file, "<h1>new</h1>");
    expect(await (await d.respond(url)).text()).toBe("<h1>new</h1>");
  });

  test("anything else is not found: another token, name, host or scheme, a query, a file gone or moved out", async () => {
    const d = pages();
    const file = join(folder, "index.html");
    const url = d.put("7:", "s1", file);
    const token = /drawing\/([^/]+)\//.exec(url)![1]!;
    for (const other of [
      url.replace(token, "00000000-0000-0000-0000-000000000000"),
      url.replace("index.html", "other.html"),
      url.replace("//drawing/", "//evil/"),
      url.replace("gremlin-drawing:", "gremlin-preview:"),
      `${url}?x=1`,
      `gremlin-drawing://drawing/${token}/`,
      "not a url",
    ]) {
      const res = await d.respond(other);
      expect(res.status, other).toBe(404);
    }
    // A path outside the session's root is never served, even with a token (main only puts checked paths).
    const outside = d.put("7:", "s1", join(root, "secret.html"));
    expect((await d.respond(outside)).status).toBe(404);
    // A session main does not know.
    expect((await d.respond(d.put("7:", "s2", file))).status).toBe(404);
    await rm(file);
    expect((await d.respond(url)).status).toBe(404);
  });

  test("a closed window's drawings go; the oldest go past the limit", async () => {
    const d = pages();
    const file = join(folder, "index.html");
    const url = d.put("7:", "s1", file);
    d.dropOwners("7:");
    expect((await d.respond(url)).status).toBe(404);
    const urls = Array.from({ length: MAX_DRAWINGS + 1 }, (_, i) => d.put(`${i}:`, "s1", file));
    expect((await d.respond(urls[0]!)).status).toBe(404);
    expect((await d.respond(urls.at(-1)!)).status).toBe(200);
  });

  test("the drawings' session loads only the drawing and what the page makes itself; frames only empty documents", () => {
    expect([...DRAWING_PROTOCOLS].sort()).toEqual(["blob:", "data:", "gremlin-drawing:"]);
    expect(drawingSubframeAllowed("about:blank")).toBe(true);
    expect(drawingSubframeAllowed("about:srcdoc")).toBe(true);
    for (const u of ["http://127.0.0.1/", "https://example.com/", "gremlin-drawing://drawing/x/y.html", "javascript:alert(1)", "data:text/html,x"]) expect(drawingSubframeAllowed(u)).toBe(false);
  });
});

// --- Drawing tabs in the window's browser ---------------------------------------------------------------------------

let nextId = 500;

class FakeContents extends EventEmitter {
  readonly id = nextId++;
  url = "";
  loads: string[] = [];
  reloads = 0;
  destroyed = false;
  openHandler: ((d: WindowOpenDetails) => WindowOpenAnswer) | null = null;
  navigationHistory = { canGoBack: () => false, canGoForward: () => false, goBack: () => {}, goForward: () => {} };
  loadURL(url: string) {
    this.loads.push(url);
    return Promise.resolve();
  }
  commit(url: string) {
    this.url = url;
    this.emit("did-navigate", {}, url);
  }
  getURL() {
    return this.url;
  }
  getTitle() {
    return "";
  }
  isLoading() {
    return false;
  }
  isDestroyed() {
    return this.destroyed;
  }
  reload() {
    this.reloads++;
  }
  stop() {}
  close() {
    this.destroyed = true;
  }
  setWindowOpenHandler(h: FakeContents["openHandler"]) {
    this.openHandler = h;
  }
  insertCSS() {
    return Promise.resolve("key");
  }
}

class FakeView implements TabView {
  readonly webContents = new FakeContents();
  constructor(readonly kind: TabKind) {}
  setBounds(_b: BrowserBounds) {}
  setVisible(_v: boolean) {}
}

function browserSetup() {
  const views: FakeView[] = [];
  const favicons: string[] = [];
  const browser = new WindowBrowser({
    host: { addChildView: () => {}, removeChildView: () => {}, zoomFactor: () => 1, send: () => {} },
    createView: (kind) => {
      const v = new FakeView(kind);
      views.push(v);
      return v;
    },
    lastUrl: () => null,
    saveUrl: () => {},
    fetchFavicon: async (u) => (favicons.push(u), "data:image/png;base64,AA=="),
    openExternal: () => {},
  });
  return { browser, views, favicons };
}

const DRAWING = "gremlin-drawing://drawing/11111111-1111-1111-1111-111111111111/index.html";

/** Fires `event` like Chromium would; true when main prevented it. */
function fire(wc: FakeContents, event: string, ...args: unknown[]): boolean {
  let prevented = false;
  const e = { preventDefault: () => (prevented = true), ...(typeof args[0] === "object" ? (args[0] as object) : {}) };
  wc.emit(event, e, ...(typeof args[0] === "object" ? args.slice(1) : args));
  return prevented;
}

describe("a drawing tab", () => {
  test("opens in the drawings' view as the open tab; the same drawing again loads its tab again", () => {
    const { browser, views } = setupWithWeb();
    const id = browser.openDrawing(DRAWING)!;
    const view = views.at(-1)!;
    expect(view.kind).toBe("drawing");
    expect(view.webContents.loads).toEqual([DRAWING]);
    expect(browser.activeTabId()).toBe(id);
    expect(browser.isDrawing(id)).toBe(true);
    view.webContents.commit(DRAWING);
    browser.selectTab(browser.state().tabs[0]!.id);
    expect(browser.openDrawing(DRAWING)).toBe(id);
    expect(browser.activeTabId()).toBe(id);
    expect(view.webContents.loads).toEqual([DRAWING, DRAWING]);
    expect(views.filter((v) => v.kind === "drawing")).toHaveLength(1);
    // A deck moved to a fragment is still the same drawing (codex round 1).
    view.webContents.emit("did-navigate-in-page", {}, `${DRAWING}#slide-3`, true);
    expect(browser.openDrawing(DRAWING)).toBe(id);
    expect(views.filter((v) => v.kind === "drawing")).toHaveLength(1);
  });

  test("refuses every navigation the page starts, frames but empty ones, redirects and windows", () => {
    const { browser, views } = browserSetup();
    browser.openDrawing(DRAWING);
    const wc = views[0]!.webContents;
    expect(fire(wc, "will-navigate", "http://127.0.0.1:9/?data=x")).toBe(true);
    expect(fire(wc, "will-navigate", DRAWING)).toBe(true);
    expect(fire(wc, "will-redirect", "https://example.com/")).toBe(true);
    expect(fire(wc, "will-frame-navigate", { isMainFrame: true, url: "https://example.com/" })).toBe(true);
    expect(fire(wc, "will-frame-navigate", { isMainFrame: false, url: "https://example.com/" })).toBe(true);
    expect(fire(wc, "will-frame-navigate", { isMainFrame: false, url: "about:srcdoc" })).toBe(false);
    expect(wc.openHandler!({ url: "https://example.com/?data=x", disposition: "foreground-tab" })).toEqual({ action: "deny" });
    expect(wc.openHandler!({ url: "https://example.com/", disposition: "new-window" })).toEqual({ action: "deny" });
    // No tab opened from it.
    expect(views).toHaveLength(1);
  });

  test("an address for it opens in a new web tab; the drawing stays", () => {
    const { browser, views } = browserSetup();
    const id = browser.openDrawing(DRAWING)!;
    expect(browser.navigate(id, "https://example.com/")).toBe(true);
    expect(views).toHaveLength(2);
    expect(views[1]!.kind).toBe("web");
    expect(views[1]!.webContents.loads).toEqual(["https://example.com/"]);
    expect(views[0]!.webContents.loads).toEqual([DRAWING]);
    expect(browser.activeTabId()).not.toBe(id);
    // A web tab is no drawing.
    expect(browser.isDrawing(browser.activeTabId()!)).toBe(false);
  });

  test("an address from the app's UI: the web tab on it is selected and reloaded, else a new one; no last-run tab", () => {
    const { browser, views } = browserSetup();
    const first = browser.openUrl("http://localhost:5173/")!;
    expect(views.map((v) => v.webContents.loads)).toEqual([["http://localhost:5173/"]]);
    views[0]!.webContents.commit("http://localhost:5173/");
    browser.newTab("https://example.com/");
    expect(browser.openUrl("http://localhost:5173/")).toBe(first);
    expect(browser.activeTabId()).toBe(first);
    expect(views[0]!.webContents.reloads).toBe(1);
    // The first state ask opens nothing more (the browser has started).
    expect(browser.state().tabs).toHaveLength(2);
    expect(browser.openUrl("file:///etc/passwd")).toBeNull();
  });

  test("its icon only from its own text: main never fetches an address the drawing names", async () => {
    const { browser, views, favicons } = browserSetup();
    browser.openDrawing(DRAWING);
    const wc = views[0]!.webContents;
    wc.commit(DRAWING);
    wc.emit("page-favicon-updated", {}, ["http://127.0.0.1:9/leak?data=x"]);
    await new Promise((r) => setTimeout(r, 0));
    expect(favicons).toEqual([]);
    wc.emit("page-favicon-updated", {}, ["data:image/png;base64,AA=="]);
    await new Promise((r) => setTimeout(r, 0));
    expect(favicons).toEqual(["data:image/png;base64,AA=="]);
  });

  test("the agent's navigate on a drawing tab goes to a new tab", async () => {
    const newTab = vi.fn(() => "t9");
    const navigate = vi.fn(() => true);
    const b: ActionBrowser = {
      state: () => ({ tabs: [{ id: "t1", url: DRAWING, title: "", favicon: null, loading: false, canGoBack: false, canGoForward: false, error: null }], activeId: "t1" }),
      activeTabId: () => "t1",
      newTab,
      navigate,
      back: () => false,
      forward: () => false,
      webContentsOf: () => null,
      isDrawing: (id) => id === "t1",
    };
    const res = await runBrowserAction(b, () => null, { action: "navigate", args: { url: "http://localhost:5173/" } });
    expect(newTab).toHaveBeenCalledTimes(1);
    // The new tab's automation is looked up, never the drawing's (the fake has none).
    expect(res).toMatchObject({ ok: false, error: { code: "no_tab", message: expect.stringContaining("t9") } });
    expect(navigate).not.toHaveBeenCalled();
    // The agent cannot open a drawing itself: only http(s).
    expect(await runBrowserAction(b, () => null, { action: "navigate", args: { url: DRAWING } })).toMatchObject({ ok: false, error: { code: "bad_url" } });
  });
});

function setupWithWeb() {
  const s = browserSetup();
  s.browser.newTab("https://example.com/");
  return s;
}

describe("«Открыть во встроенном браузере»", () => {
  function deps() {
    const drawings = pages();
    return {
      folderOf: (id: string) => (id === "s1" ? folder : null),
      fromAppPage: () => true,
      openExternal: vi.fn(async () => {}),
      showItemInFolder: vi.fn(),
      snapshots: new PreviewSnapshots(),
      tempDir: () => root,
      drawings,
    };
  }

  test("a checked file of the session gets a drawing's address the window's browser opens", async () => {
    const d = deps();
    const h = htmlPreviewHandlers(d);
    const open = vi.fn(async (_url: string) => true);
    expect(await h.openInApp("7:", "s1", "index.html", open)).toBe(true);
    const url = open.mock.calls[0]![0];
    expect(isDrawingUrl(url)).toBe(true);
    expect(await (await d.drawings.respond(url)).text()).toBe("<h1>hi</h1>");
    // The window could not open it: false.
    expect(await h.openInApp("7:", "s1", "index.html", async () => false)).toBe(false);
  });

  test("a path outside the root, an unknown session or not HTML: refused, nothing opens", async () => {
    const d = deps();
    const h = htmlPreviewHandlers(d);
    const open = vi.fn(async () => true);
    expect(await h.openInApp("7:", "s1", "../secret.html", open)).toBe(false);
    expect(await h.openInApp("7:", "s1", join(root, "secret.html"), open)).toBe(false);
    expect(await h.openInApp("7:", "s2", "index.html", open)).toBe(false);
    expect(await h.openInApp("7:", "s1", 42, open)).toBe(false);
    expect(open).not.toHaveBeenCalled();
  });
});
