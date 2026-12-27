// Git operations of the daemon: per-session worktrees, branch checks and merges (SPEC 5.4).
// Every call runs the `git` binary with arguments (no shell) and a fixed, non-interactive environment.
import { spawn } from "node:child_process";
import { closeSync, fsyncSync, lstatSync, openSync, readFileSync, rmSync, writeSync } from "node:fs";
import { lstat, realpath, rm, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { DaemonError } from "./errors.ts";
import { programEnv } from "./platform/command-env.ts";
import { platform } from "./platform/index.ts";

const { paths } = platform;

export interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
  /** Output went past `maxBytes`: git was stopped and `stdout` holds its head. */
  truncated?: boolean;
  /** `timeoutMs` passed: git (and what it started) was stopped; `code` is 1. */
  timedOut?: boolean;
  /** `signal` aborted: git (and what it started) was stopped; `code` is 1. */
  aborted?: boolean;
}

/** stderr kept at most: git's messages are short, a flood of warnings is cut. */
const MAX_STDERR = 64 * 1024;

/**
 * Runs `git -C <cwd> ...args`. Never throws for a non-zero exit; throws `git_failed` if git cannot start.
 * `maxBytes`: stdout read at most; past it git is stopped and the result is `truncated`. `env`: variables set on top
 * of `gitEnv()` (a temporary index of a turn's snapshot, CHAT-101). `timeoutMs`: past it git is stopped and the result
 * is a failure (exit 1, `timedOut`).
 */
export function git(cwd: string, args: string[], maxBytes?: number, env?: Record<string, string>, timeoutMs?: number, signal?: AbortSignal): Promise<GitResult> {
  let stdout = "";
  let truncated = false;
  return runGit(cwd, args, { env, timeoutMs, signal }, (d, stop) => {
    if (truncated) return;
    stdout += d;
    if (maxBytes !== undefined && stdout.length > maxBytes) {
      stdout = stdout.slice(0, maxBytes);
      truncated = true;
      stop();
    }
  }).then((r) => ({ ...r, stdout, ...(truncated ? { truncated } : {}) }));
}

/**
 * Like `git`, but stdout is not kept: every item of it (split at `separator`, the last one without it too) goes to
 * `onItem` as it comes (REL-240: a file list of any length is read with bounded memory). `onItem` returning false stops
 * git: the result is then `stopped`, with the exit code of the stopped process.
 */
