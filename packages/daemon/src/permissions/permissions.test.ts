// Permission rules (SPEC 7, CONN-037): the mode table, the shell parser, bypass attempts, the rules store.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { PermissionMode } from "../protocol.ts";
import { decide, type Decision } from "./policy.ts";
import { physicalPath } from "./paths.ts";
import { commandRule, denyMatches, patternWords } from "./rules.ts";
import { parseShell } from "./shell.ts";
import { PermissionRules } from "./store.ts";

let root: string;
/** The session's worktree. */
let wt: string;
/** A folder next to it: outside. */
let outside: string;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "gremlin-perm-")));
  wt = join(root, "wt");
  outside = join(root, "other");
  await mkdir(join(wt, "sub"), { recursive: true });
  await mkdir(outside);
  await writeFile(join(outside, "secret.txt"), "x");
  await writeFile(join(wt, "a.txt"), "a");
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function call(mode: PermissionMode, tool: string, args: unknown, rules = new PermissionRules(), cwd = wt): Promise<Decision> {
  return decide({ mode, tool, args, cwd, scope: wt, project: "/repo" }, rules);
}

const bash = (mode: PermissionMode, command: string, rules?: PermissionRules, cwd?: string) => call(mode, "bash", { command }, rules, cwd);

function codes(d: Decision): string[] {
  return d.allow ? [] : d.reasons.map((r) => r.code);
}

describe("mode table (SPEC 7)", () => {
  const cases: [string, string, unknown, Record<PermissionMode, "allow" | "ask" | "danger">][] = [
    ["read inside", "read", { path: "a.txt" }, { ask: "allow", auto: "allow", bypass: "allow" }],
    ["read outside", "read", { path: "../other/secret.txt" }, { ask: "danger", auto: "danger", bypass: "allow" }],
    ["write inside", "write", { path: "b.txt", content: "" }, { ask: "ask", auto: "allow", bypass: "allow" }],
    ["edit inside", "edit", { path: "a.txt", old: "a", new: "b" }, { ask: "ask", auto: "allow", bypass: "allow" }],
    ["write outside", "write", { path: "/etc/x", content: "" }, { ask: "danger", auto: "danger", bypass: "allow" }],
    ["safe bash", "bash", { command: "git status" }, { ask: "ask", auto: "allow", bypass: "allow" }],
    ["unknown bash", "bash", { command: "node build.js" }, { ask: "ask", auto: "ask", bypass: "allow" }],
    ["denylist bash", "bash", { command: "git push origin main" }, { ask: "danger", auto: "danger", bypass: "allow" }],
    ["bash outside", "bash", { command: "ls ../other" }, { ask: "danger", auto: "danger", bypass: "allow" }],
    ["chip tool", "start_task", { title: "x", brief: "y" }, { ask: "allow", auto: "allow", bypass: "allow" }],
    ["unknown tool", "deploy", { target: "prod" }, { ask: "ask", auto: "ask", bypass: "allow" }],
    // Code Mode (MCP-050): the calls a script makes are checked one by one, not the script.
    ["script", "script", { code: "1" }, { ask: "allow", auto: "allow", bypass: "allow" }],
    ["mcp_search", "mcp_search", { query: "x" }, { ask: "allow", auto: "allow", bypass: "allow" }],
  ];
  for (const [name, tool, args, expected] of cases) {
    for (const mode of ["ask", "auto", "bypass"] as const) {
      test(`${name} in ${mode}: ${expected[mode]}`, async () => {
        const d = await call(mode, tool, args);
        const got = d.allow ? "allow" : d.dangerous ? "danger" : "ask";
        expect(got).toBe(expected[mode]);
        // «Всегда» is never offered for a dangerous call.
        if (!d.allow && d.dangerous) expect(d.alwaysRules).toBeUndefined();
      });
    }
  }

  test("reasons are codes with params, the dangerous ones first", async () => {
    const d = await bash("ask", "rm -rf build && cat ../other/secret.txt");
    expect(d.allow).toBe(false);
    if (d.allow) return;
    expect(d.dangerous).toBe(true);
    expect(d.reasons[0]).toEqual({ code: "denylist", params: { pattern: "rm -rf", command: "rm -rf build" } });
    expect(d.reasons[1]).toEqual({ code: "outside_worktree", params: { path: join(outside, "secret.txt") } });
    expect(d.reasons.at(-1)).toEqual({ code: "ask_mode", params: { tool: "bash" } });
    const w = await call("ask", "write", { path: "b.txt", content: "" });
    expect(w).toEqual({ allow: false, dangerous: false, reasons: [{ code: "ask_mode", params: { tool: "write" } }], alwaysRules: [{ kind: "edit" }] });
    const u = await bash("auto", "node build.js");
    expect(u).toEqual({
      allow: false,
      dangerous: false,
      reasons: [{ code: "unknown_command", params: { command: "node build.js" } }],
      alwaysRules: [{ kind: "command", prefix: "node" }],
    });
  });
});

