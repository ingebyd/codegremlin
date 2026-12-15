// SPEC 7: whether a tool call runs at once or needs the user's permission.
//
// | Mode   | Read | Edits in the worktree | bash                          | Outside the worktree |
// | ask    | yes  | ask                   | ask                           | ask (dangerous)      |
// | auto   | yes  | yes                   | allowlisted yes, others ask   | ask (dangerous)      |
// | bypass | yes  | yes                   | yes                           | yes                  |
//
// Dangerous (red card, no «Всегда»): a denylist command, or anything outside the session's worktree.
// Project rules from «Всегда» let through what they cover in ask and auto, never a dangerous call.
//
// A chat (POLISH-222) has no worktree: its file tools take full paths and `bash` runs in the home folder. `read` runs;
// `write`, `edit` and every `bash` call ask in ask and auto (`chat_change` in auto, the allowlist does not count), a
// rule of the chat from «Всегда» lets them through. A path in a protected place (`CallContext.protect`: the daemon's
// data folder, credential stores) is dangerous, `read` too; `.git` internals and denylist commands as in a project.
//
// MCP tools (MCP-048): ask asks every call; auto lets through the tools their server marks read-only
// (`readOnlyHint: true`) and asks the rest; «Всегда» is a project rule on that one tool (`mcpTool`).
//
// Web (WEB-135): `web_search` always runs. `web_fetch` asks in ask; in auto it runs for a URL of this session's
// `web_search` results or the user's messages and asks for any other (layer 4). A target that is not a public http(s)
// one on its own port is dangerous in both (layer 5). A turn that read web content (`CallContext.taint`, layer 3) asks
// before commands, file changes, MCP tools that are not read-only, tasks and memory writes, in ask and auto.
//
// Browser (BRW-157): reading the page (`browser_read`, `browser_find`, `browser_scroll`, `browser_screenshot`,
// `browser_console`, `browser_network`, `browser_tabs`) always runs. `browser_navigate` is decided like `web_fetch`, but
// a loopback address (a dev server) runs in auto without asking and a port is no reason by itself; a private address
// or another scheme is dangerous. `browser_click` asks in ask. `browser_type`, and `browser_key` with keys that type or
// may send a form, ask in ask and auto (`browser_input`), never with «Всегда».
//
// Point edits of a drawing (CNV-170): `design_edit`, `design_insert`, `design_remove` are decided like `edit` of their
// `file` in a session with a folder. In a chat they run like `design_write`: the tool itself reaches only the chat's own
// drawings folder under `GREMLIN_HOME`.
//
// The canvas (CNV-171): `canvas_read` and `canvas_show` only read a canvas of the session's root or open it in the
// panel. The tools that change a canvas are decided like `edit` of the canvas file (`args.canvas`, its default name) in
// a session with a folder, and run like `design_write` in a chat (the store reaches only its drawings folder).
import { execFile, spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { canvasArg, CANVAS_WRITE_TOOLS } from "../canvas/tools.ts";
import { fullPath, resolvePath } from "../tools/common.ts";
import { isRoleId, roleDef } from "../roles.ts";
import { platform, type HostPlatform } from "../platform/index.ts";
import type { McpScope, PermissionMode, PermissionReason, PermissionRule, RoleId, RoleWrites } from "../protocol.ts";
import { isIP } from "node:net";
import { addressKind, isLoopbackName } from "../web/address.ts";
import { addressesOf, bareHost, inspectTarget, parseUrl, type Resolver, systemResolver } from "../web/net.ts";
import { analyzeBash, type AnalyzeContext, type BashAnalysis } from "./analyze.ts";
import { gitMetadataPath, physicalPath, protectedPath } from "./paths.ts";
import { commandRule, hasUnsafeArgs, isValidPattern, patternWords, programName, sameRule, startsWith } from "./rules.ts";
import type { PermissionRules } from "./store.ts";

/** The system whose paths and commands a call is checked by (WIN-248). */
export type CallSystem = Pick<HostPlatform, "paths" | "commands">;

export interface CallContext {
  mode: PermissionMode;
  tool: string;
  /** Validated tool arguments. */
  args: unknown;
  /** The session's working folder (relative paths and bash start here). */
  cwd: string;
  /** The session's worktree (`cwd` for an in-place session): the area it may touch freely. */
  scope: string;
  /** The project key the project rules are filed under. */
  project: string;
  /** The call is of an MCP tool of the session (`tool` is its pi name `mcp__<server>__<tool>`). */
  mcp?: { server: string; scope: McpScope; tool: string; readOnly: boolean };
  /**
   * For `web_fetch` (WEB-135) and `browser_navigate` (BRW-157): whether a URL came from this session's search results or the user's messages
   * (`known`), and whether the user let this URL through on a card in this turn (`consented`).
   */
  web?: {
    known: (url: URL) => boolean;
    consented?: (url: URL) => boolean;
    /**
     * `browser_navigate` (BRW-157): the URL's origin is one of a dev server of the session or of a URL the user gave. A
     * dev server's origin counts only while its own processes still listen on its port (BRW-164), checked now.
     */
    local?: (url: URL) => boolean | Promise<boolean>;
    resolve?: Resolver;
    signal?: AbortSignal;
  };
  /**
   * The session is a chat (POLISH-113): no folder; the point edits of a drawing reach only its drawings folder. Its file
   * tools (POLISH-222) take full paths only, `cwd` is the user's home folder (where `bash` runs and `~` leads) and
   * `scope` is `/`: `read` runs, `write`, `edit` and `bash` ask in every mode but Bypass.
   */
  chat?: boolean;
  /**
   * A chat's protected places (POLISH-222): the daemon's data folder and the stores of the user's credentials, absolute.
   * A file call or a command that reaches one is dangerous (`sensitive_path`), `read` included.
   */
  protect?: readonly string[];
  /** The turn read web content (WEB-135, layer 3): the `web_tainted` reason its risky calls are asked with. */
  taint?: PermissionReason;
  /**
   * The session's role does not write code (ROLE-186): `none` (Ревьюер) or `plan` (PM: `.md` files only). Calls that
   * change other files ask (`role_limit`) in ask and auto, with no «Всегда».
   */
  roleLimit?: { role: RoleId; writes: Exclude<RoleWrites, "any"> };
  /** The system a command is checked for: this one's by default, a test gives another's. */
  system?: CallSystem;
}

export type Decision =
  | { allow: true }
  | {
      allow: false;
      dangerous: boolean;
      reasons: PermissionReason[];
      /** What «Всегда» would add; absent when not offered. */
      alwaysRules?: PermissionRule[];
    };

/**
 * Tools that only read, or only manage the session's own chips and subagents (CHIP-217: a subagent's own calls are
 * checked under the session's mode): never asked about. `ask_user` (CHAT-097) asks
 * the user anyway; `chapter` (PANEL-092) only marks a stage of the work; `update_plan` (CHAT-098) only shows a
 * list; `propose_chip` (CHAT-099) only shows a card, the user starts the chip;
 * `turn_summary` (CHAT-100) only shows the turn's summary. Code Mode (MCP-050):
 * `script` itself only runs code in the sandbox (each call it makes is checked like a direct call), and
 * `mcp_search` / `mcp_describe` only read the session's MCP tool list. `memory_read` / `memory_write` (MEM-128) touch
 * only the daemon's own memory files, which the user sees and edits; `chats_search` / `chat_read` (MEM-129) only read
 * the user's own chats. `design_list` / `design_read` (DES-142) only read the drawing knowledge embedded in the daemon;
 * `design_write` writes only an `.html` file into the chat's own drawings folder under `GREMLIN_HOME`; `design_show`
 * (DES-144) only opens a drawing of the session's own drawings root in the preview; `canvas_read` / `canvas_show`
 * (CNV-171) only read a canvas of that root or open it on «Холст». `tools_enable` (TOOL-173) only puts a
 * tool group's definitions and rules in the session's next requests: each call of a group's tool is checked as before.
 * `skill_read` (ROLE-186) only reads a document of the session's role embedded in the daemon. `color_contrast` (ROLE-191) only computes.
 * `role_switch` (ROLE-197) to a role with no more rights only narrows the next turn; to a wider one it asks the user
 * itself, in every mode (`RoleSwitchRequest`). The image tools (IMG-202) only ask the user's local image servers (a
 * generation does not ask, a decision of the user) or stop one the daemon started; `image_server_start` is asked below.
 */
const ALWAYS_ALLOWED = new Set(["browser_read", "browser_find", "browser_scroll", "browser_screenshot", "browser_console", "browser_network", "browser_tabs", "start_task", "message_task", "list_tasks", "start_subagent", "list_subagents", "ask_user", "ask_parent", "notify_parent", "chapter", "update_plan", "propose_chip", "turn_summary", "script", "mcp_search", "mcp_describe", "memory_read", "memory_write", "chats_search", "chat_read", "web_search", "design_list", "design_read", "design_write", "design_show", "tools_enable", "canvas_read", "canvas_show", "skill_read", "color_contrast", "role_switch", "image_servers", "image_server_stop", "image_models", "image_generate", "image_free"]);
const FILE_EDIT_TOOLS = new Set(["write", "edit"]);
/**
 * Stores of the user's credentials in the home folder (POLISH-222): a chat's protected places next to the daemon's own
 * folders. Relative to the home folder. The app's default and former data folders and its window's data (the built-in
 * browser's sign-ins) count whatever `GREMLIN_HOME` says.
 */
export const CHAT_PROTECTED: readonly string[] = [
  ".ssh", ".gnupg", ".aws", ".azure", ".config/gcloud", ".config/gh", ".kube", ".docker/config.json", ".netrc",
  ".git-credentials", ".npmrc", ".pypirc", ".omlx/settings.json", ".password-store", ".local/share/keyrings", ".config/op",
  ".cargo/credentials", ".cargo/credentials.toml", ".terraform.d/credentials.tfrc.json", ".zsh_history", ".bash_history",
  ".code-gremlin", ".coding-agent", "Library/Application Support/Code Gremlin", "Library/Application Support/desktop",
  "Library/Keychains", "Library/Cookies", "Library/Application Support/Google/Chrome", "Library/Application Support/Firefox",
  // git-credential-store's second file (REL-224); `chatProtectedPaths` adds the one `XDG_CONFIG_HOME` names.
  ".config/git/credentials",
];

/**
 * A chat's protected places in `home` (POLISH-222): `CHAT_PROTECTED`, and git's credential store under
 * `XDG_CONFIG_HOME`: an absolute folder as it is, a relative one from the home folder, where a chat's commands start
 * (git takes it from its own folder).
 */
export function chatProtectedPaths(home: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const out = [...CHAT_PROTECTED, ...platform.paths.credentials].map((p) => join(home, p));
  // Joined as text, not normalized (codex round 2): `link/..` leads where the filesystem says, `physicalPath` follows it.
  const xdg = env.XDG_CONFIG_HOME;
  if (xdg) out.push(`${isAbsolute(xdg) ? xdg : `${home}/${xdg}`}/git/credentials`);
  return [...new Set(out)];
}

/**
 * Programs a chat's «Всегда» rule may cover (REL-224): each touches only the files its words name, and runs no other
 * program. An interpreter (`node`, `python`), a build tool or `git` (its credential helpers, its configuration) may read
 * a protected file no word names; a program that walks a folder (`rg`, `find`, `du`, `grep -r`) or works out file names itself (`cp a dir/` writes
 * `dir/a`, `diff dir1 dir2` reads their files, `mv` to another volume copies a folder) touches files the check never named, a hard link among them: such a call
 * is allowed once.
 */
const CHAT_RULE_PROGRAMS = new Set([
  "ls", "cat", "head", "tail", "wc", "pwd", "echo", "true", "false", "cd", "pushd", "popd", "grep", "egrep", "fgrep",
  "stat", "which", "mkdir", "rmdir", "touch", "rm", "basename", "dirname", "realpath", "readlink",
]);
/** Short flags that make a program of `CHAT_RULE_PROGRAMS` walk folders (`grep -d recurse` too). */
const CHAT_WALK_LETTERS: Record<string, string> = { grep: "rRd", egrep: "rRd", fgrep: "rRd", ls: "R", rm: "rR" };
/** Long options that walk folders or read a list of more files; GNU takes any unambiguous prefix (`--rec`, `--files0`). */
const CHAT_WALK_LONGS = ["--recursive", "--dereference-recursive", "--directories", "--archive", "--files0-from", "--files-from"];

/** Whether a chat's rule may cover `argv` (REL-224): a program of `CHAT_RULE_PROGRAMS` that walks no folder and reads no list of files. */
function chatRuleCommand(argv: readonly string[], commands: CallSystem["commands"]): boolean {
  const name = programName(argv[0] ?? "", commands);
  if (!CHAT_RULE_PROGRAMS.has(name)) return false;
  // grep adds the options of `GREP_OPTIONS` (macOS grep still reads it), which `bash` inherits: `-r` may hide there.
  if (CHAT_WALK_LETTERS[name]?.includes("d") && process.env.GREP_OPTIONS) return false;
  const letters = CHAT_WALK_LETTERS[name] ?? "";
  // Every word, also after `--`: it may be an option's value (`grep -e -- -r`), and a doubt only costs the rule.
  for (const a of argv.slice(1)) {
    if (a === "--") continue;
    if (a.startsWith("--")) {
      const opt = a.split("=", 1)[0]!;
      if (opt.length > 2 && CHAT_WALK_LONGS.some((full) => full.startsWith(opt))) return false;
    } else if (a.startsWith("-") && [...a.slice(1)].some((c) => letters.includes(c))) return false;
  }
  return true;
}

/** Point edits of a drawing (CNV-170): their file is `args.file`, trimmed as the tool trims it. */
const DESIGN_EDIT_TOOLS = new Set(["design_edit", "design_insert", "design_remove"]);

/** Calls a turn that read web content asks about (WEB-135, layer 3): they act, or reach other sessions or memory. */
export function taintedCall(call: Pick<CallContext, "tool" | "mcp"> & { args?: unknown }): boolean {
  if (call.mcp) return !call.mcp.readOnly;
  if (call.tool === "dev_server") return devServerStart(call.args) !== null;
  if (call.tool === "image_server_start") return true;
  if (CANVAS_WRITE_TOOLS.has(call.tool)) return true;
  return ["bash", "write", "edit", "design_write", "design_edit", "design_insert", "design_remove", "start_task", "message_task", "start_subagent", "memory_write"].includes(call.tool);
}

export async function decide(call: CallContext, rules: PermissionRules, home: string = homedir()): Promise<Decision> {
  if (call.mode === "bypass") return { allow: true };
  // A chat's `~` is its `cwd` (POLISH-222): the home folder its tools and commands use.
  if (call.chat) {
    home = call.cwd;
    // A path the tool refuses (relative, POLISH-222): no card, the model reads the error and fixes the call.
    if ((call.tool === "read" || FILE_EDIT_TOOLS.has(call.tool)) && chatToolPath(call, (call.args as { path?: unknown } | null | undefined)?.path) === null) return { allow: true };
  }
  const decision = await decideMode(call, rules, home);
  const extra: PermissionReason[] = [];
  if (call.taint && taintedCall(call)) extra.push(call.taint);
  if (call.roleLimit && (await changesFiles(call, rules, home))) extra.push({ code: "role_limit", params: { role: call.roleLimit.role, tool: call.tool } });
  if (extra.length === 0) return decision;
  // No «Всегда» on such a card: the page may have steered the call (a rule would outlive the turn), and a rule made in a
  // read-only role would let the call through in every other session of the project.
  if (decision.allow) return { allow: false, dangerous: false, reasons: extra };
  return { allow: false, dangerous: decision.dangerous, reasons: [...decision.reasons, ...extra] };
}

/**
 * Commands a read-only role (ROLE-186) runs without asking: they only look at files and git history. Tests, type checks
 * and builds run the project's code, which may write anything: they ask.
 */
const READ_ONLY_COMMANDS: readonly string[] = [
  "ls", "cat", "head", "tail", "wc", "pwd", "echo", "true", "false", "cd", "grep", "rg", "find", "tree", "stat", "which", "diff",
  "git status", "git diff", "git log", "git show", "git blame",
];
/**
 * Arguments that make a read-only command write a file or run another program (`find -delete`, `find -exec`,
 * `git diff --output=f`, `git diff --ext-diff`, `rg --pre cmd`, `rg --hostname-bin cmd`, `tree -o f`); `=` forms count
 * by their name. `file` is not among the commands: `file -C` writes a compiled magic file.
 */
const WRITING_ARGS = new Set(["-delete", "-fprint", "-fprint0", "-fprintf", "-fls", "-exec", "-execdir", "-ok", "-okdir", "--output", "--ext-diff", "--textconv", "--pre", "--pre-glob", "--hostname-bin"]);

/**
 * The analysis of `command` for `call`, made once per decision (ROLE-186): the mode's check and the role's look at the
 * same command, and an analysis expands globs and looks at the disk.
 */
const analyses = new WeakMap<CallContext, Map<string, Promise<BashAnalysis>>>();
function analyzeOnce(call: CallContext, command: string, ctx: AnalyzeContext): Promise<BashAnalysis> {
  let own = analyses.get(call);
  if (!own) analyses.set(call, (own = new Map()));
  const key = JSON.stringify([command, ctx.cwd, ctx.root, ctx.home, ctx.deny, ctx.protect ?? []]);
  let made = own.get(key);
  if (!made) own.set(key, (made = analyzeBash(command, ctx)));
  return made;
}

/** A chat's protected places (POLISH-222) as the filesystem has them, made once per decision. */
const protectedRoots = new WeakMap<CallContext, Promise<string[]>>();
function protectOf(call: CallContext): Promise<string[]> {
  let made = protectedRoots.get(call);
  if (!made) {
    made = Promise.all((call.protect ?? []).map((p) => systemOf(call).paths.physical(p).catch(() => p)));
    protectedRoots.set(call, made);
  }
  return made;
}

const systemOf = (call: CallContext): CallSystem => call.system ?? platform;

/** The full path a chat's file tool works on (POLISH-222), or null when the tool refuses it (relative, not a string). */
function chatToolPath(call: CallContext, path: unknown): string | null {
  if (typeof path !== "string") return null;
  try {
    return fullPath(call.cwd, path);
  } catch {
    return null;
  }
}

/** Whether `call` may change files its role does not write (ROLE-186, `CallContext.roleLimit`). */
async function changesFiles(call: CallContext, rules: PermissionRules, home: string): Promise<boolean> {
  // An MCP tool its server does not mark read-only may write; a task (a chip) or a message to one may work as another role.
  if (call.mcp) return !call.mcp.readOnly;
  if (call.tool === "start_task" || call.tool === "message_task") return true;
  // A subagent (CHIP-217) works as its own role: one that writes nothing changes no files (the default role, `coder`, writes).
  if (call.tool === "start_subagent") {
    const role = (call.args as { role?: unknown } | null | undefined)?.role;
    const id = typeof role === "string" && role.trim() ? role.trim() : "coder";
    return !isRoleId(id) || roleDef(id).writes !== "none";
  }
  if (FILE_EDIT_TOOLS.has(call.tool)) {
    if (call.roleLimit?.writes !== "plan") return true;
    // PM writes its plan documents: a Markdown file, as the filesystem has it (a link named `.md` to code is code, and
    // a file with another hard link may be code under its other name).
    const path = typeof (call.args as { path?: unknown } | null | undefined)?.path === "string" ? (call.args as { path: string }).path : "";
    const real = await platform.paths.physicalNear(call.chat ? (chatToolPath(call, path) ?? "") : resolvePath(call.cwd, path), call.cwd);
    if (real === null) return true;
    if (!/\.md$/i.test(real)) return true;
    const links = await stat(real).then((st) => st.nlink, () => 1);
    return links > 1;
  }
  if (DESIGN_EDIT_TOOLS.has(call.tool) || CANVAS_WRITE_TOOLS.has(call.tool)) return !call.chat;
  if (call.tool === "dev_server") return devServerStart(call.args) !== null;
  // A git ComfyUI runs its own Python code (IMG-202, codex round 1).
  if (call.tool === "image_server_start") return true;
  if (call.tool !== "bash") return false;
  const command = typeof (call.args as { command?: unknown } | null | undefined)?.command === "string" ? (call.args as { command: string }).command : "";
  const analysis = await analyzeOnce(call, command, { cwd: call.cwd, root: await systemOf(call).paths.physical(call.scope), home, deny: rules.denyList(), protect: await protectOf(call), system: systemOf(call) });
  if (analysis.writes.length > 0) return true;
  const { commands } = systemOf(call);
  const readOnly = READ_ONLY_COMMANDS.map(patternWords);
  const unsafe = analysis.parts.some((p) => {
    if (!p.argv || p.noRule) return true;
    if (p.argv.slice(1).some((a) => WRITING_ARGS.has(a.split("=")[0]!))) return true;
    if (programName(p.argv[0]!, commands) === "tree" && p.argv.includes("-o")) return true;
    return !readOnly.some((r) => startsWith(p.argv!, r, commands));
  });
  if (unsafe) return true;
  // Git runs helpers its configuration names (REL-193): an external diff program, a textconv filter, a clean filter,
  // an fsmonitor hook, a signature program, a submodule's own git. A git part runs only when no helper it would start
  // is configured where it runs, or its own flags turn them off.
  const program = (p: (typeof analysis.parts)[number]) => programName(p.argv![0]!, commands);
  const git = analysis.parts.filter((p) => program(p) === "git");
  if (git.length === 0) return false;
  // A `cd` may take the git command to another repository, with its own configuration: ask.
  if (analysis.parts.some((p) => program(p) === "cd" || program(p) === "pushd")) return true;
  // Each git program as the command names it (`git` from PATH, `/usr/bin/git`): another git reads other system settings.
  for (const bin of new Set(git.map((p) => p.argv![0]!))) {
    const helpers = await gitHelpers(call.cwd, bin, process.env, call.scope);
    if (helpers.always || (helpers.diff && git.some((p) => p.argv![0] === bin && !diffHelpersOff(p.argv!)))) return true;
  }
  return false;
}

/** Whether `arg` is `long` or an abbreviation git takes for it (`--ext-d` for `--ext-diff`). */
function longOption(arg: string, long: string): boolean {
  const name = arg.split("=")[0]!;
  return name.length > 3 && long.startsWith(name);
}

/**
 * Whether a read-only git command's own flags turn off the diff helpers its configuration may name (REL-193): `diff`,
 * `show` and `log` run no external diff or textconv filter with `--no-ext-diff --no-textconv` right after the
 * subcommand and nothing that turns one on again, `blame` no textconv filter with `--no-textconv` first; `status` runs neither unless a verbose flag shows a
 * diff. Abbreviated options count as git reads them.
 */
function diffHelpersOff(argv: readonly string[]): boolean {
  const args = argv.slice(2);
  const on = (long: string) => args.some((a) => longOption(a, long));
  // Right after the subcommand (codex round 1): elsewhere the word may be a path after `--` or another option's value.
  const first = new Set(args.slice(0, 2));
  switch (argv[1]) {
    case "diff":
    case "show":
    case "log":
      return first.has("--no-ext-diff") && first.has("--no-textconv") && !on("--ext-diff") && !on("--textconv");
    case "blame":
      return args[0] === "--no-textconv" && !on("--textconv");
    case "status":
      return !args.some((a) => (/^-[A-Za-z]+$/.test(a) && a.includes("v")) || longOption(a, "--verbose"));
    default:
      return false;
  }
}

/**
 * Configuration keys that make a read-only git command run another program (REL-193). Diff helpers (an external diff,
 * a diff driver's command, a textconv filter) have flags that turn them off; the rest have none: a clean filter (a
 * diff or status of a changed file runs it), an fsmonitor hook, a signature program (`--show-signature`,
 * `log.showSignature`), and an initialized submodule (status and diff run git in it, with its own configuration).
 */
const GIT_HELPER_KEYS = "^(diff\\.external|diff\\..+\\.(textconv|command)|core\\.fsmonitor|filter\\..+\\.(clean|smudge|process)|gpg\\.program|gpg\\..+\\.program|submodule\\..+\\.url|core\\.alternaterefscommand|extensions\\.partialclone|remote\\..+\\.promisor)$";
const DIFF_HELPER = /^diff\./;

/**
 * Which helper programs `git` (the program word of the command), run in `cwd` with the daemon's environment (which bash
 * inherits), may start (REL-193): `diff`, those the command's flags can turn off (`GIT_EXTERNAL_DIFF` too); `always`,
 * those they cannot: `GIT_HELPER_KEYS` (`core.fsmonitor` only when it names a program, not a boolean), a
 * `post-index-change` hook (status may write the index), a gitlink in the index. Configuration of every scope counts,
 * includes too; a git that cannot answer counts as one that may start both. The checks themselves start no helper:
 * the index is read only once the configuration names none, with fsmonitor off.
 */
export async function gitHelpers(cwd: string, git = "git", given: NodeJS.ProcessEnv = process.env, scope = cwd): Promise<{ diff: boolean; always: boolean }> {
  const unsure = { diff: true, always: true };
  const bin = platform.commands.runnable(git, cwd, scope);
  if (bin === null) return unsure;
  // `GIT_CONFIG` makes `git config` read that one file, while diff, show and log read the usual ones (codex round 2).
  const { GIT_CONFIG: _, ...env } = given;
  const run = (args: string[]) =>
    new Promise<{ code: number | null; stdout: string }>((resolve) => {
      execFile(bin, args, { cwd, env, timeout: 5000, windowsHide: true }, (error, stdout) => {
        const code = error ? (typeof (error as { code?: unknown }).code === "number" ? (error as { code: number }).code : null) : 0;
        resolve({ code, stdout: error ? "" : stdout });
      });
    });
  const config = await run(["config", "--get-regexp", GIT_HELPER_KEYS]);
  // Exit 1: no such key.
  if (config.code !== 0 && config.code !== 1) return unsure;
  let diff = Boolean(env.GIT_EXTERNAL_DIFF);
  for (const line of config.stdout.split("\n").filter(Boolean)) {
    const space = line.indexOf(" ");
    const key = space < 0 ? line : line.slice(0, space);
    const value = space < 0 ? "" : line.slice(space + 1).trim();
    if (DIFF_HELPER.test(key)) diff = true;
    else if (key !== "core.fsmonitor" || !/^(true|false|yes|no|on|off|1|0|)$/i.test(value)) return { diff, always: true };
  }
  // Outside a repository (128) git reads no index and runs no hook.
  const hook = await run(["rev-parse", "--path-format=absolute", "--git-path", "hooks/post-index-change"]);
  if (hook.code === 128) return { diff, always: false };
  if (hook.code !== 0) return unsure;
  if (await access(hook.stdout.trim(), constants.X_OK).then(() => true, () => false)) return { diff, always: true };
  // A gitlink in the index (a submodule, also one without `.gitmodules` or its `url`, security review): status and diff
  // may run git in its folder, with that repository's own configuration. The whole index (`:/`), also from a subfolder;
  // read as it comes, up to the first gitlink.
  const gitlink = await new Promise<boolean | null>((resolve) => {
    const child = spawn(bin, ["-c", "core.fsmonitor=false", "ls-files", "--stage", "--", ":/"], { cwd, env, stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
    let rest = "";
    let found = false;
    const timer = setTimeout(() => child.kill(), 5000);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      const lines = (rest + chunk).split("\n");
      rest = lines.pop()!;
      if (!found && lines.some((l) => l.startsWith("160000 "))) {
        found = true;
        child.kill();
      }
    });
    child.on("error", () => resolve(null));
    child.on("close", (code) => {
      clearTimeout(timer);
      if (!found && rest.startsWith("160000 ")) found = true;
      resolve(found ? true : code === 0 ? false : null);
    });
  });
  if (gitlink === null) return unsure;
  return { diff, always: gitlink };
}

/**
 * `web_fetch` (WEB-135): the target first (layer 5), then the mode and the URL's origin (layer 4). A host name is
 * resolved only for a URL the user gave, a search found, or the user let through on a card: a made-up name could carry
 * data out through DNS. Once the user agrees to such a URL, the call is decided again (`checkPermission`) and a name
 * that resolves to a local address then gets its own dangerous card.
 */
async function decideWebFetch(call: CallContext): Promise<Decision> {
  const url = parseUrl((call.args as { url?: unknown } | null | undefined)?.url);
  // Not an URL: the tool refuses it without going anywhere.
  if (!url) return { allow: true };
  url.hash = "";
  const known = call.web?.known(url) ?? false;
  const consented = call.web?.consented?.(url) ?? false;
  const resolve = consented || (call.mode === "auto" && known) ? (call.web?.resolve ?? systemResolver) : undefined;
  const danger = await inspectTarget(url, resolve, call.web?.signal);
  if (danger.length > 0) return { allow: false, dangerous: true, reasons: danger };
  if (consented) return { allow: true };
  if (call.mode === "ask") return { allow: false, dangerous: false, reasons: [{ code: "ask_mode", params: { tool: call.tool } }] };
  if (known) return { allow: true };
  return { allow: false, dangerous: false, reasons: [{ code: "web_url_unknown", params: { url: url.href } }] };
}

/** Keys of `browser_key` that only move (focus, scroll, a menu's item): no text goes in, no form is sent. */
const MOVING_KEYS = new Set(["tab", "escape", "esc", "arrowup", "arrowdown", "arrowleft", "arrowright", "up", "down", "left", "right", "home", "end", "pageup", "pagedown"]);

/** Whether `keys` of `browser_key` only move: each press a moving key, with shift at most. */
export function movingKeys(keys: unknown): boolean {
  if (typeof keys !== "string" || keys.trim() === "") return false;
  for (const combo of keys.trim().split(/\s+/)) {
    const parts = combo.split("+");
    const key = parts.pop()!.toLowerCase();
    if (!MOVING_KEYS.has(key)) return false;
    if (parts.some((m) => m.toLowerCase() !== "shift")) return false;
  }
  return true;
}

/** The URL argument of `browser_navigate` as the window takes it (trimmed), and whether it is a history step. */
export function browserNavigateTarget(raw: unknown): { history: boolean; url: URL | null } {
  const text = typeof raw === "string" ? raw.trim() : raw;
  if (text === "back" || text === "forward") return { history: true, url: null };
  return { history: false, url: parseUrl(text) };
}

const askMode = (call: CallContext): Decision => ({ allow: false, dangerous: false, reasons: [{ code: "ask_mode", params: { tool: call.tool } }] });

/**
 * `browser_navigate` (BRW-157), like `web_fetch`: `back` and `forward` go where the browser was; a loopback address
 * (`localhost`, 127.0.0.1, `[::1]`, a name whose every address is loopback) runs in auto, asks in ask, and once the
 * session read web content (`taint`) runs in auto only on the origin of a dev server of the session or of a URL the
 * user gave (a page must not steer the agent to the user's local services); another non-public address or a scheme
 * other than http(s) is dangerous; a public one runs in auto when it came from the user or a search, fragment included
 * (the page reads the fragment), else asks. A name is resolved only for such a URL or one the user let through on a
 * card (layer 4). The browser resolves the name again when it loads (and follows redirects itself): this check is the
 * daemon's, the browser's own rules are BRW-154's. A name that does not resolve here asks (`web_unresolved`): the
 * browser's own lookup may still succeed.
 */
async function decideBrowserNavigate(call: CallContext): Promise<Decision> {
  const target = browserNavigateTarget((call.args as { url?: unknown } | null | undefined)?.url);
  if (target.history) return call.mode === "ask" ? askMode(call) : { allow: true };
  const url = target.url;
  // Not an URL: the window refuses it without going anywhere.
  if (!url) return { allow: true };
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { allow: false, dangerous: true, reasons: [{ code: "web_scheme", params: { url: url.href, scheme: url.protocol.replace(/:$/, "") } }] };
  }
  const consented = call.web?.consented?.(url) ?? false;
  const known = call.web?.known(url) ?? false;
  const host = bareHost(url);
  // Trust only names Chromium itself maps to this machine; an alias such as `ip6-localhost` goes through the normal
  // provenance and address checks (BRW-164): the resolver may send it elsewhere.
  let loopback = isLoopbackName(host) || (isIP(host) !== 0 && addressKind(host) === "loopback");
  if (!loopback && isIP(host) !== 0 && addressKind(host) !== null) {
    return { allow: false, dangerous: true, reasons: [{ code: "web_local_address", params: { url: url.href, host, address: host } }] };
  }
  if (!loopback && isIP(host) === 0 && (consented || (call.mode === "auto" && known))) {
    // Every address of the name: one private address among loopback ones is still a private target.
    const addresses = await addressesOf(url, call.web?.resolve ?? systemResolver, call.web?.signal).catch(() => null);
    // Not resolved here (no answer in time, an error): the browser's own lookup may still succeed, so the target is
    // unchecked. The user decides, unless they already did.
    if (addresses === null || addresses.length === 0) {
      if (!consented) return { allow: false, dangerous: false, reasons: [{ code: "web_unresolved", params: { url: url.href, host } }] };
    } else {
      const bad = addresses.find((a) => addressKind(a.address) !== null && addressKind(a.address) !== "loopback");
      if (bad) return { allow: false, dangerous: true, reasons: [{ code: "web_local_address", params: { url: url.href, host, address: bad.address } }] };
      // A loopback answer next to public ones: the browser may pick it, so the name counts as this machine.
      loopback = addresses.some((a) => addressKind(a.address) === "loopback");
    }
  }
  if (consented) return { allow: true };
  if (call.mode === "ask") return askMode(call);
  if (loopback) {
    if (call.taint && !((await call.web?.local?.(url)) ?? false)) return { allow: false, dangerous: false, reasons: [call.taint] };
    return { allow: true };
  }
  if (known) return { allow: true };
  return { allow: false, dangerous: false, reasons: [{ code: "web_url_unknown", params: { url: url.href } }] };
}

