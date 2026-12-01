// The stand of the BRW-158 tests on real Electron (drawingPages.electron.test.ts bundles and starts it): a hidden app
// window with the built-in browser wired as in the app (`windowBrowser`, the web profile, the drawings' session), a
// drawings folder, and local listeners that count every request (HTTP), connection (TCP, a TURN server's port) and
// packet (UDP, a STUN server's port) that reaches them. Everything lives in a temporary `GREMLIN_HOME`, the Electron
// profile included; no Dock icon, no window ever shows or takes focus.
//
// stdin, one JSON per line, each with an `id`: `open` opens a drawing (`path` in the folder) as the preview's button
// would; `action` runs an agent's action; `value` reads a tab's page; `hits` gives the counts; `quit` ends. stdout:
// `{ ready: true, base, tcp, udp, folder }` first, then `{ id, ... }` answers.
import { createSocket } from "node:dgram";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { app, BrowserWindow, protocol, session, type WebContents } from "electron";
import { BROWSER_PARTITION } from "./browser";
import { browserTabContents, runWindowBrowserAction, setupBrowserProfile, setupDrawingSession, windowBrowser } from "./browserIpc";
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

const hits = { http: [] as string[], tcp: 0, udp: 0 };

function serve(req: IncomingMessage, res: ServerResponse): void {
  hits.http.push(req.url ?? "");
  res.writeHead(200, { "content-type": "text/html; charset=utf-8", "access-control-allow-origin": "*" });
  res.end("<!doctype html><title>Web</title><h1>Web page</h1>");
}

const write = (msg: unknown) => process.stdout.write(`${JSON.stringify(msg)}\n`);

async function run(wc: WebContents, expression: string): Promise<unknown> {
  wc.setBackgroundThrottling(false);
  try {
    return await wc.executeJavaScript(expression, false);
  } catch (err) {
    return { error: String(err) };
  } finally {
    if (!wc.isDestroyed()) wc.setBackgroundThrottling(true);
  }
}

/** A drawing that tries every way out it can: requests, a socket, WebRTC (TURN over TCP, STUN), an icon, a frame. */
function drawing(base: string, tcp: number, udp: number): string {
  return `<!doctype html><html><head><title>Drawing</title>
<link rel="icon" href="${base}/icon.png">
<link rel="stylesheet" href="${base}/style.css">
<link rel="prefetch" href="${base}/prefetch">
</head><body><h1>Drawing</h1><button>Buy</button>
<img src="${base}/img.png">
<iframe src="${base}/frame"></iframe>
<script>
console.error("drawing-error");
window.tries = {};
const note = (k, v) => { window.tries[k] = v; };
fetch("${base}/fetch").then(() => note("fetch", "ok"), (e) => note("fetch", String(e)));
try { new WebSocket("${base.replace("http", "ws")}/ws"); } catch (e) { note("ws", String(e)); }
try { navigator.sendBeacon("${base}/beacon", "x"); } catch (e) { note("beacon", String(e)); }
try {
  const pc = new RTCPeerConnection({ iceServers: [
    { urls: "turn:127.0.0.1:${tcp}?transport=tcp", username: "u", credential: "p" },
    { urls: "stun:127.0.0.1:${udp}" },
  ] });
  pc.createDataChannel("x");
  pc.onicecandidate = (e) => { if (e.candidate) (window.candidates ||= []).push(e.candidate.candidate); };
  pc.createOffer().then((o) => pc.setLocalDescription(o)).then(() => note("rtc", "offer"), (e) => note("rtc", String(e)));
} catch (e) { note("rtc", String(e)); }
const f = document.createElement("iframe");
f.srcdoc = "<script>fetch('${base}/srcdoc').catch(() => {});<\\/script>";
document.body.appendChild(f);
</script></body></html>`;
}

void app.whenReady().then(async () => {
  const server = createServer(serve);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const tcpServer = createTcpServer((socket) => {
    hits.tcp++;
    socket.destroy();
  });
  await new Promise<void>((r) => tcpServer.listen(0, "127.0.0.1", r));
  const tcp = (tcpServer.address() as { port: number }).port;
  const udpSocket = createSocket("udp4");
  udpSocket.on("message", () => hits.udp++);
  await new Promise<void>((r) => udpSocket.bind(0, "127.0.0.1", r));
  const udp = udpSocket.address().port;

  mkdirSync(join(home, "project"), { recursive: true });
  // The real path, as main's checks give it (`statHtml`): the drawing's address names that file.
  const folder = realpathSync(join(home, "project"));
  writeFileSync(join(folder, "index.html"), drawing(base, tcp, udp));

  const ses = session.fromPartition(BROWSER_PARTITION);
  setupBrowserProfile(ses, { appName: "Code Gremlin", downloadsDir: () => join(home, "downloads"), confirmDownload: async () => false });
  const drawings = new DrawingPages((sessionId, path) => readHtml(sessionId === "s1" ? folder : null, path));
  const dses = session.fromPartition(DRAWING_PARTITION, { cache: false });
  await setupDrawingSession(dses, drawings);
  const win = new BrowserWindow({ show: false, width: 1200, height: 900, focusable: false, webPreferences: { sandbox: true, contextIsolation: true } });
  await win.loadURL("about:blank");
  const browser = windowBrowser(win, { session: ses, drawingSession: () => dses, lastUrl: () => null, saveUrl: () => undefined, openExternal: () => undefined, showPopups: false });
  browser.setBounds({ x: 0, y: 0, width: 1000, height: 700 });

  write({ ready: true, base, tcp, udp, folder });
  createInterface({ input: process.stdin }).on("line", (line) => {
    void (async () => {
      const msg = JSON.parse(line) as { id: number; open?: string; action?: unknown; value?: { tabId: string; expression: string }; hits?: true; quit?: true };
      if (msg.quit) {
        server.close();
        tcpServer.close();
        udpSocket.close();
        app.exit(0);
        return;
      }
      if (msg.open !== undefined) {
        const url = drawings.put(`${win.webContents.id}:`, "s1", join(folder, msg.open));
        return write({ id: msg.id, url, tabId: browser.openDrawing(url) });
      }
      if (msg.action) return write({ id: msg.id, result: await runWindowBrowserAction(browser, msg.action) });
      if (msg.value) {
        const wc = browserTabContents(win, msg.value.tabId) as unknown as WebContents | null;
        return write({ id: msg.id, value: wc ? await run(wc, msg.value.expression) : null });
      }
      if (msg.hits) return write({ id: msg.id, value: hits });
    })();
  });
});
