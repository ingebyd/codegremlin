// Machine mode of the CLI (CLI-235): `--json` prints one result object at the end, `--json-stream` prints NDJSON
// events as they come and the same result as its last line. The shapes are documented in the CLI help (cli.ts,
// USAGE) and SPEC 10.1; change them only by adding fields.
import type { ChangedFile, LengthCut, PermissionRequest, QuestionRequest, RoleId, RoleSwitchRequest, SessionMeta, SessionModelRef, SessionStatus, TokenUsage, TurnChanges, UserError } from "./protocol.ts";

export type MachineFormat = "json" | "stream";

/** Exit codes of the CLI in machine mode (CLI-235). */
export const EXIT = {
  done: 0,
  error: 1,
  badArguments: 2,
  denied: 3,
  timeout: 4,
  daemonUnreachable: 5,
  interrupted: 130,
} as const;

/** `outcome` of the result for each exit code. */
const OUTCOMES: Record<number, string> = {
  0: "done",
  1: "error",
  2: "bad_arguments",
  3: "denied",
  4: "timeout",
  5: "daemon_unreachable",
  130: "interrupted",
};

/** The `outcome` word of an exit code. */
export function outcomeOf(code: number): string {
  return OUTCOMES[code] ?? "error";
}

/**
 * Daemon errors that mean the command named something wrong: exit 2 in machine mode (a session, role, connection or
 * model that does not exist, or a role this session cannot have).
 */
export const BAD_ARGUMENT_CODES: ReadonlySet<string> = new Set([
  "unknown_session",
  "unknown_role",
  "role_unavailable",
  "unknown_connection",
  // A review held to a local connection whose connection is not local (REL-240).
  "cloud_needs_connection",
  "unknown_model",
  "model_not_found",
  "invalid_message",
  // A folder or session the command cannot start in: no git for a worktree, no commit yet, a session not stopped.
  "not_git_repo",
  "no_commits",
  "not_resumable",
]);

/** Why the CLI denied a request: nobody answers in machine mode, or `--answer deny` said so. */
export type DenialReason = "no_user" | "answer_deny";

/** A request the CLI denied in machine mode. */
export type Denial = { sessionId: string; requestId: string; reason: DenialReason } & (
  | { kind: "permission"; tool: string; args: unknown; dangerous: boolean; reasons: { code: string; params: unknown }[]; subagent?: string }
  | { kind: "question"; question: string; options: string[] }
  | { kind: "roleSwitch"; from: string; to: string; agentReason: string }
);

/** The text the model gets as the answer to its `ask_user` question in machine mode. */
export const QUESTION_DENIED_TEXT =
  "No one can answer: this session runs from the gremlin command line without a user. Decide yourself and say what you assumed, or end the turn and say what you need.";

export interface ResultError {
  code: string;
  params?: Record<string, unknown>;
  detail?: string;
}

export interface ResultChip {
  id: string;
  title: string;
  status: SessionStatus;
  branch: string | null;
  recap: string;
  /** Its turn ended `done` on a reply cut by the reply length limit (POLISH-243); null when not. */
  lengthCut: LengthCut | null;
}

/** The final result object (`--json`, and the `result` event of `--json-stream`). */
export interface MachineResult {
  type?: "result";
  /** Null when the CLI failed before the daemon made or found the session. */
  sessionId: string | null;
  /** `done`, `error`, `bad_arguments`, `denied`, `timeout`, `daemon_unreachable` or `interrupted`. */
  outcome: string;
  exitCode: number;
  /** The session's last status from the daemon; null when none came. */
  status: SessionStatus | null;
  role: RoleId | null;
  model: SessionModelRef | null;
  /** The text of the last assistant reply of this run ("" when none). */
  text: string;
  /** Files this run's turns changed (git work trees only), by path. */
  changedFiles: ChangedFile[];
  /** The session's chips as last seen. */
  chips: ResultChip[];
  /** Tokens of this run's replies. */
  usage: TokenUsage;
  denials: Denial[];
  errors: ResultError[];
  /** The session's turn ended `done` on a reply cut by the reply length limit (POLISH-243); null when not. */
  lengthCut: LengthCut | null;
}

/**
 * JSON with C1 controls and line separators escaped as well: `JSON.stringify` leaves them raw, and a terminal may
 * act on them. The result is still valid JSON on one line.
 */
