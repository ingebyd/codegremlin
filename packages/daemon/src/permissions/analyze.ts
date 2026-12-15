// What a bash command would do, as far as the permission check needs to know (SPEC 7): the simple
// commands it runs (wrappers like `xargs` or `sh -c` unwrapped), the denylist patterns they match and
// the paths outside the session's worktree they touch.
import { stat } from "node:fs/promises";
import { isAbsolute, normalize } from "node:path";
import { globPart, hasGlob, plainLists } from "../platform/glob.ts";
import { platform, type HostPlatform } from "../platform/index.ts";
import { denyMatches, patternWords, programName } from "./rules.ts";
import { expandHome, parseShell, unmarkGlob, type SimpleCommand, type Word } from "./shell.ts";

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
  /** Paths in a protected place (`AnalyzeContext.protect`, a chat: POLISH-222) the command touches. */
  protected: string[];
  /**
   * Files with another hard link a command of a chat names (POLISH-222, REL-224): the other name may be in a protected
   * place, which no path check sees. Physical paths.
   */
  hardLinks: string[];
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
  /** Protected places (physical paths, a chat: POLISH-222): a path in one is reported in `protected`. */
  protect?: readonly string[];
  /** The rules of the system the command runs on: this one's by default, a test gives another's. */
  system?: Pick<HostPlatform, "paths" | "commands">;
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
  const out: BashAnalysis = { parts: [], denied: [], outside: [], gitMetadata: [], protected: [], hardLinks: [], writes: [] };
  const system = ctx.system ?? platform;
  // Reached through a link, the folder may be counted from the link or from its target (Windows).
  const cwds = system.commands.cdThroughLinkUnknown ? unique([ctx.cwd, await system.paths.physical(ctx.cwd).catch(() => null)]) : [ctx.cwd];
  const state: State = { cwds, fallback: [], ctx, system, out, depth: 0 };
  if (system.commands.unclear(command)) out.parts.push({ text: command, argv: null, noRule: true });
  await analyzeText(command, state);
  // Unique, in order.
  out.outside = [...new Set(out.outside)];
  out.gitMetadata = [...new Set(out.gitMetadata)];
  out.protected = [...new Set(out.protected)];
  out.hardLinks = [...new Set(out.hardLinks)];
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
  /** The current command only names what it is given (`ls -d .*`), it does not look into it. */
  namesOnly?: boolean;
  /** `ls` that may walk the folders it is given: `-R`, or a word that may turn out to be it. */
  walks?: boolean;
  /** A `cd` here may leave the shell where it was although the `&&` after it goes on. */
  unsureCd?: boolean;
  /** The program of the current command: what it takes a word for (`CommandRules.readings`). */
  program?: string;
  /** Text of the current command, for messages. */
  text?: string;
  ctx: AnalyzeContext;
  system: Pick<HostPlatform, "paths" | "commands">;
  out: BashAnalysis;
  depth: number;
}

/** Path `name` of a command run in `cwd`, as text. */
const under = (cwd: string, name: string) => `${cwd.replace(/\/+$/, "")}/${name}`;

