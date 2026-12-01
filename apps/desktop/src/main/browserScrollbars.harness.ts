// The stand of the BRW-163 tests on real Electron (browserScrollbars.electron.test.ts bundles and starts it): a hidden
// app window with the built-in browser wired as in the app (the web profile with its scrollbar style, the drawings'
// session), a local server of test pages, and a plain window in a profile without the style to compare the DOM with.
// Everything lives in a temporary `GREMLIN_HOME`, the Electron profile included; no Dock icon, no window ever shows or
// takes focus.
//
// stdin, one JSON per line, each with an `id`: `tab` opens a new tab (`url`); `navigate` loads `url` in tab `tabId`;
// `drawing` opens a drawing; `value` runs `expression` in a tab's page (`frame`: in that subframe of it instead);
// `reference` loads `url` in the plain window and runs `expression` there; `theme` sets the app's theme; `action` runs
// an agent's action; `shot` saves a tab's picture to `path`; `quit` ends. stdout: `{ ready: true, base }` first, then
// `{ id, ... }` answers.
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { app, BrowserWindow, nativeTheme, protocol, session, type WebContents } from "electron";
import { BROWSER_PARTITION } from "./browser";
import { browserTabContents, runWindowBrowserAction, setupBrowserProfile, setupDrawingSession, windowBrowser } from "./browserIpc";
import { setupBrowserScrollbars } from "./browserScrollbars";
import { DRAWING_PARTITION, DRAWING_SCHEME, DrawingPages } from "./drawingPages";
import { readHtml } from "./htmlPreview";

const home = process.env.GREMLIN_HOME;
if (!home) {
  console.error("GREMLIN_HOME is required");
  process.exit(2);
}
app.setPath("userData", join(home, "electron"));
app.dock?.hide();
protocol.registerSchemesAsPrivileged([{ scheme: DRAWING_SCHEME, privileges: { standard: true, secure: true } }]);

const TALL = `<div style="height:3000px;width:3000px">tall</div>`;
const PAGES: Record<string, string> = {
  "/plain": `<!doctype html><html><head><title>Plain</title></head><body><h1>Plain page</h1><button>Go</button><iframe src="/frame" width="300" height="200"></iframe><iframe srcdoc="${TALL.replace(/"/g, "&quot;")}" width="300" height="200"></iframe>${TALL}</body></html>`,
  "/dark": `<!doctype html><html><head><title>Dark</title></head><body style="background:#1b1d2b;color:#fff"><h1>Dark page</h1>${TALL}</body></html>`,
  "/frame": `<!doctype html><html><head><title>Frame</title></head><body>${TALL}</body></html>`,
  "/own": `<!doctype html><html><head><title>Own</title><style>::-webkit-scrollbar{width:20px;height:20px}::-webkit-scrollbar-thumb{background:rgb(200,0,0)}</style></head><body>${TALL}</body></html>`,
  "/layered": `<!doctype html><html><head><title>Layered</title><style>@layer site { ::-webkit-scrollbar{width:20px;height:20px}::-webkit-scrollbar-thumb{background:rgb(200,0,0)} }</style></head><body>${TALL}</body></html>`,
  "/standard": `<!doctype html><html><head><title>Standard</title><style>html{scrollbar-color:rgb(200,0,0) rgb(0,0,200)}</style></head><body>${TALL}</body></html>`,
};

function serve(req: IncomingMessage, res: ServerResponse): void {
  const page = PAGES[req.url ?? ""];
  res.writeHead(page ? 200 : 404, { "content-type": "text/html; charset=utf-8" });
  res.end(page ?? "");
}

const write = (msg: unknown) => process.stdout.write(`${JSON.stringify(msg)}\n`);

async function run(wc: WebContents, expression: string, frame?: number): Promise<unknown> {
  wc.setBackgroundThrottling(false);
  try {
    const target = frame === undefined ? wc.mainFrame : wc.mainFrame.frames[frame];
    if (!target) return { error: "no frame" };
    return await target.executeJavaScript(expression, false);
  } catch (err) {
    return { error: String(err) };
  } finally {
    if (!wc.isDestroyed()) wc.setBackgroundThrottling(true);
  }
}

