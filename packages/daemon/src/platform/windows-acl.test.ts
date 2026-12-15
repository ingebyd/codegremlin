// The access lists of Windows (WIN-248) as text (SDDL); the calls themselves are checked on Windows only.
import { linkSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { describe, expect, test } from "bun:test";
import { AclError, AclGuard, aclState, HOME_MARK, ownFolder, privateSddl, type AclCalls } from "./windows-acl.ts";

const ME = "S-1-5-21-1-2-3-1001";
const OTHER = "S-1-5-21-1-2-3-1002";
const DIR = "C:\\Users\\me\\.code-gremlin";
const closed = (folder: boolean, owner = ME) => `O:${owner}${privateSddl(ME, folder)}`;
/** What a file has in a folder that inherits the closed list. */
const inherited = `O:${ME}D:AI(A;ID;FA;;;SY)(A;ID;FA;;;BA)(A;ID;FA;;;${ME})S:AI(ML;ID;NWNR;;;ME)`;

function fake(list: Record<string, string>, opts: { kept?: boolean; denyRead?: boolean; denyWrite?: boolean; ignoreWrite?: boolean } = {}) {
  const log: string[] = [];
  const calls: AclCalls = {
    user: () => ME,
    kept: () => opts.kept ?? true,
    read(path) {
      if (opts.denyRead && !log.includes(`write ${path}`)) throw new AclError("GetNamedSecurityInfo", 5);
      return list[path]!;
    },
    write(path, sddl) {
      if (opts.denyWrite) throw new AclError("SetNamedSecurityInfo", 5);
      log.push(`write ${path}`);
      if (!opts.ignoreWrite) list[path] = `${/^O:[^:]*(?=D:)/.exec(list[path] ?? "")?.[0] ?? `O:${ME}`}${sddl}`;
    },
    make(path, sddl) {
      log.push(`make ${path}`);
      list[path] = `O:${ME}${sddl}`;
      return () => void log.push(`let go ${path}`);
    },
    own(path) {
      log.push(`own ${path}`);
      list[path] = list[path]!.replace(/^O:.*?(?=D:)/, `O:${ME}`);
    },
  };
  return { guard: new AclGuard(async () => calls), log, list };
}

describe("what a list says", () => {
  test("the closed list: nobody else, own, with the label", () => {
    for (const folder of [true, false]) expect(aclState(closed(folder), ME, folder)).toEqual({ others: [], user: true, own: true, label: true });
  });

  test("others are named, whatever they may do", () => {
    const of = (ace: string) => aclState(`O:${ME}D:P(A;;FA;;;${ME})${ace}`, ME, false).others;
    expect(of("(A;;FR;;;BU)")).toEqual(["BU"]);
    expect(of("(A;ID;0x1200a9;;;WD)")).toEqual(["WD"]);
    expect(of(`(A;;FR;;;${OTHER})`)).toEqual([OTHER]);
    expect(of("(A;;FR;;;AC)")).toEqual(["AC"]);
    // An unknown kind of entry is someone else's access.
    expect(of(`(XA;;FR;;;${ME};(x))`)).not.toEqual([]);
    expect(of(`(OA;;FR;;;${ME})`)).not.toEqual([]);
  });

  test("no list lets everyone in, an empty one nobody", () => {
    expect(aclState(`O:${ME}`, ME, false).others).toEqual(["everyone"]);
    expect(aclState(`O:${ME}D:NO_ACCESS_CONTROL`, ME, false).others).toEqual(["everyone"]);
    expect(aclState(`O:${ME}D:P`, ME, false)).toMatchObject({ others: [], user: false });
  });

  test("a partial right, a refusal or a right only for what is inside does not let the user in", () => {
    expect(aclState(`O:${ME}D:P(A;;FR;;;${ME})`, ME, false).user).toBe(false);
    expect(aclState(`O:${ME}D:P(D;;FR;;;${ME})(A;;FA;;;${ME})`, ME, false).user).toBe(false);
    expect(aclState(`O:${ME}D:P(A;OICIIO;FA;;;${ME})`, ME, true).user).toBe(false);
    expect(aclState(`O:${ME}D:P(A;;FA;;;${ME})`, ME, true).user).toBe(false);
  });

  test("an entry with a condition cannot pass for the closed list, whatever text it holds", () => {
    const trick = `O:${ME}D:AI(XA;OICI;FA;;;WD;(@User.x == "D:P(A;OICI;FA;;;${ME})S:(ML;OICI;NWNR;;;ME)" || 1 == 1))(A;;FA;;;WD)`;
    expect(aclState(trick, ME, true)).toMatchObject({ user: false, own: false, label: false });
    expect(aclState(trick, ME, true).others).not.toEqual([]);
  });

  test("a label only for what is inside is none for the folder", () => {
    expect(aclState(closed(true).replace("ML;OICI;", "ML;OICIIO;"), ME, true).label).toBe(false);
    expect(aclState(closed(true).replace("ML;OICI;", "ML;;"), ME, true).label).toBe(false);
  });

  test("inherited is not own, another owner is told", () => {
    expect(aclState(inherited, ME, false)).toEqual({ others: [], user: true, own: false, label: true });
    expect(aclState(closed(false, OTHER), ME, false).owner).toBe(OTHER);
    expect(aclState(closed(false, "BA"), ME, false).owner).toBeUndefined();
  });
});

describe("closing", () => {
  test("a closed one is left alone", async () => {
    const { guard, log } = fake({ [DIR]: closed(true) });
    expect(await guard.close(DIR, true)).toBeNull();
    expect(log).toEqual([]);
  });

  test("one open to others is closed, and the user is told to whom it was open", async () => {
    const { guard, list } = fake({ [DIR]: `O:${ME}D:AI(A;OICIID;FA;;;${ME})(A;OICIID;FR;;;BU)` });
    expect(await guard.close(DIR, true)).toContain("was open to others (BU)");
    expect(list[DIR]).toBe(closed(true));
  });

  test("the usual rights from the user's folder are replaced without a word", async () => {
    const { guard, list } = fake({ [DIR]: `O:${ME}D:AI(A;OICIID;FA;;;SY)(A;OICIID;FA;;;BA)(A;OICIID;FA;;;${ME})` });
    expect(await guard.close(DIR, true)).toBeNull();
    expect(list[DIR]).toBe(closed(true));
  });

  test("an empty or wrong list, also one that cannot be read, is repaired: the user is never locked out", async () => {
    for (const list of [`O:${ME}D:P`, `O:${ME}D:P(D;;FA;;;${ME})`, `O:${ME}D:P(A;;FR;;;${ME})`]) {
      const f = fake({ [DIR]: list });
      expect(await f.guard.close(DIR, true)).toContain("repaired");
      expect(f.list[DIR]).toBe(closed(true));
    }
    const unread = fake({ [DIR]: `O:${ME}D:P` }, { denyRead: true });
    expect(await unread.guard.close(DIR, true)).toContain("could not be read");
    expect(unread.list[DIR]).toBe(closed(true));
  });

  test("another owner, who could change the list again, is replaced first", async () => {
    const { guard, log, list } = fake({ [DIR]: closed(true, OTHER) });
    expect(await guard.close(DIR, true)).toContain(OTHER);
    expect(log).toEqual([`own ${DIR}`, `write ${DIR}`]);
    expect(list[DIR]).toBe(closed(true));
  });

  test("where it cannot be done the warning says so: FAT, no right to change, a drive that keeps another list, no calls", async () => {
    const open = `O:${ME}D:(A;;FA;;;${ME})(A;;FR;;;WD)`;
    expect(await fake({ [DIR]: open }, { kept: false }).guard.close(DIR, true)).toMatch(/is not protected: .*FAT/);
    expect(await fake({ [DIR]: open }, { denyWrite: true }).guard.close(DIR, true)).toMatch(/is not protected: .*does not let you/);
    expect(await fake({ [DIR]: open }, { ignoreWrite: true }).guard.close(DIR, true)).toMatch(/is not protected/);
    const none = new AclGuard(async () => {
      throw new Error("no such library");
    });
    expect(await none.close(DIR, true)).toMatch(/is not protected: .*no such library/);
  });

  test("a file for a key has the closed list from its first moment", async () => {
    const file = `${DIR}\\x.tmp`;
    const { guard, list, log } = fake({});
    const release = await guard.make(file);
    expect(list[file]).toBe(closed(false));
    expect(log).toEqual([`make ${file}`]);
    release?.();
    expect(log).toEqual([`make ${file}`, `let go ${file}`]);
    expect(await fake({}, { kept: false }).guard.make(file)).toBeNull();
  });

  test("a label Windows did not keep is told at every start", async () => {
    const { guard } = fake({ [DIR]: closed(true).replace(/S:.*/, "") }, { ignoreWrite: true });
    for (let i = 0; i < 2; i++) expect(await guard.close(DIR, true)).toContain("sandboxed");
  });

  test("a file just made: closed without a word about what it had", async () => {
    const file = `${DIR}\\secrets.json.tmp`;
    const { guard, list } = fake({ [file]: `O:${ME}D:AI(A;ID;FA;;;${ME})(A;ID;FR;;;BU)` });
    expect(await guard.close(file, false, true)).toBeNull();
    expect(list[file]).toBe(closed(false));
  });
});

describe("whose folder it is", () => {
  const home = "C:\\Users\\me";
  const files = [HOME_MARK, "config.json", "secrets.json", "daemon.json", "daemon-start.lock", "sessions", "memory.sqlite-wal"];
  test("the usual one always, another when it is empty or marked and holds only the app's files", () => {
    expect(ownFolder(DIR, ["anything"], home)).toBe(true);
    expect(ownFolder("D:\\gremlin", [], home)).toBe(true);
    expect(ownFolder("D:\\gremlin", files, home)).toBe(true);
    for (const other of ["report.docx", "build.log", "x.lock", "notes.tmp", "config.json.bak", "Sessions.zip"]) expect(ownFolder("D:\\work", [...files, other], home)).toBe(false);
  });
  test.each(["C:\\", "D:\\", "\\\\srv\\share", home, "c:/users/ME/", "C:\\Users", `${home}\\Documents`, `${home}\\OneDrive\\Documents`, `${home}\\Pictures`, `${home}\\.ssh`])("never %s, even when empty", (dir) => {
    expect(ownFolder(dir, [], home)).toBe(false);
  });
});

describe("the walk at the start", () => {
  const walk = async (names: string[], label = true, prepare: (dir: string) => void = () => {}) => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "acl-")));
    for (const d of ["sessions", "scratch"]) mkdirSync(join(dir, d));
    for (const f of ["sessions/a.json", "scratch/b.txt", ...names]) writeFileSync(join(dir, f), "");
    symlinkSync(tmpdir(), join(dir, "images"));
    writeFileSync(join(dir, HOME_MARK), "");
    prepare(dir);
    const asked: string[] = [];
    const written: string[] = [];
    const good = (p: string) => closed(!/\.[a-z]+$/.test(p)).replace(label ? "" : /S:.*/, "");
    const calls: AclCalls = {
      user: () => ME, kept: () => true, own: () => {}, make: () => () => {},
      read: (p) => (asked.push(p), p.endsWith("a.json") && !written.includes(p) ? `O:${ME}D:P(A;;FA;;;${ME})(A;;FR;;;WD)` : good(p)),
      write: (p) => void written.push(p),
    };
    try {
      const warnings = await new AclGuard(async () => calls, join).closeHome(dir, "C:\\Users\\me");
      const short = (list: string[]) => list.map((p) => relative(dir, p).replaceAll("\\", "/"));
      return { warnings, asked: short(asked), written: short(written) };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  test("a nested file with a list of its own is closed; links and the folders of projects are not entered", async () => {
    const r = await walk([]);
    expect(r.written).toEqual(["sessions/a.json"]);
    expect(r.warnings).toHaveLength(1);
    expect(r.warnings[0]).toContain("was open to others (WD)");
    expect(r.asked).not.toContain("scratch/b.txt");
    expect(r.asked).not.toContain("images");
  });

  test("a folder others work in keeps its list, the app's files in it are closed", async () => {
    const r = await walk(["report.docx"]);
    expect(r.warnings[0]).toContain("not a folder of Code Gremlin alone");
    expect(r.asked).not.toContain("");
    expect(r.asked).not.toContain("report.docx");
    expect(r.written).toEqual(["sessions/a.json"]);
  });

  test("a file with another name elsewhere is told about, not changed", async () => {
    const r = await walk([], true, (dir) => {
      rmSync(join(dir, "sessions/a.json"));
      writeFileSync(join(dir, "scratch/other"), "");
      linkSync(join(dir, "scratch/other"), join(dir, "sessions/a.json"));
    });
    expect(r.written).toEqual([]);
    expect(r.warnings[0]).toContain("another name elsewhere");
  });

  test("a folder of somebody else named as one of the app, in a folder others work in", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "acl-")));
    for (const d of ["images", "sessions"]) mkdirSync(join(dir, d));
    for (const f of ["report.docx", "images/photo.png", "sessions/a.json", "secrets.json"]) writeFileSync(join(dir, f), "");
    const list: Record<string, string> = {};
    const open = (folder: boolean) => `O:${ME}D:AI(A;${folder ? "OICI" : ""}ID;FA;;;${ME})(A;${folder ? "OICI" : ""}ID;FR;;;BU)`;
    // `sessions` has the app's list from an earlier start.
    list[join(dir, "sessions")] = closed(true);
    const calls: AclCalls = {
      user: () => ME, kept: () => true, own: () => {}, make: () => () => {},
      read: (p) => list[p] ?? open(!/\.[a-z]+$/.test(p)),
      write: (p) => void (list[p] = closed(!/\.[a-z]+$/.test(p))),
    };
    try {
      const warnings = await new AclGuard(async () => calls, join).closeHome(dir, "C:\\Users\\me");
      expect(list[dir]).toBeUndefined();
      expect(list[join(dir, "images")]).toBeUndefined();
      expect(list[join(dir, "images/photo.png")]).toBeUndefined();
      expect(warnings.some((w) => w.startsWith(join(dir, "images")) && w.includes("was there before"))).toBe(true);
      // The app's own, kept from before and made now.
      for (const p of ["sessions/a.json", "secrets.json", "designs"]) expect([p, list[join(dir, p)] !== undefined]).toEqual([p, true]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a key file with another name elsewhere is told about, not changed", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "acl-")));
    const file = join(dir, "secrets.json");
    writeFileSync(file, "");
    linkSync(file, join(dir, "theirs"));
    const written: string[] = [];
    const calls: AclCalls = { user: () => ME, kept: () => true, own: () => {}, make: () => () => {}, read: () => `O:${ME}D:P(A;;FA;;;${ME})(A;;FR;;;WD)`, write: (p) => void written.push(p) };
    try {
      expect(await new AclGuard(async () => calls, join).closeFile(file, lstatSync(file))).toContain("another name elsewhere");
      expect(written).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a drive without labels is told once, not for every file", async () => {
    expect((await walk([], false)).warnings.filter((w) => w.includes("sandboxed"))).toHaveLength(2);
  });
});