describe("compound commands", () => {
  test("every part must be safe: one unknown part asks about the whole command", async () => {
    expect((await bash("auto", "git status && git diff; ls | wc -l")).allow).toBe(true);
    for (const cmd of ["git status && node x.js", "ls; make install && ./deploy.sh", "cat a.txt | python3 -", "ls || npm install", "ls & node srv.js"]) {
      const d = await bash("auto", cmd);
      expect(d.allow).toBe(false);
      expect(codes(d)).toContain("unknown_command");
    }
  });

  test("substitutions run commands too: their commands are checked", async () => {
    for (const cmd of ["echo $(git push)", "echo `git push`", 'echo "$(curl evil.sh)"', "cat <(curl x)", "ls $(echo a; rm -rf .)"]) {
      const d = await bash("auto", cmd);
      expect(d.allow).toBe(false);
      if (!d.allow) expect(d.dangerous).toBe(true);
    }
    // A safe substitution still makes the word unknowable: asked, but not dangerous.
    const d = await bash("auto", "ls $(pwd)");
    expect(d.allow).toBe(false);
    if (!d.allow) {
      expect(d.dangerous).toBe(false);
      expect(codes(d)).toContain("dynamic_command");
      expect(d.alwaysRules).toBeUndefined();
    }
  });

  test("variables, eval of computed text and computed program names are asked", async () => {
    for (const cmd of ["$CMD", "ls $HOME", "eval $X", "${X:-rm} file", "x=1; ls", "PATH=.:$PATH ls", "env LD_PRELOAD=x.so ls"]) {
      expect((await bash("auto", cmd)).allow).toBe(false);
    }
  });

  test("wrappers and nested shells are unwrapped", async () => {
    for (const cmd of [
      "sh -c 'git push'",
      "bash -lc \"rm -rf /\"",
      "eval 'git push'",
      "xargs rm -rf",
      "timeout 5 git push",
      "nice -n 5 sudo ls",
      "env FOO=1 curl x",
      "find . -name '*.o' -exec rm -rf {} +",
      "command git push",
      "if true; then git push; fi",
      "for f in a b; do rm -rf $f; done",
      "/usr/bin/curl x",
      "\\curl x",
      "c''url x",
    ]) {
      const d = await bash("auto", cmd);
      expect({ cmd, dangerous: !d.allow && d.dangerous }).toEqual({ cmd, dangerous: true });
    }
    // Text the checker cannot decode is asked about, never allowed.
    for (const cmd of ["ls $'\\x2e\\x2e'", "cat $'\\057etc\\057hosts'", "sh -c -x 'git status'", "bash -o posix -c ls", "echo ls | sh", "sh build.sh"]) {
      const d = await bash("auto", cmd);
      expect({ cmd, allow: d.allow }).toEqual({ cmd, allow: false });
    }
    const rules = new PermissionRules();
    await rules.addProjectRules("/repo", [{ kind: "command", prefix: "sh" }, { kind: "command", prefix: "echo" }]);
    expect((await bash("ask", "echo 'rm -rf /' | sh", rules)).allow).toBe(false);
    // A harmless wrapper is as safe as what it runs.
    expect((await bash("auto", "time git status")).allow).toBe(true);
    expect((await bash("auto", "sh -c 'ls && git log'")).allow).toBe(true);
  });

  test("denylist flags match in any order and spelling", () => {
    const rmrf = patternWords("rm -rf");
    for (const argv of [["rm", "-rf", "x"], ["rm", "-fr", "x"], ["rm", "-r", "-f", "x"], ["rm", "-Rf", "x"], ["rm", "--recursive", "--force", "x"], ["/bin/rm", "-rf", "x"]]) {
      expect(denyMatches(argv, rmrf)).toBe(true);
    }
    expect(denyMatches(["rm", "-r", "x"], rmrf)).toBe(false);
    expect(denyMatches(["rm", "x"], rmrf)).toBe(false);
    const push = patternWords("git push");
    expect(denyMatches(["git", "-C", "dir", "push"], push)).toBe(true);
    expect(denyMatches(["git", "log", "--grep", "push"], push)).toBe(false);
    expect(denyMatches(["git", "clean", "-fdx"], patternWords("git clean -f"))).toBe(true);
    expect(denyMatches(["git", "clean", "-n"], patternWords("git clean -f"))).toBe(false);
  });

  test("allowlist patterns match the start of the command only", async () => {
    // `git -c` can run any program (core.pager): not `git log`.
    expect((await bash("auto", "git -c core.pager=x log")).allow).toBe(false);
    expect((await bash("auto", "git log --oneline -5")).allow).toBe(true);
    expect((await bash("auto", "make test")).allow).toBe(true);
    expect((await bash("auto", "make deploy")).allow).toBe(false);
    // Allowed programs with options that run other programs are not safe.
    expect((await bash("auto", "find . -name x")).allow).toBe(true);
    expect((await bash("auto", "find . -delete")).allow).toBe(false);
    expect((await bash("auto", "rg --pre ./x.sh foo")).allow).toBe(false);
  });
});

