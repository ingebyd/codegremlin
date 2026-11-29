// The changes view of a session on real temporary repositories (PANEL-093): changed files with +/-, a file's
// unified diff, «Отменить всё», a commit and its suggested message, and the refusals.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanCommitMessage, parseDiff, revertAll } from "./changes.ts";
import { DaemonError } from "./errors.ts";
import { gitOk } from "./git.ts";
import { localModel } from "./models.ts";
import type { SessionMeta, SessionStatus } from "./protocol.ts";
import { startServer, type DaemonServer } from "./server.ts";
import { SessionManager, type SessionManagerOptions } from "./sessions.ts";
import { createFakeLlm, deferred, type FakeLlm } from "./testing/fake-llm.ts";
import { TEST_TOKEN, TestClient } from "./testing/ws-client.ts";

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
const managers: SessionManager[] = [];
const servers: DaemonServer[] = [];
const clients: TestClient[] = [];

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "gremlin-changes-")));
  repo = join(root, "repo");
  await mkdir(repo);
  await gitOk(repo, ["init", "-q", "-b", "main"]);
  await writeFile(join(repo, "a.txt"), "one\ntwo\nthree\n");
  await mkdir(join(repo, "sub"));
  await writeFile(join(repo, "sub", "b.txt"), "b\n");
  await writeFile(join(repo, ".gitignore"), "*.log\n");
  await commit(repo, "initial");
});

afterEach(async () => {
  for (const c of clients.splice(0)) c.close();
  for (const s of servers.splice(0)) await s.stop();
  for (const m of managers.splice(0)) await m.shutdown();
  await rm(root, { recursive: true, force: true });
});

async function commit(dir: string, message: string): Promise<void> {
  await gitOk(dir, ["add", "-A"]);
  await gitOk(dir, ["commit", "-q", "-m", message]);
}

function setup(opts: Partial<SessionManagerOptions> = {}) {
  const llm = createFakeLlm();
  const manager = new SessionManager({
    streamFn: llm.streamFn,
    modelFactory: (id) => localModel(id, 4096, "http://llm.test/v1"),
    worktreesDir: join(root, "home", "worktrees"),
    scratchDir: join(root, "home", "scratch"),
    toolsFactory: () => [],
    ...opts,
  });
  managers.push(manager);
  return { llm, manager };
}

const FINAL: SessionStatus[] = ["done", "error", "stopped"];
async function settle(manager: SessionManager, id: string): Promise<SessionMeta> {
  for (let i = 0; i < 500; i++) {
    const s = manager.get(id);
    if (s && FINAL.includes(s.status)) return s;
    await Bun.sleep(2);
  }
  throw new Error(`session ${id} did not settle`);
}

async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (err) {
    return err instanceof DaemonError ? err.code : `not a DaemonError: ${String(err)}`;
  }
  return "no error";
}

const BINARY = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3, 0, 4]);

