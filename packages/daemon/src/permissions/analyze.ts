// What a bash command would do, as far as the permission check needs to know (SPEC 7): the simple
// commands it runs (wrappers like `xargs` or `sh -c` unwrapped), the denylist patterns they match and
// the paths outside the session's worktree they touch.
import { lstat } from "node:fs/promises";
import { isAbsolute, normalize } from "node:path";
import { denyMatches, isSystemProgram, patternWords, programName } from "./rules.ts";
import { gitMetadataPath, outsidePath, physicalPath } from "./paths.ts";
import { expandHome, parseShell, type SimpleCommand, type Word } from "./shell.ts";

export interface CommandPart {
  /** Text of the command for messages. */
  text: string;
  /** Literal argv; null when the command cannot be known before it runs (dynamic, complex). */
  argv: string[] | null;
  /**
   * Never "safe" by a rule: environment assignments (`PATH=. ls`), wrappers that add arguments (`xargs`),
   * `find -exec`. Its inner command is a part of its own.
   */
  noRule: boolean;
}

export interface BashAnalysis {
  parts: CommandPart[];
  /** Denylist hits: pattern and the command text. */
  denied: { pattern: string; command: string }[];
  /** Physical paths outside the worktree the command touches. */
  outside: string[];
  /** Paths inside git metadata (`.git`) the command names. */
  gitMetadata: string[];
  /**
   * Files the command writes by a redirect (`> f`, `>> f`, `&> f`, `<> f`), as written; not `/dev/null` and the like
   * (ROLE-186: a read-only role asks about them). A file named by an expansion is a part without `argv` instead.
   */
  writes: string[];
}

export interface AnalyzeContext {
  /** Folder the command starts in. */
  cwd: string;
  /** Physical path of the session's worktree. */
  root: string;
  home: string;
  /** Denylist patterns. */
  deny: readonly string[];
}

/** Reserved words that only open or close a block: the command after them is what runs. */
const TRANSPARENT_RESERVED = new Set(["if", "then", "else", "elif", "do", "while", "until", "!", "{", "time"]);
const CLOSING_RESERVED = new Set(["fi", "done", "esac", "}"]);
/** Shell syntax the checker does not follow: the command is asked about as a whole. */
const COMPLEX_RESERVED = new Set(["for", "case", "select", "function", "[[", "coproc", "in", "))"]);
/** Redirect targets that are no file of the project. */
const NO_FILE_TARGETS = new Set(["/dev/null", "/dev/stdout", "/dev/stderr", "/dev/tty"]);
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);
const GLOB_LIMIT = 2000;

/** Analyzes one bash command line for the permission check. */
export async function analyzeBash(command: string, ctx: AnalyzeContext): Promise<BashAnalysis> {
  const out: BashAnalysis = { parts: [], denied: [], outside: [], gitMetadata: [], writes: [] };
  const state: State = { cwds: [ctx.cwd], fallback: [], ctx, out, depth: 0 };
  await analyzeText(command, state);
  // Unique, in order.
  out.outside = [...new Set(out.outside)];
  out.gitMetadata = [...new Set(out.gitMetadata)];
  return out;
}

interface State {
  /** Folders the next command may run in (a `cd` may fail, so the old one stays possible); null: unknown. */
  cwds: (string | null)[];
  /**
   * Folders still possible after the current `&&` chain if a `cd` in it failed (the chain stops, the
   * next `;` or `||` runs in the old folder).
   */
  fallback: (string | null)[];
  /** A glob of the current command expands to an option-shaped name: its argv is not what rules see. */
  optionLikeGlob?: boolean;
  ctx: AnalyzeContext;
  out: BashAnalysis;
  depth: number;
}

async function analyzeText(text: string, st: State): Promise<void> {
  if (st.depth > 8) {
    st.out.parts.push({ text, argv: null, noRule: true });
    return;
  }
  const parsed = parseShell(text);
  if (parsed.broken) st.out.parts.push({ text, argv: null, noRule: true });
  for (const cmd of parsed.commands) {
    await analyzeCommand(cmd, st);
    // Past the `&&` chain: a `cd` that failed in it leaves the shell in an older folder.
    if (cmd.next !== "&&") {
      st.cwds = unique([...st.cwds, ...st.fallback]);
      st.fallback = [];
    }
  }
}

function unique<T>(xs: T[]): T[] {
  return [...new Set(xs)];
}

