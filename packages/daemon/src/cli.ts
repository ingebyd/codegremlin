// Command-line client for the daemon (M1): start a session, continue one, or list them.
//
//   bun src/cli.ts "<task>"                                      the same in the current folder (CLI-251), more than one word
//   bun src/cli.ts --cwd <folder> [--model <id>] [--connection <id>] [--in-place] "<task>"
//   bun src/cli.ts --session <id> "<text>"
//   bun src/cli.ts --resume <id>
//   bun src/cli.ts --list
//   bun src/cli.ts --reply <id> --request <request-id> once|always|deny   answer a permission request
//   bun src/cli.ts --reply <id> --request <request-id> <n>|"<text>"     answer the agent's question (CHAT-097)
//   bun src/cli.ts --reply <id> --request <request-id> yes|no           answer the agent's ask for a wider role (ROLE-197)
//   bun src/cli.ts --set-mode <id> ask|auto|bypass
//   bun src/cli.ts --rules
//   bun src/cli.ts --compact <id>                                compact a session's context now (M6)
//   bun src/cli.ts --mcp-login <server> [--project <folder>]    sign in to an HTTP MCP server (OAuth)
//   bun src/cli.ts --mcp-logout <server> [--project <folder>]
//   bun src/cli.ts review [<commit>|<a..b>] [--base <ref>] [--cwd <dir>]  a read-only code review as JSON (CLI-236, cli-review.ts)
//   bun src/cli.ts --version | --help
//
// The packaged app runs the same CLI from its compiled daemon (CLI-234): `code-gremlin-daemon cli <args>` (src/bin.ts).
// With no live daemon in `GREMLIN_HOME/daemon.json` it starts one headless (cli-daemon.ts), which the app attaches to
// later. Sessions it creates carry the origin `cli`.
//
// Machine mode (CLI-235, cli-machine.ts): `--json` / `--json-stream` print JSON, deny every request nobody can answer and
// exit with codes for scripts; `--timeout` stops the turn. The shapes are in USAGE and SPEC 10.1.
//
// `--wait-tasks` (with --cwd, --session or --resume) keeps watching until the session and all its chips
// are idle, printing chip status changes and the session's later turns (its chips' reports).
//
// The daemon port and token come from `GREMLIN_HOME/daemon.json`; `--url` and `GREMLIN_TOKEN` override them.
// Daemon errors arrive as codes (SPEC 8.1); the CLI prints the code, params and detail as is,
// and reports its own connection problems the same way.
import { statSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { parseArgs } from "node:util";
import { AGENTS_GUIDE, forSystem } from "./cli-agents-guide.ts";
import { BAD_ARGUMENT_CODES, EXIT, MachineReport, QUESTION_DENIED_TEXT, denialText, jsonLine, permissionDenial, questionDenial, roleSwitchDenial, type MachineFormat, type MachineResult } from "./cli-machine.ts";
import { parseReviewArgs, runReview, type ReviewRun } from "./cli-review.ts";
import { MCP_USAGE, parseMcpArgs, runMcp } from "./cli-mcp.ts";
import { DaemonStartError, DaemonWaitInterrupted, DaemonWaitTimeout, ensureDaemon, type EnsureOptions, type EnsuredDaemon, type StartFailure } from "./cli-daemon.ts";
import { InvalidDaemonInfo, daemonInfoPath, processAlive, readDaemonInfo } from "./daemon-info.ts";
import { appVersion } from "./version.ts";
import { compareProtocol, supportsCreateDeadline, supportsLan, supportsResumeAck, supportsResumeDropped, supportsReviewTools, supportsRoles, supportsRoleSwitch, unsupportedCreateFields, type CreateField, type DaemonFeatures } from "./protocol-compat.ts";
import type {
  ChatMessage,
  CompactionFallback,
  CompactionInfo,
  LengthCut,
  Params,
  PermissionDecision,
  PermissionMode,
  PermissionRequest,
  QuestionAnswer,
  QuestionRequest,
  RoleId,
  RoleSwitchRequest,
  TaskPlan,
  PermissionRulesState,
  ServerMessage,
  SessionMeta,
  SessionStatus,
  SubagentStatus,
  UserError,
} from "./protocol.ts";
import { PROTOCOL_VERSION, ROLE_IDS } from "./protocol.ts";
import { platform } from "./platform/index.ts";
import { onThisMac, placeOf } from "./server-place.ts";

const FINAL: SessionStatus[] = ["done", "error", "stopped"];
/** After `--timeout` stops the turn, how long the CLI waits for the daemon's `stopped` before it exits anyway. */
const TIMEOUT_GRACE_MS = 10_000;
/** The longest delay `setTimeout` takes. */
const MAX_TIMER_MS = 2_147_483_647;
const RESULT_PREVIEW_LINES = 8;
const RESULT_PREVIEW_CHARS = 600;

/** Options of a run (CLI-235): machine output and a time limit. */
export interface RunOptions {
  /** `--json` or `--json-stream`: machine output, no prompts (requests are denied). */
  machine?: MachineFormat;
  /** `--timeout`: seconds until the CLI stops the turn (exit 4). */
  timeoutSec?: number;
}

export type CliCommand =
  | ({
      kind: "create";
      cwd: string;
      task: string;
      model?: string;
      connectionId?: string;
      inPlace?: boolean;
      waitTasks?: boolean;
      permissionMode?: PermissionMode;
      answer?: PermissionDecision;
      /** `--role` (CLI-235): the session's role; absent: the daemon's default. */
      role?: RoleId;
      /**
       * Internal, not a flag (REL-240, REL-241, CONN-252: `review`): the session is held to this Mac whenever the connection it
       * runs on is here (a loopback address). Without `connectionId` it may only run on the daemon's default connection
       * when that one is on this Mac; another default, in the cloud or on the local network, is refused
       * (`cloud_needs_connection`, exit 2) and nothing is sent. With `connectionId` a connection on this Mac holds the
       * session here too (no compaction through a cloud provider, REL-241), and any other is the user's explicit opt-in: one on the local network for local
       * connections only, a cloud one for all.
       */
      localOnly?: boolean;
      /**
       * Internal, not a flag (REL-241, `review`): the daemon gives the session only its read-only review tools
       * (`create.review`, `SessionMeta.review`).
       */
      review?: boolean;
    } & RunOptions)
  | ({ kind: "prompt"; session: string; text: string; waitTasks?: boolean; answer?: PermissionDecision } & RunOptions)
  | ({ kind: "resume"; session: string; waitTasks?: boolean; answer?: PermissionDecision } & RunOptions)
  | { kind: "list" }
  | { kind: "reply"; session: string; requestId: string; decision: PermissionDecision }
  /** `--reply` with an option number or other text: the answer to the agent's question (CHAT-097). */
  | { kind: "answer"; session: string; requestId: string; answer: QuestionAnswer; words?: string }
  | { kind: "setMode"; session: string; mode: PermissionMode }
  | { kind: "rules" }
  /** Compacts a session's context now (M6) and prints the numbers. */
  | { kind: "compact"; session: string }
  /** OAuth login of an HTTP MCP server (MCP-049): prints the URL to open and waits for the browser. `project`: a folder of a project server. */
  | { kind: "mcpLogin"; name: string; project?: string }
  | { kind: "mcpLogout"; name: string; project?: string }
  | { kind: "help" }
  /** `--version` (CLI-234): the app's version and the protocol number. */
  | { kind: "version" };

const DECISIONS: readonly string[] = ["once", "always", "deny"];
const MODES: readonly string[] = ["ask", "auto", "bypass"];

const USAGE = `Usage:
  gremlin "<task>"                                          start a session in the current folder, as --cwd . does, with
                                                                the same options; the task is more than one word
  gremlin --cwd <folder> [--model <id>] [--connection <id>] [--in-place] "<task>"   start a session in <folder>
  gremlin --session <id> "<text>"                               continue a session
  gremlin --resume <id>                                         continue a stopped session or chip
  gremlin --list                                                list sessions
  gremlin --reply <id> --request <rid> once|always|deny         answer the session's permission request <rid>
  gremlin --reply <id> --request <rid> <n>|"<text>"             answer the agent's question <rid>: option n or own text
  gremlin --reply <id> --request <rid> yes|no                   answer the agent's ask <rid> to switch to a wider role
  gremlin --set-mode <id> ask|auto|bypass                       change a session's permission mode
  gremlin --rules                                               show Auto's lists and the project rules
  gremlin --compact <id>                                        compact the session's context now
  gremlin --mcp-login <server> [--project <folder>]             sign in to an HTTP MCP server: prints the URL
                                                                to open in a browser and waits until it is done
  gremlin --mcp-logout <server> [--project <folder>]            sign out of an HTTP MCP server
  gremlin mcp list | get <name> | remove <name>                 the global MCP servers of the settings
  gremlin mcp add [--env KEY=VALUE]... <name> -- <command> [args...]
                                                                add a global stdio MCP server (as claude mcp add;
                                                                --transport http|sse <name> <url> for HTTP); the
                                                                app and sessions see it at once (gremlin mcp --help)
  gremlin --version                                             print the version
  gremlin --help                                                print this help
  gremlin help agents                                           print a compact guide for other agents and scripts
  gremlin review [<commit>|<a>..<b>] [--base <ref>] [--cwd <dir>] [--model <id>] [--connection <id>] [--timeout <s>]
                                                                review a commit, a range, or by default the branch
                                                                over main (else master; --base <ref>: over <ref>)
                                                                plus uncommitted work, read-only

Options:
  --connection <id>  connection of the model, from config.json (default: the daemon's default one; for
                     review only when it is local)
  --in-place         work right in <folder> on its current branch (default: a new git worktree; without git commits it always does)
  --wait-tasks       wait until the session's chips (start_task) and subagents end and their reports are handled
  --mode <mode>      permission mode of a new session: ask, auto or bypass (default: the daemon's)
  --answer <d>       answer every permission request of the session (and its chips) with once, always
                     or deny; without it the CLI prints the request and waits for --reply
  --project <dir>    with --mcp-login / --mcp-logout: a folder of the project whose .mcp.json has the server
  --url <ws-url>     daemon address (default: the port in $GREMLIN_HOME/daemon.json; without --url and with no
                     live daemon there, the CLI starts one in the background; it stops after 30 minutes
                     with no client and no work)

Scripts and agents (with a task, --cwd, --session or --resume):
  --json             print one JSON object at the end (below) and nothing else on stdout
  --json-stream      print NDJSON events as they come, the same object last as {"type":"result",...}
  --timeout <s>      stop the turn after s seconds (exit 4)
  --role <id>        role of a new session: ${ROLE_IDS.join(", ")} (default: the daemon's)
  In --json and --json-stream nobody answers: a permission request is denied (unless --answer says
  otherwise), a question gets "no one can answer", a role switch gets no; each one is listed in
  "denials" and told on stderr. --mode of a new session defaults to ask. Errors go to stderr.
  Exit codes: 0 done, 1 agent error, 2 bad arguments, 3 a request was denied and the turn did not
  end done, 4 timeout, 5 daemon not reachable, 130 interrupted.
  Result: {"sessionId", "outcome": "done"|"error"|"bad_arguments"|"denied"|"timeout"|
    "daemon_unreachable"|"interrupted", "exitCode", "status", "role", "model": {"connectionId",
    "modelId"}, "text": last reply, "changedFiles": [{"path", "status", "added", "deleted"}],
    "chips": [{"id", "title", "status", "branch", "recap", "lengthCut"}], "usage": {"input", "output",
    "cacheRead", "cacheWrite", "totalTokens"}, "denials": [{"kind": "permission"|"question"|
    "roleSwitch", "sessionId", "requestId", "reason": "no_user"|"answer_deny", ...}],
    "errors": [{"code", "params"?, "detail"?}], "lengthCut": {"tokens"?, "reasoning"?}|null}
  "lengthCut": the turn ended done on a reply cut by the reply length limit (tokens: its length;
    reasoning: true when the whole limit went to reasoning); null when not cut. The CLI never continues
    by itself: send "continue" with --session.
  Events: session {sessionId}, status {status}, text {delta}, thinking {delta}, tool {name, args},
    toolResult {name, ok, text}, report {title, status, recap, subagent, lengthCut}, chip {id, title,
    status, branch, recap, lengthCut}, changes {files}, denied {...denial}, error {code, params?,
    detail?}, lengthCut {tokens?, reasoning?}, result.

Review (gremlin review): an in-place session in the reviewer role, mode ask (--mode takes only ask), with read-only
  tools (read, its skills, the memory to read): no commands, edits, memory writes, MCP or web; the CLI hands
  the model the diff. stdout always gets one JSON object:
  {"target", "model", "findings": [{"severity": "high"|"medium"|"low", "file", "line", "summary",
  "scenario", "fix"?}], "summary", "sessionId"}, or on failure {"target", "model", "sessionId",
  "outcome", "exitCode", "errors": [{"code", "params"?, "detail"?, "raw"?}]}. An answer that is not
  that JSON gets one repair turn, then exit 1 with the raw text in "raw". Code leaves this Mac,
  for a cloud provider or a server on the local network, only with --connection: without it the review
  runs only when the default connection is on this Mac (a loopback address), else exit 2
  (cloud_needs_connection). --timeout covers git working out the diff too. Exit 0 for a finished
  review whatever its findings; 2 for a bad ref, a folder outside git, nothing to review, history a
  shallow clone lacks, no merge base, --base with a commit or range, a default connection outside this
  Mac without --connection; other codes as above.

Environment:
  GREMLIN_TOKEN      daemon token (default: the token in $GREMLIN_HOME/daemon.json)
  GREMLIN_HOME       data folder (default ~/.code-gremlin)`;

/** Parses argv (without `bun` and the script). Throws a one-line message on bad input. */
export function parseCli(argv: string[], baseDir: string): { command: CliCommand; url?: string } {
  const { values, positionals, tokens } = parseArgs({
    args: argv,
    options: {
      cwd: { type: "string" },
      session: { type: "string" },
      model: { type: "string" },
      connection: { type: "string" },
      "in-place": { type: "boolean" },
      "wait-tasks": { type: "boolean" },
      resume: { type: "string" },
      list: { type: "boolean" },
      mode: { type: "string" },
      answer: { type: "string" },
      reply: { type: "string" },
      request: { type: "string" },
      "set-mode": { type: "string" },
      rules: { type: "boolean" },
      compact: { type: "string" },
      "mcp-login": { type: "string" },
      "mcp-logout": { type: "string" },
      project: { type: "string" },
      url: { type: "string" },
      help: { type: "boolean", short: "h" },
      version: { type: "boolean" },
      json: { type: "boolean" },
      "json-stream": { type: "boolean" },
      timeout: { type: "string" },
      role: { type: "string" },
    },
    allowPositionals: true,
    tokens: true,
  });
  const url = values.url;
  if (url !== undefined && !/^wss?:\/\/[^/\s]+/.test(url)) throw new Error(`--url must be a ws:// address, got "${url}"`);
  if (values.help) return { command: { kind: "help" }, url };
  if (values.version) return { command: { kind: "version" }, url };
  const text = positionals.join(" ");
  let modes = [
    values.cwd !== undefined,
    values.session !== undefined,
    values.resume !== undefined,
    values.list === true,
    values.reply !== undefined,
    values["set-mode"] !== undefined,
    values.rules === true,
    values.compact !== undefined,
    values["mcp-login"] !== undefined,
    values["mcp-logout"] !== undefined,
  ].filter(Boolean).length;
  // The short form (CLI-251): a text with no mode flag is a task for the current folder, exactly as `--cwd <that folder>`.
  if (modes === 0 && text.trim()) {
    // A command word that is not first (`--json review HEAD`) or has options (`help agents --json`) is a misplaced command.
    // After `--` every word is the task's.
    const first = tokens.find((t) => t.kind === "option-terminator" || (t.kind === "positional" && t.value.trim() !== ""));
    const word = first?.kind === "positional" ? first.value.trim() : "";
    if (word === "help" || word === "review" || word === "mcp") throw new Error(`"${word}" is a command: ${word === "help" ? "it takes no options" : "it goes first"}; to send it as a task, put the whole task in quotes`);
    // One word is more likely a mistyped command than a task: it never starts a session.
    if (!/\s/.test(text.trim())) throw new Error(`no command "${text.trim()}"; a task needs more than one word, or pass --cwd <folder>`);
    values.cwd = baseDir;
    modes = 1;
  }
  if (modes === 0) throw new Error("a task is missing: give a text, or use exactly one of --cwd, --session, --resume, --list, --reply, --set-mode, --rules, --compact, --mcp-login, --mcp-logout");
  if (modes !== 1) throw new Error("use exactly one of --cwd, --session, --resume, --list, --reply, --set-mode, --rules, --compact, --mcp-login, --mcp-logout");
  // Machine mode and the time limit (CLI-235): only for a run of the agent.
  const run: RunOptions = {};
  const runFlag = values.json ? "--json" : values["json-stream"] ? "--json-stream" : values.timeout !== undefined ? "--timeout" : null;
  if (runFlag && values.cwd === undefined && values.session === undefined && values.resume === undefined) throw new Error(`${runFlag} works only with --cwd, --session or --resume`);
  if (values.json && values["json-stream"]) throw new Error("use one of --json and --json-stream");
  if (values.json) run.machine = "json";
  if (values["json-stream"]) run.machine = "stream";
  if (values.timeout !== undefined) {
    const seconds = Number(values.timeout.trim());
    if (!values.timeout.trim() || !Number.isFinite(seconds) || seconds <= 0) throw new Error("--timeout needs a number of seconds above 0");
    // A longer delay is a 1 ms timer in Bun and Node.
    if (seconds * 1000 > MAX_TIMER_MS) throw new Error(`--timeout must be at most ${Math.floor(MAX_TIMER_MS / 1000)} seconds`);
    run.timeoutSec = seconds;
  }
  if (values.role !== undefined) {
    if (values.cwd === undefined) throw new Error("--role works only with --cwd");
    if (!(ROLE_IDS as readonly string[]).includes(values.role.trim())) throw new Error(`--role must be one of ${ROLE_IDS.join(", ")}`);
  }
  const mcpName = values["mcp-login"] ?? values["mcp-logout"];
  if (values.project !== undefined && mcpName === undefined) throw new Error("--project works only with --mcp-login or --mcp-logout");
  if (mcpName !== undefined) {
    if (text) throw new Error("--mcp-login and --mcp-logout take no text");
    if (values.model !== undefined || values.connection !== undefined || values["in-place"] || values["wait-tasks"] || values.mode !== undefined || values.answer !== undefined) {
      throw new Error("--mcp-login and --mcp-logout take only --project and --url");
    }
    if (!mcpName.trim()) throw new Error("a server name is missing");
    const command: Extract<CliCommand, { kind: "mcpLogin" | "mcpLogout" }> = { kind: values["mcp-login"] !== undefined ? "mcpLogin" : "mcpLogout", name: mcpName.trim() };
    if (values.project !== undefined) {
      if (!values.project.trim()) throw new Error("--project needs a folder");
      command.project = platform.paths.resolve(baseDir, values.project);
    }
    return { command, url };
  }
  const waitTasks = values["wait-tasks"] === true;
  if (values.mode !== undefined && values.cwd === undefined) throw new Error("--mode works only with --cwd");
  if (values.request !== undefined && values.reply === undefined) throw new Error("--request works only with --reply");
  if (values.mode !== undefined && !MODES.includes(values.mode)) throw new Error("--mode must be ask, auto or bypass");
  if (values.answer !== undefined && !DECISIONS.includes(values.answer)) throw new Error("--answer must be once, always or deny");
  const answer = values.answer as PermissionDecision | undefined;
  const watching = values.cwd !== undefined || values.session !== undefined || values.resume !== undefined;
  if (answer !== undefined && !watching) throw new Error("--answer works only with --cwd, --session or --resume");
  if (values.compact !== undefined) {
    if (text) throw new Error("--compact takes no text");
    if (values.model !== undefined || values.connection !== undefined || values["in-place"] || waitTasks || values.answer !== undefined) throw new Error("--compact takes only a session id and --url");
    if (!values.compact.trim()) throw new Error("--compact needs a session id");
    return { command: { kind: "compact", session: values.compact.trim() }, url };
  }
  if (values.reply !== undefined || values["set-mode"] !== undefined || values.rules) {
    if (values.model !== undefined || values["in-place"] || waitTasks) throw new Error("--model, --in-place and --wait-tasks do not work here");
    if (values.rules) {
      if (text) throw new Error("--rules takes no text");
      return { command: { kind: "rules" }, url };
    }
    const id = (values.reply ?? values["set-mode"])!;
    if (!id.trim()) throw new Error("a session id is missing");
    if (values.reply !== undefined) {
      if (!text.trim()) throw new Error("--reply needs once, always or deny, or the answer to a question");
      // The request the user saw: a newer one in the same session is never answered by mistake.
      if (!values.request?.trim()) throw new Error("--reply needs --request <request-id> (printed with the request)");
      const requestId = values.request.trim();
      if (DECISIONS.includes(text)) return { command: { kind: "reply", session: id, requestId, decision: text as PermissionDecision }, url };
      // A question (CHAT-097): a number picks an option, any other text is the user's own answer.
      // The digits as typed stay too: a question without options takes them as words (TALK-123).
      const typed = text.trim();
      if (/^\d+$/.test(typed)) return { command: { kind: "answer", session: id, requestId, answer: { option: Number(typed) }, words: typed }, url };
      return { command: { kind: "answer", session: id, requestId, answer: { text: typed } }, url };
    }
    if (!MODES.includes(text)) throw new Error("--set-mode needs ask, auto or bypass");
    return { command: { kind: "setMode", session: id, mode: text as PermissionMode }, url };
  }
  if (values.list) {
    if (text) throw new Error("--list takes no text");
    if (values["in-place"]) throw new Error("--in-place works only with --cwd");
    if (values.connection !== undefined) throw new Error("--connection works only with --cwd");
    if (waitTasks) throw new Error("--wait-tasks does not work with --list");
    return { command: { kind: "list" }, url };
  }
  if (values.resume !== undefined) {
    if (text) throw new Error("--resume takes no text");
    if (values.model !== undefined) throw new Error("--model works only with --cwd");
    if (values.connection !== undefined) throw new Error("--connection works only with --cwd");
    if (values["in-place"]) throw new Error("--in-place works only with --cwd");
    if (!values.resume.trim()) throw new Error("--resume needs a session id");
    return { command: { kind: "resume", session: values.resume, ...(waitTasks ? { waitTasks } : {}), ...(answer ? { answer } : {}), ...run }, url };
  }
  if (!text.trim()) throw new Error("the task text is missing");
  if (values.session !== undefined) {
    if (values.model !== undefined) throw new Error("--model works only with --cwd");
    if (values.connection !== undefined) throw new Error("--connection works only with --cwd");
    if (values["in-place"]) throw new Error("--in-place works only with --cwd");
    return { command: { kind: "prompt", session: values.session, text, ...(waitTasks ? { waitTasks } : {}), ...(answer ? { answer } : {}), ...run }, url };
  }
  // An empty value (an unset shell variable) must not fall back to the current folder.
  if (!values.cwd!.trim()) throw new Error("--cwd needs a folder");
  // Not path.resolve: it folds `link/..` by text, while the filesystem follows the link.
  // runCli turns this into the real path.
  const cwd = platform.paths.resolve(baseDir, values.cwd!);
  const command: CliCommand = { kind: "create", cwd, task: text, model: values.model };
  if (values.connection !== undefined) {
    if (!values.connection.trim()) throw new Error("--connection needs an id");
    command.connectionId = values.connection.trim();
  }
  if (values["in-place"]) command.inPlace = true;
  if (waitTasks) command.waitTasks = true;
  if (values.mode !== undefined) command.permissionMode = values.mode as PermissionMode;
  // Nobody answers in machine mode: a new session asks, and its requests are denied (docs/prd/cli.md, Decisions).
  else if (run.machine) command.permissionMode = "ask";
  if (answer) command.answer = answer;
  if (values.role !== undefined) command.role = values.role.trim() as RoleId;
  Object.assign(command, run);
  return { command, url };
}

/**
 * The real path of an absolute path, read the way the filesystem does: each symlink is followed
 * before a later `..` applies (`realpath` in Node and Bun folds `..` by text first).
 */
export function physicalPath(path: string): string {
  return platform.paths.followSync(path);
}

/** CLI-side errors, printed like daemon errors. */
export type CliErrorCode =
  /** No `daemon.json`: the daemon is not running. params: { file } */
  | "daemon_not_running"
  /** `daemon.json` names a process that no longer exists (the daemon crashed). params: { file, pid } */
  | "daemon_info_stale"
  /** `daemon.json` is not a daemon record. params: { file } */
  | "daemon_info_invalid"
  /** `review` without `--connection` and a default connection that is not local (REL-240). params: { connectionId?, localConnections } */
  | "cloud_needs_connection"
  /** `--url` names another address than `daemon.json`: its token is not sent there. Set GREMLIN_TOKEN. params: { url } */
  | "token_required"
  /** The CLI could not start a headless daemon (CLI-234): see `StartFailure` in cli-daemon.ts. */
  | StartFailure;

export class CliError extends Error {
  constructor(
    readonly code: CliErrorCode,
    readonly params: Params,
  ) {
    super(code);
    this.name = "CliError";
  }
}

/** Where to connect and which token to send in `hello`. */
export interface Connection {
  url: string;
  token: string;
}

/**
 * Daemon address and token: `--url` and `GREMLIN_TOKEN` when given, the rest from `daemon.json`.
 * The file is not read when both are given. The file's token goes only to the address the file
 * names: with `--url` elsewhere, GREMLIN_TOKEN is required. Throws `CliError` when the file is needed
 * but missing, invalid or left by a daemon that is gone.
 */
export async function resolveConnection(url: string | undefined, env: NodeJS.ProcessEnv = process.env): Promise<Connection> {
  const envToken = env.GREMLIN_TOKEN || undefined;
  if (url !== undefined && envToken !== undefined) return { url, token: envToken };
  const file = daemonInfoPath(env);
  let info;
  try {
    info = await readDaemonInfo(file);
  } catch (err) {
    if (err instanceof InvalidDaemonInfo) throw new CliError("daemon_info_invalid", { file });
    throw err;
  }
  if (!info) throw new CliError("daemon_not_running", { file });
  if (!processAlive(info.pid)) throw new CliError("daemon_info_stale", { file, pid: info.pid });
  const own = `ws://127.0.0.1:${info.port}`;
  if (url !== undefined && envToken === undefined && !sameDaemonUrl(url, info.port)) {
    throw new CliError("token_required", { url });
  }
  return { url: url ?? own, token: envToken ?? info.token };
}

/**
 * Whether `url` is exactly the address the daemon advertises, `ws://127.0.0.1:<port>`. Not localhost
 * or [::1]: the daemon listens on IPv4 only, and another service may hold the same port over IPv6.
 */
function sameDaemonUrl(url: string, port: number): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  return (
    u.protocol === "ws:" &&
    u.hostname === "127.0.0.1" &&
    // URL drops the default port: ws://127.0.0.1:80 has port "".
    (u.port || "80") === String(port) &&
    !u.username &&
    !u.password &&
    (u.pathname === "/" || u.pathname === "") &&
    !u.search
  );
}

