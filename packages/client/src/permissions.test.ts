// DaemonClient's permission commands and state against a real daemon (CONN-037).
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { readFile, realpath, writeFile } from "node:fs/promises";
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

const session = (s: ClientState, id: string) => s.sessions.find((x) => x.id === id);

async function rejection(p: Promise<unknown>): Promise<CommandError> {
  try {
    await p;
  } catch (err) {
    if (err instanceof CommandError) return err;
    throw err;
  }
  throw new Error("resolved");
}

test("rules arrive with init and stay current; rule commands resolve with the new rules", async () => {
  expect(c.getState().permissionRules?.auto.deny).toContain("rm -rf");
  const rules = await c.getPermissionRules();
  expect(rules.defaultMode).toBe("auto");
  const added = await c.addAutoRule("allow", "node scripts/gen.js");
  expect(added.auto.allow).toContain("node scripts/gen.js");
  expect(c.getState().permissionRules?.auto.allow).toContain("node scripts/gen.js");
  expect((await c.removeAutoRule("allow", "node scripts/gen.js")).auto.allow).not.toContain("node scripts/gen.js");
  await c.addAutoRule("deny", "make deploy");
  const reset = await c.resetAutoRules("deny");
  expect(reset.auto.deny).toEqual(reset.auto.defaults!.deny);
  expect((await rejection(c.addAutoRule("deny", "a | b"))).error.code).toBe("invalid_rule");
  expect((await rejection(c.removeAutoRule("deny", "nope"))).error.code).toBe("unknown_rule");
  expect((await c.setDefaultPermissionMode("ask")).defaultMode).toBe("ask");
  // A change made elsewhere (another client, «Всегда») reaches the state too.
  await d.manager.permissions.addProjectRules(repo, [{ kind: "edit" }]);
  const state = await waitFor(c, (s) => s.permissionRules?.projects.length === 1, "project rule");
  const rule = state.permissionRules!.projects[0]!.rules[0]!;
  expect((await c.removeProjectRule(repo, rule.id)).projects).toEqual([]);
});

test("a session waits with its request; permissionReply and setPermissionMode", async () => {
  d.llm.reply(
    { toolCalls: [{ name: "write", args: { path: "b.txt", content: "b" } }] },
    { toolCalls: [{ name: "bash", args: { command: "node x.js" } }] },
    { text: ["done"] },
  );
  const id = await c.create({ cwd: repo, prompt: "go", permissionMode: "ask" });
  const first = await waitFor(c, (s) => !!session(s, id)?.permissionRequest, "request");
  const req = session(first, id)!.permissionRequest!;
  expect(session(first, id)!.status).toBe("waiting");
  expect(req).toMatchObject({ tool: "write", dangerous: false, alwaysRules: [{ kind: "edit" }] });

  expect(await c.permissionReply(id, req.id, "always")).toBe("always");
  const second = await waitFor(c, (s) => !!session(s, id)?.permissionRequest && session(s, id)!.permissionRequest!.id !== req.id, "second request");
  const req2 = session(second, id)!.permissionRequest!;
  expect(req2.tool).toBe("bash");
  // The «Всегда» rule is in the rules and on disk under the project.
  expect(c.getState().permissionRules?.projects[0]?.project).toBe(repo);
  expect(await readFile(join(session(second, id)!.cwd, "b.txt"), "utf8")).toBe("b");

  // An answer to the old request: gone.
  expect((await rejection(c.permissionReply(id, req.id, "once"))).error.code).toBe("permission_request_gone");

  await c.setPermissionMode(id, "bypass");
  const done = await waitFor(c, (s) => session(s, id)?.status === "done", "done");
  expect(session(done, id)!.permissionMode).toBe("bypass");
  expect(session(done, id)!.permissionRequest).toBeUndefined();

  expect((await rejection(c.setPermissionMode(id, "nope" as "ask"))).error.code).toBe("invalid_permission_mode");
});

test("deny refuses the call; a stop drops the request", async () => {
  d.llm.reply({ toolCalls: [{ name: "bash", args: { command: "git push" } }] }, { text: ["ok"] }, { toolCalls: [{ name: "bash", args: { command: "node y.js" } }] });
  const id = await c.create({ cwd: repo, prompt: "push", permissionMode: "auto" });
  const s1 = await waitFor(c, (s) => !!session(s, id)?.permissionRequest, "request");
  const req = session(s1, id)!.permissionRequest!;
  expect(req.dangerous).toBe(true);
  expect(req.alwaysRules).toBeUndefined();
  expect((await rejection(c.permissionReply(id, req.id, "always"))).error.code).toBe("always_not_offered");
  expect(await c.permissionReply(id, req.id, "deny")).toBe("deny");
  await waitFor(c, (s) => session(s, id)?.status === "done", "done");

  c.prompt(id, "again");
  const s2 = await waitFor(c, (s) => !!session(s, id)?.permissionRequest, "request 2");
  const req2 = session(s2, id)!.permissionRequest!;
  c.abort(id);
  const stopped = await waitFor(c, (s) => session(s, id)?.status === "stopped", "stopped");
  expect(session(stopped, id)!.permissionRequest).toBeUndefined();
  expect((await rejection(c.permissionReply(id, req2.id, "once"))).error.code).toBe("permission_request_gone");
});
