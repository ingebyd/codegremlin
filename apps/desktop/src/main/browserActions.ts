// The actions of the agent on the built-in browser (BRW-156): a `BrowserActionRequest` from the app page is checked
// here, routed to the tab's `TabAutomation` and answered with a `BrowserActionResult`; nothing throws to the caller.
// The contract (names, arguments, results, errors) is in SPEC «Встроенный браузер» for the tools of BRW-157.
import { BROWSER_ACTIONS, type BrowserActionName, type BrowserActionResult, type BrowserState } from "../shared/api";
import { webUrl } from "../shared/webUrl";
import { ActionError, errText, LIMITS, type TabAutomation } from "./browserAutomation";

/** The part of `WindowBrowser` the actions use. */
export interface ActionBrowser {
  state(): BrowserState;
  activeTabId(): string | null;
  newTab(url?: string, background?: boolean): string | null;
  navigate(id: string, url: string): boolean;
  back(id: string): boolean;
  forward(id: string): boolean;
  webContentsOf(id: string): { readonly id: number } | null;
  /** Whether the tab shows a drawing (BRW-158): an address opens in a new tab, the drawing stays. */
  isDrawing?(id: string): boolean;
}

type Args = Record<string, unknown>;

function bad(message: string): never {
  throw new ActionError("bad_request", message);
}

function int(args: Args, key: string, dflt: number, min: number, max: number): number {
  const v = args[key];
  if (v === undefined || v === null) return dflt;
  if (typeof v !== "number" || !Number.isFinite(v)) bad(`${key} must be a number`);
  return Math.min(max, Math.max(min, Math.round(v)));
}

