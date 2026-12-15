// Globs in the permission check (WIN-254): the folders and files looked at are the ones bash walks, also in folders
// named like a glob (`[id]`, `[...slug]`, `(group)`), in any quoting.
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { globPart, plainLists } from "../platform/glob.ts";
import { posixCommands } from "../platform/posix-commands.ts";
import { posixPaths } from "../platform/posix-paths.ts";
import { windowsCommandRules } from "../platform/windows-commands.ts";
import { fakeDisk } from "../platform/windows-fake-disk.ts";
import { windowsPathRules } from "../platform/windows-paths.ts";
import { decide } from "./policy.ts";
import { PermissionRules } from "./store.ts";

const posix = process.platform !== "win32";
const HOME = realpathSync(mkdtempSync(join(tmpdir(), "globs-")));
const ROOT = join(HOME, "proj");
if (posix) {
  for (const f of ["other/secret.txt", "other/sub/secret.txt", "proj/.git/config", "proj/.gitignore", "proj/package.json", "proj/app/page.tsx", "proj/app/[id]/page.tsx", "proj/app/[id]/in/page.tsx", "proj/app/[...slug]/page.tsx", "proj/app/(group)/page.tsx", "proj/app/a*b/page.tsx", "proj/app/q?/page.tsx", "proj/app/x-y/page.tsx", "proj/app/\u00fcb/page.tsx"]) {
    mkdirSync(dirname(join(HOME, f)), { recursive: true });
    writeFileSync(join(HOME, f), "x");
  }
  for (const link of ["[id]/lnk", "[...slug]/lnk", "(group)/lnk", "a*b/lnk", "q?/lnk", "x-y/l*k", "\u00fcb/lnk"]) symlinkSync(join(HOME, "other"), join(ROOT, "app", link));
}
afterAll(() => rmSync(HOME, { recursive: true, force: true }));

const verdict = async (text: string) => {
  const d = await decide({ mode: "auto", tool: "bash", args: { command: text }, cwd: ROOT, scope: ROOT, project: "p", system: { paths: posixPaths, commands: posixCommands } }, new PermissionRules(), HOME);
  return d.allow ? "runs" : d.dangerous ? "red" : "asks";
};

describe.skipIf(!posix)("a link out of the project is found where bash finds it", () => {
  test.each([
    // The folder's name quoted in every way.
    "app/'[id]'/*/secret.txt", 'app/"[id]"/*/secret.txt', "app/\\[id\\]/*/secret.txt", "app/\\[id]/*/secret.txt", "app/$'[id]'/*/secret.txt", "'app/[id]'/l*", "app/'[...slug]'/*/secret.txt", "app/'(group)'/*/secret.txt", "app/\\(group\\)/*/secret.txt", "app/'a*b'/*/secret.txt", "app/a\\*b/*/secret.txt", "app/'q?'/*/secret.txt", "app/q\\?/*/secret.txt",
    // A quoted part after the first glob, a part quoted by halves.
    "*/'[id]'/lnk/secret.txt", "*/'[id]'/*/secret.txt", "a*/'a*b'/lnk/secret.txt", "app/'['*/lnk/secret.txt", "app/a'*'?/lnk/secret.txt",
    // Nothing matches: bash takes the word as it is.
    "app/[id]/lnk/secret.txt", "app/[...slug]/lnk/sub/secret.txt", "app/q[?]x/../../../other/secret.txt",
    // A name without a glob is the disk's to find, in any case; `..` is a part too.
    ...(existsSync(join(ROOT, "APP")) ? ["*/'[ID]'/LNK/secret.txt", "app/*/LNK/secret.txt"] : []), "app/*/lnk/../proj/../other/secret.txt", "app/[!a]*/.*/'[id]'/lnk/secret.txt",
    // Quoted signs inside a list, a list that starts with `]`, a letter of two bytes.
    "app/x[a'-'z]y/l*k/secret.txt", "app/x-y/['^'l]*/secret.txt", "app/x-y/['!'l]*/secret.txt", "app/x-y/[!]x]*/secret.txt", "app/??b/lnk/secret.txt",
  ])("%s", async (word) => {
    // First that the place is really outside for bash: it only prints the names.
    const names = Bun.spawnSync(["/bin/bash", "-c", `printf '%s\\n' ${word}`], { cwd: ROOT, env: { LC_ALL: "C" } }).stdout.toString().trimEnd().split("\n");
    expect((await Promise.all(names.map((name) => posixPaths.outside(name, ROOT, ROOT)))).some(Boolean)).toBe(true);
    for (const text of [`cat ${word}`, `cat < ${word}`, `echo x > ${word}`, `ls -d ${word}`]) expect([text, await verdict(text)]).not.toEqual([text, "runs"]);
  });

  test("a folder of `cd` named like a glob", async () => {
    for (const text of ["cd 'app/[id]' && cat */secret.txt", "cd app/\\[id\\] && cat l*/secret.txt", "cd 'app/[id]/lnk' && ls", "cd 'app/[id]' && cat ../'[...slug]'/*/secret.txt", "cd app && cat '(group)'/*/secret.txt"]) expect([text, await verdict(text)]).toEqual([text, "red"]);
  });

  test("`.*` finds `.` and `..`, also for a program that walks folders", async () => {
    expect(await verdict("grep -r x app/'[id]'/*/.*")).toBe("red");
    expect(await verdict("grep -r x app/*/*/.*")).toBe("red");
  });

  test("a slash at the end finds folders only", async () => {
    symlinkSync(join(HOME, "other", "secret.txt"), join(ROOT, "app", "in"));
    expect(await verdict("ls app/i*")).toBe("red");
    expect(await verdict("ls app/i*/")).toBe("runs");
    rmSync(join(ROOT, "app", "in"));
    expect(await verdict("ls app/'[id]'/*/")).toBe("red");
  });

  test("git metadata behind a glob", async () => {
    for (const text of ["echo x > .gi*/config", "echo x > .gi*/conf*", "echo x > .[g]it/config", "cat .gi*/config", "cat .gi*"]) expect([text, await verdict(text)]).toEqual([text, "red"]);
  });
});

