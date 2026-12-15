// Windows paths (WIN-246) against a made-up disk, so they run on any system.
import { describe, expect, test } from "bun:test";
import { fakeDisk } from "./windows-fake-disk.ts";
import { windowsPathRules } from "./windows-paths.ts";

const ROOT = "C:\\Users\\me\\Мой проект";
const DISK = [`${ROOT}\\src\\App.ts`, `${ROOT}\\.git\\config`, "C:\\Users\\me\\Мой проект 2\\a.ts", "C:\\Users\\me\\.ssh\\id", "D:\\other\\b.ts", "C:\\Windows\\System32"];
const LINKS = {
  [`${ROOT}\\out`]: "D:\\other",
  [`${ROOT}\\in`]: `${ROOT}\\src`,
  [`${ROOT}\\dead`]: "D:\\gone",
  [`${ROOT}\\hooks`]: `${ROOT}\\.git`,
  [`${ROOT}\\loop`]: `${ROOT}\\loop`,
  // The short name of a folder, as the disk answers it.
  "C:\\Users\\me\\МОЙПРО~1": ROOT,
};
const rules = windowsPathRules(fakeDisk(DISK, LINKS, [`${ROOT}\\closed`]));

describe("resolve", () => {
  test.each([
    ["src/App.ts", `${ROOT}\\src\\App.ts`],
    ["src\\..\\a.ts", `${ROOT}\\a.ts`],
    ["./a.ts", `${ROOT}\\a.ts`],
    ["c:/x/y", "C:\\x\\y"],
    ["/c/x/y", "C:\\x\\y"],
    ["/c", "C:\\"],
    ["C:", "C:\\"],
    ["\\\\?\\C:\\x", "C:\\x"],
    ["\\\\?\\UNC\\srv\\share\\x", "\\\\srv\\share\\x"],
    ["//srv/share/x", "\\\\srv\\share\\x"],
    ["/xy", "C:\\xy"],
    ["/cc/x", "C:\\cc\\x"],
  ])("%s", (path, full) => expect(rules.resolve(ROOT, path)).toBe(full));

  test("from a drive's root and from a share", () => {
    expect(rules.resolve("D:\\", "a.ts")).toBe("D:\\a.ts");
    expect(rules.resolve("\\\\srv\\share\\p", "a.ts")).toBe("\\\\srv\\share\\p\\a.ts");
    expect(rules.resolve("\\\\srv\\share\\p", "\\a.ts")).toBe("\\\\srv\\share\\a.ts");
  });
});

describe("unusable", () => {
  test.each([
    "NUL", "src/nul.txt", "CON", "com1", "LPT9.log", "COM\u00b9", "aux .txt", "a.txt:stream", "a.txt::$DATA", "a.txt.", "a.txt ", "dir./a.txt", "dir /a.txt",
    "C:a.txt", "\\\\.\\PhysicalDrive0", "\\\\.\\pipe\\x", "\\\\?\\GLOBALROOT\\Device\\x", "\\\\?\\Volume{1}\\x", "a?b", "a*b", "a|b", "a\u0001b", `${"x".repeat(256)}.ts`,
  ])("%j", (path) => expect(rules.unusable(rules.resolve(ROOT, path))).toBeString());

  test.each(["a.txt", ".gitignore", "console.ts", "nullable.ts", "com10", "a b/c d.ts", "..foo", "C:\\x", "\\\\srv\\share\\x", `${"long/".repeat(80)}a.ts`])("fine: %s", (path) =>
    expect(rules.unusable(rules.resolve(ROOT, path))).toBeNull());
});

