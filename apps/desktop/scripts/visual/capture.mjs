// @ts-check
// Runs inside Electron (started by run.mjs): opens the built stand in an offscreen window at scale 1,
// captures every screen that has a preview in both themes, writes PNGs and a manifest.
// Usage: electron capture.mjs <rendererIndexHtml> <outDir> [screenId...]
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { app, BrowserWindow, nativeTheme } from "electron";

const [rendererIndex, outDir, ...only] = process.argv.slice(process.argv.indexOf("--") + 1);
if (!rendererIndex || !outDir) {
  console.error("usage: electron capture.mjs -- <renderer index.html> <outDir> [screenId...]");
  process.exit(2);
}

const WIDTH = 1441;
const HEIGHT = 901;

// Previews are scale 1; without this a Retina screen would capture at 2x.
app.commandLine.appendSwitch("force-device-scale-factor", "1");
app.commandLine.appendSwitch("high-dpi-support", "1");
// The stand is Russian anyway; keep Chromium's own locale fixed so text shaping does not vary.
app.commandLine.appendSwitch("lang", "ru");
app.dock?.hide();

/** @param {BrowserWindow} win @param {string} hash @param {string} expect */
async function open(win, hash, expect) {
  await win.loadURL(`${pathToFileURL(rendererIndex).href}#/stand${hash}`);
  const deadline = Date.now() + 10000;
  for (;;) {
    const ready = await win.webContents.executeJavaScript("document.body.dataset.standReady ?? ''");
    if (ready === expect) return;
    if (Date.now() > deadline) throw new Error(`stand screen ${expect} did not become ready`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

async function main() {
  await app.whenReady();
  await mkdir(outDir, { recursive: true });
  const win = new BrowserWindow({
    width: WIDTH,
    height: HEIGHT,
    useContentSize: true,
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: "#00000000",
    webPreferences: { offscreen: true, contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  win.webContents.setFrameRate(1);
  // Focused like a real window: autofocus, selection and focus rings render as in the app.
  win.webContents.focus();

  /** @type {Array<{id: string, title: string, task: string, preview?: string, only?: number[][], ignore?: number[][]}>} */
  let screens;
  await open(win, "", "index");
  screens = await win.webContents.executeJavaScript("window.__stand.screens");
  screens = screens.filter((s) => s.preview && (only.length === 0 || only.includes(s.id)));
  if (only.length && screens.length !== only.length) {
    const missing = only.filter((id) => !screens.some((s) => s.id === id));
    throw new Error(`no stand screen with a preview: ${missing.join(", ")}`);
  }

  const shots = [];
  for (const theme of /** @type {const} */ (["dark", "light"])) {
    nativeTheme.themeSource = theme;
    for (const screen of screens) {
      await open(win, "", "index");
      await open(win, `/${screen.id}`, screen.id);
      // Offscreen windows paint on demand: invalidate, then give the compositor a frame.
      win.webContents.invalidate();
      await new Promise((r) => setTimeout(r, 150));
      const image = await win.webContents.capturePage({ x: 0, y: 0, width: WIDTH, height: HEIGHT });
      const size = image.getSize();
      if (size.width !== WIDTH || size.height !== HEIGHT) {
        throw new Error(`capture of ${screen.id} is ${size.width}x${size.height}, expected ${WIDTH}x${HEIGHT} (scale 1)`);
      }
      const file = join(outDir, `${theme}-${screen.id}.png`);
      await writeFile(file, image.toPNG());
      shots.push({ ...screen, theme, file });
    }
  }
  await writeFile(join(outDir, "captures.json"), JSON.stringify(shots, null, 2));
  win.destroy();
}

main().then(
  () => app.exit(0),
  (err) => {
    console.error(err instanceof Error ? err.stack : err);
    app.exit(1);
  },
);
