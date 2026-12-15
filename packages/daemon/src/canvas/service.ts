// The canvas files of the sessions (CNV-169): the daemon alone reads and writes them, checks them, and tells every
// client what changed. A canvas lives in the session's drawings root (`design-path.ts`: the working folder, a chat's
// `<GREMLIN_HOME>/designs/<id>`), named `<name>.canvas.json`, by the same path rules as a drawing (no `..`, nothing
// outside, no symlink out). A frame's file is checked by those rules too when a change adds it; the app checks it again
// whenever it shows the page.
//
// One change at a time per file (the user's edits and, later, the agent's tools, CNV-171): each reads the file as it is
// now, applies its change and writes the whole file (a temporary file renamed over it). After a write every client gets
// `canvasChanged` with the new canvas.
import { createHash, randomUUID } from "node:crypto";
import { constants, type Dirent } from "node:fs";
import { lstat, mkdir, open, readdir, rm, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { realDrawingsRoot, resolveCanvasPath, resolveDesignPath, type CanvasPathError } from "../design-path.ts";
import { DaemonError } from "../errors.ts";
import { platform } from "../platform/index.ts";
import type { ServerMessage } from "../protocol.ts";
import {
  CANVAS_MAX_BYTES,
  CanvasFormatError,
  CanvasVersionError,
  emptyCanvas,
  isCanvasFile,
  isFramePath,
  parseCanvas,
  serializeCanvas,
  type CanvasDoc,
  type CanvasFileInfo,
} from "./format.ts";
import { applyCanvasOps } from "./ops.ts";

const { paths } = platform;
const realpath = paths.real;

/** A canvas as a client gets it: its path relative to the root (`/` between parts), its version, the canvas. */
export interface CanvasState {
  path: string;
  /** Changes with every write: a hash of the file's text; "" for a canvas not written yet. */
  rev: string;
  doc: CanvasDoc;
}

/** The session's drawings root, as `design-path.ts` takes it; null for a session gone. Throws `unknown_session`. */
export type CanvasRootOf = (sessionId: string) => { root: string; strict: boolean } | null;

export interface CanvasServiceOptions {
  rootOf: CanvasRootOf;
  emit(msg: ServerMessage): void;
  /**
   * Before a user's edit (`update`, «Холст») writes the file (REL-193): the session's branch contract, as for the
   * agent's canvas tools (CHIP-112). A failure leaves the file as it was. True when it did something (a checkout): the
   * change is then made again on the file as it is now.
   */
  beforeUserWrite?: (sessionId: string) => Promise<boolean>;
}

/** How deep `list` looks into the root's folders, how many files it lists, how many folders it reads at most. */
export const CANVAS_LIST = { depth: 4, files: 100, folders: 2000 } as const;

/** Folders `list` never looks into (besides hidden ones). */
const SKIP_FOLDERS = new Set(["node_modules", "dist", "build", "out", "target", "vendor"]);

export class CanvasService {
  /** The change under way per real path: the next one waits for it. */
  private readonly queue = new Map<string, Promise<unknown>>();

  constructor(private readonly opts: CanvasServiceOptions) {}

  /** The canvas files of the session's root, by path. */
  async list(sessionId: string): Promise<CanvasFileInfo[]> {
    // A chat's drawings folder not made yet (no drawing, no canvas): no canvases, and «Новый холст» makes it.
    const ref = this.opts.rootOf(sessionId);
    if (ref?.strict && (await lstat(ref.root).catch((err: NodeJS.ErrnoException) => (err.code === "ENOENT" ? "none" : null))) === "none") return [];
    const { realRoot } = await this.root(sessionId);
    const out: CanvasFileInfo[] = [];
    let folders = 0;
    const walk = async (dir: string, depth: number): Promise<void> => {
      if (out.length >= CANVAS_LIST.files || folders >= CANVAS_LIST.folders) return;
      folders++;
      const entries: Dirent[] = await readdir(dir, { withFileTypes: true }).catch(() => []);
      entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      for (const e of entries) {
        if (out.length >= CANVAS_LIST.files) return;
        // Never through a symlink: what is listed is what `read` takes.
        if (e.isFile() && isCanvasFile(e.name)) {
          const st = await lstat(join(dir, e.name)).catch(() => null);
          if (st?.isFile()) out.push({ path: relPath(realRoot, join(dir, e.name)), mtimeMs: st.mtimeMs });
        }
      }
      if (depth >= CANVAS_LIST.depth) return;
      for (const e of entries) {
        if (e.isDirectory() && !e.name.startsWith(".") && !SKIP_FOLDERS.has(e.name)) await walk(join(dir, e.name), depth + 1);
      }
    };
    await walk(realRoot, 0);
    return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  }

  /** The canvas at `path` (relative to the root, or absolute inside it). */
  async read(sessionId: string, path: unknown): Promise<CanvasState> {
    // A chat's drawings folder not made yet: no canvas there yet (as `list`), not a session without a folder.
    const ref = this.opts.rootOf(sessionId);
    if (ref?.strict && (await lstat(ref.root).catch((err: NodeJS.ErrnoException) => (err.code === "ENOENT" ? "none" : null))) === "none") throw pathError("missing");
    const { root, strict, realRoot } = await this.root(sessionId);
    const r = await resolveCanvasPath(root, path, { strictRoot: strict, isCanvas: isCanvasFile });
    if (!r.ok) throw pathError(r.code);
    const { doc, rev } = await readCanvasFile(r.path);
    return { path: relPath(realRoot, r.path), rev, doc };
  }

  /**
   * Changes the canvas at `path` with `change` (the canvas as it is now in, the new one out) and writes it; every client
   * gets `canvasChanged`. `create`: a file not there yet starts empty (else `canvas_path` `missing`). A frame the change
   * adds must name a file inside the root (`canvas_invalid` `frame_path` otherwise; a file not written yet is fine).
   */
  async change(sessionId: string, path: unknown, change: (doc: CanvasDoc) => CanvasDoc, opts: { create?: boolean; beforeWrite?: () => Promise<boolean> } = {}): Promise<CanvasState> {
    // A chat's drawings folder is made on its first drawing (`design_write`), or here on its first canvas.
    if (opts.create) {
      const ref = this.opts.rootOf(sessionId);
      if (ref?.strict) await makeOwnFolders(ref.root);
    }
    // A chat's drawings folder not made yet holds no canvas (as `read`), not a session without a folder.
    if (!opts.create) {
      const ref = this.opts.rootOf(sessionId);
      if (ref?.strict && (await lstat(ref.root).catch((err: NodeJS.ErrnoException) => (err.code === "ENOENT" ? "none" : null))) === "none") throw pathError("missing");
    }
    const { root, strict, realRoot } = await this.root(sessionId);
    const resolveIt = () => resolveCanvasPath(root, path, { strictRoot: strict, allowMissing: opts.create === true, isCanvas: isCanvasFile });
    const r = await resolveIt();
    if (!r.ok) throw pathError(r.code);
    return this.serial(r.path, async () => {
      // Checked again once its turn came: a folder on the way replaced meanwhile does not send the change elsewhere.
      const again = await resolveIt();
      if (!again.ok) throw pathError(again.code);
      if (again.path !== r.path) throw pathError("outside");
      // Read again inside the queue: the change applies to what the file holds now.
      const made = async () => {
        const exists = await lstat(r.path).then(
          (st) => st.isFile(),
          () => false,
        );
        if (!exists && !opts.create) throw pathError("missing");
        const before = exists ? (await readCanvasFile(r.path)).doc : emptyCanvas();
        let after: CanvasDoc;
        try {
          after = change(before);
        } catch (err) {
          throw canvasError(err);
        }
        await this.checkNewFrames(root, strict, before, after);
        const text = serializeCanvas(after);
        if (Buffer.byteLength(text) > CANVAS_MAX_BYTES) throw new DaemonError("canvas_too_large", { limit: CANVAS_MAX_BYTES });
        return { after, text };
      };
      let { after, text } = await made();
      if (opts.beforeWrite && (await opts.beforeWrite())) {
        const still = await resolveIt();
        if (!still.ok) throw pathError(still.code);
        if (still.path !== r.path) throw pathError("outside");
        // Made again on the file as it is after the hook (codex round 1): the branch's checkout and its hooks take time,
        // and an edit made meanwhile stays.
        ({ after, text } = await made());
      }
      await writeCanvasFile(r.path, text);
      const state: CanvasState = { path: relPath(realRoot, r.path), rev: revOf(text), doc: after };
      this.opts.emit({ t: "canvasChanged", id: sessionId, path: state.path, rev: state.rev, doc: state.doc });
      return state;
    });
  }

  /**
   * The user's edits on «Холст»: `ops` (see `ops.ts`) applied to the canvas as it is now. Before the write the session
   * gets its branch if it needs one (`beforeUserWrite`, REL-193).
   */
  update(sessionId: string, path: unknown, ops: unknown, opts: { create?: boolean } = {}): Promise<CanvasState> {
    const hook = this.opts.beforeUserWrite;
    return this.change(sessionId, path, (doc) => applyCanvasOps(doc, ops), { ...opts, ...(hook ? { beforeWrite: () => hook(sessionId) } : {}) });
  }

  /**
   * A frame's file as the canvas keeps it (the agent's tools, CNV-171): relative to the root, `/` between parts. An
   * absolute path inside the root (as `design_write` returns it) is taken relative to it; `./` in front goes. Anything
   * else that is no frame path is `canvas_invalid` `frame_path`; where it really leads is checked when it is written.
   */
  async framePath(sessionId: string, file: unknown): Promise<string> {
    const refused = () => new DaemonError("canvas_invalid", { reason: "frame_path" });
    if (typeof file !== "string") throw refused();
    let f = file.trim();
    // A `..` part is refused as in a relative path, before `relative` would fold it away (`a/link/../b.html`).
    if (f.split(/[\\/]/).includes("..")) throw refused();
    if (isAbsolute(f)) {
      const { root, realRoot } = await this.root(sessionId);
      const abs = paths.resolve(realRoot, f);
      const base = [realRoot, resolve(root)].find((r) => paths.insideAsWritten(abs, r));
      if (!base) throw refused();
      f = relative(base, abs);
    }
    f = paths.slashes(f);
    while (f.startsWith("./")) f = f.slice(2);
    if (!isFramePath(f)) throw refused();
    return f;
  }

  private async root(sessionId: string): Promise<{ root: string; strict: boolean; realRoot: string }> {
    const ref = this.opts.rootOf(sessionId);
    if (!ref) throw pathError("session_unknown");
    // An app-owned root by the same strict checks as a read (`resolveCanvasPath`): what is listed can be read.
    const realRoot = await realDrawingsRoot(ref.root, ref.strict);
    if (!realRoot) throw pathError("session_unknown");
    return { ...ref, realRoot };
  }

  /** Frames `after` has that `before` did not (by id and file): each must not lead outside the root. */
  private async checkNewFrames(root: string, strict: boolean, before: CanvasDoc, after: CanvasDoc): Promise<void> {
    const had = new Set(before.nodes.flatMap((n) => (n.kind === "frame" ? [`${n.id}\n${n.file}`] : [])));
    for (const n of after.nodes) {
      if (n.kind !== "frame" || had.has(`${n.id}\n${n.file}`)) continue;
      const r = await resolveDesignPath(root, n.file, { strictRoot: strict });
      const fine = r.ok || (r.code === "missing" && (await missingInside(root, strict, n.file)));
      if (!fine) throw new DaemonError("canvas_invalid", { reason: "frame_path", at: n.id });
    }
  }

  private serial<T>(key: string, op: () => Promise<T>): Promise<T> {
    const prev = this.queue.get(key) ?? Promise.resolve();
    const next = prev.then(op, op);
    const tail = next.catch(() => undefined);
    this.queue.set(key, tail);
    void tail.then(() => {
      if (this.queue.get(key) === tail) this.queue.delete(key);
    });
    return next;
  }
}

/**
 * Makes an app-owned root (a chat's `<GREMLIN_HOME>/designs/<id>`) as `design_write` does: owner-only, each folder
 * checked to be a plain folder (not a link) before anything is made inside it.
 */
async function makeOwnFolders(root: string): Promise<void> {
  for (const d of [dirname(root), root]) {
    try {
      await mkdir(d, { recursive: d !== root, mode: 0o700 });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw new DaemonError("canvas_failed", undefined, err instanceof Error ? err.message : String(err));
    }
    const st = await lstat(d).catch(() => null);
    if (!st || st.isSymbolicLink() || !st.isDirectory()) throw pathError("session_unknown");
  }
}

/**
 * Whether a frame's page not written yet would be inside the root: its nearest folder that is there resolves inside
 * the real root, and nothing at the name itself (a dangling link is refused).
 */
async function missingInside(root: string, strict: boolean, file: string): Promise<boolean> {
  const realRoot = await realDrawingsRoot(root, strict);
  if (!realRoot) return false;
  const asked = join(realRoot, file);
  if (await lstat(asked).catch(() => null)) return false;
  for (let dir = dirname(asked); ; dir = dirname(dir)) {
    const real = await realpath(dir).catch(() => null);
    if (real) return paths.inside(real, realRoot);
    // There but not resolvable: a dangling link on the way.
    if (await lstat(dir).catch(() => null)) return false;
    if (dir === realRoot || dirname(dir) === dir) return false;
  }
}

/** `path` below `root`, with `/` between parts. */
function relPath(root: string, path: string): string {
  return relative(root, path).split(sep).join("/");
}

function revOf(text: string | Buffer): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

function pathError(code: CanvasPathError): DaemonError {
  return new DaemonError("canvas_path", { reason: code });
}

function canvasError(err: unknown): unknown {
  if (err instanceof CanvasFormatError) return new DaemonError("canvas_invalid", { reason: err.reason, ...(err.at ? { at: err.at } : {}) });
  if (err instanceof CanvasVersionError) return new DaemonError("canvas_version", { version: String(err.version) });
  return err;
}

/**
 * The canvas in the file at the checked real `path`: opened without following a last-moment symlink or waiting on a
 * FIFO, at most `CANVAS_MAX_BYTES`, parsed and checked.
 */
export async function readCanvasFile(path: string): Promise<{ doc: CanvasDoc; rev: string }> {
  const fh = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => null);
  if (!fh) throw pathError("missing");
  let text: Buffer;
  try {
    const st = await fh.stat();
    if (!st.isFile()) throw pathError("not_canvas");
    // The file opened is the one at the checked real path (no folder on the way was swapped since the check).
    const real = await realpath(path).catch(() => null);
    const there = real === path ? await stat(real).catch(() => null) : null;
    if (!there || there.dev !== st.dev || there.ino !== st.ino) throw pathError("outside");
    if (st.size > CANVAS_MAX_BYTES) throw new DaemonError("canvas_too_large", { limit: CANVAS_MAX_BYTES });
    const buf = Buffer.alloc(Math.min(st.size, CANVAS_MAX_BYTES) + 1);
    let got = 0;
    for (;;) {
      const { bytesRead } = await fh.read(buf, got, buf.length - got, got);
      if (bytesRead === 0) break;
      got += bytesRead;
      if (got > CANVAS_MAX_BYTES) throw new DaemonError("canvas_too_large", { limit: CANVAS_MAX_BYTES });
      if (got === buf.length) break;
    }
    text = buf.subarray(0, got);
  } finally {
    await fh.close().catch(() => undefined);
  }
  let data: unknown;
  try {
    data = JSON.parse(text.toString("utf8"));
  } catch {
    throw new DaemonError("canvas_invalid", { reason: "json" });
  }
  try {
    return { doc: parseCanvas(data), rev: revOf(text) };
  } catch (err) {
    throw canvasError(err);
  }
}

