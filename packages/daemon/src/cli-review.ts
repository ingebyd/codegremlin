// `gremlin review [<commit>|<a..b>]` (CLI-236): a code review of a commit, a range, or by default the branch over its
// base plus uncommitted work, on a local model. The CLI works out the diff itself (git, read-only), starts an in-place
// session in the reviewer role in mode ask (nobody answers: every command and edit is denied, docs/prd/cli.md Decisions)
// and hands the model the target and its diff. The model answers with JSON; the CLI checks its shape, asks once for a
// repair when it is not valid, and prints `{target, model, findings, summary}` on stdout (SPEC 10.1).
import { statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { parseArgs } from "node:util";
import { EXIT, jsonLine, outcomeOf, type MachineResult } from "./cli-machine.ts";
import { git, gitEach, type GitResult } from "./git.ts";

/** Diff text the model gets at most; past it the diff is cut and the model reads the rest with `read`. */
export const MAX_DIFF_CHARS = 60_000;
/** The changed-file list the model gets at most; past it the list is cut with the number of files left out. */
export const MAX_FILES_CHARS = 10_000;
/** New files of the uncommitted work shown as a diff at most; the rest are only listed. */
const MAX_UNTRACKED_FILES = 100;
/**
 * Diff flags of a new file (`--no-index`): no external diff program or textconv filter of the repository's config, no
 * colors.
 */
const NO_INDEX_FLAGS = ["--no-ext-diff", "--no-textconv", "--no-color"];
/** Diff flags between commits and of the work tree: also no git run inside a submodule (its own configuration). */
const DIFF_FLAGS = [...NO_INDEX_FLAGS, "--submodule=short", "--ignore-submodules=dirty"];

export type Severity = "high" | "medium" | "low";

export interface ReviewFinding {
  severity: Severity;
  file: string;
  line: number;
  summary: string;
  scenario: string;
  fix?: string;
}

/** The answer of `gremlin review` on stdout (docs/prd/cli.md, Decisions). Fields are only added. */
export interface ReviewAnswer {
  target: string;
  model: string | null;
  findings: ReviewFinding[];
  summary: string;
  sessionId: string | null;
}

/** What `gremlin review` prints on stdout when it fails: the error instead of findings. */
export interface ReviewFailure {
  target: string | null;
  model: string | null;
  sessionId: string | null;
  outcome: string;
  exitCode: number;
  errors: { code: string; params?: Record<string, unknown>; detail?: string; raw?: string }[];
}

export interface ReviewCommand {
  kind: "review";
  /** Folder of the repository (absolute, as typed; resolved to the repository's top folder later). */
  cwd: string;
  /** `<commit>`, `<a>..<b>` or `<a>...<b>`; absent: the branch over its base plus uncommitted work. */
  target?: string;
  /** `--base <ref>` (CLI-238): the base of the default target instead of main/master; never with `target`. */
  base?: string;
  model?: string;
  connectionId?: string;
  timeoutSec?: number;
}

/** The longest delay `setTimeout` takes, as in cli.ts. */
const MAX_TIMER_MS = 2_147_483_647;

/** Parses the words after `review`. Throws with the reason on a bad argument. */
export function parseReviewArgs(argv: string[], baseDir: string): { command: ReviewCommand; url?: string } {
  const { values, positionals } = parseArgs({
    args: argv,
    options: {
      cwd: { type: "string" },
      base: { type: "string" },
      model: { type: "string" },
      connection: { type: "string" },
      mode: { type: "string" },
      timeout: { type: "string" },
      json: { type: "boolean" },
      url: { type: "string" },
    },
    allowPositionals: true,
  });
  const url = values.url;
  if (url !== undefined && !/^wss?:\/\/[^/\s]+/.test(url)) throw new Error(`--url must be a ws:// address, got "${url}"`);
  // Read-only: a review never widens the rights (docs/prd/cli.md, CLI-236).
  if (values.mode !== undefined && values.mode !== "ask") throw new Error("review is read-only: --mode can only be ask");
  if (positionals.length > 1) throw new Error("review takes one commit or range");
  const target = positionals[0];
  if (target !== undefined && !target.trim()) throw new Error("review needs a commit or a range, not an empty word");
  const dir = values.cwd ?? ".";
  if (!dir.trim()) throw new Error("--cwd needs a folder");
  const cwd = isAbsolute(dir) ? dir : `${baseDir.replace(/\/+$/, "")}/${dir}`;
  const command: ReviewCommand = { kind: "review", cwd };
  if (target !== undefined) command.target = target.trim();
  if (values.base !== undefined) {
    if (!values.base.trim()) throw new Error("--base needs a ref");
    // The base belongs to the default target: a commit or a range already names what is reviewed (CLI-238).
    if (target !== undefined) throw new Error("--base sets the base of the default target: it cannot go with a commit or a range");
    command.base = values.base.trim();
  }
  if (values.model !== undefined) {
    if (!values.model.trim()) throw new Error("--model needs an id");
    command.model = values.model.trim();
  }
  if (values.connection !== undefined) {
    if (!values.connection.trim()) throw new Error("--connection needs an id");
    command.connectionId = values.connection.trim();
  }
  if (values.timeout !== undefined) {
    const seconds = Number(values.timeout.trim());
    if (!values.timeout.trim() || !Number.isFinite(seconds) || seconds <= 0) throw new Error("--timeout needs a number of seconds above 0");
    if (seconds * 1000 > MAX_TIMER_MS) throw new Error(`--timeout must be at most ${Math.floor(MAX_TIMER_MS / 1000)} seconds`);
    command.timeoutSec = seconds;
  }
  return { command, url };
}

/** A target the CLI cannot review: exit 2. */
export class ReviewTargetError extends Error {
  constructor(
    readonly code: "not_git_repo" | "bad_ref" | "no_commits" | "nothing_to_review" | "shallow_history" | "no_merge_base",
    readonly params: Record<string, unknown>,
  ) {
    super(code);
    this.name = "ReviewTargetError";
  }
}

/** What is reviewed, as the model and the answer name it, and its diff. */
export interface ReviewTarget {
  /** The repository's top folder: the session works there. */
  top: string;
  kind: "commit" | "range" | "branch";
  /** One line for the answer's `target`, with full commit ids. */
  label: string;
  /** The changed files as `git diff --name-status` prints them, at most MAX_FILES_CHARS. */
  files: string;
  /** The file list was cut. */
  filesCut: boolean;
  /** New files whose diff git could not make (gone, unreadable): listed for the model, not reviewed. */
  unread: string[];
  /** The reviewed end commit when the folder is not that version: files read there may differ. */
  otherRevision?: string;
  /** Why the folder differs from `otherRevision`: another commit checked out, or uncommitted edits on it. */
  folder?: "other_commit" | "uncommitted_edits";
  /** The diff, at most MAX_DIFF_CHARS. */
  diff: string;
  /** The diff was longer than MAX_DIFF_CHARS. */
  truncated: boolean;
  /** How the change is read with git, for the model's orientation (it cannot run commands in this run). */
  gitCommand: string;
}

/**
 * In front of every git call of a review: no fsmonitor program and no hook of the repository runs (REL-193), and the
 * real index is not refreshed (`--no-optional-locks`). The diffs add DIFF_FLAGS; clean filters of the user's own
 * configuration run as in the user's own `git diff`.
 */
const GIT_SAFE = ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null"];

/** `--timeout` ran out while git worked out the target (REL-240): every git process of it was stopped. Exit 4. */
export class ReviewTimeoutError extends Error {
  constructor() {
    super("timeout");
    this.name = "ReviewTimeoutError";
  }
}

/** Ctrl+C while git worked out the target (codex round 2): every git process of it was stopped. Exit 130. */
export class ReviewInterruptedError extends Error {
  constructor() {
    super("interrupted");
    this.name = "ReviewInterruptedError";
  }
}

/**
 * The git of one target resolution: every call with GIT_SAFE, in the repository (or the folder) it was made for, and
 * under the review's deadline (REL-240): a call gets only the time left and is stopped with what it started when the
 * deadline passes; a call after it does not start.
 */
class ReviewGit {
  constructor(
    readonly top: string,
    private readonly deadline?: { at: number; now: () => number },
    private readonly signal?: AbortSignal,
  ) {}

  /** The same deadline in another folder (the repository's top once it is known). */
  at(top: string): ReviewGit {
    return new ReviewGit(top, this.deadline, this.signal);
  }

  private left(): number | undefined {
    if (this.signal?.aborted) throw new ReviewInterruptedError();
    if (!this.deadline) return undefined;
    const ms = this.deadline.at - this.deadline.now();
    if (ms <= 0) throw new ReviewTimeoutError();
    return ms;
  }

  async run(args: string[], maxBytes?: number): Promise<GitResult> {
    const r = await git(this.top, [...GIT_SAFE, ...args], maxBytes, undefined, this.left(), this.signal);
    if (r.aborted) throw new ReviewInterruptedError();
    if (r.timedOut) throw new ReviewTimeoutError();
    return r;
  }

  async text(args: string[]): Promise<string> {
    const r = await this.run(args);
    if (r.code !== 0) throw new Error((r.stderr.trim() || `git ${args.join(" ")} exited with ${r.code}`).slice(0, 2000));
    return r.stdout;
  }

  /** Every item of the output to `onItem` as it comes, nothing kept (REL-240); `onItem` returning false stops git. Throws on a failure like `text`. */
  async each(args: string[], separator: string, onItem: (item: string) => boolean | void): Promise<void> {
    const r = await gitEach(this.top, [...GIT_SAFE, ...args], separator, (item) => (item ? onItem(item) : undefined), { timeoutMs: this.left(), ...(this.signal ? { signal: this.signal } : {}) });
    if (r.aborted) throw new ReviewInterruptedError();
    if (r.timedOut) throw new ReviewTimeoutError();
    if (r.code !== 0 && !r.stopped) throw new Error((r.stderr.trim() || `git ${args.join(" ")} exited with ${r.code}`).slice(0, 2000));
  }
}

/** The subject of a commit in the answer's `target` at most; a longer one is cut with "...". */
export const MAX_SUBJECT_CHARS = 200;

/**
 * The subject of commit `sha`, read with a limit (REL-241): a subject of any length (a whole file as one line) costs at
 * most MAX_SUBJECT_CHARS; git is stopped past it. Cut at that many characters, with "...".
 */
async function commitSubject(g: ReviewGit, sha: string): Promise<string> {
  const r = await g.run(["log", "-1", "--no-show-signature", "--format=%s", sha], MAX_SUBJECT_CHARS * 4 + 1);
  if (r.code !== 0 && !r.truncated) throw new Error((r.stderr.trim() || `git log -1 ${sha} exited with ${r.code}`).slice(0, 2000));
  const line = r.stdout.split("\n")[0]!.trim();
  return r.truncated || line.length > MAX_SUBJECT_CHARS ? `${line.slice(0, MAX_SUBJECT_CHARS)}...` : line;
}

async function commitOf(g: ReviewGit, ref: string): Promise<string> {
  // `--end-of-options`: a ref that starts with `-` is a name, not an option.
  const r = await g.run(["rev-parse", "--verify", "-q", "--end-of-options", `${ref}^{commit}`]);
  const sha = r.stdout.trim();
  if (r.code !== 0 || !sha) throw new ReviewTargetError("bad_ref", { ref });
  return sha;
}

/** The empty tree of the repository's hash format: the "parent" of a root commit. */
async function emptyTree(g: ReviewGit): Promise<string> {
  return (await g.text(["hash-object", "-t", "tree", "/dev/null"])).trim();
}

/** Whether `sha` is a boundary commit of a shallow clone: git shows it without its parents. */
async function shallowBoundary(g: ReviewGit, sha: string): Promise<boolean> {
  const shallow = await g.run(["rev-parse", "--is-shallow-repository"]);
  if (shallow.stdout.trim() !== "true") return false;
  const path = await g.run(["rev-parse", "--path-format=absolute", "--git-path", "shallow"]);
  const list = await readFile(path.stdout.trim(), "utf8").catch(() => "");
  return list.split("\n").some((line) => line.trim() === sha);
}

/** The merge base of `a` and `b`; a missing one (unrelated histories, a shallow clone) is `no_merge_base`. */
async function mergeBase(g: ReviewGit, a: string, b: string, target: string): Promise<string> {
  const r = await g.run(["merge-base", a, b]);
  const sha = r.stdout.trim();
  if (r.code !== 0 || !sha) throw new ReviewTargetError("no_merge_base", { target });
  return sha;
}

/** The base of the default target: the main branch, local first, then the remote's. Null when there is none. */
async function defaultBase(g: ReviewGit): Promise<{ name: string; sha: string } | null> {
  for (const name of ["main", "master", "origin/HEAD", "origin/main", "origin/master"]) {
    const ref = name.startsWith("origin/") ? `refs/remotes/${name}` : `refs/heads/${name}`;
    const r = await g.run(["rev-parse", "--verify", "-q", `${ref}^{commit}`]);
    if (r.code === 0 && r.stdout.trim()) return { name, sha: r.stdout.trim() };
  }
  return null;
}

/**
 * Reads `args`' diff up to `room` chars (plus one to know it was cut). `noIndex`: `git diff --no-index`, which exits 1
 * both when the files differ and on an error; an error with no patch is `failed` (a file gone or unreadable).
 */
async function diffText(g: ReviewGit, args: string[], room: number, noIndex = false): Promise<{ text: string; truncated: boolean; failed?: string }> {
  if (room <= 0) return { text: "", truncated: true };
  const r = await g.run(args, room + 1);
  if (r.truncated || r.stdout.length > room) return { text: r.stdout.slice(0, room), truncated: true };
  if (r.code === 0 || (noIndex && r.code === 1 && r.stdout)) return { text: r.stdout, truncated: false };
  const why = (r.stderr.trim() || `git ${args.join(" ")} exited with ${r.code}`).slice(0, 2000);
  if (noIndex) return { text: "", truncated: false, failed: why };
  throw new Error(why);
}

/**
 * The changed-file list as git's lines come (REL-240): the lines that fit in MAX_FILES_CHARS are kept, the rest only
 * counted, so a change of any number of files holds at most that much text. Cut at a line, with the number left out.
 */
export class FileList {
  private kept = "";
  private omitted = 0;
  /** Lines seen, kept or not. */
  total = 0;

  add(line: string): void {
    this.total++;
    if (this.omitted > 0 || this.kept.length + line.length + 1 > MAX_FILES_CHARS) this.omitted++;
    else this.kept += `${line}\n`;
  }

  /** Characters held now: at most MAX_FILES_CHARS. */
  get held(): number {
    return this.kept.length;
  }

  result(): { files: string; cut: boolean } {
    return this.omitted > 0 ? { files: `${this.kept}... and ${this.omitted} more files\n`, cut: true } : { files: this.kept, cut: false };
  }
}

/** What `resolveReviewTarget` may take besides the target. */
export interface ResolveOptions {
  /** `--timeout` (REL-240): the moment (of `now`) after which no git runs and a running one is stopped. */
  deadline?: number;
  now?: () => number;
  /** Ctrl+C (codex round 2): stops the git process running and starts no other; `ReviewInterruptedError`. */
  signal?: AbortSignal;
}

/**
 * Works out what `spec` names in the repository holding `cwd`: a commit, a range `a..b` (`a...b`: from their merge
 * base), or by default the current branch over its base (`main`, else `master`, else the remote's) plus uncommitted
 * work, new files included; `base` (`--base`, CLI-238) replaces main/master for the default target. Throws
 * `ReviewTargetError` for a folder outside git, a ref git does not know, a repository without commits, history a
 * shallow clone does not have, and a target with no changes; `ReviewTimeoutError` when the deadline passes.
 */
export async function resolveReviewTarget(cwd: string, spec?: string, base?: string, opts: ResolveOptions = {}): Promise<ReviewTarget> {
  // Callers reject both together (parseReviewArgs); here too, so a base is never silently ignored.
  if (spec !== undefined && base !== undefined) throw new Error("a base goes only with the default target");
  const inFolder = new ReviewGit(cwd, opts.deadline === undefined ? undefined : { at: opts.deadline, now: opts.now ?? Date.now }, opts.signal);
  const shown = await inFolder.run(["rev-parse", "--show-toplevel"]);
  // Only git's line end: a folder name may itself end with a space.
  const top = shown.code === 0 ? shown.stdout.replace(/\r?\n$/, "") : "";
  if (!top) throw new ReviewTargetError("not_git_repo", { cwd });
  const g = inFolder.at(top);
  const headRef = await g.run(["rev-parse", "--verify", "-q", "HEAD^{commit}"]);
  const head = headRef.code === 0 ? headRef.stdout.trim() || null : null;
  if (spec === undefined) return branchTarget(g, head, base);
  const range = /^(.*?)(\.\.\.?)(.*)$/.exec(spec);
  if (!range) {
    const sha = await commitOf(g, spec);
    const parent = await g.run(["rev-parse", "--verify", "-q", `${sha}^1`]);
    let from = parent.code === 0 ? parent.stdout.trim() : "";
    if (!from) {
      // No parent shown: a root commit, or the edge of a shallow clone (its parent is not here).
      if (await shallowBoundary(g, sha)) throw new ReviewTargetError("shallow_history", { commit: sha });
      from = await emptyTree(g);
    }
    const subject = await commitSubject(g, sha);
    return diffTarget(g, head, "commit", `commit ${sha}${subject ? ` "${subject}"` : ""}`, from, sha, `git show ${sha}`);
  }
  const [, left, dots, right] = range;
  // An empty side is HEAD, as git reads it.
  const a = await commitOf(g, left || "HEAD");
  const b = await commitOf(g, right || "HEAD");
  const label = `range ${a}${dots}${b}`;
  const from = dots === "..." ? await mergeBase(g, a, b, label) : a;
  return diffTarget(g, head, "range", label, from, b, `git diff ${a}${dots}${b}`);
}

async function diffTarget(g: ReviewGit, head: string | null, kind: "commit" | "range", label: string, from: string, to: string, gitCommand: string): Promise<ReviewTarget> {
  const list = new FileList();
  await g.each(["diff", ...DIFF_FLAGS, "--name-status", from, to], "\n", (line) => list.add(line));
  if (list.total === 0) throw new ReviewTargetError("nothing_to_review", { target: label });
  const { files, cut } = list.result();
  const { text, truncated } = await diffText(g, ["diff", ...DIFF_FLAGS, from, to], MAX_DIFF_CHARS);
  // The folder is not the reviewed version: another commit is checked out, or it has uncommitted edits.
  let dirty = false;
  if (to === head) {
    // One line is enough to know: git is stopped at the first.
    await g.each(["status", "--porcelain", "--untracked-files=no", "--ignore-submodules=dirty"], "\n", () => {
      dirty = true;
      return false;
    });
  }
  const folder = to !== head ? "other_commit" : dirty ? "uncommitted_edits" : undefined;
  return { top: g.top, kind, label, files, filesCut: cut, diff: text, truncated, gitCommand, unread: [], ...(folder ? { otherRevision: to, folder } : {}) };
}

async function branchTarget(g: ReviewGit, head: string | null, baseRef?: string): Promise<ReviewTarget> {
  const top = g.top;
  if (!head) throw new ReviewTargetError("no_commits", { cwd: top });
  const branchRef = await g.run(["symbolic-ref", "-q", "--short", "HEAD"]);
  const branch = branchRef.code === 0 ? branchRef.stdout.trim() : "";
  // `--base` (CLI-238): the ref as typed names the base; a ref git does not know is bad_ref, as for a commit.
  const base = baseRef !== undefined ? { name: baseRef, sha: await commitOf(g, baseRef) } : await defaultBase(g);
  let from = head;
  let label: string;
  let gitCommand: string;
  const where = branch ? `branch ${branch}` : `detached HEAD ${head}`;
  if (base) {
    // A base without a common ancestor here (unrelated, a shallow clone): an error, not a smaller review.
    from = await mergeBase(g, base.sha, head, `${where} over ${base.name}`);
    // An explicit base is named even when nothing is committed over it, so the answer says what it was compared with.
    const onBase = baseRef !== undefined ? ` over ${base.name} (nothing committed over it)` : "";
    label = from === head ? `uncommitted work on ${where}${onBase}` : `${where} over ${base.name} (merge base ${from}) plus uncommitted work`;
    gitCommand = from === head ? "git diff HEAD, plus new files" : `git diff ${base.name}...HEAD, plus git diff HEAD and new files`;
  } else {
    label = `uncommitted work on ${where} (no main or master branch to compare with)`;
    gitCommand = "git diff HEAD, plus new files";
  }
  // Committed and uncommitted changes of tracked files (the work tree against the merge base), then the new files:
  // read as git writes them, the list keeps what fits and counts the rest (REL-240). Only the first new files are
  // kept by name, for their diffs.
  const list = new FileList();
  await g.each(["diff", ...DIFF_FLAGS, "--name-status", from], "\n", (line) => list.add(line));
  const untracked: string[] = [];
  let moreUntracked = false;
  await g.each(["ls-files", "--others", "--exclude-standard", "-z"], "\0", (file) => {
    list.add(`A\t${file} (new, not committed)`);
    if (untracked.length < MAX_UNTRACKED_FILES) untracked.push(file);
    else moreUntracked = true;
  });
  if (list.total === 0) throw new ReviewTargetError("nothing_to_review", { target: label });
  const { files, cut } = list.result();
  const first = await diffText(g, ["diff", ...DIFF_FLAGS, from], MAX_DIFF_CHARS);
  let diff = first.text;
  let truncated = first.truncated;
  const unread: string[] = [];
  for (const file of untracked) {
    if (truncated) break;
    const part = await diffText(g, ["diff", ...NO_INDEX_FLAGS, "--no-index", "--", "/dev/null", `./${file}`], MAX_DIFF_CHARS - diff.length, true);
    if (part.failed) unread.push(file);
    diff += part.text;
    truncated = part.truncated;
  }
  // New files past the first ones are not in the diff.
  if (moreUntracked) truncated = true;
  return { top, kind: "branch", label, files, filesCut: cut, diff, truncated, gitCommand, unread };
}

/** The shape the model is asked for: the CLI adds `target` and `model` itself. */
const SHAPE = `{"findings": [{"severity": "high" | "medium" | "low", "file": "path from the repository root", "line": 12, "summary": "the defect in one sentence", "scenario": "the inputs or state that make it fail, and what goes wrong", "fix": "the smallest change that fixes it (optional)"}], "summary": "the verdict and what you checked, in 1 to 3 sentences"}`;

/** The first message of the review session: the target named explicitly, the answer's shape, the diff. */
export function reviewPrompt(t: ReviewTarget): string {
  return [
    `Code review: ${t.label}`,
    "",
    `Review exactly this change in ${t.top}, not anything else. It is what \`${t.gitCommand}\` shows; the diff is at the end of this message.`,
    "This run has no user: commands (bash, git, tests) and edits are denied, so do not run them. Read the changed files and the code around them with `read`, paths from the repository root.",
    t.otherRevision
      ? `${t.folder === "uncommitted_edits" ? `The folder has uncommitted edits on top of ${t.otherRevision}` : `The folder is checked out at another commit than ${t.otherRevision}`}: a file you read there may differ from the reviewed version or be missing. Trust the diff for the changed lines, and say in "summary" when that limited the review.`
      : "",
    t.truncated ? `The diff below is cut at ${MAX_DIFF_CHARS} characters. Read the files it does not show with \`read\`, and say in "summary" what you did not review.` : "",
    t.unread.length > 0 ? `These new files could not be read for the diff: ${t.unread.join(", ")}. Say in "summary" that they were not reviewed.` : "",
    "",
    t.filesCut ? "Changed files (the list is cut):" : "Changed files:",
    t.files.trimEnd(),
    "",
    "Answer with one JSON object and nothing else: no Markdown, no code fence, no text before or after it. It replaces the Markdown report of the `report` skill. The shape:",
    SHAPE,
    'Severity: "high" for P0 and P1, "medium" for P2, "low" for P3. "line" is a line number in the file as it is after the change. No findings: "findings": []. Rejected candidates and files you did not review go into "summary".',
    "",
    "<diff>",
    t.diff.trimEnd(),
    "</diff>",
  ]
    .filter((line, i, all) => line !== "" || all[i - 1] !== "")
    .join("\n");
}

/** The message of the one repair turn: what was wrong and the shape again. */
export function repairPrompt(problem: string): string {
  return [
    `Your answer is not the review JSON: ${problem}.`,
    "Do not review again. Answer with the same findings as one JSON object and nothing else: no Markdown, no code fence, no text before or after it. The shape:",
    SHAPE,
  ].join("\n");
}

/** Parse attempts of the brace scan at most: a reply full of code braces stays cheap. */
const MAX_PARSE_TRIES = 5000;

/**
 * The JSON object in a reply: the whole text, else one code fence, else a span from a `{` to a `}` that parses, the
 * first one with "findings" (words before it may hold braces too), else the first object that parses.
 */
function jsonOf(text: string): unknown {
  const direct: string[] = [text.trim()];
  const fence = /```(?:json)?\s*\n([\s\S]*?)\n\s*```/i.exec(text);
  if (fence) direct.push(fence[1]!.trim());
  for (const t of direct) {
    try {
      return JSON.parse(t);
    } catch {
      // the next form
    }
  }
  const opens: number[] = [];
  const closes: number[] = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "{") opens.push(i);
    else if (text[i] === "}") closes.push(i);
  }
  let tries = 0;
  let firstObject: unknown;
  for (const open of opens) {
    for (let k = closes.length - 1; k >= 0 && closes[k]! > open; k--) {
      if (++tries > MAX_PARSE_TRIES) break;
      let value: unknown;
      try {
        value = JSON.parse(text.slice(open, closes[k]! + 1));
      } catch {
        continue;
      }
      if (typeof value !== "object" || value === null || Array.isArray(value)) continue;
      if ("findings" in value) return value;
      if (firstObject === undefined) firstObject = value;
      // A longer span from this brace did not parse as an object with findings; a shorter one is inside this one.
      break;
    }
  }
  if (firstObject !== undefined) return firstObject;
  throw new Error("no JSON object in the answer");
}

