// DaemonClient's plan state against a real daemon (CHAT-098).
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gitOk } from "@code-gremlin/daemon/src/git.ts";
import { DaemonClient, supportsPlan } from "./client.ts";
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

const plan = (steps: unknown) => ({ toolCalls: [{ name: "update_plan", args: { steps } }] });

test("the session carries the plan, replaced in place; the call keeps the plan it set; a new turn clears it", async () => {
  expect(supportsPlan(c.getState().protocol)).toBe(true);
  const gate = Promise.withResolvers<void>();
  d.llm.reply(
    plan([{ text: "Read", status: "in_progress" }, { text: "Write", status: "pending" }]),
    plan([{ text: "Read", status: "done" }, { text: "Write", status: "in_progress" }]),
    { gate: gate.promise, text: ["done"] },
  );
  const id = await c.create({ cwd: repo, prompt: "go", permissionMode: "bypass" });
  const second = await waitFor(c, (s) => session(s, id)?.plan?.steps[0]?.status === "done", "second plan");
  expect(session(second, id)!.plan!.steps).toEqual([{ text: "Read", status: "done" }, { text: "Write", status: "in_progress" }]);
  gate.resolve();
  await waitFor(c, (s) => session(s, id)?.status === "done", "done");

  await c.open(id);
  const t = await waitFor(c, (s) => s.transcript?.sessionId === id && s.transcript.status === "ready", "transcript");
  const calls = Object.values(t.transcript!.toolCalls).filter((x) => x.name === "update_plan");
  expect(calls.map((x) => x.plan?.map((p) => p.status))).toEqual([["in_progress", "pending"], ["done", "in_progress"]]);

  d.llm.reply({ text: ["next"] });
  await c.prompt(id, "another task");
  await waitFor(c, (s) => session(s, id)?.status === "done" && !session(s, id)?.plan, "plan cleared");
});
