// @vitest-environment node
// BRW-156: the parts of the browser automation that need no Chromium: the compact tree and its refs, `find`, keys, URL
// patterns, the check of requests and the queue of a tab (end to end on real Electron: browserAutomation.electron.test.ts).
import { EventEmitter } from "node:events";
import { describe, expect, test } from "vitest";
import type { BrowserState } from "../shared/api";
import { cancelBrowserAction, pageActionTracker, runBrowserAction, type ActionBrowser } from "./browserActions";
import { ActionError, findNodes, formatTree, parseKeys, patternMatcher, RefTable, TabAutomation, type AutomationContents, type AXNode } from "./browserAutomation";

let seq = 0;
/** Lines with the ref numbers counted from 1 in order of appearance (the numbers are unique across the app's tabs). */
function norm(text: string): string[] {
  const seen = new Map<string, string>();
  return text.split("\n").map((l) => l.replace(/ref_\d+/g, (r) => seen.get(r) ?? (seen.set(r, `ref_${seen.size + 1}`), seen.get(r)!)));
}
function ax(role: string, name: string, extra: Partial<AXNode> = {}, children: AXNode[] = []): AXNode {
  const node: AXNode = { nodeId: String(++seq), role: { value: role }, name: { value: name }, backendDOMNodeId: seq + 1000, childIds: children.map((c) => c.nodeId), ...extra };
  for (const c of children) c.parentId = node.nodeId;
  return node;
}
describe("the compact tree", () => {
  test("one line per node that says something, refs on what the agent acts on, states as words", () => {
    seq = 0;
    const welcome = ax("StaticText", "Welcome");
    const words = ax("StaticText", "Some words here");
    const heading = ax("heading", "Welcome", { properties: [{ name: "level", value: { value: 1 } }] }, [welcome]);
    const linkText = ax("StaticText", "Docs");
    const link = ax("link", "Docs", {}, [linkText]);
    const box = ax("textbox", "Email", { value: { value: "a@b.c" }, properties: [{ name: "required", value: { value: true } }] });
    const check = ax("checkbox", "Agree", { properties: [{ name: "checked", value: { value: "false" } }] });
    const send = ax("button", "Send", { properties: [{ name: "disabled", value: { value: true } }] });
    const ignored = ax("generic", "", { ignored: true }, [send]);
    const div = ax("generic", "", {}, [box, check, ignored]);
    const para = ax("paragraph", "", {}, [words]);
    const root = ax("RootWebArea", "Title", {}, [heading, link, div, para]);
    const nodes = [root, heading, welcome, link, linkText, div, box, check, ignored, send, para, words];
    const refs = new RefTable();
    const tree = formatTree(nodes, refs);
    expect(norm(tree.text)).toEqual([
      '- heading "Welcome" level=1',
      '- link "Docs" [ref_1]',
      '- textbox "Email" [ref_2] value="a@b.c" required',
      '- checkbox "Agree" [ref_3] unchecked',
      '- button "Send" [ref_4] disabled',
      '- text "Some words here"',
    ]);
    expect(tree.refs).toBe(4);
    const only = formatTree(nodes, refs, { interactiveOnly: true });
    expect(norm(only.text)).toEqual(['- link "Docs" [ref_1]', '- textbox "Email" [ref_2] value="a@b.c" required', '- checkbox "Agree" [ref_3] unchecked', '- button "Send" [ref_4] disabled']);
    // A list nests its items; a label's text that only names its field is left out.
    const one = ax("link", "One");
    const item = ax("listitem", "", {}, [one]);
    const list = ax("list", "", {}, [item]);
    const labelText = ax("StaticText", "Name");
    const field = ax("textbox", "Name");
    const label = ax("LabelText", "", {}, [labelText, field]);
    const r2 = ax("RootWebArea", "", {}, [list, label]);
    const nested = formatTree([r2, list, item, one, label, labelText, field], new RefTable());
    expect(norm(nested.text)).toEqual(["- list", "  - listitem", '    - link "One" [ref_1]', '- textbox "Name" [ref_2]']);
  });

  test("cut at the limit with a mark", () => {
    const items = Array.from({ length: 200 }, (_, i) => ax("button", `Button number ${i}`));
    const root = ax("RootWebArea", "", {}, items);
    const tree = formatTree([root, ...items], new RefTable(), { maxChars: 1000 });
    expect(tree.truncated).toBe(true);
    expect(tree.text.length).toBeLessThan(1100);
    expect(tree.text.split("\n").at(-1)).toMatch(/^\[truncated: \d+ of 200 lines not shown; read with filter "interactive" or use find\]$/);
    // Only the refs that made it into the text count.
    expect(tree.refs).toBe(tree.text.split("\n").filter((l) => l.includes("[ref_")).length);
    expect(tree.refs).toBeLessThan(200);
  });

  test("find matches name, value and role; text inside a matched element is not a second match", () => {
    const linkText = ax("StaticText", "Sign in");
    const link = ax("link", "Sign in", {}, [linkText]);
    const other = ax("StaticText", "Please sign in below");
    const box = ax("textbox", "Search", { value: { value: "signing" } });
    const root = ax("RootWebArea", "", {}, [link, other, box]);
    const nodes = [root, link, linkText, other, box];
    const refs = new RefTable();
    const found = findNodes(nodes, "SIGN", refs, 10);
    expect(found.matches).toBe(3);
    expect(found.text).toContain('- link "Sign in" [ref_');
    expect(found.text).toContain('- text "Please sign in below" [ref_');
    expect(found.text).toContain('- textbox "Search" [ref_');
    expect(findNodes(nodes, "textbox", refs, 10).matches).toBe(1);
    const limited = findNodes(nodes, "sign", refs, 1);
    expect(limited.text).toContain("[2 more matches not shown");
  });
});