void app.whenReady().then(async () => {
  const server = createServer(serve);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  mkdirSync(join(home, "project"), { recursive: true });
  const folder = realpathSync(join(home, "project"));
  writeFileSync(join(folder, "index.html"), `<!doctype html><html><head><title>Drawing</title></head><body><h1>Drawing</h1>${TALL}</body></html>`);

  const ses = session.fromPartition(BROWSER_PARTITION);
  setupBrowserProfile(ses, { appName: "Code Gremlin", downloadsDir: () => join(home, "downloads"), confirmDownload: async () => false });
  await setupBrowserScrollbars(ses, join(home, "electron", "browser-scrollbars"));
  const drawings = new DrawingPages((sessionId, path) => readHtml(sessionId === "s1" ? folder : null, path));
  const dses = session.fromPartition(DRAWING_PARTITION, { cache: false });
  await setupDrawingSession(dses, drawings);
  const win = new BrowserWindow({ show: false, width: 1200, height: 900, focusable: false, webPreferences: { sandbox: true, contextIsolation: true } });
  await win.loadURL("about:blank");
  const browser = windowBrowser(win, { session: ses, drawingSession: () => dses, lastUrl: () => null, saveUrl: () => undefined, openExternal: () => undefined, showPopups: false });
  browser.setBounds({ x: 0, y: 0, width: 1000, height: 700 });
  // The same pages without the style: a plain window in a profile of its own.
  const reference = new BrowserWindow({ show: false, width: 1000, height: 700, focusable: false, webPreferences: { partition: "reference", sandbox: true, contextIsolation: true } });

  write({ ready: true, base });
  createInterface({ input: process.stdin }).on("line", (line) => {
    void (async () => {
      const msg = JSON.parse(line) as {
        id: number;
        tab?: string;
        navigate?: { tabId: string; url: string };
        drawing?: string;
        value?: { tabId: string; expression: string; frame?: number };
        reference?: { url: string; expression: string };
        theme?: "light" | "dark";
        action?: unknown;
        shot?: { tabId: string; path: string };
        quit?: true;
      };
      if (msg.quit) {
        server.close();
        app.exit(0);
        return;
      }
      if (msg.tab !== undefined) return write({ id: msg.id, tabId: browser.newTab(msg.tab) });
      if (msg.navigate) return write({ id: msg.id, ok: browser.navigate(msg.navigate.tabId, msg.navigate.url) });
      if (msg.drawing !== undefined) {
        const url = drawings.put(`${win.webContents.id}:`, "s1", join(folder, msg.drawing));
        return write({ id: msg.id, url, tabId: browser.openDrawing(url) });
      }
      if (msg.value) {
        const wc = browserTabContents(win, msg.value.tabId) as unknown as WebContents | null;
        return write({ id: msg.id, value: wc ? await run(wc, msg.value.expression, msg.value.frame) : null });
      }
      if (msg.reference) {
        await reference.loadURL(msg.reference.url);
        return write({ id: msg.id, value: await run(reference.webContents, msg.reference.expression) });
      }
      if (msg.theme) {
        nativeTheme.themeSource = msg.theme;
        return write({ id: msg.id, ok: true });
      }
      if (msg.action) return write({ id: msg.id, result: await runWindowBrowserAction(browser, msg.action) });
      if (msg.shot) {
        const wc = browserTabContents(win, msg.shot.tabId) as unknown as WebContents | null;
        if (!wc) return write({ id: msg.id, ok: false });
        // Only the open tab is drawn.
        browser.selectTab(msg.shot.tabId);
        await new Promise((r) => setTimeout(r, 500));
        const image = await wc.capturePage();
        writeFileSync(msg.shot.path, image.toPNG());
        return write({ id: msg.id, ok: true, size: image.getSize() });
      }
    })();
  });
});
