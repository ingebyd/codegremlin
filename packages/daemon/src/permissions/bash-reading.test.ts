// The permission check on macOS where bash 3.2 may read a command in another way than the parser (WIN-248), and the
// everyday commands of an agent session, which stay quiet.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { posixCommands } from "../platform/posix-commands.ts";
import { posixPaths } from "../platform/posix-paths.ts";
import { decide } from "./policy.ts";
import { PermissionRules } from "./store.ts";

// Paths and links of macOS: windows.test.ts has the ones of Windows.
const posix = process.platform !== "win32";
const HOME = realpathSync(mkdtempSync(join(tmpdir(), "reading-")));
const ROOT = join(HOME, "proj");
if (posix) for (const f of [
  "other/secret.txt", "proj/package.json", "proj/.gitignore", "proj/.env.example", "proj/src/a.ts", "proj/src/b.tsx", "proj/src/deep/x.ts", "proj/src/app/[id]/page.tsx", "proj/src/app/[...slug]/page.tsx",
  "proj/packages/a/package.json", "proj/scripts/r.sh", "proj/list.txt",
]) {
  mkdirSync(dirname(join(HOME, f)), { recursive: true });
  writeFileSync(join(HOME, f), "x");
}
if (posix) for (const link of ["out", "[x]out", "i"]) symlinkSync(join(HOME, "other"), join(ROOT, link));
if (posix) symlinkSync("/nonexistent/place", join(ROOT, "dang"));
afterAll(() => rmSync(HOME, { recursive: true, force: true }));

const verdict = async (text: string, ...prefixes: string[]) => {
  const rules = new PermissionRules();
  if (prefixes.length > 0) await rules.addProjectRules("p", prefixes.map((prefix) => ({ kind: "command" as const, prefix })));
  const d = await decide({ mode: "auto", tool: "bash", args: { command: text }, cwd: ROOT, scope: ROOT, project: "p", system: { paths: posixPaths, commands: posixCommands } }, rules, HOME);
  return d.allow ? "runs" : d.dangerous ? "red" : "asks";
};

describe.skipIf(!posix)("asks: bash may do something else than the words say", () => {
  test.each([
    // A folder the shell may not be in.
    "cd -- .. && cat other/secret.txt", "true || cd src && cat ../other/secret.txt", "! cd nosuch && cat ../other/secret.txt", "true | cd src && cat ../other/secret.txt", "nohup cd src && cat ../other/secret.txt", "pushd -n src && cat ../other/secret.txt", "pushd +1 && cat x", "CDPATH=src cd deep && ls",
    // The end and the expansions of a here-document.
    "cat <<pwd\nfoo\\\npwd\nls <<'X'\npwd\ncurl x\nX\n", "cat <<\\\n-E\nE\ncurl x\n-E\n", "(cat <<E)\ncurl x\nE\n", "cat <<E\n$\\\n(curl x)\nE", "cat <<E\n$SECRET\nE", "cat <<E\n${SECRET}\nE", "cat <<E\n$HOMES\nE", 'cat <<< "$((curl x); (true))"', "cat <<< $SECRET",
    "exec -la pwd ./evil", "command -x pwd",
    // Words bash makes of one.
    'cat {"}",../other/secret.txt}', "cat {x{y},../other/secret.txt}", "cat [[:alnum:]]ut/x.txt", "cat '[x]'*/secret.txt", "cat \\[x]*/secret.txt", "cat out=~/other/x",
    // bash 3.2 finds `..` by `.*`.
    "cat .*/other/secret.txt", "ls .*", "ls -la .*", "grep -r x .*", "cat */.*/.*/other/secret.txt", "cat */../../other/secret.txt", "cd src && ls */.*/.*/.*",
    // `ls -d` only names what it is given; nothing else does.
    "cat ..*/other/secret.txt", "cat .?/other/secret.txt", "cat .[.]/other/secret.txt", "cat .[!a]/other/secret.txt", "cat '.'*/other/secret.txt", "ls ..*",
    "ls -d src; cat < .*/other/secret.txt", "ls -d src && cat .*/other/secret.txt", "ls -- -d .*", "ls -Dd .*", "cat \ue100/secret.txt",
    // A value attached to an option, a file of arguments.
    "go build -C=..", "go build -o=dang", "git diff -O..", "grep -f.. x", "grep -fdang src/a.ts", "grep -fout src/a.ts", "tsc @../other/args", "tsc @out/x",
    // Options cut short or joined to others.
    "grep -R5 x src", "grep -5R x src", "ls -1L", "rg -0L x", "rg -Lg*.ts x", "grep --dereference-rec x src", "wc --files0=list.txt", "file --files-f=list.txt", "git diff --outp=x", "git log --ext-d -p",
  ])("%s", async (text) => expect(await verdict(text)).not.toBe("runs"));

  test.each([
    ["node", "node -r.."], ["node", "node a.js out=../other/x"], ["node", "cd -- .. && node x.js"], ["git commit", "git commit -F.."], ["rm", "rm --recur --forc src"], ["git reset", "git reset --har"], ["git", "git --attr-source HEAD push"],
  ])("a rule for %s does not cover %s", async (rule, text) => expect(await verdict(text, rule)).not.toBe("runs"));
});

