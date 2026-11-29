// POLISH-121: a message sent during a turn is in the open transcript at once (`waiting`), in every client and
// after a reconnect, and an ordinary message once the agent takes it, without a copy.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { DaemonClient } from "./client.ts";
import type { ClientState } from "./types.ts";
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

const waitingTexts = (s: ClientState) => (s.transcript?.waiting ?? []).map((m) => (m.role === "user" ? m.text : m.role));
const userTexts = (s: ClientState) => (s.transcript?.messages ?? []).flatMap((m) => (m.role === "user" ? [m.text] : []));

test("a follow-up is waiting in every client at once, then in its place once", async () => {
  const d = await startDaemon(home);
  daemons.push(d);
  const gate = deferred();
  d.llm.reply({ text: ["one"], gate: gate.promise }, { text: ["two"] });
  const a = await connected(d);
  const id = await a.create({ cwd: home.project, inPlace: true, prompt: "first" });
  await a.open(id);
  const b = await connected(d);
  await b.open(id);
  await waitFor(a, (s) => s.sessions.some((x) => x.id === id && x.status === "running"), "running");

  a.prompt(id, "also this");
  for (const c of [a, b]) await waitFor(c, (s) => waitingTexts(s).join() === "also this", "waiting");
  expect(userTexts(a.getState())).toEqual(["first"]);

  // A client that opens the session now gets it with the snapshot.
  const late = await connected(d);
  await late.open(id);
  expect(waitingTexts(late.getState())).toEqual(["also this"]);

  gate.resolve();
  for (const c of [a, b, late]) {
    const s = await waitFor(c, (st) => st.sessions.some((x) => x.id === id && x.status === "done") && userTexts(st).length === 2, "done");
    expect(userTexts(s)).toEqual(["first", "also this"]);
    expect(waitingTexts(s)).toEqual([]);
  }
});