export function formatError(e: UserError | { code: CliErrorCode; params?: Params; detail?: string }): string {
  let out = `error: ${e.code}`;
  if (e.params && Object.keys(e.params).length) out += ` ${JSON.stringify(e.params)}`;
  if (e.detail) out += `\n  detail: ${e.detail}`;
  return out;
}

export function formatSession(s: SessionMeta): string {
  const when = new Date(s.updatedAt).toISOString().replace("T", " ").slice(0, 19);
  let line = `${s.id}  ${s.status.padEnd(7)}  ${when}  ${s.title}\n    cwd: ${s.cwd}  model: ${s.model.modelId}`;
  if (s.branch) line += `  branch: ${s.branch}`;
  line += `  mode: ${s.permissionMode}`;
  if (s.permissionRequest) {
    line += `\n${indent(formatPermissionRequest(s.permissionRequest))}`;
    line += `\n    answer: --reply ${s.id} --request ${s.permissionRequest.id} once|always|deny`;
  }
  if (s.questionRequest) {
    line += `\n${indent(formatQuestion(s.questionRequest))}`;
    line += `\n    answer: ${questionHint(s.id, s.questionRequest)}`;
  }
  if (s.roleSwitchRequest) {
    line += `\n${indent(formatRoleSwitch(s.roleSwitchRequest))}`;
    line += `\n    answer: --reply ${s.id} --request ${s.roleSwitchRequest.id} yes|no`;
  }
  if (s.error) line += `\n${indent(formatError(s.error))}`;
  if (s.status === "done" && s.lengthCut) line += `\n${indent(formatLengthCut(s.lengthCut, s.id))}`;
  return line;
}