export function jsonLine(value: unknown): string {
  return `${JSON.stringify(value).replace(/[\u007f-\u009f\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`)}\n`;
}

/** Collects what a machine-mode run reports and prints it in its format. */
export class MachineReport {
  sessionId: string | null = null;
  status: SessionStatus | null = null;
  role: RoleId | null = null;
  model: SessionModelRef | null = null;
  text = "";
  lengthCut: LengthCut | null = null;
  readonly denials: Denial[] = [];
  readonly errors: ResultError[] = [];
  private readonly changes = new Map<string, ChangedFile>();
  private readonly chips = new Map<string, ResultChip>();
  private readonly usage: TokenUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 };
  private ended = false;

  constructor(
    readonly format: MachineFormat,
    private readonly out: (s: string) => void,
  ) {}

  /** An NDJSON event (`--json-stream` only). */
  event(type: string, fields: Record<string, unknown> = {}): void {
    if (this.format === "stream" && !this.ended) this.out(jsonLine({ type, ...fields }));
  }

  setSession(id: string): void {
    if (this.sessionId === id) return;
    this.sessionId = id;
    this.event("session", { sessionId: id });
  }

  /** The session's metadata: status, role and model. */
  meta(s: SessionMeta): void {
    this.status = s.status;
    this.role = s.role ?? null;
    this.model = s.model ? { connectionId: s.model.connectionId, modelId: s.model.modelId } : null;
    // Another turn started (a chip's report, codex round 2): the cut of the one before is no longer the result.
    if (s.status !== "done") this.lengthCut = null;
  }

  /** The turn this run waited for ended `done` (POLISH-243): its length cut, null when not cut. */
  finished(s: SessionMeta): void {
    this.lengthCut = s.status === "done" && s.lengthCut ? { ...s.lengthCut } : null;
  }

  /** A chip of the session (its `session` event); a status change is a `chip` event. */
  chip(s: SessionMeta): void {
    const before = this.chips.get(s.id);
    const chip: ResultChip = { id: s.id, title: s.title, status: s.status, branch: s.branch, recap: s.recap, lengthCut: s.status === "done" && s.lengthCut ? { ...s.lengthCut } : null };
    this.chips.set(s.id, chip);
    if (before?.status !== chip.status) this.event("chip", { ...chip });
  }

  chipDeleted(id: string): void {
    this.chips.delete(id);
  }

  addUsage(u: TokenUsage | undefined): void {
    if (!u) return;
    this.usage.input += u.input;
    this.usage.output += u.output;
    this.usage.cacheRead += u.cacheRead;
    this.usage.cacheWrite += u.cacheWrite;
    this.usage.totalTokens += u.totalTokens;
  }

  /** A turn's changed files: merged by path, line counts summed, a file added in this run stays `added`. */
  addChanges(c: TurnChanges): void {
    for (const f of c.files) {
      const before = this.changes.get(f.path);
      if (!before) {
        this.changes.set(f.path, { ...f });
        continue;
      }
      if (before.status === "added" && f.status === "deleted") {
        this.changes.delete(f.path);
        continue;
      }
      // The run's first status says whether the file was there before it: added stays added, a file deleted and made
      // again is modified.
      const merged: ChangedFile = {
        path: f.path,
        status: before.status === "added" ? "added" : before.status === "deleted" && f.status !== "deleted" ? "modified" : f.status,
        added: before.added + f.added,
        deleted: before.deleted + f.deleted,
      };
      if (before.binary || f.binary) merged.binary = true;
      this.changes.set(f.path, merged);
    }
    this.event("changes", { files: c.files });
  }

  /** An error; the same one twice in a row (a reply's and its session's) is kept once. */
  error(e: UserError | ResultError): void {
    const item: ResultError = { code: e.code };
    if (e.params && Object.keys(e.params).length) item.params = { ...e.params };
    if (e.detail) item.detail = e.detail;
    const last = this.errors[this.errors.length - 1];
    if (last && JSON.stringify(last) === JSON.stringify(item)) return;
    this.errors.push(item);
    this.event("error", { ...item });
  }

  deny(d: Denial): void {
    this.denials.push(d);
    this.event("denied", { ...d });
  }

  result(code: number): MachineResult {
    return {
      sessionId: this.sessionId,
      outcome: outcomeOf(code),
      exitCode: code,
      status: this.status,
      role: this.role,
      model: this.model,
      text: this.text,
      changedFiles: [...this.changes.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
      chips: [...this.chips.values()],
      usage: { ...this.usage },
      denials: [...this.denials],
      errors: [...this.errors],
      lengthCut: this.lengthCut,
    };
  }

  /** Prints the result once: the object (`--json`) or the `result` event (`--json-stream`). Returns `code`. */
  end(code: number): number {
    if (this.ended) return code;
    const result = this.result(code);
    this.ended = true;
    this.out(jsonLine(this.format === "stream" ? { type: "result", ...result } : result));
    return code;
  }
}

/** A permission request as a denial record. */
export function permissionDenial(sessionId: string, r: PermissionRequest, reason: DenialReason): Denial {
  const d: Denial = {
    kind: "permission",
    sessionId,
    requestId: r.id,
    reason,
    tool: r.tool,
    args: r.args,
    dangerous: r.dangerous === true,
    reasons: r.reasons.map((x) => ({ code: x.code, params: x.params })),
  };
  if (r.subagent) d.subagent = r.subagent.name;
  return d;
}

export function questionDenial(sessionId: string, q: QuestionRequest): Denial {
  return { kind: "question", sessionId, requestId: q.id, reason: "no_user", question: q.question, options: [...q.options] };
}

export function roleSwitchDenial(sessionId: string, r: RoleSwitchRequest): Denial {
  return { kind: "roleSwitch", sessionId, requestId: r.id, reason: "no_user", from: r.from, to: r.to, agentReason: r.reason };
}

/** The stderr line for a denial: what was denied and how to widen the rights. */
export function denialText(d: Denial): string {
  const what =
    d.kind === "permission"
      ? `permission for ${d.tool}${d.subagent ? ` of subagent "${d.subagent}"` : ""}`
      : d.kind === "question"
        ? `question "${d.question}"`
        : `role switch to ${d.to}`;
  const why = d.reason === "answer_deny" ? "--answer deny" : d.kind === "permission" ? "no one answers in a CLI run; widen the rights with --mode auto|bypass or --answer" : "no one answers in a CLI run";
  return `gremlin: denied ${what} (${why})`;
}
