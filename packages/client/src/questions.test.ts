// DaemonClient's question commands and state against a real daemon (CHAT-097).
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gitOk } from "@code-gremlin/daemon/src/git.ts";
import { CommandError, DaemonClient, supportsQuestions } from "./client.ts";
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

const ask = (args: Record<string, unknown>) => ({ toolCalls: [{ name: "ask_user", args }] });

test("a session waits with its question; an option and the user's own text answer it", async () => {
  expect(supportsQuestions(c.getState().protocol)).toBe(true);
  d.llm.reply(ask({ question: "Which one?", options: ["A", "B", "C"], recommended: 2 }), { text: ["picked"] }, ask({ question: "Name?", options: ["x", "y"] }), { text: ["named"] });
  const id = await c.create({ cwd: repo, prompt: "go", permissionMode: "ask" });
  const first = await waitFor(c, (s) => !!session(s, id)?.questionRequest, "question");
  const q = session(first, id)!.questionRequest!;
  expect(session(first, id)!.status).toBe("waiting");
  expect(q).toMatchObject({ question: "Which one?", options: ["A", "B", "C"], recommended: 2 });

  expect((await rejection(c.questionReply(id, q.id, { option: 4 }))).error.code).toBe("invalid_answer");
  await c.questionReply(id, q.id, { option: 2 });
  const done = await waitFor(c, (s) => session(s, id)?.status === "done", "done");
  expect(session(done, id)!.questionRequest).toBeUndefined();
  expect((await rejection(c.questionReply(id, q.id, { option: 1 }))).error.code).toBe("question_request_gone");

  // The transcript keeps the answer on the result.
  await c.open(id);
  const t = await waitFor(c, (s) => s.transcript?.sessionId === id && s.transcript.status === "ready", "transcript");
  expect(t.transcript!.messages.find((m) => m.role === "toolResult")).toMatchObject({ toolName: "ask_user", answer: { option: 2 } });
  expect(Object.values(t.transcript!.toolCalls).find((x) => x.name === "ask_user")).toMatchObject({ status: "done", answer: { option: 2 }, asked: { question: "Which one?", options: ["A", "B", "C"], recommended: 2 } });

  c.prompt(id, "again");
  const second = await waitFor(c, (s) => !!session(s, id)?.questionRequest, "question 2");
  await c.questionReply(id, session(second, id)!.questionRequest!.id, { text: "gremlin" });
  await waitFor(c, (s) => session(s, id)?.status === "done" && s.sessions.length > 0, "done 2");
});

test("a stop drops the question: a pending reply is gone", async () => {
  d.llm.reply(ask({ question: "Q?", options: ["a", "b"] }));
  const id = await c.create({ cwd: repo, prompt: "stop", permissionMode: "bypass" });
  const s1 = await waitFor(c, (s) => !!session(s, id)?.questionRequest, "question");
  const q = session(s1, id)!.questionRequest!;
  c.abort(id);
  const stopped = await waitFor(c, (s) => session(s, id)?.status === "stopped", "stopped");
  expect(session(stopped, id)!.questionRequest).toBeUndefined();
  expect((await rejection(c.questionReply(id, q.id, { option: 1 }))).error.code).toBe("question_request_gone");
});

test("two windows answer at once: one answer is taken, the other window is told the question is gone", async () => {
  const other = new DaemonClient({ port: d.port, token: TEST_TOKEN, backoff: { initialMs: 20, maxMs: 200 } });
  other.start();
  try {
    await waitFor(other, (s) => s.connection.status === "connected", "other connected");
    d.llm.reply(ask({ question: "Q?", options: ["a", "b"] }), { text: ["ok"] });
    const id = await c.create({ cwd: repo, prompt: "race", permissionMode: "bypass" });
    const s1 = await waitFor(c, (s) => !!session(s, id)?.questionRequest, "question");
    await waitFor(other, (s) => !!session(s, id)?.questionRequest, "other sees it");
    const q = session(s1, id)!.questionRequest!;
    // Which socket reaches the daemon first is not fixed: exactly one answer is taken, the other is gone.
    const results = await Promise.allSettled([other.questionReply(id, q.id, { option: 1 }), c.questionReply(id, q.id, { option: 2 })]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const lost = results.find((r): r is PromiseRejectedResult => r.status === "rejected")!;
    expect((lost.reason as CommandError).error.code).toBe("question_request_gone");
  } finally {
    other.stop();
  }
});
