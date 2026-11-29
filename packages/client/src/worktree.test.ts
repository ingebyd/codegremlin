// DaemonClient's worktree commands against a real daemon on a temporary git repository (CHIP-022).
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gitOk } from "@code-gremlin/daemon/src/git.ts";
import { CommandError, DaemonClient } from "./client.ts";
import type { ClientState } from "./types.ts";
import { TEST_TOKEN, makeHome, startDaemon, waitFor, type TestDaemon, type TestHome } from "./testing/daemon.ts";

const GIT_ENV: Record<string, string> = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.invalid",
};
const saved: Record<string, string | undefined> = {};
beforeAll(() => {
  for (const [k, v] of Object.entries(GIT_ENV)) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
});
afterAll(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

let home: TestHome;
let repo: string;
let d: TestDaemon;
let c: DaemonClient;

beforeEach(async () => {
  home = await makeHome();
  repo = await realpath(home.project);
  await gitOk(repo, ["init", "-q", "-b", "main"]);
  await writeFile(join(repo, "a.txt"), "a\n");
  await gitOk(repo, ["add", "-A"]);
  await gitOk(repo, ["commit", "-q", "-m", "initial"]);
  d = await startDaemon(home);
  c = new DaemonClient({ port: d.port, token: TEST_TOKEN, backoff: { initialMs: 20, maxMs: 200 } });
  c.start();
  await waitFor(c, (s) => s.connection.status === "connected", "connected");
});

afterEach(async () => {
  c.stop();
  await d.stop();
  await home.dispose();
});

const done = (id: string) => (s: ClientState) => s.sessions.find((x) => x.id === id)?.status === "done";

async function rejection(p: Promise<unknown>): Promise<CommandError> {
  try {
    await p;
  } catch (err) {
    if (err instanceof CommandError) return err;
    throw err;
  }
  throw new Error("expected a rejection");
}

describe("worktree commands", () => {
  test("create in a worktree by default or in place; not_git_repo and gitInit", async () => {
    const id = await c.create({ cwd: repo, prompt: "Worktree task" });
    const s = (await waitFor(c, done(id))).sessions.find((x) => x.id === id)!;
    // No branch before its first change of files (CHIP-112).
    expect(s).toMatchObject({ isolation: "worktree", branch: null, repoRoot: repo });
    expect(s.worktree).toBe(join(home.home, "worktrees", "project", id));
    expect(existsSync(join(s.cwd, "a.txt"))).toBe(true);

    expect(s.chipModel).toBeUndefined();

    const inPlace = await c.create({ cwd: repo, prompt: "here", inPlace: true, chipModel: "fast-moe" });
    expect(c.getState().sessions.find((x) => x.id === inPlace)).toMatchObject({
      isolation: "in-place",
      cwd: repo,
      branch: null,
      chipModel: { modelId: "fast-moe" },
    });

    const plain = join(home.home, "plain");
    await mkdir(plain, { recursive: true });
    const err = await rejection(c.create({ cwd: plain, prompt: "x" }));
    expect(err.command).toBe("create");
    expect(err.error).toEqual({ code: "not_git_repo", params: { path: plain } });
    expect(await c.gitInit(plain)).toMatchObject({ cwd: plain, commit: expect.stringMatching(/^[0-9a-f]{40}$/) });
    expect(existsSync(join(plain, ".git"))).toBe(true);
    const again = await rejection(c.gitInit(plain));
    expect(again.command).toBe("gitInit");
    expect(again.error).toEqual({ code: "already_git_repo", params: { path: await realpath(plain) } });
  });

  test("branchStatus, merge and delete with flags", async () => {
    const parentId = await c.create({ cwd: repo, prompt: "parent" });
    await waitFor(c, done(parentId));
    const chip = await d.manager.create({ cwd: "", parentId, prompt: "chip", model: "fake-model" });
    await waitFor(c, done(chip.id));
    // The chip's report wakes the parent (CHIP-023): merge only once it is idle again.
    await waitFor(
      c,
      (st) => done(parentId)(st) && d.manager.snapshot(parentId).some((m) => m.role === "user" && m.origin?.kind === "taskReport"),
      "parent read the report",
    );
    await writeFile(join(chip.cwd, "chip.txt"), "x");
    await gitOk(chip.cwd, ["add", "-A"]);
    await gitOk(chip.cwd, ["commit", "-q", "-m", "chip"]);

    expect(await c.branchStatus(chip.id)).toMatchObject({ branch: "agent/chip", unmergedCommits: 1, dirty: false });
    // For the delete of the whole set (CHIP-030): the chip's commit counts for the set as well.
    const set = await c.branchStatusWithChips(parentId);
    // The parent changed no file yet: no branch of its own (CHIP-112); the merge below makes it.
    expect(set.status).toMatchObject({ branch: null, unmergedCommits: 0 });
    expect(set.chips).toEqual([{ id: chip.id, status: expect.objectContaining({ branch: "agent/chip", unmergedCommits: 1 }) }]);
    expect(set.unmergedCommits).toBe(1);
    // A daemon that ignores `withChips` (older than CHIP-030) is no check of the set.
    const real = d.manager.branchStatusWithChips.bind(d.manager);
    d.manager.branchStatusWithChips = (async (id: string) => ({ status: (await real(id)).status })) as never;
    expect((await rejection(c.branchStatusWithChips(parentId))).error).toMatchObject({ code: "internal" });
    d.manager.branchStatusWithChips = real;
    const merged = await c.merge(chip.id);
    expect(merged).toMatchObject({ branch: "agent/chip", into: "agent/parent", upToDate: false });
    expect((await rejection(c.merge(parentId))).error).toEqual({ code: "not_a_chip", params: { id: parentId } });

    await c.delete(chip.id, { removeBranch: true });
    expect(existsSync(chip.worktree!)).toBe(false);
    expect(await gitOk(repo, ["branch", "--list", "agent/chip"])).toBe("");
    const parent = c.getState().sessions.find((x) => x.id === parentId)!;
    await c.delete(parentId, { removeWorktree: false });
    expect(existsSync(parent.worktree!)).toBe(true);
  });
});

describe("chips (CHIP-023)", () => {
  test("a stopped chip resumes; the parent's transcript shows the reports; deleting the parent takes its chips", async () => {
    const parentId = await c.create({ cwd: repo, prompt: "parent" });
    await waitFor(c, done(parentId));
    await c.open(parentId);
    d.llm.reply({ hang: true });
    const chip = await d.manager.startTask(parentId, { title: "Chip", brief: "do the chip" });
    await waitFor(c, (s) => s.sessions.find((x) => x.id === chip.id)?.status === "running", "chip runs");
    expect(c.getState().sessions.find((x) => x.id === chip.id)).toMatchObject({ parentId, title: "Chip", branch: "agent/chip" });

    // Not stopped: refused.
    c.resume(chip.id);
    const refused = await waitFor(c, (s) => s.errors.length === 1, "resume refused");
    expect(refused.errors[0]).toMatchObject({
      command: "resume",
      sessionId: chip.id,
      error: { code: "not_resumable", params: { id: chip.id, status: "running" } },
    });

    c.abort(chip.id);
    await waitFor(c, (s) => s.sessions.find((x) => x.id === chip.id)?.status === "stopped", "chip stopped");
    const reportOf = (st: ClientState) =>
      st.transcript?.messages.filter((m) => m.role === "user" && m.origin?.kind === "taskReport") ?? [];
    await waitFor(c, (s) => reportOf(s).length === 1 && done(parentId)(s), "stopped report in the parent");
    expect(reportOf(c.getState())[0]).toMatchObject({ origin: { kind: "taskReport", taskId: chip.id, status: "stopped" } });

    c.resume(chip.id);
    await waitFor(c, (s) => reportOf(s).length === 2 && done(parentId)(s) && done(chip.id)(s), "resumed chip reported");
    expect(reportOf(c.getState())[1]).toMatchObject({ origin: { status: "done", branch: "agent/chip" } });

    expect((await rejection(c.delete(parentId))).error).toEqual({ code: "has_chips", params: { id: parentId, count: 1 } });
    // The dialog named no chips (CHIP-028): a set that differs is refused, nothing goes.
    expect((await rejection(c.delete(parentId, { withChips: true, chipIds: [] }))).error).toEqual({ code: "has_chips", params: { id: parentId, count: 1 } });
    await c.delete(parentId, { removeBranch: true, withChips: true, chipIds: [chip.id] });
    expect(c.getState().sessions.map((x) => x.id)).toEqual([]);
    expect(existsSync(chip.worktree!)).toBe(false);
  });
});

describe("startChip (POLISH-080)", () => {
  test("a chip started by hand: named by the session's model, in sessions when it resolves, its report reaches the parent", async () => {
    d.llm.reply({ text: ["Parent here."] });
    const parentId = await c.create({ cwd: repo, prompt: "parent" });
    await waitFor(c, done(parentId));
    // The title request, then the chip's turn, then the parent reads the report.
    d.llm.reply({ text: ["Fix the cache"] }, { text: ["Fixed it."] }, { text: ["Noted."] });
    const chipId = await c.startChip(parentId, "the cache is rebuilt", "fix it");
    expect(c.getState().sessions.find((x) => x.id === chipId)).toMatchObject({ parentId, title: "Fix the cache", branch: "agent/fix-the-cache", isolation: "worktree" });
    await waitFor(c, done(chipId));
    await waitFor(
      c,
      (st) => done(parentId)(st) && d.manager.snapshot(parentId).some((m) => m.role === "user" && m.origin?.kind === "taskReport" && m.origin.taskId === chipId),
      "parent read the report",
    );
    expect(d.manager.snapshot(chipId)[0]).toMatchObject({ role: "user", text: "> the cache is rebuilt\n\nfix it" });
  });

  test("errors reject with the daemon's code and params: not_git_repo, nested_chip, chip_limit", async () => {
    const plain = join(home.home, "plain");
    await mkdir(plain, { recursive: true });
    const inPlace = await c.create({ cwd: plain, prompt: "here", inPlace: true });
    await waitFor(c, done(inPlace));
    const err = await rejection(c.startChip(inPlace, "q", "t"));
    expect(err.command).toBe("startChip");
    expect(err.error).toEqual({ code: "not_git_repo", params: { path: plain } });

    // One run at a time on the connection (a daemon of its own for that): the first chip hangs in its run, the others wait in the queue.
    // The replies go in request order: a title, the first chip's turn, then the other titles.
    c.stop();
    await d.stop();
    d = await startDaemon(home, 0, undefined, { maxConcurrent: 1 });
    c = new DaemonClient({ port: d.port, token: TEST_TOKEN, backoff: { initialMs: 20, maxMs: 200 } });
    c.start();
    await waitFor(c, (s) => s.connection.status === "connected", "connected");
    const parentId = await c.create({ cwd: repo, prompt: "parent" });
    await waitFor(c, done(parentId));
    d.llm.reply({ text: ["Chip 0"] }, { hang: true }, { text: ["Chip 1"] }, { text: ["Chip 2"] }, { text: ["Chip 3"] });
    const ids: string[] = [];
    for (let i = 0; i < 4; i++) ids.push(await c.startChip(parentId, `quote ${i}`, ""));
    expect((await rejection(c.startChip(ids[0]!, "q", ""))).error).toEqual({ code: "nested_chip", params: { id: ids[0]! } });
    expect((await rejection(c.startChip(parentId, "q", ""))).error).toEqual({ code: "chip_limit", params: { id: parentId, active: 4, max: 4 } });
    expect(ids.map((id) => c.getState().sessions.find((x) => x.id === id)?.title)).toEqual(["Chip 0", "Chip 1", "Chip 2", "Chip 3"]);
    for (const id of ids) c.abort(id);
  });
});

describe("changes commands (PANEL-093)", () => {
  test("changes, fileDiff, commitChanges and revertChanges; errors by code", async () => {
    const id = await c.create({ cwd: repo, prompt: "Change things" });
    const s = (await waitFor(c, done(id))).sessions.find((x) => x.id === id)!;
    await writeFile(join(s.cwd, "a.txt"), "b\n");
    await writeFile(join(s.cwd, "n.txt"), "n\n");
    const changes = await c.changes(id);
    expect(changes).toMatchObject({ baseLabel: "main", added: 2, deleted: 1 });
    expect(changes.files.map((f) => f.path)).toEqual(["a.txt", "n.txt"]);
    const diff = await c.fileDiff(id, "a.txt");
    expect(diff.hunks[0]!.lines.map((l) => l.kind)).toEqual(["del", "add"]);
    expect((await c.suggestCommitMessage(id)).length).toBeGreaterThan(0);
    const committed = await c.commitChanges(id, "Change a");
    expect(committed.commit).toMatch(/^[0-9a-f]{40}$/);
    const nothing = await rejection(c.commitChanges(id, "again"));
    expect(nothing.command).toBe("changes.commit");
    expect(nothing.error.code).toBe("nothing_to_commit");
    expect((await c.revertChanges(id)).files).toEqual([]);
    expect(existsSync(join(s.cwd, "n.txt"))).toBe(false);
  });
});