describe("refs", () => {
  test("stable for an element, stale after a navigation, unknown when never given", () => {
    const refs = new RefTable();
    const a = refs.refFor(10);
    const b = refs.refFor(11);
    const n = (ref: string) => Number(ref.slice(4));
    expect(n(b)).toBe(n(a) + 1);
    expect(refs.refFor(10)).toBe(a);
    expect(refs.resolve(b)).toBe(11);
    refs.reset();
    expect(() => refs.resolve(a)).toThrow(expect.objectContaining({ code: "stale_ref" }));
    const c = refs.refFor(10);
    expect(n(c)).toBe(n(b) + 1);
    expect(() => refs.resolve(`ref_${n(c) + 50}`)).toThrow(expect.objectContaining({ code: "unknown_ref" }));
    expect(() => refs.resolve("button")).toThrow(expect.objectContaining({ code: "bad_request" }));
    // Another tab never resolves this tab's refs.
    const other = new RefTable();
    other.refFor(10);
    expect(() => other.resolve(c)).toThrow(expect.objectContaining({ code: "stale_ref" }));
  });
});

describe("keys", () => {
  test("named keys, characters, modifiers, sequences", () => {
    const [enter, tab] = parseKeys("Enter Tab");
    expect(enter).toMatchObject({ def: { key: "Enter", keyCode: 13 }, printable: false });
    expect(tab).toMatchObject({ def: { key: "Tab" }, modifiers: 0 });
    expect(parseKeys("shift+Tab")[0]).toMatchObject({ modifiers: 8 });
    expect(parseKeys("a")[0]).toMatchObject({ def: { text: "a" }, printable: true });
    expect(parseKeys("shift+a")[0]).toMatchObject({ def: { text: "A" }, printable: true });
    expect(parseKeys("ctrl+a")[0]).toMatchObject({ modifiers: 2, printable: false });
    expect(parseKeys("cmd+a", true)[0]).toMatchObject({ modifiers: 4, commands: ["selectAll"], printable: false });
    expect(parseKeys("cmd+a", false)[0]!.commands).toEqual([]);
    expect(parseKeys("+")[0]).toMatchObject({ def: { text: "+" } });
    expect(parseKeys("ж")[0]).toMatchObject({ def: { key: "ж", text: "ж" }, printable: true });
    expect(parseKeys("shift+ж")[0]).toMatchObject({ def: { text: "Ж" } });
    // The clipboard is the user's: no copy, cut or paste.
    for (const k of ["cmd+v", "ctrl+v", "meta+c", "ctrl+x", "ctrl+shift+v"]) expect(() => parseKeys(k, true)).toThrow(/clipboard/);
    expect(() => parseKeys("hyper+a")).toThrow(ActionError);
    expect(() => parseKeys("Florp")).toThrow(ActionError);
    expect(() => parseKeys("  ")).toThrow(ActionError);
  });
});