describe("a worktree session", () => {
  test("lists its files against where it forked from its base branch: committed, uncommitted, new, deleted, binary", async () => {
    const { manager } = setup();
    const meta = await settle(manager, (await manager.create({ cwd: repo, prompt: "work", model: "m" })).id);
    expect(meta.base).toEqual({ branch: "main", commit: (await gitOk(repo, ["rev-parse", "HEAD"])).trim() });
    const wt = meta.worktree!;
    // A commit on the session's branch counts; a commit on main since does not.
    await writeFile(join(wt, "a.txt"), "one\nTWO\nthree\nfour\n");
    await commit(wt, "session work");
    await writeFile(join(repo, "main-only.txt"), "later\n");
    await commit(repo, "main moves on");
    // Uncommitted: a deleted file, a new untracked one, a binary one, an ignored one (not a change).
    await unlink(join(wt, "sub", "b.txt"));
    await writeFile(join(wt, "new.txt"), "x\ny");
    await writeFile(join(wt, "img.png"), BINARY);
    await writeFile(join(wt, "debug.log"), "noise\n");

    const changes = await manager.changes(meta.id);
    expect(changes).toMatchObject({ root: wt, branch: meta.branch, baseLabel: "main", added: 4, deleted: 2 });
    expect(changes.files).toEqual([
      { path: "a.txt", status: "modified", added: 2, deleted: 1 },
      { path: "img.png", status: "added", added: 0, deleted: 0, binary: true },
      { path: "new.txt", status: "added", added: 2, deleted: 0 },
      { path: "sub/b.txt", status: "deleted", added: 0, deleted: 1 },
    ]);

    const a = await manager.changesDiff(meta.id, "a.txt");
    expect(a.hunks).toHaveLength(1);
    expect(a.hunks[0]!.header).toBe("@@ -1,3 +1,4 @@");
    expect(a.hunks[0]!.lines).toEqual([
      { kind: "context", old: 1, new: 1, text: "one" },
      { kind: "del", old: 2, text: "two" },
      { kind: "add", new: 2, text: "TWO" },
      { kind: "context", old: 3, new: 3, text: "three" },
      { kind: "add", new: 4, text: "four" },
    ]);
    // A new untracked file against nothing, a deleted one, a binary one without content.
    expect((await manager.changesDiff(meta.id, "new.txt")).hunks[0]!.lines).toEqual([
      { kind: "add", new: 1, text: "x" },
      { kind: "add", new: 2, text: "y" },
    ]);
    expect((await manager.changesDiff(meta.id, "sub/b.txt")).hunks[0]!.lines).toEqual([{ kind: "del", old: 1, text: "b" }]);
    expect(await manager.changesDiff(meta.id, "img.png")).toEqual({ path: "img.png", hunks: [], binary: true });
    // Paths only inside the work tree.
    for (const bad of ["../x", "/etc/passwd", ".git/config", "a/../b", ""]) {
      expect(await codeOf(manager.changesDiff(meta.id, bad))).toBe("invalid_message");
    }
  });

  test("«Отменить всё» takes the worktree back to its base: its commits, edits and new files go, ignored ones stay", async () => {
    const { manager } = setup();
    const meta = await settle(manager, (await manager.create({ cwd: repo, prompt: "work", model: "m" })).id);
    const wt = meta.worktree!;
    await writeFile(join(wt, "a.txt"), "changed\n");
    await commit(wt, "session work");
    await writeFile(join(wt, "sub", "b.txt"), "edited\n");
    await writeFile(join(wt, "new.txt"), "new\n");
    await writeFile(join(wt, "keep.log"), "ignored\n");

    const after = await manager.revertChanges(meta.id);
    expect(after.files).toEqual([]);
    expect(await readFile(join(wt, "a.txt"), "utf8")).toBe("one\ntwo\nthree\n");
    expect(await readFile(join(wt, "sub", "b.txt"), "utf8")).toBe("b\n");
    expect(existsSync(join(wt, "new.txt"))).toBe(false);
    expect(existsSync(join(wt, "keep.log"))).toBe(true);
    expect((await gitOk(wt, ["rev-parse", "HEAD"])).trim()).toBe(meta.base!.commit);
    // The project itself is untouched.
    expect(await readFile(join(repo, "a.txt"), "utf8")).toBe("one\ntwo\nthree\n");
  });

  test("a session from before protocol 7 (no base) is compared with the branch of its picked folder", async () => {
    const { manager } = setup();
    const meta = await settle(manager, (await manager.create({ cwd: repo, prompt: "work", model: "m" })).id);
    // As an old daemon saved it.
    delete (manager as unknown as { sessions: Map<string, { meta: SessionMeta }> }).sessions.get(meta.id)!.meta.base;
    await writeFile(join(meta.worktree!, "a.txt"), "x\n");
    await commit(meta.worktree!, "session work");
    const changes = await manager.changes(meta.id);
    expect(changes.baseLabel).toBe("main");
    expect(changes.files.map((f) => f.path)).toEqual(["a.txt"]);
  });

  test("a commit with a message takes every change; the view still compares with the base", async () => {
    const { manager } = setup();
    const meta = await settle(manager, (await manager.create({ cwd: repo, prompt: "work", model: "m" })).id);
    const wt = meta.worktree!;
    await writeFile(join(wt, "a.txt"), "changed\n");
    await writeFile(join(wt, "new.txt"), "new\n");
    const { commit: sha, changes } = await manager.commitChanges(meta.id, "  Change a and add new\n\nDetails  ");
    expect(sha).toBe((await gitOk(wt, ["rev-parse", "HEAD"])).trim());
    expect((await gitOk(wt, ["log", "-1", "--format=%B"])).trim()).toBe("Change a and add new\n\nDetails");
    expect((await gitOk(wt, ["status", "--porcelain"])).trim()).toBe("");
    expect(changes.files.map((f) => f.path)).toEqual(["a.txt", "new.txt"]);
    expect(await codeOf(manager.commitChanges(meta.id, "again"))).toBe("nothing_to_commit");
    expect(await codeOf(manager.commitChanges(meta.id, "  "))).toBe("commit_message_required");
  });
});

