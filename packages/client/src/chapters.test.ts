// DaemonClient and the chapters of a session against a real daemon (PANEL-092): `SessionMeta.chapters` in
// `session` events, again after a reconnect to a restarted daemon (from `init`).
import { afterEach, beforeEach, expect, test } from "bun:test";
import { realpath } from "node:fs/promises";
import { DaemonClient, supportsChapters } from "./client.ts";
import type { ClientState } from "./types.ts";
import { TEST_TOKEN, makeHome, startDaemon, waitFor, type TestDaemon, type TestHome } from "./testing/daemon.ts";

let home: TestHome;
let d: TestDaemon;
let c: DaemonClient;

beforeEach(async () => {
  home = await makeHome();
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

test("chapters come in session events and stay after the daemon restarts", async () => {
  expect(supportsChapters(c.getState().protocol)).toBe(true);
  d.llm.reply({ toolCalls: [{ name: "chapter", args: { title: "Reading" } }] }, { toolCalls: [{ name: "chapter", args: { title: "Writing" } }] }, { text: ["done"] });
  const id = await c.create({ cwd: await realpath(home.project), inPlace: true, prompt: "go" });
  const done = await waitFor(c, (s) => session(s, id)?.status === "done", "done");
  expect(session(done, id)!.chapters?.map((x) => [x.n, x.title])).toEqual([
    [1, "Reading"],
    [2, "Writing"],
  ]);

  const port = d.port;
  await d.stop();
  d = await startDaemon(home, port);
  const back = await waitFor(c, (s) => s.connection.status === "connected" && session(s, id)?.chapters?.length === 2, "chapters after restart");
  expect(session(back, id)!.chapters?.[1]).toMatchObject({ n: 2, title: "Writing" });
});
