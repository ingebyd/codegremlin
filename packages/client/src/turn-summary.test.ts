// DaemonClient and turn summaries against a real daemon (CHAT-100).
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gitOk } from "@code-gremlin/daemon/src/git.ts";
import { DaemonClient, supportsTurnSummary } from "./client.ts";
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


test("a turn summary reaches its tool call in the transcript, and its `changed` the session's recap", async () => {
  expect(supportsTurnSummary(c.getState().protocol)).toBe(true);
  const summary = { changed: "Added b.txt.", unverified: "Not run.", decision: { question: "Commit?", options: ["Commit", "Not now"] } };
  d.llm.reply({ toolCalls: [{ name: "turn_summary", args: summary }] }, { text: [""] });
  const id = await c.create({ cwd: repo, prompt: "go", permissionMode: "bypass" });
  await waitFor(c, (s) => session(s, id)?.status === "done" && session(s, id)?.recap === "Added b.txt.", "recap from the summary");
  await c.open(id);
  const t = await waitFor(c, (s) => s.transcript?.sessionId === id && s.transcript.status === "ready", "transcript");
  const call = Object.values(t.transcript!.toolCalls).find((x) => x.name === "turn_summary");
  expect(call?.summary).toEqual(summary);
});
