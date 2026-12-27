// A folder without git commits runs in place; a repository git cannot read is refused, never run unisolated.
import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitOk } from "./git.ts";
import { localModel } from "./models.ts";
import { renderPrompt, loadPromptTemplate } from "./prompts/index.ts";
import { SessionManager } from "./sessions.ts";
import { createFakeLlm } from "./testing/fake-llm.ts";

test("a repository git cannot read is refused, never a session in the folder", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "gremlin-no-git-")));
  const manager = new SessionManager({
    streamFn: createFakeLlm().streamFn,
    modelFactory: (id) => localModel(id, 4096, "http://llm.test/v1"),
    worktreesDir: join(root, "worktrees"),
  });
  const create = (cwd: string) => manager.create({ cwd, prompt: "hi", model: "m" });
  try {
    // A `.git` that leads nowhere.
    const broken = join(root, "broken");
    await mkdir(join(broken, "sub"), { recursive: true });
    await writeFile(join(broken, ".git"), "gitdir: /nowhere\n");
    await expect(create(broken)).rejects.toMatchObject({ code: "git_failed" });
    await expect(create(join(broken, "sub"))).rejects.toMatchObject({ code: "git_failed" });
    // A branch that names no commit git can read is not an unborn one.
    const damaged = join(root, "damaged");
    await mkdir(damaged);
    await gitOk(damaged, ["init", "-q", "-b", "main"]);
    await writeFile(join(damaged, ".git", "refs", "heads", "main"), "not a commit\n");
    await expect(create(damaged)).rejects.toMatchObject({ code: "no_commits" });
    // A bare repository has no working copy to run in.
    const bare = join(root, "bare.git");
    await gitOk(root, ["init", "-q", "--bare", bare]);
    await expect(create(bare)).rejects.toMatchObject({ code: "git_failed" });
    // An orphan branch in a repository with history is not a repository without commits.
    const orphan = join(root, "orphan");
    await mkdir(orphan);
    await gitOk(orphan, ["init", "-q", "-b", "main"]);
    await gitOk(orphan, ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", "commit", "-q", "--allow-empty", "-m", "one"]);
    await gitOk(orphan, ["switch", "-q", "--orphan", "new"]);
    await expect(create(orphan)).rejects.toMatchObject({ code: "no_commits" });
    expect(manager.list()).toEqual([]);
  } finally {
    await manager.shutdown();
    await rm(root, { recursive: true, force: true });
  }
});

test("a chip without its own worktree is not told to commit in its branch", () => {
  const own = renderPrompt(loadPromptTemplate(), { cwd: "/p", isChip: true });
  const shared = renderPrompt(loadPromptTemplate(), { cwd: "/p", isChip: true, shared: true });
  expect(own).toContain("commit your work there");
  expect(shared).not.toContain("commit your work there");
  expect(shared).toContain("do not commit");
  expect(own + shared).not.toContain("{{");
});