/**
 * `browser_type`, `browser_key` and a `browser_click` with `submit` (BRW-157): text into a page, or keys or a click
 * that may send a form, ask in ask and auto.
 */
function decideBrowserInput(call: CallContext): Decision {
  const args = (call.args ?? {}) as Record<string, unknown>;
  if (call.tool === "browser_key" && movingKeys(args.keys)) {
    return call.mode === "ask" ? { allow: false, dangerous: false, reasons: [{ code: "ask_mode", params: { tool: call.tool } }] } : { allow: true };
  }
  const params: Record<string, string> = { tool: call.tool };
  if (typeof args.ref === "string") params.ref = args.ref.slice(0, 40);
  if (call.tool === "browser_key" && typeof args.keys === "string") params.keys = args.keys.slice(0, 200);
  if (args.submit === true) params.submit = "true";
  return { allow: false, dangerous: false, reasons: [{ code: "browser_input", params }] };
}

/**
 * A `dev_server` call that runs a command (BRW-155): its command and the folder it runs in (relative to the session's).
 * `null` for the other actions: they only read the session's servers or stop them.
 */
function devServerStart(args: unknown): { command: string; cwd?: string } | null {
  const a = (args ?? {}) as Record<string, unknown>;
  if (a.action !== "start") return null;
  return { command: typeof a.command === "string" ? a.command : "", ...(typeof a.cwd === "string" && a.cwd.length > 0 ? { cwd: a.cwd } : {}) };
}

