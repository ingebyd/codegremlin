// The stand of the BRW-156 tests on real Electron (browserAutomation.electron.test.ts bundles and starts it): a hidden
// app window with the built-in browser wired as in the app (`windowBrowser`, `setupBrowserProfile`), a local test
// site, and the actions run as the app page's requests would be. Everything lives in a temporary `GREMLIN_HOME`: the
// Electron profile included; no Dock icon, the window never shows or takes focus.
//
// stdin, one JSON per line: `{ id, action: BrowserActionRequest }` runs an action (several at once, as the page could
// send them); `{ id, value: { tabId, expression } }` reads something of a tab's page (main's own test hook);
// `{ id, quit: true }` ends. stdout: `{ ready: true, base }` first, then `{ id, result }` or `{ id, value }`.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { app, BrowserWindow, session, type WebContents } from "electron";
import { BROWSER_PARTITION } from "./browser";
import { browserTabContents, runWindowBrowserAction, setupBrowserProfile, windowBrowser } from "./browserIpc";

const home = process.env.GREMLIN_HOME;
if (!home) {
  console.error("GREMLIN_HOME is required");
  process.exit(2);
}
app.setPath("userData", join(home, "electron"));
app.dock?.hide();

const PAGES: Record<string, string> = {
  "/": `<!doctype html><html><head><title>Test page</title></head><body><main>
<h1>Hello automation</h1>
<nav><a href="/second">Second page</a></nav>
<button id="press" onclick="count++; document.getElementById('out').textContent = 'clicked ' + count">Press me</button>
<label>Name <input id="name" name="name"></label>
<label>Password <input id="pw" type="password"></label>
<label>Card <input id="card" autocomplete="cc-number"></label>
<label><input id="agree" type="checkbox" checked> Agree</label>
<iframe id="frame" title="Pay" style="width: 300px; height: 60px" srcdoc="<input id='inner' aria-label='Inner'>"></iframe>
<button disabled>Disabled one</button>
<input id="pin" name="pinCode" aria-label="Code">
<div style="position: relative; display: inline-block"><button id="under" onclick="document.getElementById('out').textContent = 'under clicked'">Under</button><div style="position: absolute; inset: 0; background: #fff"></div></div>
<p id="out">nothing yet</p>
<ul>${Array.from({ length: 30 }, (_, i) => `<li><a href="/item/${i}">Item number ${i}</a></li>`).join("")}</ul>
<div style="height: 3000px">tall block</div>
<p>Bottom text</p>
</main>
<script>
var count = 0;
console.log("hello from page");
console.error("boom error");
fetch("/api/data?x=1").then((r) => r.json());
</script></body></html>`,
  "/framelog": `<!doctype html><html><head><title>Frame log</title></head><body><iframe id="f"></iframe><script>
console.log("from the top");
// Another origin (localhost, the page is on 127.0.0.1): a frame of its own process.
document.getElementById("f").src = location.protocol + "//localhost:" + location.port + "/childlog";
</script></body></html>`,
  "/childlog": `<!doctype html><html><body><script>console.log("from the frame")</script></body></html>`,
  "/second": `<!doctype html><html><head><title>Second</title></head><body><h1>Second page</h1><button>Other</button></body></html>`,
  "/late": `<!doctype html><html><head><title>Late</title></head><body><p id="p">waiting</p>
<script>setTimeout(() => { document.getElementById("p").textContent = "arrived late"; }, 600);</script></body></html>`,
  "/form": `<!doctype html><html><head><title>Form</title></head><body><form action="/second"><input name="q" aria-label="Query"><button>Go</button></form></body></html>`,
  "/form2": `<!doctype html><html><head><title>Form two</title></head><body><form id="f" action="/second"><input name="q" aria-label="Query"><button id="go">Go</button></form><label for="go">Send it</label><div role="button" tabindex="0" onclick="document.getElementById('f').requestSubmit()">Scripted send</div></body></html>`,
};

function serve(req: IncomingMessage, res: ServerResponse): void {
  const path = (req.url ?? "/").split("?")[0]!;
  if (path === "/api/data") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end('{"ok":true}');
    return;
  }
  const page = PAGES[path];
  if (!page) {
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("not found");
    return;
  }
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end(page);
}

const write = (msg: unknown) => process.stdout.write(`${JSON.stringify(msg)}\n`);

void app.whenReady().then(async () => {
  const server = createServer(serve);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  mkdirSync(join(home, "downloads"), { recursive: true });

  const ses = session.fromPartition(BROWSER_PARTITION);
  setupBrowserProfile(ses, { appName: "Code Gremlin", downloadsDir: () => join(home, "downloads"), confirmDownload: async () => false });
  const win = new BrowserWindow({ show: false, width: 1200, height: 900, focusable: false, webPreferences: { sandbox: true, contextIsolation: true } });
  await win.loadURL("about:blank");
  const browser = windowBrowser(win, { session: ses, lastUrl: () => null, saveUrl: () => undefined, openExternal: () => undefined });
  browser.setBounds({ x: 0, y: 0, width: 1000, height: 700 });

  const lines = createInterface({ input: process.stdin });
  lines.on("line", (line) => {
    let msg: { id: number; action?: unknown; value?: { tabId: string; expression: string }; quit?: boolean };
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
      // The hidden page is throttled (as the automation knows): awake for the look.
      wc.setBackgroundThrottling(false);
      void wc
        .executeJavaScript(msg.value.expression)
        .then(
          (value) => write({ id: msg.id, value }),
          (err) => write({ id: msg.id, value: { error: String(err) } }),
        )
        .finally(() => wc.setBackgroundThrottling(true));
      return;
    }
    void runWindowBrowserAction(browser, msg.action).then((result) => write({ id: msg.id, result }));
  });
  lines.on("close", () => app.exit(0));
  write({ ready: true, base: `http://127.0.0.1:${port}` });
});
