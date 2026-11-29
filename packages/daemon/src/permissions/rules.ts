// Rules of the Auto mode (allowlist, denylist) and project rules from «Всегда» (SPEC 7).
import { basename, dirname } from "node:path";
import type { PermissionRule } from "../protocol.ts";

/**
 * Commands Auto runs without asking (SPEC 7): reading, git status/diff/log, tests and builds. A pattern
 * is words the command must start with, e.g. `git status` matches `git status -s`.
 */
export const DEFAULT_ALLOW: readonly string[] = [
  "ls",
  "cat",
  "head",
  "tail",
  "wc",
  "pwd",
  "echo",
  "true",
  "false",
  "cd",
  "grep",
  "rg",
  "find",
  "tree",
  "stat",
  "file",
  "which",
  "diff",
  "git status",
  "git diff",
  "git log",
  "git show",
  "bun test",
  "bun run test",
  "bun run build",
  "bun run typecheck",
  "npm test",
  "npm run test",
  "npm run build",
  "pnpm test",
  "pnpm run test",
  "pnpm build",
  "pnpm run build",
  "pnpm typecheck",
  "pnpm -r typecheck",
  "yarn test",
  "yarn build",
  "cargo test",
  "cargo build",
  "cargo check",
  "go test",
  "go build",
  "go vet",
  "pytest",
  "python -m pytest",
  "python3 -m pytest",
  // Not plain `make`: as a prefix it would cover every target (`make deploy`).
  "make test",
  "make build",
  "make check",
  "tsc",
];

/**
 * Commands that are dangerous (SPEC 7, DESIGN-SPEC 5.3): always asked, with a red card, never covered
 * by a rule. Flags match in any order and spelling: `rm -rf` matches `rm -fr`, `rm -r -f`, `rm -Rf`.
 */
export const DEFAULT_DENY: readonly string[] = [
  "rm -rf",
  "sudo",
  "su",
  "doas",
  "git push",
  "git reset --hard",
  "git clean -f",
  "curl",
  "wget",
  "ssh",
  "scp",
  "sftp",
  "rsync",
  "nc",
  "ncat",
  "telnet",
  "ftp",
  "dd",
  "mkfs",
  "shutdown",
  "reboot",
  "npm publish",
  "pnpm publish",
];

/** Folders of system programs: `/usr/bin/git` is `git`. */
const SYSTEM_BIN = new Set(["/bin", "/usr/bin", "/usr/local/bin", "/opt/homebrew/bin", "/sbin", "/usr/sbin"]);

/** The name a rule sees for the program word: the base name of a system program, else as written. */
export function programName(word: string): string {
  return word.includes("/") && SYSTEM_BIN.has(dirname(word)) ? basename(word) : word;
}

/** Whether `word` names a program in a system folder (not a file the project could have written). */
export function isSystemProgram(word: string): boolean {
  return word.includes("/") && SYSTEM_BIN.has(dirname(word));
}

export function patternWords(pattern: string): string[] {
  return pattern.trim().split(/\s+/).filter(Boolean);
}

