// IPC of the HTML preview (DES-144): only the app's own page asks, and only for files of a session's drawings root
// (the root main's own daemon connection knows for the session, never one the page names). The frame gets a URL of a
// snapshot (`previewScheme.ts`); the browser gets a snapshot in a private folder of the app's own snapshots folder.
import { lstat, mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import { ipcMain, type IpcMainEvent, type IpcMainInvokeEvent, type WebContents } from "electron";
import { IPC, type HtmlPreviewRead, type HtmlPreviewStat } from "../shared/api";
import { injectCommentBridge } from "../shared/commentBridge";
import type { DrawingPages } from "./drawingPages";
import { readHtml, statHtml, type DesignRootRef } from "./htmlPreview";
import type { PreviewSnapshots } from "./previewScheme";

export interface HtmlPreviewDeps {
  /** The session's drawings root, or null when main does not know the session. */
  folderOf(sessionId: string): DesignRootRef | null;
  fromAppPage(event: Pick<IpcMainEvent, "senderFrame">): boolean;
  openExternal(url: string): Promise<void>;
  showItemInFolder(path: string): void;
  snapshots: PreviewSnapshots;
  /** The temporary folder the app's snapshots folder (`snapshotsDir`) lives in. */
  tempDir(): string;
  /** The drawings the built-in browser shows (BRW-158). */
  drawings?: DrawingPages;
  /** Opens a drawing's address in the built-in browser of the window of `sender` (`BrowserHandlers.openDrawing`). */
  openDrawing?(sender: WebContents, url: string): Promise<boolean>;
}

/** A browser's snapshot folder in `snapshotsDir`: `<prefix>XXXXXX`. */
export const SNAPSHOT_PREFIX = "snapshot-";
/** A browser's snapshot is kept this long (the browser has long loaded it by then), ms. */
export const SNAPSHOT_TTL_MS = 10 * 60 * 1000;

/**
 * The app's own folder of the browser's snapshots (DES-150): `<temp>/code-gremlin/preview-snapshots`. Everything in it
 * is ours, so cleaning never looks at anything else in the temporary folder.
 */
export function snapshotsDir(tempDir: string): string {
  return join(tempDir, "code-gremlin", "preview-snapshots");
}

/**
 * `snapshotsDir(tempDir)` when both of its folders are plain owner-only folders of this user (not symlinks), made when `create`;
 * null otherwise (missing, a link, a file): nothing is written to or removed from a folder put in its place.
 */
async function ownSnapshotsDir(tempDir: string, create: boolean): Promise<string | null> {
  return (await ownSnapshotsDirIdentity(tempDir, create))?.dir ?? null;
}

/** `ownSnapshotsDir` with the folder's identity (device and inode), to check it is still the same one later. */
async function ownSnapshotsDirIdentity(tempDir: string, create: boolean): Promise<{ dir: string; id: string } | null> {
  const dir = snapshotsDir(tempDir);
  let id = "";
  for (const d of [join(dir, ".."), dir]) {
    if (create) await mkdir(d, { mode: 0o700 }).catch(() => undefined);
    const st = await lstat(d).catch(() => null);
    if (!st || st.isSymbolicLink() || !st.isDirectory()) return null;
    // Ours and owner-only: never a folder another user made in its place.
    if ((process.getuid && st.uid !== process.getuid()) || (st.mode & 0o077) !== 0) return null;
    id = `${st.dev}:${st.ino}`;
  }
  return { dir, id };
}

/** Removes the browser's snapshots older than `SNAPSHOT_TTL_MS` (every «Открыть в браузере», and at quit with `ttl` 0). */
export async function pruneSnapshots(tempDir: string, ttl = SNAPSHOT_TTL_MS, now = Date.now()): Promise<void> {
  const own = await ownSnapshotsDirIdentity(tempDir, false);
  if (!own) return;
  const names = await readdir(own.dir).catch(() => [] as string[]);
  for (const name of names) {
    // Only the snapshot folders the app makes, each a plain folder, and only while the snapshots folder is still the
    // one checked above (codex round 2): a folder put in its place is never cleaned.
    if (!name.startsWith(SNAPSHOT_PREFIX)) continue;
    const dir = join(own.dir, name);
    const st = await lstat(dir).catch(() => null);
    if (!st || st.isSymbolicLink() || !st.isDirectory() || !(ttl <= 0 || now - st.mtimeMs >= ttl)) continue;
    if ((await ownSnapshotsDirIdentity(tempDir, false))?.id !== own.id) return;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** The last part of a path, as a file name of the browser's snapshot. */
const baseName = (path: string) => basename(path) || "page.html";

/** The handlers, apart from `ipcMain`, for the tests. `owner` names the window asking. */
export function htmlPreviewHandlers(deps: HtmlPreviewDeps) {
  const folder = (sessionId: unknown) => (typeof sessionId === "string" ? deps.folderOf(sessionId) : null);
  // Opens under way, and whether the app is quitting: a copy written after the last cleanup would outlive the app.
  const opening = new Set<Promise<boolean>>();
  let closed = false;
  const openNow = async (sessionId: unknown, path: unknown): Promise<boolean> => {
    const r = await readHtml(folder(sessionId), path);
    if (!r.ok || closed) return false;
    await pruneSnapshots(deps.tempDir());
    let dir: string | null = null;
    try {
      // A private folder (0700) of its own: the browser opens exactly the checked text.
      const own = await ownSnapshotsDir(deps.tempDir(), true);
      if (!own) throw new Error(`${snapshotsDir(deps.tempDir())} is not a plain folder`);
      dir = await mkdtemp(join(own, SNAPSHOT_PREFIX));
      const file = join(dir, baseName(r.path));
      await writeFile(file, r.html, { mode: 0o600 });
      await deps.openExternal(pathToFileURL(file).href);
      return true;
    } catch (err) {
      console.error("cannot open the page in the browser:", err);
      if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
      return false;
    }
  };
  return {
    /** At quit: no new opens, the ones under way finish, then every snapshot goes (DES-150). */
    async close(): Promise<void> {
      closed = true;
      await Promise.allSettled([...opening]);
      await pruneSnapshots(deps.tempDir(), 0);
    },
    stat: (sessionId: unknown, path: unknown): Promise<HtmlPreviewStat> => statHtml(folder(sessionId), path),
    async read(owner: string, sessionId: unknown, path: unknown): Promise<HtmlPreviewRead> {
      // Ticketed before the read: of two reads of one file, the later asked wins, whichever finishes last (DES-150).
      const ticket = deps.snapshots.ticket();
      const r = await readHtml(folder(sessionId), path);
      if (!r.ok) return r;
      // The frame's copy alone carries the comment bridge (DES-146): never the file, the export or the browser's copy.
      return { ok: true, path: r.path, size: r.size, mtimeMs: r.mtimeMs, url: deps.snapshots.put(`${owner}:${String(sessionId)}:${r.path}`, injectCommentBridge(r.html), ticket) };
    },
    open(sessionId: unknown, path: unknown): Promise<boolean> {
      if (closed) return Promise.resolve(false);
      const p = openNow(sessionId, path);
      opening.add(p);
      void p.finally(() => opening.delete(p));
      return p;
    },
    /**
     * «Открыть во встроенном браузере» (BRW-158): the checked file gets a drawing's address for `owner`, which the
     * browser of the window opens (`open`). False when the file is refused or nothing opened.
     */
    async openInApp(owner: string, sessionId: unknown, path: unknown, open: (url: string) => Promise<boolean>): Promise<boolean> {
      if (closed || !deps.drawings) return false;
      const st = await statHtml(folder(sessionId), path);
      if (!st.ok) return false;
      return open(deps.drawings.put(owner, String(sessionId), st.path));
    },
    async reveal(sessionId: unknown, path: unknown): Promise<boolean> {
      const st = await statHtml(folder(sessionId), path);
      if (!st.ok) return false;
      deps.showItemInFolder(st.path);
      return true;
    },
  };
}

/** Registers the handlers; returns `close` for the quit (see `htmlPreviewHandlers`). */
export function registerHtmlPreviewHandlers(deps: HtmlPreviewDeps): { close(): Promise<void> } {
  const h = htmlPreviewHandlers(deps);
  const watched = new Set<number>();
  const check = (event: Pick<IpcMainEvent, "senderFrame">) => {
    if (!deps.fromAppPage(event)) throw new Error("the HTML preview is for the app window only");
  };
  ipcMain.handle(IPC.htmlStat, (event, sessionId: unknown, path: unknown) => {
    check(event);
    return h.stat(sessionId, path);
  });
  ipcMain.handle(IPC.htmlRead, (event: IpcMainInvokeEvent, sessionId: unknown, path: unknown) => {
    check(event);
    const id = event.sender.id;
    // A window that goes takes its snapshots with it.
    if (!watched.has(id)) {
      watched.add(id);
      event.sender.once("destroyed", () => {
        watched.delete(id);
        deps.snapshots.dropOwners(`${id}:`);
      });
    }
    return h.read(String(id), sessionId, path);
  });
  const drawingOwners = new Set<number>();
  ipcMain.handle(IPC.htmlOpenInApp, (event: IpcMainInvokeEvent, sessionId: unknown, path: unknown) => {
    check(event);
    const openDrawing = deps.openDrawing;
    if (!openDrawing) return false;
    const id = event.sender.id;
    // A window that goes takes its drawings' addresses with it.
    if (!drawingOwners.has(id)) {
      drawingOwners.add(id);
      event.sender.once("destroyed", () => {
        drawingOwners.delete(id);
        deps.drawings?.dropOwners(`${id}:`);
      });
    }
    return h.openInApp(`${id}:`, sessionId, path, (url) => openDrawing(event.sender, url));
  });
  ipcMain.handle(IPC.htmlOpen, (event, sessionId: unknown, path: unknown) => {
    check(event);
    return h.open(sessionId, path);
  });
  ipcMain.handle(IPC.htmlReveal, (event, sessionId: unknown, path: unknown) => {
    check(event);
    return h.reveal(sessionId, path);
  });
  return { close: () => h.close() };
}
