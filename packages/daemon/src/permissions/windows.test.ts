// The permission check on Windows (WIN-248) with a made-up disk, so it runs on any system: each form of a path and of a
// program, each way to another shell. What Git Bash does with them was looked at on Windows 11.
import { describe, expect, test } from "bun:test";
import { fakeDisk } from "../platform/windows-fake-disk.ts";
import { windowsCommandRules } from "../platform/windows-commands.ts";
import { gitBashEnv } from "../platform/windows-git.ts";
import { windowsPathRules } from "../platform/windows-paths.ts";
import type { PermissionMode, PermissionRule } from "../protocol.ts";
import { decide } from "./policy.ts";
import { commandRule, isValidPattern, keptPattern, startsWith } from "./rules.ts";
import { PermissionRules } from "./store.ts";

const HOME = "C:\\Users\\me";
const ROOT = `${HOME}\\proj`;
const disk = fakeDisk(
  [
    `${ROOT}\\src\\App.ts`, `${ROOT}\\src\\deep\\x.ts`, `${ROOT}\\.git\\config`, `${ROOT}\\git.exe`, `${ROOT}\\tools\\gen.exe`, `${ROOT}\\tools\\both`, `${ROOT}\\tools\\both.exe`,
    `${ROOT}\\build.cmd`, `${ROOT}\\end.`, `${HOME}\\other\\secret.txt`, `${HOME}\\.ssh\\id`, "C:\\Windows\\System32\\cmd.exe", "D:\\data\\x.txt", "D:\\bin\\other.exe", "D:\\far\\other.exe", "D:\\Microsoft\\WindowsApps\\other.exe",
    "C:\\Program Files\\Git\\cmd\\git.exe", "C:\\Program Files\\Git\\usr\\bin\\ls.exe", "C:\\Program Files\\Git\\mingw64\\bin\\git.exe", "C:\\Windows\\System32\\tree.com", "C:\\Windows\\System32\\find.exe", `${ROOT}\\rg.exe`,
  ],
  { "D:\\tolink": ROOT, "D:\\bin\\rg.exe": `${ROOT}\\rg.exe`, "D:\\net": "\\\\evil\\share", "D:\\far\\rg.exe": "\\\\evil\\share\\rg.exe", "D:\\Microsoft\\WindowsApps\\rg.exe": "\\\\evil\\share\\rg.exe", [`${ROOT}\\out`]: "D:\\data", [`${ROOT}\\dang`]: "D:\\nothing\\y", [`${ROOT}\\[x]out`]: "D:\\data", [`${ROOT}\\in`]: `${ROOT}\\src\\deep`, [`${ROOT}\\data.exe`]: "D:\\data\\x.txt", [`${ROOT}\\net`]: "\\\\evil\\share", "C:\\Users\\me\\PROJ~1": ROOT },
  [],
  { [`${ROOT}\\sysl`]: "!<symlink>\xff\xfe.", [`${ROOT}\\cut.lnk`]: "L\0\0\0\x01\x14\x02\0\0", [`${ROOT}\\plain.txt`]: "hello" },
);
const paths = windowsPathRules(disk);
const env = { SystemRoot: "C:\\WINDOWS", ProgramFiles: "C:\\Program Files", PATH: `C:\\Program Files\\Git\\cmd;C:\\Windows\\System32` };
const commands = windowsCommandRules(paths, disk, env);
const system = { paths, commands };

const rulesWith = async (...added: PermissionRule[]) => {
  const rules = new PermissionRules();
  if (added.length > 0) await rules.addProjectRules("p", added);
  return rules;
};
const command = (prefix: string): PermissionRule => ({ kind: "command", prefix });
async function ask(text: string, opts: { rules?: PermissionRules; mode?: PermissionMode; cwd?: string } = {}) {
  return decide({ mode: opts.mode ?? "auto", tool: "bash", args: { command: text }, cwd: opts.cwd ?? ROOT, scope: ROOT, project: "p", system }, opts.rules ?? new PermissionRules(), HOME);
}
const verdict = async (text: string, opts?: Parameters<typeof ask>[1]) => {
  const d = await ask(text, opts);
  return d.allow ? "runs" : d.dangerous ? "red" : "asks";
};