const SEVERITIES: readonly string[] = ["high", "medium", "low"];

/** A non-empty string field, trimmed. */
function textField(o: Record<string, unknown>, key: string, where: string): string {
  const v = o[key];
  if (typeof v !== "string" || !v.trim()) throw new Error(`${where}"${key}" must be a non-empty string`);
  return v.trim();
}

/**
 * Checks a reply against the review shape and returns its findings and summary, or the problem in words (for the
 * repair turn). Unknown fields are dropped; a severity in capitals and a line number as digits are taken.
 */
export function parseReviewReply(text: string): { ok: true; findings: ReviewFinding[]; summary: string } | { ok: false; problem: string } {
  try {
    const value = jsonOf(text);
    if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("the answer must be one JSON object");
    const o = value as Record<string, unknown>;
    if (!Array.isArray(o.findings)) throw new Error('"findings" must be an array');
    if (typeof o.summary !== "string") throw new Error('"summary" must be a string');
    const findings = o.findings.map((f, i): ReviewFinding => {
      const where = `findings[${i}].`;
      if (typeof f !== "object" || f === null || Array.isArray(f)) throw new Error(`findings[${i}] must be an object`);
      const x = f as Record<string, unknown>;
      const severity = typeof x.severity === "string" ? x.severity.trim().toLowerCase() : "";
      if (!SEVERITIES.includes(severity)) throw new Error(`${where}"severity" must be "high", "medium" or "low"`);
      const line = typeof x.line === "string" && /^\s*\d+\s*$/.test(x.line) ? Number(x.line) : x.line;
      if (typeof line !== "number" || !Number.isInteger(line) || line < 1) throw new Error(`${where}"line" must be a line number (an integer from 1)`);
      const finding: ReviewFinding = {
        severity: severity as Severity,
        file: textField(x, "file", where),
        line,
        summary: textField(x, "summary", where),
        scenario: textField(x, "scenario", where),
      };
      if (x.fix !== undefined && x.fix !== null) {
        if (typeof x.fix !== "string") throw new Error(`${where}"fix" must be a string when given`);
        if (x.fix.trim()) finding.fix = x.fix.trim();
      }
      return finding;
    });
    return { ok: true, findings, summary: o.summary.trim() };
  } catch (e) {
    return { ok: false, problem: e instanceof Error ? e.message : String(e) };
  }
}