export function gitEach(
  cwd: string,
  args: string[],
  separator: string,
  onItem: (item: string) => boolean | void,
  opts: { env?: Record<string, string>; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<Omit<GitResult, "stdout"> & { stopped?: boolean }> {
  let rest = "";
  let stopped = false;
  return runGit(cwd, args, opts, (d, stop) => {
    if (stopped) return;
    const parts = (rest + d).split(separator);
    rest = parts.pop()!;
    for (const item of parts) {
      if (onItem(item) === false) {
        stopped = true;
        stop();
        return;
      }
    }
  }).then((r) => {
    if (stopped) return { ...r, stopped };
    if (rest) onItem(rest);
    return r;
  });
}

/**
 * Spawns git with stdout going to `onStdout`. With `timeoutMs` git and what it starts are one group, and the whole group
 * is killed at the deadline: a program git started (a clean filter of the user's config) does not outlive it.
 */
/** How long a killed git may take to close its output before the call ends without it. */
const KILLED_MS = 2000;

function runGit(
  cwd: string,
  args: string[],
  opts: { env?: Record<string, string>; timeoutMs?: number; signal?: AbortSignal },
  onStdout: (chunk: string, stop: () => void) => void,
): Promise<Omit<GitResult, "stdout">> {
  return new Promise((resolve, reject) => {
    const group = opts.timeoutMs !== undefined || opts.signal !== undefined;
    const file = platform.program("git", { outside: cwd });
    if (!file) return reject(new DaemonError("git_failed", undefined, "git was not found on this computer"));
    const child = spawn(file, [...platform.gitOptions, "-C", cwd, ...args], { env: { ...gitEnv(), ...opts.env }, stdio: ["ignore", "pipe", "pipe"], windowsHide: true, ...(group ? platform.groupOptions : {}) });
    const held = group ? platform.groupOf(child) : null;
    const kill = (signal: NodeJS.Signals) => {
      if (held) return held.end(signal);
      try {
        child.kill(signal);
      } catch {
        // Already gone.
      }
    };
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (d: string) => onStdout(d, () => kill("SIGTERM")));
    child.stderr.setEncoding("utf8").on("data", (d: string) => {
      if (stderr.length < MAX_STDERR) stderr = (stderr + d).slice(0, MAX_STDERR);
    });
    // The end, once: git closed, or it was killed and something it started, out of reach (on macOS a child in
    // a group of its own), still holds its output open.
    let settled = false;
    let lost: ReturnType<typeof setTimeout> | undefined;
    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      held?.release();
      clearTimeout(timer);
      clearTimeout(lost);
      opts.signal?.removeEventListener("abort", onAbort);
      resolve({ code: timedOut || aborted ? 1 : (code ?? 1), stderr: timedOut ? `timed out after ${opts.timeoutMs} ms` : aborted ? "aborted" : stderr, ...(timedOut ? { timedOut } : {}), ...(aborted ? { aborted } : {}) });
    };
    const end = () => {
      kill("SIGKILL");
      lost ??= setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        finish(null);
      }, KILLED_MS);
    };
    let timedOut = false;
    const timer = opts.timeoutMs === undefined ? undefined : setTimeout(() => ((timedOut = true), end()), Math.max(0, opts.timeoutMs));
    // `signal` (codex round 2: Ctrl+C of the CLI): the group does not get the terminal's interrupt, so it is stopped here.
    let aborted = false;
    const onAbort = () => ((aborted = true), end());
    if (opts.signal?.aborted) onAbort();
    else opts.signal?.addEventListener("abort", onAbort, { once: true });
    child.on("error", (err) => {
      held?.release();
      clearTimeout(timer);
      clearTimeout(lost);
      opts.signal?.removeEventListener("abort", onAbort);
      reject(new DaemonError("git_failed", undefined, err.message));
    });
    child.on("close", finish);
  });
}

/** Environment for git: no repository of the caller's, no prompts or editors. */
export function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = programEnv();
  // A caller's GIT_DIR / GIT_WORK_TREE / GIT_INDEX_FILE would point every command at another repository.
  for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR"]) delete env[key];
  // Never wait for a password or an editor: the daemon has no terminal.
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_MERGE_AUTOEDIT = "no";
  env.GIT_EDITOR = "true";
  env.LC_ALL = "C";
  return env;
}

/** Like `git`, but a non-zero exit throws `git_failed` with git's own message as detail. */
export async function gitOk(cwd: string, args: string[]): Promise<string> {
  const r = await git(cwd, args);
  if (r.code !== 0) throw new DaemonError("git_failed", undefined, failText(r, args));
  return r.stdout;
}

function failText(r: GitResult, args: string[]): string {
  return (r.stderr.trim() || r.stdout.trim() || `git ${args.join(" ")} exited with ${r.code}`).slice(0, 2000);
}

export async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

/** Top folder of the repository (or linked worktree) that holds `dir`; null when `dir` is not in one. */
export async function repoTopLevel(dir: string): Promise<string | null> {
  const r = await git(dir, ["rev-parse", "--show-toplevel"]);
  if (r.code !== 0) return null;
  // Only git's line end: a folder name may itself end with a space.
  const top = r.stdout.replace(/\r?\n$/, "");
  return top ? await paths.canonical(top) : null;
}

/** Commit HEAD points at, or null on an unborn branch (a repository without commits). */
export async function headCommit(dir: string): Promise<string | null> {
  const r = await git(dir, ["rev-parse", "--verify", "-q", "HEAD^{commit}"]);
  return r.code === 0 ? r.stdout.trim() || null : null;
}

/** Whether something at `dir` is meant to be a repository: a bare one, or a `.git` entry here or above. */
export async function hasRepository(dir: string): Promise<boolean> {
  if ((await git(dir, ["rev-parse", "--git-dir"])).code === 0) return true;
  for (let at = await realpath(dir); ; at = dirname(at)) {
    try {
      await lstat(join(at, ".git"));
      return true;
    } catch (err) {
      // Anything but "not there" (no access) counts as there: the caller must not assume there is none.
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") return true;
    }
    if (dirname(at) === at) return false;
  }
}