async function decideMode(call: CallContext, rules: PermissionRules, home: string): Promise<Decision> {
  if (ALWAYS_ALLOWED.has(call.tool)) return { allow: true };
  if (call.chat && (DESIGN_EDIT_TOOLS.has(call.tool) || CANVAS_WRITE_TOOLS.has(call.tool)) && !call.mcp) return { allow: true };
  // `dev_server` (BRW-155): `start` is a command like `bash`'s, run in its folder; the other actions are not asked about.
  if (call.tool === "dev_server" && !call.mcp) {
    const start = devServerStart(call.args);
    if (!start) return { allow: true };
    return await decideCommand(call, rules, home, start.command, start.cwd);
  }
  // `image_server_start` (IMG-202): starts an installed image server, like a dev server's start: asked in ask mode
  // («Всегда» lets it through in the project), runs in auto.
  if (call.tool === "image_server_start" && !call.mcp) {
    if (call.mode !== "ask" || rules.projectRules(call.project).some((r) => r.kind === "tool" && r.tool === call.tool)) return { allow: true };
    return { allow: false, dangerous: false, reasons: [{ code: "ask_mode", params: { tool: call.tool } }], alwaysRules: [{ kind: "tool", tool: call.tool }] };
  }
  if (call.tool === "web_fetch" && !call.mcp) return await decideWebFetch(call);
  if (call.tool === "browser_navigate" && !call.mcp) return await decideBrowserNavigate(call);
  if ((call.tool === "browser_type" || call.tool === "browser_key") && !call.mcp) return decideBrowserInput(call);
  if (call.tool === "browser_click" && !call.mcp) {
    // A click that may send a form (`submit: true`, after the window refused it as a submit button) asks like typing.
    if ((call.args as { submit?: unknown } | null | undefined)?.submit === true) return decideBrowserInput(call);
    return call.mode === "ask" ? askMode(call) : { allow: true };
  }
  const root = await physicalPath(call.scope);
  const projectRules = rules.projectRules(call.project);
  const args = (call.args ?? {}) as Record<string, unknown>;

  if (call.mcp) {
    const { server, scope, tool, readOnly } = call.mcp;
    // The rule names the tool itself (its server's scope and name, the tool's own name), not the model's
    // name for it: a project server of the same name as a global one is another tool.
    if (projectRules.some((r) => r.kind === "mcpTool" && r.scope === scope && r.server === server && r.tool === tool)) return { allow: true };
    if (call.mode === "auto" && readOnly) return { allow: true };
    return {
      allow: false,
      dangerous: false,
      reasons: [{ code: call.mode === "ask" ? "mcp_tool" : "mcp_not_read_only", params: { server, tool } }],
      alwaysRules: [{ kind: "mcpTool", scope, server, tool }],
    };
  }

  // A chat's file tools (POLISH-222): full paths, no worktree; every change and command asks.
  if (call.chat && (call.tool === "read" || FILE_EDIT_TOOLS.has(call.tool))) {
    const path = chatToolPath(call, args.path);
    // A relative path: the tool refuses it, nothing is read or written.
    if (path === null) return { allow: true };
    const hit = await protectedPath(path, "/", await protectOf(call));
    if (hit) return { allow: false, dangerous: true, reasons: [{ code: "sensitive_path", params: { path: hit } }] };
    // A file with another hard link: its other name may be in a protected place, which no path check sees.
    const real = await physicalPath(path).catch(() => path);
    if (await stat(real).then((st) => st.isFile() && st.nlink > 1, () => false)) return { allow: false, dangerous: true, reasons: [{ code: "hard_link", params: { path: real } }] };
    if (call.tool === "read") return { allow: true };
    const git = await gitMetadataPath(path, "/");
    if (git) return { allow: false, dangerous: true, reasons: [{ code: "git_metadata", params: { path: git } }] };
    if (projectRules.some((r) => r.kind === "edit")) return { allow: true };
    return {
      allow: false,
      dangerous: false,
      reasons: [{ code: call.mode === "ask" ? "ask_mode" : "chat_change", params: { tool: call.tool } }],
      alwaysRules: [{ kind: "edit" }],
    };
  }

  if (call.tool === "read" || FILE_EDIT_TOOLS.has(call.tool) || DESIGN_EDIT_TOOLS.has(call.tool) || CANVAS_WRITE_TOOLS.has(call.tool)) {
    const path = DESIGN_EDIT_TOOLS.has(call.tool)
      ? typeof args.file === "string"
        ? args.file.trim()
        : ""
      : CANVAS_WRITE_TOOLS.has(call.tool)
        ? canvasArg(args.canvas)
        : typeof args.path === "string"
          ? args.path
          : "";
    const outside = await platform.paths.outside(resolvePath(call.cwd, path), "/", root);
    if (outside) return { allow: false, dangerous: true, reasons: [{ code: "outside_worktree", params: { path: outside } }] };
    if (call.tool === "read") return { allow: true };
    // An in-place session has `.git` inside its folder: its config and hooks are code for later git commands.
    const git = await gitMetadataPath(resolvePath(call.cwd, path), "/");
    if (git) return { allow: false, dangerous: true, reasons: [{ code: "git_metadata", params: { path: git } }] };
    if (call.mode === "auto") return { allow: true };
    if (projectRules.some((r) => r.kind === "edit")) return { allow: true };
    return {
      allow: false,
      dangerous: false,
      reasons: [{ code: "ask_mode", params: { tool: call.tool } }],
      alwaysRules: [{ kind: "edit" }],
    };
  }

  if (call.tool === "bash") return await decideCommand(call, rules, home, typeof args.command === "string" ? args.command : "");

  // A tool these rules do not know: asked about, «Всегда» lets it through in this project.
  if (projectRules.some((r) => r.kind === "tool" && r.tool === call.tool)) return { allow: true };
  return {
    allow: false,
    dangerous: false,
    reasons: [{ code: "unknown_tool", params: { tool: call.tool } }],
    alwaysRules: [{ kind: "tool", tool: call.tool }],
  };
}

