// Electron's side of «PNG» / «PDF» (DES-145, `htmlExport.ts`): the hidden window, its session, the save dialog and the
// IPC handler. Only the app's own page asks; the path is resolved again in main against the session's drawings root.
import { BrowserWindow, dialog, ipcMain, session, type IpcMainEvent, type Session } from "electron";
import { IPC, type HtmlExportFormat } from "../shared/api";
import type { Language } from "../shared/language";
import { htmlExporter, writeExport, type ExportPage, type HtmlExportDeps } from "./htmlExport";
import { markHelperWindow } from "./appWindows";
import { canvasSnapshotter, snapshotRequests } from "./canvasSnapshot";
import { PREVIEW_SCHEME, PreviewSnapshots } from "./previewScheme";

/** The hidden window's session: in memory (no `persist:`), shared with nothing else. */
export const EXPORT_PARTITION = "gremlin-export";

/** Schemes the hidden window may load: the snapshot, and what the page makes itself. */
const ALLOWED_PROTOCOLS = new Set([`${PREVIEW_SCHEME}:`, "data:", "blob:"]);

/**
 * A proxy nobody listens on: whatever bypasses `webRequest` (WebRTC over TCP, with UDP refused by the window's WebRTC
 * policy) has nowhere to go.
 */
const DEAD_PROXY = "socks5://127.0.0.1:9";

let exportSession: Promise<Session> | null = null;

/**
 * The session of the hidden windows, set up once (after `ready`): its scheme serves `snapshots`, nothing else loads,
 * and its proxy goes nowhere.
 */
function exportSessionFor(snapshots: PreviewSnapshots): Promise<Session> {
  exportSession ??= setUpExportSession(snapshots).catch((err) => {
    exportSession = null;
    throw err;
  });
  return exportSession;
}

async function setUpExportSession(snapshots: PreviewSnapshots): Promise<Session> {
  const ses = session.fromPartition(EXPORT_PARTITION, { cache: false });
  await ses.setProxy({ mode: "fixed_servers", proxyRules: DEAD_PROXY, proxyBypassRules: "<-loopback>" });
  ses.protocol.handle(PREVIEW_SCHEME, (request) => snapshots.respond(request.url));
  ses.webRequest.onBeforeRequest((details, callback) => {
    let allowed = false;
    try {
      allowed = ALLOWED_PROTOCOLS.has(new URL(details.url).protocol);
    } catch {
      // not a URL
    }
    callback({ cancel: !allowed });
  });
  ses.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  ses.setPermissionCheckHandler(() => false);
  return ses;
}

/** A hidden window with the preview's isolation (see `htmlExport.ts`). */
export async function createExportPage(snapshots: PreviewSnapshots, width: number, height: number): Promise<ExportPage> {
  const ses = await exportSessionFor(snapshots);
  const win = new BrowserWindow({
    width,
    height,
    useContentSize: true,
    show: false,
    // A tall page is laid out in a window taller than the screen (macOS keeps windows within it otherwise).
    enableLargerThanScreen: true,
    paintWhenInitiallyHidden: true,
    webPreferences: {
      session: ses,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      webviewTag: false,
      javascript: true,
      webSecurity: true,
      backgroundThrottling: false,
      spellcheck: false,
    },
  });
  // Never taken for the app's window (the Dock, a notification's click, a second launch).
  markHelperWindow(win);
  const wc = win.webContents;
  // No WebRTC past the proxy (and the proxy goes nowhere): the page cannot reach the network that way either.
  wc.setWebRTCIPHandlingPolicy("disable_non_proxied_udp");
  wc.setWindowOpenHandler(() => ({ action: "deny" }));
  wc.on("will-navigate", (e) => e.preventDefault());
  wc.on("will-frame-navigate", (e) => {
    if (!e.isMainFrame) e.preventDefault();
  });
  wc.on("will-redirect", (e) => e.preventDefault());
  wc.setAudioMuted(true);
  return {
    load: (url) => win.loadURL(url),
    // Never as a user gesture: the page gets no user activation (popups, clipboard, fullscreen).
    run: <T>(script: string) => wc.executeJavaScript(script, false) as Promise<T>,
    insertCss: async (css) => {
      await wc.insertCSS(css);
    },
    resize: async (w, h) => {
      win.setContentSize(w, h);
    },
    // DevTools' capture beyond the viewport: the viewport keeps its height (a `100vh` block stays as on screen).
    capture: async (w, h) => {
      if (!wc.debugger.isAttached()) wc.debugger.attach("1.3");
      const shot = (await wc.debugger.sendCommand("Page.captureScreenshot", {
        format: "png",
        captureBeyondViewport: true,
        fromSurface: true,
        clip: { x: 0, y: 0, width: w, height: h, scale: 1 },
      })) as { data: string };
      return Buffer.from(shot.data, "base64");
    },
    pdf: ({ width: w, height: h, cssPageSize }) =>
      wc.printToPDF({
        printBackground: true,
        preferCSSPageSize: cssPageSize,
        pageSize: { width: w, height: h },
        margins: { top: 0, bottom: 0, left: 0, right: 0 },
      }),
    close: () => {
      if (!win.isDestroyed()) win.destroy();
    },
  };
}

