// Where a path really leads, for the "outside the session's worktree" check (SPEC 7).
import { lstat, readlink, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, normalize } from "node:path";

/** Files every command may touch: they are not files of any project. */
const SAFE_DEVICES = /^\/dev\/(null|zero|random|urandom|tty|stdin|stdout|stderr|fd\/[0-9]+)$/;

const MAX_LINKS = 40;

/**
 * The physical path of absolute `path`: every symlink followed, `..` applied after the link it
 * follows (as the filesystem does), case as the filesystem has it. The part that does not exist yet
 * is appended as text (no symlinks can be in it). A dangling link leads to its target: a write
 * through it creates that file.
 */
export async function physicalPath(path: string, depth = 0): Promise<string> {
  if (depth > MAX_LINKS) throw new Error(`too many symlinks: ${path}`);
  let cur = await realpath("/");
  const parts = path.split("/");
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    if (part === "" || part === ".") continue;
    if (part === "..") {
      cur = dirname(cur);
      continue;
    }
    const next = join(cur, part);
    let isLink: boolean;
    try {
      isLink = (await lstat(next)).isSymbolicLink();
    } catch {
      // Does not exist (or cannot be read): the rest is plain text.
      return normalize(join(next, ...parts.slice(i + 1)));
    }
    if (!isLink) {
      // Not a link: realpath only brings the name to the case the filesystem has.
      cur = await realpath(next).catch(() => next);
      continue;
    }
    try {
      cur = await realpath(next);
    } catch {
      const target = await readlink(next);
      // Joined as text, not normalized: a link inside the target is followed before its `..`.
      cur = await physicalPath(isAbsolute(target) ? target : `${cur}/${target}`, depth + 1);
    }
  }
  return cur;
}

/** Whether physical path `p` is `root` or inside it (`root` physical too). */
export function isInside(p: string, root: string): boolean {
  const r = root.endsWith("/") ? root.slice(0, -1) : root;
  return p === r || p.startsWith(`${r}/`) || r === "";
}

/** Git's own files (`.git` folder or file, hooks, config): writing them makes later git commands run code. */
const GIT_METADATA = /(^|\/)\.git(\/|$)/;

/** The physical path of `path` when it is inside git metadata (`.git`), else null. Unresolvable counts. */
export async function gitMetadataPath(path: string, cwd: string): Promise<string | null> {
  const abs = isAbsolute(path) ? path : `${cwd.replace(/\/+$/, "")}/${path}`;
  if (GIT_METADATA.test(abs)) return normalize(abs);
  const real = await physicalPath(abs).catch(() => null);
  if (real === null) return null;
  return GIT_METADATA.test(real) ? real : null;
}

/**
 * The physical path of `path` when it leads outside `root`, else null. Relative paths are joined to
 * `cwd`. `/dev/null` and the like never count.
 */
export async function outsidePath(path: string, cwd: string, root: string): Promise<string | null> {
  const abs = isAbsolute(path) ? path : `${cwd.replace(/\/+$/, "")}/${path}`;
  // Only the exact spelling: `x/../dev/null` may lead elsewhere once `x` is a symlink.
  if (SAFE_DEVICES.test(abs)) return null;
  let real: string;
  try {
    real = await physicalPath(abs);
  } catch {
    // Cannot tell where it leads (a symlink loop, an unreadable link): never counted as inside.
    return normalize(abs);
  }
  if (SAFE_DEVICES.test(real)) return null;
  return isInside(real, root) ? null : real;
}

/**
 * The path of `path` when it is one of `roots` (physical paths) or inside one, else null: a chat's protected places
 * (POLISH-222). Relative paths are joined to `cwd`. The physical path counts (symlinks followed), and so does the path
 * as written (normalized) when its links cannot be followed. Case is ignored: macOS volumes ignore it by default.
 * `ancestors`: a folder that holds a protected place counts too (a command may walk into it: `tar ~`, `rm -r /`).
 */
export async function protectedPath(path: string, cwd: string, roots: readonly string[], ancestors = false): Promise<string | null> {
  if (roots.length === 0) return null;
  const abs = isAbsolute(path) ? path : `${cwd.replace(/\/+$/, "")}/${path}`;
  if (SAFE_DEVICES.test(abs)) return null;
  const real = await physicalPath(abs).catch(() => null);
  // The Data volume's firmlinks (macOS): `/System/Volumes/Data/Users/x` is `/Users/x` under another name, on both sides.
  const plain = (p: string) => p.toLowerCase().replace(/^\/system\/volumes\/data(?=\/|$)/, "") || "/";
  const lowered = roots.map(plain);
  for (const candidate of real === null ? [normalize(abs)] : [real, normalize(abs)]) {
    const p = plain(candidate);
    if (lowered.some((r) => r !== "/" && r !== "" && (isInside(p, r) || (ancestors && isInside(r, p))))) return candidate;
  }
  return null;
}
