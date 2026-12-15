// Whose the data folder is, and what a repair of its access list leaves alone (WIN-254). The calls of Windows are made up
// here as a tree of lists: setting one changes that path only.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { AclGuard, aclState, HOME_MARK, ownFolder, privateSddl, REPAIR_MARK, type AclCalls } from "./windows-acl.ts";

const ME = "S-1-5-21-1-2-3-1001";
const USER_HOME = "C:\\Users\\me";
const isFolder = (p: string) => !/\.[a-z-]+$|secret$/.test(p) || p.endsWith(".code-gremlin");
/** What a folder others may read gives: inherited, or set on the thing itself. */
const open = (folder: boolean, id = "ID") => `O:${ME}D:${id ? "AI" : ""}(A;${folder ? "OICI" : ""}${id};FA;;;${ME})(A;${folder ? "OICI" : ""}${id};FR;;;BU)`;
const inherited = (folder: boolean) => `O:${ME}${privateSddl(ME, folder).replace("D:P", "D:AI").replace(/;(OICI)?;/g, (_, i = "") => `;${i}ID;`)}`;
const closed = (folder: boolean) => `O:${ME}${privateSddl(ME, folder)}`;

let top: string;
let dir: string;
let lists: Record<string, string>;
/** Made while the data folder was open. */
let before: Set<string>;
beforeEach(() => {
  top = realpathSync(mkdtempSync(join(tmpdir(), "acl-home-")));
  dir = join(top, "data");
  mkdirSync(dir);
  lists = {};
  before = new Set();
});
afterEach(() => rmSync(top, { recursive: true, force: true }));

const put = (...files: string[]) => {
  for (const f of files) {
    if (!lists[dir]) for (let p = join(dir, f); p !== dir; p = dirname(p)) before.add(p.replace(/\/$/, ""));
    mkdirSync(dirname(join(dir, f)), { recursive: true });
    if (!f.endsWith("/")) writeFileSync(join(dir, f), f.endsWith("config.json") ? '{"theme":"dark"}' : "x");
    else mkdirSync(join(dir, f), { recursive: true });
  }
};
/** `lives`: the daemon dies after so many lists. `walk`: how much a usual start looks at. */
const start = async (opts: { kept?: boolean; home?: string; lives?: number; walk?: number } = {}) => {
  let left = opts.lives ?? Infinity;
  const calls: AclCalls = {
    user: () => ME, kept: () => opts.kept ?? true, own: () => {}, make: () => () => {},
    // Without a list of its own: what the data folder gave when the thing was made.
    read: (p) => lists[p] ?? (lists[dir] && !before.has(p) ? inherited(isFolder(p)) : open(isFolder(p), p === dir ? "" : "ID")),
    write: (p, sddl) => void (left--, (lists[p] = `O:${ME}${sddl}`)),
  };
  const dead = new Promise<AclCalls>(() => {});
  const guard = new AclGuard(() => (left > 0 ? Promise.resolve(calls) : dead), join, { walk: opts.walk ?? 1000, repair: 1000 });
  const warnings = await Promise.race([guard.closeHome(dir, opts.home ?? USER_HOME), ...(opts.lives ? [new Promise<string[]>((r) => setTimeout(r, 100, []))] : [])]);
  return { warnings, changed: Object.keys(lists).map((p) => relative(dir, p).split(sep).join("/")).sort() };
};