/**
 * Writes the canvas's text to the checked real `path`: a new temporary file next to it, then renamed over it, so a
 * failed write leaves the old file whole and a symlink put at the path meanwhile is replaced, never followed. Keeps the
 * mode of the file it replaces.
 */
export async function writeCanvasFile(path: string, text: string): Promise<void> {
  const tmp = join(dirname(path), `.${basename(path).slice(0, 64)}.${randomUUID().slice(0, 8)}.tmp`);
  // Only the temporary file this write made is ever changed or removed.
  let made = false;
  try {
    const old = await lstat(path).catch(() => null);
    const mode = old?.isFile() ? old.mode & 0o777 : 0o666 & ~process.umask();
    // The folder is still the checked real one (none on the way became a link): else nothing is written.
    if ((await realpath(dirname(path)).catch(() => null)) !== dirname(path)) throw pathError("outside");
    // Made exclusively and written, its mode set, through the one descriptor (never by its name again).
    const fh = await open(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    made = true;
    try {
      await fh.writeFile(text);
      await fh.chmod(mode);
    } finally {
      await fh.close().catch(() => undefined);
    }
    if ((await realpath(dirname(path)).catch(() => null)) !== dirname(path)) throw pathError("outside");
    await platform.replaceFile(tmp, path);
    made = false;
  } catch (err) {
    if (made) await rm(tmp, { force: true }).catch(() => undefined);
    if (err instanceof DaemonError) throw err;
    throw new DaemonError("canvas_failed", undefined, err instanceof Error ? err.message : String(err));
  }
}