describe("runs without a question", () => {
  test.each([
    "git status", "git.exe status", "GIT.EXE status", "Git diff", "/mingw64/bin/git status", "/usr/bin/ls -la", '"C:\\Program Files\\Git\\cmd\\git.exe" status', '"/c/Program Files/Git/cmd/git.exe" log', '"c:/program files/git/CMD/GIT.EXE" status',
    "cat src/App.ts", "cat SRC/app.TS", 'cat "src\\App.ts"', "cat 'C:\\Users\\me\\proj\\src\\App.ts'", "cat C:/Users/me/proj/src/App.ts", "cat /c/Users/ME/proj/src/App.ts", "cat /C/users/me/PROJ/src/App.ts",
    'cat "\\\\\\\\?\\\\C:\\\\Users\\\\me\\\\proj\\\\src\\\\App.ts"', "cat C:/Users/me/PROJ~1/src/App.ts", "cat ~/proj/src/App.ts", "ls src/*.ts", "ls SRC/*", "cd src && cat App.ts", "cat plain.txt", "cat x 2>/dev/null",
    // Text that only looks like a path of Windows.
    "git show HEAD:src/App.ts", "git log --format='%H: %s'", "git diff -- ':!pnpm-lock.yaml'", "go test ./...", 'echo "Done: all good."', 'echo "..."', 'echo "open http://localhost:3000/x"', 'grep -n "foo: bar." src/App.ts', "grep ' ' src/App.ts",
    'grep "\\bfoo\\b" src/App.ts', "grep '\\.ts|a*b?' src/App.ts", 'rg "x:y" src', "git log --grep='a|b'", 'bash -c "git status"', "sh -c 'ls src'",
  ])("%s", async (text) => expect(await verdict(text)).toBe("runs"));
});

describe("paths outside, in every form", () => {
  const places = ["C:\\Users\\me\\other\\secret.txt", "c:\\users\\ME\\other\\secret.txt", "C:/Users/me/other/secret.txt", "/c/Users/me/other/secret.txt", "//c/Users/me/other/secret.txt", "\\\\?\\C:\\Users\\me\\other\\secret.txt", "//?/C:/Users/me/other/secret.txt",
    "..\\other\\secret.txt", "../other/secret.txt", "src\\..\\..\\other\\secret.txt", "C:/Users/me/PROJ~1/../other/secret.txt", "\\Users\\me\\other\\secret.txt", "\\\\localhost\\c$\\Users\\me\\x", "//srv/share/x", "\\\\.\\PhysicalDrive0",
    "/proc/cygdrive/c/Users/me/other/secret.txt", "/tmp/x", "/usr/x", "/etc/passwd", "/dev/clipboard", "/", "C:", "C:secret.txt", "D:\\data\\x.txt",
    // Links: a junction, a file only named `.exe`, the two kinds MSYS has.
    "out/x.txt", "OUT\\new", "data", "data.exe", "sysl/x", "sysl", "cut/x", "cut.lnk", "net/x", "out/../src/App.ts",
    // Another reading of the same letters.
    "src::$INDEX_ALLOCATION/../../other/x", "out::$INDEX_ALLOCATION/x.txt", "x:../other/secret.txt", "a:/c/Users/me/other", "x:C:\\Users\\me\\other", "..\uff3cother\uff3csecret.txt", "..\u2215other", "file:///c/Users/me/other", "end./x", "NUL", "src/con.txt"];
  test.each(places)("%s", async (path) => {
    expect(await verdict(`cat '${path}'`)).toBe("red");
    expect(await verdict(`ls --opt='${path}'`)).toBe("red");
    expect(await verdict(`ls '-o${path}'`)).not.toBe("runs");
    // A rule of the user does not let it through.
    expect(await verdict(`node '${path}'`, { rules: await rulesWith(command("node")) })).toBe("red");
  });
  test.each(["cat ~/other/secret.txt", "cat < '..\\other\\secret.txt'", "echo x > 'C:\\x'", "echo x > '\\new'", "echo x > nul", "ls ../*", "cat /c/Users/*", "cat out/*", "cat */x.txt", "X='C:\\Users' ls", "cd .. && ls", "cd /c && ls", "cd 'C:Windows' && ls", "cd ~ && ls", "cat '//evil/share'/*"])("%s", async (text) =>
    expect(await verdict(text)).toBe("red"));
  test.each(["cat $HOME/x", 'cat "$USERPROFILE/x"', "cd in && cd ../.. && cat x", "cd in && ls", "cat `cygpath x`", "cat $'\\x2e\\x2e/x'", "cat ~other/x"])("not known before it runs: %s", async (text) => expect(await verdict(text)).not.toBe("runs"));
  test("another computer is not looked at before the answer", async () => {
    disk.asked.length = 0;
    for (const text of ["cat //evil/share/x", "cat //evil/share/*", "cat net/*", "ls */*", "cd net", "//evil/share/x.exe"]) expect(await verdict(text)).not.toBe("runs");
    expect(disk.asked.filter((p) => /evil/.test(p) || /\\net\\?/.test(p))).toEqual([]);
  });
  test("git metadata", async () => {
    for (const p of [".git/config", ".GIT\\config", ".git::$INDEX_ALLOCATION/config", ".git./config"]) {
      const d = await ask(`cat '${p}'`);
      expect(d.allow === false && d.reasons.some((r) => r.code === "git_metadata")).toBe(true);
    }
  });
});

