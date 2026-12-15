// POLISH-244: `removeWaiting` takes back a waiting message: every client's list drops it, the answer gives back its
// text and pictures; one the model took is refused (`waiting_gone`); an older daemon gets nothing.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { DaemonClient, supportsWaitingRemove } from "./client.ts";
import type { ChatMessage, ClientState } from "./types.ts";
import { TEST_TOKEN, deferred, makeHome, startDaemon, waitFor, type TestDaemon, type TestHome } from "./testing/daemon.ts";

let home: TestHome;
const daemons: TestDaemon[] = [];
const clients: DaemonClient[] = [];
let savedGremlinHome: string | undefined;

beforeEach(async () => {
  home = await makeHome();
  savedGremlinHome = process.env.GREMLIN_HOME;
  process.env.GREMLIN_HOME = home.home;
});

afterEach(async () => {
  for (const c of clients.splice(0)) c.stop();
  for (const d of daemons.splice(0)) await d.stop();
  if (savedGremlinHome === undefined) delete process.env.GREMLIN_HOME;
  else process.env.GREMLIN_HOME = savedGremlinHome;
  await home.dispose();
});

async function connected(d: { port: number }): Promise<DaemonClient> {
  const c = new DaemonClient({ port: d.port, token: TEST_TOKEN, backoff: { initialMs: 20, maxMs: 200 } });
  clients.push(c);
  c.start();
  await waitFor(c, (s) => s.connection.status === "connected", "connected");
  return c;
}

const PNG = "iVBORw0KGgoAAAANSUhEUg==";
type UserChat = Extract<ChatMessage, { role: "user" }>;
const waiting = (s: ClientState) => (s.transcript?.waiting ?? []) as UserChat[];

test("taken back: every client's list drops it, the answer brings its text and pictures", async () => {
  const d = await startDaemon(home);
  daemons.push(d);
  const gate = deferred();
  d.llm.reply({ text: ["one"], gate: gate.promise }, { text: ["never"] });
  const a = await connected(d);
  const id = await a.create({ cwd: home.project, inPlace: true, prompt: "first" });
  await a.open(id);
  const b = await connected(d);
  await b.open(id);
  await waitFor(a, (s) => s.sessions.some((x) => x.id === id && x.status === "running"), "running");
  expect(supportsWaitingRemove(a.getState().protocol)).toBe(true);

  a.prompt(id, "drop me", [{ name: "shot.png", mimeType: "image/png", data: PNG }]);
  await waitFor(b, (s) => waiting(s).length === 1, "waiting in b");
  const w = waiting(b.getState())[0]!;
  expect(typeof w.waitingId).toBe("string");

  expect(await b.removeWaiting(id, w.waitingId!)).toEqual({ text: "drop me", images: [{ name: "shot.png", mimeType: "image/png", data: PNG }] });
  for (const c of [a, b]) await waitFor(c, (s) => waiting(s).length === 0, "list without it");
  await expect(a.removeWaiting(id, w.waitingId!)).rejects.toMatchObject({ command: "waiting.remove", error: { code: "waiting_gone" } });
  gate.resolve();
  await waitFor(a, (s) => s.sessions.some((x) => x.id === id && x.status === "done"), "done");
  expect(d.llm.calls).toHaveLength(1);
});

test("REL-242: a removal the daemon could not save says so; every client learns what was taken back, with another session open too", async () => {
  const d = await startDaemon(home);
  daemons.push(d);
  const gate = deferred();
  d.llm.reply({ text: ["one"], gate: gate.promise });
  const a = await connected(d);
  const id = await a.create({ cwd: home.project, inPlace: true, prompt: "first" });
  await a.open(id);
  // Another client, with no transcript open.
  const b = await connected(d);
  await waitFor(a, (s) => s.sessions.some((x) => x.id === id && x.status === "running"), "running");
  a.prompt(id, "drop me", [{ name: "shot.png", mimeType: "image/png", data: PNG }]);
  await waitFor(a, (s) => waiting(s).length === 1, "waiting");
  const save = home.store.save.bind(home.store);
  home.store.save = async () => {
    throw new Error("disk full");
  };
  try {
    expect(await a.removeWaiting(id, waiting(a.getState())[0]!.waitingId!)).toMatchObject({ text: "drop me", saveFailed: true });
  } finally {
    home.store.save = save;
  }
  const s = await waitFor(b, (x) => x.waitingRemoval !== null, "removal in b");
  expect(s.waitingRemoval).toMatchObject({ sessionId: id, seq: 1, message: { role: "user", text: "drop me", images: [{ name: "shot.png", mimeType: "image/png" }] } });
  expect(s.waitingRemoval!.message.images![0]).not.toHaveProperty("data");
  gate.resolve();
  await waitFor(a, (x) => x.sessions.some((y) => y.id === id && y.status === "done"), "done");
});

test("an older daemon: nothing is sent", async () => {
  const d = await startDaemon(home);
  daemons.push(d);
  const c = await connected(d);
  (c as unknown as { state: ClientState }).state = { ...c.getState(), protocol: { daemon: 58, client: 59, match: "daemon_outdated" } };
  await expect(c.removeWaiting("x", "y")).rejects.toMatchObject({ command: "waiting.remove", error: { code: "unsupported_by_daemon" } });
});
