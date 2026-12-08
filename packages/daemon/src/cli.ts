// Command-line client for the daemon (M1): start a session, continue one, or list them.
//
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
//
// `--wait-tasks` (with --cwd, --session or --resume) keeps watching until the session and all its chips
// are idle, printing chip status changes and the session's later turns (its chips' reports).
//
// The daemon port and token come from `GREMLIN_HOME/daemon.json`; `--url` and `GREMLIN_TOKEN` override them.
// Daemon errors arrive as codes (SPEC 8.1); the CLI prints the code, params and detail as is,
// and reports its own connection problems the same way.
import { realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { parseArgs } from "node:util";
import { InvalidDaemonInfo, daemonInfoPath, processAlive, readDaemonInfo } from "./daemon-info.ts";
import { compareProtocol, supportsRoleSwitch, unsupportedCreateFields, type CreateField, type DaemonFeatures } from "./protocol-compat.ts";
import type {
  ChatMessage,
  CompactionFallback,
  CompactionInfo,
  Params,
  PermissionDecision,
  PermissionMode,
  PermissionRequest,
  QuestionAnswer,
  QuestionRequest,
  RoleSwitchRequest,
  TaskPlan,
  PermissionRulesState,
  ServerMessage,
  SessionMeta,
  SessionStatus,
  SubagentStatus,
  UserError,
} from "./protocol.ts";

const FINAL: SessionStatus[] = ["done", "error", "stopped"];
const RESULT_PREVIEW_LINES = 8;
const RESULT_PREVIEW_CHARS = 600;

export type CliCommand =
  | {
      kind: "create";
      cwd: string;
      task: string;
      model?: string;
      connectionId?: string;
      inPlace?: boolean;
      waitTasks?: boolean;
      permissionMode?: PermissionMode;
      answer?: PermissionDecision;
    }
  | { kind: "prompt"; session: string; text: string; waitTasks?: boolean; answer?: PermissionDecision }
  | { kind: "resume"; session: string; waitTasks?: boolean; answer?: PermissionDecision }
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
  | { kind: "help" };

const DECISIONS: readonly string[] = ["once", "always", "deny"];
const MODES: readonly string[] = ["ask", "auto", "bypass"];

const USAGE = `Usage:
  cli --cwd <folder> [--model <id>] [--connection <id>] [--in-place] "<task>"   start a session in <folder>
  cli --session <id> "<text>"                               continue a session
  cli --resume <id>                                         continue a stopped session or chip
  cli --list                                                list sessions
  cli --reply <id> --request <rid> once|always|deny         answer the session's permission request <rid>
  cli --reply <id> --request <rid> <n>|"<text>"             answer the agent's question <rid>: option n or own text
  cli --reply <id> --request <rid> yes|no                   answer the agent's ask <rid> to switch to a wider role
  cli --set-mode <id> ask|auto|bypass                       change a session's permission mode
  cli --rules                                               show Auto's lists and the project rules
  cli --compact <id>                                        compact the session's context now
  cli --mcp-login <server> [--project <folder>]             sign in to an HTTP MCP server: prints the URL
                                                            to open in a browser and waits until it is done
  cli --mcp-logout <server> [--project <folder>]            sign out of an HTTP MCP server

Options:
  --connection <id>  connection of the model, from config.json (default: the daemon's default one)
  --in-place         work right in <folder> on its current branch (default: a new git worktree)
  --wait-tasks       wait until the session's chips (start_task) and subagents end and their reports are handled
  --mode <mode>      permission mode of a new session: ask, auto or bypass (default: the daemon's)
  --answer <d>       answer every permission request of the session (and its chips) with once, always
                     or deny; without it the CLI prints the request and waits for --reply
  --project <dir>    with --mcp-login / --mcp-logout: a folder of the project whose .mcp.json has the server
  --url <ws-url>     daemon address (default: the port in $GREMLIN_HOME/daemon.json)

Environment:
  GREMLIN_TOKEN      daemon token (default: the token in $GREMLIN_HOME/daemon.json)
  GREMLIN_HOME       data folder (default ~/.code-gremlin)`;

/** Parses argv (without `bun` and the script). Throws with a usage hint on bad input. */
export function parseCli(argv: string[], baseDir: string): { command: CliCommand; url?: string } {
  const { values, positionals } = parseArgs({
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
    },
    allowPositionals: true,
  });
  const url = values.url;
  if (url !== undefined && !/^wss?:\/\/[^/\s]+/.test(url)) throw new Error(`--url must be a ws:// address, got "${url}"`);
  if (values.help) return { command: { kind: "help" }, url };
  const text = positionals.join(" ");
  const modes = [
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
  if (modes !== 1) throw new Error("use exactly one of --cwd, --session, --resume, --list, --reply, --set-mode, --rules, --compact, --mcp-login, --mcp-logout");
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
      command.project = isAbsolute(values.project) ? values.project : `${baseDir.replace(/\/+$/, "")}/${values.project}`;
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
    return { command: { kind: "resume", session: values.resume, ...(waitTasks ? { waitTasks } : {}), ...(answer ? { answer } : {}) }, url };
  }
  if (!text.trim()) throw new Error("the task text is missing");
  if (values.session !== undefined) {
    if (values.model !== undefined) throw new Error("--model works only with --cwd");
    if (values.connection !== undefined) throw new Error("--connection works only with --cwd");
    if (values["in-place"]) throw new Error("--in-place works only with --cwd");
    return { command: { kind: "prompt", session: values.session, text, ...(waitTasks ? { waitTasks } : {}), ...(answer ? { answer } : {}) }, url };
  }
  // An empty value (an unset shell variable) must not fall back to the current folder.
  if (!values.cwd!.trim()) throw new Error("--cwd needs a folder");
  // Not path.resolve: it folds `link/..` by text, while the filesystem follows the link.
  // runCli turns this into the real path.
  const cwd = isAbsolute(values.cwd!) ? values.cwd! : `${baseDir.replace(/\/+$/, "")}/${values.cwd!}`;
  const command: CliCommand = { kind: "create", cwd, task: text, model: values.model };
  if (values.connection !== undefined) {
    if (!values.connection.trim()) throw new Error("--connection needs an id");
    command.connectionId = values.connection.trim();
  }
  if (values["in-place"]) command.inPlace = true;
  if (waitTasks) command.waitTasks = true;
  if (values.mode !== undefined) command.permissionMode = values.mode as PermissionMode;
  if (answer) command.answer = answer;
  return { command, url };
}