export interface HtmlExportIpcDeps {
  folderOf: HtmlExportDeps["folderOf"];
  fromAppPage(event: Pick<IpcMainEvent, "senderFrame">): boolean;
  /** The UI language, as the renderer picks it (the save dialog's title). */
  language(): Language;
}

/** Titles of the save dialog. */
export const EXPORT_DIALOG_TITLES = {
  ru: { png: "Сохранить PNG", pdf: "Сохранить PDF" },
  en: { png: "Save PNG", pdf: "Save PDF" },
} satisfies Record<Language, Record<HtmlExportFormat, string>>;

/**
 * The hidden windows' own snapshots: the app page's scheme never serves them, and the other way round. One for every
 * hidden window (the export, the canvas's frame snapshots, CNV-169): their session's scheme is set up once, with it.
 */
let hiddenSnapshots: PreviewSnapshots | null = null;
export function exportSnapshots(): PreviewSnapshots {
  hiddenSnapshots ??= new PreviewSnapshots();
  return hiddenSnapshots;
}

export function registerHtmlExportHandler(deps: HtmlExportIpcDeps): void {
  const snapshots = exportSnapshots();
  const exportHtml = htmlExporter({
    folderOf: deps.folderOf,
    snapshots,
    createPage: (w, h) => createExportPage(snapshots, w, h),
    async saveDialog({ defaultPath, format, owner }) {
      const parent = owner instanceof BrowserWindow ? owner : null;
      const options = {
        title: EXPORT_DIALOG_TITLES[deps.language()][format],
        defaultPath,
        filters: [format === "png" ? { name: "PNG", extensions: ["png"] } : { name: "PDF", extensions: ["pdf"] }],
        properties: ["createDirectory", "showOverwriteConfirmation"] as Array<"createDirectory" | "showOverwriteConfirmation">,
      };
      const r = parent && !parent.isDestroyed() ? await dialog.showSaveDialog(parent, options) : await dialog.showSaveDialog(options);
      return r.canceled || !r.filePath ? null : r.filePath;
    },
    writeFile: writeExport,
  });
  ipcMain.handle(IPC.htmlExport, (event, sessionId: unknown, path: unknown, format: unknown, width: unknown) => {
    if (!deps.fromAppPage(event)) throw new Error("the HTML export is for the app window only");
    // The dialog is a sheet of the window that asked.
    return exportHtml(sessionId, path, format, width, BrowserWindow.fromWebContents(event.sender));
  });
}

/**
 * Snapshots of the canvas's frames (CNV-169, `canvasSnapshot.ts`): the same root, the export's hidden window and its
 * snapshots. Only the app's own page asks.
 */
export function registerCanvasSnapshotHandler(deps: Pick<HtmlExportIpcDeps, "folderOf" | "fromAppPage">): void {
  const snapshots = exportSnapshots();
  const snapshot = canvasSnapshotter({ folderOf: deps.folderOf, snapshots, createPage: (w, h) => createExportPage(snapshots, w, h) });
  // The asks under way (REL-195): a frame that let go, or a page reloaded or gone, skips its jobs not started yet.
  const requests = snapshotRequests();
  ipcMain.handle(IPC.htmlSnapshot, async (event, sessionId: unknown, path: unknown, width: unknown, height: unknown, requestId: unknown) => {
    if (!deps.fromAppPage(event)) throw new Error("the frame snapshots are for the app window only");
    const ask = requests.begin(event.sender, requestId);
    try {
      return await snapshot(sessionId, path, width, height, ask.canceled);
    } finally {
      ask.end();
    }
  });
  ipcMain.on(IPC.htmlSnapshotCancel, (event, requestId: unknown) => {
    if (deps.fromAppPage(event)) requests.cancel(event.sender, requestId);
  });
}