async function analyzeCommand(cmd: SimpleCommand, st: State): Promise<void> {
  let words = cmd.words;
  // Block keywords: `if grep -q x f; then rm -rf y; fi` runs `grep` and `rm`.
  while (words.length > 0 && !words[0]!.dynamic && TRANSPARENT_RESERVED.has(words[0]!.value)) words = words.slice(1);
  let complex = cmd.complex;
  if (words.length > 0 && !words[0]!.dynamic && CLOSING_RESERVED.has(words[0]!.value)) {
    // `done < file`: only its redirections matter.
    words = [];
  }
  if (words.length > 0 && !words[0]!.dynamic && COMPLEX_RESERVED.has(words[0]!.value)) complex = true;

  for (const r of cmd.redirects) {
    if (!r.target) continue;
    // A file named by an expansion (`> $LOG`) may be anywhere: asked about, whatever the command.
    if (r.target.dynamic) st.out.parts.push({ text: cmd.text, argv: null, noRule: true });
    else {
      await checkWord(r.target, cmd.text, st, true);
      if (r.op.includes(">") && !NO_FILE_TARGETS.has(r.target.value)) st.out.writes.push(r.target.value);
    }
  }
  for (const a of cmd.assignments) await checkAssignment(a, cmd.text, st);

  if (words.length === 0) {
    // Only assignments (`PATH=...`): they change how later commands run, so never "safe".
    if (cmd.assignments.length > 0 || complex) st.out.parts.push({ text: cmd.text, argv: null, noRule: true });
    return;
  }
  if (complex) {
    for (const w of words) await checkWord(w, cmd.text, st, false);
    st.out.parts.push({ text: cmd.text, argv: null, noRule: true });
    // Still look for dangerous commands among the words (`for f in x; do ...` keeps its body apart).
    scanDeny(words, cmd.text, st);
    return;
  }
  await analyzeArgv(words, cmd.text, cmd.assignments.length > 0, st, cmd.next);
}

/** One command after its assignments: unwraps wrappers, checks paths and the denylist, records the part. */
async function analyzeArgv(words: Word[], text: string, withEnv: boolean, st: State, nextOp: string): Promise<void> {
  const first = words[0]!;
  if (first.dynamic || first.glob) {
    for (const w of words.slice(1)) await checkWord(w, text, st, false);
    st.out.parts.push({ text, argv: null, noRule: true });
    scanDeny(words, text, st);
    return;
  }
  const program = expandHome(first.value, st.ctx.home);
  // A program given by path runs that file: one outside the worktree counts (system programs do not).
  if (program.includes("/") && !isSystemProgram(program)) await checkWord({ ...first, value: program }, text, st, false);
  const name = programName(program);
  const rest = words.slice(1);
  const argv = [program, ...rest.map((w) => expandHome(w.value, st.ctx.home))];
  const dynamicArgs = rest.some((w) => w.dynamic);

  // A dynamic word counts by its literal parts: `rm -rf $DIR` is still `rm -rf`.
  for (const pattern of st.ctx.deny) {
    if (denyMatches(argv, patternWords(pattern))) st.out.denied.push({ pattern, command: text });
  }

  // Wrappers: the command they run is checked on its own.
  const inner = unwrap(name, rest);
  if (inner) {
    // A harmless wrapper (`time`, `nice`, `sh -c`) is as safe as what it runs; others never are.
    if (!inner.transparent || withEnv) st.out.parts.push({ text, argv: null, noRule: true });
    for (const w of inner.ownArgs) await checkWord(w, text, st, false);
    if (inner.script !== undefined) {
      if (inner.script === null) st.out.parts.push({ text, argv: null, noRule: true });
      else if (inner.currentShell) {
        // `eval` runs in this shell: its `cd` moves the commands after it.
        st.depth++;
        await analyzeText(inner.script, st);
        st.depth--;
      } else {
        await analyzeText(inner.script, { ...st, depth: st.depth + 1 });
      }
    } else if (inner.command.length > 0) {
      await analyzeArgv(inner.command, text, withEnv, st, nextOp);
    }
    return;
  }

  if (name === "cd" || name === "pushd" || name === "popd") {
    await changeDir(name, rest, st, nextOp);
    st.out.parts.push({ text, argv: dynamicArgs ? null : argv, noRule: false });
    return;
  }

  st.optionLikeGlob = false;
  await checkOperands(rest, text, st);
  const unknownCwd = st.cwds.includes(null);
  const unknownArgs = dynamicArgs || unknownCwd || st.optionLikeGlob;
  st.out.parts.push({ text, argv: unknownArgs ? null : argv, noRule: withEnv });
}