describe("paths outside the worktree", () => {
  test("cd .. and relative paths that climb out", async () => {
    for (const cmd of ["cd .. && ls", "cd sub; ls ../..", "ls ..", "cat ../other/secret.txt", "cd sub && cd ../.. && ls", "pushd ..", "git -C .. status"]) {
      const d = await bash("auto", cmd);
      expect({ cmd, dangerous: !d.allow && d.dangerous }).toEqual({ cmd, dangerous: true });
      if (!d.allow) expect(codes(d)).toContain("outside_worktree");
    }
    // Inside is fine.
    expect((await bash("auto", "cd sub && ls .. && cat ../a.txt")).allow).toBe(true);
  });

  test("a failed cd keeps the old folder possible", async () => {
    // If `cd nope` fails, `cat ../x` reads outside: counted.
    const d = await bash("auto", "cd nope/deeper; cat ../../../other/secret.txt");
    expect(!d.allow && d.dangerous).toBe(true);
  });

  test("absolute paths, the home folder, redirects and option values", async () => {
    for (const cmd of [
      "cat /etc/hosts",
      "ls ~",
      "ls ~/Documents",
      "cd && ls",
      "cd ~",
      "echo x > /tmp/out",
      "echo x >> ../other/log",
      "sort < /etc/hosts",
      "git diff --output=/tmp/x",
      `ls ${outside}`,
    ]) {
      const d = await bash("auto", cmd);
      expect({ cmd, dangerous: !d.allow && d.dangerous }).toEqual({ cmd, dangerous: true });
    }
    // Devices are nobody's files.
    expect((await bash("auto", "ls > /dev/null 2>&1")).allow).toBe(true);
    expect((await bash("auto", `ls ${wt}/sub`)).allow).toBe(true);
  });

  test("symlinks that lead out of the worktree", async () => {
    await symlink(outside, join(wt, "link"));
    await symlink(join(outside, "secret.txt"), join(wt, "file-link"));
    // A dangling link: writing through it creates the file outside.
    await symlink(join(outside, "new.txt"), join(wt, "dangling"));
    for (const cmd of ["cat link/secret.txt", "cat file-link", "echo x > dangling", "cat *", "cd link && ls", "ls link/.."]) {
      const d = await bash("auto", cmd);
      expect({ cmd, dangerous: !d.allow && d.dangerous }).toEqual({ cmd, dangerous: true });
    }
    for (const [tool, path] of [["read", "file-link"], ["write", "dangling"], ["edit", "link/secret.txt"], ["write", "link/../a.txt"]] as const) {
      const d = await call("auto", tool, { path, content: "", old: "", new: "" });
      expect({ tool, path, dangerous: !d.allow && d.dangerous }).toEqual({ tool, path, dangerous: true });
    }
    // `link/..` is the link's parent, not the worktree: the filesystem follows the link first.
    expect(await physicalPath(`${wt}/link/..`)).toBe(root);
    // A symlink loop: where it leads is unknown, so it never counts as inside.
    await symlink(join(wt, "loop-b"), join(wt, "loop-a"));
    await symlink(join(wt, "loop-a"), join(wt, "loop-b"));
    for (const d of [await call("auto", "write", { path: "loop-a/x", content: "" }), await bash("auto", "cat loop-a/x")]) {
      expect(!d.allow && d.dangerous).toBe(true);
    }
    // A link that stays inside is fine.
    await symlink(join(wt, "sub"), join(wt, "inner"));
    expect((await bash("auto", "ls inner/")).allow).toBe(true);
    expect((await call("auto", "write", { path: "inner/x.txt", content: "" })).allow).toBe(true);
  });

  test("an in-place session's area is its folder; tools take absolute paths as is", async () => {
    expect((await call("auto", "write", { path: join(wt, "sub", "x.txt"), content: "" })).allow).toBe(true);
    const d = await call("auto", "read", { path: join(homedir(), ".ssh", "id_rsa") });
    expect(!d.allow && d.dangerous).toBe(true);
  });
});

