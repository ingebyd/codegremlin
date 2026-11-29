// CHIP-112: a root session's worktree starts on a detached HEAD; its branch comes with its first change of files.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentTool } from "@mariozechner/pi-agent-core";
import { Type } from "typebox";
import { currentBranch, gitOk } from "./git.ts";
import { localModel } from "./models.ts";
import type { SessionMeta, SessionStatus } from "./protocol.ts";
import { type CreateSessionInput, SessionManager, type SessionManagerOptions, type SessionRecord } from "./sessions.ts";
import { SessionStore } from "./store.ts";
import { createFakeLlm } from "./testing/fake-llm.ts";
import { textResult } from "./tools/common.ts";
import { createEditTool, createWriteTool } from "./tools/index.ts";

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
  root = await realpath(await mkdtemp(join(tmpdir(), "gremlin-lazy-")));
  repo = join(root, "repo");
  worktrees = join(root, "home", "worktrees");
  await mkdir(repo);
  await gitOk(repo, ["init", "-q", "-b", "main"]);
  await writeFile(join(repo, "a.txt"), "base\n");
  await gitOk(repo, ["add", "-A"]);
  await gitOk(repo, ["commit", "-q", "-m", "initial"]);
});

afterEach(async () => {
  for (const m of managers.splice(0)) await m.shutdown();
  await rm(root, { recursive: true, force: true });
});

/** What the branch of a tool's folder was when the tool ran. */
const seen: { tool: string; branch: string | null }[] = [];

/** A tool that changes a file the way `bash` would: not `write` or `edit`. */
function shellTool(cwd: string): AgentTool<any> {
  return {
    name: "shell",
    label: "Shell",
    description: "Writes a file like a shell command",
    parameters: Type.Object({ path: Type.String(), content: Type.String() }),
    async execute(_id: string, params: unknown) {
      const { path, content } = params as { path: string; content: string };
      seen.push({ tool: "shell", branch: await currentBranch(cwd) });
      await writeFile(join(cwd, path), content);
      return textResult("done", {});
    },
  };
}

function watched(tool: AgentTool<any>, cwd: string): AgentTool<any> {
  return {
    ...tool,
    async execute(...args: Parameters<AgentTool<any>["execute"]>) {
      seen.push({ tool: tool.name, branch: await currentBranch(cwd) });
      return await tool.execute(...args);
    },
  };
}

function setup(opts: Partial<SessionManagerOptions> = {}) {
  seen.length = 0;
  const llm = createFakeLlm();
  const manager = new SessionManager({
    streamFn: llm.streamFn,
    modelFactory: (id) => localModel(id, 4096, "http://llm.test/v1"),
    worktreesDir: worktrees,
    toolsFactory: ({ cwd }) => [watched(createWriteTool({ cwd }), cwd), watched(createEditTool({ cwd }), cwd), shellTool(cwd)],
    ...opts,
  });
  managers.push(manager);
  const create = (input: Partial<CreateSessionInput> = {}) =>
    manager.create({ cwd: repo, prompt: "Fix the parser", model: "m", permissionMode: "bypass", ...input });
  return { llm, manager, create };
}

const FINAL: SessionStatus[] = ["done", "error", "stopped"];
async function settle(manager: SessionManager, id: string): Promise<SessionMeta> {
  for (let i = 0; i < 1000; i++) {
    const s = manager.get(id);
    if (s && FINAL.includes(s.status)) return s;
    await Bun.sleep(2);
  }
  throw new Error(`session ${id} did not settle: ${manager.get(id)?.status}`);
}

const agentBranches = async () => (await gitOk(repo, ["for-each-ref", "--format=%(refname:short)", "refs/heads/agent/"])).trim();

