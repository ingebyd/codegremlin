// The changes of a session's folder (PANEL-093, DESIGN-SPEC 8.1, 8.2): the changed files against the
// session's base with +/-, a unified diff of one file, «Отменить всё» and a commit. A worktree session is
// compared with its base branch (where it forked from it), a session in the folder itself with HEAD;
// uncommitted and new untracked files count too. Every git call goes through `git.ts` (no shell).
import type { Context } from "@mariozechner/pi-ai";
import { copyFile, lstat, mkdtemp, open, rm, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { DaemonError } from "./errors.ts";
import { git, gitOk, ignoredInTheWay } from "./git.ts";
import { platform } from "./platform/index.ts";
import type { ChangedFile, DiffHunk, DiffLine, FileDiff, SessionChanges } from "./protocol.ts";

/** The tree of no files: the base of a repository without commits. */
export const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
/** Lines of one file's diff the client gets at most (`truncated` beyond). */
export const DIFF_MAX_LINES = 4000;
/** Bytes of git's diff output read at most (a huge or minified file): the rest is cut, `truncated`. */
export const DIFF_MAX_BYTES = 2 * 1024 * 1024;
/** Bytes of an untracked file read to count its lines; a bigger one counts as binary. */
const UNTRACKED_MAX_BYTES = 8 * 1024 * 1024;
/** Bytes looked at for a NUL that makes a file binary (git's own rule). */
const BINARY_PROBE = 8000;

/** Where a session's changes are and what they are compared with. */
export interface ChangesTarget {
  /** Top of the work tree (the worktree root, or the repository top of an in-place session). */
  top: string;
  /** The commit compared with (or the empty tree, `emptyTree`). */
  base: string;
  /** What the base is called: the base branch, or `HEAD` for a session in the folder itself; null: not known. */
  baseLabel: string | null;
  /** The branch checked out in `top`; null on a detached HEAD. */
  branch: string | null;
}

/**
 * The base of a worktree session: where its HEAD forked from `baseRef` (a branch that moved on, or that took
 * the session's commits in, still gives the session's own changes). `fallback` (the commit it was made from)
 * when the branch is gone; HEAD itself when nothing else is known.
 */
export async function worktreeBase(top: string, baseRef: string | null, fallback: string | null): Promise<string> {
  const forkKept = !!fallback && (await git(top, ["merge-base", "--is-ancestor", fallback, "HEAD"])).code === 0;
  for (const ref of [baseRef ? `refs/heads/${baseRef}` : null, fallback]) {
    if (!ref) continue;
    const r = await git(top, ["merge-base", ref, "HEAD"]);
    const found = r.code === 0 ? r.stdout.trim() : "";
    if (!found) continue;
    // A base branch rewound below where the session started never puts the session's base before its fork.
    if (forkKept && found !== fallback && (await git(top, ["merge-base", "--is-ancestor", found, fallback!])).code === 0) return fallback!;
    return found;
  }
  if (fallback && (await git(top, ["cat-file", "-e", `${fallback}^{commit}`])).code === 0) return fallback;
  return await headOrEmpty(top);
}

/** HEAD, or the empty tree in a repository without commits (of the repository's own hash: SHA-1 or SHA-256). */
export async function headOrEmpty(top: string): Promise<string> {
  const r = await git(top, ["rev-parse", "--verify", "-q", "HEAD^{commit}"]);
  return r.code === 0 && r.stdout.trim() ? r.stdout.trim() : await emptyTree(top);
}

/** The id of the tree of no files in the repository at `top`. */
export async function emptyTree(top: string): Promise<string> {
  const r = await git(top, ["hash-object", "-t", "tree", "/dev/null"]);
  return r.code === 0 && r.stdout.trim() ? r.stdout.trim() : EMPTY_TREE;
}

/**
 * The files that differ between `from` and `to` (two commits or trees, or `to` absent: the work tree and index) with
 * +/-, in git's order. Untracked files are not in it.
 */
export async function diffFiles(top: string, from: string, to?: string, timeoutMs?: number): Promise<ChangedFile[]> {
  const run = async (args: string[]) => {
    const r = await git(top, args, undefined, undefined, timeoutMs);
    if (r.code !== 0) throw new DaemonError("git_failed", undefined, (r.stderr.trim() || `git exited with ${r.code}`).slice(0, 2000));
    return r.stdout;
  };
  const common = ["-c", "core.quotepath=off", "diff", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", "-z"];
  const range = to ? [from, to] : [from];
  const status = (await run([...common, "--name-status", ...range, "--"])).split("\0");
  const kinds = new Map<string, ChangedFile["status"]>();
  for (let i = 0; i + 1 < status.length; i += 2) {
    const letter = status[i];
    const path = status[i + 1];
    if (!letter || !path) continue;
    kinds.set(path, letter.startsWith("A") ? "added" : letter.startsWith("D") ? "deleted" : "modified");
  }
  const files: ChangedFile[] = [];
  for (const entry of (await run([...common, "--numstat", ...range, "--"])).split("\0")) {
    const m = /^(-|\d+)\t(-|\d+)\t([\s\S]+)$/.exec(entry);
    if (!m) continue;
    const path = m[3]!;
    const binary = m[1] === "-" && m[2] === "-";
    files.push({
      path,
      status: kinds.get(path) ?? "modified",
      added: binary ? 0 : Number(m[1]),
      deleted: binary ? 0 : Number(m[2]),
      ...(binary ? { binary: true as const } : {}),
    });
  }
  return files;
}

/** The changed files of `t.top` against `t.base`: tracked ones (committed since, staged or not) and untracked ones. */
export async function listChanges(t: ChangesTarget): Promise<SessionChanges> {
  const files = await diffFiles(t.top, t.base);
  const tracked = new Set(files.map((f) => f.path));
  const untracked = (await gitOk(t.top, ["-c", "core.quotepath=off", "ls-files", "-z", "--others", "--exclude-standard"]))
    .split("\0")
    .filter((p) => p && !tracked.has(p));
  for (const path of untracked) {
    const counted = await countLines(join(t.top, path));
    if (counted === null) continue;
    files.push({ path, status: "added", added: counted.binary ? 0 : counted.lines, deleted: 0, ...(counted.binary ? { binary: true as const } : {}) });
  }
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  // What a commit would take: anything against HEAD (the index of an unborn branch, untracked files).
  const uncommitted = (await gitOk(t.top, ["status", "--porcelain=v1", "-z", "--untracked-files=normal", "--ignore-submodules=none"])).length > 0;
  return {
    root: t.top,
    branch: t.branch,
    base: t.base,
    baseLabel: t.baseLabel,
    files,
    added: files.reduce((n, f) => n + f.added, 0),
    deleted: files.reduce((n, f) => n + f.deleted, 0),
    uncommitted,
  };
}

/** Lines of a new file (its diff's + count), or binary. Null when it is no regular file (a folder, a gone one). */
async function countLines(path: string): Promise<{ lines: number; binary: boolean } | null> {
  let st;
  try {
    st = await lstat(path);
  } catch {
    return null;
  }
  // A link's diff is the path it holds: one line.
  if (st.isSymbolicLink()) return { lines: 1, binary: false };
  if (!st.isFile()) return null;
  if (st.size === 0) return { lines: 0, binary: false };
  if (st.size > UNTRACKED_MAX_BYTES) return { lines: 0, binary: true };
  let held = false;
  const fh = await open(path, "r").catch((err) => {
    // Held by another program (Windows): a new file all the same, only its lines are not known.
    if (platform.fileProblem(err, path)) held = true;
    return null;
  });
  if (!fh) return held ? { lines: 0, binary: true } : null;
  try {
    const buf = await fh.readFile();
    if (buf.subarray(0, BINARY_PROBE).includes(0)) return { lines: 0, binary: true };
    let lines = 0;
    for (const b of buf) if (b === 10) lines++;
    if (buf[buf.length - 1] !== 10) lines++;
    return { lines, binary: false };
  } finally {
    await fh.close();
  }
}

/**
 * A path of the client inside the work tree: relative, no `..`, not into `.git`. Anything else is
 * `invalid_message` (the client only sends paths `listChanges` gave it).
 */
export function checkPath(path: unknown): string {
  if (typeof path !== "string" || !path || path.includes("\0") || isAbsolute(path)) throw new DaemonError("invalid_message");
  const parts = path.split("/");
  if (parts.some((p) => p === "" || p === "." || p === "..") || parts[0] === ".git") throw new DaemonError("invalid_message");
  return path;
}

/** The unified diff of `path` against the base: a tracked file with `git diff`, an untracked one against nothing. */
export async function fileDiff(t: ChangesTarget, path: string): Promise<FileDiff> {
  checkPath(path);
  const flags = ["-c", "core.quotepath=off", "diff", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", "-U3"];
  const tracked = await git(t.top, [...flags, t.base, "--", `:(literal)${path}`], DIFF_MAX_BYTES);
  if (tracked.code !== 0 && !tracked.truncated) throw new DaemonError("git_failed", undefined, tracked.stderr.trim().slice(0, 2000));
  let out = tracked.stdout;
  let cut = tracked.truncated === true;
  // git lists no untracked file behind a link to a folder, so the file is inside the work tree.
  if (!out.trim() && (await isUntracked(t.top, path))) {
    // `--no-index` exits 1 when the files differ: that is the answer, not a failure. A link's diff is its target path.
    const r = await git(t.top, [...flags, "--no-index", "--", "/dev/null", path], DIFF_MAX_BYTES);
    if (!r.truncated && r.code !== 0 && r.code !== 1) throw new DaemonError("git_failed", undefined, r.stderr.trim().slice(0, 2000));
    out = r.stdout;
    cut = r.truncated === true;
  }
  const diff = parseDiff(path, out);
  return cut ? { ...diff, truncated: true } : diff;
}

async function isUntracked(top: string, path: string): Promise<boolean> {
  const r = await git(top, ["ls-files", "-z", "--others", "--exclude-standard", "--", `:(literal)${path}`]);
  return r.code === 0 && r.stdout.split("\0").includes(path);
}

/** git's unified diff of one file as hunks of numbered lines (`DIFF_MAX_LINES` at most). */
export function parseDiff(path: string, text: string): FileDiff {
  const hunks: DiffHunk[] = [];
  let hunk: DiffHunk | null = null;
  let oldNo = 0;
  let newNo = 0;
  let count = 0;
  let truncated = false;
  let binary = false;
  for (const line of text.split("\n")) {
    if (!hunk && /^Binary files .* differ$/.test(line)) binary = true;
    const head = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (head) {
      if (count >= DIFF_MAX_LINES) {
        truncated = true;
        break;
      }
      hunk = { header: line, lines: [] };
      hunks.push(hunk);
      oldNo = Number(head[1]);
      newNo = Number(head[2]);
      continue;
    }
    if (!hunk) continue;
    const sign = line[0];
    let entry: DiffLine | null = null;
    if (sign === "+") entry = { kind: "add", new: newNo++, text: line.slice(1) };
    else if (sign === "-") entry = { kind: "del", old: oldNo++, text: line.slice(1) };
    else if (sign === " ") entry = { kind: "context", old: oldNo++, new: newNo++, text: line.slice(1) };
    // `\ No newline at end of file` and the trailing empty line carry no line of the file.
    if (!entry) continue;
    if (count >= DIFF_MAX_LINES) {
      truncated = true;
      break;
    }
    hunk.lines.push(entry);
    count++;
  }
  return { path, hunks, ...(binary ? { binary: true as const } : {}), ...(truncated ? { truncated: true as const } : {}) };
}

/**
 * «Отменить всё»: the work tree back to the base. Tracked files and the branch (`reset --hard`: a worktree's
 * commits since its base go too); the untracked files listed before the reset are removed, nothing else (a file
 * the base's `.gitignore` does not ignore but today's does stays, as the dialog promises). Refused (`git_failed`)
 * when the base tracks a path where an ignored file is now: the reset would overwrite it.
 */
export async function revertAll(t: ChangesTarget): Promise<void> {
  const listUntracked = async () =>
    (await gitOk(t.top, ["-c", "core.quotepath=off", "ls-files", "-z", "--others", "--exclude-standard"])).split("\0").filter(Boolean);
  const before = await listUntracked();
  let extra: string[] = [];
  if (t.base === (await emptyTree(t.top))) {
    // A base of no commits (an unborn branch): the index goes (`-f`: also entries edited since staged), and the files in it.
    extra = (await gitOk(t.top, ["-c", "core.quotepath=off", "ls-files", "-z"])).split("\0").filter(Boolean);
    await gitOk(t.top, ["rm", "-r", "-q", "-f", "--cached", "--ignore-unmatch", "--", "."]);
  } else {
    const inTheWay = [...(await ignoredInTheWay(t.top, t.base)), ...(await ignoredBelowTrackedFiles(t.top, t.base))];
    if (inTheWay.length > 0) {
      throw new DaemonError("git_failed", undefined, `ignored files would be overwritten by the revert: ${inTheWay.slice(0, 20).join(", ")}`);
    }
    if (t.baseLabel === "HEAD") {
      // A session in the folder itself: only what is not committed goes. A commit or a switch made meanwhile (in the
      // terminal) refuses; the reset never moves the branch (no commit given: the current HEAD).
      if ((await headOrEmpty(t.top)) !== t.base) throw new DaemonError("git_failed", undefined, "HEAD moved since the changes were read; try again");
      await gitOk(t.top, ["reset", "-q", "--hard"]);
    } else {
      await gitOk(t.top, ["reset", "-q", "--hard", t.base]);
    }
  }
  // What was untracked before and is not tracked now: a file the reset brought back is the base's own; one the base's
  // `.gitignore` ignores (the rule came back with the reset) still goes, as listed in the dialog.
  const tracked = new Set((await gitOk(t.top, ["-c", "core.quotepath=off", "ls-files", "-z"])).split("\0").filter(Boolean));
  await removeInside(t.top, [...before.filter((p) => !tracked.has(p)), ...extra]);
}

/**
 * Ignored files the reset would replace through a folder, either way: one under a folder where the base tracks a
 * file (`config` tracked, `config/local.env` ignored now), or one where the base tracks a folder (`config/default.json`
 * tracked, `config` an ignored file now). Case folded as git does on a case-insensitive file system.
 */
async function ignoredBelowTrackedFiles(top: string, base: string): Promise<string[]> {
  const ignored = (await gitOk(top, ["-c", "core.quotepath=off", "ls-files", "-z", "--others", "--ignored", "--exclude-standard"])).split("\0").filter(Boolean);
  if (ignored.length === 0) return [];
  const foldCase = (await git(top, ["config", "--bool", "core.ignorecase"])).stdout.trim() === "true";
  const key = (p: string) => (foldCase ? p.normalize("NFC").toLowerCase() : p.normalize("NFC"));
  const files = new Set<string>();
  const folders = new Set<string>();
  for (const p of (await gitOk(top, ["-c", "core.quotepath=off", "ls-tree", "-r", "-z", "--full-tree", "--name-only", base])).split("\0")) {
    if (!p) continue;
    files.add(key(p));
    for (let d = dirname(p); d && d !== "."; d = dirname(d)) folders.add(key(d));
  }
  return ignored.filter((p) => {
    if (folders.has(key(p))) return true;
    for (let d = dirname(p); d && d !== "."; d = dirname(d)) if (files.has(key(d))) return true;
    return false;
  });
}

/** Removes files of the work tree at `top` (never through a link out of it), then their folders left empty. */
async function removeInside(top: string, paths: string[]): Promise<void> {
  const realTop = await platform.paths.real(top);
  const dirs = new Set<string>();
  for (const p of paths) {
    const full = join(top, ...p.split("/"));
    const parent = await platform.paths.real(dirname(full)).catch(() => null);
    if (!parent || !platform.paths.inside(parent, realTop)) continue;
    const st = await lstat(full).catch(() => null);
    if (!st || st.isDirectory()) continue;
    await rm(full, { force: true });
    for (let d = dirname(p); d && d !== "."; d = dirname(d)) dirs.add(d);
  }
  // Deepest first; a folder with anything left in it (an ignored file) stays.
  for (const d of [...dirs].sort((a, b) => b.length - a.length)) {
    await rmdir(join(top, ...d.split("/"))).catch(() => {});
  }
}

/** Commits everything (`add -A`) with `message`. Throws `commit_message_required` or `nothing_to_commit`. */
export async function commitAll(top: string, message: string): Promise<string> {
  const text = message.replace(/\r\n?/g, "\n").trim();
  if (!text) throw new DaemonError("commit_message_required");
  // An unborn branch: anything in the index is something to commit.
  const unborn = (await git(top, ["rev-parse", "--verify", "-q", "HEAD^{commit}"])).code !== 0;
  // What `add -A` would stage, tried on a copy of the index first: «nothing to commit» leaves the real index (a
  // version staged by hand) as it was (PANEL-095).
  if (!unborn && !(await wouldCommit(top))) throw new DaemonError("nothing_to_commit");
  await gitOk(top, ["add", "-A"]);
  const staged = await git(top, ["diff", "--cached", "--quiet"]);
  if (staged.code === 0 && !unborn) throw new DaemonError("nothing_to_commit");
  if (unborn && !(await gitOk(top, ["ls-files", "-z"])).length) throw new DaemonError("nothing_to_commit");
  await gitOk(top, ["commit", "-q", "--no-edit", "-m", text]);
  return (await gitOk(top, ["rev-parse", "HEAD"])).trim();
}

/** Whether `add -A` then a commit would take anything, found with a copy of the index (no hook runs for it). */
async function wouldCommit(top: string): Promise<boolean> {
  const dir = await mkdtemp(join(tmpdir(), "gremlin-commit-"));
  try {
    const index = join(dir, "index");
    const real = await git(top, ["rev-parse", "--git-path", "index"]);
    if (real.code === 0 && real.stdout.trim()) await copyFile(resolve(top, real.stdout.trim()), index).catch(() => {});
    const env = { GIT_INDEX_FILE: index };
    const quiet = ["-c", "core.hooksPath=/dev/null"];
    const add = await git(top, [...quiet, "add", "-A"], undefined, env);
    if (add.code !== 0) throw new DaemonError("git_failed", undefined, add.stderr.trim().slice(0, 2000));
    return (await git(top, [...quiet, "diff", "--cached", "--quiet"], undefined, env)).code !== 0;
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/** How much of the diff the commit message request shows the model. */
const MESSAGE_DIFF_CHARS = 12_000;
/** Files the commit message request lists at most (the rest as a count). */
const MESSAGE_MAX_FILES = 200;
/** Reply length of the commit message request. */
export const COMMIT_MESSAGE_MAX_TOKENS = 400;
/** How long the commit message request may take before the field stays empty. */
export const COMMIT_MESSAGE_TIMEOUT_MS = 30_000;

/** What the commit message request shows: the file list with +/- and the head of the diff. */
export async function messageInput(t: ChangesTarget, changes: SessionChanges): Promise<string> {
  const shown = changes.files.slice(0, MESSAGE_MAX_FILES);
  const more = changes.files.length - shown.length;
  const list =
    shown.map((f) => `${f.status} ${f.path} +${f.added} -${f.deleted}${f.binary ? " (binary)" : ""}`).join("\n") +
    (more > 0 ? `\n... and ${more} more files` : "");
  let diff = "";
  for (const f of changes.files) {
    if (diff.length >= MESSAGE_DIFF_CHARS) break;
    if (f.binary) continue;
    const d = await fileDiff(t, f.path).catch(() => null);
    if (!d) continue;
    const body = d.hunks.map((h) => [h.header, ...h.lines.map((l) => (l.kind === "add" ? "+" : l.kind === "del" ? "-" : " ") + l.text)].join("\n")).join("\n");
    diff += `--- ${f.path}\n${body}\n`;
  }
  return `Files:\n${list}\n\nDiff:\n${diff.slice(0, MESSAGE_DIFF_CHARS)}`;
}

/** The request for a commit message: no tools, the changes as the only message. Model-facing, so English. */
export function commitMessageContext(input: string): Context {
  return {
    systemPrompt:
      "You write git commit messages. Reply with a commit message for the changes below: a short summary line in English " +
      "(imperative mood, at most 72 characters), optionally an empty line and a few short lines of detail. " +
      "No quotes, no code fences, nothing else.",
    messages: [{ role: "user", content: input, timestamp: Date.now() }],
  };
}

/** The message in the model's answer: no thinking, no code fences or quotes around it. Empty when there is none. */
export function cleanCommitMessage(answer: string): string {
  const text = answer
    .replace(/<think>[\s\S]*?(<\/think>|$)/gi, "")
    .trim()
    .replace(/^```[a-z]*\n?|\n?```$/gi, "")
    .trim()
    .replace(/^(commit message|message)\s*:\s*/i, "")
    .trim()
    .replace(/^["'«“]+|["'»”]+$/g, "")
    .trim();
  return text.split("\n").slice(0, 20).join("\n").slice(0, 2000);
}