/**
 * A turn that ended on a reply cut by the reply length limit (POLISH-243): what happened and how to go on. The CLI never
 * goes on by itself.
 */
export function formatLengthCut(cut: LengthCut, sessionId: string): string {
  const limit = cut.tokens !== undefined ? ` (${cut.tokens} tokens)` : "";
  const why = cut.reasoning ? ": the model spent the whole limit on reasoning" : "";
  return `[cut] the reply hit the reply length limit${limit}${why}. Continue: gremlin --session ${sessionId} "continue"; or raise the reply length in the model's profile`;
}

/** « (cut by the length limit)» after a chip's status or report (POLISH-243); "" when not cut. */
function cutMark(cut: LengthCut | undefined): string {
  return cut ? " (cut by the length limit)" : "";
}

/** A permission request as the CLI prints it: tool, arguments, reasons by code, what «Всегда» would add. */
/** An `mcpTool` rule: the server's tool, and whether the server is global or the project's. */
function mcpRuleText(x: { scope: string; server: string; tool: string }): string {
  return `MCP tool ${x.tool} of ${x.scope} server ${x.server}`;
}

/** The agent's plan as the CLI prints it (CHAT-098): «[plan] 2 of 5» and a line per step. */
export function formatPlan(plan: Pick<TaskPlan, "steps">): string {
  const done = plan.steps.filter((s) => s.status === "done").length;
  const mark = { done: "[x]", in_progress: "[>]", pending: "[ ]" } as const;
  return [`[plan] ${done} of ${plan.steps.length}`, ...plan.steps.map((s) => `  ${mark[s.status]} ${s.text}`)].join("\n");
}

/** The agent's question as the CLI prints it (CHAT-097): the question and its numbered options. */
export function formatQuestion(q: QuestionRequest): string {
  const options = q.options.map((o, i) => `  ${i + 1}. ${o}${q.recommended === i + 1 ? " (recommended)" : ""}`);
  return [`[${q.to === "parent" ? "question to the parent" : "question"}] ${q.question}`, ...options].join("\n");
}

/** The agent's ask for a role with more rights as the CLI prints it (ROLE-197). */
export function formatRoleSwitch(r: RoleSwitchRequest): string {
  // From the user's words before the turn (ROLE-204): the reason is the words that asked.
  if (r.source === "words") return `[role switch] your message asks for ${r.to} work (now ${r.from}): "${r.reason}"`;
  return `[role switch] the agent asks to work as ${r.to} (now ${r.from}): ${r.reason}`;
}

function questionHint(id: string, q: QuestionRequest): string {
  // A question to the parent (TALK-121) may have no options: only an answer in words.
  return q.options.length > 0 ? `--reply ${id} --request ${q.id} <1-${q.options.length}>|"<your answer>"` : `--reply ${id} --request ${q.id} "<your answer>"`;
}

export function formatPermissionRequest(r: PermissionRequest): string {
  const args = r.tool === "bash" && r.args && typeof r.args === "object" ? String((r.args as { command?: unknown }).command) : JSON.stringify(r.args);
  // A subagent's call (CHIP-217) names it (REL-220): the card is in its parent, but the action is not the parent's.
  const who = r.subagent ? ` of subagent "${r.subagent.name}"` : "";
  const lines = [`[permission${r.dangerous ? ", dangerous" : ""}${who}] ${r.tool}: ${args}`];
  for (const reason of r.reasons) lines.push(`  reason: ${reason.code} ${JSON.stringify(reason.params)}`);
  if (r.alwaysRules) lines.push(`  always adds: ${r.alwaysRules.map((x) => (x.kind === "command" ? `"${x.prefix}"` : x.kind === "tool" ? `tool ${x.tool}` : x.kind === "mcpTool" ? mcpRuleText(x) : "edits")).join(", ")}`);
  else lines.push("  always: not offered");
  return lines.join("\n");
}

export function formatRules(r: PermissionRulesState): string {
  const lines = [`default mode: ${r.defaultMode}`, `auto allow: ${r.auto.allow.join(", ")}`, `auto deny: ${r.auto.deny.join(", ")}`];
  if (r.projects.length === 0) lines.push("project rules: none");
  for (const p of r.projects) {
    lines.push(`project ${p.project}:`);
    for (const x of p.rules) lines.push(`  ${x.id}  ${x.kind === "command" ? x.prefix : x.kind === "tool" ? `tool ${x.tool}` : x.kind === "mcpTool" ? mcpRuleText(x) : "edits in the worktree"}`);
  }
  return lines.join("\n");
}

/**
 * Shows control characters (except newline and tab) as visible escapes, so model output and
 * tool results cannot move the cursor, change the title or rewrite earlier lines of the terminal.
 */
export function escapeControl(text: string): string {
  return text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, (c) => `\\x${c.charCodeAt(0).toString(16).padStart(2, "0")}`);
}

function preview(text: string): string {
  let lines = text.split("\n");
  let cut = lines.length > RESULT_PREVIEW_LINES;
  lines = lines.slice(0, RESULT_PREVIEW_LINES);
  let out = lines.join("\n");
  if (out.length > RESULT_PREVIEW_CHARS) {
    out = out.slice(0, RESULT_PREVIEW_CHARS);
    cut = true;
  }
  return cut ? `${out}\n...` : out;
}

function indent(text: string, prefix = "    "): string {
  return text
    .split("\n")
    .map((l) => prefix + l)
    .join("\n");
}

/** Prints the events of one session as a readable stream. */
class Printer {
  /** Text was printed and the line is not finished yet. */
  private openLine = false;
  private inThinking = false;
  /** The last error printed, so the session status does not repeat the reply's error. */
  private lastError = "";

  constructor(private readonly out: (s: string) => void) {}

  private endLine(): void {
    if (this.openLine) this.out("\n");
    this.openLine = false;
  }

  delta(kind: "text" | "thinking", delta: string): void {
    if (kind === "thinking" && !this.inThinking) {
      this.endLine();
      this.out("[thinking] ");
      this.inThinking = true;
    } else if (kind === "text" && this.inThinking) {
      this.endLine();
      this.inThinking = false;
    }
    this.out(delta);
    this.openLine = !delta.endsWith("\n");
  }

  streamStart(): void {
    this.endLine();
    this.inThinking = false;
  }

  toolStart(name: string, args: unknown): void {
    this.endLine();
    this.inThinking = false;
    this.out(`> ${name} ${JSON.stringify(args)}\n`);
  }

  message(m: ChatMessage): void {
    if (m.role === "toolResult") {
      this.endLine();
      this.out(`${m.isError ? "! error" : "< ok"} (${m.toolName})\n${indent(preview(m.text))}\n`);
    } else if (m.role === "assistant" && m.error) {
      this.error(m.error);
    }
  }

  error(e: UserError): void {
    const text = formatError(e);
    if (text === this.lastError) return;
    this.lastError = text;
    this.line(text);
  }

  line(text: string): void {
    this.endLine();
    this.out(`${text}\n`);
  }
}

/**
 * Runs one command against the daemon. Resolves with the exit code:
 * 0 when the session ends `done`, 1 on an error or a stopped session.
 */
