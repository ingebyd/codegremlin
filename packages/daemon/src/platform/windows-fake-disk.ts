// A made-up Windows disk for tests (WIN-246, WIN-248), so the rules of Windows run on any system.
import { win32 } from "node:path";
import type { CommandDisk } from "./windows-commands.ts";
import type { PathDisk } from "./windows-paths.ts";

const missing = () => Object.assign(new Error("ENOENT"), { code: "ENOENT" });

/** A disk with these files and folders (as the disk spells them) and links; `broken` fails with another error. */
export function fakeDisk(entries: string[], links: Record<string, string> = {}, broken: string[] = [], files: Record<string, string> = {}): PathDisk & CommandDisk & { asked: string[] } {
  const real = new Map<string, string>();
  const asked: string[] = [];
  const heads = new Map(Object.entries(files).map(([k, v]) => [k.toLowerCase(), v]));
  for (const e of [...entries, ...Object.keys(files)]) {
    const parts = e.split("\\");
    for (let i = 1; i <= parts.length; i++) {
      const p = parts.slice(0, i).join("\\");
      real.set(p.toLowerCase(), p);
    }
  }
  const targets = new Map(Object.entries(links).map(([k, v]) => [k.toLowerCase(), v]));
  const follow = (path: string, depth = 0): string => {
    asked.push(path);
    if (depth > 10) throw Object.assign(new Error("ELOOP"), { code: "ELOOP" });
    const parts = win32.normalize(path).replace(/\\$/, "").split("\\");
    let cur = parts[0]!;
    for (const part of parts.slice(1)) {
      const next = `${cur}\\${part}`;
      if (broken.some((b) => b.toLowerCase() === next.toLowerCase())) throw Object.assign(new Error("EACCES"), { code: "EACCES" });
      const target = targets.get(next.toLowerCase());
      if (target !== undefined) cur = follow(target, depth + 1);
      else {
        const there = real.get(next.toLowerCase());
        if (there === undefined && !(next.startsWith("\\") && next.split("\\").length < 4)) throw missing();
        cur = there ?? next;
      }
    }
    return cur;
  };
  const plain = (p: string) => win32.normalize(p.replace(/^\\\\\?\\/, "")).replace(/\\$/, "").toLowerCase();
  const isFolder = (key: string) => [...real.keys()].some((k) => k.startsWith(`${key}\\`));
  return {
    asked,
    kind: async (p) => {
      const key = plain(p);
      if (targets.has(key)) return "link";
      const at = key.lastIndexOf("\\");
      let there = key;
      try {
        if (at > 2) there = `${follow(key.slice(0, at)).toLowerCase()}\\${key.slice(at + 1)}`;
      } catch {
        return null;
      }
      if (targets.has(there)) return "link";
      return !real.has(there) ? null : isFolder(there) ? "folder" : "file";
    },
    head: async (p) => Buffer.from(heads.get(follow(p).toLowerCase()) ?? "", "latin1"),
    names: async (p) => {
      const key = `${follow(p).toLowerCase()}\\`;
      const at = [...real.entries(), ...Object.keys(links).map((k) => [k.toLowerCase(), k] as const)];
      return [...new Set(at.filter(([k]) => k.startsWith(key) && !k.slice(key.length).includes("\\")).map(([, v]) => win32.basename(v)))];
    },
    // As `stat`: through links.
    isFile: (p) => {
      try {
        const there = follow(p).toLowerCase();
        return real.has(there) && !isFolder(there);
      } catch {
        return false;
      }
    },
    realpath: async (p) => follow(p),
    realpathSync: (p) => follow(p),
    readlink: async (p) => targets.get(win32.normalize(p).toLowerCase()) ?? Promise.reject(missing()),
    isLink: async (p) => {
      const key = win32.normalize(p).toLowerCase();
      if (targets.has(key)) return true;
      const parent = follow(win32.dirname(p));
      if (real.has(`${parent}\\${win32.basename(p)}`.toLowerCase())) return false;
      throw missing();
    },
  };
}
