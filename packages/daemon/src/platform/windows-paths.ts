// Paths on Windows (WIN-246). One file has many spellings there: `C:\x`, `c:/X`, `/c/x` (Git Bash, and the models used to
// it), `\\?\C:\x`, a short name (`PROGRA~1`), a junction. And some names are not files at all: devices (`NUL`, `\\.\pipe`),
// a stream of a file (`a.txt:s`). Two rules keep the checks honest: what a file tool opens is the very path the check
// looked at (`resolve`), and a path nobody can vouch for (`odd`) is outside of every folder.
import { realpathSync } from "node:fs";
import { lstat, readlink, realpath } from "node:fs/promises";
import { win32 } from "node:path";
import type { PathRules } from "./types.ts";

/** What the rules ask the disk; a test on another system gives its own. */
export interface PathDisk {
  realpath(path: string): Promise<string>;
  realpathSync(path: string): string;
  /** Whether a link (a symlink or a junction) is at `path`; rejects when nothing is there. */
  isLink(path: string): Promise<boolean>;
  /** Where the link at `path` points, as it is written there. */
  readlink(path: string): Promise<string>;
}

const disk: PathDisk = {
  realpath: (path) => realpath(path),
  // The plain `realpathSync` keeps the case it was given.
  realpathSync: (path) => realpathSync.native(path),
  isLink: async (path) => (await lstat(path)).isSymbolicLink(),
  readlink: (path) => readlink(path),
};

/** Names of devices in any folder, with any extension (`nul.txt`) and spaces before it. */
const DEVICE_NAME = /^(con|prn|aux|nul|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3]|conin\$|conout\$) *(\.|$)/i;
/** `C:\...` or `\\server\share...`: the only paths that name a file by themselves. */
const DRIVE = /^[A-Za-z]:\\/;
const SHARE = /^\\\\[^\\?.][^\\]*\\[^\\]+/;
/** Git's own files; `git~1` is the short name `.git` usually has. */
const GIT_METADATA = /(^|\\)(\.git|git~\d+)(\\|$)/i;
/** The devices of Git Bash every command may touch. */
const SAFE_DEVICES = /^\/dev\/(null|zero|random|urandom|tty|stdin|stdout|stderr|fd\/[0-9]+)$/;
/** Longest name of one file or folder (NTFS). */
const MAX_NAME = 255;

/** `path` with the forms of other programs undone: `/c/x`, `/` for `\`, the `\\?\` in front of an ordinary path. */
function native(path: string): string {
  const p = path.replace(/^\/([A-Za-z])(?=\/|$)/, "$1:/").replaceAll("/", "\\");
  const plain = p.replace(/^\\\\\?\\(?=[A-Za-z]:(\\|$))/, "").replace(/^\\\\\?\\UNC\\/i, "\\\\");
  return plain.replace(/^([a-z]):/, (_, d: string) => `${d.toUpperCase()}:`).replace(/^([A-Z]):$/, "$1:\\");
}

/** The drive or the share a path starts with, without a slash at its end: `C:`, `\\server\share`. */
const volume = (path: string) => (DRIVE.test(path) ? path.slice(0, 2) : (SHARE.exec(path)?.[0] ?? ""));
const sameVolume = (a: string, b: string) => volume(a).toLowerCase() === volume(b).toLowerCase();

const names = (path: string) => path.slice(volume(path).length).split("\\").filter((p) => p !== "" && p !== "." && p !== "..");

/**
 * Why nobody can tell from its text which file a path names: no drive in front, a device, a stream, a name whose end
 * some programs drop (`a.txt.` is `a.txt` for most of them).
 */
function odd(path: string): string | null {
  if (!volume(path)) return "it names no file on a drive";
  for (const name of names(path)) {
    if (name.includes(":")) return `"${name}" has a colon, which names a stream of a file, not a file`;
    if (DEVICE_NAME.test(name)) return `"${name}" is a device name Windows keeps for itself`;
    if (/[. ]$/.test(name)) return `"${name}" ends with a ${name.endsWith(".") ? "dot" : "space"}`;
  }
  return null;
}

const MAX_LINKS = 40;

const errorCode = (err: unknown) => (err as NodeJS.ErrnoException | null)?.code;
const isMissing = (err: unknown) => errorCode(err) === "ENOENT" || errorCode(err) === "ENOTDIR";