/** A repository without commits for certain: HEAD names a branch that does not exist yet, and no ref has a commit. */
export async function isUnborn(dir: string): Promise<boolean> {
  const head = await git(dir, ["symbolic-ref", "-q", "HEAD"]);
  if (head.code !== 0) return false;
  if ((await git(dir, ["show-ref", "--verify", "-q", head.stdout.trim()])).code !== 1) return false;
  const any = await git(dir, ["rev-list", "-n1", "--all"]);
  return any.code === 0 && !any.stdout.trim();
}

/** Name of the checked-out branch, null for a detached HEAD. */
export async function currentBranch(dir: string): Promise<string | null> {
  // The full ref: `--short` turns it into `heads/<name>` when a tag has the same name.
  const r = await git(dir, ["symbolic-ref", "-q", "HEAD"]);
  const ref = r.code === 0 ? r.stdout.trim() : "";
  return ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : null;
}

export async function branchExists(dir: string, branch: string): Promise<boolean> {
  return (await git(dir, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`])).code === 0;
}

/** The commit a local branch points at; null when there is no such branch. */
export async function branchTip(dir: string, branch: string): Promise<string | null> {
  const r = await git(dir, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}^{commit}`]);
  return r.code === 0 ? r.stdout.trim() : null;
}

/**
 * Ignored files in the worktree at `dir` (untracked, present) that commit `tip` tracks: a merge of it
 * would replace them. `--no-overwrite-ignore` covers only a fast-forward; a real merge overwrites.
 */
export async function ignoredInTheWay(dir: string, tip: string): Promise<string[]> {
  const top = (await gitOk(dir, ["rev-parse", "--show-toplevel"])).trim();
  const ignored = (await gitOk(top, ["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"]))
    .split("\0")
    .filter(Boolean);
  if (ignored.length === 0) return [];
  // On a case-insensitive file system (macOS) `.ENV` on disk and a tracked `.env` are one file.
  const foldCase = (await git(top, ["config", "--bool", "core.ignorecase"])).stdout.trim() === "true";
  const key = (p: string) => (foldCase ? p.normalize("NFC").toLowerCase() : p.normalize("NFC"));
  const files = new Set(ignored.filter((p) => !p.endsWith("/")).map(key));
  const dirs = ignored.filter((p) => p.endsWith("/")).map(key);
  const tracked = (await gitOk(top, ["ls-tree", "-r", "-z", "--full-tree", "--name-only", tip])).split("\0").filter(Boolean);
  return tracked.filter((p) => files.has(key(p)) || dirs.some((d) => key(p).startsWith(d)));
}

/**
 * Where a picked folder lives in git: its repository top, the commit to branch from and the folder's
 * path inside the repository. Throws `cwd_not_found`, `not_git_repo` or `no_commits`.
 */
export async function inspectRepo(dir: string): Promise<{ top: string; head: string; subdir: string }> {
  if (!(await isDirectory(dir))) throw new DaemonError("cwd_not_found", { path: dir });
  const top = await repoTopLevel(dir);
  if (!top) throw new DaemonError("not_git_repo", { path: dir });
  const head = await headCommit(dir);
  if (!head) throw new DaemonError("no_commits", { path: top });
  // git prints the real path; a picked folder under a symlink (/var -> /private/var) must match it.
  const below = (real: string) => {
    const subdir = relative(top, real);
    return subdir === ".." || subdir.startsWith(`..${sep}`) || isAbsolute(subdir) ? null : subdir;
  };
  // `canonical`: a Windows network drive, whose real path is the share behind it.
  return { top, head, subdir: below(await paths.real(dir)) ?? below(await paths.canonical(dir)) ?? "" };
}

const CYRILLIC: Record<string, string> = {
  а: "a", б: "b", в: "v", г: "g", д: "d", е: "e", ё: "e", ж: "zh", з: "z", и: "i", й: "y", к: "k", л: "l",
  м: "m", н: "n", о: "o", п: "p", р: "r", с: "s", т: "t", у: "u", ф: "f", х: "h", ц: "ts", ч: "ch", ш: "sh",
  щ: "sch", ъ: "", ы: "y", ь: "", э: "e", ю: "yu", я: "ya", і: "i", ї: "yi", є: "ye", ґ: "g",
};

const SLUG_MAX = 40;