/** One machine-mode run of the agent: what cli.ts's `runCli` returns with its JSON result. */
export type ReviewRun = (
  command:
    | { kind: "create"; cwd: string; task: string; model?: string; connectionId?: string; localOnly: true; review: true; inPlace: true; permissionMode: "ask"; role: "reviewer"; machine: "json"; timeoutSec?: number }
    | { kind: "prompt"; session: string; text: string; machine: "json"; timeoutSec?: number },
  /** `signal`: Ctrl+C of the review (REL-241); a run still waiting for a daemon to start stops waiting and answers 130. */
  opts?: { signal?: AbortSignal },
) => Promise<{ code: number; result: MachineResult | null }>;

/**
 * Runs the review: target, the reviewer's turn, the check, at most one repair turn. Prints one JSON object on `out`
 * (the answer or the failure) and resolves with the exit code: 0 for a finished review whatever its findings, 1 when
 * the answer stayed invalid after the repair (or the agent failed), 2 for a bad target, and the run's own code for a
 * denial that stopped the turn (3), a timeout (4), no daemon (5) or Ctrl+C (130).
 */
export async function runReview(
  command: ReviewCommand,
  run: ReviewRun,
  io: {
    out: (s: string) => void;
    err: (s: string) => void;
    now?: () => number;
    /** Registers the Ctrl+C handler of the target resolution and returns its removal. Default: `SIGINT` of this process. */
    onInterrupt?: (handler: () => void) => () => void;
  },
): Promise<number> {
  const now = io.now ?? Date.now;
  const started = now();
  const fail = (f: Omit<ReviewFailure, "outcome">): number => {
    const failure: ReviewFailure = { target: f.target, model: f.model, sessionId: f.sessionId, outcome: outcomeOf(f.exitCode), exitCode: f.exitCode, errors: f.errors };
    io.out(jsonLine(failure));
    return f.exitCode;
  };
  try {
    if (!statSync(command.cwd).isDirectory()) throw new Error("not a directory");
  } catch {
    io.err(`gremlin: --cwd is not a folder: ${command.cwd}\n`);
    return fail({ target: null, model: null, sessionId: null, exitCode: EXIT.badArguments, errors: [{ code: "cwd_not_folder", params: { cwd: command.cwd } }] });
  }
  // Ctrl+C at any point of the review (REL-241): one handler from here to the end, so the review always ends with its
  // `interrupted` JSON and 130, also between the diff and the daemon, while a daemon starts, and between the turns. Git's
  // processes run in their own group and do not get the terminal's interrupt, so they are stopped through the signal
  // (codex round 2); during a turn `runCli` stops the session itself and answers 130.
  const interrupt = new AbortController();
  const offInterrupt = (io.onInterrupt ?? ((h: () => void) => (process.on("SIGINT", h), () => void process.off("SIGINT", h))))(() => interrupt.abort());
  try {
    return await reviewSteps(command, run, io, fail, now, started, interrupt.signal);
  } finally {
    offInterrupt();
  }
}

