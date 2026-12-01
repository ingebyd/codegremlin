// Where a session's drawings live, and the one safe way to name an HTML file there (DES-144, «Рисование»). Shared by
// the daemon (`design_show`, DES-142's `design_write`) and Electron main (the preview reads files through it, via
// `@code-gremlin/client/node`), so the folder and the rules never drift apart. Node APIs only (Bun runs them too).
//
// The root: a chat session (POLISH-113) has no project folder, its drawings go to `<GREMLIN_HOME>/designs/<session id>`;
// any other session (a project, a chip, a session without a folder) draws in its working folder `cwd`.
// A path (absolute, or relative to the root) is taken only when it names a `.html` / `.htm` file inside the real root:
// `..`, an absolute path elsewhere and a symlink that leads out (a file or a folder) are refused.
import { lstat, realpath, stat } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";

/** Folder of the chat sessions' drawings under GREMLIN_HOME. */
export const DESIGNS_DIR = "designs";

/** File extensions of a drawing. */
export const DESIGN_EXTENSIONS: ReadonlySet<string> = new Set([".html", ".htm"]);

/** `<home>/designs`: the chat sessions' drawings, one folder per session. */
export function designsDir(home: string): string {
  return join(home, DESIGNS_DIR);
}

/**
 * Whether a session's root is a folder the app made (a chat's drawings folder, a session without a folder's own
 * folder): such a root must be a real folder, never a symlink put in its place.
 */
export function strictDesignRoot(session: { chat?: boolean; scratch?: boolean }): boolean {
  return session.chat === true || session.scratch === true;
}

/** The folder a session draws in: a chat's own folder in `designs` (`designsDir(home)`), else its working folder. */
export function designRoot(session: { id: string; cwd: string; chat?: boolean }, designs: string): string {
  return session.chat ? join(designs, session.id) : session.cwd;
}

/** Why a path is not a drawing the session may show: codes, the client writes the text. */
export type DesignPathError =
  /** No root (the session is unknown, its folder is gone or is not absolute). */
  | "session_unknown"
  /** Outside the root: `..`, another absolute path, a symlink out. */
  | "outside"
  /** Not a `.html` / `.htm` file. */
  | "not_html"
  /** No such file. */
  | "missing";

export type DesignPath = { ok: true; path: string } | { ok: false; code: DesignPathError };

/** Whether the path names a drawing by its extension. */
export function isDesignFile(path: string): boolean {
  return DESIGN_EXTENSIONS.has(extname(path).toLowerCase());
}

/**
 * The real path of `path` (absolute, or relative to `root`) when it is a `.html` file inside the real `root`. Never
 * follows a symlink out of the root: both sides are real paths before the check. The file must exist and be a regular
 * file; a path with a `..` part is refused. `strictRoot` (see `strictDesignRoot`): neither the root nor its parent (the
 * app's `designs` or scratch folder) may be a symlink, and the real root is that parent's real folder plus the two names.
 */
export async function resolveDesignPath(root: string | null | undefined, path: unknown, opts: { strictRoot?: boolean } = {}): Promise<DesignPath> {
  if (!root || !isAbsolute(root)) return { ok: false, code: "session_unknown" };
  if (typeof path !== "string" || path === "" || path.includes("\0")) return { ok: false, code: "outside" };
  // `..` would be folded before symlinks are followed (`link/../a.html` is not where `write` put it): refused.
  if (path.split(/[\\/]/).includes("..")) return { ok: false, code: "outside" };
  if (!isDesignFile(path)) return { ok: false, code: "not_html" };
  // A strict root's checks and its containment use one and the same real path (codex round 1).
  const realRoot = opts.strictRoot ? await ownFolders(root) : await realpath(root).catch(() => null);
  if (!realRoot) return { ok: false, code: "session_unknown" };
  const asked = isAbsolute(path) ? resolve(path) : resolve(realRoot, path);
  // The asked path itself must already be in the root (as given or against its real path).
  if (!within(resolve(root), asked) && !within(realRoot, asked)) return { ok: false, code: "outside" };
  const real = await realpath(asked).catch(() => null);
  if (!real) return { ok: false, code: "missing" };
  if (!within(realRoot, real)) return { ok: false, code: "outside" };
  // The real file keeps a drawing's extension too (a link `page.html` to `secret.txt` is not a page).
  if (!isDesignFile(real)) return { ok: false, code: "not_html" };
  // A regular file only (not a folder or a FIFO named `.html`).
  const st = await stat(real).catch(() => null);
  if (!st) return { ok: false, code: "missing" };
  if (!st.isFile()) return { ok: false, code: "not_html" };
  return { ok: true, path: real };
}

/**
 * The real path of `root` when it and its parent are plain folders (not symlinks) and `root` really sits at `<parent>/<name>` inside the
 * parent's own parent (GREMLIN_HOME): a link at `designs` would make any folder a trusted root otherwise (DES-150).
 */
async function ownFolders(root: string): Promise<string | null> {
  const parent = dirname(root);
  for (const d of [parent, root]) {
    const st = await lstat(d).catch(() => null);
    if (!st || st.isSymbolicLink() || !st.isDirectory()) return null;
  }
  const home = await realpath(dirname(parent)).catch(() => null);
  const real = await realpath(root).catch(() => null);
  return home !== null && real === join(home, basename(parent), basename(root)) ? real : null;
}

/** Whether `path` is below `folder` (both absolute and normalized; the folder itself is not). */
function within(folder: string, path: string): boolean {
  const rel = relative(folder, path);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}