describe("a session in the folder itself", () => {
  test("lists the changes against HEAD and commits them on the folder's branch", async () => {
    const { manager } = setup();
    // Committed before: not a change.
    const meta = await settle(manager, (await manager.create({ cwd: join(repo, "sub"), prompt: "work", model: "m", inPlace: true })).id);
    await writeFile(join(repo, "a.txt"), "one\n");
    await writeFile(join(repo, "sub", "c.txt"), "c\n");
    const changes = await manager.changes(meta.id);
    expect(changes).toMatchObject({ root: repo, branch: "main", baseLabel: "HEAD", added: 1, deleted: 2 });
    expect(changes.files.map((f) => [f.path, f.status])).toEqual([
      ["a.txt", "modified"],
      ["sub/c.txt", "added"],
    ]);
    const { changes: after } = await manager.commitChanges(meta.id, "Local work");
    expect(after.files).toEqual([]);
    expect((await gitOk(repo, ["log", "-1", "--format=%s"])).trim()).toBe("Local work");
    expect((await gitOk(repo, ["rev-parse", "--abbrev-ref", "HEAD"])).trim()).toBe("main");
  });

  test("«Отменить всё» takes the folder back to HEAD", async () => {
    const { manager } = setup();
    const meta = await settle(manager, (await manager.create({ cwd: repo, prompt: "work", model: "m", inPlace: true })).id);
    await writeFile(join(repo, "a.txt"), "one\n");
    await gitOk(repo, ["add", "a.txt"]);
    await writeFile(join(repo, "new.txt"), "n\n");
    expect((await manager.revertChanges(meta.id)).files).toEqual([]);
    expect(await readFile(join(repo, "a.txt"), "utf8")).toBe("one\ntwo\nthree\n");
    expect(existsSync(join(repo, "new.txt"))).toBe(false);
  });

  test("git errors come as codes: a failing hook is git_failed, a folder outside git not_git_repo", async () => {
    const { manager } = setup();
    const meta = await settle(manager, (await manager.create({ cwd: repo, prompt: "work", model: "m", inPlace: true })).id);
    await writeFile(join(repo, ".git", "hooks", "pre-commit"), "#!/bin/sh\necho no >&2\nexit 1\n");
    await chmod(join(repo, ".git", "hooks", "pre-commit"), 0o755);
    await writeFile(join(repo, "a.txt"), "one\n");
    expect(await codeOf(manager.commitChanges(meta.id, "Try"))).toBe("git_failed");

    const plain = join(root, "plain");
    await mkdir(plain);
    const p = await settle(manager, (await manager.create({ cwd: plain, prompt: "work", model: "m", inPlace: true })).id);
    expect(await codeOf(manager.changes(p.id))).toBe("not_git_repo");
  });
});