/** Branch-safe slug of a title: lowercase ASCII words joined by `-` (Cyrillic transliterated). */
export function slugify(title: string): string {
  // Transliterated before NFKD, which would split й and ё into a base letter and a mark.
  const latin = [...title.toLowerCase()].map((c) => CYRILLIC[c] ?? c).join("").normalize("NFKD");
  const slug = latin
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, SLUG_MAX)
    .replace(/-+$/, "");
  return slug || "session";
}

/** Folder name for a repository under `<GREMLIN_HOME>/worktrees`. */
export function repoDirName(top: string): string {
  const name = basename(top).replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[.-]+/, "");
  return name || "repo";
}

/** First free `agent/<slug>`, `agent/<slug>-2`, ... in the repository. */
export async function freeBranchName(dir: string, title: string): Promise<string> {
  const base = `agent/${slugify(title)}`;
  for (let n = 1; ; n++) {
    const name = n === 1 ? base : `${base}-${n}`;
    if (!(await branchExists(dir, name))) return name;
  }
}

/**
 * `git worktree add -b <branch> <path> <base>` from the repository at `top`; with `branch` null the worktree
 * is on a detached HEAD at `base` (a root session before its first change, CHIP-112).
 */
export async function addWorktree(top: string, path: string, branch: string | null, base: string): Promise<void> {
  await gitOk(top, branch ? ["worktree", "add", "-b", branch, path, base] : ["worktree", "add", "--detach", path, base]);
}

/** Makes branch `name` at the current HEAD of the worktree at `dir` and checks it out there (work tree kept as it is). */
export async function branchHere(dir: string, name: string): Promise<void> {
  await gitOk(dir, ["checkout", "-q", "-b", name]);
}

/**
 * Removes a linked worktree with whatever it holds (the user asked for it). A worktree already gone
 * only loses its own registration (not a repository-wide prune: another worktree may sit on a disk that
 * is not mounted now). Without the repository, the folder alone is removed. `own`: the caller knows the folder is the
 * daemon's, so what an earlier try left of it goes although git no longer lists it.
 */
export async function removeWorktree(repo: string | null, path: string, own = false): Promise<void> {
  returnMovedFolder(path);
  if (!(await isDirectory(path))) {
    // Not registered (any more): nothing to do.
    if (repo) await git(repo, ["worktree", "remove", "--force", "--force", path]);
    return;
  }
  if (!repo) {
    // The repository is gone: the daemon's own folder is all that is left.
    await removeFolder(path);
    return;
  }
  if (platform.openFilesHoldFolders) return await removeHeldWorktree(repo, path, own);
  await gitOk(repo, ["worktree", "remove", "--force", "--force", path]);
}

/**
 * Removes a folder of the daemon's own with all it holds. Where an open file keeps it there (Windows), nothing is
 * removed and it is `folder_in_use`: try again once the program that holds it lets go.
 */
export async function removeFolder(path: string): Promise<void> {
  if (!platform.openFilesHoldFolders) return await rm(path, { recursive: true, force: true });
  returnMovedFolder(path);
  await assertNotHeld(path);
  await rm(path, { recursive: true, force: true }).catch((err) => {
    throw new DaemonError("folder_in_use", { path }, err instanceof Error ? err.message : String(err));
  });
}

/** Where `assertNotHeld` moves a folder for a moment, when that name is free. */
export const movedAside = (path: string) => `${path}.gremlin-moved`;
/** Says which folder was moved and where to, from before the move until it is back. */
const moveNote = (path: string) => `${path}.gremlin-moving.json`;

/** The folder itself, whatever its name: null when there is none (a link is none). */
function folderId(path: string): string | null {
  const st = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  return st?.isDirectory() ? `${st.dev}:${st.ino}` : null;
}

/** What the note of `path` says; null: no note, or not one of the daemon's. */
function readMoveNote(path: string): { to: string; id: string } | null {
  try {
    const note = JSON.parse(readFileSync(moveNote(path), "utf8")) as { to?: unknown; id?: unknown } | null;
    return typeof note?.to === "string" && typeof note.id === "string" && note.to.startsWith(movedAside(path)) ? { to: note.to, id: note.id } : null;
  } catch {
    return null;
  }
}