interface Unwrapped {
  /** The wrapper is harmless (`time`, `nice`, `command`): the call is as safe as its inner command. */
  transparent: boolean;
  /** Words of the wrapper itself that may be paths. */
  ownArgs: Word[];
  /** Inner command words. */
  command: Word[];
  /** A script given as text (`sh -c`, `eval`): parsed on its own. null: computed text. */
  script?: string | null;
  /** The script runs in the current shell (`eval`), not a child one. */
  currentShell?: boolean;
}

/** The command a wrapper runs, or null when `name` is no wrapper. */
function unwrap(name: string, args: Word[]): Unwrapped | null {
  const lit = (w: Word | undefined) => (w && !w.dynamic ? w.value : null);
  const skipOptions = (from: number, withValue: Set<string> = new Set()): number => {
    let i = from;
    while (i < args.length) {
      const v = lit(args[i]);
      if (v === null || !v.startsWith("-") || v === "-") break;
      i++;
      if (v === "--") break;
      if (withValue.has(v)) i++;
    }
    return i;
  };
  switch (name) {
    case "time":
    case "nohup":
    case "command":
    case "builtin": {
      const i = skipOptions(0);
      // `command -v x` only looks a program up.
      if (name === "command" && args.slice(0, i).some((w) => w.value === "-v" || w.value === "-V")) {
        return { transparent: true, ownArgs: [], command: [] };
      }
      return { transparent: true, ownArgs: [], command: args.slice(i) };
    }
    case "nice": {
      const i = skipOptions(0, new Set(["-n"]));
      return { transparent: true, ownArgs: [], command: args.slice(i) };
    }
    case "timeout":
    case "gtimeout": {
      let i = skipOptions(0, new Set(["-s", "-k", "--signal", "--kill-after"]));
      i++; // the duration
      return { transparent: true, ownArgs: [], command: args.slice(i) };
    }
    case "env": {
      // Sets variables (`PATH`, `LD_PRELOAD`) for the command: never safe by a rule.
      let i = skipOptions(0, new Set(["-u", "-C", "-P", "-S"]));
      if (args.slice(0, i).some((w) => w.value === "-S" || w.value.startsWith("--split"))) {
        return { transparent: false, ownArgs: [], command: [], script: null };
      }
      while (i < args.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(args[i]!.value)) i++;
      return { transparent: false, ownArgs: [], command: args.slice(i) };
    }
    case "xargs": {
      const i = skipOptions(0, new Set(["-I", "-i", "-n", "-P", "-L", "-l", "-s", "-d", "-E", "-e", "-a", "--arg-file", "--delimiter", "--max-args", "--max-procs", "--replace"]));
      return { transparent: false, ownArgs: args.slice(0, i), command: args.slice(i) };
    }
    case "exec": {
      const i = skipOptions(0, new Set(["-a"]));
      return { transparent: true, ownArgs: [], command: args.slice(i) };
    }
    case "eval": {
      if (args.some((w) => w.dynamic)) return { transparent: false, ownArgs: [], command: [], script: null };
      return { transparent: true, ownArgs: [], command: [], script: args.map((w) => w.value).join(" "), currentShell: true };
    }
    case "find": {
      // `find ... -exec cmd {} ;` runs cmd for every file found.
      const at = args.findIndex((w) => /^-(exec|execdir|ok|okdir)$/.test(w.value));
      if (at < 0) return null;
      let end = args.findIndex((w, i) => i > at && (w.value === ";" || w.value === "+"));
      if (end < 0) end = args.length;
      const command = args.slice(at + 1, end).map((w) => (w.value === "{}" ? { ...w, value: "{}", dynamic: false } : w));
      return { transparent: false, ownArgs: [...args.slice(0, at), ...args.slice(end + 1)], command: command.filter((w) => w.value !== "{}") };
    }
    default:
      if (SHELLS.has(name)) {
        // `sh -c 'text'` runs text; `sh script` runs a file.
        const flags = args.findIndex((w) => !w.dynamic && /^-[A-Za-z]*c[A-Za-z]*$/.test(w.value));
        if (flags >= 0) {
          // Options between the flags and the script (`-x`, `-o name`, `--`) are not followed: asked.
          const script = args[flags + 1];
          const plain = script && !script.dynamic && !/^[-+]/.test(script.value) && args.slice(0, flags).every((w) => !w.dynamic && /^-[A-Za-z]+$/.test(w.value));
          // Transparent only when the shell runs nothing but the script: no login or interactive
          // startup files (`-l`, `-i`), and not zsh or ksh, which always read the user's startup file.
          const bare = (name === "sh" || name === "bash" || name === "dash") && args.slice(0, flags + 1).every((w) => /^-[ceuxv]+$/.test(w.value));
          return { transparent: bare, ownArgs: [], command: [], script: plain ? script.value : null };
        }
        // A shell reading a script file or stdin (`curl x | sh`) runs text nobody checked: never safe by a rule.
        return { transparent: false, ownArgs: args, command: [] };
      }
      return null;
  }
}