test("URL patterns: substring, or * as any run", () => {
  expect(patternMatcher("/API/")("http://x/api/data")).toBe(true);
  expect(patternMatcher("*/data?*")("http://x/api/data?x=1")).toBe(true);
  expect(patternMatcher("*.png")("http://x/a.png")).toBe(true);
  expect(patternMatcher("*.png")("http://x/a.jpg")).toBe(false);
  expect(patternMatcher("a*b*c")("xaybzc")).toBe(true);
  expect(patternMatcher("a*b*c")("xcybza")).toBe(false);
  // Many stars over a long address that does not match: linear, done at once.
  const started = Date.now();
  expect(patternMatcher("*a*a*a*a*a*a*a*a*a*a*b")(`http://x/${"a".repeat(5000)}`)).toBe(false);
  expect(Date.now() - started).toBeLessThan(100);
});

// --- Requests and the queue, with a fake tab ---

class FakeDebugger extends EventEmitter {
  attached = false;
  calls: string[] = [];
  handler: (method: string, params?: Record<string, unknown>) => unknown = () => ({});
  attach() {
    this.attached = true;
  }
  isAttached() {
    return this.attached;
  }
  async sendCommand(method: string, params?: Record<string, unknown>) {
    this.calls.push(method);
    return this.handler(method, params);
  }
}

class FakeContents extends EventEmitter {
  readonly id = 7;
  readonly debugger = new FakeDebugger();
  url = "http://localhost/";
  getURL() {
    return this.url;
  }
  getTitle() {
    return "T";
  }
  isLoading() {
    return false;
  }
  isDestroyed() {
    return false;
  }
  setBackgroundThrottling() {}
  async capturePage(): Promise<never> {
    throw new Error("no");
  }
}

function fakeBrowser(tabs: string[] = ["t1"]): ActionBrowser & { navigations: string[] } {
  const navigations: string[] = [];
  const state: BrowserState = { tabs: tabs.map((id) => ({ id, url: "http://localhost/", title: "T", favicon: null, loading: false, canGoBack: false, canGoForward: false, error: null })), activeId: tabs[0] ?? null };
  return {
    navigations,
    state: () => state,
    activeTabId: () => state.activeId,
    newTab: () => "t9",
    navigate: (_id, url) => (navigations.push(url), true),
    back: () => false,
    forward: () => false,
    webContentsOf: (id) => (tabs.includes(id) ? { id: 7 } : null),
  };
}

