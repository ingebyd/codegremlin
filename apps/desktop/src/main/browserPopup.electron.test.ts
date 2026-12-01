// @vitest-environment node
// BRW-161 on real Electron: the stand (browserPopup.harness.ts, bundled here) runs a hidden app window with the built-in
// browser in a temporary GREMLIN_HOME and a local site. A page's popup with window features opens as a window of its
// own that keeps `window.opener` and answers the page with `postMessage`; a target=_blank link stays a tab; the popup
// has the tab's restrictions, shows its address read only, closes on `window.close()`, by the user and with its tab;
// the agent's actions never reach it.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import type { BrowserActionRequest, BrowserActionResult } from "../shared/api";
import { MAX_POPUPS, POPUP_STRIP_HEIGHT } from "./browserPopup";

const HARNESS = resolve(import.meta.dirname, "browserPopup.harness.ts");
const canRun = process.platform === "darwin" || Boolean(process.env.DISPLAY);

interface PopupInfo {
  contentsId: number;
  url: string;
  strip: string;
  stripScript: boolean | undefined;
  title: string;
  sameProfile: boolean;
  prefs: { safeDialogs: boolean; sandbox: boolean; contextIsolation: boolean; nodeIntegration: boolean; preload: string | null; webviewTag: boolean };
  automated: boolean;
  ownedAsTab: boolean;
  childOfApp: boolean;
  pageShown: boolean;
  appWindow: boolean;
  fullScreenable: boolean;
  visible: boolean;
  pageBounds: { width: number; height: number };
}

class Stand {
  private seq = 0;
  private waiting = new Map<number, (msg: any) => void>();
  base = "";

  constructor(private readonly child: ChildProcessWithoutNullStreams) {}

  static async start(entry: string, home: string): Promise<Stand> {
    const electron = createRequire(import.meta.url)("electron") as unknown as string;
    const env: NodeJS.ProcessEnv = { ...process.env, GREMLIN_HOME: home };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(electron, [entry], { env, stdio: ["pipe", "pipe", "pipe"] });
    const stand = new Stand(child);
    let stderr = "";
    child.stderr.on("data", (d) => (stderr += String(d)));
    await new Promise<void>((ok, fail) => {
      const timer = setTimeout(() => {
        // Never leave an Electron behind: stopped before the failure is reported.
        child.once("exit", () => fail(new Error(`the stand did not start:\n${stderr}`)));
        child.kill("SIGKILL");
      }, 30000);
      child.once("exit", (code) => {
        clearTimeout(timer);
        fail(new Error(`the stand exited (${code}):\n${stderr}`));
      });
      createInterface({ input: child.stdout }).on("line", (line) => {
        let msg: any;
        try {
          msg = JSON.parse(line);
        } catch {
          return;
        }
        if (msg.ready) {
          clearTimeout(timer);
          stand.base = msg.base;
          ok();
          return;
        }
        stand.waiting.get(msg.id)?.(msg);
        stand.waiting.delete(msg.id);
      });
    });
    return stand;
  }

  private send(body: Record<string, unknown>): Promise<any> {
    const id = ++this.seq;
    return new Promise((ok) => {
      this.waiting.set(id, ok);
      this.child.stdin.write(`${JSON.stringify({ id, ...body })}\n`);
    });
  }

  async act(action: BrowserActionRequest["action"], args: Record<string, unknown> = {}, tabId?: string): Promise<BrowserActionResult> {
    return (await this.send({ action: { action, args, tabId } })).result;
  }

  async ok(action: BrowserActionRequest["action"], args: Record<string, unknown> = {}, tabId?: string): Promise<Record<string, any>> {
    const res = await this.act(action, args, tabId);
    if (!res.ok) throw new Error(`${action} failed: ${res.error.code} ${res.error.message}`);
    return res.result as Record<string, any>;
  }

  async value(tabId: string, expression: string): Promise<any> {
    return (await this.send({ value: { tabId, expression } })).value;
  }

  async popupValue(index: number, expression: string, gesture = false): Promise<any> {
    return (await this.send({ popupValue: { index, expression, gesture } })).value;
  }

  async popups(): Promise<PopupInfo[]> {
    return (await this.send({ popups: true })).value;
  }

  async closeTab(tabId: string): Promise<void> {
    await this.send({ closeTab: tabId });
  }

  async closePopup(index: number): Promise<void> {
    await this.send({ closePopup: index });
  }

  async stop(): Promise<void> {
    if (this.child.exitCode !== null) return;
    const exited = new Promise((r) => this.child.once("exit", r));
    this.child.stdin.write(`${JSON.stringify({ id: 0, quit: true })}\n`);
    const timer = setTimeout(() => this.child.kill("SIGKILL"), 5000);
    await exited;
    clearTimeout(timer);
  }
}