export async function runCli(
  input: Exclude<CliCommand, { kind: "help" | "version" }>,
  opts: Connection & { out?: (s: string) => void; err?: (s: string) => void },
): Promise<number> {
  // Everything printed passes through escapeControl: it carries model and tool text.
  const rawOut = opts.out ?? ((s) => void process.stdout.write(s));
  const rawErr = opts.err ?? ((s) => void process.stderr.write(s));
  const out = (s: string): void => rawOut(escapeControl(s));
  const err = (s: string): void => rawErr(escapeControl(s));
  const { url, token } = opts;
  if (input.kind === "reply" || input.kind === "answer" || input.kind === "setMode" || input.kind === "rules" || input.kind === "compact") return runControl(input, url, token, out, err);
  if (input.kind === "mcpLogin" || input.kind === "mcpLogout") return runMcpAuth(input, url, token, out, err);
  let command = input;
  // Machine mode (CLI-235): stdout carries only JSON (raw: JSON escapes control characters itself), the readable
  // stream is not printed, errors and denials go to stderr.
  const machine = command.kind === "list" ? undefined : command.machine;
  const report = machine ? new MachineReport(machine, rawOut) : null;
  const printer = new Printer(report ? () => {} : out);
  /** The exit code: the human one as before, the machine one in machine mode. */
  const exitCode = (human: number, inMachine: number): number => (report ? inMachine : human);
  /** An error of the run: printed in the stream as before, or to stderr and into the result. */
  const runError = (e: UserError | { code: CliErrorCode | string; params?: Params; detail?: string }, viaPrinter: "line" | "error" = "line"): void => {
    if (!report) {
      if (viaPrinter === "error") printer.error(e as UserError);
      else printer.line(formatError(e as UserError));
      return;
    }
    // A stopped reply: the status `stopped` (and the timeout or ^C that caused it) says so already.
    if (e.code === "aborted") return;
    const before = report.errors.length;
    report.error(e);
    if (report.errors.length > before) err(`${formatError(e as UserError)}\n`);
  };
  const timeoutSec = command.kind === "list" ? undefined : command.timeoutSec;
  /** When `--timeout` started counting: a `create` carries what is left of it (REL-240). */
  const runStart = Date.now();

  if (command.kind === "create") {
    try {
      const real = physicalPath(command.cwd);
      if (!statSync(real).isDirectory()) throw new Error("not a directory");
      command = { ...command, cwd: real };
    } catch {
      err(`gremlin: --cwd is not a folder: ${command.cwd}\n`);
      report?.error({ code: "cwd_not_folder", params: { cwd: command.cwd } });
      return report ? report.end(EXIT.badArguments) : 2;
    }
  }

  let ws: WebSocket;
  try {
    ws = new WebSocket(url);
  } catch {
    err(`gremlin: bad daemon address: ${url}\n`);
    report?.error({ code: "bad_daemon_address", params: { url } });
    return report ? report.end(EXIT.badArguments) : 2;
  }
  let sessionId: string | null = command.kind === "prompt" || command.kind === "resume" ? command.session : null;
  const waitTasks = command.kind !== "list" && command.waitTasks === true;
  /** The session's chips seen so far, with their last status (`--wait-tasks`). */
  const chips = new Map<string, SessionMeta>();
  /** Chips whose turn ended and whose report has not reached the session yet. */
  const awaitingReports = new Set<string>();
  /** The session's last status from the daemon. */
  let lastStatus: SessionStatus | null = null;
  /** The session's subagents (CHIP-217) seen so far, with their last status (`--wait-tasks`). */
  const subagents = new Map<string, SubagentStatus>();
  const activeSubagent = (st: SubagentStatus | undefined) => st === "queued" || st === "running";
  const activeChips = (): number =>
    [...chips.values()].filter((c) => !FINAL.includes(c.status)).length + [...subagents.values()].filter(activeSubagent).length;
  /** Our request (`create` or `prompt`) went out; before that Ctrl+C just quits. */
  let requestSent = false;
  /**
   * The agent took our text: its user message came back as a `message` event. Statuses and
   * output before that belong to an earlier run of the session (a follow-up to a busy one).
   */
  let started = false;
  const ourText = command.kind === "create" ? command.task : command.kind === "prompt" ? command.text : "";
  const answer = command.kind === "list" ? undefined : command.answer;
  /** Permission requests already printed (or answered), by request id. */
  const seenRequests = new Set<string>();
  /** reqIds of `always` answers whose rule save has not been confirmed yet. */
  const acks = new Set<string>();
  /** The session is idle, but an `always` save is still unconfirmed: exit once it is. */
  let exitWhenAcked: number | null = null;
  let ackFailed = false;
  /** Whether a user message of the session is the one our request added. */
  const isOurs = (m: ChatMessage): boolean =>
    m.role === "user" && (command.kind === "resume" ? m.origin?.kind === "resume" : m.text === ourText && !m.origin);
  const reqId = "cli-1";
  /** Machine mode: the text of the last reply of this run, and whether a `turn_summary` result came after it. */
  let lastReplyText = "";
  let summaryAfterReply = false;

  return await new Promise<number>((resolveExit) => {
    let finished = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = (code: number): void => {
      if (finished) return;
      finished = true;
      process.off("SIGINT", onSigint);
      clearTimeout(timer);
      clearTimeout(graceTimer);
      ws.close();
      resolveExit(report ? report.end(code) : code);
    };
    const send = (msg: object): void => ws.send(JSON.stringify(msg));
    const warnProtocol = protocolWarner(err);

    // Ctrl+C stops the session's run, then the CLI waits for the `stopped` status.
    let interrupted = false;
    const onSigint = (): void => {
      if (interrupted || !requestSent) return finish(130);
      // `--wait-tasks` with the session idle: nothing of ours runs, the chips go on without us.
      if (started && lastStatus !== null && FINAL.includes(lastStatus)) return finish(130);
      interrupted = true;
      printer.line("^C: stopping the session");
      // `create` sent but not acknowledged yet: the abort goes out with `created`.
      if (sessionId) send({ t: "abort", id: sessionId });
    };
    process.on("SIGINT", onSigint);

    // `--timeout` (CLI-235): stops the turn like Ctrl+C, then exits 4 once the session is `stopped` (or after a grace
    // period when the daemon does not confirm). With the session already idle (waiting for chips) it exits at once.
    let timedOut = false;
    /** `--session` / `--resume` of an idle session: every status after our request is this run's. */
    let idleAtStart = false;
    /** The code of the session's error when its turn ended `error`. */
    let lastSessionError: string | null = null;
    const onTimeout = (): void => {
      if (finished || timedOut) return;
      timedOut = true;
      if (report) {
        err(`gremlin: timeout after ${timeoutSec}s: stopping the session\n`);
        report.error({ code: "timeout", params: { seconds: timeoutSec } });
      } else printer.line(`[timeout after ${timeoutSec}s: stopping the session]`);
      if (!requestSent || (started && lastStatus !== null && FINAL.includes(lastStatus))) return finish(EXIT.timeout);
      interrupted = true;
      // `create` not acknowledged yet: the abort goes out with `created`, so a session the daemon still makes within the
      // grace period is stopped before the CLI exits. The grace period runs from the deadline either way: no hang.
      graceTimer = setTimeout(() => finish(EXIT.timeout), TIMEOUT_GRACE_MS);
      if (sessionId) abortForTimeout();
    };
    const abortForTimeout = (): void => {
      send({ t: "abort", id: sessionId });
    };
    // One expiry for this timer and the create's `startWithinMs` (REL-240, codex round 1): both count from `runStart`.
    if (timeoutSec !== undefined) timer = setTimeout(onTimeout, Math.max(0, runStart + timeoutSec * 1000 - Date.now()));

    ws.addEventListener("open", () => send({ t: "hello", token }));
    ws.addEventListener("error", () => {
      err(`gremlin: cannot connect to the daemon at ${url}. Start it with \`pnpm daemon\`.\n`);
      report?.error({ code: "daemon_unreachable", params: { url } });
      finish(exitCode(2, EXIT.daemonUnreachable));
    });
    ws.addEventListener("close", () => {
      if (finished) return;
      err("gremlin: the daemon closed the connection\n");
      report?.error({ code: "daemon_closed", params: { url } });
      // A timeout already under way stays a timeout.
      finish(timedOut ? EXIT.timeout : exitCode(2, EXIT.daemonUnreachable));
    });

    /** The session ended its turn and nothing is pending: print the hint and exit with its status. */
    const done = (): void => {
      if (command.kind === "create" && sessionId) printer.line(`continue: --session ${sessionId} "<text>"`);
      const ok = lastStatus === "done" && !ackFailed;
      // Machine mode: a denied request and a turn that did not end `done` is 3 (docs/prd/cli.md, CLI-235).
      // In machine mode a stop the CLI caused keeps its own code, and a model the daemon does not know (it fails the
      // turn, not the request) is a bad argument.
      let code: number = ok ? 0 : 1;
      if (timedOut) code = EXIT.timeout;
      else if (report && !ok) {
        if (interrupted) code = EXIT.interrupted;
        else if (report.denials.length > 0) code = EXIT.denied;
        else if (lastSessionError !== null && BAD_ARGUMENT_CODES.has(lastSessionError)) code = EXIT.badArguments;
      }
      if (acks.size > 0) exitWhenAcked = code;
      else finish(code);
    };
    const acked = (reqIdDone: string, ok: boolean): void => {
      acks.delete(reqIdDone);
      if (!ok) ackFailed = true;
      if (acks.size === 0 && exitWhenAcked !== null) finish(ackFailed ? 1 : exitWhenAcked);
    };

    /**
     * reqIds of the machine mode's own denials: an error for one (the request ended meanwhile, another client answered
     * first) is not the run's failure.
     */
    const denyReqs = new Set<string>();
    const denyReq = (requestId: string): string => {
      const r = `deny-${requestId}`;
      denyReqs.add(r);
      return r;
    };

    /**
     * `--resume` (REL-241, codex round 2): a request that comes before the daemon took this resume waits with the ones
     * already pending, so a refused resume answers nothing. Answered by `answerPending`.
     */
    const heldBack: (() => void)[] = [];
    /**
     * Requests that ended (answered by another client, a stop) while a resume waited for its answer (REL-242), by id: one
     * of them is neither shown nor answered once the resume is taken.
     */
    const endedRequests = new Set<string>();
    const requestEnded = (requestId: string): void => {
      if (command.kind === "resume" && !pendingAnswered) endedRequests.add(requestId);
    };
    /**
     * `--resume` with a daemon before protocol 57 (REL-242): it never says whose resume it took, so a request this CLI
     * would answer by itself (`--answer`, machine mode) may be one of a run another client resumed. Not answered: the CLI
     * ends with a clear error, the request stays for the app. True when it ended so.
     */
    const refuseUncorrelated = (answersItself: boolean): boolean => {
      if (command.kind !== "resume" || resumeAck || !answersItself) return false;
      if (finished) return true;
      const flag = answer ? "--answer" : `--${command.machine === "stream" ? "json-stream" : "json"}`;
      err(`gremlin: this daemon is too old for --resume with ${flag}: it does not confirm the resume, so a waiting request is not answered. Answer it in the app, or update and restart the daemon.\n`);
      report?.error({ code: "daemon_too_old", params: { flags: ["--resume", flag] } });
      finish(1);
      return true;
    };
    const holdBack = (answerLater: () => void): boolean => {
      if (command.kind !== "resume" || pendingAnswered) return false;
      heldBack.push(answerLater);
      return true;
    };

    /** A request of our session (or one of its chips): printed once, answered with `--answer`. */
    const onPermissionRequest = (id: string, request: PermissionRequest): void => {
      const ours = id === sessionId || (waitTasks && chips.has(id));
      if (ours && refuseUncorrelated(report !== null || answer !== undefined)) return;
      if (holdBack(() => onPermissionRequest(id, request))) return;
      if (!ours || seenRequests.has(request.id) || endedRequests.has(request.id)) return;
      seenRequests.add(request.id);
      const who = id === sessionId ? "" : ` (task ${chips.get(id)?.title ?? id})`;
      printer.line(`${formatPermissionRequest(request)}${who}`);
      if (report && (!answer || answer === "deny")) {
        // Machine mode: nobody answers, so the request is denied with the reason (docs/prd/cli.md, Decisions).
        const denial = permissionDenial(id, request, answer === "deny" ? "answer_deny" : "no_user");
        report.deny(denial);
        err(`${denialText(denial)}\n`);
        send({ t: "permissionReply", reqId: denyReq(request.id), id, requestId: request.id, decision: "deny" });
      } else if (answer) {
        // «Всегда» is not offered for a dangerous call: answered once instead.
        const decision = answer === "always" && !request.alwaysRules ? "once" : answer;
        printer.line(`[answer] ${decision}`);
        // An `always` is acknowledged once its rule is saved: the CLI does not exit before that.
        const ack = decision === "always" ? `ans-${request.id}` : undefined;
        if (ack) acks.add(ack);
        send({ t: "permissionReply", id, requestId: request.id, decision, ...(ack ? { reqId: ack } : {}) });
      } else {
        printer.line(`answer: --reply ${id} --request ${request.id} once|always|deny`);
      }
    };

    /** The agent's question in our session (CHAT-097): printed once with how to answer it. */
    const onQuestion = (id: string, request: QuestionRequest): void => {
      // Machine mode answers its chips' questions to the user too (`--wait-tasks`); a question to the parent is
      // the parent agent's to answer.
      // A chip's question to its parent (`ask_parent`) is the parent agent's to answer, also when the CLI runs the chip.
      if (report && request.to === "parent") return;
      const ours = id === sessionId || (report !== null && waitTasks && chips.has(id));
      if (ours && refuseUncorrelated(report !== null)) return;
      if (holdBack(() => onQuestion(id, request))) return;
      if (!ours || seenRequests.has(request.id) || endedRequests.has(request.id)) return;
      seenRequests.add(request.id);
      if (report) {
        const denial = questionDenial(id, request);
        report.deny(denial);
        err(`${denialText(denial)}\n`);
        send({ t: "questionReply", reqId: denyReq(request.id), id, requestId: request.id, answer: { text: QUESTION_DENIED_TEXT } });
        return;
      }
      printer.line(formatQuestion(request));
      printer.line(`answer: ${questionHint(id, request)}`);
    };

    /** The agent's ask for a wider role in our session (ROLE-197): printed once with how to answer it. */
    const onRoleSwitch = (id: string, request: RoleSwitchRequest): void => {
      if (id === sessionId && refuseUncorrelated(report !== null)) return;
      if (holdBack(() => onRoleSwitch(id, request))) return;
      if (id !== sessionId || seenRequests.has(request.id) || endedRequests.has(request.id)) return;
      seenRequests.add(request.id);
      if (report) {
        const denial = roleSwitchDenial(id, request);
        report.deny(denial);
        err(`${denialText(denial)}\n`);
        send({ t: "roleSwitchReply", reqId: denyReq(request.id), id, requestId: request.id, decision: "no" });
        return;
      }
      printer.line(formatRoleSwitch(request));
      printer.line(`answer: --reply ${id} --request ${request.id} yes|no`);
    };

    /** Every session as the daemon last showed it: the pending requests `answerPending` answers. */
    const latestMeta = new Map<string, SessionMeta>();
    let pendingAnswered = false;
    /** Our session was idle when the request went out: a status other than final after it means the daemon took it. */
    let finalAtStart = false;
    /**
     * The daemon answers this CLI's own resume (protocol 57, REL-241, codex round 1): pending requests are answered on its
     * `resumed`, not on a status change or a resume message another client's resume could cause.
     */
    let resumeAck = false;
    /** The daemon answers also a resume a stop dropped (protocol 60, REL-242); before it only the session's `stopped` tells. */
    let resumeAlwaysAnswered = false;
    /**
     * Answers the requests that were pending when this run began (once): right after the request for `--session`; for
     * `--resume` (REL-241) once the daemon took it (our resume message came back, or the session left its final status).
     */
    const answerPending = (): void => {
      if (pendingAnswered || finished) return;
      pendingAnswered = true;
      const now = [...latestMeta.values()];
      for (const s of now) if (s.permissionRequest) onPermissionRequest(s.id, s.permissionRequest);
      for (const s of now) if (s.questionRequest) onQuestion(s.id, s.questionRequest);
      for (const s of now) if (s.roleSwitchRequest) onRoleSwitch(s.id, s.roleSwitchRequest);
      // Those that came while the resume waited (each is answered once: `seenRequests`).
      for (const later of heldBack.splice(0)) later();
    };

    /** A chip of our session changed (`--wait-tasks`): print starts and ends of its turns. */
    const onChip = (chip: SessionMeta): void => {
      const before = chips.get(chip.id);
      chips.set(chip.id, chip);
      if (before?.status === chip.status) return;
      if (chip.status === "running" && (!before || FINAL.includes(before.status) || before.status === "queued")) {
        printer.line(`[task "${chip.title}" running] ${chip.id}${chip.branch ? ` on ${chip.branch}` : ""}`);
      } else if (FINAL.includes(chip.status) && (!before || !FINAL.includes(before.status))) {
        // Only a turn that started while we watched owes a report.
        if (before) awaitingReports.add(chip.id);
        printer.line(`[task "${chip.title}" ${chip.status}${cutMark(chip.status === "done" ? chip.lengthCut : undefined)}]${chip.recap ? ` ${chip.recap.split("\n")[0]}` : ""}`);
      }
    };

    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data)) as ServerMessage;
      switch (msg.t) {
        case "init":
          if (finished) return;
          warnProtocol(msg.protocolVersion);
          if (command.kind === "list") {
            if (msg.sessions.length === 0) out("no sessions\n");
            const sessions = [...msg.sessions].sort((a, b) => b.updatedAt - a.updatedAt);
            for (const s of sessions) out(`${formatSession(s)}\n`);
            return finish(0);
          }
          if (command.kind === "create") {
            // A review without --connection (REL-240, docs/prd/cli.md Decisions; CONN-252): code leaves this Mac only when
            // the user names the connection it goes to. The default one is checked here and then named in the request, so a
            // default changed meanwhile cannot move the review elsewhere. Before the protocol check (codex round 2): a cloud
            // default the daemon names is the missing opt-in (exit 2), not a daemon to update.
            let connectionId = command.connectionId;
            /** The session is held to this Mac (REL-240; REL-241: also on a named connection that is on this Mac). */
            let holdLocal = false;
            /** Held to local connections, not to this Mac: the user named a server on the local network (CONN-252). */
            let holdOwn = false;
            if (command.localOnly && !connectionId) {
              const local = localDefault(msg);
              if ("refused" in local) {
                const refusal = { code: "cloud_needs_connection" as const, ...local.refused };
                err(`${formatError(refusal)}\n`);
                report?.error(refusal);
                return finish(exitCode(2, EXIT.badArguments));
              }
              connectionId = local.id;
              holdLocal = true;
            } else if (command.localOnly && connectionId) {
              // A named connection (REL-241): one on this Mac holds the session here as the default does, so no
              // compaction (Jev) sends the review through a cloud provider; any other is the user's opt-in (CONN-252): one on
              // the local network for that server, not for the cloud. One the
              // daemon does not list is refused by the daemon (`unknown_connection`).
              const named = Array.isArray(msg.connections) ? msg.connections.find((c) => c.id === connectionId) : undefined;
              holdLocal = !!named && onThisMac(named);
              // Before protocol 61 such a server without the user's own kind is listed as cloud: known by its address, so
              // that daemon is refused below (codex round 2).
              const listedAsCloud = named?.type === "openai-compatible" && !named.ownKind && placeOf(named.url) === "network";
              holdOwn = !holdLocal && (named?.kind === "local" || listedAsCloud);
            }
            // A daemon from before M4 ignores `connectionId` (it would run the task on its own server), one
            // from before CONN-037 ignores `permissionMode` (it would run in Bypass).
            const unsupported: string[] = unsupportedCreateFields(daemonFeatures(msg), command).map((f) => CREATE_FLAGS[f]);
            // One from before ROLE-186 ignores `role` (a review would run as a Coder with every right).
            if (command.role && !supportsRoles(compareProtocol(msg.protocolVersion))) unsupported.push("--role");
            // One from before REL-240 ignores `startWithinMs`: a create that outlives --timeout would still start its turn.
            if (timeoutSec !== undefined && !supportsCreateDeadline(compareProtocol(msg.protocolVersion))) unsupported.push("--timeout");
            // And `localOnly`: an older one would run the review wherever its connection points by then, or compact it
            // through a cloud provider (REL-241); before protocol 61 "local" took in another computer, and there was no
            // `ownServersOnly` (CONN-252).
            if ((holdLocal || holdOwn) && !supportsLan(compareProtocol(msg.protocolVersion))) unsupported.push(command.connectionId ? "review on a local --connection" : "review without --connection");
            // And `review` (REL-241): an older one would give the review every tool, `memory_write` among them.
            if (command.review && !supportsReviewTools(compareProtocol(msg.protocolVersion))) unsupported.push("review");
            if (unsupported.length > 0) {
              err(`${unsupportedText(unsupported)}\n`);
              report?.error({ code: "daemon_too_old", params: { flags: [...new Set(unsupported)] } });
              return finish(1);
            }
            send({
              t: "create",
              reqId,
              cwd: command.cwd,
              prompt: command.task,
              model: command.model,
              inPlace: command.inPlace,
              // The sidebar marks the session «CLI» (CLI-234); an older daemon ignores the field.
              origin: "cli",
              ...(connectionId ? { connectionId } : {}),
              // The daemon holds the session to this Mac at every run (REL-240): an edit of that connection to one
              // elsewhere later (between the review and its repair turn) sends nothing.
              ...(holdLocal ? { localOnly: true } : {}),
              ...(holdOwn ? { ownServersOnly: true } : {}),
              // Read-only review tools only (REL-241), at every run of the session.
              ...(command.review ? { review: true } : {}),
              ...(command.permissionMode ? { permissionMode: command.permissionMode } : {}),
              ...(command.role ? { role: command.role } : {}),
              // What is left of --timeout (REL-240): made later, the daemon starts no turn, also when this CLI is gone.
              ...(timeoutSec !== undefined ? { startWithinMs: Math.max(0, Math.floor(timeoutSec * 1000 - (Date.now() - runStart))) } : {}),
              // And the same deadline as a time (codex round 2): the daemon runs on this machine, so a create that waited in its
              // queue past it starts nothing either.
              ...(timeoutSec !== undefined ? { startBy: Math.floor(runStart + timeoutSec * 1000) } : {}),
            });
            requestSent = true;
          } else {
            const target = msg.sessions.find((s) => s.id === command.session);
            if (!target) {
              err(`${formatError({ code: "unknown_session", params: { id: command.session } })}\n`);
              report?.error({ code: "unknown_session", params: { id: command.session } });
              return finish(exitCode(1, EXIT.badArguments));
            }
            if (report) {
              report.setSession(target.id);
              idleAtStart = FINAL.includes(target.status);
              report.meta(target);
              for (const s of msg.sessions) if (s.parentId === command.session) report.chip(s);
            }
            // Chips that already exist: only their changes from now on are printed.
            for (const s of msg.sessions) if (s.parentId === command.session) chips.set(s.id, s);
            if (command.kind === "resume") {
              resumeAck = supportsResumeAck(compareProtocol(msg.protocolVersion));
              resumeAlwaysAnswered = supportsResumeDropped(compareProtocol(msg.protocolVersion));
              if (!resumeAck) {
                // A request already waiting that this CLI would answer: refused before anything is sent (REL-242).
                for (const s of msg.sessions) {
                  if (s.permissionRequest) onPermissionRequest(s.id, s.permissionRequest);
                  if (s.questionRequest) onQuestion(s.id, s.questionRequest);
                  if (s.roleSwitchRequest) onRoleSwitch(s.id, s.roleSwitchRequest);
                  if (finished) return;
                }
              }
              send(resumeAck ? { t: "resume", reqId, id: command.session } : { t: "resume", id: command.session });
            }
            else send({ t: "prompt", id: command.session, text: command.text });
            requestSent = true;
            for (const s of msg.sessions) latestMeta.set(s.id, s);
            finalAtStart = FINAL.includes(target.status);
            // A request that was already pending (a prompt to a waiting session). For `--resume` (REL-241) only once the
            // daemon took the resume: a refused one (`not_resumable`) answers nothing, in machine mode denies nothing.
            if (command.kind !== "resume") answerPending();
          }
          return;
        case "resumed":
          // This CLI's resume was taken (REL-241): now the requests it was waiting on are answered.
          if (msg.reqId === reqId) answerPending();
          return;
        case "created":
          if (msg.reqId !== reqId) return;
          sessionId = msg.id;
          printer.line(`session ${msg.id}`);
          report?.setSession(msg.id);
          if (interrupted) {
            if (timedOut) abortForTimeout();
            else send({ t: "abort", id: msg.id });
          }
          return;
        case "error":
          // The daemon made the session too late for --timeout and started nothing (REL-240): a timeout, exit 4, also when
          // its answer comes a moment before this CLI's own timer.
          if (msg.code === "start_deadline_passed" && msg.reqId === reqId) {
            if (!timedOut) {
              timedOut = true;
              if (report) {
                err(`gremlin: timeout after ${timeoutSec}s: the daemon started no turn\n`);
                report.error({ code: "timeout", params: { seconds: timeoutSec } });
              } else printer.line(`[timeout after ${timeoutSec}s: the daemon started no turn]`);
            }
            return finish(EXIT.timeout);
          }
          // A denial that came too late (the request ended, another client answered): the turn goes on.
          if (msg.reqId !== undefined && denyReqs.has(msg.reqId)) {
            err(`${formatError(msg)}\n`);
            return;
          }
          // Our resume, dropped by a stop before it began (REL-242): `aborted` is all there is to say about this run.
          if (report && msg.code === "aborted" && msg.reqId === reqId && command.kind === "resume") {
            err(`${formatError(msg)}\n`);
            report.error(msg);
            return finish(timedOut ? EXIT.timeout : interrupted ? EXIT.interrupted : EXIT.error);
          }
          runError(msg);
          // A failed save of an `always` rule: the call ran, the turn goes on.
          if (msg.reqId !== undefined && acks.has(msg.reqId)) return acked(msg.reqId, false);
          // Machine mode: a role, model, connection or session the daemon does not know is a bad argument.
          // A deadline already passed stays a timeout.
          if (timedOut) return finish(EXIT.timeout);
          return finish(exitCode(1, BAD_ARGUMENT_CODES.has(msg.code) ? EXIT.badArguments : EXIT.error));
        case "permissionRules":
          if (msg.reqId !== undefined && acks.has(msg.reqId)) acked(msg.reqId, true);
          return;
        case "session": {
          latestMeta.set(msg.session.id, msg.session);
          // The resume was taken (REL-241): the session left its final status after our request.
          if (command.kind === "resume" && !resumeAck && requestSent && finalAtStart && msg.session.id === sessionId && !FINAL.includes(msg.session.status)) answerPending();
          if (sessionId !== null && msg.session.parentId === sessionId) {
            // Machine mode lists the session's chips with or without `--wait-tasks`.
            report?.chip(msg.session);
            if (waitTasks) onChip(msg.session);
            return;
          }
          if (msg.session.id !== sessionId) return;
          // Its subagents (CHIP-217): one that ended while we watched owes a report, as a chip does.
          let subagentsChanged = false;
          if (waitTasks) {
            for (const x of msg.session.subagents ?? []) {
              const before = subagents.get(x.id);
              subagents.set(x.id, x.status);
              if (before === x.status) continue;
              subagentsChanged = true;
              if (x.status === "running" && before !== "running") printer.line(`[subagent "${x.name}" running]`);
              else if (!activeSubagent(x.status) && (before === undefined || activeSubagent(before))) {
                if (activeSubagent(before) && (x.status === "done" || x.status === "error")) awaitingReports.add(x.id);
                if (before !== undefined) printer.line(`[subagent "${x.name}" ${x.status}]`);
              }
            }
          }
          const status = msg.session.status;
          const previous = lastStatus;
          lastStatus = status;
          if (report) {
            report.meta(msg.session);
            // Statuses before our text was taken belong to an earlier run, except the `stopped` that dropped it.
            // A new session has no earlier run: its `queued` and `running` before the echo are this run's.
            // So has a session that was idle when our request went out.
            if (status !== previous && (started || command.kind === "create" || idleAtStart || status === "stopped")) report.event("status", { status });
          }
          if (!FINAL.includes(status)) return;
          // Our resume is not answered yet (REL-242): the session still shows how its last run ended (a model change being
          // checked says so again). A daemon of protocol 60 answers every resume, with `resumed` or an error; an older one
          // says nothing of a dropped one, so there its `stopped` ends the wait as before (codex round 2).
          if (command.kind === "resume" && resumeAlwaysAnswered && !pendingAnswered) return;
          // `stopped` before our text was taken: the abort dropped it with the queue.
          if (!started && status !== "stopped") return;
          if (status === previous) {
            // The last subagent ended without a report (interrupted by another client) while the session stayed idle
            // (REL-220): nothing more comes, the wait is over.
            if (waitTasks && subagentsChanged && started && activeChips() === 0 && awaitingReports.size === 0) done();
            return;
          }
          printer.line(`[${status}]${status === "done" ? "" : ` ${msg.session.title}`}`);
          // The turn ended on a cut reply (POLISH-243): said, never continued by the CLI. Only this run's turn counts
          // (codex round 1): a refused command never gets here.
          report?.finished(msg.session);
          if (status === "done" && msg.session.lengthCut) {
            printer.line(formatLengthCut(msg.session.lengthCut, msg.session.id));
            report?.event("lengthCut", { ...msg.session.lengthCut });
          }
          lastSessionError = status === "error" ? (msg.session.error?.code ?? null) : null;
          if (status === "error" && msg.session.error) runError(msg.session.error, "error");
          // Chips still work, or a report is on its way: the session will run again.
          if (waitTasks && !interrupted && (activeChips() > 0 || awaitingReports.size > 0)) {
            printer.line(`[waiting for ${activeChips() + awaitingReports.size} task report(s)]`);
            return;
          }
          return done();
        }
        case "sessionDeleted":
          latestMeta.delete(msg.id);
          report?.chipDeleted(msg.id);
          if (chips.delete(msg.id)) {
            awaitingReports.delete(msg.id);
            // A deleted chip sends no report: the wait may be over.
            if (started && lastStatus !== null && FINAL.includes(lastStatus) && activeChips() === 0 && awaitingReports.size === 0) {
              done();
            }
            return;
          }
          if (msg.id !== sessionId) return;
          printer.line("[deleted]");
          if (report) {
            err("gremlin: the session was deleted\n");
            report.error({ code: "session_deleted", params: { id: msg.id } });
          }
          return finish(1);
        case "permissionRequest":
          onPermissionRequest(msg.id, msg.request);
          return;
        case "questionRequest":
          onQuestion(msg.id, msg.request);
          return;
        case "questionResolved":
          requestEnded(msg.requestId);
          if (msg.id === sessionId) printer.line(`[question ${msg.outcome}]`);
          return;
        case "roleSwitchRequest":
          onRoleSwitch(msg.id, msg.request);
          return;
        case "roleSwitchResolved":
          requestEnded(msg.requestId);
          if (msg.id === sessionId) printer.line(`[role switch ${msg.outcome}]`);
          return;
        case "plan":
          if (msg.id === sessionId && msg.plan) printer.line(formatPlan(msg.plan));
          return;
        case "compactionStart":
          if (msg.id === sessionId && started) printer.line(formatCompactionStart(msg));
          return;
        case "compactionEnd":
          if (msg.id !== sessionId || !started) return;
          if (msg.compaction) printer.line(formatCompaction(msg.compaction));
          else printer.line(`[compaction failed${msg.fallback ? `, jev not used: ${fallbackText(msg.fallback)}` : ""}] ${formatError(msg.error ?? { code: "internal" })}`);
          return;
        case "permissionResolved":
          requestEnded(msg.requestId);
          if (msg.id === sessionId || chips.has(msg.id)) printer.line(`[permission ${msg.outcome}]`);
          return;
        case "streamStart":
          if (msg.id === sessionId && started) printer.streamStart();
          return;
        case "delta":
          if (msg.id === sessionId && started) {
            printer.delta(msg.kind, msg.delta);
            report?.event(msg.kind, { delta: msg.delta });
          }
          return;
        case "toolStart":
          if (msg.id === sessionId && started) {
            printer.toolStart(msg.name, msg.args);
            report?.event("tool", { name: msg.name, args: msg.args });
          }
          return;
        case "turnChanges":
          if (msg.id === sessionId && started) report?.addChanges(msg.changes);
          return;
        case "message":
          if (msg.id !== sessionId) return;
          // Before the started check: a report read ahead of our own message still settles its chip.
          if (msg.message.role === "user" && msg.message.origin?.kind === "taskReport") awaitingReports.delete(msg.message.origin.taskId);
          if (!started) {
            if (isOurs(msg.message)) {
              started = true;
              if (command.kind === "resume" && !resumeAck) answerPending();
            }
            return;
          }
          if (msg.message.role === "user" && msg.message.origin?.kind === "taskReport") {
            const r = msg.message.origin;
            // A subagent's report (CHIP-217) is not a chip's (REL-220).
            printer.line(`[report] ${r.subagent ? "subagent" : "task"} "${r.title}" ${r.status}${cutMark(r.lengthCut)}${r.recap ? `: ${r.recap.split("\n")[0]}` : ""}`);
            report?.event("report", { title: r.title, status: r.status, recap: r.recap, subagent: r.subagent === true, lengthCut: r.lengthCut ?? null });
            return;
          }
          if (report) {
            const m = msg.message;
            if (m.role === "toolResult") {
              report.event("toolResult", { name: m.toolName, ok: !m.isError, text: m.text });
              // Only a successful `turn_summary` as the latest tool result (codex round 1).
              summaryAfterReply = m.toolName === TURN_SUMMARY_TOOL && !m.isError;
            } else if (m.role === "assistant") {
              report.addUsage(m.usage);
              report.text = finalText(m.text, summaryAfterReply, lastReplyText);
              lastReplyText = m.text;
              summaryAfterReply = false;
              if (m.error) runError(m.error, "error");
            }
            return;
          }
          printer.message(msg.message);
          return;
      }
    });
  });
}

