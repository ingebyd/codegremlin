// Session worktrees, branches, merges and git init on real temporary repositories (SPEC 5.4, CHIP-022).
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentTool } from "@mariozechner/pi-agent-core";
import { gitOk, slugify } from "./git.ts";
import { localModel } from "./models.ts";
import type { SessionMeta, SessionStatus } from "./protocol.ts";
import { startServer, type DaemonServer } from "./server.ts";
import { type CreateSessionInput, SessionManager, type SessionManagerOptions, type SessionRecord } from "./sessions.ts";
import { SessionStore } from "./store.ts";
import { createFakeLlm, type FakeLlm } from "./testing/fake-llm.ts";
import { TEST_TOKEN, TestClient } from "./testing/ws-client.ts";

// The user's git config (signing, hooks, templates) must not leak in; commits need an identity.
const GIT_ENV: Record<string, string> = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.invalid",
};
const savedEnv: Record<string, string | undefined> = {};
beforeAll(() => {
  for (const [k, v] of Object.entries(GIT_ENV)) {
    savedEnv[k] = process.env[k];
    process.env[k] = v;
  }
});
afterAll(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

let root: string;
let repo: string;
let worktrees: string;
const managers: SessionManager[] = [];

beforeEach(async () => {
  // Real path: git prints /private/var/... for the /var/... that tmpdir() gives on macOS.
  root = await realpath(await mkdtemp(join(tmpdir(), "gremlin-wt-")));
  repo = join(root, "my repo");
  worktrees = join(root, "home", "worktrees");
  await mkdir(repo);
  await gitOk(repo, ["init", "-q", "-b", "main"]);
  await writeFile(join(repo, "a.txt"), "base\n");
  await mkdir(join(repo, "sub"));
  await writeFile(join(repo, "sub", "b.txt"), "b\n");
  await commitAll(repo, "initial");
});

afterEach(async () => {
  for (const m of managers.splice(0)) await m.shutdown();
  await rm(root, { recursive: true, force: true });
});

async function commitAll(dir: string, message: string): Promise<void> {
  await gitOk(dir, ["add", "-A"]);
  await gitOk(dir, ["commit", "-q", "-m", message]);
}

function setup(opts: Partial<SessionManagerOptions> = {}) {
  const llm = createFakeLlm();
  const toolCwds: string[] = [];
  const manager = new SessionManager({
    streamFn: llm.streamFn,
    modelFactory: (id) => localModel(id, 4096, "http://llm.test/v1"),
    worktreesDir: worktrees,
    toolsFactory: ({ cwd }): AgentTool<any>[] => {
      toolCwds.push(cwd);
      return [];
    },
    ...opts,
  });
  managers.push(manager);
  const create = (input: Partial<CreateSessionInput> & { prompt?: string } = {}) =>
    manager.create({ cwd: repo, prompt: "Fix the parser", model: "m", ...input });
  return { llm, manager, toolCwds, create };
}

const FINAL: SessionStatus[] = ["done", "error", "stopped"];
async function settle(manager: SessionManager, id: string): Promise<SessionMeta> {
  for (let i = 0; i < 500; i++) {
    const s = manager.get(id);
    if (s && FINAL.includes(s.status)) return s;
    await Bun.sleep(2);
  }
  throw new Error(`session ${id} did not settle: ${manager.get(id)?.status}`);
}

/**
 * Session `meta` after its first change of files made its branch (CHIP-112): the same step `write`, `edit`, a turn's
 * end or a commit takes, without one.
 */
async function branched(manager: SessionManager, meta: SessionMeta): Promise<SessionMeta> {
  await settle(manager, meta.id);
  const m = manager as unknown as { sessions: Map<string, unknown>; ensureBranch(s: unknown): Promise<void> };
  await m.ensureBranch(m.sessions.get(meta.id));
  return manager.get(meta.id)!;
}

/** The parent after its chip's report woke it (CHIP-023) and that turn ended: idle for a merge. */
async function parentIdle(manager: SessionManager, parentId: string): Promise<void> {
  for (let i = 0; i < 500; i++) {
    if (manager.snapshot(parentId).some((m) => m.role === "user" && m.origin?.kind === "taskReport")) break;
    await Bun.sleep(2);
  }
  await settle(manager, parentId);
}

const branchOf = (dir: string) => gitOk(dir, ["rev-parse", "--abbrev-ref", "HEAD"]).then((s) => s.trim());
const headOf = (dir: string) => gitOk(dir, ["rev-parse", "HEAD"]).then((s) => s.trim());

describe("create", () => {
  test("by default a session gets its own worktree at HEAD, its agent/<slug> branch only with its first change", async () => {
    const { manager, toolCwds, create } = setup();
    const meta = await create();
    const wt = join(worktrees, "my-repo", meta.id);
    expect(meta).toMatchObject({
      isolation: "worktree",
      repoRoot: repo,
      cwd: wt,
      worktree: wt,
      branch: null,
      parentId: null,
    });
    expect(await readFile(join(wt, "a.txt"), "utf8")).toBe("base\n");
    // A detached HEAD: a session that only answers questions makes no branch (CHIP-112).
    expect(await branchOf(wt)).toBe("HEAD");
    expect(await gitOk(repo, ["branch", "--list", "agent/*"])).toBe("");
    expect(await headOf(wt)).toBe(await headOf(repo));
    // The project itself stays on its branch, untouched.
    expect(await branchOf(repo)).toBe("main");
    // Tools work in the worktree.
    expect(toolCwds).toEqual([wt]);
    expect((await settle(manager, meta.id)).status).toBe("done");
    expect(manager.get(meta.id)?.branch).toBeNull();
    expect(await branchOf(wt)).toBe("HEAD");

    // Its first change makes the branch; the same title again: the next free branch name.
    expect((await branched(manager, meta)).branch).toBe("agent/fix-the-parser");
    expect(await branchOf(wt)).toBe("agent/fix-the-parser");
    const second = await branched(manager, await create());
    expect(second.branch).toBe("agent/fix-the-parser-2");
  });

  test("a subfolder of the repository maps to the same subfolder of the worktree", async () => {
    const { create } = setup();
    const meta = await create({ cwd: join(repo, "sub") });
    expect(meta.repoRoot).toBe(join(repo, "sub"));
    expect(meta.worktree).toBe(join(worktrees, "my-repo", meta.id));
    expect(meta.cwd).toBe(join(meta.worktree!, "sub"));
    expect(await readFile(join(meta.cwd, "b.txt"), "utf8")).toBe("b\n");
  });

  test("a picked folder with only untracked files, or named ..x, keeps its place in the worktree", async () => {
    const { create } = setup();
    await mkdir(join(repo, "scratch"));
    await writeFile(join(repo, "scratch", "notes.txt"), "untracked");
    const scratch = await create({ cwd: join(repo, "scratch") });
    expect(scratch.cwd).toBe(join(scratch.worktree!, "scratch"));
    expect(existsSync(scratch.cwd)).toBe(true);

    await mkdir(join(repo, "..fixtures"));
    await writeFile(join(repo, "..fixtures", "f.txt"), "f");
    await commitAll(repo, "fixtures");
    const dots = await create({ cwd: join(repo, "..fixtures"), prompt: "dots" });
    expect(dots.cwd).toBe(join(dots.worktree!, "..fixtures"));
    expect(existsSync(join(dots.cwd, "f.txt"))).toBe(true);
  });

  test("a picked folder that is a symlink out of the repository in HEAD is refused and cleaned up", async () => {
    const { manager, create } = setup();
    const outside = join(root, "outside");
    await mkdir(outside);
    const { symlink } = await import("node:fs/promises");
    await symlink(outside, join(repo, "link"));
    await commitAll(repo, "link");
    // The user replaced the link with a real folder, uncommitted.
    await rm(join(repo, "link"));
    await mkdir(join(repo, "link"));
    await expect(create({ cwd: join(repo, "link") })).rejects.toMatchObject({ code: "git_failed" });
    expect(manager.list()).toEqual([]);
    expect(await gitOk(repo, ["branch", "--list", "agent/*"])).toBe("");
  });

  test("a relative worktrees folder is made absolute", () => {
    const manager = new SessionManager({ worktreesDir: "rel/worktrees" });
    managers.push(manager);
    expect((manager as unknown as { worktreesDir: string }).worktreesDir).toBe(join(process.cwd(), "rel/worktrees"));
  });

  test("shutdown waits for a worktree being created and leaves no branch behind", async () => {
    const { manager, create } = setup();
    const creating = create();
    const stopped = manager.shutdown();
    await expect(creating).rejects.toMatchObject({ code: "shutting_down" });
    await stopped;
    expect(await gitOk(repo, ["branch", "--list", "agent/*"])).toBe("");
    expect(await gitOk(repo, ["worktree", "list"])).not.toContain(worktrees);
  });

  test("branch names: Cyrillic is transliterated, odd characters dropped, long titles cut", () => {
    expect(slugify("Почини парсер")).toBe("pochini-parser");
    expect(slugify("Fix: the `bug` (#12)!")).toBe("fix-the-bug-12");
    expect(slugify("???")).toBe("session");
    expect(slugify("a".repeat(80)).length).toBe(40);
    expect(slugify("Йод и ёж")).toBe("yod-i-ezh");
  });

  test("inPlace works right in the folder on its current branch", async () => {
    const { manager, toolCwds, create } = setup();
    const meta = await create({ inPlace: true });
    expect(meta).toMatchObject({ isolation: "in-place", repoRoot: repo, cwd: repo, branch: null });
    expect(meta.worktree).toBeUndefined();
    expect(toolCwds).toEqual([repo]);
    expect(existsSync(worktrees)).toBe(false);
    await settle(manager, meta.id);
    expect(await gitOk(repo, ["branch", "--list"])).toBe("* main\n");
  });

  test("a folder outside git: not_git_repo, nothing created; in-place still works", async () => {
    const { manager, create } = setup();
    const plain = join(root, "plain");
    await mkdir(plain);
    await expect(create({ cwd: plain })).rejects.toMatchObject({ code: "not_git_repo", params: { path: plain } });
    expect(manager.list()).toEqual([]);
    const meta = await create({ cwd: plain, inPlace: true });
    expect(meta).toMatchObject({ isolation: "in-place", cwd: plain });

    await expect(create({ cwd: join(root, "missing") })).rejects.toMatchObject({ code: "cwd_not_found" });
  });

  test("gitInit makes a repository with a first commit of the folder's files; a worktree session then sees them", async () => {
    const { manager, create } = setup();
    const plain = join(root, "plain");
    await mkdir(plain);
    await writeFile(join(plain, "x.txt"), "x");
    await writeFile(join(plain, ".gitignore"), "secret.env\n");
    await writeFile(join(plain, "secret.env"), "KEY=1");
    const { cwd, commit } = await manager.gitInit(plain);
    expect(cwd).toBe(plain);
    expect(commit).toBe(await headOf(plain));
    expect(await gitOk(plain, ["log", "--format=%s"])).toBe("Initial commit\n");
    expect((await gitOk(plain, ["ls-files"])).split("\n").filter(Boolean).sort()).toEqual([".gitignore", "x.txt"]);
    expect(await gitOk(plain, ["status", "--porcelain"])).toBe("");

    const meta = await create({ cwd: plain });
    expect(await readFile(join(meta.cwd, "x.txt"), "utf8")).toBe("x");
    expect(existsSync(join(meta.cwd, "secret.env"))).toBe(false);

    // Again, or inside another repository: nothing done, a code instead.
    await expect(manager.gitInit(plain)).rejects.toMatchObject({ code: "already_git_repo", params: { path: plain } });
    await expect(manager.gitInit(join(repo, "sub"))).rejects.toMatchObject({ code: "already_git_repo", params: { path: repo } });
    expect(existsSync(join(repo, "sub", ".git"))).toBe(false);

    // An empty folder still gets a commit to branch from.
    const empty = join(root, "empty");
    await mkdir(empty);
    await manager.gitInit(empty);
    expect((await create({ cwd: empty, prompt: "empty" })).isolation).toBe("worktree");
    await expect(manager.gitInit(join(root, "missing"))).rejects.toMatchObject({ code: "cwd_not_found" });
  });

  test("a repository the user made without commits is no_commits", async () => {
    const { create } = setup();
    const fresh = join(root, "fresh");
    await mkdir(fresh);
    await gitOk(fresh, ["init", "-q"]);
    await expect(create({ cwd: fresh })).rejects.toMatchObject({ code: "no_commits" });
  });

  test("a gitInit whose commit fails leaves no .git behind", async () => {
    const { manager } = setup();
    const plain = join(root, "plain");
    await mkdir(plain);
    await writeFile(join(plain, "x.txt"), "x");
    const saved = { name: process.env.GIT_COMMITTER_NAME, email: process.env.GIT_COMMITTER_EMAIL };
    // No identity anywhere: git refuses to commit.
    process.env.GIT_COMMITTER_NAME = "";
    process.env.GIT_COMMITTER_EMAIL = "";
    try {
      await expect(manager.gitInit(plain)).rejects.toMatchObject({ code: "git_failed" });
    } finally {
      process.env.GIT_COMMITTER_NAME = saved.name;
      process.env.GIT_COMMITTER_EMAIL = saved.email;
    }
    expect(existsSync(join(plain, ".git"))).toBe(false);
    expect(existsSync(join(plain, "x.txt"))).toBe(true);
  });

  test("a chip branches from its parent's HEAD and shares its repoRoot", async () => {
    const { manager, create } = setup();
    const parent = await create({ prompt: "parent" });
    await settle(manager, parent.id);
    await writeFile(join(parent.cwd, "p.txt"), "from parent\n");
    await commitAll(parent.cwd, "parent work");
    const chip = await manager.create({ cwd: "", parentId: parent.id, prompt: "Chip task", model: "m" });
    expect(chip).toMatchObject({ parentId: parent.id, repoRoot: repo, branch: "agent/chip-task", isolation: "worktree" });
    expect(await headOf(chip.cwd)).toBe(await headOf(parent.cwd));
    expect(await readFile(join(chip.cwd, "p.txt"), "utf8")).toBe("from parent\n");
  });
});

describe("delete", () => {
  test("branchStatus tells what would be lost; default delete removes the worktree and keeps the branch", async () => {
    const { manager, create } = setup();
    const meta = await branched(manager, await create());
    expect(await manager.branchStatus(meta.id)).toEqual({
      branch: "agent/fix-the-parser",
      branchExists: true,
      unmergedCommits: 0,
      worktree: meta.worktree!,
      worktreeExists: true,
      dirty: false,
      ignored: false,
    });
    await writeFile(join(meta.cwd, "new.txt"), "1");
    await commitAll(meta.cwd, "one");
    await writeFile(join(meta.cwd, "new.txt"), "2");
    await commitAll(meta.cwd, "two");
    await writeFile(join(meta.cwd, "scratch.txt"), "uncommitted");
    expect(await manager.branchStatus(meta.id)).toMatchObject({ unmergedCommits: 2, dirty: true, ignored: false });
    await writeFile(join(meta.cwd, ".gitignore"), ".env\n");
    await commitAll(meta.cwd, "ignore");
    await writeFile(join(meta.cwd, ".env"), "SECRET=1");
    expect(await manager.branchStatus(meta.id)).toMatchObject({ dirty: false, ignored: true });

    await manager.delete(meta.id);
    expect(manager.get(meta.id)).toBeUndefined();
    expect(existsSync(meta.worktree!)).toBe(false);
    expect(await gitOk(repo, ["branch", "--list", "agent/*"])).toContain("agent/fix-the-parser");
    expect(await gitOk(repo, ["worktree", "list"])).not.toContain(meta.id);
  });

  test("removeBranch deletes the branch even unmerged; removeWorktree: false keeps the folder", async () => {
    const { manager, create } = setup();
    const a = await branched(manager, await create({ prompt: "a" }));
    const b = await branched(manager, await create({ prompt: "b" }));
    await writeFile(join(a.cwd, "x.txt"), "x");
    await commitAll(a.cwd, "x");

    await manager.delete(a.id, { removeBranch: true });
    expect(existsSync(a.worktree!)).toBe(false);
    expect(await gitOk(repo, ["branch", "--list", "agent/a"])).toBe("");

    await manager.delete(b.id, { removeWorktree: false });
    expect(existsSync(b.worktree!)).toBe(true);
    expect(await gitOk(repo, ["branch", "--list", "agent/b"])).toContain("agent/b");
  });

  test("the picked folder renamed since: delete still finds the repository through the worktree", async () => {
    const { manager, create } = setup();
    const meta = await branched(manager, await create({ cwd: join(repo, "sub") }));
    await gitOk(repo, ["mv", "sub", "moved"]);
    await commitAll(repo, "move");
    expect(await manager.branchStatus(meta.id)).toMatchObject({ branchExists: true });
    await manager.delete(meta.id, { removeBranch: true });
    expect(existsSync(meta.worktree!)).toBe(false);
    expect(await gitOk(repo, ["branch", "--list", "agent/*"])).toBe("");
  });

  test("a branch is not deleted in another repository now found at the picked folder", async () => {
    const { manager, create } = setup();
    const meta = await branched(manager, await create());
    await rm(meta.worktree!, { recursive: true, force: true });
    // The project is replaced by another repository with a branch of the same name.
    await rm(repo, { recursive: true, force: true });
    await mkdir(repo);
    await gitOk(repo, ["init", "-q", "-b", "main"]);
    await writeFile(join(repo, "z.txt"), "z");
    await commitAll(repo, "other");
    await gitOk(repo, ["branch", meta.branch!]);
    await expect(manager.delete(meta.id, { removeBranch: true })).rejects.toMatchObject({ code: "git_failed" });
    expect(await gitOk(repo, ["branch", "--list", meta.branch!])).toContain(meta.branch!);
    await manager.delete(meta.id);
    expect(manager.get(meta.id)).toBeUndefined();
  });

  test("a git failure keeps the session to retry; in-place sessions ignore the flags", async () => {
    const { manager, create } = setup();
    const meta = await branched(manager, await create());
    // The branch is checked out in the kept worktree: git refuses to delete it.
    await expect(manager.delete(meta.id, { removeWorktree: false, removeBranch: true })).rejects.toMatchObject({
      code: "git_failed",
    });
    expect(manager.get(meta.id)?.status).toBe("done");
    await manager.delete(meta.id, { removeBranch: true });
    expect(manager.get(meta.id)).toBeUndefined();

    const inPlace = await create({ inPlace: true });
    await settle(manager, inPlace.id);
    await manager.delete(inPlace.id, { removeWorktree: true, removeBranch: true });
    expect(existsSync(join(repo, "a.txt"))).toBe(true);
    expect(await branchOf(repo)).toBe("main");
    expect(await manager.branchStatus(meta.id).catch((e) => e.code)).toBe("unknown_session");
  });

  test("deleting a running session waits for its run before removing the worktree", async () => {
    const { llm, manager, create } = setup();
    llm.reply({ hang: true });
    const meta = await create();
    await llm.waitForCall(1);
    await manager.delete(meta.id);
    expect(manager.get(meta.id)).toBeUndefined();
    expect(existsSync(meta.worktree!)).toBe(false);
  });
});

describe("merge", () => {
  async function parentAndChip() {
    const ctx = setup();
    const parent = await branched(ctx.manager, await ctx.create({ prompt: "parent" }));
    const chip = await ctx.manager.create({ cwd: "", parentId: parent.id, prompt: "chip", model: "m" });
    await settle(ctx.manager, chip.id);
    return { ...ctx, parent, chip };
  }

  test("merges the chip branch into the parent branch in the parent's worktree", async () => {
    const { manager, parent, chip } = await parentAndChip();
    await writeFile(join(chip.cwd, "chip.txt"), "chip work\n");
    await commitAll(chip.cwd, "chip work");

    const result = await manager.merge(chip.id);
    expect(result).toMatchObject({ branch: "agent/chip", into: "agent/parent", upToDate: false });
    expect(result.commit).toBe(await headOf(parent.cwd));
    expect(await readFile(join(parent.cwd, "chip.txt"), "utf8")).toBe("chip work\n");
    // Only the parent's branch moved: the project folder is untouched.
    expect(existsSync(join(repo, "chip.txt"))).toBe(false);
    expect(await manager.branchStatus(chip.id)).toMatchObject({ unmergedCommits: 0 });

    expect(await manager.merge(chip.id)).toMatchObject({ upToDate: true });
  });

  test("merges the branch, not a tag of the same name; an unfinished merge of the user is left alone", async () => {
    const { manager, parent, chip } = await parentAndChip();
    await writeFile(join(chip.cwd, "chip.txt"), "chip\n");
    await commitAll(chip.cwd, "chip work");
    // A tag named like the branch, pointing at the old base.
    await gitOk(repo, ["tag", "agent/chip", "main"]);
    expect(await manager.merge(chip.id)).toMatchObject({ upToDate: false });
    expect(existsSync(join(parent.cwd, "chip.txt"))).toBe(true);

    // The user's own conflicted merge in the parent's worktree.
    await gitOk(parent.cwd, ["checkout", "-q", "-b", "side", "HEAD~1"]);
    await writeFile(join(parent.cwd, "a.txt"), "side\n");
    await commitAll(parent.cwd, "side");
    await gitOk(parent.cwd, ["checkout", "-q", "agent/parent"]);
    await writeFile(join(parent.cwd, "a.txt"), "parent\n");
    await commitAll(parent.cwd, "parent");
    expect((await gitOk(parent.cwd, ["merge", "side"]).catch((e) => e.code))).toBe("git_failed");
    await writeFile(join(chip.cwd, "more.txt"), "more");
    await commitAll(chip.cwd, "more");
    await expect(manager.merge(chip.id)).rejects.toMatchObject({ code: "merge_failed" });
    expect(await gitOk(parent.cwd, ["rev-parse", "-q", "--verify", "MERGE_HEAD"]).then(() => true)).toBe(true);
  });

  test("a chip's worktree is stored under the project name; a tag named like the parent branch is fine", async () => {
    const { manager, parent, chip } = await parentAndChip();
    expect(chip.worktree).toBe(join(worktrees, "my-repo", chip.id));
    await gitOk(repo, ["tag", "agent/parent"]);
    await writeFile(join(chip.cwd, "x.txt"), "x");
    await commitAll(chip.cwd, "x");
    expect(await manager.merge(chip.id)).toMatchObject({ into: "agent/parent", upToDate: false });
    void parent;
  });

  test("an in-place parent on a detached HEAD has no branch to merge into", async () => {
    const { manager, create } = setup();
    const parent = await create({ prompt: "parent", inPlace: true });
    await settle(manager, parent.id);
    const chip = await manager.create({ cwd: "", parentId: parent.id, prompt: "chip", model: "m" });
    await settle(manager, chip.id);
    await gitOk(repo, ["checkout", "-q", "--detach"]);
    await expect(manager.merge(chip.id)).rejects.toMatchObject({ code: "no_branch", params: { id: parent.id } });
  });

  test("a parent worktree switched to another branch is refused with branch_mismatch", async () => {
    const { manager, parent, chip } = await parentAndChip();
    await gitOk(parent.cwd, ["checkout", "-q", "-b", "elsewhere"]);
    await expect(manager.merge(chip.id)).rejects.toMatchObject({
      code: "branch_mismatch",
      params: { id: parent.id, expected: "agent/parent", actual: "elsewhere" },
    });
  });

  test("mergeOptions that leave the merge open do not count as merged", async () => {
    const { manager, parent, chip } = await parentAndChip();
    await gitOk(repo, ["config", "branch.agent/parent.mergeOptions", "--no-commit"]);
    await writeFile(join(chip.cwd, "chip.txt"), "chip\n");
    await commitAll(chip.cwd, "chip");
    await writeFile(join(parent.cwd, "p.txt"), "p\n");
    await commitAll(parent.cwd, "parent");
    const result = await manager.merge(chip.id);
    expect(result.upToDate).toBe(false);
    expect(await gitOk(parent.cwd, ["merge-base", "--is-ancestor", "refs/heads/agent/chip", "HEAD"]).then(() => true)).toBe(true);
  });

  test("a conflict is aborted and reported with the conflicted files", async () => {
    const { manager, parent, chip } = await parentAndChip();
    await writeFile(join(chip.cwd, "a.txt"), "chip\n");
    await writeFile(join(chip.cwd, "c.txt"), "chip c\n");
    await commitAll(chip.cwd, "chip edits");
    await writeFile(join(parent.cwd, "a.txt"), "parent\n");
    await writeFile(join(parent.cwd, "c.txt"), "parent c\n");
    await commitAll(parent.cwd, "parent edits");
    const before = await headOf(parent.cwd);

    await expect(manager.merge(chip.id)).rejects.toMatchObject({
      code: "merge_conflict",
      params: { branch: "agent/chip", into: "agent/parent", files: "a.txt\nc.txt", count: 2 },
    });
    expect(await headOf(parent.cwd)).toBe(before);
    expect(await readFile(join(parent.cwd, "a.txt"), "utf8")).toBe("parent\n");
    expect(await gitOk(parent.cwd, ["status", "--porcelain"])).toBe("");
    expect(existsSync(join(parent.cwd, ".git"))).toBe(true);
  });

  test("refused while the chip or the parent works, for a root session, and while merging no run starts", async () => {
    const { llm, manager, parent, chip } = await parentAndChip();
    await expect(manager.merge(parent.id)).rejects.toMatchObject({ code: "not_a_chip", params: { id: parent.id } });

    llm.reply({ hang: true });
    manager.prompt(parent.id, "busy");
    await llm.waitForCall(3);
    await expect(manager.merge(chip.id)).rejects.toMatchObject({ code: "session_busy", params: { id: parent.id } });
    manager.abort(parent.id);
    await settle(manager, parent.id);

    llm.reply({ hang: true });
    manager.prompt(chip.id, "busy");
    await llm.waitForCall(4);
    await expect(manager.merge(chip.id)).rejects.toMatchObject({ code: "session_busy", params: { id: chip.id } });
    manager.abort(chip.id);
    await settle(manager, chip.id);

    // A prompt sent during the merge waits for it.
    const merging = manager.merge(chip.id);
    manager.prompt(parent.id, "after the merge");
    expect(manager.get(parent.id)?.status).toBe("queued");
    await merging;
    expect((await settle(manager, parent.id)).status).toBe("done");
  });
});

describe("restart", () => {
  test("a session whose worktree is gone comes back with worktree_missing, opens, refuses prompts and deletes", async () => {
    const store = new SessionStore<SessionRecord>(join(root, "home", "sessions"));
    const first = setup({ store });
    const meta = await branched(first.manager, await first.create());
    await first.manager.shutdown();
    await rm(meta.worktree!, { recursive: true, force: true });

    const second = setup({ store });
    const [restored] = await second.manager.restore();
    expect(restored).toMatchObject({
      id: meta.id,
      status: "error",
      error: { code: "worktree_missing", params: { path: meta.cwd } },
    });
    expect(second.manager.snapshot(meta.id).map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(() => second.manager.prompt(meta.id, "go on")).toThrow(expect.objectContaining({ code: "worktree_missing" }));
    expect(await second.manager.branchStatus(meta.id)).toMatchObject({ worktreeExists: false, branchExists: true });

    await second.manager.delete(meta.id, { removeBranch: true });
    expect(await store.load()).toEqual([]);
    expect(await gitOk(repo, ["worktree", "list"])).not.toContain(meta.id);
    expect(await gitOk(repo, ["branch", "--list", "agent/*"])).toBe("");
  });

  test("an M1/M2 in-place record (no worktree field) restores and runs as before", async () => {
    const store = new SessionStore<SessionRecord>(join(root, "home", "sessions"));
    const now = Date.now();
    await store.save({
      id: "old-session",
      parentId: null,
      title: "old",
      repoRoot: repo,
      cwd: repo,
      branch: null,
      isolation: "in-place",
      model: { connectionId: "local", modelId: "m" },
      permissionMode: "bypass",
      status: "done",
      recap: "earlier",
      createdAt: now,
      updatedAt: now,
      messages: [{ role: "user", content: "hi", timestamp: now }],
    });
    const { manager, toolCwds } = setup({ store });
    const [restored] = await manager.restore();
    expect(restored).toMatchObject({ id: "old-session", status: "done", isolation: "in-place", cwd: repo });
    manager.prompt("old-session", "again");
    expect((await settle(manager, "old-session")).status).toBe("done");
    expect(toolCwds).toEqual([repo]);
    expect(existsSync(worktrees)).toBe(false);
  });
});

describe("over WebSocket", () => {
  let server: DaemonServer;
  let client: TestClient;
  let llm: FakeLlm;
  let manager: SessionManager;

  beforeEach(async () => {
    ({ llm, manager } = setup());
    server = startServer({
      manager,
      port: 0,
      probeModels: async () => ({ online: true, models: [{ id: "m", contextWindow: 4096 }] }),
      llmUrl: "http://llm.test/v1",
      token: TEST_TOKEN,
    });
    client = await TestClient.connect(server.url);
    client.send({ t: "hello", token: TEST_TOKEN });
    await client.waitFor("init");
  });

  afterEach(async () => {
    client.close();
    await server.stop();
  });

  test("create defaults to a worktree; errors carry codes; branchStatus, merge, gitInit, delete flags", async () => {
    void llm;
    const plain = join(root, "plain");
    await mkdir(plain);
    client.send({ t: "create", reqId: "c1", cwd: plain, prompt: "x" });
    expect(await client.waitFor("error", (m) => m.reqId === "c1")).toMatchObject({ code: "not_git_repo", params: { path: plain } });

    client.send({ t: "gitInit", reqId: "g1", cwd: plain });
    expect(await client.waitFor("gitInitialized")).toMatchObject({ t: "gitInitialized", reqId: "g1", cwd: plain });
    client.send({ t: "gitInit", reqId: "g2", cwd: plain });
    expect(await client.waitFor("error", (m) => m.reqId === "g2")).toMatchObject({ code: "already_git_repo" });

    client.send({ t: "create", reqId: "c2", cwd: repo, prompt: "Parent work" });
    const { id } = await client.waitFor("created", (m) => m.reqId === "c2");
    const done = await client.waitFor("session", (m) => m.session.id === id && m.session.status === "done");
    // No branch before its first change (CHIP-112): the merge below makes it.
    expect(done.session).toMatchObject({ isolation: "worktree", branch: null });

    const chip = await manager.create({ cwd: "", parentId: id, prompt: "chip", model: "m" });
    await settle(manager, chip.id);
    await writeFile(join(chip.cwd, "f.txt"), "f");
    await commitAll(chip.cwd, "f");

    client.send({ t: "branchStatus", reqId: "b1", id: chip.id });
    expect((await client.waitFor("branchStatus", (m) => m.reqId === "b1")).status).toMatchObject({
      branch: "agent/chip",
      unmergedCommits: 1,
    });
    client.send({ t: "merge", reqId: "m1", id: chip.id });
    expect(await client.waitFor("merged", (m) => m.reqId === "m1")).toMatchObject({
      id: chip.id,
      branch: "agent/chip",
      into: "agent/parent-work",
      upToDate: false,
    });
    client.send({ t: "merge", reqId: "m2", id });
    expect(await client.waitFor("error", (m) => m.reqId === "m2")).toMatchObject({ code: "not_a_chip" });

    client.send({ t: "delete", id: chip.id, removeBranch: true });
    await client.waitFor("sessionDeleted", (m) => m.id === chip.id);
    expect(existsSync(chip.worktree!)).toBe(false);
    expect(await gitOk(repo, ["branch", "--list", "agent/chip"])).toBe("");
  });
});

describe("CHIP-028 review fixes", () => {
  test("without its repository, delete removes only the session's own folder under the worktrees dir", async () => {
    const store = new SessionStore<SessionRecord>(join(root, "home", "sessions"));
    const first = setup({ store });
    const meta = await first.create();
    await settle(first.manager, meta.id);
    await first.manager.shutdown();
    // A damaged record points the worktree at an unrelated folder; the repository is gone.
    const precious = join(root, "precious");
    await mkdir(precious);
    await writeFile(join(precious, "keep.txt"), "keep\n");
    const file = join(root, "home", "sessions", `${meta.id}.json`);
    const record = JSON.parse(await readFile(file, "utf8"));
    await writeFile(file, JSON.stringify({ ...record, worktree: precious, cwd: precious }));
    await rm(repo, { recursive: true, force: true });
    const second = setup({ store });
    await second.manager.restore();
    await second.manager.delete(meta.id);
    expect(second.manager.get(meta.id)).toBeUndefined();
    expect(await readFile(join(precious, "keep.txt"), "utf8")).toBe("keep\n");
  });

  test("without its repository, the session's own folder still goes", async () => {
    const { manager, create } = setup();
    const meta = await create();
    await settle(manager, meta.id);
    await rm(join(repo, ".git"), { recursive: true, force: true });
    await manager.delete(meta.id);
    expect(existsSync(meta.worktree!)).toBe(false);
  });

  test("a merge never overwrites an ignored file of the parent that the chip tracks", async () => {
    await writeFile(join(repo, ".gitignore"), ".env\n");
    await commitAll(repo, "ignore .env");
    const { manager, create } = setup();
    const parent = await create({ prompt: "parent" });
    await settle(manager, parent.id);
    const chip = await manager.create({ cwd: "", parentId: parent.id, prompt: "chip", model: "m" });
    await settle(manager, chip.id);
    await parentIdle(manager, parent.id);
    await writeFile(join(parent.cwd, ".env"), "LOCAL=secret\n");
    await writeFile(join(chip.cwd, ".env"), "CHIP=1\n");
    await gitOk(chip.cwd, ["add", "-f", ".env"]);
    await gitOk(chip.cwd, ["commit", "-q", "-m", "track .env"]);
    const before = await headOf(parent.cwd);
    await expect(manager.merge(chip.id)).rejects.toMatchObject({ code: "merge_failed" });
    expect(await readFile(join(parent.cwd, ".env"), "utf8")).toBe("LOCAL=secret\n");
    expect(await headOf(parent.cwd)).toBe(before);
  });

  test("a branch delete that failed after the worktree went can be retried", async () => {
    const { manager, create } = setup();
    const meta = await branched(manager, await create());
    // A lock on the branch's ref makes git refuse to delete it.
    const lock = join(repo, ".git", "refs", "heads", `${meta.branch!}.lock`);
    await writeFile(lock, "");
    await expect(manager.delete(meta.id, { removeBranch: true })).rejects.toMatchObject({ code: "git_failed" });
    expect(existsSync(meta.worktree!)).toBe(false);
    expect(manager.get(meta.id)).toBeDefined();
    await rm(lock);
    await manager.delete(meta.id, { removeBranch: true });
    expect(manager.get(meta.id)).toBeUndefined();
    expect(await gitOk(repo, ["branch", "--list", meta.branch!])).toBe("");
  });

  test("a gone worktree loses only its own registration, not another missing worktree's", async () => {
    const { manager, create } = setup();
    const a = await create({ prompt: "first" });
    const b = await create({ prompt: "second" });
    await settle(manager, a.id);
    await settle(manager, b.id);
    // Both folders missing (b's disk not mounted, say).
    await rm(a.worktree!, { recursive: true, force: true });
    await rm(b.worktree!, { recursive: true, force: true });
    await manager.delete(a.id);
    const list = await gitOk(repo, ["worktree", "list", "--porcelain"]);
    expect(list).not.toContain(a.worktree!);
    expect(list).toContain(b.worktree!);
  });

  test("a worktree whose post-checkout hook fails leaves no branch or checkout behind", async () => {
    const hook = join(repo, ".git", "hooks", "post-checkout");
    await mkdir(join(repo, ".git", "hooks"), { recursive: true });
    await writeFile(hook, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const { create } = setup();
    await expect(create()).rejects.toMatchObject({ code: "git_failed" });
    expect(await gitOk(repo, ["branch", "--list", "agent/*"])).toBe("");
    expect((await gitOk(repo, ["worktree", "list"])).trim().split("\n")).toHaveLength(1);
  });

  test("a real merge (diverged branches) never overwrites an ignored file of the parent either", async () => {
    await writeFile(join(repo, ".gitignore"), ".env\nlogs/\n");
    await commitAll(repo, "ignore .env");
    const { manager, create } = setup();
    const parent = await create({ prompt: "parent" });
    await settle(manager, parent.id);
    const chip = await manager.create({ cwd: "", parentId: parent.id, prompt: "chip", model: "m" });
    await settle(manager, chip.id);
    await parentIdle(manager, parent.id);
    await writeFile(join(parent.cwd, "other.txt"), "parent work\n");
    await commitAll(parent.cwd, "parent work");
    await writeFile(join(parent.cwd, ".env"), "LOCAL=secret\n");
    await mkdir(join(parent.cwd, "logs"));
    await writeFile(join(parent.cwd, "logs", "a.log"), "parent log\n");
    await writeFile(join(chip.cwd, ".env"), "CHIP=1\n");
    await mkdir(join(chip.cwd, "logs"));
    await writeFile(join(chip.cwd, "logs", "a.log"), "chip log\n");
    await gitOk(chip.cwd, ["add", "-f", ".env", "logs/a.log"]);
    await gitOk(chip.cwd, ["commit", "-q", "-m", "track ignored files"]);
    const before = await headOf(parent.cwd);
    const err = await manager.merge(chip.id).catch((e) => e);
    expect(err).toMatchObject({ code: "merge_failed" });
    expect(err.detail).toContain(".env");
    expect(err.detail).toContain("logs/a.log");
    expect(await readFile(join(parent.cwd, ".env"), "utf8")).toBe("LOCAL=secret\n");
    expect(await readFile(join(parent.cwd, "logs", "a.log"), "utf8")).toBe("parent log\n");
    expect(await headOf(parent.cwd)).toBe(before);
  });

  test("with core.ignorecase, an ignored file named in another case is in the way too", async () => {
    await writeFile(join(repo, ".gitignore"), ".env\n");
    await commitAll(repo, "ignore .env");
    await gitOk(repo, ["config", "core.ignorecase", "true"]);
    const { manager, create } = setup();
    const parent = await create({ prompt: "parent" });
    await settle(manager, parent.id);
    const chip = await manager.create({ cwd: "", parentId: parent.id, prompt: "chip", model: "m" });
    await settle(manager, chip.id);
    await parentIdle(manager, parent.id);
    await writeFile(join(parent.cwd, "other.txt"), "parent work\n");
    await commitAll(parent.cwd, "parent work");
    await writeFile(join(parent.cwd, ".ENV"), "LOCAL=secret\n");
    await writeFile(join(chip.cwd, ".env"), "CHIP=1\n");
    await gitOk(chip.cwd, ["add", "-f", ".env"]);
    await gitOk(chip.cwd, ["commit", "-q", "-m", "track .env"]);
    await expect(manager.merge(chip.id)).rejects.toMatchObject({ code: "merge_failed" });
    expect(await readFile(join(parent.cwd, ".ENV"), "utf8")).toBe("LOCAL=secret\n");
  });

  test("a retry never deletes a same-named branch of a repository put in the old one's place", async () => {
    const { manager, create } = setup();
    const meta = await branched(manager, await create());
    const lock = join(repo, ".git", "refs", "heads", `${meta.branch!}.lock`);
    await writeFile(lock, "");
    await expect(manager.delete(meta.id, { removeBranch: true })).rejects.toMatchObject({ code: "git_failed" });
    // Another repository at the same path, with a branch of the same name.
    await rm(repo, { recursive: true, force: true });
    await mkdir(repo);
    await gitOk(repo, ["init", "-q", "-b", "main"]);
    await writeFile(join(repo, "z.txt"), "z");
    await commitAll(repo, "other");
    await gitOk(repo, ["branch", meta.branch!]);
    await expect(manager.delete(meta.id, { removeBranch: true })).rejects.toMatchObject({ code: "git_failed" });
    expect(await gitOk(repo, ["branch", "--list", meta.branch!])).toContain(meta.branch!);
  });

  test("without its repository, a session folder reached through a symlink out of the worktrees dir stays", async () => {
    const store = new SessionStore<SessionRecord>(join(root, "home", "sessions"));
    const first = setup({ store });
    const meta = await first.create();
    await settle(first.manager, meta.id);
    await first.manager.shutdown();
    const project = join(worktrees, "my-repo");
    const outside = join(root, "outside");
    await rename(project, outside);
    await symlink(outside, project);
    await rm(repo, { recursive: true, force: true });
    const second = setup({ store });
    await second.manager.restore();
    await second.manager.delete(meta.id);
    expect(second.manager.get(meta.id)).toBeUndefined();
    expect(existsSync(join(outside, meta.id))).toBe(true);
  });
});