/** Polls `read` until `done` says so, or fails after `ms`. */
async function until<T>(read: () => Promise<T>, done: (v: T) => boolean, ms = 8000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await read();
    if (done(v)) return v;
    if (Date.now() > end) throw new Error(`timed out; last: ${JSON.stringify(v).slice(0, 500)}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

describe.skipIf(!canRun)("sign-in popups on real Electron (BRW-161)", () => {
  let dir = "";
  let stand: Stand;

  /** A fresh opener: one tab on the site's page, no popups left from a test before. */
  async function fresh(): Promise<string> {
    const tabs = (await stand.ok("tabs")).tabs as { id: string }[];
    for (const t of tabs.slice(1)) await stand.closeTab(t.id);
    for (let p = await stand.popups(); p.length > 0; p = await stand.popups()) {
      await stand.closePopup(0);
      await until(() => stand.popups(), (now) => now.length < p.length);
    }
    const nav = await stand.ok("navigate", { url: `${stand.base}/` });
    return nav.tabId as string;
  }

  async function openPopup(tabId: string, count = 1): Promise<PopupInfo[]> {
    await stand.value(tabId, `window.signin = window.open("${stand.base}/popup", "signin", "popup,width=480,height=600"); true`);
    return until(() => stand.popups(), (p) => p.length === count && p.every((x) => x.url.endsWith("/popup")));
  }

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "gremlin-brw161-"));
    const { build } = await import("vite");
    await build({
      configFile: false,
      logLevel: "silent",
      build: {
        ssr: HARNESS,
        outDir: join(dir, "out"),
        emptyOutDir: true,
        minify: false,
        rollupOptions: { external: ["electron", /^node:/], output: { format: "es", entryFileNames: "harness.mjs" } },
      },
    });
    stand = await Stand.start(join(dir, "out", "harness.mjs"), join(dir, "home"));
  }, 90000);

  afterAll(async () => {
    await stand?.stop();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  test("a popup keeps window.opener and answers the page with postMessage", async () => {
    const tabId = await fresh();
    const [popup] = await openPopup(tabId);
    const got = await until(() => stand.value(tabId, "window.got"), (g: unknown[]) => g.length > 0);
    expect(got).toEqual([{ data: { token: "secret-token" }, origin: stand.base }]);
    expect(await stand.popupValue(0, "window.opener !== null")).toBe(true);
    // A window of its own over the app window, the page's size as asked, the address strip above it.
    expect(popup).toMatchObject({ childOfApp: true, appWindow: false, visible: false, sameProfile: true, pageBounds: { width: 480, height: 600 + POPUP_STRIP_HEIGHT } });
    // Not a tab: the browser's tabs are still the one.
    expect((await stand.ok("tabs")).tabs).toHaveLength(1);
  });

  test("the popup shows its address read only, in a strip that runs no script", async () => {
    const tabId = await fresh();
    const [popup] = await openPopup(tabId);
    const host = new URL(stand.base).host;
    const info = await until(() => stand.popups(), (p) => p[0]?.strip.includes("/popup") ?? false);
    expect(info[0]!.strip).toContain(`<i>http://</i><b><bdi>${host}</bdi></b><span>/popup</span>`);
    // The page shows once the strip names its site.
    await until(() => stand.popups(), (p) => p[0]?.pageShown === true);
    expect(info[0]!.title).toBe(`http://${host}`);
    expect(popup!.stripScript).toBe(false);
    // The page moves on: the strip follows; a page title never shows there.
    await stand.popupValue(0, `history.pushState(null, "", "/popup?step=2"); document.title = "accounts.google.com"; true`);
    const moved = await until(() => stand.popups(), (p) => p[0]?.strip.includes("step=2") ?? false);
    expect(moved[0]!.title).toBe(`http://${host}`);
  });

  test("the popup has the tab's restrictions: no Node, no preload, sandbox, http(s) only, no fullscreen, no permissions", async () => {
    const tabId = await fresh();
    const [popup] = await openPopup(tabId);
    expect(popup!.prefs).toEqual({ safeDialogs: true, sandbox: true, contextIsolation: true, nodeIntegration: false, preload: null, webviewTag: false });
    expect(popup!.fullScreenable).toBe(false);
    expect(await stand.popupValue(0, "[typeof require, typeof process, typeof window.agent]")).toEqual(["undefined", "undefined", "undefined"]);
    expect(await stand.popupValue(0, `navigator.permissions.query({ name: "geolocation" }).then((s) => s.state)`)).toBe("denied");
    expect(await stand.popupValue(0, "Notification.requestPermission()", true)).toBe("denied");
    // Fullscreen is refused (or never granted): the page never goes over the whole screen.
    const fs = await stand.popupValue(
      0,
      `Promise.race([document.documentElement.requestFullscreen().then(() => "full", () => "refused"), new Promise((r) => setTimeout(() => r("pending"), 1000))]).then((r) => [r, document.fullscreenElement === null])`,
      true,
    );
    expect(fs[0]).not.toBe("full");
    expect(fs[1]).toBe(true);
    // Another scheme: never loaded there.
    await stand.popupValue(0, `location.href = "file:///etc/hosts"; true`);
    await new Promise((r) => setTimeout(r, 300));
    expect((await stand.popups())[0]!.url).toBe(`${stand.base}/popup`);
  });

  test("window.close() closes the popup window; the opener sees it closed", async () => {
    const tabId = await fresh();
    await openPopup(tabId);
    await stand.popupValue(0, "window.close(); true");
    await until(() => stand.popups(), (p) => p.length === 0);
    expect(await stand.value(tabId, "window.signin.closed")).toBe(true);
  });

  test("the user closing the window, or the tab that opened it, closes the popup", async () => {
    let tabId = await fresh();
    await openPopup(tabId);
    await stand.closePopup(0);
    await until(() => stand.popups(), (p) => p.length === 0);
    expect(await stand.value(tabId, "window.signin.closed")).toBe(true);

    // A second tab opens a popup, then the tab closes: the popup goes with it.
    await stand.value(tabId, `window.open("${stand.base}/", "_blank"); true`);
    tabId = (await until(async () => (await stand.ok("tabs")).tabs as { id: string }[], (t) => t.length === 2))[1]!.id;
    await until(() => stand.value(tabId, "document.readyState"), (s) => s === "complete");
    await openPopup(tabId);
    await stand.closeTab(tabId);
    await until(() => stand.popups(), (p) => p.length === 0);
  });

  test("a target=_blank link and a window.open without features stay tabs", async () => {
    const tabId = await fresh();
    const link = /\[(ref_\d+)\]/.exec((await stand.ok("find", { query: "New tab link" })).results)![1]!;
    await stand.ok("click", { ref: link });
    let tabs = await until(async () => (await stand.ok("tabs")).tabs as { url: string }[], (t) => t.length === 2);
    expect(tabs[1]!.url).toBe(`${stand.base}/second`);
    await stand.value(tabId, `window.open("${stand.base}/second?plain=1"); true`);
    tabs = await until(async () => (await stand.ok("tabs")).tabs as { url: string }[], (t) => t.length === 3);
    expect(tabs[2]!.url).toBe(`${stand.base}/second?plain=1`);
    expect(await stand.popups()).toEqual([]);
  });

  test("the agent never sees or drives the popup", async () => {
    const tabId = await fresh();
    const [popup] = await openPopup(tabId);
    expect(popup).toMatchObject({ automated: false, ownedAsTab: false });
    const tabs = (await stand.ok("tabs")).tabs as { id: string; url: string }[];
    expect(tabs.map((t) => t.url)).toEqual([`${stand.base}/`]);
    // The popup's password field is in none of the tabs' pages the agent reads.
    expect((await stand.ok("read_page")).tree).not.toContain("Password");
    expect((await stand.ok("find", { query: "Password" })).matches).toBe(0);
    // The agent's actions on the opener still work while the popup is open.
    expect((await stand.ok("get_text")).text).toContain("New tab link");
  });

  test(`a page gets at most ${MAX_POPUPS} popups at once; more are refused, never opened as tabs`, async () => {
    const tabId = await fresh();
    const urls = Array.from({ length: MAX_POPUPS + 2 }, (_, i) => `${stand.base}/second?n=${i}`);
    const opened = await stand.value(tabId, `${JSON.stringify(urls)}.map((u, i) => window.open(u, "w" + i, "popup,width=400,height=400") !== null)`);
    expect(opened).toEqual(urls.map((_, i) => i < MAX_POPUPS));
    await until(() => stand.popups(), (p) => p.length === MAX_POPUPS);
    await new Promise((r) => setTimeout(r, 200));
    expect((await stand.ok("tabs")).tabs).toHaveLength(1);
  });

  test("the address strip shows nothing of a site until its page commits", async () => {
    const tabId = await fresh();
    // An address of another site that answers with no page (204): the popup keeps its empty document, which belongs
    // to the opener, and the strip says so, never the site asked for.
    const other = stand.base.replace("127.0.0.1", "localhost");
    await stand.value(tabId, `window.open("${other}/empty", "e", "popup,width=400,height=400"); true`);
    const host = new URL(stand.base).host;
    await until(() => stand.popups(), (p) => p.length === 1 && p[0]!.title === `http://${host}`);
    await new Promise((r) => setTimeout(r, 300));
    const now = (await stand.popups())[0]!;
    expect(now.strip).not.toContain("localhost");
    expect(now.strip).toContain(`<b><bdi>${host}</bdi></b><span> about:blank</span>`);
  });
});