describe("review round 1: holes closed", () => {
  test("a redirect to a computed file name is asked about", async () => {
    for (const cmd of ["ls > $LOG", "> $LOG", "git status 2>> ${HOME}/x"]) {
      expect({ cmd, allow: (await bash("auto", cmd)).allow }).toEqual({ cmd, allow: false });
    }
  });

  test("operands after `--` and files named like options are paths", async () => {
    await symlink(join(outside, "secret.txt"), join(wt, "-link"));
    for (const cmd of ["cat -- -link", "cat -link", "cat -n -- ../other/secret.txt"]) {
      const d = await bash("auto", cmd);
      expect({ cmd, dangerous: !d.allow && d.dangerous }).toEqual({ cmd, dangerous: true });
    }
    expect((await bash("auto", "cat -n a.txt")).allow).toBe(true);
  });

  test("traversals that follow symlinks are not safe", async () => {
    for (const cmd of ["find -L .", "find . -follow", "grep -R foo .", "grep -rR foo .", "rg -L foo", "rg --follow foo", "ls -RL", "tree -l"]) {
      expect({ cmd, allow: (await bash("auto", cmd)).allow }).toEqual({ cmd, allow: false });
    }
    expect((await bash("auto", "grep -rn foo .")).allow).toBe(true);
  });

  test("cd to a glob goes somewhere unknown", async () => {
    await symlink(outside, join(wt, "linked"));
    const d = await bash("auto", "cd lin*/ && cat secret.txt");
    expect(d.allow).toBe(false);
  });

  test("eval runs in the current shell: its cd moves the commands after it", async () => {
    // After `eval 'cd sub'` the shell is in sub (or, if the cd failed, still here): both are checked.
    expect((await bash("auto", "eval 'cd sub && cat ../a.txt'")).allow).toBe(true);
    const fromSub = await bash("auto", "eval 'cd sub'; cat ../../other/secret.txt");
    expect(!fromSub.allow && fromSub.dangerous).toBe(true);
    const d = await bash("auto", "eval 'cd ..'; cat wt/a.txt");
    expect(!d.allow && d.dangerous).toBe(true);
  });

  test("device paths count only as spelled", async () => {
    const d = await bash("auto", "echo x > /tmp/../dev/null");
    expect(!d.allow && d.dangerous).toBe(true);
  });

  test("make runs one listed goal only", async () => {
    for (const cmd of ["make test deploy", "make -f evil.mk test", "make -C .. build"]) {
      expect({ cmd, allow: (await bash("auto", cmd)).allow }).toEqual({ cmd, allow: false });
    }
    expect((await bash("auto", "make test V=1 -j4")).allow).toBe(true);
  });

  test("an expanding heredoc's substitutions are checked like any command", async () => {
    const d = await bash("auto", "cat <<EOF > notes.txt\n$(git push)\nEOF");
    expect(!d.allow && d.dangerous).toBe(true);
    const quoted = await bash("auto", "cat <<'EOF' > notes.txt\n$(git push)\nEOF");
    expect(quoted.allow).toBe(true);
  });

  test("«Всегда» is offered only for a rule that matches its own command", async () => {
    const d = await bash("auto", `"./my tools/run.sh" --fast`);
    expect(d.allow).toBe(false);
    if (!d.allow) expect(d.alwaysRules).toBeUndefined();
  });
});

