// Removing a folder where an open file keeps it (Windows, WIN-246): with the system's answers made up, on real git.
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitOk, hasWorktree, movedAside, removeFolder, removeWorktree, returnMovedFolder } from "./git.ts";
import { platform, type HostPlatform } from "./platform/index.ts";

const own = { openFilesHoldFolders: platform.openFilesHoldFolders, replaceFile: platform.replaceFile };
const pretend = (changes: Partial<HostPlatform>) => Object.assign(platform, changes);
afterEach(() => void pretend(own));

const busy = () => Promise.reject(Object.assign(new Error("EBUSY: resource busy"), { code: "EBUSY" }));

/** As a daemon that died between the two renames leaves it. */
async function dieWithMoved(dir: string) {
  await new Promise<void>((moved) => {
    pretend({
      openFilesHoldFolders: true,
      replaceFile: (from, to) => (from === dir ? own.replaceFile(from, to) : new Promise<void>(() => moved())),
    });
    void removeFolder(dir);
  });
  pretend({ replaceFile: own.replaceFile });
}

async function repoWithWorktree() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "gremlin-held-")));
  const repo = join(root, "repo");
  mkdirSync(repo);
  await gitOk(repo, ["init", "-q"]);
  await gitOk(repo, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "first"]);
  const tree = join(root, "tree");
  await gitOk(repo, ["worktree", "add", "-q", "--detach", tree]);
  writeFileSync(join(tree, "new.txt"), "x");
  return { root, repo, tree };
}

test("a held worktree stays whole and registered, and goes once it is free", async () => {
  const { root, repo, tree } = await repoWithWorktree();
  pretend({ openFilesHoldFolders: true, replaceFile: busy });
  await expect(removeWorktree(repo, tree)).rejects.toMatchObject({ code: "folder_in_use", params: { path: tree } });
  expect(existsSync(join(tree, "new.txt"))).toBe(true);
  expect(await hasWorktree(repo, tree)).toBe(true);
  pretend({ replaceFile: own.replaceFile });
  await removeWorktree(repo, tree);
  expect(await hasWorktree(repo, tree)).toBe(false);
  expect(readdirSync(root)).toEqual(["repo"]);
});

test("a folder that cannot go back to its place stays where it is now, and goes at the next try (WIN-254)", async () => {
  const { root, repo, tree } = await repoWithWorktree();
  pretend({ openFilesHoldFolders: true, replaceFile: (from, to) => (to === tree ? busy() : own.replaceFile(from, to)) });
  await expect(removeWorktree(repo, tree)).rejects.toMatchObject({ code: "folder_in_use", params: { path: movedAside(tree), from: tree } });
  expect(existsSync(join(movedAside(tree), "new.txt"))).toBe(true);
  expect(await hasWorktree(repo, tree)).toBe(true);
  pretend({ replaceFile: own.replaceFile });
  await removeWorktree(repo, tree);
  expect(await hasWorktree(repo, tree)).toBe(false);
  expect(readdirSync(root)).toEqual(["repo"]);
});

test("what took the folder's place meanwhile is not touched, not at the next try either (WIN-254)", async () => {
  const { tree } = await repoWithWorktree();
  for (const remove of [() => removeFolder(tree), () => removeWorktree(null, tree)]) {
    pretend({
      openFilesHoldFolders: true,
      async replaceFile(from, to) {
        await own.replaceFile(from, to);
        if (from !== tree) return;
        mkdirSync(tree);
        writeFileSync(join(tree, "theirs.txt"), "x");
      },
    });
    for (let i = 0; i < 2; i++) {
      await expect(remove()).rejects.toMatchObject({ code: "folder_in_use", params: { path: movedAside(tree), from: tree } });
      expect(readdirSync(tree)).toEqual(["theirs.txt"]);
      expect(existsSync(join(movedAside(tree), "new.txt"))).toBe(true);
    }
    rmSync(tree, { recursive: true });
    pretend({ replaceFile: own.replaceFile });
    returnMovedFolder(tree);
    expect(existsSync(join(tree, "new.txt"))).toBe(true);
  }
});

test("a daemon that died between the two renames: the folder goes back to its place, a link of that name does not (WIN-254)", async () => {
  const { root, tree } = await repoWithWorktree();
  await dieWithMoved(tree);
  // Another system holds no folders: nothing there is the daemon's.
  pretend({ openFilesHoldFolders: false });
  returnMovedFolder(tree);
  expect(existsSync(tree)).toBe(false);
  pretend({ openFilesHoldFolders: true });
  returnMovedFolder(tree);
  expect(existsSync(join(tree, "new.txt"))).toBe(true);
  expect(readdirSync(root).sort()).toEqual(["repo", "tree"]);
  const other = join(root, "other");
  symlinkSync(tree, movedAside(other), "junction");
  returnMovedFolder(other);
  expect(existsSync(other)).toBe(false);
});

test("somebody's own folder of the name a moved one gets is never taken for it (WIN-254)", async () => {
  const { root, tree } = await repoWithWorktree();
  pretend({ openFilesHoldFolders: true });
  const theirs = movedAside(tree);
  mkdirSync(theirs);
  writeFileSync(join(theirs, "theirs.txt"), "x");
  await removeFolder(tree);
  expect(existsSync(tree)).toBe(false);
  // Nor now, with the folder gone: not at its place, and not removed with it.
  returnMovedFolder(tree);
  await removeFolder(tree);
  expect(readdirSync(root).sort()).toEqual(["repo", "tree.gremlin-moved"]);
  expect(readdirSync(theirs)).toEqual(["theirs.txt"]);
  // Another folder at the place a note names.
  mkdirSync(tree);
  rmSync(theirs, { recursive: true });
  await dieWithMoved(tree);
  renameSync(theirs, join(root, "away"));
  mkdirSync(theirs);
  returnMovedFolder(tree);
  expect(existsSync(tree)).toBe(false);
  expect(existsSync(theirs)).toBe(true);
});

test("what an earlier try left of the daemon's own worktree goes, another folder does not", async () => {
  const { repo, tree } = await repoWithWorktree();
  pretend({ openFilesHoldFolders: true });
  await gitOk(repo, ["worktree", "remove", "--force", tree]);
  mkdirSync(tree);
  writeFileSync(join(tree, "left.txt"), "x");
  await expect(removeWorktree(repo, tree)).rejects.toMatchObject({ code: "git_failed" });
  expect(existsSync(join(tree, "left.txt"))).toBe(true);
  await removeWorktree(repo, tree, true);
  expect(existsSync(tree)).toBe(false);
});

test("a folder without a repository: nothing goes while it is held; one that is gone is no error", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gremlin-held-"));
  writeFileSync(join(dir, "a"), "x");
  pretend({ openFilesHoldFolders: true, replaceFile: busy });
  await expect(removeFolder(dir)).rejects.toMatchObject({ code: "folder_in_use" });
  expect(existsSync(join(dir, "a"))).toBe(true);
  pretend({ replaceFile: own.replaceFile });
  await removeFolder(dir);
  expect(existsSync(dir)).toBe(false);
  await removeFolder(dir);
});