describe("lazy session branch (CHIP-112)", () => {
  test("a session that changes no file has no branch, also after a restart", async () => {
    const store = new SessionStore<SessionRecord>(join(root, "home", "sessions"));
    const first = setup({ store });
    const meta = await first.create();
    expect(meta.branch).toBeNull();
    expect(meta.base?.commit).toBe((await gitOk(repo, ["rev-parse", "HEAD"])).trim());
    await settle(first.manager, meta.id);
    expect(first.manager.get(meta.id)?.branch).toBeNull();
    expect(await currentBranch(meta.cwd)).toBeNull();
    expect(await agentBranches()).toBe("");
    expect(await first.manager.branchStatus(meta.id)).toMatchObject({ branch: null, branchExists: false });
    await first.manager.shutdown();

    const second = setup({ store });
    const [restored] = await second.manager.restore();
    expect(restored).toMatchObject({ id: meta.id, branch: null, isolation: "worktree" });
    // After the restart its first change still makes the branch.
    second.llm.reply({ toolCalls: [{ name: "write", args: { path: "n.txt", content: "n\n" } }] }, { text: ["ok"] });
    second.manager.prompt(meta.id, "write");
    await settle(second.manager, meta.id);
    expect(second.manager.get(meta.id)?.branch).toBe("agent/fix-the-parser");
    await second.manager.shutdown();

    const third = setup({ store });
    const [again] = await third.manager.restore();
    expect(again).toMatchObject({ id: meta.id, branch: "agent/fix-the-parser" });
  });

  test("write and edit make the branch before the file changes", async () => {
    const { llm, manager, create } = setup();
    const events: SessionMeta[] = [];
    manager.subscribe((e) => {
      if (e.t === "session") events.push(e.session);
    });
    llm.reply(
      { toolCalls: [{ name: "edit", args: { path: "a.txt", old: "base", new: "edited" } }] },
      { toolCalls: [{ name: "write", args: { path: "b.txt", content: "b\n" } }] },
      { text: ["done"] },
    );
    const meta = await create({ title: "Edit things" });
    const done = await settle(manager, meta.id);
    expect(done.branch).toBe("agent/edit-things");
    expect(seen).toEqual([
      { tool: "edit", branch: "agent/edit-things" },
      { tool: "write", branch: "agent/edit-things" },
    ]);
    expect(await currentBranch(meta.cwd)).toBe("agent/edit-things");
    // Clients heard about it with the session's event.
    expect(events.some((m) => m.id === meta.id && m.branch === "agent/edit-things")).toBe(true);
    expect(await readFile(join(meta.cwd, "a.txt"), "utf8")).toBe("edited\n");
  });

  test("a file changed another way (bash) makes the branch at the end of the turn", async () => {
    const { llm, manager, create } = setup();
    llm.reply({ toolCalls: [{ name: "shell", args: { path: "s.txt", content: "s\n" } }] }, { text: ["done"] });
    const meta = await create();
    const done = await settle(manager, meta.id);
    // No branch while the command ran; one once the turn ended with the change.
    expect(seen).toEqual([{ tool: "shell", branch: null }]);
    expect(done.branch).toBe("agent/fix-the-parser");
    expect(await currentBranch(meta.cwd)).toBe("agent/fix-the-parser");
  });

  test("changes, revert and commit work without a branch; a commit makes it first", async () => {
    const { manager, create } = setup();
    const meta = await settle(manager, (await create()).id);
    await writeFile(join(meta.cwd, "a.txt"), "changed\n");
    await writeFile(join(meta.cwd, "new.txt"), "new\n");
    const changes = await manager.changes(meta.id);
    expect(changes.files.map((f) => f.path).sort()).toEqual(["a.txt", "new.txt"]);
    expect(changes.branch).toBeNull();

    const after = await manager.revertChanges(meta.id, { base: changes.base, branch: changes.branch });
    expect(after.files).toEqual([]);
    expect(await readFile(join(meta.cwd, "a.txt"), "utf8")).toBe("base\n");
    expect(manager.get(meta.id)?.branch).toBeNull();

    await writeFile(join(meta.cwd, "a.txt"), "commit me\n");
    const { commit, changes: committed } = await manager.commitChanges(meta.id, "Change a");
    expect(manager.get(meta.id)?.branch).toBe("agent/fix-the-parser");
    expect((await gitOk(repo, ["rev-parse", "refs/heads/agent/fix-the-parser"])).trim()).toBe(commit);
    // The commit stays in the session's changes against its base.
    expect(committed.files.map((f) => f.path)).toEqual(["a.txt"]);
  });

  test("a branch someone checked out in a session without its own is never taken as the session's", async () => {
    const { llm, manager, create } = setup();
    const meta = await settle(manager, (await create()).id);
    await gitOk(meta.cwd, ["checkout", "-q", "-b", "mine"]);
    // A turn that changes nothing keeps the session without a branch.
    manager.prompt(meta.id, "look");
    expect((await settle(manager, meta.id)).branch).toBeNull();
    await writeFile(join(meta.cwd, "a.txt"), "x\n");
    await expect(manager.revertChanges(meta.id)).rejects.toMatchObject({ code: "branch_mismatch" });
    expect(await readFile(join(meta.cwd, "a.txt"), "utf8")).toBe("x\n");
    // Its first write makes a branch of its own; `mine` stays as it was.
    llm.reply({ toolCalls: [{ name: "write", args: { path: "w.txt", content: "w\n" } }] }, { text: ["ok"] });
    manager.prompt(meta.id, "write");
    expect((await settle(manager, meta.id)).branch).toBe("agent/fix-the-parser");
    expect(await agentBranches()).toBe("agent/fix-the-parser");
  });

  test("commits on the detached HEAD get a branch: at the turn's end, and when the session is deleted", async () => {
    const { manager, create } = setup();
    const a = await settle(manager, (await create({ title: "Alpha" })).id);
    await writeFile(join(a.cwd, "c.txt"), "c\n");
    await gitOk(a.cwd, ["add", "-A"]);
    await gitOk(a.cwd, ["commit", "-q", "-m", "detached"]);
    const tip = (await gitOk(a.cwd, ["rev-parse", "HEAD"])).trim();
    await manager.delete(a.id);
    expect((await gitOk(repo, ["rev-parse", "refs/heads/agent/alpha"])).trim()).toBe(tip);

    // Someone checks out another branch with its own commits: a turn that changes nothing makes no branch.
    const b = await settle(manager, (await create({ title: "Beta" })).id);
    await gitOk(repo, ["commit", "-q", "--allow-empty", "-m", "main moves"]);
    await gitOk(repo, ["branch", "side"]);
    await gitOk(b.cwd, ["checkout", "-q", "side"]);
    manager.prompt(b.id, "look");
    expect((await settle(manager, b.id)).branch).toBeNull();
    expect(await agentBranches()).toBe("agent/alpha");
  });

  test("branchStatus of a session without its branch tells about its worktree's changes", async () => {
    const { manager, create } = setup();
    const meta = await settle(manager, (await create()).id);
    await writeFile(join(meta.cwd, "draft.txt"), "d\n");
    expect(await manager.branchStatus(meta.id)).toEqual({
      branch: null,
      branchExists: false,
      unmergedCommits: 0,
      worktree: meta.worktree!,
      worktreeExists: true,
      dirty: true,
      ignored: false,
    });
  });

  test("a worktree replaced by a link gets no branch: the write is refused", async () => {
    const { llm, manager, create } = setup();
    const meta = await settle(manager, (await create()).id);
    const other = join(root, "other");
    await gitOk(repo, ["worktree", "add", "-q", "--detach", other, "HEAD"]);
    await rm(meta.worktree!, { recursive: true, force: true });
    await symlink(other, meta.worktree!);
    llm.reply({ toolCalls: [{ name: "write", args: { path: "w.txt", content: "w\n" } }] }, { text: ["ok"] });
    manager.prompt(meta.id, "write");
    expect((await settle(manager, meta.id)).branch).toBeNull();
    expect(seen).toEqual([]);
    expect(await currentBranch(other)).toBeNull();
    expect(await agentBranches()).toBe("");
  });

  test("chips get their branch at once; a merge into a parent without one makes the parent's first", async () => {
    const { manager, create } = setup();
    const parent = await settle(manager, (await create({ title: "Parent" })).id);
    const chip = await manager.create({ cwd: "", parentId: parent.id, prompt: "chip", model: "m", title: "Chip" });
    expect(chip.branch).toBe("agent/chip");
    expect(await currentBranch(chip.cwd)).toBe("agent/chip");
    await settle(manager, chip.id);
    await writeFile(join(chip.cwd, "c.txt"), "c\n");
    await gitOk(chip.cwd, ["add", "-A"]);
    await gitOk(chip.cwd, ["commit", "-q", "-m", "chip"]);
    const result = await manager.merge(chip.id);
    expect(result).toMatchObject({ branch: "agent/chip", into: "agent/parent", upToDate: false });
    expect(manager.get(parent.id)?.branch).toBe("agent/parent");
  });

  test("an in-place session stays on the folder's branch; a session from before CHIP-112 keeps its branch", async () => {
    const { manager, create } = setup();
    const inPlace = await settle(manager, (await create({ inPlace: true })).id);
    expect(inPlace).toMatchObject({ isolation: "in-place", branch: null, cwd: repo });

    // An older session: its worktree was made on its branch at once.
    const store = new SessionStore<SessionRecord>(join(root, "home", "sessions"));
    const wt = join(worktrees, "repo", "old");
    await gitOk(repo, ["worktree", "add", "-q", "-b", "agent/old", wt, "HEAD"]);
    const now = Date.now();
    await store.save({
      id: "old",
      parentId: null,
      title: "old",
      repoRoot: repo,
      cwd: wt,
      worktree: wt,
      branch: "agent/old",
      isolation: "worktree",
      model: { connectionId: "local", modelId: "m" },
      permissionMode: "bypass",
      status: "done",
      recap: "",
      createdAt: now,
      updatedAt: now,
      messages: [{ role: "user", content: "hi", timestamp: now }],
    });
    const second = setup({ store });
    await second.manager.restore();
    second.llm.reply({ toolCalls: [{ name: "write", args: { path: "o.txt", content: "o\n" } }] }, { text: ["ok"] });
    second.manager.prompt("old", "write");
    expect((await settle(second.manager, "old")).branch).toBe("agent/old");
    expect(await agentBranches()).toBe("agent/old");
  });
});