async function analyzeText(text: string, st: State): Promise<void> {
  if (st.depth > 8) {
    st.out.parts.push({ text, argv: null, noRule: true });
    return;
  }
  const parsed = parseShell(text);
  if (parsed.broken || parsed.doubtful) st.out.parts.push({ text, argv: null, noRule: true });
  let before = "";
  for (const cmd of parsed.commands) {
    // `x || cd a && y`, `x | cd a && y`: `y` may run where the shell was.
    st.unsureCd = ["||", "|", "|&"].includes(before);
    before = cmd.next;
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
  while (words.length > 0 && !words[0]!.dynamic && TRANSPARENT_RESERVED.has(words[0]!.value)) {
    if (words[0]!.value === "!") st.unsureCd = true;
    words = words.slice(1);
  }
  let complex = cmd.complex;
  if (words.length > 0 && !words[0]!.dynamic && CLOSING_RESERVED.has(words[0]!.value)) {
    // `done < file`: only its redirections matter.
    words = [];
  }
  if (words.length > 0 && !words[0]!.dynamic && COMPLEX_RESERVED.has(words[0]!.value)) complex = true;

  st.text = cmd.text;
  st.program = "";

  for (const r of cmd.redirects) {
    if (!r.target) continue;
    // A file named by an expansion (`> $LOG`) may be anywhere: asked about, whatever the command.
    if (r.target.dynamic) st.out.parts.push({ text: cmd.text, argv: null, noRule: true });
    else {
      await checkWord(r.target, st, true);
      if (r.op.includes(">") && !NO_FILE_TARGETS.has(r.target.value)) st.out.writes.push(r.target.value);
    }
  }
  for (const a of cmd.assignments) await checkAssignment(a, st);

  if (words.length === 0) {
    // Only assignments (`PATH=...`): they change how later commands run, so never "safe".
    if (cmd.assignments.length > 0 || complex) st.out.parts.push({ text: cmd.text, argv: null, noRule: true });
    return;
  }
  if (complex) {
    for (const w of words) await checkWord(w, st, false);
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
    for (const w of words.slice(1)) await checkWord(w, st, false);
    st.out.parts.push({ text, argv: null, noRule: true });
    scanDeny(words, text, st);
    return;
  }
  const { commands } = st.system;
  const program = expandHome(first.value, st.ctx.home);
  // A program given by path runs that file: one outside the worktree counts (system programs do not).
  if (commands.isPath(program) && !commands.isSystemProgram(program)) await checkWord({ ...first, value: program }, st, false);
  const name = programName(program, commands);
  const rest = words.slice(1);
  // As the rules name it; two folders the command may run in give two files, then no rule speaks of it.
  const named = unique(await Promise.all(st.cwds.map((cwd) => (cwd === null ? program : commands.program(program, cwd, st.ctx.root)))));
  const unknownProgram = named.length !== 1 || named[0] === null;
  const argv = [named[0] ?? program, ...rest.map((w) => expandHome(w.value, st.ctx.home))];
  const dynamicArgs = unknownProgram || rest.some((w) => w.dynamic);
  st.program = program;

  // A dynamic word counts by its literal parts: `rm -rf $DIR` is still `rm -rf`.
  for (const pattern of st.ctx.deny) {
    if (denyMatches(argv, patternWords(pattern), commands)) st.out.denied.push({ pattern, command: text });
  }

  // Wrappers: the command they run is checked on its own.
  const inner = unwrap(name, rest);
  if (inner) {
    // Most wrappers start a child process: its `cd` is not this shell's.
    st.unsureCd = true;
    // A harmless wrapper (`time`, `nice`, `sh -c`) is as safe as what it runs; others never are.
    if (!inner.transparent || withEnv || unknownProgram) st.out.parts.push({ text, argv: null, noRule: true });
    for (const w of inner.ownArgs) await checkWord(w, st, false);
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
    // `CDPATH=x cd y` goes to another folder.
    st.out.parts.push({ text, argv: dynamicArgs ? null : argv, noRule: withEnv });
    return;
  }

  // It starts what nobody here looks at, or changes what later commands are.
  withEnv ||= commands.neverByRule(argv);
  st.optionLikeGlob = false;
  const operandsAt = rest.findIndex((w) => w.dynamic || !w.value.startsWith("-") || w.value === "--");
  // Letters without a value only: in `ls -Dd` the `d` is the value of `-D`.
  st.walks = rest.some((w) => w.dynamic || /^-[^-]*R|^--rec/.test(w.value));
  st.namesOnly = name === "ls" && rest.slice(0, operandsAt < 0 ? rest.length : operandsAt).some((w) => /^-[1AFGSTahlnoprst]*d[1AFGSTadhlnoprst]*$/.test(w.value));
  await checkOperands(rest, st);
  st.namesOnly = false;
  // A chat (POLISH-222): a command that walks its current folder when it names none walks the home folder.
  if (st.ctx.protect && walksCurrentFolder(name, rest)) for (const cwd of st.cwds) if (cwd !== null) await reaches(".", cwd, st);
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
      return { transparent: args.slice(0, i).every((w) => w.value === "-p" || w.value === "--"), ownArgs: [], command: args.slice(i) };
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
      // `exec -la name cmd`: letters together, the name in the next word.
      return { transparent: i === 0, ownArgs: [], command: args.slice(i) };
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
  const end = args.findIndex((w) => !w.dynamic && w.value === "--");
  const targets = args.filter((w, i) => w.dynamic || (i !== end && ((end >= 0 && i > end) || !/^-[LPe@]+$/.test(w.value))));
  const target = targets[0];
  let path: string | null;
  // `pushd +1`, `pushd -n x`, `pushd` alone: the stack of folders is not followed.
  if ((name === "pushd" && !target) || (name === "pushd" && target && /^[-+]/.test(target.value)) || (target && /^-/.test(target.value))) path = null;
  else if (name === "popd" || (target && !target.dynamic && target.value === "-")) path = null;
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
    const { paths, commands } = st.system;
    const abs = paths.isFull(path) ? path : under(cwd, path);
    if (commands.cdThroughLinkUnknown) {
      // Each reading of the word is checked; the folder itself is the one the word names as it is.
      await checkPath(path, st);
      const real = await paths.physicalNear(abs, cwd);
      const base = await paths.physicalNear(cwd, cwd);
      if (real === null || real === "/" || base === null || paths.key(real) !== paths.key(paths.resolve(base, path))) {
        next.push(null);
        st.out.parts.push({ text: `cd ${path}`, argv: null, noRule: true });
      } else next.push(real);
      continue;
    }
    // bash's `cd` is logical by default: `link/..` is the folder holding the link, not the target's
    // parent; it falls back to the physical folder when that fails. Both are possible.
    // Both always: `-P` and `-L` may combine in ways not worth modelling; checking both is safe.
    const candidates = [normalize(abs), abs];
    for (const candidate of candidates) {
      const real = await paths.physical(candidate).catch(() => null);
      if (real === null) {
        // A folder nobody can resolve: later commands run somewhere unknown.
        next.push(null);
        st.out.parts.push({ text: `cd ${path}`, argv: null, noRule: true });
        continue;
      }
      next.push(real);
      await reaches(real, "/", st);
    }
  }
  if (nextOp === "&&" && !st.unsureCd) {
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
async function checkOperands(args: Word[], st: State): Promise<void> {
  let operands = false;
  for (const w of args) {
    if (!operands && !w.dynamic && w.value === "--") {
      operands = true;
      continue;
    }
    // A glob that starts with `-` (`-*`) expands to options: the command is not what the rules see.
    if (!w.dynamic && w.glob && w.value.startsWith("-")) {
      st.optionLikeGlob = true;
      await checkWord(w, st, true);
      continue;
    }
    if (!w.dynamic && w.value.startsWith("-") && !w.value.startsWith("--") && (operands || (await existsInAnyCwd(w.value, st)))) {
      // "There" may be a doubt (a link nobody can follow): it is still an option as well.
      if (!operands) await checkWord(w, st, false);
      await checkWord(w, st, true);
      continue;
    }
    await checkWord(w, st, operands);
  }
}

async function existsInAnyCwd(name: string, st: State): Promise<boolean> {
  for (const cwd of st.cwds) {
    if (cwd !== null && (await st.system.commands.exists(name, cwd))) return true;
  }
  return false;
}

/** `NAME=value`: the value may name a path (`HOME=/etc`, `GIT_DIR=..`). */
async function checkAssignment(w: Word, st: State): Promise<void> {
  const eq = w.value.indexOf("=");
  const value = w.value.slice(eq + 1);
  if (value === "" || w.dynamic) return;
  for (const piece of st.system.commands.assigned(value)) if (piece) await checkPath(piece, st);
}

/**
 * A word that may be a path: its physical target must stay in the worktree. Options are skipped,
 * except the value of `--opt=value`. Globs are checked against what they match.
 */
async function checkWord(w: Word, st: State, isRedirect: boolean): Promise<void> {
  if (w.dynamic) return;
  let value = expandHome(w.pattern ?? w.value, st.ctx.home);
  if (!isRedirect && value.startsWith("-")) {
    const eq = value.indexOf("=");
    if (!value.startsWith("--")) {
      // A short option with its value attached (`-o/etc/x`, `-fsecret-link`): the value may start after
      // any letter of the cluster. Each tail that has a slash or names an existing file is checked.
      for (let i = 2; i < value.length; i++) {
        const tail = unmarkGlob(value.slice(i));
        if (st.system.commands.isPath(tail) || (await existsInAnyCwd(tail, st))) await checkPath(tail, st);
      }
      return;
    }
    if (eq < 0) {
      // `--out:/c/x`, as some programs of Windows take it.
      const colon = value.indexOf(":");
      if (colon > 0 && colon < value.length - 1) await checkPath(unmarkGlob(value.slice(colon + 1)), st);
      return;
    }
    value = value.slice(eq + 1);
    if (!value) return;
  }
  if (w.glob) {
    await checkGlob(value, st);
    return;
  }
  await checkPath(value, st);
}

/** True when it was recorded as a path the check cares about. */
async function checkPath(value: string, st: State): Promise<boolean> {
  const { paths, commands } = st.system;
  let recorded = false;
  for (const cwd of st.cwds) {
    if (cwd === null && !paths.isFull(value)) continue;
    for (const path of await commands.readings(value, cwd ?? st.ctx.cwd, st.program ?? "")) {
      const from = paths.isFull(path) ? "/" : cwd;
      if (from === null) continue;
      if (await reaches(path, from, st)) recorded = true;
      else {
        const git = await paths.gitMetadata(path, from);
        if (git) st.out.gitMetadata.push(git);
      }
    }
  }
  return recorded;
}

/**
 * Records where `path` leads when the check cares: outside the worktree, or (a chat, POLISH-222) into a protected place.
 * True when it was recorded.
 */
async function reaches(path: string, cwd: string, st: State): Promise<boolean> {
  const { paths, commands } = st.system;
  const outside = await commands.outside(path, cwd, st.ctx.root);
  if (outside) {
    st.out.outside.push(outside);
    return true;
  }
  // Only a chat has protected places (a project's list is empty).
  if (!st.ctx.protect || st.ctx.protect.length === 0) return false;
  // A command may walk a folder (`tar ~`, `rm -r ~/..`): one that holds a protected place counts too.
  const hit = await paths.protectedPlace(path, cwd, st.ctx.protect, true);
  if (hit) st.out.protected.push(hit);
  else {
    // A file with another hard link (REL-224): as for `read`, its other name may be in a protected place.
    const real = await paths.physical(paths.isFull(path) ? path : under(cwd, path)).catch(() => null);
    if (real !== null && (await stat(real).then((x) => x.isFile() && x.nlink > 1, () => false))) {
      st.out.hardLinks.push(real);
      return true;
    }
  }
  return hit !== null;
}

/** Commands that search or walk folders: with no folder named, they walk the current one. */
const PATTERN_WALKERS = new Set(["rg", "ag", "ack", "fd", "fdfind", "ug", "ugrep"]);
const GREPS = new Set(["grep", "egrep", "fgrep", "zgrep"]);
/**
 * Short options that take no value, by program: any other option is taken to take one, so the word after it is no
 * operand (a doubt makes the command walk, never the other way round).
 */
const FLAG_LETTERS: Record<string, string> = {
  grep: "rRnNiIlLcvwxsqHhoEFGPazUZ", rg: "nNiIsSlcvwxuFPLHoz.qa", ag: "nNiIsSlcvwxuFLHoaQUzt", ack: "nNiIlLcvwxHhoQs",
  fd: "HIsiLlpa0", ug: "rRnNiIlLcvwxsqHhoEFGPazUZ.", du: "ahskmgcxHLPA", tree: "adfilpsugDFCnhqNQrtvUJS", ls: "aAlRrthSFdi1GopnsCHL",
};
const FLAG_LONGS = new Set(["--recursive", "--dereference-recursive", "--hidden", "--no-ignore", "--follow", "--ignore-case", "--line-number", "--files", "--files-with-matches", "--count", "--invert-match", "--word-regexp", "--fixed-strings", "--all", "--human-readable", "--summarize"]);
/** grep's `-d ACTION`: anything but `read` or `skip` (or a prefix of one) is taken for `recurse`. */
const recurses = (action: string | undefined) => !action || !("read".startsWith(action) || "skip".startsWith(action));
/** Programs whose `-e` / `-f` (`--regexp`, `--file`) give the pattern (`fd -e` is an extension). */
const PATTERN_OPTIONS = new Set(["grep", "rg", "ug", "ack"]);
const FLAG_ALIASES: Record<string, string> = { egrep: "grep", fgrep: "grep", zgrep: "grep", fdfind: "fd", ugrep: "ug" };

/**
 * True when the command walks its current folder because it names no folder (POLISH-222): `rg token`, `find -name x`,
 * `grep -r x`, `du`, `ls -R`, `git grep --no-index x`. Fails closed: an option it does not know takes the next word.
 */
function walksCurrentFolder(name: string, args: Word[]): boolean {
  if (name === "git") {
    // git's own options may take a value (`-C dir`, `-c k=v`) and `grep.fallbackToNoIndex` may make it walk any folder:
    // any word `grep` is taken for the subcommand, and with no folder named it walks the current one.
    const sub = args.findIndex((w) => w.value === "grep");
    return sub !== -1 && walksCurrentFolder("rg", args.slice(sub + 1).filter((w) => !(w.value.length > 4 && "--no-index".startsWith(w.value))));
  }
  if (name === "find") return args.length === 0 || args[0]!.value.startsWith("-") || args[0]!.value === "(" || args[0]!.value === "!";
  const base = FLAG_ALIASES[name] ?? name;
  const table = FLAG_LETTERS[base];
  if (table === undefined) return false;
  let patternGiven = false;
  let recursive = false;
  // Letters that make the program walk folders (REL-224): `ls -r` only reverses the order, `ls -R` walks.
  const walkLetters = base === "ls" ? "R" : "rR";
  /**
   * A word that turns recursion on when read as an option: `-r`, `-nr`, `--rec`, `--recursive`, and for grep
   * `--directories=recurse`, `-drecurse` (a mode in the next word counts as one that walks).
   */
  const recursionFlag = (w: string | undefined): boolean => {
    if (w === undefined || !w.startsWith("-") || w === "-" || w === "--") return false;
    if (w.startsWith("--")) {
      const opt = w.split("=", 1)[0]!;
      if (opt.length <= 2) return false;
      if ("--recursive".startsWith(opt) || "--dereference-recursive".startsWith(opt)) return true;
      return GREPS.has(name) && "--directories".startsWith(opt) && recurses(w.includes("=") ? w.slice(w.indexOf("=") + 1) : undefined);
    }
    const letters = w.slice(1);
    const d = GREPS.has(name) ? letters.indexOf("d") : -1;
    if (d >= 0 && recurses(letters.slice(d + 1) || undefined)) return true;
    return [...(d >= 0 ? letters.slice(0, d) : letters)].some((c) => walkLetters.includes(c));
  };
  /** Words a doubtful option takes after it (codex round 2): grep's `--directories recurse`, `-d recurse` take one more. */
  const valueWords = (w: string | undefined): number => {
    if (w === undefined || !GREPS.has(name) || !w.startsWith("-")) return 0;
    if (w.startsWith("--")) return w.length > 2 && !w.includes("=") && "--directories".startsWith(w) ? 1 : 0;
    return w.endsWith("d") && w.length > 1 ? 1 : 0;
  };
  const operands: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const v = args[i]!.value;
    if (v === "--") {
      operands.push(...args.slice(i + 1).map((w) => w.value));
      break;
    }
    if (!v.startsWith("-") || v === "-") {
      operands.push(v);
      continue;
    }
    if (v.startsWith("--")) {
      const [opt, value] = v.split("=", 2) as [string, string | undefined];
      // GNU options may be cut short (`--rec`, `--direct=rec`): a prefix counts.
      const prefix = (full: string) => opt.length > 2 && full.startsWith(opt);
      if (PATTERN_OPTIONS.has(base) && (prefix("--regexp") || prefix("--file"))) patternGiven = true;
      if (prefix("--recursive") || prefix("--dereference-recursive") || (prefix("--directories") && recurses(value ?? args[i + 1]?.value))) recursive = true;
      if (value === undefined && !FLAG_LONGS.has(opt)) {
        // Taken to take the next word as its value, which may as well be an option of its own (REL-224:
        // `--line-buffered -r`): a doubt counts as a walk. A pattern option's value is the pattern (`--regexp -r`).
        const pattern = PATTERN_OPTIONS.has(base) && (prefix("--regexp") || prefix("--file"));
        if (!pattern && recursionFlag(args[i + 1]?.value)) {
          recursive = true;
          // Its own value is no operand either: fewer operands only make the walk more likely.
          i += valueWords(args[i + 1]?.value);
        }
        i++;
      }
      continue;
    }
    const letters = v.slice(1);
    for (let k = 0; k < letters.length; k++) {
      const c = letters[k]!;
      if (walkLetters.includes(c)) recursive = true;
      if (table.includes(c)) continue;
      // A letter with a value: the rest of the word, or the next word.
      if ((c === "e" || c === "f") && PATTERN_OPTIONS.has(base)) patternGiven = true;
      if (c === "d" && GREPS.has(name) && recurses(letters.slice(k + 1) || args[i + 1]?.value)) recursive = true;
      if (k === letters.length - 1) {
        // The next word as a value: the same doubt as for a long option, but `grep -e -r` searches for "-r".
        const pattern = (c === "e" || c === "f") && PATTERN_OPTIONS.has(base);
        if (!pattern && recursionFlag(args[i + 1]?.value)) {
          recursive = true;
          // Its own value is no operand either: fewer operands only make the walk more likely.
          i += valueWords(args[i + 1]?.value);
        }
        i++;
      }
      break;
    }
  }
  const paths = PATTERN_WALKERS.has(FLAG_ALIASES[name] ?? name) || GREPS.has(name) ? operands.slice(patternGiven ? 0 : 1) : operands;
  if (GREPS.has(name)) return recursive && paths.length === 0;
  if (name === "ls") return recursive && paths.length === 0;
  return paths.length === 0;
}

/**
 * A glob: the folder it starts in, the word as it is (bash leaves it so when nothing matches), and every file it matches
 * (a symlink among them may lead out). `value` keeps the marks of quoted characters (`Word.pattern`) up to the disk:
 * `'[id]'/*` starts in the folder `[id]`, not in `i` or `d`.
 */
async function checkGlob(value: string, st: State): Promise<void> {
  const { paths, commands } = st.system;
  const text = st.text ?? value;
  const parts = paths.slashes(value).split("/");
  const firstGlob = parts.findIndex(hasGlob);
  const base = unmarkGlob(parts.slice(0, firstGlob).join("/")) || (paths.isFull(value) ? "/" : ".");
  const pattern = parts.slice(firstGlob).join("/");
  const away = await checkPath(base, st);
  await checkPath(unmarkGlob(value), st);
  // `**` with symlinks followed may walk without end (a link to `/`, a cycle): nobody can vouch for it.
  // The same for what is not matched here as bash does: `[[:alnum:]]`, and braces, which may be more than text.
  if (pattern.includes("**") || !plainLists(value) || /[{}]/.test(pattern)) {
    st.out.parts.push({ text, argv: null, noRule: true });
    return;
  }
  const isLs = programName(st.program ?? "", commands) === "ls";
  // `ls -d` only names what `.*` finds in the end; any other program opens it.
  const dots = !commands.dotGlobFindsParent ? "none" : st.namesOnly ? "way" : "all";
  for (const cwd of paths.isFull(value) ? ["/"] : st.cwds) {
    if (cwd === null) continue;
    const dir = paths.resolve(cwd, base);
    if (dots !== "none" && !st.namesOnly) {
      // How far up from `dir`, whatever is there now: `*/.*` finds `dir` itself, `.*` its parent.
      let depth = 0;
      let up = 0;
      for (const p of pattern.split("/")) {
        if (p === "" || p === ".") continue;
        depth += p === ".." || (p.startsWith(".") && hasGlob(p) && globPart(p, "..")) ? -1 : 1;
        up = Math.max(up, -depth);
      }
      if (up > 0) await reaches(under(dir, Array(up).fill("..").join("/")), "/", st);
    }
    // Asked about already, and a look at it may reach another computer.
    if (away) return;
    let n = 0;
    try {
      for await (const match of commands.glob(dir, pattern, async (path) => !(await reaches(path, "/", st)), dots)) {
        // Symlinked folders are followed as bash does (`lin*/x` reaches through `link`); the cap stops loops.
        if (++n > GLOB_LIMIT) {
          // Too many to look at: a part nobody can vouch for.
          st.out.parts.push({ text, argv: null, noRule: true });
          return;
        }
        const path = `${dir}/${match}`;
        // `ls */.*` with a link out of the project among the folders: only its names show, and it ran without a question
        // so far (the table in bash-reading.test.ts); not for `ls -R`, which shows the whole tree there. A link to the project's own folder does not pass: its `..` is above.
        if (isLs && !st.namesOnly && !st.walks && /\/\.\.?$/.test(match) && (await commands.outside(path.replace(/\/\.\.?$/, ""), "/", st.ctx.root))) continue;
        if (!(await reaches(path, "/", st))) {
          // `> .gi*/config`. `ls -d .*` finds `.git` itself every time.
          const git = await paths.gitMetadata(path, "/");
          if (git && (!st.namesOnly || !/[\\/]\.git$/.test(git))) st.out.gitMetadata.push(git);
        }
        // `*` expanding to a file named `-R` or `--pre=x` hands the command an option.
        if (firstGlob === 0 && !paths.isFull(value) && match.startsWith("-")) st.optionLikeGlob = true;
      }
    } catch (err) {
      // The folder does not exist: the glob stays as text, checked above. Anything else: not looked at.
      if (!["ENOENT", "ENOTDIR"].includes((err as NodeJS.ErrnoException).code ?? "")) st.out.parts.push({ text, argv: null, noRule: true });
    }
  }
}

/** Dangerous programs anywhere among the words of a command the checker does not follow. */
function scanDeny(words: Word[], text: string, st: State): void {
  const lits = words.map((w) => (w.dynamic ? "" : w.value));
  for (const pattern of st.ctx.deny) {
    const p = patternWords(pattern);
    for (let i = 0; i < lits.length; i++) {
      if (lits[i] && st.system.commands.dangerName(lits[i]!) === p[0] && denyMatches(lits.slice(i), p, st.system.commands)) {
        st.out.denied.push({ pattern, command: text });
        break;
      }
    }
  }
}