/** The tool that ends a turn with a summary (CHAT-100). */
const TURN_SUMMARY_TOOL = "turn_summary";

/**
 * Machine mode's `text` after reply `text` (REL-240): the last reply wins, also an empty one, so an earlier progress
 * note (or a review's draft JSON) is never taken for the answer. One exception, kept from CLI-235: the agent often
 * answers in the reply that calls `turn_summary` and then ends with an empty reply. An empty reply right after a
 * `turn_summary` result (`afterSummary`) keeps the text of the reply before it (`before`, the one that called it).
 */
export function finalText(text: string, afterSummary: boolean, before: string): string {
  if (text.trim()) return text;
  return afterSummary && before.trim() ? before : "";
}

/** `--reply`, `--set-mode`, `--rules`: one request, one answer. */
function runControl(
  command: Extract<CliCommand, { kind: "reply" | "answer" | "setMode" | "rules" | "compact" }>,
  url: string,
  token: string,
  out: (s: string) => void,
  err: (s: string) => void,
): Promise<number> {
  return new Promise<number>((resolveExit) => {
    let ws: WebSocket;
    try {
      ws = new WebSocket(url);
    } catch {
      err(`gremlin: bad daemon address: ${url}\n`);
      return resolveExit(2);
    }
    let finished = false;
    const finish = (code: number): void => {
      if (finished) return;
      finished = true;
      ws.close();
      resolveExit(code);
    };
    const send = (msg: object): void => ws.send(JSON.stringify(msg));
    const warnProtocol = protocolWarner(err);
    const reqId = "cli-1";
    let requestId: string | null = null;
    /** The answer this CLI sent to a question, as the daemon broadcasts it once taken. */
    let sentAnswer: string | null = null;
    ws.addEventListener("open", () => send({ t: "hello", token }));
    ws.addEventListener("error", () => {
      err(`gremlin: cannot connect to the daemon at ${url}. Start it with \`pnpm daemon\`.\n`);
      finish(2);
    });
    ws.addEventListener("close", () => {
      if (finished) return;
      err("gremlin: the daemon closed the connection\n");
      finish(2);
    });
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data)) as ServerMessage;
      switch (msg.t) {
        case "init": {
          warnProtocol(msg.protocolVersion);
          if (command.kind === "rules") {
            out(msg.permissionRules ? `${formatRules(msg.permissionRules)}\n` : "the daemon has no permission rules\n");
            return finish(0);
          }
          const target = msg.sessions.find((x) => x.id === command.session);
          if (!target) {
            err(`${formatError({ code: "unknown_session", params: { id: command.session } })}\n`);
            return finish(1);
          }
          if (command.kind === "compact") {
            // Done with `compacted` (our reqId) or an error.
            send({ t: "compact", reqId, id: command.session });
            return;
          }
          if (command.kind === "setMode") {
            // A daemon from before CONN-037 has no permission modes (POLISH-073).
            if (!daemonFeatures(msg).permissionModes) {
              err(`${unsupportedText(["--set-mode"])}\n`);
              return finish(1);
            }
            // Done once saved: `permissionModeSet` with our reqId, or an error.
            send({ t: "setPermissionMode", reqId, id: command.session, mode: command.mode });
            return;
          }
          // The agent's ask for a wider role (ROLE-197): yes or no.
          const roleSwitch = target.roleSwitchRequest;
          if (roleSwitch && roleSwitch.id === command.requestId) {
            const word = command.kind === "answer" && "text" in command.answer ? command.answer.text.trim().toLowerCase() : "";
            if (word !== "yes" && word !== "no") {
              err("this request takes yes or no\n");
              return finish(1);
            }
            requestId = roleSwitch.id;
            out(`${formatRoleSwitch(roleSwitch)}\n`);
            sentAnswer = word;
            send({ t: "roleSwitchReply", reqId, id: command.session, requestId, decision: word });
            return;
          }
          // The agent's question (CHAT-097): a decision word is then just the user's text.
          const question = target.questionRequest;
          if (question && question.id === command.requestId) {
            requestId = question.id;
            out(`${formatQuestion(question)}\n`);
            let answer: QuestionAnswer = command.kind === "answer" ? command.answer : { text: command.decision };
            // A question without options (TALK-121) takes digits as words, as typed (TALK-123): the daemon then
            // broadcasts that text, and this CLI knows its answer was taken.
            if ("option" in answer && question.options.length === 0) answer = { text: (command.kind === "answer" && command.words) || String(answer.option) };
            sentAnswer = JSON.stringify("option" in answer ? { option: answer.option } : { text: answer.text.trim() });
            send({ t: "questionReply", reqId, id: command.session, requestId, answer });
            return;
          }
          // A yes or no again after a lost connection (ROLE-199): the ask is gone from the session, but the daemon
          // confirms the answer it took (`roleSwitchResolved` to this client), or says `role_switch_request_gone`.
          const repeat = command.kind === "answer" && "text" in command.answer ? command.answer.text.trim().toLowerCase() : "";
          if ((repeat === "yes" || repeat === "no") && supportsRoleSwitch(compareProtocol(msg.protocolVersion))) {
            requestId = command.requestId;
            sentAnswer = repeat;
            send({ t: "roleSwitchReply", reqId, id: command.session, requestId, decision: repeat });
            return;
          }
          if (command.kind === "answer") {
            err(`${formatError({ code: "question_request_gone", params: { id: command.session, requestId: command.requestId } })}\n`);
            return finish(1);
          }
          const request = target.permissionRequest;
          if (!request || request.id !== command.requestId) {
            err(`${formatError({ code: "permission_request_gone", params: { id: command.session, requestId: command.requestId } })}\n`);
            return finish(1);
          }
          requestId = request.id;
          out(`${formatPermissionRequest(request)}\n`);
          // The daemon checks the id again: a request that ended meanwhile is `permission_request_gone`.
          send({ t: "permissionReply", reqId, id: command.session, requestId, decision: command.decision });
          return;
        }
        case "error":
          err(`${formatError(msg)}\n`);
          return finish(1);
        case "compactionStart":
          if (command.kind === "compact" && msg.id === command.session) out(`${formatCompactionStart(msg)}\n`);
          return;
        case "compacted":
          if (msg.reqId === reqId) {
            out(`${formatCompaction(msg.compaction)}\n`);
            finish(0);
          }
          return;
        case "permissionModeSet":
          if (msg.reqId === reqId) {
            out(`mode: ${msg.mode}\n`);
            finish(0);
          }
          return;
        case "permissionResolved":
          if (msg.requestId === requestId) {
            out(`[permission ${msg.outcome}]\n`);
            // An `always` ends when its rule is saved (`permissionRules` with our reqId) or not (`error`).
            if (!(command.kind === "reply" && command.decision === "always")) finish(0);
          }
          return;
        case "permissionRules":
          if (msg.reqId === reqId) {
            out("[rule saved]\n");
            finish(0);
          }
          return;
        case "roleSwitchResolved":
          if (msg.requestId === requestId) {
            // Another client answered first with the other answer: ours gets `role_switch_request_gone` (an error).
            if (msg.outcome !== "aborted" && msg.outcome !== sentAnswer) return;
            out(`[role switch ${msg.outcome}]\n`);
            // A yes taken but not applied: the role became unavailable meanwhile (ROLE-199).
            if (msg.unavailable) {
              err(`${formatError({ code: "role_unavailable", params: { ...msg.unavailable } })}\n`);
              return finish(1);
            }
            finish(msg.outcome === "aborted" ? 1 : 0);
          }
          return;
        case "questionResolved":
          if (msg.requestId === requestId) {
            // Another client answered first with another answer: ours gets `question_request_gone` (an error).
            if (msg.outcome === "answered" && (msg.by === "parent" || JSON.stringify(msg.answer) !== sentAnswer)) return;
            out(`[question ${msg.outcome}]\n`);
            finish(msg.outcome === "answered" ? 0 : 1);
          }
          return;
      }
    });
  });
}

