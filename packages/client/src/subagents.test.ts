// DaemonClient and background subagents against a real daemon (CHIP-217): the session's `subagents`, a subagent's
// permission card in its session, no session of its own.
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gitOk } from "@code-gremlin/daemon/src/git.ts";
import { DaemonClient, supportsSubagents } from "./client.ts";
import type { ClientState, SubagentInfo } from "./types.ts";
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
  // One run at a time: the subagent waits for the parent's turn to end, so the one LLM answers in a known order.
  d = await startDaemon(home, 0, undefined, { maxConcurrent: 1 });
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

test("the session lists its subagent; the subagent's card shows in the session, named, and the reply answers it", async () => {
  expect(supportsSubagents(c.getState().protocol)).toBe(true);
  // One LLM in request order: the parent starts the subagent and ends its turn, the subagent writes a file and reports,
  // the parent reads the report.
  d.llm.reply(
    { toolCalls: [{ name: "start_subagent", args: { brief: "Write b.txt" } }] },
    { text: ["Started."] },
    { toolCalls: [{ name: "write", args: { path: "b.txt", content: "b\n" } }] },
    { text: ["Wrote b.txt."] },
    { text: ["Noted."] },
  );
  const id = await c.create({ cwd: repo, prompt: "go", permissionMode: "ask" });
  const asked = await waitFor(c, (s) => session(s, id)?.status === "waiting" && !!session(s, id)?.permissionRequest?.subagent, "the subagent's card");
  const meta = session(asked, id)!;
  const [sub] = meta.subagents as SubagentInfo[];
  expect(sub).toMatchObject({ status: "running" });
  expect(meta.permissionRequest).toMatchObject({ tool: "write", subagent: { id: sub!.id, name: sub!.name } });
  // No session of its own.
  expect(asked.sessions.map((s) => s.id)).toEqual([id]);

  expect(await c.permissionReply(id, meta.permissionRequest!.id, "once")).toBe("once");
  const done = await waitFor(c, (s) => session(s, id)?.subagents?.[0]?.status === "done" && session(s, id)?.status === "done", "reported");
  expect(session(done, id)!.permissionRequest).toBeUndefined();
  expect(readFileSync(join(session(done, id)!.cwd, "b.txt"), "utf8")).toBe("b\n");
});
