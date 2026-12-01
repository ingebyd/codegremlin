// The main window (DESIGN-SPEC 2): hidden macOS title bar with the traffic lights where design.pen
// draws them, default size of the design frame.
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow, nativeTheme, shell } from "electron";
import { APP_VERSION_ARG, HOME_DIR_ARG } from "../shared/api";
import { PREVIEW_SCHEME } from "./previewScheme";

/** design.pen frame: 1440x900 inside a 1px stroke centered on the edge, the previews are 1441x901. */
export const DEFAULT_SIZE = { width: 1441, height: 901 } as const;

/**
 * Smallest window that keeps the layout of DESIGN-SPEC 2: window gaps 8, sidebar 264, and a chat
 * card that still fits the 720 transcript column with its 32 side padding (8+264+8+784+8 = 1072).
 */
export const MIN_SIZE = { width: 1072, height: 640 } as const;

/**
 * Origin of the native traffic lights (`trafficLightPosition` is the top-left of the close button's
 * frame). design.pen puts the first 12px light at x 18, y 22 of the window (window padding 8,
 * sidebar padding 4, title bar padding 6, light centered in the 32 tall title bar). An AppKit window
 * button is a 14x16 frame with the 12px circle 1px from its left and 2px from its top, hence 17, 20.
 * The user moved them 2 right and 2 down (Decisions 2026-11-20, GUI-015): 19, 22, the first circle at
 * x 20, y 24, centered on y 30. The lights stay here whatever the sidebar does (GUI-017, the user's decision): the collapsed chat
 * header and the floating sidebar lay out their rows around this point (`WindowLights` in the stand).
 */
export const TRAFFIC_LIGHTS = { x: 19, y: 22 } as const;

/** Window background before the page paints: `bg` of the current theme (styles/tokens.css). */
const BG = { dark: "#232326", light: "#ebebe9" } as const;

export function createMainWindow(rendererUrl: string | undefined): BrowserWindow {
  const win = new BrowserWindow({
    ...DEFAULT_SIZE,
    minWidth: MIN_SIZE.width,
    minHeight: MIN_SIZE.height,
    show: false,
    titleBarStyle: "hiddenInset",
    trafficLightPosition: TRAFFIC_LIGHTS,
    backgroundColor: nativeTheme.shouldUseDarkColors ? BG.dark : BG.light,
    webPreferences: {
      preload: join(import.meta.dirname, "../preload/index.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // The preload runs in the HTML preview's frames too (DES-147): there it only takes WebRTC away, and the app page
      // alone gets `window.agent` (`process.isMainFrame`).
      nodeIntegrationInSubFrames: true,
      additionalArguments: [`${HOME_DIR_ARG}${homedir()}`, `${APP_VERSION_ARG}${app.getVersion()}`],
    },
  });
  win.once("ready-to-show", () => win.show());
  // The app makes no WebRTC calls, and a preview page has no constructor for one (DES-147). Should one get through all
  // the same, it gets no UDP and no local addresses.
  win.webContents.setWebRTCIPHandlingPolicy("disable_non_proxied_udp");
  // The theme changed (macOS, or «Тема» in settings, POLISH-116): the background behind the page follows.
  const onTheme = () => {
    if (!win.isDestroyed()) win.setBackgroundColor(nativeTheme.shouldUseDarkColors ? BG.dark : BG.light);
  };
  nativeTheme.on("updated", onTheme);
  win.once("closed", () => nativeTheme.off("updated", onTheme));
  // Links open in the browser, never inside the app window.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith("https:") || url.startsWith("http:")) void shell.openExternal(url);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (e, url) => {
    if (!isAppUrl(url, rendererUrl)) e.preventDefault();
  });
  // The HTML preview (DES-144) is the app's only frame: its page stays the text the app gave it. A link or a script
  // in it never loads another document there (a remote page, a `file:` one).
  win.webContents.on("will-frame-navigate", (e) => {
    if (e.isMainFrame || subframeUrlAllowed(e.url)) return;
    e.preventDefault();
  });
  win.webContents.on("will-redirect", (e, url) => {
    if (!isAppUrl(url, rendererUrl)) e.preventDefault();
  });
  if (rendererUrl) void win.loadURL(rendererUrl);
  else void win.loadFile(RENDERER_FILE);
  return win;
}

/** What a frame inside the app page may load (DES-144): only a preview snapshot (`gremlin-preview://`) or nothing. */
export function subframeUrlAllowed(url: string): boolean {
  if (url === "about:blank") return true;
  try {
    return new URL(url).protocol === `${PREVIEW_SCHEME}:`;
  } catch {
    return false;
  }
}

/** The built renderer page. */
const RENDERER_FILE = join(import.meta.dirname, "../renderer/index.html");

/**
 * Whether `url` is the app's own page: the dev server's exact origin, or exactly the built
 * index.html (any hash, which the app uses for routes).
 */
export function isAppUrl(url: string, rendererUrl: string | undefined): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (rendererUrl) return u.origin === new URL(rendererUrl).origin;
  if (u.protocol !== "file:") return false;
  try {
    return fileURLToPath(u) === RENDERER_FILE;
  } catch {
    // A file URL with a remote host or a path that does not decode is never the app page.
    return false;
  }
}