describe("requests", () => {
  const wc = new FakeContents();
  const auto = new TabAutomation(wc as unknown as AutomationContents);
  const of = (id: number) => (id === 7 ? auto : null);

  test("malformed requests come back as bad_request, not as throws", async () => {
    const b = fakeBrowser();
    for (const raw of [null, "click", { action: "hack" }, { action: "click", args: [] }, { action: "click", tabId: 3 }, { action: "type", args: { ref: "ref_1" } }, { action: "read_page", args: { filter: "some" } }]) {
      const res = await runBrowserAction(b, of, raw);
      expect(res).toMatchObject({ ok: false, error: { code: "bad_request" } });
    }
    expect(await runBrowserAction(b, of, { action: "navigate", args: { url: "file:///etc/passwd" } })).toMatchObject({ ok: false, error: { code: "bad_url" } });
    expect(b.navigations).toEqual([]);
    expect(await runBrowserAction(b, of, { action: "click", tabId: "t5", args: { ref: "ref_1" } })).toMatchObject({ ok: false, error: { code: "no_tab" } });
    expect(await runBrowserAction(fakeBrowser([]), of, { action: "read_page" })).toMatchObject({ ok: false, error: { code: "no_tab" } });
  });

  test("console and network logs are kept per tab, limited and filtered", async () => {
    wc.emit("console-message", { level: "info", message: "hi", lineNumber: 1, sourceId: "s" });
    wc.emit("console-message", { level: "error", message: "bad", lineNumber: 2, sourceId: "s" });
    auto.recordRequest({ method: "GET", url: "http://localhost/a.js", resourceType: "script", statusCode: 200, timestamp: 1 });
    auto.recordRequest({ method: "POST", url: "http://localhost/api", resourceType: "xhr", error: "net::ERR_FAILED", timestamp: 2 });
    const b = fakeBrowser();
    const cons = await runBrowserAction(b, of, { action: "console", args: { onlyErrors: true } });
    expect(cons).toMatchObject({ ok: true, result: { entries: [{ level: "error", text: "bad" }], total: 1 } });
    const net = await runBrowserAction(b, of, { action: "network", args: { urlPattern: "api", limit: 5 } });
    expect(net).toMatchObject({ ok: true, result: { entries: [{ method: "POST", status: null, error: "net::ERR_FAILED" }] } });
  });

  test("a console entry names the frame that logged it, also with the old positional arguments; no frame is unknown (BRW-164)", async () => {
    const tab = new FakeContents();
    const logs = new TabAutomation(tab as unknown as AutomationContents);
    // Electron 45 passes the details and the deprecated (level, message, line, sourceId) together.
    tab.emit("console-message", { level: "warning", message: "from the ad", lineNumber: 4, sourceId: "https://ads.example/a.js", frame: { url: "https://ads.example/frame" } }, 2, "from the ad", 4, "https://ads.example/a.js");
    tab.emit("console-message", { level: "info", message: "no frame", lineNumber: 1, sourceId: "s" }, 1, "no frame", 1, "s");
    tab.emit("console-message", { level: "error", message: "gone", lineNumber: 1, sourceId: "s", get frame(): never { throw new Error("destroyed"); } }, 3, "gone", 1, "s");
    const res = await runBrowserAction(fakeBrowser(), (id) => (id === 7 ? logs : null), { action: "console" });
    expect(res).toMatchObject({
      ok: true,
      result: {
        url: "http://localhost/",
        entries: [
          { level: "warning", text: "from the ad", page: "https://ads.example/frame" },
          { level: "info", text: "no frame", page: "" },
          { level: "error", text: "gone", page: "" },
        ],
      },
    });
  });

  test("an action cancelled while it waits in the queue does not run; answers name the tab's page (BRW-157)", async () => {
    const b = fakeBrowser();
    let release!: () => void;
    const busy = auto.run(() => new Promise<void>((r) => (release = r)));
    const waiting = runBrowserAction(b, of, { id: "req-1", action: "read_page" });
    await new Promise((r) => setTimeout(r, 10));
    cancelBrowserAction("req-1");
    release();
    await busy;
    expect(await waiting).toMatchObject({ ok: false, error: { code: "cancelled" } });
    // Cancelled before it came: refused at once.
    expect(await runBrowserAction(b, of, { id: "req-1", action: "read_page" })).toMatchObject({ ok: false, error: { code: "cancelled" } });
    expect(await runBrowserAction(b, of, { id: 5, action: "console" })).toMatchObject({ ok: false, error: { code: "bad_request" } });
    expect(await runBrowserAction(b, of, { action: "console" })).toMatchObject({ ok: true, result: { tabId: "t1", url: "http://localhost/", title: "T" } });
  });

  test("a request bound to a document: tabs give each tab's doc; another document now is page_changed, nothing runs (BRW-164)", async () => {
    const tab = new FakeContents();
    const bound = new TabAutomation(tab as unknown as AutomationContents);
    const routes = (id: number) => (id === 7 ? bound : null);
    const b = fakeBrowser();
    const tabs = await runBrowserAction(b, routes, { action: "tabs" });
    expect(tabs).toMatchObject({ ok: true, result: { activeId: "t1", tabs: [{ id: "t1", doc: "0.0.0" }] } });
    const doc = (tabs as unknown as { result: { tabs: { doc: string }[] } }).result.tabs[0]!.doc;
    expect(await runBrowserAction(b, routes, { action: "console", tabId: "t1", doc })).toMatchObject({ ok: true });
    tab.emit("did-navigate");
    expect(await runBrowserAction(b, routes, { action: "key", tabId: "t1", doc, args: { keys: "Enter" } })).toMatchObject({ ok: false, error: { code: "page_changed" } });
    expect(tab.debugger.calls).toEqual([]);
    // Changed while it waited in the queue: refused when its turn comes.
    let release!: () => void;
    const busy = bound.run(() => new Promise<void>((r) => (release = r)));
    const now = bound.docId();
    const queued = runBrowserAction(b, routes, { action: "key", tabId: "t1", doc: now, args: { keys: "Enter" } });
    tab.emit("render-process-gone");
    await new Promise((r) => setTimeout(r, 10));
    release();
    await busy;
    expect(await queued).toMatchObject({ ok: false, error: { code: "page_changed" } });
    expect(tab.debugger.calls).toEqual([]);
  });

  test("a navigation makes the refs stale and drops the isolated world", async () => {
    auto.refs.refFor(5);
    wc.emit("did-navigate");
    expect(() => auto.refs.resolve("ref_1")).toThrow(expect.objectContaining({ code: "stale_ref" }));
  });

  test("actions of a tab run one at a time", async () => {
    const order: string[] = [];
    let release!: () => void;
    const first = auto.run(() => new Promise<void>((r) => (release = r)).then(() => order.push("first")));
    const second = auto.run(async () => order.push("second"));
    await new Promise((r) => setTimeout(r, 20));
    expect(order).toEqual([]);
    release();
    await Promise.all([first, second]);
    expect(order).toEqual(["first", "second"]);
    // A failed action does not stop the queue.
    await expect(auto.run(async () => Promise.reject(new ActionError("failed", "x")))).rejects.toThrow("x");
    expect(await auto.run(async () => 1)).toBe(1);
  });

  /** A page whose protocol answers what a click and a scroll need; `slow` delays one method. */
  function clickablePage(slow?: { method: string; type?: string; ms: number }) {
    const tab = new FakeContents();
    const expressions: string[] = [];
    tab.debugger.handler = async (method, params) => {
      if (slow && method === slow.method && (slow.type === undefined || params?.type === slow.type)) await new Promise((r) => setTimeout(r, slow.ms));
      switch (method) {
        case "Page.getLayoutMetrics":
          return { cssLayoutViewport: { clientWidth: 800, clientHeight: 600 } };
        case "Page.getFrameTree":
          return { frameTree: { frame: { id: "f1" } } };
        case "Page.createIsolatedWorld":
          return { executionContextId: 3 };
        case "DOM.getNodeForLocation":
          return { backendNodeId: 11 };
        case "DOM.resolveNode":
          return { object: { objectId: "o11" } };
        case "Runtime.callFunctionOn":
          return { result: { value: false } };
        case "Runtime.evaluate":
          expressions.push(String(params?.expression));
          return { result: { value: String(params?.expression).includes("scrollX") ? { x: 0, y: 100 } : false } };
        default:
          return {};
      }
    };
    return { tab, expressions };
  }

  test("a click whose time runs out still removes its submit guard, and only its own (BRW-164)", async () => {
    const { tab, expressions } = clickablePage({ method: "Input.dispatchMouseEvent", type: "mousePressed", ms: 300 });
    const timed = new TabAutomation(tab as unknown as AutomationContents, 100);
    await expect(timed.run(() => timed.click({ x: 10, y: 10 }, "left", 1, false))).rejects.toMatchObject({ code: "timeout" });
    await new Promise((r) => setTimeout(r, 50));
    const on = expressions.find((e) => e.includes('addEventListener("submit"'));
    const token = /__gremlinSubmitToken = ("[^"]+")/.exec(on ?? "")?.[1];
    expect(token).toBeTruthy();
    const off = expressions.filter((e) => e.includes('removeEventListener("submit"') && e.includes(`!== ${token}`));
    expect(off).toHaveLength(1);
    // The press that came after the limit reached nothing.
    await new Promise((r) => setTimeout(r, 400));
    expect(tab.debugger.calls.filter((c) => c === "Input.dispatchMouseEvent")).toHaveLength(2);
  });

  test("a scroll names the page and its frames (BRW-164)", async () => {
    const { tab } = clickablePage();
    const main = { url: "http://localhost/", framesInSubtree: [] as unknown[] };
    main.framesInSubtree.push(main, { url: "https://ads.example/f" });
    (tab as unknown as { mainFrame: unknown }).mainFrame = main;
    const auto2 = new TabAutomation(tab as unknown as AutomationContents);
    const res = await auto2.run(() => auto2.scroll({ direction: "down", amount: 100 }));
    expect(res).toMatchObject({ url: "http://localhost/", title: "T", frames: ["https://ads.example/f"], scroll: { x: 0, y: 100 } });
  });

  test("a bound action sends no input once a frame or the page loaded another document mid-action (BRW-164, codex round 1)", async () => {
    const { tab } = clickablePage();
    const bound = new TabAutomation(tab as unknown as AutomationContents);
    const routes = (id: number) => (id === 7 ? bound : null);
    const doc = bound.docId();
    const base = tab.debugger.handler;
    // While the action waits for a paint, a frame of the page loads another document.
    tab.debugger.handler = async (method, params) => {
      if (method === "Runtime.evaluate" && String(params?.expression).includes("requestAnimationFrame")) tab.emit("did-frame-navigate", {}, "https://ads.example/", 200, "OK", false);
      return base(method, params);
    };
    expect(await runBrowserAction(fakeBrowser(), routes, { action: "key", tabId: "t1", doc, args: { keys: "Enter" } })).toMatchObject({ ok: false, error: { code: "page_changed" } });
    expect(tab.debugger.calls.filter((c) => c.startsWith("Input."))).toEqual([]);
    expect(bound.docId()).not.toBe(doc);
  });

  test("a bound input is checked after the debugger attaches again, right before it is sent (BRW-164, codex round 2)", async () => {
    const { tab } = clickablePage();
    const bound = new TabAutomation(tab as unknown as AutomationContents);
    const doc = bound.docId();
    const base = tab.debugger.handler;
    tab.debugger.handler = async (method, params) => {
      // The debugger goes away after the paint; attaching again takes a moment, in which the page navigates.
      if (method === "Runtime.evaluate" && String(params?.expression).includes("requestAnimationFrame")) tab.debugger.attached = false;
      if (method === "DOM.enable" && tab.debugger.calls.includes("Runtime.evaluate")) tab.emit("did-navigate");
      return base(method, params);
    };
    await expect(bound.run(() => bound.key("Enter", 1), doc)).rejects.toMatchObject({ code: "page_changed" });
    expect(tab.debugger.calls.filter((c) => c.startsWith("Input."))).toEqual([]);
  });

  test("a scroll during which the page changed is marked (BRW-164, codex round 1)", async () => {
    const { tab } = clickablePage();
    const auto3 = new TabAutomation(tab as unknown as AutomationContents);
    const base = tab.debugger.handler;
    tab.debugger.handler = async (method, params) => {
      if (method === "Runtime.evaluate" && String(params?.expression).includes("scrollX")) tab.emit("did-navigate");
      return base(method, params);
    };
    expect(await auto3.run(() => auto3.scroll({ direction: "down", amount: 100 }))).toMatchObject({ pageChanged: true });
  });

  test("the actions an app page asked for are cancelled when it reloads or its process dies; answered ones are not (BRW-164, codex round 1)", () => {
    const cancelled: string[] = [];
    const track = pageActionTracker((id) => cancelled.push(id));
    const page = Object.assign(new EventEmitter(), { id: 1 });
    const doneA = track(page, "a");
    track(page, "b");
    doneA();
    // A same-document change (a hash) is the same client.
    page.emit("did-start-navigation", { isMainFrame: true, isSameDocument: true });
    expect(cancelled).toEqual([]);
    page.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
    expect(cancelled).toEqual(["b"]);
    track(page, "c");
    page.emit("render-process-gone");
    expect(cancelled).toEqual(["b", "c"]);
    // One set of listeners for the page's whole life, however often it reloads.
    for (let i = 0; i < 5; i++) {
      track(page, `r${i}`);
      page.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
    }
    expect(page.listenerCount("did-start-navigation")).toBe(1);
    expect(page.listenerCount("render-process-gone")).toBe(1);
    expect(cancelled.slice(-5)).toEqual(["r0", "r1", "r2", "r3", "r4"]);
    cancelled.length = 2;
    const other = Object.assign(new EventEmitter(), { id: 2 });
    track(other, "d");
    other.emit("destroyed");
    expect(cancelled).toEqual(["b", "c", "d"]);
  });

  test("an action whose time ran out sends nothing more to the page", async () => {
    const slow = new FakeContents();
    const timed = new TabAutomation(slow as unknown as AutomationContents, 50);
    slow.debugger.handler = async (method) => {
      if (method === "Page.getLayoutMetrics") {
        await new Promise((r) => setTimeout(r, 150));
        return { cssLayoutViewport: { clientWidth: 800, clientHeight: 600 } };
      }
      return {};
    };
    await expect(timed.run(() => timed.click({ x: 10, y: 10 }, "left", 1))).rejects.toMatchObject({ code: "timeout" });
    await new Promise((r) => setTimeout(r, 300));
    expect(slow.debugger.calls).toContain("Page.getLayoutMetrics");
    expect(slow.debugger.calls.filter((c) => c.startsWith("Input."))).toEqual([]);
    expect(slow.debugger.calls.filter((c) => c.startsWith("Overlay.highlight"))).toEqual([]);
    // The queue goes on with the next action.
    slow.debugger.handler = () => ({ cssLayoutViewport: { clientWidth: 800, clientHeight: 600 } });
    expect(await timed.run(async () => "next")).toBe("next");
  });
});