export function windowsPathRules(fs: PathDisk = disk): PathRules {
  /** A bare drive comes back without its slash (`C:`), which then means "the current folder of that drive". */
  const rooted = (real: string) => native(real);
  const real = async (path: string) => rooted(await fs.realpath(path));

  const resolve = (cwd: string, path: string): string => {
    const p = native(path);
    if (volume(p) || p.startsWith("\\\\")) return win32.normalize(p);
    // `\x`: from the root of the folder's drive, as Windows reads it.
    if (p.startsWith("\\")) return win32.normalize(`${volume(native(cwd))}${p}`);
    return win32.normalize(`${native(cwd).replace(/\\+$/, "")}\\${p}`);
  };

  const physical = async (path: string): Promise<string> => {
    const abs = native(path);
    // The scope of a chat: the whole computer.
    if (abs === "\\") return "/";
    const why = odd(abs);
    if (why) throw new Error(`cannot tell where ${path} leads: ${why}`);
    const rest: string[] = [];
    for (let cur = win32.normalize(abs); ; ) {
      try {
        const there = await real(cur);
        return rest.length > 0 ? win32.join(there, ...rest) : there;
      } catch (err) {
        if (!isMissing(err)) throw err;
      }
      // Something is there all the same: a link to nothing. Where a write through it would go is not followed.
      const dangling = await fs.isLink(cur).then(
        () => true,
        (err) => {
          if (isMissing(err)) return false;
          throw err;
        },
      );
      const parent = win32.dirname(cur);
      if (dangling || parent === cur) throw new Error(`cannot tell where ${path} leads`);
      rest.unshift(win32.basename(cur));
      cur = parent;
    }
  };

  /** Whether `path` has a `..` after a link: Windows drops `link\..` as text, Git Bash goes through the link first. */
  const upFromLink = async (path: string): Promise<boolean> => {
    const parts = path.split("\\");
    for (let i = 1; i < parts.length; i++) {
      if (parts[i] !== "..") continue;
      const before = win32.normalize(parts.slice(0, i).join("\\"));
      if (await fs.isLink(before).catch((err) => !isMissing(err))) return true;
    }
    return false;
  };

  /**
   * Whether absolute `path` leads to another computer than `near` through a link, or nobody can tell. Each link is read,
   * not followed: following one already logs in to the server it names, and a repository may bring such a link.
   */
  const linksAway = async (path: string, near: string): Promise<boolean> => {
    let cur = volume(path);
    let parts = names(path);
    for (let links = 0; parts.length > 0; ) {
      const next = `${cur}\\${parts[0]}`;
      const link = await fs.isLink(next).catch((err) => (isMissing(err) ? null : "unknown"));
      if (link === null) return false;
      if (link === "unknown") return true;
      parts = parts.slice(1);
      if (!link) {
        cur = next;
        continue;
      }
      const target = await fs.readlink(next).catch(() => null);
      if (target === null || ++links > MAX_LINKS) return true;
      const to = resolve(`${cur}\\`, target.replace(/^\\\?\?\\/, "\\\\?\\"));
      if (!volume(to) || remote(to, near)) return true;
      cur = volume(to);
      parts = [...names(to), ...parts];
    }
    return false;
  };

  /** Both physical. The case counts below the drive: a folder may be set to tell `A` from `a`, and the disk gave both. */
  const inside = (path: string, root: string): boolean => {
    if (root === "/") return true;
    if (!sameVolume(native(path), native(root))) return false;
    const below = (x: string) => native(x).slice(volume(native(x)).length).replace(/\\+$/, "");
    const p = below(path);
    const r = below(root);
    return p === r || p.startsWith(`${r}\\`);
  };

  const insideAsWritten = (path: string, folder: string): boolean => {
    const p = key(path);
    const f = key(folder).replace(/\\$/, "");
    return p === f || p.startsWith(`${f}\\`) || p === `${f}\\`;
  };

  const trim = (path: string): string => {
    const p = win32.normalize(native(path)).replace(/\\+$/, "");
    return /^[A-Za-z]:$/.test(p) ? `${p}\\` : p;
  };

  const key = (path: string) => trim(path).toLowerCase();

  const remote = (path: string, near: string) => path.startsWith("\\\\") && !sameVolume(path, native(near));

  return {
    example: "C:\\Users\\...",
    resolve,
    isFull: (path) => {
      const p = native(path);
      return DRIVE.test(p) || p.startsWith("\\\\");
    },
    unusable: (path) => {
      const why = odd(path);
      if (why) return why;
      for (const name of names(path)) {
        // eslint-disable-next-line no-control-regex
        const bad = /[<>"|?*\u0000-\u001f]/.exec(name);
        if (bad) return `"${name}" has a character no file name on Windows can have`;
        if (name.length > MAX_NAME) return `a name in it is longer than ${MAX_NAME} characters`;
      }
      return null;
    },
    remote,

    fileName: (name) => {
      const plain = name.replace(/[<>:"|?*]/g, "_").replace(/[. ]+$/, "");
      return DEVICE_NAME.test(plain) ? `_${plain}` : plain;
    },
    slashes: (path) => path.replaceAll("\\", "/"),
    trim,
    key,
    inside,
    insideAsWritten,

    async canonical(path) {
      const p = trim(path);
      const there = await real(p).catch(() => null);
      // A network drive or a `subst` one keeps its letter: git and other programs may refuse the share behind it.
      return there !== null && sameVolume(there, p) ? there : p;
    },
    real,
    realSync: (path) => rooted(fs.realpathSync(path)),
    followSync: (path) => rooted(fs.realpathSync(win32.normalize(native(path)))),

    physical,

    async physicalNear(path, near) {
      const abs = resolve(near, path);
      if (odd(abs) || remote(abs, near) || (await linksAway(abs, near))) return null;
      return await physical(abs).catch(() => null);
    },

    async gitMetadata(path, cwd) {
      const abs = resolve(cwd, path);
      if (GIT_METADATA.test(abs) || odd(abs) || (await linksAway(abs, abs))) return abs;
      const there = await physical(abs).catch(() => null);
      return there !== null && GIT_METADATA.test(there) ? there : null;
    },

    async outside(path, cwd, root) {
      // Only commands give it as it is written here: a file tool's path has its drive already.
      if (SAFE_DEVICES.test(path)) return null;
      const p = native(path);
      // `/usr/x`, `\x`: Git Bash and Windows do not agree on the folder it starts from.
      if (p.startsWith("\\") && !p.startsWith("\\\\")) return root === "/" ? null : p;
      const abs = resolve(cwd, path);
      if (odd(abs) || remote(abs, root)) return abs;
      if (await upFromLink(volume(p) ? p : `${native(cwd).replace(/\\+$/, "")}\\${p}`)) return abs;
      if (await linksAway(abs, root === "/" ? abs : root)) return abs;
      const there = await physical(abs).catch(() => null);
      if (there === null) return abs;
      return inside(there, root) ? null : there;
    },

    async protectedPlace(path, cwd, roots, ancestors) {
      if (roots.length === 0 || SAFE_DEVICES.test(path)) return null;
      const abs = resolve(cwd, path);
      // Not looked at: an odd name may be a protected file under another name, and another computer learns who asks.
      if (odd(abs) || roots.every((r) => remote(abs, r)) || (await linksAway(abs, abs))) return abs;
      const there = await physical(abs).catch(() => null);
      for (const candidate of there === null ? [abs] : [there, abs]) {
        if (roots.some((r) => insideAsWritten(candidate, r) || (ancestors && insideAsWritten(r, candidate)))) return candidate;
      }
      return null;
    },

    credentials: [
      "AppData\\Roaming\\Code Gremlin", "AppData\\Roaming\\desktop", "AppData\\Roaming\\gcloud", "AppData\\Roaming\\GitHub CLI",
      "AppData\\Roaming\\gnupg", "AppData\\Roaming\\NuGet\\NuGet.Config", "AppData\\Roaming\\pypoetry\\auth.toml", "AppData\\Roaming\\Mozilla\\Firefox",
      "AppData\\Roaming\\Microsoft\\Credentials", "AppData\\Roaming\\Microsoft\\Protect", "AppData\\Roaming\\Microsoft\\Vault",
      "AppData\\Roaming\\Microsoft\\Windows\\PowerShell\\PSReadLine", "AppData\\Local\\Microsoft\\Credentials", "AppData\\Local\\Microsoft\\Vault",
      "AppData\\Local\\Microsoft\\Edge\\User Data", "AppData\\Local\\Google\\Chrome\\User Data", "AppData\\Local\\1Password",
    ],
  };
}

export const windowsPaths: PathRules = windowsPathRules();