describe("refusals", () => {
  test("a session without a folder has no changes: scratch_changes for every command", async () => {
    const { manager } = setup();
    const meta = await settle(manager, (await manager.create({ cwd: "", scratch: true, prompt: "hi", model: "m" })).id);
    for (const p of [manager.changes(meta.id), manager.changesDiff(meta.id, "a.txt"), manager.revertChanges(meta.id), manager.commitChanges(meta.id, "m"), manager.suggestCommitMessage(meta.id)]) {
      expect(await codeOf(p)).toBe("scratch_changes");
    }
  });

  test("revert and commit wait for no run: session_busy while the session works", async () => {
    const { llm, manager } = setup();
    const gate = deferred();
    llm.reply({ gate: gate.promise, text: ["ok"] });
    const meta = await manager.create({ cwd: repo, prompt: "work", model: "m" });
    await llm.waitForCall(1);
    await writeFile(join(meta.worktree!, "a.txt"), "x\n");
    expect(await codeOf(manager.revertChanges(meta.id))).toBe("session_busy");
    expect(await codeOf(manager.commitChanges(meta.id, "m"))).toBe("session_busy");
    // Reading is fine meanwhile.
    expect((await manager.changes(meta.id)).files).toHaveLength(1);
    gate.resolve();
    await settle(manager, meta.id);
    expect((await manager.revertChanges(meta.id)).files).toEqual([]);
  });
});

test("uncommitted: what a commit would take against HEAD, apart from the files against the base (PANEL-095)", async () => {
  const { manager } = setup();
  const meta = await settle(manager, (await manager.create({ cwd: repo, prompt: "work", model: "m" })).id);
  const wt = meta.worktree!;
  expect(await manager.changes(meta.id)).toMatchObject({ files: [], uncommitted: false });
  await writeFile(join(wt, "c.txt"), "c\n");
  expect(await manager.changes(meta.id)).toMatchObject({ uncommitted: true });
  await manager.commitChanges(meta.id, "add c");
  const committed = await manager.changes(meta.id);
  expect(committed.files.map((f) => f.path)).toEqual(["c.txt"]);
  expect(committed.uncommitted).toBe(false);
  // Deleted again: nothing against the base, a deletion to commit; an ignored file is no change.
  await unlink(join(wt, "c.txt"));
  await writeFile(join(wt, "x.log"), "noise\n");
  expect(await manager.changes(meta.id)).toMatchObject({ files: [], uncommitted: true });
});

describe("revert safety (codex round 1)", () => {
  test("a file ignored only now stays; a file the base tracks over an ignored one refuses; a new subfolder comes back", async () => {
    const { manager } = setup();
    await mkdir(join(repo, "pick"));
    const meta = await settle(manager, (await manager.create({ cwd: join(repo, "pick"), prompt: "work", model: "m" })).id);
    const wt = meta.worktree!;
    // The session ignores .env from now on; the base does not.
    await writeFile(join(wt, ".gitignore"), "*.log\n.env\n");
    await writeFile(join(wt, ".env"), "SECRET=1\n");
    await writeFile(join(meta.cwd, "x.txt"), "new\n");
    await manager.revertChanges(meta.id);
    expect(await readFile(join(wt, ".env"), "utf8")).toBe("SECRET=1\n");
    expect(existsSync(join(meta.cwd, "x.txt"))).toBe(false);
    expect(existsSync(meta.cwd)).toBe(true);

    // The session deleted a tracked file and an ignored one sits there now: the reset would overwrite it.
    await gitOk(wt, ["rm", "-q", "a.txt"]);
    await writeFile(join(wt, ".gitignore"), "*.log\na.txt\n");
    await commit(wt, "drop a");
    await writeFile(join(wt, "a.txt"), "mine\n");
    expect(await codeOf(manager.revertChanges(meta.id))).toBe("git_failed");
    expect(await readFile(join(wt, "a.txt"), "utf8")).toBe("mine\n");
  });

  test("a worktree switched to another branch is not rewound: branch_mismatch", async () => {
    const { manager } = setup();
    const meta = await settle(manager, (await manager.create({ cwd: repo, prompt: "work", model: "m" })).id);
    await gitOk(meta.worktree!, ["checkout", "-q", "-b", "other"]);
    await writeFile(join(meta.worktree!, "a.txt"), "x\n");
    await commit(meta.worktree!, "other work");
    expect(await codeOf(manager.revertChanges(meta.id))).toBe("branch_mismatch");
    expect(await readFile(join(meta.worktree!, "a.txt"), "utf8")).toBe("x\n");
  });

  test("an in-place session cannot revert while another one works in the same folder", async () => {
    const { llm, manager } = setup();
    const a = await settle(manager, (await manager.create({ cwd: repo, prompt: "a", model: "m", inPlace: true })).id);
    const gate = deferred();
    llm.reply({ gate: gate.promise, text: ["ok"] });
    const b = await manager.create({ cwd: join(repo, "sub"), prompt: "b", model: "m", inPlace: true });
    await llm.waitForCall(2);
    await writeFile(join(repo, "new.txt"), "n\n");
    expect(await codeOf(manager.revertChanges(a.id))).toBe("session_busy");
    gate.resolve();
    await settle(manager, b.id);
    expect((await manager.revertChanges(a.id)).files).toEqual([]);
  });
});