/**
 * The daemon's default connection when it is on this Mac (REL-240, CONN-252: `review` without `--connection`), by its
 * address, so it holds with an older daemon too; else the refusal: the
 * detail and params of `cloud_needs_connection`. A daemon that does not say what its default connection is
 * (from before M4) is refused too: the review would go wherever that daemon sends it.
 */
export function localDefault(init: Pick<Extract<ServerMessage, { t: "init" }>, "connections" | "defaultConnectionId">): { id: string } | { refused: { detail: string; params: Params } } {
  const list = Array.isArray(init.connections) ? init.connections : [];
  const local = list.filter(onThisMac).map((c) => c.id);
  const fallback = local.length > 0 ? ` Connections on this Mac: ${local.join(", ")}.` : " There is no connection on this Mac.";
  const found = init.defaultConnectionId ? list.find((c) => c.id === init.defaultConnectionId) : undefined;
  if (!found) {
    return {
      refused: {
        detail: forSystem(`review sends code only to a connection on this Mac unless --connection names one, and this daemon does not say where its default connection is. Pass --connection <id>.${fallback}`),
        params: { localConnections: local.join(", ") },
      },
    };
  }
  if (onThisMac(found)) return { id: found.id };
  const where = found.kind === "cloud" ? "is a cloud provider" : placeOf(found.url) === "network" ? "is a server on the local network, not on this Mac" : "is a server outside this Mac";
  return {
    refused: {
      detail: forSystem(`the default connection "${found.displayName}" (${found.id}) ${where}, and review sends code (the diff, uncommitted and new files) off this Mac only when --connection names that connection. Pass --connection ${found.id} to review there, or --connection <id> of one on this Mac.${fallback}`),
      params: { connectionId: found.id, localConnections: local.join(", ") },
    },
  };
}