/** One that stays says nothing once its folder is back. */
function dropMoveNote(path: string): void {
  try {
    rmSync(moveNote(path), { force: true });
  } catch {
    // Held for a moment by another program.
  }
}

/** On the disk before the folder moves. A file of that name that is not the daemon's stays, and the move is refused. */
function writeMoveNote(path: string, note: { to: string; id: string }): void {
  const size = lstatSync(moveNote(path), { throwIfNoEntry: false })?.size;
  // An empty one: the daemon died while writing it, before it moved anything.
  if (size !== undefined && size > 0 && readMoveNote(path) === null) throw new Error(`${moveNote(path)} is in the way`);
  dropMoveNote(path);
  const file = openSync(moveNote(path), "wx");
  try {
    writeSync(file, JSON.stringify(note));
    fsyncSync(file);
  } finally {
    closeSync(file);
  }
}

const notBack = (path: string, at: string, why: string) =>
  new DaemonError("folder_in_use", { path: at, from: path }, `${path} is now at ${at} and could not go back: ${why}`);

/**
 * Puts back a folder that `assertNotHeld` moved and that did not return: the daemon died between the two renames, or its
 * place was taken. Call before the folder is used, made again, removed or forgotten. Only the very folder the note names:
 * another one of that name is somebody's. While something else stands at `path`, neither is touched and it is
 * `folder_in_use` with the place of the folder. Does nothing where open files hold no folders.
 */
export function returnMovedFolder(path: string): void {
  if (!platform.openFilesHoldFolders) return;
  const note = readMoveNote(path);
  if (!note) return;
  // Gone, never moved, or another folder by now: the note says nothing any more.
  if (folderId(note.to) !== note.id) return void dropMoveNote(path);
  if (lstatSync(path, { throwIfNoEntry: false })) throw notBack(path, note.to, "something else is in its place");
  try {
    platform.replaceFileSync(note.to, path);
  } catch (err) {
    throw notBack(path, note.to, err instanceof Error ? err.message : String(err));
  }
  dropMoveNote(path);
}

/**
 * A folder with an open file in it, or a program running in it, cannot be renamed: asked first, so nothing goes by halves.
 * One that cannot go back to its place stays where it is now, and nothing is removed (WIN-254).
 */
async function assertNotHeld(path: string): Promise<void> {
  const id = folderId(path);
  if (id === null) return;
  let aside = movedAside(path);
  // Somebody's own folder may have that name.
  for (let n = 2; lstatSync(aside, { throwIfNoEntry: false }); n++) aside = `${movedAside(path)}-${n}`;
  try {
    writeMoveNote(path, { to: aside, id });
    await platform.replaceFile(path, aside);
  } catch (err) {
    if (readMoveNote(path)?.to === aside) dropMoveNote(path);
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw new DaemonError("folder_in_use", { path }, err instanceof Error ? err.message : String(err));
  }
  // Looked at first: a rename may replace an empty folder.
  if (lstatSync(path, { throwIfNoEntry: false })) throw notBack(path, aside, "something else is in its place");
  await platform.replaceFile(aside, path).catch((err) => {
    throw notBack(path, aside, err instanceof Error ? err.message : String(err));
  });
  dropMoveNote(path);
}

/** `git worktree remove` where open files hold folders: git drops the registration first and then may leave the files. */
async function removeHeldWorktree(repo: string, path: string, own: boolean): Promise<void> {
  await assertNotHeld(path).catch(async (err) => {
    // Held at its own place; a folder left under another name is not asked about again.
    if (!(err instanceof DaemonError) || err.params?.path !== path) throw err;
    // Git's own watcher of the folder (`core.fsmonitor`) holds it too.
    await git(path, ["fsmonitor--daemon", "stop"], undefined, undefined, 5000);
    await assertNotHeld(path);
  });
  const registered = await hasWorktree(repo, path);
  const r = await git(repo, ["worktree", "remove", "--force", "--force", path]);
  if (r.code === 0) return;
  // Git no longer lists it, so what is left of the folder is nobody's.
  if ((registered || own) && !(await hasWorktree(repo, path))) return await removeFolder(path);
  throw new DaemonError("git_failed", undefined, failText(r, ["worktree", "remove"]));
}