describe.skipIf(!posix)("plain work in such folders stays quiet", () => {
  test.each([
    "ls app/'[id]'", "ls app/'[id]'/*.tsx", 'cat "app/[id]"/*.tsx', "cat app/\\[id\\]/*.tsx", "cat app/[id]/page.tsx", "cat app/[id]/*.tsx", "ls app/[id]/in", "ls app/[id]/in/*", "cat app/*/page.tsx", "wc -l app/*/*.tsx", "cat 'app/[...slug]'/*.tsx", "cat app/[...slug]/page.tsx", "cat app/\\(group\\)/*.tsx", "cat 'app/(group)'/p*", "cat app/'a*b'/*.tsx",
    "echo x > 'app/[id]/new.tsx'", "echo x > app/[id]/new.tsx", "echo x >> app/'[id]'/page.tsx", "cat < app/\\[id\\]/page.tsx", "cd 'app/[id]' && ls", "cd 'app/[id]' && cat *.tsx", "cd app/\\(group\\) && cat ../\\[id\\]/page.tsx", "cd 'app/[...slug]' && ls *.tsx",
    "grep -n x app/'[id]'/*.tsx", "rg x 'app/[id]'", "git diff -- 'app/[id]/page.tsx'", "git diff -- app/'[id]'/*.tsx", "ls *", "ls -d .*", "ls -d .g*", "cat .gitig*", "cat .git[i]gnore", "ls nosuch/*", "ls *.nosuch",
  ])("%s", async (text) => expect(await verdict(text)).toBe("runs"));
});

describe("the same in Git Bash", () => {
  const home = "C:\\Users\\me";
  const root = `${home}\\proj`;
  const disk = fakeDisk([`${root}\\app\\[id]\\page.tsx`, `${root}\\app\\(group)\\page.tsx`, `${root}\\app\\i\\page.tsx`, "D:\\data\\x.txt"], { [`${root}\\app\\[id]\\lnk`]: "D:\\data", [`${root}\\app\\(group)\\lnk`]: "D:\\data" });
  const paths = windowsPathRules(disk);
  const commands = windowsCommandRules(paths, disk, { SystemRoot: "C:\\WINDOWS", ProgramFiles: "C:\\Program Files", PATH: "" });
  const runs = async (text: string) => (await decide({ mode: "auto", tool: "bash", args: { command: text }, cwd: root, scope: root, project: "p", system: { paths, commands } }, new PermissionRules(), home)).allow;
  test.each(["cat app/'[id]'/*/x.txt", 'cat "app\\[id]"/*/x.txt', "cat app/\\[id\\]/*/x.txt", "cat */'[id]'/*/x.txt", "cat */'[id]'/lnk/x.txt", "cat app/[id]/lnk/x.txt", "cat 'app/(group)'/*/x.txt", "echo x > app/[id]/lnk/new", "cd 'app/[id]' && cat */x.txt"])("asks: %s", async (text) => expect(await runs(text)).toBe(false));
  test.each(["cat app/'[id]'/*.tsx", "cat 'app/[id]/page.tsx'", "cat app/[id]/page.tsx", "cat app/*/page.tsx", "cat */'[id]'/*.tsx", "ls app/\\(group\\)/*.tsx", "echo x > app/[id]/new.tsx", "ls *.nosuch"])("runs: %s", async (text) => expect(await runs(text)).toBe(true));
});

test("a name and a part of a glob", () => {
  for (const [part, name, fits] of [["a*", "abc", true], ["a?", "abc", false], ["[!a]b", "ab", false], ["[a-c]b", "bb", true], ["*.ts", "a.tsx", false], ["?", "\u{1f600}", true], ["????", "\u{1f600}", true], ["???", "\ue100", true], ["a+b", "a+b", true], ["a+b", "aab", false]] as const) expect([part, name, globPart(part, name)]).toEqual([part, name, fits]);
  // Many stars are no endless search.
  const start = performance.now();
  expect(globPart(`${"*a".repeat(40)}b`, "a".repeat(250))).toBe(false);
  expect(performance.now() - start).toBeLessThan(1000);
  expect(["[a]", "[!a]", "a*", "[!a-z][b]"].every(plainLists)).toBe(true);
  expect(["[", "[]a]", "[!]a]", "[^]a]", "[[:alnum:]]", "[a/b]"].some(plainLists)).toBe(false);
});