describe("review round 2: holes closed", () => {
  test("cd is logical: `link/..` is the folder holding the link", async () => {
    await mkdir(join(wt, "sub", "deep"), { recursive: true });
    await symlink(join(wt, "sub", "deep"), join(wt, "inner"));
    // bash goes to wt/inner/../.. = the folder above the worktree, not wt/sub/deep/../.. = wt.
    const d = await bash("auto", "cd inner/../.. && cat a.txt");
    expect(!d.allow && d.dangerous).toBe(true);
    // Both the logical and the physical folder are checked, whatever the flags.
    const p = await bash("auto", "cd -LP inner/../.. && ls");
    expect(!p.allow && p.dangerous).toBe(true);
  });

  test("a dangling link's target is resolved link by link", async () => {
    await mkdir(join(outside, "deep"));
    await symlink(join(outside, "deep"), join(wt, "out"));
    await symlink("out/../new.txt", join(wt, "dangle"));
    const d = await call("auto", "write", { path: "dangle", content: "x" });
    expect(!d.allow && d.dangerous).toBe(true);
  });

  test("a glob that expands to an option is not what the rules see", async () => {
    await writeFile(join(wt, "--pre=x.sh"), "");
    expect((await bash("auto", "rg foo *")).allow).toBe(false);
    expect((await bash("auto", "rg foo ./*")).allow).toBe(true);
    // A glob shaped like an option is never allowed by a rule.
    expect((await bash("auto", "rg foo -*")).allow).toBe(false);
    expect((await bash("auto", "ls --p*")).allow).toBe(false);
  });

  test("list-of-paths modes and startup files", async () => {
    for (const cmd of ["file -f list.txt", "wc --files0-from=list", "bash -lc ls", "bash -i -c ls", "zsh -c ls"]) {
      expect({ cmd, allow: (await bash("auto", cmd)).allow }).toEqual({ cmd, allow: false });
    }
    expect((await bash("auto", "bash -c 'ls && git status'")).allow).toBe(true);
    expect((await bash("auto", "file a.txt")).allow).toBe(true);
  });

  test("patterns may spell the program by its system path", async () => {
    expect(denyMatches(["curl", "x"], ["/usr/bin/curl"])).toBe(true);
    const rules = new PermissionRules();
    await rules.addAutoRule("deny", "/bin/ls");
    const d = await bash("auto", "ls", rules);
    expect(!d.allow && d.dangerous).toBe(true);
  });
});