async function reviewSteps(
  command: ReviewCommand,
  run: ReviewRun,
  io: { err: (s: string) => void; out: (s: string) => void },
  fail: (f: Omit<ReviewFailure, "outcome">) => number,
  now: () => number,
  started: number,
  signal: AbortSignal,
): Promise<number> {
  let target: ReviewTarget | undefined;
  /** Ctrl+C came (REL-241): the review's `interrupted` failure, whatever step it came in. */
  const interrupted = (where: string, sessionId: string | null, model: string | null): number => {
    io.err(`gremlin: interrupted ${where}\n`);
    return fail({ target: target?.label ?? command.target ?? null, model, sessionId, exitCode: EXIT.interrupted, errors: [{ code: "interrupted" }] });
  };
  try {
    // `--timeout` covers git too (REL-240): one deadline from the start for the target and both turns.
    const deadline = command.timeoutSec === undefined ? undefined : started + command.timeoutSec * 1000;
    target = await resolveReviewTarget(command.cwd, command.target, command.base, { ...(deadline !== undefined ? { deadline } : {}), now, signal });
  } catch (e) {
    if (e instanceof ReviewInterruptedError) {
      io.err("gremlin: interrupted while git worked out the target\n");
      return fail({ target: command.target ?? null, model: command.model ?? null, sessionId: null, exitCode: EXIT.interrupted, errors: [{ code: "interrupted" }] });
    }
    if (e instanceof ReviewTimeoutError) {
      io.err(`gremlin: timeout after ${command.timeoutSec}s while git worked out the target\n`);
      return fail({ target: command.target ?? null, model: command.model ?? null, sessionId: null, exitCode: EXIT.timeout, errors: [{ code: "timeout", params: { seconds: command.timeoutSec } }] });
    }
    if (e instanceof ReviewTargetError) {
      io.err(`error: ${e.code} ${JSON.stringify(e.params)}\n`);
      return fail({ target: command.target ?? null, model: null, sessionId: null, exitCode: EXIT.badArguments, errors: [{ code: e.code, params: e.params }] });
    }
    const detail = e instanceof Error ? e.message : String(e);
    io.err(`error: git_failed\n  detail: ${detail}\n`);
    return fail({ target: command.target ?? null, model: null, sessionId: null, exitCode: EXIT.error, errors: [{ code: "git_failed", detail }] });
  }
  // Between the diff and the daemon (REL-241).
  if (signal.aborted) return interrupted("before the review started", null, command.model ?? null);
  /** Seconds left of `--timeout` for the next turn; 0 when it is over. One deadline from the start for both turns. */
  const remaining = (): number | undefined => (command.timeoutSec === undefined ? undefined : Math.max(0, command.timeoutSec - (now() - started) / 1000));
  const timedOut = (sessionId: string | null, model: string | null): number =>
    fail({ target: target.label, model, sessionId, exitCode: EXIT.timeout, errors: [{ code: "timeout", params: { seconds: command.timeoutSec } }] });
  const firstLeft = remaining();
  if (firstLeft === 0) {
    io.err(`gremlin: timeout after ${command.timeoutSec}s\n`);
    return timedOut(null, command.model ?? null);
  }
  const first = await run({
    kind: "create",
    cwd: target.top,
    task: reviewPrompt(target),
    inPlace: true,
    permissionMode: "ask",
    role: "reviewer",
    machine: "json",
    ...(command.model ? { model: command.model } : {}),
    ...(command.connectionId ? { connectionId: command.connectionId } : {}),
    // No --connection: only a default connection on this Mac (REL-240, CONN-252, docs/prd/cli.md Decisions). A named one
    // on this Mac holds the session here too, so no compaction goes through a cloud provider (REL-241); any other named
    // one is the opt-in. The daemon keeps the hold for the repair turn (`SessionMeta.localOnly`).
    localOnly: true,
    // Read-only review tools only, for both turns (REL-241, review-tools.ts): no `memory_write`, no MCP, no web.
    review: true,
    ...(firstLeft !== undefined ? { timeoutSec: firstLeft } : {}),
  }, { signal });
  const modelOf = (r: MachineResult | null) => r?.model?.modelId ?? command.model ?? null;
  const failed = (code: number, r: MachineResult | null) =>
    // A turn's timeout names the seconds it had left; the review names its own `--timeout`.
    code === EXIT.timeout ? timedOut(r?.sessionId ?? null, modelOf(r)) : fail({ target: target.label, model: modelOf(r), sessionId: r?.sessionId ?? null, exitCode: code, errors: r?.errors.length ? r.errors : [{ code: outcomeOf(code) }] });
  // Ctrl+C that the turn did not answer itself (it came while a daemon started, or just after the turn): 130 (REL-241).
  if (signal.aborted && first.code !== EXIT.interrupted) return interrupted("during the review turn", first.result?.sessionId ?? null, modelOf(first.result));
  if (first.code !== EXIT.done || !first.result) return failed(first.code === EXIT.done ? EXIT.error : first.code, first.result);
  const sessionId = first.result.sessionId;
  const answer = (findings: ReviewFinding[], summary: string, r: MachineResult): number => {
    const a: ReviewAnswer = { target: target.label, model: modelOf(r), findings, summary, sessionId };
    io.out(jsonLine(a));
    return EXIT.done;
  };
  const checked = parseReviewReply(first.result.text);
  if (checked.ok) return answer(checked.findings, checked.summary, first.result);
  io.err(`gremlin: the review is not valid JSON (${checked.problem}): asking the model once to repair it\n`);
  const left = remaining();
  if (left === 0) return timedOut(sessionId, modelOf(first.result));
  if (!sessionId) return fail({ target: target.label, model: modelOf(first.result), sessionId, exitCode: EXIT.error, errors: [{ code: "review_invalid_json", detail: checked.problem, raw: first.result.text }] });
  if (signal.aborted) return interrupted("before the repair turn", sessionId, modelOf(first.result));
  const second = await run({ kind: "prompt", session: sessionId, text: repairPrompt(checked.problem), machine: "json", ...(left !== undefined ? { timeoutSec: left } : {}) }, { signal });
  if (signal.aborted && second.code !== EXIT.interrupted) return interrupted("during the repair turn", sessionId, modelOf(second.result ?? first.result));
  if (second.code !== EXIT.done || !second.result) return failed(second.code === EXIT.done ? EXIT.error : second.code, second.result ?? first.result);
  const repaired = parseReviewReply(second.result.text);
  if (repaired.ok) return answer(repaired.findings, repaired.summary, second.result);
  io.err(`error: review_invalid_json\n  detail: ${repaired.problem} (after one repair)\n`);
  return fail({ target: target.label, model: modelOf(second.result), sessionId, exitCode: EXIT.error, errors: [{ code: "review_invalid_json", detail: repaired.problem, raw: second.result.text }] });
}