describe("whose folder it is", () => {
  test.each([[["images/photo.png"]], [["config.json"]], [["images/", "config.json", "memory/notes.md", "sessions/x.json"]]])("names the app uses prove nothing: %j", async (files) => {
    put(...files, "daemon-start.lock");
    const r = await start();
    expect(r.warnings[0]).toContain("not a folder of Code Gremlin alone");
    for (const left of ["", ...files.map((f) => f.replace(/\/$/, ""))]) expect(r.changed).not.toContain(left);
    expect(existsSync(join(dir, HOME_MARK))).toBe(false);
    // And not at the next start either, when the app's own files are there too.
    put("daemon.json", "secrets.json", "memory.sqlite", "designs/a.html");
    const again = await start();
    expect(again.warnings[0]).toContain("not a folder of Code Gremlin alone");
    for (const left of ["", ...files.map((f) => f.replace(/\/$/, ""))]) expect(again.changed).not.toContain(left);
  });

  test("an empty one is taken and marked, with what a launcher left in it; it stays the app's", async () => {
    put("daemon-start.lock", "daemon-headless.log");
    const first = await start();
    expect(first.warnings.some((w) => w.includes("not a folder of Code Gremlin alone"))).toBe(false);
    expect(lists[dir]).toBe(closed(true));
    expect(existsSync(join(dir, HOME_MARK))).toBe(true);
    put("config.json", "sessions/a.json", "images/");
    expect((await start()).warnings).toEqual([]);
  });

  test("a folder that has the app's own list already is the app's, without a word", async () => {
    put("config.json", "sessions/a.json");
    for (const p of ["", "config.json", "sessions", "sessions/a.json"]) lists[join(dir, p)] = closed(isFolder(join(dir, p)));
    expect((await start()).warnings).toEqual([]);
    expect(existsSync(join(dir, HOME_MARK))).toBe(true);
  });

  test("the usual folder needs no proof and gets no mark", () => {
    expect(ownFolder(`${USER_HOME}\\.code-gremlin`, ["config.json", "images"], USER_HOME)).toBe(true);
    expect(ownFolder("D:\\work", ["config.json", "images"], USER_HOME)).toBe(false);
    expect(ownFolder("D:\\work", ["config.json", "images", HOME_MARK], USER_HOME)).toBe(true);
    expect(ownFolder("D:\\work", ["report.docx", HOME_MARK], USER_HOME)).toBe(false);
    expect(ownFolder(USER_HOME, [HOME_MARK], USER_HOME)).toBe(false);
  });

  test("a drive without lists: told so at every start, not that the folder is somebody else's", async () => {
    for (let i = 0; i < 2; i++) {
      expect((await start({ kept: false })).warnings).toEqual([expect.stringContaining("FAT")]);
      put("config.json", "sessions/a.json");
    }
  });
});

describe("a repair", () => {
  test("leaves projects and files with another name elsewhere; the rest is closed and told once", async () => {
    put(HOME_MARK, "sessions/a.json", "sessions/b.json", "sessions/chat/c.json", "scratch/p/secret", "worktrees/w/secret", "memory/linked.md");
    linkSync(join(dir, "memory/linked.md"), join(top, "theirs.md"));
    // Let in here on purpose, not by the folder above: told by itself.
    lists[join(dir, "sessions/b.json")] = open(false, "");
    const { warnings, changed } = await start();
    expect(changed).toEqual(["", HOME_MARK, "memory", "scratch", "sessions", "sessions/a.json", "sessions/b.json", "sessions/chat", "sessions/chat/c.json", "worktrees"]);
    expect(warnings.filter((w) => w.includes("was open to others")).map((w) => w.split(" ")[0])).toEqual([dir, join(dir, "sessions/b.json")]);
    expect(warnings.some((w) => w.includes("linked.md") && w.includes("another name elsewhere"))).toBe(true);
    expect(warnings.some((w) => w.includes("scratch, worktrees") && w.includes("keep the access rights they had"))).toBe(true);
    // Once.
    expect((await start()).warnings).toEqual([expect.stringContaining("linked.md")]);
  });

  test("goes on at the next start when the daemon died in the middle of it", async () => {
    put(HOME_MARK, "sessions/a.json", "sessions/b.json");
    await start({ lives: 2 });
    expect(lists[dir]).toBe(closed(true));
    expect(lists[join(dir, "sessions/b.json")]).toBeUndefined();
    expect(existsSync(join(dir, REPAIR_MARK))).toBe(true);
    // All of it again, with the larger limit; then the mark is gone and the start is quiet.
    const again = await start({ walk: 2 });
    expect(again.changed).toContain("sessions/b.json");
    expect(existsSync(join(dir, REPAIR_MARK))).toBe(false);
    expect((await start()).warnings).toEqual([]);
  });

  test("who was let in by the folder above and who here", () => {
    expect(aclState(open(false), ME, false).given).toBeUndefined();
    expect(aclState(open(false, ""), ME, false).given).toBe(true);
  });
});
