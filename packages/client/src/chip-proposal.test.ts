// DaemonClient and chip proposals against a real daemon (CHAT-099).
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gitOk } from "@code-gremlin/daemon/src/git.ts";
import { CommandError, DaemonClient, supportsChipProposals } from "./client.ts";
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


const propose = (title: string, brief: string) => ({ name: "propose_chip", args: { title, brief } });

test("the session carries the proposals; start makes the chip and resolves with it; dismiss; a second answer is refused", async () => {
  expect(supportsChipProposals(c.getState().protocol)).toBe(true);
  d.llm.reply({ toolCalls: [propose("Fix truncation", "Cut output by characters."), propose("Docs", "Write the docs.")] }, { text: ["Proposed two."] });
  const id = await c.create({ cwd: repo, prompt: "go", permissionMode: "bypass" });
  const done = await waitFor(c, (s) => session(s, id)?.status === "done" && session(s, id)?.chipProposals?.length === 2, "proposals");
  const [first, second] = session(done, id)!.chipProposals!;
  expect(first).toMatchObject({ title: "Fix truncation", brief: "Cut output by characters.", status: "pending" });

  await c.open(id);
  const t = await waitFor(c, (s) => s.transcript?.sessionId === id && s.transcript.status === "ready", "transcript");
  const calls = Object.values(t.transcript!.toolCalls).filter((x) => x.name === "propose_chip");
  expect(calls.map((x) => x.chipProposal)).toEqual([first!.id, second!.id]);

  // The chip's turn, then the parent's turn on its report.
  d.llm.reply({ text: ["Fixed."] }, { text: ["Noted."] });
  const started = await c.chipProposalReply(id, first!.id, "start");
  expect(started).toMatchObject({ id: first!.id, status: "started" });
  const chip = c.getState().sessions.find((s) => s.id === started.chipId);
  expect(chip).toMatchObject({ parentId: id, title: "Fix truncation" });

  expect(await c.chipProposalReply(id, second!.id, "dismiss")).toMatchObject({ status: "dismissed" });
  await waitFor(c, (s) => session(s, id)?.chipProposals?.[1]?.status === "dismissed", "dismissed on the session");
  const err = await c.chipProposalReply(id, second!.id, "start").catch((e: unknown) => e);
  expect(err).toBeInstanceOf(CommandError);
  expect((err as CommandError).error.code).toBe("chip_proposal_gone");
});
