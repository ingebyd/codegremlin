// The stand of the BRW-161 tests on real Electron (browserPopup.electron.test.ts bundles and starts it): a hidden app
// window with the built-in browser wired as in the app (`windowBrowser`, `setupBrowserProfile`), its sign-in popups kept
// hidden, and a local site whose page opens a popup that answers it through `window.opener`. Everything lives in a
// temporary `GREMLIN_HOME`, the Electron profile included; no Dock icon, no window ever shows or takes focus.
//
// stdin, one JSON per line, each with an `id`: `action` runs an agent's action; `value` reads a tab's page; `popupValue`
// runs code in a popup's page; `popups` describes the open popups; `closeTab` and `closePopup` close one as the user
// would; `quit` ends. stdout: `{ ready: true, base }` first, then `{ id, ... }` answers.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { app, BrowserWindow, session, type WebContents } from "electron";
import { appWindows } from "./appWindows";
import { BROWSER_PARTITION } from "./browser";
import { automationOf, browserPopupsOf, browserTabContents, runWindowBrowserAction, setupBrowserProfile, windowBrowser } from "./browserIpc";

const home = process.env.GREMLIN_HOME;
if (!home) {
  console.error("GREMLIN_HOME is required");
  process.exit(2);
}
app.setPath("userData", join(home, "electron"));
app.dock?.hide();

const PAGES: Record<string, string> = {
  "/": `<!doctype html><html><head><title>Opener</title></head><body>
<a id="blank" href="/second" target="_blank">New tab link</a>
<script>
window.got = [];
window.addEventListener("message", (e) => { window.got.push({ data: e.data, origin: e.origin }); });
</script></body></html>`,
  "/popup": `<!doctype html><html><head><title>Sign in</title></head><body><h1>Sign in</h1>
<label>Password <input id="pw" type="password"></label>
<script>window.opener.postMessage({ token: "secret-token" }, "*");</script></body></html>`,
  "/second": `<!doctype html><html><head><title>Second</title></head><body><h1>Second page</h1></body></html>`,
};

function serve(req: IncomingMessage, res: ServerResponse): void {
  if ((req.url ?? "").startsWith("/empty")) {
    res.writeHead(204);
    res.end();
    return;
  }
  const page = PAGES[(req.url ?? "/").split("?")[0]!];
  res.writeHead(page ? 200 : 404, { "content-type": page ? "text/html; charset=utf-8" : "text/plain" });
  res.end(page ?? "not found");
}

const write = (msg: unknown) => process.stdout.write(`${JSON.stringify(msg)}\n`);

/** Runs `expression` in a page, awake (a hidden page is throttled), as the user's gesture when `gesture`. */
async function run(wc: WebContents, expression: string, gesture = false): Promise<unknown> {
  wc.setBackgroundThrottling(false);
  try {
    return await wc.executeJavaScript(expression, gesture);
  } catch (err) {
    return { error: String(err) };
  } finally {
    if (!wc.isDestroyed()) wc.setBackgroundThrottling(true);
  }
}

void app.whenReady().then(async () => {
  const server = createServer(serve);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  mkdirSync(join(home, "downloads"), { recursive: true });

  const ses = session.fromPartition(BROWSER_PARTITION);
  setupBrowserProfile(ses, { appName: "Code Gremlin", downloadsDir: () => join(home, "downloads"), confirmDownload: async () => false });
  const win = new BrowserWindow({ show: false, width: 1200, height: 900, focusable: false, webPreferences: { sandbox: true, contextIsolation: true } });
  await win.loadURL("about:blank");
  const browser = windowBrowser(win, { session: ses, lastUrl: () => null, saveUrl: () => undefined, openExternal: () => undefined, showPopups: false });
  browser.setBounds({ x: 0, y: 0, width: 1000, height: 700 });

  const list = () => browserPopupsOf(win)?.list() ?? [];
  // The preferences a page really runs with: Electron's own (undocumented) getter, the one its tests use.
  type Prefs = { safeDialogs?: boolean; sandbox?: boolean; contextIsolation?: boolean; nodeIntegration?: boolean; preload?: string; webviewTag?: boolean; javascript?: boolean };
  const prefsOf = (wc: WebContents): Prefs => (wc as unknown as { getLastWebPreferences(): Prefs | null }).getLastWebPreferences() ?? {};
  const describePopups = () =>
    list().map(({ win: pw, contents: wc }) => {
      const prefs = prefsOf(wc);
      const strip = pw.webContents;
      const stripUrl = strip.getURL();
      return {
        contentsId: wc.id,
        url: wc.getURL(),
        strip: stripUrl.startsWith("data:") ? decodeURIComponent(stripUrl.slice(stripUrl.indexOf(",") + 1)) : stripUrl,
        stripScript: prefsOf(strip).javascript,
        title: pw.getTitle(),
        sameProfile: wc.session === ses,
        prefs: { safeDialogs: prefs.safeDialogs, sandbox: prefs.sandbox, contextIsolation: prefs.contextIsolation, nodeIntegration: prefs.nodeIntegration, preload: prefs.preload ?? null, webviewTag: prefs.webviewTag },
        automated: automationOf(wc.id) !== null,
        ownedAsTab: browser.owns(wc.id),
        childOfApp: pw.getParentWindow() === win,
        pageShown: pw.contentView.children.some((v) => (v as { webContents?: WebContents }).webContents === wc && v.getVisible()),
        appWindow: appWindows().includes(pw),
        fullScreenable: pw.isFullScreenable(),
        visible: pw.isVisible(),
        pageBounds: { width: pw.getContentBounds().width, height: pw.getContentBounds().height },
      };
    });

  const lines = createInterface({ input: process.stdin });
  lines.on("line", (line) => {
    let msg: { id: number; action?: unknown; value?: { tabId: string; expression: string }; popupValue?: { index: number; expression: string; gesture?: boolean }; popups?: boolean; closeTab?: string; closePopup?: number; quit?: boolean };
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg.quit) {
      server.close();
      app.exit(0);
      return;
    }
    if (msg.value) {
      const wc = browserTabContents(win, msg.value.tabId) as unknown as WebContents | null;
      if (!wc) return write({ id: msg.id, value: null });
      void run(wc, msg.value.expression, true).then((value) => write({ id: msg.id, value }));
      return;
    }
    if (msg.popupValue) {
      const wc = list()[msg.popupValue.index]?.contents;
      if (!wc) return write({ id: msg.id, value: null });
      void run(wc, msg.popupValue.expression, msg.popupValue.gesture ?? false).then((value) => write({ id: msg.id, value }));
      return;
    }
    if (msg.popups) return write({ id: msg.id, value: describePopups() });
    if (msg.closeTab) {
      browser.closeTab(msg.closeTab);
      return write({ id: msg.id, value: true });
    }
    if (msg.closePopup !== undefined) {
      list()[msg.closePopup]?.win.close();
      return write({ id: msg.id, value: true });
    }
    void runWindowBrowserAction(browser, msg.action).then((result) => write({ id: msg.id, result }));
  });
  lines.on("close", () => app.exit(0));
  write({ ready: true, base: `http://127.0.0.1:${port}` });
});