/**
 * The real path of an absolute path, read the way the filesystem does: each symlink is followed
 * before a later `..` applies (`realpath` in Node and Bun folds `..` by text first).
 */
export function physicalPath(path: string): string {
  let current = realpathSync("/");
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      // `file/..` is ENOTDIR for the filesystem, not the file's folder.
      if (!statSync(current).isDirectory()) throw new Error(`not a directory: ${current}`);
      current = dirname(current);
    } else {
      current = realpathSync(join(current, part));
    }
  }
  return current;
}

/** CLI-side errors, printed like daemon errors. */
export type CliErrorCode =
  /** No `daemon.json`: the daemon is not running. params: { file } */
  | "daemon_not_running"
  /** `daemon.json` names a process that no longer exists (the daemon crashed). params: { file, pid } */
  | "daemon_info_stale"
  /** `daemon.json` is not a daemon record. params: { file } */
  | "daemon_info_invalid"
  /** `--url` names another address than `daemon.json`: its token is not sent there. Set GREMLIN_TOKEN. params: { url } */
  | "token_required";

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
  return line;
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
  input: Exclude<CliCommand, { kind: "help" }>,
  opts: Connection & { out?: (s: string) => void; err?: (s: string) => void },
): Promise<number> {
  // Everything printed passes through escapeControl: it carries model and tool text.
  const rawOut = opts.out ?? ((s) => void process.stdout.write(s));
  const rawErr = opts.err ?? ((s) => void process.stderr.write(s));
  const out = (s: string): void => rawOut(escapeControl(s));
  const err = (s: string): void => rawErr(escapeControl(s));
  const { url, token } = opts;
  const printer = new Printer(out);
  if (input.kind === "reply" || input.kind === "answer" || input.kind === "setMode" || input.kind === "rules" || input.kind === "compact") return runControl(input, url, token, out, err);
  if (input.kind === "mcpLogin" || input.kind === "mcpLogout") return runMcpAuth(input, url, token, out, err);
  let command = input;

  if (command.kind === "create") {
    try {
      const real = physicalPath(command.cwd);
      if (!statSync(real).isDirectory()) throw new Error("not a directory");
      command = { ...command, cwd: real };
    } catch {
      err(`cli: --cwd is not a folder: ${command.cwd}\n`);
      return 2;
    }
  }

  let ws: WebSocket;
  try {
    ws = new WebSocket(url);
  } catch {
    err(`cli: bad daemon address: ${url}\n`);
    return 2;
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

  return await new Promise<number>((resolveExit) => {
    let finished = false;
    const finish = (code: number): void => {
      if (finished) return;
      finished = true;
      process.off("SIGINT", onSigint);
      ws.close();
      resolveExit(code);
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

    ws.addEventListener("open", () => send({ t: "hello", token }));
    ws.addEventListener("error", () => {
      err(`cli: cannot connect to the daemon at ${url}. Start it with \`pnpm daemon\`.\n`);
      finish(2);
    });
    ws.addEventListener("close", () => {
      if (finished) return;
      err("cli: the daemon closed the connection\n");
      finish(2);
    });

    /** The session ended its turn and nothing is pending: print the hint and exit with its status. */
    const done = (): void => {
      if (command.kind === "create" && sessionId) printer.line(`continue: --session ${sessionId} "<text>"`);
      const code = lastStatus === "done" && !ackFailed ? 0 : 1;
      if (acks.size > 0) exitWhenAcked = code;
      else finish(code);
    };
    const acked = (reqIdDone: string, ok: boolean): void => {
      acks.delete(reqIdDone);
      if (!ok) ackFailed = true;
      if (acks.size === 0 && exitWhenAcked !== null) finish(ackFailed ? 1 : exitWhenAcked);
    };

    /** A request of our session (or one of its chips): printed once, answered with `--answer`. */
    const onPermissionRequest = (id: string, request: PermissionRequest): void => {
      const ours = id === sessionId || (waitTasks && chips.has(id));
      if (!ours || seenRequests.has(request.id)) return;
      seenRequests.add(request.id);
      const who = id === sessionId ? "" : ` (task ${chips.get(id)?.title ?? id})`;
      printer.line(`${formatPermissionRequest(request)}${who}`);
      if (answer) {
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
      if (id !== sessionId || seenRequests.has(request.id)) return;
      seenRequests.add(request.id);
      printer.line(formatQuestion(request));
      printer.line(`answer: ${questionHint(id, request)}`);
    };

    /** The agent's ask for a wider role in our session (ROLE-197): printed once with how to answer it. */
    const onRoleSwitch = (id: string, request: RoleSwitchRequest): void => {
      if (id !== sessionId || seenRequests.has(request.id)) return;
      seenRequests.add(request.id);
      printer.line(formatRoleSwitch(request));
      printer.line(`answer: --reply ${id} --request ${request.id} yes|no`);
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
        printer.line(`[task "${chip.title}" ${chip.status}]${chip.recap ? ` ${chip.recap.split("\n")[0]}` : ""}`);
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
            // A daemon from before M4 ignores `connectionId` (it would run the task on its own server), one
            // from before CONN-037 ignores `permissionMode` (it would run in Bypass).
            const unsupported = unsupportedCreateFields(daemonFeatures(msg), command);
            if (unsupported.length > 0) {
              err(`${unsupportedText(unsupported.map((f) => CREATE_FLAGS[f]))}\n`);
              return finish(1);
            }
            send({
              t: "create",
              reqId,
              cwd: command.cwd,
              prompt: command.task,
              model: command.model,
              inPlace: command.inPlace,
              ...(command.connectionId ? { connectionId: command.connectionId } : {}),
              ...(command.permissionMode ? { permissionMode: command.permissionMode } : {}),
            });
            requestSent = true;
          } else {
            const target = msg.sessions.find((s) => s.id === command.session);
            if (!target) {
              err(`${formatError({ code: "unknown_session", params: { id: command.session } })}\n`);
              return finish(1);
            }
            // Chips that already exist: only their changes from now on are printed.
            for (const s of msg.sessions) if (s.parentId === command.session) chips.set(s.id, s);
            if (command.kind === "resume") send({ t: "resume", id: command.session });
            else send({ t: "prompt", id: command.session, text: command.text });
            requestSent = true;
            // A request that was already pending (a prompt to a waiting session).
            for (const s of msg.sessions) if (s.permissionRequest) onPermissionRequest(s.id, s.permissionRequest);
            for (const s of msg.sessions) if (s.questionRequest) onQuestion(s.id, s.questionRequest);
            for (const s of msg.sessions) if (s.roleSwitchRequest) onRoleSwitch(s.id, s.roleSwitchRequest);
          }
          return;
        case "created":
          if (msg.reqId !== reqId) return;
          sessionId = msg.id;
          printer.line(`session ${msg.id}`);
          if (interrupted) send({ t: "abort", id: msg.id });
          return;
        case "error":
          printer.line(formatError(msg));
          // A failed save of an `always` rule: the call ran, the turn goes on.
          if (msg.reqId !== undefined && acks.has(msg.reqId)) return acked(msg.reqId, false);
          return finish(1);
        case "permissionRules":
          if (msg.reqId !== undefined && acks.has(msg.reqId)) acked(msg.reqId, true);
          return;
        case "session": {
          if (waitTasks && sessionId !== null && msg.session.parentId === sessionId) {
            onChip(msg.session);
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
          if (!FINAL.includes(status)) return;
          // `stopped` before our text was taken: the abort dropped it with the queue.
          if (!started && status !== "stopped") return;
          if (status === previous) {
            // The last subagent ended without a report (interrupted by another client) while the session stayed idle
            // (REL-220): nothing more comes, the wait is over.
            if (waitTasks && subagentsChanged && started && activeChips() === 0 && awaitingReports.size === 0) done();
            return;
          }
          printer.line(`[${status}]${status === "done" ? "" : ` ${msg.session.title}`}`);
          if (status === "error" && msg.session.error) printer.error(msg.session.error);
          // Chips still work, or a report is on its way: the session will run again.
          if (waitTasks && !interrupted && (activeChips() > 0 || awaitingReports.size > 0)) {
            printer.line(`[waiting for ${activeChips() + awaitingReports.size} task report(s)]`);
            return;
          }
          return done();
        }
        case "sessionDeleted":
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
          return finish(1);
        case "permissionRequest":
          onPermissionRequest(msg.id, msg.request);
          return;
        case "questionRequest":
          onQuestion(msg.id, msg.request);
          return;
        case "questionResolved":
          if (msg.id === sessionId) printer.line(`[question ${msg.outcome}]`);
          return;
        case "roleSwitchRequest":
          onRoleSwitch(msg.id, msg.request);
          return;
        case "roleSwitchResolved":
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
          if (msg.id === sessionId || chips.has(msg.id)) printer.line(`[permission ${msg.outcome}]`);
          return;
        case "streamStart":
          if (msg.id === sessionId && started) printer.streamStart();
          return;
        case "delta":
          if (msg.id === sessionId && started) printer.delta(msg.kind, msg.delta);
          return;
        case "toolStart":
          if (msg.id === sessionId && started) printer.toolStart(msg.name, msg.args);
          return;
        case "message":
          if (msg.id !== sessionId) return;
          // Before the started check: a report read ahead of our own message still settles its chip.
          if (msg.message.role === "user" && msg.message.origin?.kind === "taskReport") awaitingReports.delete(msg.message.origin.taskId);
          if (!started) {
            if (isOurs(msg.message)) started = true;
            return;
          }
          if (msg.message.role === "user" && msg.message.origin?.kind === "taskReport") {
            const r = msg.message.origin;
            // A subagent's report (CHIP-217) is not a chip's (REL-220).
            printer.line(`[report] ${r.subagent ? "subagent" : "task"} "${r.title}" ${r.status}${r.recap ? `: ${r.recap.split("\n")[0]}` : ""}`);
            return;
          }
          printer.message(msg.message);
          return;
      }
    });
  });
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
      err(`cli: bad daemon address: ${url}\n`);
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
      err(`cli: cannot connect to the daemon at ${url}. Start it with \`pnpm daemon\`.\n`);
      finish(2);
    });
    ws.addEventListener("close", () => {
      if (finished) return;
      err("cli: the daemon closed the connection\n");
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
  return `cli: this daemon is too old for ${list} (it would ignore ${flags.length > 1 ? "them" : "it"}); nothing was sent. Update and restart the daemon.`;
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
    ? `cli: warning: the daemon is older than this CLI (${theirs}, the CLI has ${p.client}); restart it from this checkout to get every feature`
    : `cli: warning: the daemon is newer than this CLI (${theirs}, the CLI has ${p.client}); update this checkout`;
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
      err(`cli: bad daemon address: ${url}\n`);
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
      err(`cli: cannot connect to the daemon at ${url}. Start it with \`pnpm daemon\`.\n`);
      finish(2);
    });
    ws.addEventListener("close", () => {
      if (finished) return;
      err("cli: the daemon closed the connection\n");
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

if (import.meta.main) {
  let parsed: ReturnType<typeof parseCli>;
  try {
    // `pnpm cli` runs from the repo root; INIT_CWD is where the user typed the command.
    parsed = parseCli(process.argv.slice(2), process.env.INIT_CWD || process.cwd());
  } catch (e) {
    console.error(`cli: ${e instanceof Error ? e.message : String(e)}\n\n${USAGE}`);
    process.exit(2);
  }
  if (parsed.command.kind === "help") {
    console.log(USAGE);
    process.exit(0);
  }

  let connection: Connection;
  try {
    connection = await resolveConnection(parsed.url);
  } catch (e) {
    if (!(e instanceof CliError)) throw e;
    console.error(escapeControl(formatError(e)));
    process.exit(2);
  }
  // exitCode, not exit(): exit() drops output still buffered for a slow pipe.
  process.exitCode = await runCli(parsed.command, connection);
}
