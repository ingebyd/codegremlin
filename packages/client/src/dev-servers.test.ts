// BRW-155: the session's dev servers in the client state: from the `devServers` events and, for a client that opens the
// session later, from its `snapshot`; gone with the server's stop and the session's delete.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DaemonClient } from "./client.ts";
import { TEST_TOKEN, makeHome, startDaemon, waitFor, type TestDaemon, type TestHome } from "./testing/daemon.ts";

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
  // The daemon's stop ends its dev servers.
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

test("a started server reaches every client, a late one with the snapshot; stop and delete clear it", async () => {
  const d = await startDaemon(home);
  daemons.push(d);
  d.llm.reply({ text: ["ok"] });
  await writeFile(join(home.project, "server.ts"), `const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("ok") });\nconsole.log("http://localhost:" + s.port + "/");\n`);
  const a = await connected(d);
  const id = await a.create({ cwd: home.project, inPlace: true, prompt: "first" });
  await waitFor(a, (s) => s.sessions.some((x) => x.id === id && x.status === "done"), "done");
  expect(a.getState().devServers).toEqual({});

  const { server } = await d.manager.devServers.start(id, { command: `${JSON.stringify(process.execPath)} server.ts`, cwd: home.project });
  const st = await waitFor(a, (s) => s.devServers[id]?.[0]?.status === "running", "running");
  expect(st.devServers[id]).toEqual([server]);

  const late = await connected(d);
  expect(late.getState().devServers).toEqual({});
  await late.open(id);
  expect(late.getState().devServers[id]).toEqual([server]);

  await d.manager.devServers.stop(id, server.id);
  for (const c of [a, late]) await waitFor(c, (s) => !(id in s.devServers), "stopped");

  await d.manager.devServers.start(id, { command: `${JSON.stringify(process.execPath)} server.ts`, cwd: home.project });
  await waitFor(a, (s) => s.devServers[id]?.length === 1, "started again");
  await a.delete(id);
  await waitFor(a, (s) => !(id in s.devServers) && !s.sessions.some((x) => x.id === id), "deleted");
});
