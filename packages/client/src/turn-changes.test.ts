// DaemonClient and a turn's changed files against a real daemon (CHAT-101).
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gitOk } from "@code-gremlin/daemon/src/git.ts";
import { DaemonClient, supportsTurnChanges } from "./client.ts";
import type { ClientState, TurnChanges } from "./types.ts";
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
  d = await startDaemon(home, 0, undefined, { turnChanges: true });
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
const lastReply = (s: ClientState) => s.transcript?.messages.findLast((m) => m.role === "assistant");

test("a turn's changed files reach its last reply in the open transcript, live and in the snapshot", async () => {
  expect(supportsTurnChanges(c.getState().protocol)).toBe(true);
  const id = await c.create({ cwd: repo, prompt: "first", permissionMode: "bypass" });
  await waitFor(c, (s) => session(s, id)?.status === "done", "first turn");
  await c.open(id);
  await waitFor(c, (s) => s.transcript?.sessionId === id && s.transcript.status === "ready", "transcript");

  // Live: the event lands on the open transcript's last reply.
  d.llm.reply({ toolCalls: [{ name: "bash", args: { command: "echo b > b.txt && echo more >> a.txt" } }] }, { text: ["Done."] });
  c.prompt(id, "second");
  const live = await waitFor(c, (s) => {
    const m = lastReply(s);
    return session(s, id)?.status === "done" && m?.role === "assistant" && !!m.turnChanges;
  }, "turn changes");
  const m = lastReply(live);
  const expected: TurnChanges = {
    files: [
      { path: "a.txt", status: "modified", added: 1, deleted: 0 },
      { path: "b.txt", status: "added", added: 1, deleted: 0 },
    ],
    added: 2,
    deleted: 0,
  };
  expect(m?.role === "assistant" ? m.turnChanges : undefined).toEqual(expected);

  // A fresh open (a snapshot) has them too; the first turn changed nothing.
  await c.open(id);
  const t = await waitFor(c, (s) => s.transcript?.sessionId === id && s.transcript.status === "ready", "reopened");
  const replies = t.transcript!.messages.filter((x) => x.role === "assistant");
  expect(replies.map((x) => (x.role === "assistant" ? x.turnChanges : undefined)).filter(Boolean)).toEqual([expected]);
});