function optString(args: Args, key: string, maxLen = 10000): string | undefined {
  const v = args[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string") bad(`${key} must be a string`);
  if (v.length > maxLen) bad(`${key} is longer than ${maxLen} characters`);
  return v;
}

function reqString(args: Args, key: string, maxLen = 10000): string {
  const v = optString(args, key, maxLen);
  if (v === undefined || v.trim() === "") bad(`${key} is required`);
  return v;
}

function bool(args: Args, key: string, dflt: boolean): boolean {
  const v = args[key];
  if (v === undefined || v === null) return dflt;
  if (typeof v !== "boolean") bad(`${key} must be true or false`);
  return v;
}

function optPoint(args: Args): { x: number; y: number } | undefined {
  if (args.x === undefined && args.y === undefined) return undefined;
  if (typeof args.x !== "number" || typeof args.y !== "number" || !Number.isFinite(args.x) || !Number.isFinite(args.y)) bad("x and y must both be numbers");
  return { x: args.x, y: args.y };
}

/** Runs one action; any failure comes back as `ok: false` with a code. */
export async function runBrowserAction(browser: ActionBrowser, automationOf: (contentsId: number) => TabAutomation | null, raw: unknown): Promise<BrowserActionResult> {
  try {
    return { ok: true, result: await dispatch(browser, automationOf, raw) };
  } catch (err) {
    if (err instanceof ActionError) return { ok: false, error: { code: err.code, message: err.message } };
    return { ok: false, error: { code: "failed", message: errText(err).slice(0, 500) } };
  }
}

/** The app page that asked for actions (its `webContents`), as the tracker needs it. */
export interface ActionPage {
  readonly id: number;
  once(event: string, listener: (...args: any[]) => void): unknown;
  on(event: string, listener: (...args: any[]) => void): unknown;
}

/**
 * Keeps the action ids each app page still waits for (BRW-164, codex round 1): the page holds the daemon connection,
 * so when it reloads, goes to another document or its process dies, the actions it asked for that still wait in a
 * tab's queue are cancelled (`cancel`); the daemon already counts them as failed, and a retry must not do them twice.
 * `track(page, id)` returns the call that forgets the id once its answer went back.
 */
export function pageActionTracker(cancel: (id: string) => void): (page: ActionPage, id: string) => () => void {
  // One set and one set of listeners per page for its whole life (codex round 2): a reload only empties the set.
  const byPage = new Map<number, Set<string>>();
  return (page, id) => {
    let ids = byPage.get(page.id);
    if (!ids) {
      const mine = new Set<string>();
      ids = mine;
      byPage.set(page.id, mine);
      const drop = () => {
        const held = [...mine];
        mine.clear();
        for (const h of held) cancel(h);
      };
      page.on("render-process-gone", drop);
      page.once("destroyed", () => {
        drop();
        byPage.delete(page.id);
      });
      page.on("did-start-navigation", (details: { isMainFrame?: boolean; isSameDocument?: boolean } | undefined) => {
        if (details?.isMainFrame !== false && details?.isSameDocument !== true) drop();
      });
    }
    ids.add(id);
    const held = ids;
    return () => held.delete(id);
  };
}

/** Ids of actions whose session stopped (BRW-157), the latest few hundred. */
const cancelled = new Set<string>();
const MAX_CANCELLED = 500;

/** The action `id` must not run any more: one still waiting in its tab's queue answers `cancelled`. */
export function cancelBrowserAction(id: string): void {
  cancelled.add(id);
  if (cancelled.size > MAX_CANCELLED) cancelled.delete(cancelled.values().next().value!);
}

async function dispatch(browser: ActionBrowser, automationOf: (contentsId: number) => TabAutomation | null, raw: unknown): Promise<Record<string, unknown>> {
  if (!raw || typeof raw !== "object") bad("the request must be an object");
  const req = raw as Record<string, unknown>;
  if (req.id !== undefined && typeof req.id !== "string") bad("id must be a string");
  const id = req.id as string | undefined;
  if (req.doc !== undefined && typeof req.doc !== "string") bad("doc must be a string");
  const doc = req.doc as string | undefined;
  const stopped = () => id !== undefined && cancelled.has(id);
  if (stopped()) throw new ActionError("cancelled", "the agent's session stopped; the action did not run");
  // The document the user was asked about (BRW-164): another one in the tab now gets nothing.
  const sameDoc = (auto: TabAutomation) => {
    if (doc !== undefined && auto.docId() !== doc) throw new ActionError("page_changed", "the tab shows another page than when the user was asked; nothing was done");
  };
  // In the tab's queue, an action may wait behind others: its session may stop meanwhile, then it does not run.
  const run = <T>(auto: TabAutomation, fn: () => Promise<T>): Promise<T> => {
    sameDoc(auto);
    return auto.run(() => {
      if (stopped()) throw new ActionError("cancelled", "the agent's session stopped; the action did not run");
      sameDoc(auto);
      return fn();
    }, doc);
  };
  const action = req.action;
  if (typeof action !== "string" || !(BROWSER_ACTIONS as readonly string[]).includes(action)) bad(`unknown action; one of ${BROWSER_ACTIONS.join(", ")}`);
  const name = action as BrowserActionName;
  if (req.tabId !== undefined && typeof req.tabId !== "string") bad("tabId must be a string");
  if (req.args !== undefined && (req.args === null || typeof req.args !== "object" || Array.isArray(req.args))) bad("args must be an object");
  const args = (req.args ?? {}) as Args;
  // The first ask opens the browser (and the tab of the last run), as the app page's first look does.
  const state = browser.state();

  if (name === "tabs") {
    // `doc`: the document each tab shows now (BRW-164), for a later request bound to it.
    const docOf = (tab: string) => {
      const wc = browser.webContentsOf(tab);
      return (wc ? automationOf(wc.id) : null)?.docId();
    };
    return {
      activeId: state.activeId,
      tabs: state.tabs.map((t) => {
        const d = docOf(t.id);
        return { id: t.id, url: t.url, title: t.title, loading: t.loading, error: t.error, active: t.id === state.activeId, ...(d !== undefined ? { doc: d } : {}) };
      }),
    };
  }

  let tabId = (req.tabId as string | undefined) ?? browser.activeTabId();
  if (name === "navigate") {
    const url = reqString(args, "url", 8192).trim();
    if (url !== "back" && url !== "forward" && !webUrl(url)) throw new ActionError("bad_url", "only http(s) addresses open in the browser");
    const timeoutMs = int(args, "timeoutMs", LIMITS.loadMs, 1000, LIMITS.loadMsMax);
    // A drawing's tab only ever shows its drawing (BRW-158): an address goes to a new tab.
    const drawingTab = tabId !== null && url !== "back" && url !== "forward" && (browser.isDrawing?.(tabId) ?? false);
    if (bool(args, "newTab", false) || tabId === null || drawingTab) {
      if (url === "back" || url === "forward") bad(`there is no page to go ${url} to`);
      tabId = browser.newTab();
      if (tabId === null) throw new ActionError("no_tab", "the browser is closed");
    }
    const id = tabId;
    const auto = automationFor(browser, automationOf, id);
    const result = await run(auto, () =>
      auto.navigate(url, { load: (u) => browser.navigate(id, u), back: () => browser.back(id), forward: () => browser.forward(id) }, timeoutMs),
    );
    return { tabId: id, ...result };
  }

  if (tabId === null) throw new ActionError("no_tab", "no tab is open; navigate to an address first");
  const auto = automationFor(browser, automationOf, tabId);
  sameDoc(auto);
  // Every answer names the page it came from (BRW-157: the tools frame and mark page data by its host), as it is now.
  const withTab = (r: Record<string, unknown>) => {
    const tab = browser.state().tabs.find((t) => t.id === tabId);
    return { tabId, ...(tab && r.url === undefined ? { url: tab.url, title: tab.title } : {}), ...r };
  };

  switch (name) {
    case "read_page": {
      const filter = optString(args, "filter", 20) ?? "all";
      if (filter !== "all" && filter !== "interactive") bad('filter is "all" or "interactive"');
      const maxChars = int(args, "maxChars", LIMITS.treeChars, 500, LIMITS.treeCharsMax);
      return withTab(await run(auto, () => auto.readPage({ interactiveOnly: filter === "interactive", maxChars })));
    }
    case "get_text": {
      const maxChars = int(args, "maxChars", LIMITS.textChars, 500, LIMITS.textCharsMax);
      return withTab(await run(auto, () => auto.getText(maxChars)));
    }
    case "find": {
      const query = reqString(args, "query", 200);
      const limit = int(args, "limit", LIMITS.findMatches, 1, LIMITS.findMatchesMax);
      return withTab(await run(auto, () => auto.find(query, limit)));
    }
    case "click": {
      const ref = optString(args, "ref", 40);
      const point = optPoint(args);
      if ((ref === undefined) === (point === undefined)) bad("give either ref or x and y");
      const button = optString(args, "button", 10) ?? "left";
      if (button !== "left" && button !== "right" && button !== "middle") bad('button is "left", "right" or "middle"');
      const clicks = int(args, "clickCount", 1, 1, 3);
      const submit = bool(args, "submit", false);
      return withTab(await run(auto, () => auto.click(ref !== undefined ? { ref } : point!, button, clicks, submit)));
    }
    case "type": {
      const ref = reqString(args, "ref", 40);
      const text = optString(args, "text", LIMITS.typeChars);
      if (text === undefined) bad("text is required");
      const replace = bool(args, "replace", true);
      const submit = bool(args, "submit", false);
      return withTab(await run(auto, () => auto.type(ref, text, replace, submit)));
    }
    case "key": {
      const keys = reqString(args, "keys", 500);
      const repeat = int(args, "repeat", 1, 1, 50);
      return withTab(await run(auto, () => auto.key(keys, repeat)));
    }
    case "scroll": {
      const ref = optString(args, "ref", 40);
      const direction = optString(args, "direction", 10) ?? "down";
      if (direction !== "up" && direction !== "down" && direction !== "left" && direction !== "right") bad('direction is "up", "down", "left" or "right"');
      const amount = int(args, "amount", LIMITS.scrollPx, 1, 20000);
      const at = optPoint(args);
      return withTab(await run(auto, () => auto.scroll({ ref, direction, amount, at })));
    }
    case "wait": {
      const ms = args.ms === undefined ? undefined : int(args, "ms", 0, 0, LIMITS.waitMsMax);
      const text = optString(args, "text", 500);
      const textGone = optString(args, "textGone", 500);
      const load = bool(args, "load", false);
      const given = [ms !== undefined, text !== undefined && text !== "", textGone !== undefined && textGone !== "", load].filter(Boolean).length;
      if (given !== 1) bad("give exactly one of ms, text, textGone, load");
      const timeoutMs = int(args, "timeoutMs", LIMITS.waitConditionMs, 100, LIMITS.waitMsMax);
      return withTab(await run(auto, () => auto.wait({ ms, text: text || undefined, textGone: textGone || undefined, load, timeoutMs })));
    }
    case "screenshot": {
      const maxSide = int(args, "maxSide", LIMITS.screenshotSide, LIMITS.screenshotSideMin, LIMITS.screenshotSideMax);
      return withTab(await run(auto, () => auto.screenshot(maxSide)));
    }
    case "console": {
      const limit = int(args, "limit", LIMITS.logAnswer, 1, LIMITS.logAnswerMax);
      return withTab(auto.console(limit, bool(args, "onlyErrors", false)));
    }
    case "network": {
      const limit = int(args, "limit", LIMITS.logAnswer, 1, LIMITS.logAnswerMax);
      return withTab(auto.network(limit, optString(args, "urlPattern", 500) || undefined));
    }
  }
  bad("unknown action");
}

function automationFor(browser: ActionBrowser, automationOf: (contentsId: number) => TabAutomation | null, tabId: string): TabAutomation {
  const wc = browser.webContentsOf(tabId);
  const auto = wc ? automationOf(wc.id) : null;
  if (!auto) throw new ActionError("no_tab", `no tab ${tabId}; list the tabs with the tabs action`);
  return auto;
}