/**
 * A shell command (`bash`, `dev_server` start): asked by its parts, the denylist and the paths it reaches. `dir`: the
 * folder it runs in, relative to the session's (`dev_server`'s `cwd`); outside the worktree it is dangerous.
 */
async function decideCommand(call: CallContext, rules: PermissionRules, home: string, command: string, dir?: string): Promise<Decision> {
  const { paths, commands } = systemOf(call);
  const root = await paths.physical(call.scope);
  const projectRules = rules.projectRules(call.project);
  const reasons: PermissionReason[] = [];
  let cwd = call.cwd;
  if (dir !== undefined) {
    cwd = paths.resolve(call.cwd, dir);
    const outside = await paths.outside(cwd, "/", root);
    if (outside) reasons.push({ code: "outside_worktree", params: { path: outside } });
    // A command run inside `.git` (an in-place session has it in its folder) may write git's hooks and config.
    const git = outside ? null : await paths.gitMetadata(cwd, "/");
    if (git) reasons.push({ code: "git_metadata", params: { path: git } });
  }
  const analysis = await analyzeOnce(call, command, { cwd, root, home, deny: rules.denyList(), protect: await protectOf(call), system: systemOf(call) });
  for (const d of analysis.denied) reasons.push({ code: "denylist", params: { pattern: d.pattern, command: d.command } });
  for (const path of analysis.protected) reasons.push({ code: "sensitive_path", params: { path } });
  for (const path of analysis.hardLinks) reasons.push({ code: "hard_link", params: { path } });
  for (const path of analysis.outside) reasons.push({ code: "outside_worktree", params: { path } });
  for (const path of analysis.gitMetadata) reasons.push({ code: "git_metadata", params: { path } });
  const dangerous = reasons.length > 0;
  const allow = rules.allowList().map(patternWords);
  // A chat (POLISH-222) asks about every command in auto too: the allowlist is for a session's own worktree.
  // A chat's rule (REL-224) covers only a command whose files the check sees in its words: an interpreter (`node`,
  // `python`) or `git` may read a protected file no word names.
  const ruleFor = (argv: string[]) => !call.chat || chatRuleCommand(argv, commands);
  const covered = (argv: string[] | null, noRule: boolean): boolean => {
    if (!argv || noRule || hasUnsafeArgs(argv, commands)) return false;
    const full = commands.absolute(argv[0]!, root);
    const fits = (prefix: string[]) => startsWith(argv, prefix, commands) || (full !== null && startsWith([full, ...argv.slice(1)], prefix, commands));
    if (call.mode === "auto" && !call.chat && allow.some(fits)) return true;
    return ruleFor(argv) && projectRules.some((r) => r.kind === "command" && fits(patternWords(r.prefix)));
  };
  const uncovered = analysis.parts.filter((p) => !covered(p.argv, p.noRule));
  // Ask mode (and a chat) asks about every command; a project rule may cover all its parts.
  const needAsk = dangerous || uncovered.length > 0 || ((call.mode === "ask" || call.chat === true) && analysis.parts.length === 0);
  if (!needAsk) return { allow: true };
  if (call.mode === "ask") reasons.push({ code: "ask_mode", params: { tool: call.tool } });
  else if (call.chat) reasons.push({ code: "chat_change", params: { tool: call.tool } });
  for (const p of uncovered) {
    if (p.argv === null) reasons.push({ code: "dynamic_command", params: { command: p.text } });
    else if (call.mode === "auto" && !call.chat) reasons.push({ code: "unknown_command", params: { command: p.text } });
  }
  const decision: Decision = { allow: false, dangerous, reasons };
  // «Всегда» only when every asked part can be a rule that would cover it next time.
  // A rule that would not match its own command (a program path with spaces) is not offered.
  const ruleFits = (argv: string[]) => {
    const rule = commandRule(argv, commands);
    return rule.kind === "command" && isValidPattern(rule.prefix, commands) && startsWith(argv, patternWords(rule.prefix), commands);
  };
  if (!dangerous && uncovered.length > 0 && uncovered.every((p) => p.argv !== null && !p.noRule && !hasUnsafeArgs(p.argv, commands) && ruleFor(p.argv) && ruleFits(p.argv))) {
    const always: PermissionRule[] = [];
    for (const p of uncovered) {
      const rule = commandRule(p.argv!, commands);
      if (!always.some((r) => sameRule(r, rule))) always.push(rule);
    }
    decision.alwaysRules = always;
  }
  return decision;
}