describe("revert safety (codex round 2)", () => {
  test("a file removed from the index but kept on disk comes back, not deleted; an ignored file under a tracked file's name refuses", async () => {
    const { manager } = setup();
    const meta = await settle(manager, (await manager.create({ cwd: repo, prompt: "work", model: "m", inPlace: true })).id);
    await gitOk(repo, ["rm", "-q", "--cached", "a.txt"]);
    expect((await manager.revertChanges(meta.id)).files).toEqual([]);
    expect(await readFile(join(repo, "a.txt"), "utf8")).toBe("one\ntwo\nthree\n");

    await rm(join(repo, "a.txt"));
    await mkdir(join(repo, "a.txt"));
    await writeFile(join(repo, "a.txt", "local.log"), "keep\n");
    expect(await codeOf(manager.revertChanges(meta.id))).toBe("git_failed");
    expect(await readFile(join(repo, "a.txt", "local.log"), "utf8")).toBe("keep\n");
  });

  test("an ignored file where the base tracks a folder refuses, in any case of its name (PANEL-095)", async () => {
    const { manager } = setup();
    const meta = await settle(manager, (await manager.create({ cwd: repo, prompt: "work", model: "m", inPlace: true })).id);
    const foldCase = (await gitOk(repo, ["config", "--bool", "core.ignorecase"]).catch(() => "")).trim() === "true";
    const name = foldCase ? "SUB" : "sub";
    await rm(join(repo, "sub"), { recursive: true });
    await writeFile(join(repo, ".gitignore"), `*.log\n${name}\n`);
    await writeFile(join(repo, name), "mine\n");
    expect(await codeOf(manager.revertChanges(meta.id))).toBe("git_failed");
    expect(await readFile(join(repo, name), "utf8")).toBe("mine\n");
  });

  test("a session in the folder of another session's worktree: neither reverts while the other works (PANEL-095)", async () => {
    const { llm, manager } = setup();
    const w = await settle(manager, (await manager.create({ cwd: repo, prompt: "w", model: "m" })).id);
    const gate = deferred();
    llm.reply({ gate: gate.promise, text: ["ok"] });
    const p = await manager.create({ cwd: w.worktree!, prompt: "p", model: "m", inPlace: true });
    await llm.waitForCall(2);
    await writeFile(join(w.worktree!, "new.txt"), "n\n");
    expect(await codeOf(manager.revertChanges(w.id))).toBe("session_busy");
    expect(await codeOf(manager.commitChanges(w.id, "m"))).toBe("session_busy");
    gate.resolve();
    await settle(manager, p.id);

    const gate2 = deferred();
    llm.reply({ gate: gate2.promise, text: ["ok"] });
    await manager.prompt(w.id, "more");
    await llm.waitForCall(3);
    expect(await codeOf(manager.revertChanges(p.id))).toBe("session_busy");
    gate2.resolve();
    await settle(manager, w.id);
    expect((await manager.revertChanges(p.id)).files).toEqual([]);
    expect(existsSync(join(w.worktree!, "new.txt"))).toBe(false);
  });

  test("a base branch rewound below the fork does not move the base before it", async () => {
    await writeFile(join(repo, "a.txt"), "second\n");
    await commit(repo, "second");
    const { manager } = setup();
    const meta = await settle(manager, (await manager.create({ cwd: repo, prompt: "work", model: "m" })).id);
    await gitOk(repo, ["reset", "-q", "--hard", "HEAD~1"]);
    expect((await manager.changes(meta.id)).files).toEqual([]);
  });
});

