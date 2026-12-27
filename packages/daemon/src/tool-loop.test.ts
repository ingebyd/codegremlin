// Identical tool calls in a row all run: polling tools (a game's `wol_wait`) are called with the same
// arguments again and again. A fake LLM (`streamFn`), no real model.
import { expect, test } from "bun:test";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitOk } from "./git.ts";
import { localModel } from "./models.ts";
import { SessionManager } from "./sessions.ts";
import { createFakeLlm } from "./testing/fake-llm.ts";
import { createTools } from "./tools/index.ts";

test("the same call many times in a row runs every time and the turn goes on", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "gremlin-repeats-")));
  const llm = createFakeLlm();
  const manager = new SessionManager({
    streamFn: llm.streamFn,
    modelFactory: (id) => localModel(id, 4096, "http://llm.test/v1"),
    toolGroups: {},
    toolsFactory: createTools,
    worktreesDir: join(root, "worktrees"),
  });
  try {
    await gitOk(root, ["init", "-q", "-b", "main"]);
    await gitOk(root, ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", "commit", "-q", "--allow-empty", "-m", "initial"]);
    const call = { name: "bash", args: { command: "echo x >> n.txt" } };
    llm.reply(...Array.from({ length: 8 }, () => ({ toolCalls: [call] })), { text: ["done"] });
    const s = await manager.create({ cwd: root, prompt: "wait for the move", model: "m", permissionMode: "bypass" });
    for (let i = 0; i < 1500 && !["done", "error", "stopped"].includes(manager.get(s.id)!.status); i++) await Bun.sleep(2);
    const done = manager.get(s.id)!;
    expect(done.status).toBe("done");
    expect(done.error).toBeUndefined();
    expect(await readFile(join(done.cwd, "n.txt"), "utf8")).toBe("x\n".repeat(8));
  } finally {
    await manager.shutdown();
    await rm(root, { recursive: true, force: true });
  }
});