/** Deletes a local branch, merged or not (the user asked for it). A missing branch is not an error. */
export async function deleteBranch(repo: string, branch: string): Promise<void> {
  if (!(await branchExists(repo, branch))) return;
  await gitOk(repo, ["branch", "-D", branch]);
}

/**
 * Commits of `branch` that no other branch, tag or remote branch holds: what deleting it would lose.
 */
export async function unmergedCommits(repo: string, branch: string): Promise<number> {
  return unmergedCommitsOf(repo, [branch], [branch]);
}

/**
 * Commits reachable from any of `branches` that no branch, tag or remote branch outside `gone` holds:
 * what deleting all the branches in `gone` at once would lose (each commit counted once). `branches`
 * and `gone` are local branch names; `gone` usually includes `branches`.
 */
export async function unmergedCommitsOf(repo: string, branches: readonly string[], gone: readonly string[]): Promise<number> {
  if (branches.length === 0) return 0;
  const out = await gitOk(repo, [
    "rev-list",
    "--count",
    ...branches.map((b) => `refs/heads/${b}`),
    "--not",
    // `--exclude` takes a glob: escaped, so a branch name with glob characters matches only itself.
    ...gone.map((b) => `--exclude=${escapeGlob(b)}`),
    "--branches",
    "--tags",
    "--remotes",
  ]);
  return Number(out.trim()) || 0;
}