test("an in-place revert never moves the branch: a commit made after the changes were read refuses (PANEL-095)", async () => {
  const head = (await gitOk(repo, ["rev-parse", "HEAD"])).trim();
  await writeFile(join(repo, "a.txt"), "edited\n");
  const stale = { top: repo, base: head, baseLabel: "HEAD", branch: "main" };
  // Meanwhile, in the terminal: a commit.
  await writeFile(join(repo, "c.txt"), "c\n");
  await commit(repo, "user commit");
  const moved = (await gitOk(repo, ["rev-parse", "HEAD"])).trim();
  expect(await codeOf(revertAll(stale))).toBe("git_failed");
  expect((await gitOk(repo, ["rev-parse", "HEAD"])).trim()).toBe(moved);
  expect(await readFile(join(repo, "c.txt"), "utf8")).toBe("c\n");
  // Read again: the uncommitted edit goes, the branch stays.
  await writeFile(join(repo, "a.txt"), "edited again\n");
  await revertAll({ ...stale, base: moved });
  expect((await gitOk(repo, ["rev-parse", "HEAD"])).trim()).toBe(moved);
  // (the user's commit took the first edit: that is the branch's content now)
  expect(await readFile(join(repo, "a.txt"), "utf8")).toBe("edited\n");
});

test("«nothing to commit» leaves a version staged by hand in the index (review 2)", async () => {
  const { manager } = setup();
  const meta = await settle(manager, (await manager.create({ cwd: repo, prompt: "work", model: "m", inPlace: true })).id);
  await writeFile(join(repo, "a.txt"), "staged\n");
  await gitOk(repo, ["add", "a.txt"]);
  await writeFile(join(repo, "a.txt"), "one\ntwo\nthree\n");
  expect(await codeOf(manager.commitChanges(meta.id, "m"))).toBe("nothing_to_commit");
  expect(await gitOk(repo, ["show", ":a.txt"])).toBe("staged\n");
});

test("revert: refused when the checkout moved since the changes shown; a file ignored again by the base still goes (review 2)", async () => {
  const { manager } = setup();
  const meta = await settle(manager, (await manager.create({ cwd: repo, prompt: "work", model: "m", inPlace: true })).id);
  const shown = await manager.changes(meta.id);
  await writeFile(join(repo, "a.txt"), "x\n");
  await gitOk(repo, ["checkout", "-q", "-b", "other"]);
  expect(await codeOf(manager.revertChanges(meta.id, { base: shown.base, branch: shown.branch }))).toBe("git_failed");
  expect(await readFile(join(repo, "a.txt"), "utf8")).toBe("x\n");
  // The session dropped `*.log` from .gitignore and made a log: shown as added, gone after the revert.
  await writeFile(join(repo, ".gitignore"), "");
  await writeFile(join(repo, "debug.log"), "d\n");
  const now = await manager.changes(meta.id);
  expect(now.files.map((f) => f.path)).toContain("debug.log");
  await manager.revertChanges(meta.id, { base: now.base, branch: now.branch });
  expect(existsSync(join(repo, "debug.log"))).toBe(false);
});