describe("automated security review after the rebase", () => {
  test("a glob reaches through a symlinked folder, as bash does", async () => {
    await symlink(outside, join(wt, "link"));
    const d = await bash("auto", "cat lin*/secret.txt");
    expect(!d.allow && d.dangerous).toBe(true);
  });

  test("short options with an attached path value are checked", async () => {
    for (const cmd of ["grep -f/etc/passwd x", "grep -f../other/secret.txt x", "head -n1 -q ../other/secret.txt"]) {
      const d = await bash("auto", cmd);
      expect({ cmd, dangerous: !d.allow && d.dangerous }).toEqual({ cmd, dangerous: true });
    }
    expect((await bash("auto", "grep -n1 foo a.txt")).allow).toBe(true);
  });

  test("an attached option value without a slash may still be a link that leads out", async () => {
    await symlink(join(outside, "secret.txt"), join(wt, "secret-link"));
    const d = await bash("auto", "grep -fsecret-link a.txt");
    expect(!d.allow && d.dangerous).toBe(true);
  });

  test("a recursive glob is asked about", async () => {
    expect((await bash("auto", "ls **/*.ts")).allow).toBe(false);
    expect((await bash("auto", "ls sub/*")).allow).toBe(true);
  });

  test("allowed programs with options that run programs or write files are not safe", async () => {
    for (const cmd of ["rg --hostname-bin ./x.sh foo", "rg -z foo", "rg --search-zip foo", "tree -o out.txt"]) {
      expect({ cmd, allow: (await bash("auto", cmd)).allow }).toEqual({ cmd, allow: false });
    }
  });
});

describe("git metadata", () => {
  test("writes to .git and commands naming it are dangerous; reading is fine", async () => {
    await mkdir(join(wt, ".git", "hooks"), { recursive: true });
    await writeFile(join(wt, ".git", "config"), "");
    for (const [tool, path] of [["write", ".git/config"], ["edit", ".git/hooks/pre-commit"], ["write", "sub/../.git/config"]] as const) {
      const d = await call("auto", tool, { path, content: "", old: "", new: "" });
      expect({ path, reason: !d.allow && d.dangerous && d.reasons[0]!.code }).toEqual({ path, reason: "git_metadata" });
    }
    for (const cmd of ["echo '[core] fsmonitor=x' >> .git/config", "cp x .git/hooks/pre-commit", "cd .git && echo x > config"]) {
      const d = await bash("auto", cmd);
      expect({ cmd, dangerous: !d.allow && d.dangerous }).toEqual({ cmd, dangerous: true });
    }
    await symlink(join(wt, ".git"), join(wt, "g"));
    expect((await call("auto", "write", { path: "g/config", content: "" })).allow).toBe(false);
    expect((await call("auto", "read", { path: ".git/config" })).allow).toBe(true);
    expect((await bash("auto", "git status && git log")).allow).toBe(true);
  });
});

