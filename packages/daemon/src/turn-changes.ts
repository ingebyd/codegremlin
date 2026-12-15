// The changes of one turn (CHAT-101, DESIGN-SPEC 5.5 element 05): the session's work tree is written down as a git
// tree when the turn starts and again when it ends, and the files that differ between the two are the turn's. The
// tree is made with a temporary index (a copy of the real one, `git add -A`, `git write-tree`): the work tree, the
// real index, branches, stash and history stay as they were; only unreferenced objects land in the object store
// (git's own gc drops them). Commits made during the turn do not matter: the trees are of the files themselves.
import { copyFile, mkdtemp, readFile, rm, stat, utimes } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { diffFiles } from "./changes.ts";
import { git } from "./git.ts";
import type { TurnChanges } from "./protocol.ts";

/** How long one git command of a snapshot may take: past it the turn has no summary rather than wait (a huge or stuck tree). */
export const SNAPSHOT_TIMEOUT_MS = 20_000;

/**
 * In front of a snapshot's `add` and `write-tree`, in every session (REL-240): the snapshot is the daemon's own, never a
 * command the user or the agent asked for, so nothing the repository configures runs for it. No hook (`post-index-change`
 * would on `add`) and no fsmonitor (a program of `core.fsmonitor`, or git's own fsmonitor daemon). External clean and
 * process filters are handled apart: such a repository gets no snapshot (`usesExternalFilter`).
 */
const SNAPSHOT_GIT = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"];

/**
 * The tree of everything in the work tree at `top` now: tracked files as they are on disk and untracked ones that are
 * not ignored. Null when git cannot make it (no repository, a broken index).
 */
export async function snapshotTree(top: string): Promise<string | null> {
  const dir = await mkdtemp(join(tmpdir(), "gremlin-turn-")).catch(() => null);
  if (!dir) return null;
  try {
    const index = join(dir, "index");
    // The real index as a start: git then re-reads only the files whose stat changed.
    const real = await git(top, ["rev-parse", "--git-path", "index"]);
    if (real.code === 0 && real.stdout.trim()) await copyIndex(resolve(top, real.stdout.trim()), index);
    // External clean or process filters (Git LFS) would run on `add` and may write outside the repository's object
    // store: no snapshot (and no summary of the turn's changes) in such a repository.
    if (await usesExternalFilter(top)) return null;
    const env = { GIT_INDEX_FILE: index };
    const add = await git(top, [...SNAPSHOT_GIT, "add", "-A", "--", "."], undefined, env, SNAPSHOT_TIMEOUT_MS);
    if (add.code !== 0) return null;
    const tree = await git(top, [...SNAPSHOT_GIT, "write-tree"], undefined, env, SNAPSHOT_TIMEOUT_MS);
    return tree.code === 0 && tree.stdout.trim() ? tree.stdout.trim() : null;
  } catch {
    return null;
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Copies the index at `from` to `to` with its time (REL-242). Git trusts an entry's stat only when the file is older than
 * the index itself; one changed in the second the index was written is read again ("racily clean"). A copy with a time of
 * its own looked newer than such a file, so a change of the same size in that second was missed by the snapshot. The time
 * is read before the copy and rounded down: too old only makes git read more. No copy (no index yet): git starts empty; a
 * copy whose time cannot be set is dropped, so git reads every file.
 */
async function copyIndex(from: string, to: string): Promise<void> {
  try {
    const at = Math.floor((await stat(from)).mtimeMs / 1000);
    await copyFile(from, to);
    await utimes(to, at, at);
  } catch {
    await rm(to, { force: true });
  }
}

/**
 * Whether the work tree at `top` sends files through a configured external clean or process filter: a driver of the
 * config (global ones too, as Git LFS installs) that an attributes file of the repository names. A driver configured
 * but named by no attributes file runs for no file.
 */
async function usesExternalFilter(top: string): Promise<boolean> {
  const cfg = await git(top, ["config", "--get-regexp", "^filter\\..*\\.(clean|process)$"], undefined, undefined, SNAPSHOT_TIMEOUT_MS);
  if (cfg.code !== 0 || !cfg.stdout.trim()) return false;
  const drivers = new Set(cfg.stdout.split("\n").map((l) => /^filter\.(.+)\.(clean|process)\s/.exec(l)?.[1]).filter((d): d is string => !!d));
  if (drivers.size === 0) return false;
  const files: string[] = [];
  const listed = await git(top, ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ":(glob)**/.gitattributes"], undefined, undefined, SNAPSHOT_TIMEOUT_MS);
  if (listed.code !== 0) return true;
  files.push(...listed.stdout.split("\0").filter(Boolean).map((p) => join(top, p)));
  const info = await git(top, ["rev-parse", "--git-path", "info/attributes"]);
  if (info.code === 0 && info.stdout.trim()) files.push(resolve(top, info.stdout.trim()));
  const global = await git(top, ["config", "--path", "core.attributesFile"]);
  if (global.code === 0 && global.stdout.trim()) files.push(global.stdout.trim());
  else files.push(join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "git", "attributes"));
  for (const f of files) {
    const text = await readFile(f, "utf8").catch(() => "");
    for (const m of text.matchAll(/(?:^|\s)filter=(\S+)/g)) if (drivers.has(m[1]!)) return true;
  }
  return false;
}

/** The files that differ between two snapshots of the same work tree, sorted by path, with the totals. */
export async function turnChanges(top: string, before: string, after: string): Promise<TurnChanges> {
  const files = before === after ? [] : await diffFiles(top, before, after, SNAPSHOT_TIMEOUT_MS);
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return {
    files,
    added: files.reduce((n, f) => n + f.added, 0),
    deleted: files.reduce((n, f) => n + f.deleted, 0),
  };
}