/** What the daemon's `init` says it understands (POLISH-073): the same test as the GUI client's. */
function daemonFeatures(init: Extract<ServerMessage, { t: "init" }>): DaemonFeatures {
  return { connections: Array.isArray(init.connections), permissionModes: init.permissionRules != null };
}

/**
 * The CLI flag behind each `create` field an older daemon would ignore. `scratch` (POLISH-078) and `chat` (POLISH-113) are never sent:
 * the CLI always starts a session in its `--cwd` folder.
 */
const CREATE_FLAGS: Record<CreateField, string> = {
  connectionId: "--connection",
  chipConnectionId: "--connection",
  permissionMode: "--mode",
  scratch: "--cwd",
  chat: "--cwd",
};

/**
 * The refusal when the daemon does not know a flag of the command (POLISH-073): nothing is sent, since an
 * older daemon would ignore the field and run the task some other way (on its own server, in Bypass).
 */
export function unsupportedText(flags: readonly string[]): string {
  const list = [...new Set(flags)].join(", ");
  return `gremlin: this daemon is too old for ${list} (it would ignore ${flags.length > 1 ? "them" : "it"}); nothing was sent. Update and restart the daemon.`;
}

/**
 * A warning when the daemon's protocol differs from the CLI's (POLISH-065), or null on a match. The CLI
 * goes on: commands without new fields work with an older daemon as before.
 */
export function protocolWarning(daemonVersion: unknown): string | null {
  const p = compareProtocol(daemonVersion);
  if (p.match === "match") return null;
  const theirs = p.daemon === null ? "no protocol version" : `protocol ${p.daemon}`;
  return p.match === "daemon_outdated"
    ? `gremlin: warning: the daemon is older than this CLI (${theirs}, the CLI has ${p.client}); restart it from this checkout to get every feature`
    : `gremlin: warning: the daemon is newer than this CLI (${theirs}, the CLI has ${p.client}); update this checkout`;
}

/** Writes `protocolWarning` to stderr at most once (POLISH-073). */
function protocolWarner(err: (s: string) => void): (version: unknown) => void {
  let warned = false;
  return (version) => {
    if (warned) return;
    warned = true;
    const warning = protocolWarning(version);
    if (warning) err(`${warning}\n`);
  };
}

/** `[compacting auto: 26000 of 32768 tokens]` */
export function formatCompactionStart(m: { trigger: string; method: string; tokensBefore: number; window: number }): string {
  return `[compacting ${m.trigger} (${m.method}): ${m.tokensBefore} of ${m.window} tokens]`;
}

/**
 * `[compacted auto (summary): 26000 -> 5000 tokens, 12 messages summarized, 4 kept]`; a `jev` one says what
 * it removed, a fallback why Jev was not used (`, jev not used: openrouter_no_key`).
 */
export function formatCompaction(c: CompactionInfo): string {
  let out = `[compacted ${c.trigger} (${c.method}): ${c.tokensBefore} -> ${c.tokensAfter} tokens, `;
  out += c.jev
    ? `${c.jev.callsDropped} calls removed, ${c.jev.resultsDropped} results cut (${c.jev.reduction}%)`
    : `${c.summarized} messages summarized, ${c.kept} kept`;
  if (c.fallback) out += `, jev not used: ${fallbackText(c.fallback)}`;
  return `${out}]`;
}

function fallbackText(f: CompactionFallback): string {
  const p = f.error.params && Object.keys(f.error.params).length ? ` ${JSON.stringify(f.error.params)}` : "";
  return `${f.error.code}${p}`;
}

/**
 * `--mcp-login`: asks the daemon for the server's authorization URL, prints it and waits until the
 * browser came back (the daemon's own page) and the login ended: 0 signed in, 1 failed. `--mcp-logout`:
 * one request, one answer.
 */
function runMcpAuth(command: Extract<CliCommand, { kind: "mcpLogin" | "mcpLogout" }>, url: string, token: string, out: (s: string) => void, err: (s: string) => void): Promise<number> {
  return new Promise<number>((resolveExit) => {
    let ws: WebSocket;
    try {
      ws = new WebSocket(url);
    } catch {
      err(`gremlin: bad daemon address: ${url}\n`);
      return resolveExit(2);
    }
    let finished = false;
    const finish = (code: number): void => {
      if (finished) return;
      finished = true;
      ws.close();
      resolveExit(code);
    };
    const reqId = "cli-mcp";
    let loginId: string | null = null;
    const warnProtocol = protocolWarner(err);
    ws.addEventListener("open", () => ws.send(JSON.stringify({ t: "hello", token })));
    ws.addEventListener("error", () => {
      err(`gremlin: cannot connect to the daemon at ${url}. Start it with \`pnpm daemon\`.\n`);
      finish(2);
    });
    ws.addEventListener("close", () => {
      if (finished) return;
      err("gremlin: the daemon closed the connection\n");
      finish(2);
    });
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data)) as ServerMessage;
      switch (msg.t) {
        case "init":
          warnProtocol(msg.protocolVersion);
          ws.send(JSON.stringify({ t: command.kind === "mcpLogin" ? "mcp.login" : "mcp.logout", reqId, name: command.name, ...(command.project !== undefined ? { cwd: command.project } : {}) }));
          return;
        case "error":
          if (msg.reqId !== reqId) return;
          err(`${formatError(msg)}\n`);
          return finish(1);
        case "mcpLogin":
          if (msg.reqId !== reqId) return;
          loginId = msg.loginId;
          out(`open this URL in a browser to sign in to ${msg.name}:\n${msg.url}\nwaiting for the browser...\n`);
          return;
        case "mcpLoginResult":
          if (msg.loginId !== loginId) return;
          if (msg.ok) {
            out(`signed in to ${msg.name}\n`);
            return finish(0);
          }
          err(`${formatError(msg.error ?? { code: "internal" })}\n`);
          return finish(1);
        case "mcpServer":
          if (msg.reqId !== reqId) return;
          out(`signed out of ${msg.server.name} (${msg.server.state.status})\n`);
          return finish(0);
      }
    });
  });
}