describe("the suggested commit message", () => {
  test("a short request to the session's model without tools; the answer cleaned; empty on an error", async () => {
    const { llm, manager } = setup();
    const meta = await settle(manager, (await manager.create({ cwd: repo, prompt: "work", model: "m" })).id);
    await writeFile(join(meta.worktree!, "a.txt"), "one\nTWO\n");
    llm.reply({ text: ["```\n", "Update a.txt\n", "```"] });
    expect(await manager.suggestCommitMessage(meta.id)).toBe("Update a.txt");
    const call = llm.calls.at(-1)!;
    expect(call.tools ?? []).toEqual([]);
    expect(String(call.messages[0]!.content)).toContain("modified a.txt +1 -2");
    expect(String(call.messages[0]!.content)).toContain("+TWO");
    llm.reply({ error: "boom" });
    expect(await manager.suggestCommitMessage(meta.id)).toBe("");
  });

  test("no request without changes, and a timeout gives an empty message", async () => {
    const { llm, manager } = setup({ commitMessageTimeoutMs: 30 });
    const meta = await settle(manager, (await manager.create({ cwd: repo, prompt: "work", model: "m" })).id);
    const calls = llm.calls.length;
    expect(await manager.suggestCommitMessage(meta.id)).toBe("");
    expect(llm.calls.length).toBe(calls);
    await writeFile(join(meta.worktree!, "a.txt"), "x\n");
    llm.reply({ hang: true });
    expect(await manager.suggestCommitMessage(meta.id)).toBe("");
  });

  test("cleanCommitMessage drops thinking, fences, a label and quotes", () => {
    expect(cleanCommitMessage("<think>hmm</think>\nCommit message: \"Fix the parser\"")).toBe("Fix the parser");
    expect(cleanCommitMessage("   ")).toBe("");
  });
});

test("parseDiff: two hunks, no newline at the end, the length limit", () => {
  const text = ["diff --git a/f b/f", "--- a/f", "+++ b/f", "@@ -1 +1 @@", "-a", "\\ No newline at end of file", "+b", "@@ -10,2 +10,2 @@ fn", " c", "-d", "+e", ""].join("\n");
  const d = parseDiff("f", text);
  expect(d.hunks.map((h) => h.header)).toEqual(["@@ -1 +1 @@", "@@ -10,2 +10,2 @@ fn"]);
  expect(d.hunks[1]!.lines).toEqual([
    { kind: "context", old: 10, new: 10, text: "c" },
    { kind: "del", old: 11, text: "d" },
    { kind: "add", new: 11, text: "e" },
  ]);
  const long = ["@@ -1,0 +1,5000 @@", ...Array.from({ length: 5000 }, (_, i) => `+${i}`)].join("\n");
  const cut = parseDiff("g", long);
  expect(cut.truncated).toBe(true);
  expect(cut.hunks[0]!.lines).toHaveLength(4000);
});

test("over the wire: changes, changes.diff, a git error by code", async () => {
  const { manager } = setup();
  const meta = await settle(manager, (await manager.create({ cwd: repo, prompt: "work", model: "m" })).id);
  await writeFile(join(meta.worktree!, "a.txt"), "one\n");
  const server = startServer({
    manager,
    port: 0,
    probeModels: async () => ({ online: true, models: [{ id: "m", contextWindow: 4096 }] }),
    llmUrl: "http://llm.test/v1",
    token: TEST_TOKEN,
  });
  servers.push(server);
  const client = await TestClient.connect(server.url);
  clients.push(client);
  client.send({ t: "hello", token: TEST_TOKEN });
  await client.waitFor("init");
  client.send({ t: "changes", reqId: "c1", id: meta.id });
  const c = await client.waitFor("changes", (m) => m.reqId === "c1");
  expect(c.changes.files).toEqual([{ path: "a.txt", status: "modified", added: 0, deleted: 2 }]);
  client.send({ t: "changes.diff", reqId: "c2", id: meta.id, path: "a.txt" });
  expect((await client.waitFor("fileDiff", (m) => m.reqId === "c2")).diff.hunks[0]!.lines).toHaveLength(3);
  client.send({ t: "changes.commit", reqId: "c3", id: meta.id, message: "" });
  expect(await client.waitFor("error", (m) => m.reqId === "c3")).toMatchObject({ code: "commit_message_required" });
  client.send({ t: "changes.diff", reqId: "c4", id: meta.id, path: "../x" });
  expect(await client.waitFor("error", (m) => m.reqId === "c4")).toMatchObject({ code: "invalid_message" });
});