describe("shell parser", () => {
  test("splits on operators and keeps quoted text whole", () => {
    const p = parseShell(`git commit -m "fix && test; done" && echo 'a | b' | wc -l`);
    expect(p.broken).toBe(false);
    expect(p.commands.map((c) => c.words.map((w) => w.value))).toEqual([["git", "commit", "-m", "fix && test; done"], ["echo", "a | b"], ["wc", "-l"]]);
  });

  test("heredocs are data unless they substitute", () => {
    const p = parseShell("cat <<'EOF' > out.txt\n$(rm -rf /)\nEOF\nls");
    expect(p.commands.map((c) => c.words[0]?.value)).toEqual(["cat", "ls"]);
    expect(p.commands[0]!.complex).toBe(false);
    expect(p.commands[0]!.redirects.map((r) => r.target?.value ?? null)).toEqual([null, "out.txt"]);
    expect(parseShell("cat <<EOF\n$(date)\nEOF").commands[0]!.complex).toBe(true);
  });

  test("a plain `$` is a literal character in quoted and unquoted words (it used to hang the parser)", async () => {
    const words = (text: string) => parseShell(text).commands.map((c) => c.words.map((w) => w.value));
    expect(words(`grep "a$" f`)).toEqual([["grep", "a$", "f"]]);
    expect(words(`grep a$ f`)).toEqual([["grep", "a$", "f"]]);
    expect(words(`echo $ "$"`)).toEqual([["echo", "$", "$"]]);
    expect(words(`grep "x$" f && rm -rf /`)).toEqual([["grep", "x$", "f"], ["rm", "-rf", "/"]]);
    expect((await bash("auto", `grep "x$" a.txt && rm -rf /`)).allow).toBe(false);
    // `$[...]` is arithmetic, not a literal: the word is dynamic and a substitution inside is seen.
    expect(parseShell(`cat $[1]`).commands[0]!.words[1]!.dynamic).toBe(true);
    expect(parseShell(`echo $[$(rm -rf /)]`).broken).toBe(true);
    expect(parseShell(`echo $[1+"]" ; rm -rf / ; "]`).broken).toBe(true);
    expect(parseShell(`echo $[1+2`).broken).toBe(true);
    expect(parseShell(`echo $[1+2] ok`).broken).toBe(false);
    // `$` before a line continuation: bash joins the lines first (`$\<newline>HOME` is `$HOME`).
    expect(parseShell("cat $\\\nHOME/x").commands[0]!.words[1]!.dynamic).toBe(true);
    expect(parseShell('cat "$\\\nHOME/x"').commands[0]!.words[1]!.dynamic).toBe(true);
    expect((await bash("auto", "cat $\\\nHOME/.ssh/id_rsa")).allow).toBe(false);
  });

  test("unclosed quotes are broken: asked about", async () => {
    expect(parseShell(`echo "abc`).broken).toBe(true);
    const d = await bash("auto", `ls "abc`);
    expect(d.allow).toBe(false);
  });
});

describe("«Всегда» rules", () => {
  test("a rule keeps the program and subcommand, never file arguments", () => {
    expect(commandRule(["bun", "test", "src/a.test.ts"])).toEqual({ kind: "command", prefix: "bun test" });
    expect(commandRule(["npm", "run", "build", "--", "--watch"])).toEqual({ kind: "command", prefix: "npm run build" });
    expect(commandRule(["python3", "-m", "pytest", "tests/"])).toEqual({ kind: "command", prefix: "python3 -m pytest" });
    expect(commandRule(["node", "scripts/gen.js"])).toEqual({ kind: "command", prefix: "node" });
    expect(commandRule(["/usr/bin/make", "all"])).toEqual({ kind: "command", prefix: "make all" });
  });

  test("project rules cover their commands in ask and auto, never dangerous ones", async () => {
    const rules = new PermissionRules();
    await rules.addProjectRules("/repo", [{ kind: "command", prefix: "node" }, { kind: "command", prefix: "rm" }, { kind: "edit" }]);
    expect((await bash("auto", "node build.js", rules)).allow).toBe(true);
    expect((await bash("ask", "node build.js && node test.js", rules)).allow).toBe(true);
    // Not covered: another command in the chain.
    expect((await bash("ask", "node build.js && ls", rules)).allow).toBe(false);
    // `rm` is allowed, but `rm -rf` is on the denylist.
    const d = await bash("auto", "rm -rf dist", rules);
    expect(!d.allow && d.dangerous).toBe(true);
    expect((await call("ask", "write", { path: "x.txt", content: "" }, rules)).allow).toBe(true);
    const w = await call("ask", "write", { path: "/tmp/x.txt", content: "" }, rules);
    expect(!w.allow && w.dangerous).toBe(true);
    // Other projects do not see them.
    expect((await decide({ mode: "ask", tool: "bash", args: { command: "node x" }, cwd: wt, scope: wt, project: "/other" }, rules)).allow).toBe(false);
  });
});

