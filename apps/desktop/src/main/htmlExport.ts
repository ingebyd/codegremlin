// «PNG» and «PDF» of the HTML preview (DES-145). Main reads the file again with the preview's own checks (only inside
// the session's drawings root, `readHtml`: the renderer's path is never trusted), asks where to save, renders the
// checked text in a hidden window and writes the result. The approach follows open-design's desktop export (an offscreen
// window, waiting for fonts and images, `capturePage` and `printToPDF`); the code here is written for this app.
//
// Isolation of the hidden window (`createExportPage`), the same as the preview's frame or stricter: no preload, no Node,
// `sandbox`, context isolation; a session of its own (in memory, nothing shared with the app's page) whose only scheme
// is `gremlin-preview://` serving snapshots of its own, with the preview's policy (`sandbox allow-scripts`, nothing from
// the network); every other request is cancelled, permissions are refused, navigation and new windows are denied.
import { randomUUID } from "node:crypto";
import { chmod, lstat, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";
import { HTML_EXPORT_WIDTH, type HtmlExportFormat, type HtmlExportResult } from "../shared/api";
import { readHtml, type DesignRootRef } from "./htmlPreview";
import type { PreviewSnapshots } from "./previewScheme";

/** A slide deck is laid out and printed at this size (the slides template's stage), CSS px. */
export const DECK_SIZE = { width: 1920, height: 1080 } as const;
/** Height of the hidden window before the page is measured, CSS px. */
export const VIEWPORT_HEIGHT = 900;
/** Tallest PNG, CSS px: a longer page is cut here (a Retina capture is twice as many pixels). */
export const MAX_PNG_HEIGHT = 8000;
/** The whole render (load, fonts, images, capture) gives up after this long, ms. */
export const RENDER_TIMEOUT_MS = 20_000;

/** CSS px per inch (`printToPDF` takes page sizes in inches). */
const PX_PER_INCH = 96;

/** The hidden window, as the export uses it (Electron's in `createExportPage`, a fake in the tests). */
export interface ExportPage {
  /** Loads the URL; resolves once the page finished loading, rejects when it failed. */
  load(url: string): Promise<void>;
  /** Runs a script in the page and resolves with its result. */
  run<T>(script: string): Promise<T>;
  insertCss(css: string): Promise<void>;
  /** Sets the size of the page's viewport, CSS px. */
  resize(width: number, height: number): Promise<void>;
  /**
   * The top `width` x `height` of the page as a PNG, beyond the viewport if taller, without resizing the viewport (so
   * a `100vh` block keeps its height).
   */
  capture(width: number, height: number): Promise<Buffer>;
  /** The page printed to PDF on pages `width` x `height` inches; `cssPageSize`: an `@page` size of the page wins. */
  pdf(options: { width: number; height: number; cssPageSize: boolean }): Promise<Buffer>;
  close(): void;
}

export interface HtmlExportDeps {
  /** The session's drawings root, or null when main does not know the session. */
  folderOf(sessionId: string): DesignRootRef | null;
  /** The snapshots the hidden window's scheme serves (never the app page's). */
  snapshots: PreviewSnapshots;
  /** A new hidden window of `width` x `height` CSS px. */
  createPage(width: number, height: number): Promise<ExportPage>;
  /** The system's save dialog; null when the user cancelled. `owner`: the window that asked, as the IPC gave it. */
  saveDialog(options: { defaultPath: string; format: HtmlExportFormat; owner?: unknown }): Promise<string | null>;
  writeFile(path: string, data: Buffer): Promise<void>;
  timeoutMs?: number;
}

/**
 * Waits until the page can be captured: the load event, the fonts, the images (loaded or failed, then decoded), and two
 * frames. Each wait has its own deadline, so a page that never settles is still captured.
 */
export const WAIT_SCRIPT = `(async () => {
  const within = (p, ms) => Promise.race([p, new Promise((r) => setTimeout(r, ms))]);
  // Lazy images far below the window would never start loading in a window nobody scrolls.
  for (const i of Array.from(document.images)) if ((i.getAttribute("loading") || "").toLowerCase() === "lazy") i.setAttribute("loading", "eager");
  if (document.readyState !== "complete") await within(new Promise((r) => addEventListener("load", r, { once: true })), 5000);
  if (document.fonts && document.fonts.ready) await within(document.fonts.ready.catch(() => {}), 5000);
  const images = Array.from(document.images);
  await within(Promise.all(images.map((i) => i.complete ? null : new Promise((r) => {
    i.addEventListener("load", r, { once: true });
    i.addEventListener("error", r, { once: true });
  }))), 5000);
  await within(Promise.all(images.map((i) => (i.decode ? i.decode().catch(() => {}) : null))), 2000);
  await within(new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))), 500);
  return true;
})()`;

/**
 * Whether the page is a slide deck (the slides template: `<section class="slide">`), how tall it is (CSS px), and
 * whether it has print rules of its own (`@media print`).
 */
export const MEASURE_SCRIPT = `(() => {
  const d = document.documentElement, b = document.body;
  const hasPrint = (rules) => {
    for (const r of Array.from(rules || [])) {
      if (r.media && Array.from(r.media).some((m) => /\\bprint\\b/i.test(m))) return true;
      if (r.cssRules && hasPrint(r.cssRules)) return true;
    }
    return false;
  };
  let printRules = false;
  for (const sheet of Array.from(document.styleSheets)) {
    try {
      if ((sheet.media && Array.from(sheet.media).some((m) => /\\bprint\\b/i.test(m))) || hasPrint(sheet.cssRules)) printRules = true;
    } catch {
      // a sheet the page cannot read
    }
  }
  return {
    // The slides template's structure, not any \`.slide\` (a carousel on a page is not a deck).
    deck: !!document.querySelector(".deck-stage .slide, .slide[data-screen-label]"),
    height: Math.ceil(Math.max(d ? d.scrollHeight : 0, b ? b.scrollHeight : 0)),
    printRules,
  };
})()`;

/** What `MEASURE_SCRIPT` answers. */
export type PageMeasure = { deck: boolean; height: number; printRules: boolean };

/**
 * A deck's first slide as it is, for the PNG: the stage unscaled at the corner, the navigation (counter, hint, arrows)
 * hidden.
 */
export const DECK_CAPTURE_CSS = `html, body { margin: 0 !important; overflow: hidden !important; }
.deck-stage { position: absolute !important; top: 0 !important; left: 0 !important; transform: none !important; box-shadow: none !important; }
.deck-counter, .deck-hint, .deck-nav, [aria-label="Previous slide"], [aria-label="Next slide"] { display: none !important; }`;

/**
 * Print rules for a deck, only when the page has no print rules of its own (the slides template has them): every slide on a page of its
 * own, the stage unscaled, the counter and the hint hidden.
 */
export const DECK_PRINT_CSS = `@media print {
  @page { size: ${DECK_SIZE.width}px ${DECK_SIZE.height}px; margin: 0; }
  html, body { width: ${DECK_SIZE.width}px !important; height: auto !important; overflow: visible !important; }
  .deck-stage { position: static !important; transform: none !important; width: ${DECK_SIZE.width}px !important; height: auto !important; overflow: visible !important; box-shadow: none !important; }
  .slide { display: flex !important; position: relative !important; inset: auto !important; width: ${DECK_SIZE.width}px !important; height: ${DECK_SIZE.height}px !important; break-after: page; page-break-after: always; }
  .slide:last-child { break-after: auto; page-break-after: auto; }
  .deck-counter, .deck-hint, .deck-nav { display: none !important; }
}`;

/** The layout width the renderer asked for, within `HTML_EXPORT_WIDTH`. */
export function exportWidth(width: unknown): number {
  if (typeof width !== "number" || !Number.isFinite(width)) return HTML_EXPORT_WIDTH.default;
  return Math.min(HTML_EXPORT_WIDTH.max, Math.max(HTML_EXPORT_WIDTH.min, Math.round(width)));
}

/** «site/deck.html» -> «site/deck.png»: next to the file, the same base name. */
export function defaultExportPath(file: string, format: HtmlExportFormat): string {
  const name = basename(file, extname(file)) || "page";
  return join(dirname(file), `${name}.${format}`);
}

/** Renders the loaded page: a PNG of the page (a deck: its first slide), or a PDF (a deck: a page per slide). */
export async function renderLoaded(page: ExportPage, format: HtmlExportFormat, width: number): Promise<Buffer> {
  await page.run(WAIT_SCRIPT);
  const m = await page.run<PageMeasure>(MEASURE_SCRIPT);
  if (m.deck) {
    await page.resize(DECK_SIZE.width, DECK_SIZE.height);
    if (format === "png") {
      await page.insertCss(DECK_CAPTURE_CSS);
      await page.run(WAIT_SCRIPT);
      return page.capture(DECK_SIZE.width, DECK_SIZE.height);
    }
    await page.run(WAIT_SCRIPT);
    // The page's own print rules win; the template's are the fallback for a deck without any.
    if (!m.printRules) await page.insertCss(DECK_PRINT_CSS);
    return page.pdf({ width: DECK_SIZE.width / PX_PER_INCH, height: DECK_SIZE.height / PX_PER_INCH, cssPageSize: true });
  }
  // The whole page beyond the viewport, which keeps its height: a `100vh` block stays as tall as on screen.
  if (format === "png") return page.capture(width, Math.min(MAX_PNG_HEIGHT, Math.max(1, m.height)));
  // The whole page on pages as large as the window: print takes `vh` from the page size, so a `100vh` block stays as
  // tall as on screen (one tall page would stretch it to the whole document).
  return page.pdf({ width: width / PX_PER_INCH, height: VIEWPORT_HEIGHT / PX_PER_INCH, cssPageSize: false });
}

/** Rejects after `ms` (the render that never ends), clearing its timer once `p` settles. */
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`the export took longer than ${ms} ms`)), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