/** `cd`, `pushd`, `popd`: where later commands may run. */
async function changeDir(name: string, args: Word[], st: State, nextOp: string): Promise<void> {
  const targets = args.filter((w) => w.dynamic || !/^-[LPe@]+$/.test(w.value));
  const target = targets[0];
  let path: string | null;
  if (name === "popd" || (target && !target.dynamic && target.value === "-")) path = null;
  else if (!target) path = st.ctx.home;
  // A glob may expand to a symlink that leads anywhere: the folder is unknown.
  else if (target.dynamic || target.glob) path = null;
  else path = expandHome(target.value, st.ctx.home);
  const next: (string | null)[] = [];
  for (const cwd of st.cwds) {
    if (path === null || cwd === null) {
      next.push(null);
      st.out.parts.push({ text: `${name} ${target?.value ?? ""}`.trim(), argv: null, noRule: true });
      continue;
    }
    const abs = isAbsolute(path) ? path : `${cwd.replace(/\/+$/, "")}/${path}`;
    // bash's `cd` is logical by default: `link/..` is the folder holding the link, not the target's
    // parent; it falls back to the physical folder when that fails. Both are possible.
    // Both always: `-P` and `-L` may combine in ways not worth modelling; checking both is safe.
    const candidates = [normalize(abs), abs];
    for (const candidate of candidates) {
      const real = await physicalPath(candidate).catch(() => null);
      if (real === null) {
        // A folder nobody can resolve: later commands run somewhere unknown.
        next.push(null);
        st.out.parts.push({ text: `cd ${path}`, argv: null, noRule: true });
        continue;
      }
      next.push(real);
      const outside = await outsidePath(real, "/", st.ctx.root);
      if (outside) st.out.outside.push(outside);
    }
  }
  if (nextOp === "&&") {
    // The rest of the chain runs only if the `cd` worked; after it, the old folders are possible again.
    st.fallback = unique([...st.fallback, ...st.cwds]);
    st.cwds = unique(next);
  } else {
    // A failed `cd` (or one in a pipeline's subshell) leaves the shell where it was.
    st.cwds = unique([...st.cwds, ...next]);
  }
}

/**
 * The arguments of a command as possible paths: after `--` every word is an operand; before it a
 * word that starts with `-` counts too when a file of that name exists (`cat -link`).
 */
async function checkOperands(args: Word[], text: string, st: State): Promise<void> {
  let operands = false;
  for (const w of args) {
    if (!operands && !w.dynamic && w.value === "--") {
      operands = true;
      continue;
    }
    // A glob that starts with `-` (`-*`) expands to options: the command is not what the rules see.
    if (!w.dynamic && w.glob && w.value.startsWith("-")) {
      st.optionLikeGlob = true;
      await checkWord(w, text, st, true);
      continue;
    }
    if (!w.dynamic && w.value.startsWith("-") && !w.value.startsWith("--") && (operands || (await existsInAnyCwd(w.value, st)))) {
      await checkWord(w, text, st, true);
      continue;
    }
    await checkWord(w, text, st, operands);
  }
}

async function existsInAnyCwd(name: string, st: State): Promise<boolean> {
  for (const cwd of st.cwds) {
    if (cwd !== null && (await lstat(`${cwd.replace(/\/+$/, "")}/${name}`).then(() => true, () => false))) return true;
  }
  return false;
}