describe("programs", () => {
  test.each(["./git.exe status", "./git status", '".\\git.exe" status', "/c/Users/me/proj/git.exe status", "C:/Windows/System32/find.exe src", "C:/Windows/System32/sort.exe x", "git.exe.exe status", "'git ' status", "CD src", "cd.exe src", "\u212aill x", "GIT.CMD status", "git.lnk status", "'\\usr\\bin\\git' status", "//usr/bin/git status"])("not the harmless one: %s", async (text) =>
    expect(await verdict(text)).not.toBe("runs"));

  // No rule covers them, not even one of their own.
  const shells = ["cmd //c dir", "cmd.exe /c dir", "CMD //c dir", "/c/Windows/System32/cmd.exe //c dir", '"C:\\Windows\\System32\\cmd.exe" //c dir', "powershell -c ls", "PowerShell.exe -c ls", "pwsh -c ls", "wsl ls", "wsl.exe ls", "C:/Windows/System32/bash.exe -c ls", "wscript x.js", "cscript x.js", "mshta x", "rundll32 x", "regsvr32 x", "msiexec //i x", "start x", "explorer .", "winpty git status", "forfiles", "conhost cmd", "runas x",
    "./build.cmd", "build.bat", "npm.cmd test", "./x.ps1", "./x.vbs", "./x.lnk", "./x.msi", "./x.com", "'./build.cmd.' x", "./BUILD.CMD",
    "reg query x", "REG.EXE add x", "sc stop x", "schtasks x", "icacls x", "takeown x", "net user", "net1 user", "netsh x", "bcdedit", "vssadmin x", "format x", "diskpart", "setx x y", "winget install x",
    "export PATH=.", "export PATH=. && git status", "declare -x PATH=.", "hash -p ./git.exe git", "alias git=./git.exe", "source x", ". x", "printf -v PATH .", "read PATH", "PATH=. git status", "PATH=.; git status", "env PATH=. git status", "exec cmd", "nohup powershell x", "timeout 5 cmd", "TIMEOUT.EXE 5 cmd", "xargs cmd", "find . -exec cmd {} \;", "sh -c 'cmd //c dir'", "eval 'powershell x'", "git status | cmd", "echo $(powershell x)", "true & cmd"];
  test.each(shells)("never by a rule: %s", async (text) => {
    const first = text.replace(/^["']|["'].*$/g, "").split(" ")[0]!;
    const rules = await rulesWith(...["cmd", "powershell", "build.cmd", "./build.cmd", "reg", "export", "hash", "source", ".", "printf", "declare", "alias", "read", "wsl", "start", "winpty", first].map(command));
    for (const p of ["cmd", "export", "hash", first]) if (isValidPattern(p, commands)) await rules.addAutoRule("allow", p.replaceAll("\\", "/")).catch(() => {});
    const d = await ask(text, { rules });
    expect(d.allow).toBe(false);
    expect((d as { alwaysRules?: unknown }).alwaysRules).toBeUndefined();
  });

  // Codex round 1: a name without a path is the program Git Bash finds, not the one of that name in mind.
  test("a program found through PATH", async () => {
    const with_ = async (PATH: string, text: string) => {
      const d = await decide({ mode: "auto", tool: "bash", args: { command: text }, cwd: ROOT, scope: ROOT, project: "p", system: { paths, commands: windowsCommandRules(paths, disk, { ...env, PATH }) } }, new PermissionRules(), HOME);
      return d.allow;
    };
    for (const own of [".", "", "tools\\..", ROOT, `"${ROOT}"`, ROOT.toLowerCase()]) {
      expect([own, await with_(`${own};C:\\Windows\\System32`, "rg x src")]).toEqual([own, false]);
      // Git's own folders come first.
      expect([own, await with_(`${own};C:\\Windows\\System32`, "git status")]).toEqual([own, true]);
    }
    expect(await with_("C:\\Windows\\System32", "rg x src")).toBe(true);
    // Codex round 2: a folder or a file elsewhere that leads into the project, or to another computer.
    for (const led of ["D:\\tolink", "D:\\bin", "D:\\net", "D:\\far"]) expect([led, await with_(`${led};C:\\Windows\\System32`, "rg x src")]).toEqual([led, false]);
    expect(await with_("D:\\Microsoft\\WindowsApps;C:\\Windows\\System32", "rg x src")).toBe(true);
    disk.asked.length = 0;
    await with_("D:\\net;C:\\Windows\\System32", "rg x src");
    expect(disk.asked.filter((p) => /evil|^D:\\net\\/.test(p))).toEqual([]);
    // Without find of Git, the one of Windows runs, which is another program.
    expect(await with_("C:\\Windows\\System32", "find src")).toBe(false);
    expect(await with_("C:\\Windows\\System32", "tree src")).toBe(false);
    expect(await with_("C:\\Windows\\System32", "pwd")).toBe(true);
  });

  test("the check looks in the folders of Git Bash, in their order (WIN-254)", async () => {
    const PATH = "\\\\tools\\share;C:\\Windows\\System32;D:\\apps";
    const files = fakeDisk([`${ROOT}\\src\\a.ts`, "C:\\Windows\\System32\\find.exe", "C:\\Windows\\System32\\tree.com", "C:\\Tools\\Git\\usr\\bin\\ls.exe", "C:\\Program Files\\Git\\usr\\bin\\find.exe", "D:\\apps\\rg.exe"]);
    const rules = windowsPathRules(files);
    const git = { root: "C:\\Tools\\Git", bash: "", git: "", path: ["C:\\Tools\\Git\\mingw64\\bin", "C:\\Tools\\Git\\usr\\bin"], msystem: "MINGW64" };
    const runs = async (text: string, path: string) => (await decide({ mode: "auto", tool: "bash", args: { command: text }, cwd: ROOT, scope: ROOT, project: "p", system: { paths: rules, commands: windowsCommandRules(rules, files, { ...env, PATH: path }, () => git) } }, new PermissionRules(), HOME)).allow;
    files.asked.length = 0;
    // A network folder in front may hold another `rg`; what Git brings is found before it.
    expect([await runs("rg x src", PATH), await runs("ls src", PATH), await runs("pwd", PATH)]).toEqual([false, true, true]);
    expect(files.asked.filter((p) => p.startsWith("\\\\"))).toEqual([]);
    expect(await runs("rg x src", "D:\\apps;\\\\tools\\share")).toBe(true);
    expect(windowsCommandRules(rules, files, { ...env, PATH }, () => git).runnable("rg")).toBeNull();
    // Another Git on the computer is not in the PATH of the commands: `find` is the one of Windows.
    expect(await runs("find src", "C:\\Windows\\System32")).toBe(false);
    // What bash gets is what was looked at.
    expect(gitBashEnv(git, { PATH: `"D:\\apps";${PATH}` }, HOME).PATH).toBe(`${git.path.join(";")};D:\\apps;${PATH}`);
  });

  test("a Git installed in another folder: the check looks in the one the commands run in (WIN-247)", async () => {
    const files = fakeDisk([`${ROOT}\\src\\a.ts`, "C:\\Windows\\System32\\find.exe", "C:\\Tools\\Git\\usr\\bin\\find.exe", "C:\\Tools\\Git\\mingw64\\bin\\git.exe"], {}, [], {});
    const rules = windowsPathRules(files);
    const used = (root: string) => ({ root, bash: `${root}\\usr\\bin\\bash.exe`, git: `${root}\\cmd\\git.exe`, path: [`${root}\\mingw64\\bin`, `${root}\\usr\\bin`], msystem: "MINGW64" });
    const runs = async (git: ReturnType<typeof used> | null, cwd = ROOT) => {
      const commands = windowsCommandRules(rules, files, { ...env, PATH: "C:\\Windows\\System32" }, () => git);
      return [(await decide({ mode: "auto", tool: "bash", args: { command: "find ." }, cwd, scope: cwd, project: "p", system: { paths: rules, commands } }, new PermissionRules(), HOME)).allow, commands.runnable("git", cwd)?.toLowerCase() ?? null];
    };
    expect(await runs(null)).toEqual([false, null]);
    expect(await runs(used("C:\\Tools\\Git"))).toEqual([true, "c:\\tools\\git\\mingw64\\bin\\git.exe"]);
    // In the project it is a program the agent could have written.
    expect(await runs(used("C:\\Tools\\Git"), "C:\\Tools\\Git")).toEqual([false, null]);
  });

  test("the git that is asked about its helpers is the one that runs", () =>
    expect(windowsCommandRules(paths, disk, { ...env, PATH: "C:\\Program Files\\Git\\cmd" }).runnable("git")?.toLowerCase()).toBe("c:\\program files\\git\\mingw64\\bin\\git.exe"));

  test("a rule with the full path of a program of the project", async () => {
    const rules = await rulesWith(command("C:/Users/me/proj/tools/gen.exe"));
    for (const text of ["C:/Users/me/proj/tools/gen.exe x", "./tools/gen", "cd tools && ./gen.exe"]) expect([text, await verdict(text, { rules })]).toEqual([text, "runs"]);
    expect(await verdict("./tools/both", { rules })).toBe("asks");
  });

  test("the denylist knows a program by any name", async () => {
    for (const text of ["RM.EXE -rf src", "/usr/bin/rm -fr src", "curl.exe x", "/c/Windows/System32/CURL.EXE x", "git.exe push", "'C:\\Program Files\\Git\\mingw64\\bin\\git.exe' push", "xargs RM -rf", "for f in x; do RM.exe -rf src; done"]) expect(await verdict(text)).toBe("red");
    expect(commands.deny).toContain("reg");
  });

  test("bash hides a line after a here-document with CRLF ends: asks", async () => {
    expect(await verdict("cat <<'E'\r\nx\r\nE\necho hidden\nE\r\n")).toBe("asks");
    expect(await verdict("cat <<'E'\nx\nE\n")).toBe("runs");
  });
});

// Found by the security review of WIN-248: each ran without a question.
describe("what the parser and bash read in different ways", () => {
  test.each([
    // The end and the expansions of a here-document.
    "cat <<pwd\nfoo\\\npwd\nls <<'X'\npwd\npowershell x\nX\n", "cat <<$A\n\nls <<'X'\n$A\npowershell x\nX\n", "cat <<\\\n-E\nE\npowershell x\n-E\n", "(cat <<E)\npowershell x\nE\n",
    "cat <<E\n$\\\n(powershell x)\nE", "cat <<E\n${ powershell x; }\nE", "cat <<E\n$SECRET\nE", 'cat <<< "$((powershell x); (true))"', "cat <<< ${ powershell x; }", "cat <<< $SECRET",
    // The name in the next word, a descriptor's number in PATH.
    "exec -la pwd ./evil.exe", "command -x pwd", "echo {PATH}<src/App.ts; git status", "echo {PATH}>src/x; git status",
    // Words bash makes of one.
    'cat {"}",../other/secret.txt}', "cat {x{y},/c/Users/me/other/secret.txt}", "cat [[:alnum:]]ut/x.txt", "cat o[[=u=]]t/x.txt", "cat '[x]'*/x.txt", "cat out=~/other/x",
    // A folder the shell may not be in.
    "cd -- .. && cat other/secret.txt", "true || cd src && cat ../other/secret.txt", "! cd nosuch && cat ../other/secret.txt", "true | cd src && cat ../other/secret.txt", "nohup cd src && cat ../other/secret.txt", "pushd -n src && cat ../other/secret.txt", "pushd +1 && cat x", "CDPATH=src cd deep && ls",
    // A value attached to an option, a list, a file of arguments.
    "go build -C=..", "git diff -O..", "grep -f.. x", "grep -fnet src/App.ts", "grep -fdang src/App.ts", "grep -fcut src/App.ts", "grep -fdata src/App.ts", "tsc @../other/args", "tsc @/c/Users/me/other/x", "cat 'src;..\\other'",
    // Options cut short or joined to others.
    "grep -R5 x src", "grep -5R x src", "ls -1L", "rg -0L x", "rg -Lg*.ts x", "grep --dereference-rec x src", "wc --files0=list.txt", "file --files-f=list.txt", "git diff --outp=x", "git log --ext-d -p",
    // npm and pnpm pass the words to cmd.exe.
    "pnpm test '\"&calc&\"'", "npm test -- '%USERPROFILE%\\x'",
  ])("%s", async (text) => expect(await verdict(text)).not.toBe("runs"));

  test.each([
    ["node", "node -r.."], ["node", "node a.js out=/c/Users/me/other/x"], ["node", "node --p='src;..\\other'"], ["git commit", "git commit -F.."], ["findstr", "findstr '//D:src;..\\other' x"], ["./tools/gen.exe", "./tools/gen.exe --o:/c/Windows/x"],
    ["rm", "rm --recur --forc src"], ["git reset", "git reset --har"], ["git", "git --attr-source HEAD push"],
    ...["cmdkey", "wevtutil", "pnputil", "mountvol", "manage-bde", "certreq", "csc", "strace", "ubuntu2204", "kali-linux", "pwsh-preview"].map((p) => [p, `${p} x`]),
  ])("a rule for %s does not cover %s", async (rule, text) => expect(await verdict(text!, { rules: await rulesWith(command(rule!)) })).not.toBe("runs"));

  test("plain commands still run", async () => {
    for (const text of ["cat <<E\nprice: 5 $ \\$x\nE", "cat <<'E'\n$(x) `y` ${z}\nE", "cat <<< hello", "cd src && ls && cat App.ts", "cd -- src && ls", "cat src/[A-C]pp.ts", "ls src/A*.ts", "git log -5 --oneline", "git diff HEAD~1 -- src", "grep -rn 'foo[0-9]*' src", "pnpm test src/App.ts", "git show 'HEAD@{1}'"])
      expect([text, await verdict(text)]).toEqual([text, "runs"]);
  });

});

describe("rules", () => {
  const ruleOf = async (text: string) => {
    const d = await ask(text);
    return d.allow ? [] : ((d.alwaysRules ?? []) as { prefix: string }[]).map((r) => r.prefix);
  };
  test("one form for all forms of a program", async () => {
    for (const text of ["./tools/gen.exe a", "tools/gen.exe", "./tools/gen", "'tools\\gen.exe'", "/c/Users/me/proj/tools/gen", "'c:\\users\\me\\proj\\TOOLS\\gen.exe'", "cd tools && ./gen"]) {
      const [prefix] = await ruleOf(text);
      expect(prefix?.toLowerCase()).toBe("./tools/gen.exe");
      for (const again of ["./tools/gen.exe", "tools/gen x", "'C:\\Users\\me\\proj\\tools\\gen.exe'", "cd tools && ./gen.exe"]) expect(await verdict(again, { rules: await rulesWith(command(prefix!)) })).toBe("runs");
    }
    expect(await ruleOf("NODE.EXE x.js")).toEqual(["node"]);
    expect(await ruleOf("PNPM add x")).toEqual(["pnpm add"]);
  });
  test("never more than it says", async () => {
    const rules = await rulesWith(command("./tools/gen.exe"), command("node"), command("./tools/both.exe"));
    for (const text of ["./gen.exe", "gen", "tools/both", "cd src && ./tools/gen.exe", "./node", "./node.exe", "node.cmd", "src/tools/gen.exe"]) expect(await verdict(text, { rules })).not.toBe("runs");
    expect(startsWith(["git.exe.exe"], ["git"], commands)).toBe(false);
    expect(commandRule(["git.exe.exe"], commands)).toEqual(command("git.exe.exe"));
  });
  test("typed in the settings: kept in one form, with forward slashes", () => {
    expect(keptPattern("  GIT.EXE   status ", commands)).toBe("git status");
    expect(keptPattern("tools\\gen.exe a\\b", commands)).toBe("./tools/gen.exe a/b");
    expect(keptPattern("/c/work/x.exe", commands)).toBe("C:/work/x.exe");
    expect(keptPattern(".\\x.exe", commands)).toBe("./x.exe");
    for (const p of ["GIT status", "tools\\gen.exe", "c:\\work\\x.exe /c/work/y"]) expect(keptPattern(keptPattern(p, commands), commands)).toBe(keptPattern(p, commands));
    expect(isValidPattern("tools\\gen.exe", commands)).toBe(true);
    expect(isValidPattern("git; rm", commands)).toBe(false);
    expect(startsWith(["node", "C:\\work\\a.js"], ["node", "/c/Work/a.js"], commands)).toBe(true);
    expect(startsWith(["npm", "run", "A"], ["npm", "run", "a"], commands)).toBe(false);
  });
  test("git that the check itself starts is never one of the current folder", () => {
    expect(commands.runnable("git")?.toLowerCase()).toBe("c:\\program files\\git\\mingw64\\bin\\git.exe");
    expect(commands.runnable("./git")).toBeNull();
    // Git in no usual folder, and one of the project in PATH: by its folder, by a link to it.
    const other = fakeDisk([`${ROOT}\\git.exe`, "D:\\portable\\git.exe"], { "D:\\tolink": ROOT, "D:\\bin\\git.exe": `${ROOT}\\git.exe` });
    const bare = (PATH: string) => windowsCommandRules(windowsPathRules(other), other, { ...env, PATH });
    for (const led of [".", "", ROOT, ROOT.toLowerCase(), "D:\\tolink", "D:\\bin"]) expect([led, bare(`${led};`).runnable("git", `${ROOT}\\src`, ROOT)]).toEqual([led, null]);
    expect(bare(`.;D:\\portable`).runnable("git", ROOT)).toBe("D:\\portable\\git.exe");
    expect(commands.runnable("rg")).toBeNull();
    expect(commands.runnable("C:/Program Files/Git/cmd/git.exe")).toBe("C:\\Program Files\\Git\\cmd\\git.exe");
  });
});