function escapeGlob(name: string): string {
  return name.replace(/[\\*?[]/g, (c) => `\\${c}`);
}

/**
 * What removing a work tree would lose: uncommitted changes or untracked files (`dirty`), and files
 * git ignores, such as `.env` or build output (`ignored`).
 */
export async function workTreeChanges(dir: string): Promise<{ dirty: boolean; ignored: boolean }> {
  const lines = (await gitOk(dir, ["status", "--porcelain", "--untracked-files=normal", "--ignored"])).split("\n").filter(Boolean);
  return { dirty: lines.some((l) => !l.startsWith("!! ")), ignored: lines.some((l) => l.startsWith("!! ")) };
}

/**
 * Whether the work tree at `dir` has uncommitted changes or untracked files (ignored ones do not count). Read only:
 * `--no-optional-locks` keeps git from refreshing the index, so a git command of the user's there never meets its lock.
 */
export async function hasWorkTreeChanges(dir: string): Promise<boolean> {
  return (await gitOk(dir, ["--no-optional-locks", "status", "--porcelain", "--untracked-files=normal"])).trim() !== "";
}

/** Whether git still lists `path` as a worktree of the repository at `repo` (also when its folder is gone). */
export async function hasWorktree(repo: string, path: string): Promise<boolean> {
  const out = (await git(repo, ["worktree", "list", "--porcelain"])).stdout;
  const listed = out.split("\n").filter((l) => l.startsWith("worktree ")).map((l) => l.slice("worktree ".length));
  const real = await paths.real(path).catch(() => path);
  return listed.some((l) => paths.key(l) === paths.key(path) || paths.key(l) === paths.key(real));
}

export type MergeOutcome = { upToDate: boolean; commit: string };

/**
 * `git merge --no-edit <branch>` in `dir`. On a conflict the merge is aborted and `merge_conflict`
 * thrown with the conflicted files; any other refusal throws `merge_failed` with git's message.
 */
export async function mergeBranch(dir: string, branch: string, into: string): Promise<MergeOutcome> {
  // A merge the user left unfinished there is theirs: never abort it.
  if (await mergeInProgress(dir)) {
    throw new DaemonError("merge_failed", { branch, into }, "a merge is already in progress in the session's worktree");
  }
  // The local branch, not a tag or remote ref of the same short name.
  const source = `refs/heads/${branch}`;
  const tip = (await gitOk(dir, ["rev-parse", "--verify", `${source}^{commit}`])).trim();
  if (await isAncestor(dir, tip, "HEAD")) return { upToDate: true, commit: (await headCommit(dir)) ?? "" };
  // The session's own ignored files (a local config) are never replaced by the chip's tracked ones.
  const inTheWay = await ignoredInTheWay(dir, tip);
  if (inTheWay.length > 0) {
    throw new DaemonError(
      "merge_failed",
      { branch, into },
      `ignored files of the session would be overwritten by the merge: ${inTheWay.slice(0, 20).join(", ")}`,
    );
  }
  // --commit and --no-squash override `merge.*`/`branch.*.mergeOptions` that would leave the merge open.
  // --no-autostash: local changes in the way make git refuse instead of a merge that leaves conflicts behind.
  // --no-overwrite-ignore: an ignored file of the parent (a local config) that the chip tracks makes git
  // refuse too, instead of silently replacing it.
  const r = await git(dir, ["merge", "--no-edit", "--commit", "--no-squash", "--no-autostash", "--no-overwrite-ignore", source]);
  if (r.code === 0 && !(await mergeInProgress(dir)) && (await isAncestor(dir, tip, "HEAD"))) {
    return { upToDate: false, commit: (await headCommit(dir)) ?? "" };
  }
  const conflicted = (await git(dir, ["diff", "--name-only", "--diff-filter=U", "-z"])).stdout
    .split("\0")
    .filter(Boolean);
  // Only this request's merge is in progress here (checked above).
  if (await mergeInProgress(dir)) await gitOk(dir, ["merge", "--abort"]);
  if (conflicted.length > 0) {
    throw new DaemonError(
      "merge_conflict",
      { branch, into, files: conflicted.join("\n"), count: conflicted.length },
      failText(r, ["merge"]),
    );
  }
  throw new DaemonError("merge_failed", { branch, into }, r.code === 0 ? "the merge did not complete" : failText(r, ["merge"]));
}

async function mergeInProgress(dir: string): Promise<boolean> {
  return (await git(dir, ["rev-parse", "-q", "--verify", "MERGE_HEAD"])).code === 0;
}

async function isAncestor(dir: string, commit: string, of: string): Promise<boolean> {
  return (await git(dir, ["merge-base", "--is-ancestor", commit, of])).code === 0;
}

/** Folder of the main worktree of the repository that holds `dir` (a linked worktree or the main one). */
export async function mainWorktree(dir: string): Promise<string | null> {
  const r = await git(dir, ["worktree", "list", "--porcelain"]);
  if (r.code !== 0) return null;
  const first = r.stdout.split("\n").find((l) => l.startsWith("worktree "));
  return first ? await paths.canonical(first.slice("worktree ".length)) : null;
}

/**
 * A folder to run repository commands for a session in: the main worktree, found through the
 * session's own worktree when the picked folder moved, else through the picked folder. Null when
 * neither leads to a repository.
 */
export async function findRepo(candidates: string[]): Promise<string | null> {
  for (const dir of candidates) {
    if (!(await isDirectory(dir)) || !(await repoTopLevel(dir))) continue;
    const main = await mainWorktree(dir);
    if (main && (await isDirectory(main))) return main;
    return dir;
  }
  return null;
}

/**
 * Makes a repository of a folder that is in none yet: `git init`, `git add -A` (`.gitignore` applies)
 * and a first commit "Initial commit" with everything there, so a worktree session sees the project.
 * A folder already in a repository is not touched: `already_git_repo`. If a step fails, the new `.git`
 * is removed again, so the folder is as before and the request can be retried. Returns the commit.
 */
export async function initRepo(dir: string): Promise<string> {
  if (!(await isDirectory(dir))) throw new DaemonError("cwd_not_found", { path: dir });
  const top = await repoTopLevel(dir);
  if (top) throw new DaemonError("already_git_repo", { path: top });
  const dotGit = join(dir, ".git");
  // A `.git` git does not recognize (broken, or a file pointing nowhere) is not ours to replace.
  if (await exists(dotGit)) throw new DaemonError("already_git_repo", { path: dir });
  try {
    await gitOk(dir, ["init", "-q"]);
    await gitOk(dir, ["add", "-A"]);
    // --allow-empty: an empty folder still gets the commit a worktree branches from.
    await gitOk(dir, ["commit", "-q", "--allow-empty", "-m", "Initial commit"]);
    return (await headCommit(dir)) ?? "";
  } catch (err) {
    await rm(dotGit, { recursive: true, force: true });
    throw err;
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}

/** `<worktrees>/<repo>/<session-id>` plus the picked folder's place inside the repository. */
export function worktreePaths(worktreesDir: string, top: string, id: string, subdir: string): { root: string; cwd: string } {
  const root = join(worktreesDir, repoDirName(top), id);
  return { root, cwd: subdir ? join(root, ...subdir.split(sep)) : root };
}
