// Paths as the page shows and compares them (WIN-246). The daemon gives full paths in the system's own form, `\` on
// Windows; a model writes either slash there. On macOS `\` is an ordinary character of a name. Paths below a folder that
// come from git or the canvas have `/` on every system.

/** Whether the paths are Windows ones. Each function takes it last, for the tests. */
export const windowsPaths = (): boolean => typeof window !== "undefined" && window.agent?.platform === "windows";

const slash = (win: boolean) => (win ? /[\\/]/ : /\//);

/** A folder without the slash at its end; a root (`/`, `C:\`) keeps it. */
export function trimFolder(path: string, win = windowsPaths()): string {
  if (!win) return path.length > 1 ? path.replace(/\/+$/, "") : path;
  const p = path.replace(/[\\/]+$/, "");
  return /^[A-Za-z]:$/.test(p) ? `${p}\\` : p || path;
}

/** The same key: the same folder. On Windows neither the case nor the kind of slash makes another one. */
export function folderKey(path: string, win = windowsPaths()): string {
  const p = trimFolder(path, win);
  return win ? p.replaceAll("/", "\\").toLowerCase() : p;
}

/** The last part of a path: a file's name, a project's name. A root is its own name. */
export function lastPart(path: string, win = windowsPaths()): string {
  return trimFolder(path, win).split(slash(win)).pop() || path;
}

/** The parts of a path without the empty ones. */
export const pathParts = (path: string, win = windowsPaths()): string[] => path.split(slash(win)).filter(Boolean);

/** The slash the parts of a full path are put together with. */
export const pathSlash = (win = windowsPaths()): string => (win ? "\\" : "/");

/** What follows the folder `base` in `path`, with its slash: `/src/a.ts`; empty for the folder itself, null outside it. */
export function below(path: string, base: string | null | undefined, win = windowsPaths()): string | null {
  const b = base?.replace(win ? /[\\/]+$/ : /\/+$/, "");
  if (!b) return null;
  const same = (x: string) => (win ? x.replaceAll("/", "\\").toLowerCase() : x);
  if (same(path.slice(0, b.length)) !== same(b)) return null;
  const rest = path.slice(b.length);
  return rest === "" || slash(win).test(rest[0]!) ? rest : null;
}

/** `path` with the home folder written as «~» (only a whole leading part). */
export function withTilde(path: string, home: string | null | undefined, win = windowsPaths()): string {
  const rest = below(path, home, win);
  return rest === null ? path : `~${rest}`;
}