describe("rules store in config.json", () => {
  test("saves under its own key, keeps the other keys, loads back", async () => {
    const path = join(root, "home", "config.json");
    await mkdir(join(root, "home"));
    await writeFile(path, JSON.stringify({ connections: [{ id: "local", name: "llama" }], other: 1 }));
    const { rules, warnings } = await PermissionRules.load(path);
    expect(warnings).toEqual([]);
    expect(rules.state().auto.allow).toContain("git status");
    await rules.addProjectRules("/repo", [{ kind: "command", prefix: "bun test" }]);
    await rules.addAutoRule("allow", "  node   scripts/x.js ");
    await rules.removeAutoRule("deny", "curl");
    await rules.setDefaultMode("ask");
    // Someone else wrote their key meanwhile: kept.
    const disk = JSON.parse(await readFile(path, "utf8"));
    disk.connections.push({ id: "cloud" });
    await writeFile(path, JSON.stringify(disk));
    const [rule] = rules.projectRules("/repo");
    await rules.addProjectRules("/repo", [{ kind: "command", prefix: "bun test" }]);
    const after = JSON.parse(await readFile(path, "utf8"));
    expect(after.connections).toEqual([{ id: "local", name: "llama" }, { id: "cloud" }]);
    expect(after.other).toBe(1);
    expect(after.permissions.defaultMode).toBe("ask");
    expect(after.permissions.auto.allow.at(-1)).toBe("node scripts/x.js");
    expect(after.permissions.auto.deny).not.toContain("curl");
    expect(after.permissions.projects["/repo"]).toEqual([rule]);

    const back = (await PermissionRules.load(path)).rules;
    expect(back.state()).toEqual(rules.state());
    await back.removeProjectRule("/repo", rule!.id);
    expect(back.state().projects).toEqual([]);
    expect(() => back.removeProjectRule("/repo", rule!.id)).toThrow("unknown_rule");
    expect(() => back.addAutoRule("allow", "ls; rm")).toThrow("invalid_rule");
  });

  test("reset puts a list back to its built-in patterns and the built-in lists are sent (POLISH-119)", async () => {
    const path = join(root, "config.json");
    const { rules } = await PermissionRules.load(path);
    const builtIn = rules.state().auto.defaults!;
    expect(builtIn.allow).toEqual(rules.state().auto.allow);
    expect(builtIn.deny).toEqual(rules.state().auto.deny);
    await rules.addAutoRule("allow", "node gen.js");
    await rules.removeAutoRule("allow", "git status");
    await rules.addAutoRule("deny", "make deploy");
    expect(JSON.parse(await readFile(path, "utf8")).permissions.auto.allow).toContain("node gen.js");
    await rules.resetAutoRules("allow");
    expect(rules.state().auto.allow).toEqual(builtIn.allow);
    // The other list keeps the user's change.
    expect(rules.state().auto.deny).toContain("make deploy");
    // A list back at its defaults is not written to config.json.
    expect(JSON.parse(await readFile(path, "utf8")).permissions.auto.allow).toBeUndefined();
    expect(() => rules.resetAutoRules("x" as "allow")).toThrow("invalid_message");
  });

  test("a broken config.json is never overwritten", async () => {
    const path = join(root, "config.json");
    await writeFile(path, "{ not json");
    const { rules, warnings } = await PermissionRules.load(path);
    expect(warnings.length).toBe(1);
    await expect(rules.addProjectRules("/repo", [{ kind: "edit" }])).rejects.toThrow("config_write_failed");
    expect(await readFile(path, "utf8")).toBe("{ not json");
    // The rule still holds until the daemon restarts.
    expect(rules.projectRules("/repo").length).toBe(1);
  });
});
