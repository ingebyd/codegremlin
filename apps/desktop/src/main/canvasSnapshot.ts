// Snapshots of the canvas's frames (CNV-169, «Холст»): a frame nobody works with shows a PNG of its page, not a live
// iframe. Main reads the file with the preview's checks (`readHtml`: only inside the session's drawings root), renders
// the checked text in the export's hidden window (DES-145, `createExportPage`: no preload, sandbox, a session of its
// own whose only scheme serves its own snapshots with the preview's policy, every other request cancelled, so no
// network either), captures the page's viewport at the frame's size and keeps the PNG by the file's version (size and
// modification time) and the size asked: the same frame of the same file is rendered once.
import { randomUUID } from "node:crypto";
import type { HtmlSnapshotResult } from "../shared/api";
import { WAIT_SCRIPT, type ExportPage } from "./htmlExport";
import { readHtml, statHtml, type DesignRootRef } from "./htmlPreview";
import type { PreviewSnapshots } from "./previewScheme";

/** The size of a snapshot, CSS px: within these, else clamped. */
export const SNAPSHOT_SIZE = { min: 64, maxWidth: 3840, maxHeight: 4000 } as const;
/** Snapshots kept. */
export const SNAPSHOT_CACHE = 32;
/** One render gives up after this long, ms. */
export const SNAPSHOT_TIMEOUT_MS = 15_000;

export interface CanvasSnapshotDeps {
  folderOf(sessionId: string): DesignRootRef | null;
  /** The hidden windows' snapshots (`exportSnapshots`), never the app page's. */
  snapshots: PreviewSnapshots;
  createPage(width: number, height: number): Promise<ExportPage>;
  timeoutMs?: number;
}

const CANCELED: HtmlSnapshotResult = { ok: false, code: "canceled" };

/** `x` as a whole size within `min`..`max`; `fallback` when it is not a number. */
function clampSize(x: unknown, max: number, fallback: number): number {
  if (typeof x !== "number" || !Number.isFinite(x)) return fallback;
  return Math.min(max, Math.max(SNAPSHOT_SIZE.min, Math.round(x)));
}

/** The page that asks for snapshots: an app window's `WebContents`, or a fake in the tests. */
export interface SnapshotAsker {
  readonly id: number;
  isDestroyed(): boolean;
  on(event: string, listener: (...args: any[]) => void): unknown;
  once(event: string, listener: (...args: any[]) => void): unknown;
}

/**
 * The asks under way, by page and request id (REL-195): `cancelSnapshot` marks one, and a page that reloads, navigates,
 * crashes or closes marks all of its own (its document runs no cleanups then). A request id is only the page's: an
 * old document's ask never touches a new document's ask of the same id.
 */
export function snapshotRequests() {
  const byAsker = new Map<number, Map<string | symbol, { canceled: boolean }>>();
  const of = (asker: SnapshotAsker) => {
    let reqs = byAsker.get(asker.id);
    if (!reqs) {
      const mine = new Map<string | symbol, { canceled: boolean }>();
      reqs = mine;
      byAsker.set(asker.id, mine);
      const drop = () => {
        for (const r of mine.values()) r.canceled = true;
        mine.clear();
      };
      asker.on("render-process-gone", drop);
      asker.once("destroyed", () => {
        drop();
        byAsker.delete(asker.id);
      });
      // A new document committed (a blocked navigation never gets here; an in-page one is `did-navigate-in-page`).
      asker.on("did-navigate", drop);
    }
    return reqs;
  };
  return {
    /** An ask starts: `canceled` says whether it is still wanted, `end` when it answered. */
    begin(asker: SnapshotAsker, requestId: unknown): { canceled(): boolean; end(): void } {
      const reqs = of(asker);
      const key = typeof requestId === "string" && requestId ? requestId : Symbol("snapshot");
      const state = { canceled: false };
      reqs.set(key, state);
      return {
        canceled: () => state.canceled || asker.isDestroyed(),
        end: () => {
          if (reqs.get(key) === state) reqs.delete(key);
        },
      };
    },
    /** The page no longer wants `requestId`. */
    cancel(asker: SnapshotAsker, requestId: unknown): void {
      if (typeof requestId !== "string") return;
      const s = byAsker.get(asker.id)?.get(requestId);
      if (s) s.canceled = true;
    },
  };
}

/** The snapshot function, apart from `ipcMain`, for the tests: one render at a time, cached. */
export function canvasSnapshotter(deps: CanvasSnapshotDeps) {
  const cache = new Map<string, HtmlSnapshotResult>();
  let chain: Promise<unknown> = Promise.resolve();
  const remember = (key: string, r: HtmlSnapshotResult) => {
    cache.delete(key);
    cache.set(key, r);
    while (cache.size > SNAPSHOT_CACHE) cache.delete(cache.keys().next().value!);
  };

  const render = async (sessionId: unknown, path: unknown, w: number, h: number, canceled: () => boolean): Promise<HtmlSnapshotResult> => {
    const folder = typeof sessionId === "string" ? deps.folderOf(sessionId) : null;
    const st = await statHtml(folder, path);
    if (!st.ok) return st;
    const cached = cache.get(`${st.path}\n${st.size}\n${st.mtimeMs}\n${w}x${h}`);
    if (cached) return cached;
    const r = await readHtml(folder, path);
    if (!r.ok) return r;
    // Nobody waits for it any more: no hidden window for it.
    if (canceled()) return CANCELED;
    const key = `${r.path}\n${r.size}\n${r.mtimeMs}\n${w}x${h}`;
    const owner = `canvas:${randomUUID()}`;
    let page: ExportPage | null = null;
    let over = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // The checked text, never the file again.
      const url = deps.snapshots.put(owner, r.html);
      const png = await Promise.race([
        (async () => {
          const p = await deps.createPage(w, h);
          if (over) {
            p.close();
            throw new Error("the snapshot gave up before the window was ready");
          }
          page = p;
          await p.load(url);
          await p.run(WAIT_SCRIPT);
          return p.capture(w, h);
        })(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`the snapshot took longer than ${deps.timeoutMs ?? SNAPSHOT_TIMEOUT_MS} ms`)), deps.timeoutMs ?? SNAPSHOT_TIMEOUT_MS);
        }),
      ]);
      const result: HtmlSnapshotResult = { ok: true, path: r.path, size: r.size, mtimeMs: r.mtimeMs, width: w, height: h, dataUrl: `data:image/png;base64,${png.toString("base64")}` };
      remember(key, result);
      return result;
    } catch (err) {
      console.error("cannot render the frame's snapshot:", err);
      return { ok: false, code: "render_failed" };
    } finally {
      over = true;
      clearTimeout(timer);
      deps.snapshots.dropOwners(owner);
      try {
        (page as ExportPage | null)?.close();
      } catch {
        // already gone
      }
    }
  };

  /**
   * `canceled`: the asker no longer wants it (REL-195): a job not started yet when it says so is skipped, so a closed
   * canvas's frames never hold up the next canvas's behind them.
   */
  return function snapshot(sessionId: unknown, path: unknown, width: unknown, height: unknown, canceled: () => boolean = () => false): Promise<HtmlSnapshotResult> {
    const w = clampSize(width, SNAPSHOT_SIZE.maxWidth, 1280);
    const h = clampSize(height, SNAPSHOT_SIZE.maxHeight, 800);
    // One hidden window at a time: a canvas of many frames never opens them all at once.
    const next = chain.then(() => (canceled() ? CANCELED : render(sessionId, path, w, h, canceled)));
    chain = next.catch(() => undefined);
    return next;
  };
}