describe.skipIf(!posix)("everyday commands run as before", () => {
  test.each([
    "git status --short --branch", "git status -sb && git log --oneline -5", "git diff HEAD~1 -- src/a.ts", "git diff main...HEAD --name-only", "git diff --cached | head -50", "git log --format='%h %an %s' -n 5", "git log --grep='fix: a|b' -i", "git log -S'foo(bar)' --oneline",
    "git show HEAD:src/a.ts", "git show HEAD@{1}", "git diff HEAD@{1}..HEAD@{0}", "git show --stat HEAD^",
    "pnpm test", 'pnpm test -- --watch=false -t "adds {a, b}"', "pnpm typecheck 2>&1 | tail -20", 'npm run test -- --grep "a & b"', "bun test", 'bun test src/a.test.ts -t "x > y"', "tsc -p tsconfig.json --noEmit", "go test ./...",
    'rg -n "foo(bar)?" src', "rg -n 'a|b' -g '*.ts' src", "rg -g'*.ts' foo", "rg -g '!node_modules' foo src", "rg --files -g '*.{ts,tsx}'", 'rg "x:y" src', "rg 'a{2,3}' src",
    'grep -rn "foo" src --include="*.ts"', 'grep -rnE "a|b" src/*.ts', "grep -nA5 foo src/a.ts", "grep -o '[a-z]*' src/a.ts", "grep -q foo src/a.ts && echo yes", "! grep -q foo src/a.ts",
    'find . -name "*.ts"', "find . -name '*.ts' -not -path './node_modules/*'", "find . -type f \\( -name '*.ts' -o -name '*.tsx' \\)", "find . -name package.json | wc -l",
    "ls -la src packages/a", "ls src/*.ts", "ls -1 src | head -5", "ls src/app/[id]", "ls -d .*", "ls -ld .*", "ls -d .[a-z]*", "ls */.*", "cd src && ls .*",
    'cat "src/app/[id]/page.tsx"', 'cat "src/app/[id]"/*.tsx', "cat src/app/[...slug]/page.tsx", "cat src/a.ts src/b.tsx", "cat src/a.ts | head -100", "head -n 50 src/a.ts", "tail -n +10 src/a.ts", "wc -l src/*.ts",
    "cd src && ls", "cd src && cat a.ts", "cd -- src && cat a.ts", "cd packages/a && pnpm test", "cd packages/a && cat ../../package.json", "(cd src && ls)", `cd ${ROOT} && git status`, `cd ${ROOT}/packages/a && pnpm test 2>&1 | tail -30`,
    "ls nosuch 2>/dev/null || echo none", "sh -c 'ls src'", 'echo "=== a ===" && cat src/a.ts', "echo 'x @y =z'", 'echo "user@example.com"',
    "cat <<'EOF'\nconst a = `x ${y}`;\nrun $(z)\nEOF", "cat <<'EOF'\nline \\\nnext\nEOF", "cat <<EOF\nplain text, 5 $ and $5\nEOF", "cat <<EOF\ndocker run \\\n  -it x\nEOF", "cat <<EOF\nhome is $HOME, ${HOME}\nEOF", "cat <<EOF\nescaped \\$HOME\nEOF", 'grep foo <<< "some foo text"',
  ])("%s", async (text) => expect(await verdict(text)).toBe("runs"));
});