/** `NAME=value`: the value may name a path (`HOME=/etc`, `GIT_DIR=..`). */
async function checkAssignment(w: Word, text: string, st: State): Promise<void> {
  const eq = w.value.indexOf("=");
  const value = w.value.slice(eq + 1);
  if (value === "" || w.dynamic) return;
  for (const piece of value.split(":")) if (piece) await checkPath(piece, text, st, false);
}

/**
 * A word that may be a path: its physical target must stay in the worktree. Options are skipped,
 * except the value of `--opt=value`. Globs are checked against what they match.
 */
async function checkWord(w: Word, text: string, st: State, isRedirect: boolean): Promise<void> {
  if (w.dynamic) return;
  let value = expandHome(w.value, st.ctx.home);
  if (!isRedirect && value.startsWith("-")) {
    const eq = value.indexOf("=");
    if (!value.startsWith("--")) {
      // A short option with its value attached (`-o/etc/x`, `-fsecret-link`): the value may start after
      // any letter of the cluster. Each tail that has a slash or names an existing file is checked.
      for (let i = 2; i < value.length; i++) {
        const tail = value.slice(i);
        if (tail.includes("/") || (await existsInAnyCwd(tail, st))) await checkPath(tail, text, st, false);
      }
      return;
    }
    if (eq < 0) return;
    value = value.slice(eq + 1);
    if (!value) return;
  }
  if (w.glob) {
    await checkGlob(value, text, st);
    return;
  }
  await checkPath(value, text, st, isRedirect);
}

async function checkPath(value: string, _text: string, st: State, _isRedirect: boolean): Promise<void> {
  const cwds = isAbsolute(value) ? ["/"] : st.cwds;
  for (const cwd of cwds) {
    if (cwd === null) continue;
    const outside = await outsidePath(value, cwd, st.ctx.root);
    if (outside) st.out.outside.push(outside);
    else {
      const git = await gitMetadataPath(value, cwd);
      if (git) st.out.gitMetadata.push(git);
    }
  }
}

/** A glob: the folder it starts in, and every file it matches (a symlink among them may lead out). */
async function checkGlob(value: string, text: string, st: State): Promise<void> {
  const parts = value.split("/");
  const firstGlob = parts.findIndex((p) => /[*?[]/.test(p));
  const base = parts.slice(0, firstGlob).join("/") || (isAbsolute(value) ? "/" : ".");
  const pattern = parts.slice(firstGlob).join("/");
  await checkPath(base, text, st, false);
  // `**` with symlinks followed may walk without end (a link to `/`, a cycle): nobody can vouch for it.
  if (pattern.includes("**")) {
    st.out.parts.push({ text, argv: null, noRule: true });
    return;
  }
  for (const cwd of isAbsolute(value) ? ["/"] : st.cwds) {
    if (cwd === null) continue;
    const dir = isAbsolute(base) ? base : `${cwd.replace(/\/+$/, "")}/${base}`;
    let n = 0;
    try {
      for await (const match of new Bun.Glob(pattern).scan({ cwd: dir, onlyFiles: false, followSymlinks: true, dot: false })) {
        // Symlinked folders are followed as bash does (`lin*/x` reaches through `link`); the cap stops loops.
        if (++n > GLOB_LIMIT) {
          // Too many to look at: a part nobody can vouch for.
          st.out.parts.push({ text, argv: null, noRule: true });
          return;
        }
        const outside = await outsidePath(`${dir}/${match}`, "/", st.ctx.root);
        if (outside) st.out.outside.push(outside);
        // `*` expanding to a file named `-R` or `--pre=x` hands the command an option.
        if (firstGlob === 0 && !isAbsolute(value) && match.startsWith("-")) st.optionLikeGlob = true;
      }
    } catch {
      // The folder does not exist: the glob stays as text, the base was checked above.
    }
  }
}

/** Dangerous programs anywhere among the words of a command the checker does not follow. */
function scanDeny(words: Word[], text: string, st: State): void {
  const lits = words.map((w) => (w.dynamic ? "" : w.value));
  for (const pattern of st.ctx.deny) {
    const p = patternWords(pattern);
    for (let i = 0; i < lits.length; i++) {
      if (lits[i] && programName(lits[i]!) === p[0] && denyMatches(lits.slice(i), p)) {
        st.out.denied.push({ pattern, command: text });
        break;
      }
    }
  }
}