describe("outside", () => {
  const outside = (path: string, root = ROOT) => rules.outside(path, ROOT, root);

  test.each(["src/App.ts", "SRC\\app.TS", "new/deep/file.ts", "/c/users/ME/мой проект/src/App.ts", "\\\\?\\C:\\Users\\me\\Мой проект\\src", "C:/Users/me/МОЙПРО~1/src/App.ts", "in/App.ts", ".", "src/..", "/dev/null"])("inside: %s", async (path) =>
    expect(await outside(path)).toBeNull());

  test.each([
    // Elsewhere.
    "..", "../x", "src/../../x", "D:\\other\\b.ts", "/d/other/b.ts", "C:\\", "C:\\Users\\me\\Мой проект 2\\a.ts", "../Мой проект 2/a.ts",
    // Through a junction or a symlink, to a file there and to one not there yet.
    "out/b.ts", "out/new.ts", "OUT\\new.ts", "dead", "dead/new.ts", "loop/x",
    // `..` after a link: programs do not agree.
    "out/../src/App.ts", "in/../a.ts",
    // Nobody can tell.
    "NUL", "src/CON.txt", "a.txt:s", "src::$INDEX_ALLOCATION", "src./App.ts", "src /App.ts", "App.ts.", "C:src\\App.ts", "\\\\.\\C:\\Users\\me\\Мой проект\\a", "\\\\?\\Volume{1}\\x",
    "closed/a.ts", "/etc/passwd", "\\Users\\me\\Мой проект\\src", "/dev/null/../x",
    // Another computer, this one's own shares too.
    "\\\\srv\\share\\x", "//localhost/c$/Users/me/Мой проект/src/App.ts",
  ])("outside: %s", async (path) => expect(await outside(path)).toBeString());

  test("another computer is not asked about a path on it", async () => {
    const disk = fakeDisk(DISK);
    const r = windowsPathRules(disk);
    expect(await r.outside("\\\\srv\\share\\x", ROOT, ROOT)).toBe("\\\\srv\\share\\x");
    expect(disk.asked).toEqual([]);
  });

  test("a link to another computer is read, not followed", async () => {
    const disk = fakeDisk([...DISK, "\\\\evil\\share\\x"], { [`${ROOT}\\net`]: "\\\\evil\\share", [`${ROOT}\\nt`]: "\\??\\UNC\\evil\\share\\x", [`${ROOT}\\far`]: ".\\net" });
    const r = windowsPathRules(disk);
    for (const p of ["net/x", "nt", "far/x"]) {
      expect(await r.outside(p, ROOT, ROOT)).toBeString();
      expect(await r.gitMetadata(p, ROOT)).toBeString();
      expect(await r.physicalNear(p, ROOT)).toBeNull();
      expect(await r.protectedPlace(p, ROOT, ["C:\\Users\\me\\.ssh"], false)).toBeString();
    }
    expect(disk.asked.filter((p) => /net|nt$|far|evil/.test(p.slice(ROOT.length)) || p.startsWith("\\\\"))).toEqual([]);
  });

  test("a project at a drive's root and on a share", async () => {
    expect(await rules.outside("other/b.ts", "D:\\", "D:\\")).toBeNull();
    expect(await rules.outside("C:\\x", "D:\\", "D:\\")).toBeString();
    const share = windowsPathRules(fakeDisk(["\\\\srv\\share\\p\\a.ts"]));
    expect(await share.outside("a.ts", "\\\\srv\\share\\p", "\\\\srv\\share\\p")).toBeNull();
    expect(await share.outside("\\\\srv\\other\\a.ts", "\\\\srv\\share\\p", "\\\\srv\\share\\p")).toBeString();
  });

  test("folders that tell the case apart stay two", async () => {
    // The disk answers a name of its own spelling for each.
    const r = windowsPathRules({ ...fakeDisk([]), realpath: async (p) => p });
    expect(await r.outside("C:\\p\\A\\x", "C:\\p\\a", "C:\\p\\a")).toBeString();
  });
});

test("git metadata by any name", async () => {
  for (const p of [".git/config", ".GIT\\hooks\\x", "GIT~1/config", "hooks/config", "src/.git", ".git./config", ".git::$INDEX_ALLOCATION/config"]) expect(await rules.gitMetadata(p, ROOT)).toBeString();
  for (const p of ["src/App.ts", ".gitignore", "src/git/x"]) expect(await rules.gitMetadata(p, ROOT)).toBeNull();
});

test("protected places", async () => {
  const ssh = ["C:\\Users\\me\\.ssh"];
  for (const p of ["C:\\Users\\me\\.ssh\\id", "/c/users/me/.SSH/new", "C:\\Users\\me\\.ssh.\\id", "C:\\Users\\me\\.ssh\\id:s", "\\\\localhost\\c$\\Users\\me\\.ssh\\id"]) expect(await rules.protectedPlace(p, ROOT, ssh, false)).toBeString();
  expect(await rules.protectedPlace("C:\\Users\\me\\.sshx\\id", ROOT, ssh, false)).toBeNull();
  expect(await rules.protectedPlace("C:\\Users\\me", ROOT, ssh, false)).toBeNull();
  expect(await rules.protectedPlace("C:\\Users\\me", ROOT, ssh, true)).toBeString();
});

test("one folder, one key", async () => {
  expect(new Set(["C:\\A\\b", "c:/a/B/", "/c/a/b", "\\\\?\\C:\\a\\b\\"].map((p) => rules.key(p))).size).toBe(1);
  expect(rules.trim("C:\\")).toBe("C:\\");
  expect(rules.trim("c:/a/")).toBe("C:\\a");
  expect(rules.insideAsWritten("C:\\A\\b", "c:\\a")).toBe(true);
  expect(rules.inside("C:\\A\\b", "C:\\a")).toBe(false);
  expect(rules.inside("C:\\a\\b", "c:/a/")).toBe(true);
  expect(rules.inside("C:\\ab", "C:\\a")).toBe(false);
  expect(rules.inside("C:\\x", "C:\\")).toBe(true);
  expect(await rules.canonical("c:/users/ME/мой ПРОЕКТ/")).toBe(ROOT);
  // Not there: as the text tells.
  expect(await rules.canonical("e:/Gone/")).toBe("E:\\Gone");
});

test("a mapped drive keeps its letter", async () => {
  const r = windowsPathRules(fakeDisk(["\\\\srv\\share\\p"], { "Z:\\p": "\\\\srv\\share\\p" }));
  expect(await r.canonical("z:\\p")).toBe("Z:\\p");
});

test("names for new files", () => {
  expect(rules.fileName('a:b"c?.png')).toBe("a_b_c_.png");
  expect(rules.fileName("nul.png")).toBe("_nul.png");
  expect(rules.fileName("a. ")).toBe("a");
  expect(rules.slashes("a\\b")).toBe("a/b");
});