/**
 * The connection for a command (CLI-234): with `--url` as before (`resolveConnection`); without it the daemon of
 * daemon.json when live, else one `ensure` starts headless. GREMLIN_TOKEN, when set, is the token sent.
 */
export async function connectDaemon(
  url: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
  ensure: (opts: EnsureOptions) => Promise<EnsuredDaemon> = ensureDaemon,
  note?: (line: string) => void,
  /** `--timeout` as a `Date.now()` (REL-241): the wait for a daemon to start ends then (`DaemonWaitTimeout`). */
  deadline?: number,
  /** Ctrl+C (REL-241): the wait for a daemon to start ends (`DaemonWaitInterrupted`). */
  signal?: AbortSignal,
): Promise<Connection> {
  if (url !== undefined) return resolveConnection(url, env);
  let ensured: EnsuredDaemon;
  try {
    ensured = await ensure({ env, ...(note ? { note } : {}), ...(deadline !== undefined ? { deadline } : {}), ...(signal ? { signal } : {}) });
  } catch (err) {
    if (err instanceof DaemonStartError) throw new CliError(err.code, err.params);
    throw err;
  }
  return { url: `ws://127.0.0.1:${ensured.info.port}`, token: env.GREMLIN_TOKEN || ensured.info.token };
}

export interface MainOptions {
  /** Folder relative paths (`--cwd`, `--project`) start from. */
  baseDir: string;
  env?: NodeJS.ProcessEnv;
  out?: (s: string) => void;
  err?: (s: string) => void;
  /** How a missing daemon is started; default `ensureDaemon` (tests pass their own). */
  ensure?: (opts: EnsureOptions) => Promise<EnsuredDaemon>;
}

/** A usage error on stderr (CLI-251): the message on one line and where the help is, not the whole help. */
function usageError(message: string): string {
  return `${escapeControl(`gremlin: ${message.replace(/\s*\n\s*/g, " ")}`)}\nHelp: gremlin --help\n`;
}

/** The whole CLI on `argv` (without the program and `cli`): resolves with the exit code. */
export async function main(argv: string[], opts: MainOptions): Promise<number> {
  const env = opts.env ?? process.env;
  const out = opts.out ?? ((s: string) => void process.stdout.write(s));
  const err = opts.err ?? ((s: string) => void process.stderr.write(s));
  // `help` and `help agents` as words (CLI-237): another agent learns the command in one call. Only with no options:
  // `help --session <id>` stays the text "help" sent to a session, as parseCli takes words before options.
  if (argv[0] === "help" && !argv.some((a) => a.startsWith("-"))) {
    const topic = argv.slice(1).join(" ");
    if (topic === "") out(`${forSystem(USAGE)}\n`);
    else if (topic === "agents") out(`${forSystem(AGENTS_GUIDE)}\n`);
    else {
      err(usageError(`no help on "${topic}"; try: gremlin help agents`));
      return 2;
    }
    return 0;
  }
  // `review` (CLI-236) as the first word is the review command; elsewhere it stays a word of the task.
  if (argv[0] === "review") return mainReview(argv.slice(1), opts, env, out, err);
  // `mcp` (CLI-260) as the first word manages the global MCP servers; elsewhere it stays a word of the task.
  if (argv[0] === "mcp") return mainMcp(argv.slice(1), opts, env, out, err);
  // Machine mode as asked on the command line (CLI-235): a failure before the run still prints its result.
  // Options only: after `--` the words are the task's.
  const options = argv.includes("--") ? argv.slice(0, argv.indexOf("--")) : argv;
  const asked: MachineFormat | undefined = options.includes("--json-stream") ? "stream" : options.includes("--json") ? "json" : undefined;
  let parsed: ReturnType<typeof parseCli>;
  try {
    parsed = parseCli(argv, opts.baseDir);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    err(usageError(message));
    if (!asked) return 2;
    const report = new MachineReport(asked, out);
    report.error({ code: "bad_arguments", detail: message });
    return report.end(EXIT.badArguments);
  }
  if (parsed.command.kind === "help") {
    out(`${forSystem(USAGE)}\n`);
    return 0;
  }
  if (parsed.command.kind === "version") {
    out(`code-gremlin ${appVersion()} (protocol ${PROTOCOL_VERSION})\n`);
    return 0;
  }
  let connection: Connection;
  let command = parsed.command;
  const agentRun = command.kind === "create" || command.kind === "prompt" || command.kind === "resume" ? command : undefined;
  // `--timeout` covers the wait for a daemon to start (REL-241): the run gets what is left of it.
  const connecting = Date.now();
  const deadline = agentRun?.timeoutSec !== undefined ? connecting + agentRun.timeoutSec * 1000 : undefined;
  try {
    connection = await connectDaemon(parsed.url, env, opts.ensure, (line) => err(`${line}\n`), deadline);
    if (agentRun?.timeoutSec !== undefined) {
      const left = agentRun.timeoutSec - (Date.now() - connecting) / 1000;
      if (left <= 0) throw new DaemonWaitTimeout();
      command = { ...agentRun, timeoutSec: left };
    }
  } catch (e) {
    const machine = agentRun?.machine;
    if (e instanceof DaemonWaitTimeout) {
      // The time ran out before a daemon answered (REL-241): a timeout, exit 4, not an unreachable daemon (5).
      err(`gremlin: timeout after ${agentRun!.timeoutSec}s while waiting for the daemon to start\n`);
      if (!machine) return EXIT.timeout;
      const report = new MachineReport(machine, out);
      report.error({ code: "timeout", params: { seconds: agentRun!.timeoutSec } });
      return report.end(EXIT.timeout);
    }
    if (!(e instanceof CliError)) {
      // Machine mode: an unreadable data folder (GREMLIN_HOME a file, no access) is no daemon to talk to, with a result.
      if (!machine) throw e;
      const detail = e instanceof Error ? e.message : String(e);
      err(`${escapeControl(`error: daemon_unreachable\n  detail: ${detail}`)}\n`);
      const report = new MachineReport(machine, out);
      report.error({ code: "daemon_unreachable", detail });
      return report.end(EXIT.daemonUnreachable);
    }
    err(`${escapeControl(formatError(e))}\n`);
    if (!machine) return 2;
    // A token for another address is the caller's mistake; any other failure means no daemon to talk to.
    const report = new MachineReport(machine, out);
    report.error({ code: e.code, params: e.params });
    return report.end(e.code === "token_required" ? EXIT.badArguments : EXIT.daemonUnreachable);
  }
  return runCli(command, { ...connection, ...(opts.out ? { out: opts.out } : {}), ...(opts.err ? { err: opts.err } : {}) });
}

/**
 * `review` (CLI-236, cli-review.ts): the target first (no daemon needed for a bad one), then the reviewer's turns as
 * machine-mode runs of `runCli`, whose JSON results the review reads. The daemon is reached on the first turn.
 */
async function mainReview(argv: string[], opts: MainOptions, env: NodeJS.ProcessEnv, out: (s: string) => void, err: (s: string) => void): Promise<number> {
  let parsed: ReturnType<typeof parseReviewArgs>;
  try {
    parsed = parseReviewArgs(argv, opts.baseDir);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    err(usageError(message));
    out(jsonLine({ target: null, model: null, sessionId: null, outcome: "bad_arguments", exitCode: EXIT.badArguments, errors: [{ code: "bad_arguments", detail: message }] }));
    return EXIT.badArguments;
  }
  let connection: Connection | null = null;
  const run: ReviewRun = async (command, runOpts) => {
    let captured = "";
    const capture = (s: string): void => void (captured += s);
    const result = (): MachineResult | null => {
      const last = captured.split("\n").filter(Boolean).at(-1);
      try {
        return last ? (JSON.parse(last) as MachineResult) : null;
      } catch {
        return null;
      }
    };
    /** Ctrl+C before the turn (REL-241): the review answers `interrupted`. */
    const interrupted = (): { code: number; result: MachineResult | null } => {
      const report = new MachineReport("json", capture);
      report.error({ code: "interrupted" });
      report.end(EXIT.interrupted);
      return { code: EXIT.interrupted, result: result() };
    };
    if (!connection) {
      const connecting = Date.now();
      const timedOut = (): { code: number; result: MachineResult | null } => {
        err(`gremlin: timeout after ${parsed.command.timeoutSec}s: the daemon took the time\n`);
        const report = new MachineReport("json", capture);
        report.error({ code: "timeout", params: { seconds: parsed.command.timeoutSec } });
        report.end(EXIT.timeout);
        return { code: EXIT.timeout, result: result() };
      };
      try {
        // Starting a daemon counts against `--timeout`, and the wait ends with it (REL-241): the turn gets what is left.
        const deadline = command.timeoutSec !== undefined ? connecting + command.timeoutSec * 1000 : undefined;
        connection = await connectDaemon(parsed.url, env, opts.ensure, (line) => err(`${line}\n`), deadline, runOpts?.signal);
        if (command.timeoutSec !== undefined) {
          const left = command.timeoutSec - (Date.now() - connecting) / 1000;
          if (left <= 0) return timedOut();
          command = { ...command, timeoutSec: left };
        }
      } catch (e) {
        if (e instanceof DaemonWaitTimeout) return timedOut();
        // Ctrl+C while a daemon started (REL-241).
        if (e instanceof DaemonWaitInterrupted) return interrupted();
        const report = new MachineReport("json", capture);
        let code: number = EXIT.daemonUnreachable;
        if (e instanceof CliError) {
          err(`${escapeControl(formatError(e))}\n`);
          report.error({ code: e.code, params: e.params });
          if (e.code === "token_required") code = EXIT.badArguments;
        } else {
          const detail = e instanceof Error ? e.message : String(e);
          err(`${escapeControl(`error: daemon_unreachable\n  detail: ${detail}`)}\n`);
          report.error({ code: "daemon_unreachable", detail });
        }
        report.end(code);
        return { code, result: result() };
      }
    }
    // Ctrl+C that came while the daemon was reached (codex round 2): runCli would not see it, and the turn would run.
    // Checked in the same tick as runCli starts listening.
    if (runOpts?.signal?.aborted) return interrupted();
    const code = await runCli(command, { ...connection, out: capture, err });
    return { code, result: result() };
  };
  return runReview(parsed.command, run, { out, err: (s) => err(escapeControl(s)) });
}

if (import.meta.main) {
  // `pnpm cli` runs from the repo root; INIT_CWD is where the user typed the command.
  // exitCode, not exit(): exit() drops output still buffered for a slow pipe.
  process.exitCode = await main(process.argv.slice(2), { baseDir: process.env.INIT_CWD || process.cwd() });
}

/** `gremlin mcp ...` (CLI-260): the global MCP servers through the daemon (cli-mcp.ts). */
async function mainMcp(argv: string[], opts: MainOptions, env: NodeJS.ProcessEnv, out: (s: string) => void, err: (s: string) => void): Promise<number> {
  // Only before `--`: after it the words are the server's own (`-- server -h localhost`).
  const own = argv.includes("--") ? argv.slice(0, argv.indexOf("--")) : argv;
  if (argv.length === 0 || own.includes("--help") || own.includes("-h") || argv[0] === "help") {
    out(`${forSystem(MCP_USAGE)}\n`);
    return argv.length === 0 ? EXIT.badArguments : 0;
  }
  let parsed: ReturnType<typeof parseMcpArgs>;
  try {
    parsed = parseMcpArgs(argv);
  } catch (e) {
    err(usageError(e instanceof Error ? e.message : String(e)).replace("gremlin --help", "gremlin mcp --help"));
    return EXIT.badArguments;
  }
  let connection: Connection;
  try {
    connection = await connectDaemon(parsed.url, env, opts.ensure, (line) => err(`${line}\n`));
  } catch (e) {
    err(`${escapeControl(e instanceof CliError ? formatError(e) : `error: daemon_unreachable\n  detail: ${e instanceof Error ? e.message : String(e)}`)}\n`);
    // A token for another address is the caller's mistake, as in machine mode: retrying cannot help.
    return e instanceof CliError && e.code === "token_required" ? EXIT.badArguments : EXIT.daemonUnreachable;
  }
  const safeErr = (s: string): void => err(escapeControl(s));
  return runMcp(parsed.command, connection.url, connection.token, (s) => out(escapeControl(s)), safeErr, protocolWarner(safeErr));
}