/** The handler, apart from `ipcMain`, for the tests: one export at a time. */
export function htmlExporter(deps: HtmlExportDeps) {
  let busy = false;
  return async function exportHtml(sessionId: unknown, path: unknown, format: unknown, width: unknown, owner?: unknown): Promise<HtmlExportResult> {
    if (format !== "png" && format !== "pdf") return { ok: false, code: "render_failed" };
    if (busy) return { ok: false, code: "busy" };
    busy = true;
    try {
      const folder = typeof sessionId === "string" ? deps.folderOf(sessionId) : null;
      const r = await readHtml(folder, path);
      if (!r.ok) return r;
      const target = await deps.saveDialog({ defaultPath: defaultExportPath(r.path, format), format, owner });
      if (!target) return { ok: false, code: "canceled" };
      let data: Buffer;
      const snapshotOwner = `export:${randomUUID()}`;
      const w = exportWidth(width);
      let page: ExportPage | null = null;
      // Set once the export gave up (a timeout): a window created after that is closed at once.
      let over = false;
      try {
        // The checked text, not the file: what the user saw is what gets saved, even if the file changes meanwhile.
        const url = deps.snapshots.put(snapshotOwner, r.html);
        data = await withTimeout(
          (async () => {
            const p = await deps.createPage(w, VIEWPORT_HEIGHT);
            if (over) {
              p.close();
              throw new Error("the export gave up before the window was ready");
            }
            page = p;
            await p.load(url);
            return renderLoaded(p, format, w);
          })(),
          deps.timeoutMs ?? RENDER_TIMEOUT_MS,
        );
      } catch (err) {
        console.error("cannot render the page for the export:", err);
        return { ok: false, code: "render_failed" };
      } finally {
        over = true;
        deps.snapshots.dropOwners(snapshotOwner);
        try {
          (page as ExportPage | null)?.close();
        } catch {
          // already gone
        }
      }
      try {
        await deps.writeFile(target, data);
      } catch (err) {
        console.error("cannot write the export:", err);
        return { ok: false, code: "write_failed" };
      }
      return { ok: true, path: target };
    } finally {
      busy = false;
    }
  };
}

/**
 * Writes the export where the user chose: a new temporary file next to it first, then renamed over the target, so a
 * failed write leaves the old file whole, and a symlink put at the target meanwhile is replaced, never followed.
 */
export async function writeExport(path: string, data: Buffer): Promise<void> {
  // A short name: the chosen one may already be as long as a name can be.
  const tmp = join(dirname(path), `.gremlin-export-${randomUUID()}.tmp`);
  try {
    // Private while written; then the mode of the file it replaces (a regular file, never through a symlink), or a new
    // file's usual mode.
    const old = await lstat(path).catch(() => null);
    const mode = old?.isFile() ? old.mode & 0o777 : 0o666 & ~process.umask();
    await writeFile(tmp, data, { flag: "wx", mode: 0o600 });
    await chmod(tmp, mode);
    await rename(tmp, path);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
}