/** A well-formed rule pattern: words without quotes or shell syntax. */
export function isValidPattern(pattern: string): boolean {
  const words = patternWords(pattern);
  return words.length > 0 && words.every((w) => !/[\s'"`$;&|<>()\\*?[\]{}]/.test(w));
}

/** Allowlist and project rules: `argv` starts with the pattern's words. */
export function startsWith(argv: readonly string[], prefix: readonly string[]): boolean {
  if (prefix.length === 0 || argv.length < prefix.length) return false;
  // Both sides by program name: a pattern may spell `/usr/bin/git` too.
  if (programName(argv[0]!) !== programName(prefix[0]!)) return false;
  for (let i = 1; i < prefix.length; i++) if (argv[i] !== prefix[i]) return false;
  return true;
}

/**
 * Arguments that make an allowed program run other programs or write where it should not: such a
 * call is not "safe" even when its prefix is allowed.
 */
export function hasUnsafeArgs(argv: readonly string[]): boolean {
  const name = programName(argv[0] ?? "");
  const args = argv.slice(1);
  /** A short option cluster (`-Rn`) holding one of `letters`. */
  const short = (letters: string) => args.some((a) => /^-[A-Za-z]+$/.test(a) && [...a.slice(1)].some((c) => letters.includes(c)));
  switch (name) {
    case "find":
      // Following symlinks (`-L`, `-follow`) walks folders outside the worktree the check never saw.
      return args.some((a) => /^-(exec|execdir|ok|okdir|delete|fprint|fprint0|fprintf|fls|L|H|follow|files0-from)$/.test(a));
    case "rg":
      // `--pre` and `--hostname-bin` run a program; `-z` runs decompressors on what it finds.
      return (
        args.some((a) => /^--(pre|hostname-bin|follow|search-zip)(=|$)/.test(a)) || short("Lz")
      );
    case "grep":
      return args.some((a) => a === "--dereference-recursive") || short("R");
    case "ls":
      return short("L") || args.includes("--dereference");
    case "git":
      return args.some((a) => a === "--ext-diff" || a.startsWith("--output") || a === "-c" || a.startsWith("--exec"));
    case "make": {
      // One goal at most: `make test deploy` also runs `deploy`.
      const goals = args.filter((a) => !a.startsWith("-") && !a.includes("="));
      return goals.length > 1 || args.some((a) => /^-[A-Za-z]*[fC]/.test(a) || a.startsWith("--file") || a.startsWith("--directory"));
    }
    case "go":
      return args.some((a) => /^--?(exec|toolexec)(=|$)/.test(a));
    // Options that read a list of more paths from a file: those paths were never checked.
    case "file":
      return args.some((a) => a === "--files-from" || a.startsWith("--files-from=")) || short("f");
    case "wc":
      return args.some((a) => a.startsWith("--files0-from"));
    case "tree":
      // `-o file` writes its output to a file anywhere.
      return short("lo") || args.some((a) => a.startsWith("--fromfile"));
    default:
      return false;
  }
}

/** Options of a program that take the next word as their value (so it is not the subcommand). */
const VALUE_OPTIONS: Record<string, Set<string>> = {
  git: new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--config-env"]),
  npm: new Set(["--prefix", "-C", "--workspace", "-w"]),
  pnpm: new Set(["--dir", "-C", "--filter", "-F"]),
};

/** Long options that mean a short flag of the same program, for denylist matching. */
const FLAG_ALIASES: Record<string, Record<string, string>> = {
  rm: { "--recursive": "r", "-R": "r", "--force": "f" },
  git: { "--force": "f" },
};

/**
 * Denylist: the program matches, each word of the pattern that is not a flag is the next positional
 * argument (`git push` matches `git -C x push`), and every flag of the pattern is present.
 */
export function denyMatches(argv: readonly string[], pattern: readonly string[]): boolean {
  if (pattern.length === 0 || argv.length === 0) return false;
  const name = programName(argv[0]!);
  if (name !== programName(pattern[0]!)) return false;
  const valueOpts = VALUE_OPTIONS[name] ?? new Set<string>();
  const aliases = FLAG_ALIASES[name] ?? {};
  const positionals: string[] = [];
  const shortFlags = new Set<string>();
  const longFlags = new Set<string>();
  let endOfOptions = false;
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]!;
    if (endOfOptions || !a.startsWith("-") || a === "-") {
      positionals.push(a);
      continue;
    }
    if (a === "--") {
      endOfOptions = true;
      continue;
    }
    const long = a.startsWith("--") ? a.split("=")[0]! : null;
    if (long !== null) {
      longFlags.add(long);
      const alias = aliases[long];
      if (alias) shortFlags.add(alias);
      if (valueOpts.has(long) && !a.includes("=")) i++;
      continue;
    }
    if (valueOpts.has(a)) {
      i++;
      continue;
    }
    const alias = aliases[a];
    if (alias) shortFlags.add(alias);
    for (const c of a.slice(1)) shortFlags.add(aliases[`-${c}`] ?? c);
  }
  let next = 0;
  for (const p of pattern.slice(1)) {
    if (p.startsWith("--")) {
      if (!longFlags.has(p)) return false;
    } else if (p.startsWith("-")) {
      for (const c of p.slice(1)) if (!shortFlags.has(aliases[`-${c}`] ?? c)) return false;
    } else {
      if (positionals[next] !== p) return false;
      next++;
    }
  }
  return true;
}

/** Package runners: `npm run build` keeps the script name too. */
const RUNNERS = new Set(["npm", "pnpm", "yarn", "bun", "npx", "bunx"]);
/** Programs whose second word is a subcommand worth keeping in a «Всегда» rule (`bun test`, `git commit`). */
const WITH_SUBCOMMANDS = new Set([
  ...RUNNERS,
  "git",
  "cargo",
  "go",
  "make",
  "just",
  "docker",
  "kubectl",
  "gh",
  "pip",
  "pip3",
  "uv",
  "poetry",
  "deno",
  "brew",
  "swift",
  "dotnet",
  "mvn",
  "gradle",
  "bundle",
  "rake",
  "composer",
]);

/**
 * The rule «Всегда» adds for a command: its program and subcommand (`bun test src/a.test.ts` gives
 * `bun test`, `npm run build` gives `npm run build`), never its file arguments.
 */
export function commandRule(argv: readonly string[]): PermissionRule {
  const words = [programName(argv[0]!)];
  const sub = (w: string | undefined): boolean => w !== undefined && /^[A-Za-z][A-Za-z0-9:_-]*$/.test(w);
  if (WITH_SUBCOMMANDS.has(words[0]!) && sub(argv[1])) {
    words.push(argv[1]!);
    if (RUNNERS.has(words[0]!) && (argv[1] === "run" || argv[1] === "exec") && sub(argv[2])) words.push(argv[2]!);
  } else if ((words[0] === "python" || words[0] === "python3") && argv[1] === "-m" && sub(argv[2])) {
    words.push("-m", argv[2]!);
  }
  return { kind: "command", prefix: words.join(" ") };
}

export function sameRule(a: PermissionRule, b: PermissionRule): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === "command" && b.kind === "command") return a.prefix === b.prefix;
  if (a.kind === "tool" && b.kind === "tool") return a.tool === b.tool;
  if (a.kind === "mcpTool" && b.kind === "mcpTool") return a.scope === b.scope && a.server === b.server && a.tool === b.tool;
  return true;
}
