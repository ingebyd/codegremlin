// Removing a folder where an open file keeps it (Windows, WIN-246): with the system's answers made up, on real git.
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitOk, hasWorktree, removeFolder, removeWorktree } from "./git.ts";
import { platform, type HostPlatform } from "./platform/index.ts";

const own = { openFilesHoldFolders: platform.openFilesHoldFolders, replaceFile: platform.replaceFile };
const pretend = (changes: Partial<HostPlatform>) => Object.assign(platform, changes);
afterEach(() => void pretend(own));

const busy = () => Promise.reject(Object.assign(new Error("EBUSY: resource busy"), { code: "EBUSY" }));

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

test("a folder that cannot go back to its place is removed from where it is", async () => {
  const { root, repo, tree } = await repoWithWorktree();
  pretend({ openFilesHoldFolders: true, replaceFile: (from, to) => (to === tree ? busy() : own.replaceFile(from, to)) });
  await removeWorktree(repo, tree);
  expect(await hasWorktree(repo, tree)).toBe(false);
  expect(readdirSync(root)).toEqual(["repo"]);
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
