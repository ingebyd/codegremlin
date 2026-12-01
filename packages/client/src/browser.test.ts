// BRW-157: a client that runs a window's browser. It says `browser.host` once connected, runs the daemon's
// `browserAction` with its host function and answers; the call's page lands on the tool call of the transcript.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { DaemonClient } from "./client.ts";
import type { BrowserActionRequest } from "./types.ts";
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
  for (const d of daemons.splice(0)) await d.stop();
  if (savedGremlinHome === undefined) delete process.env.GREMLIN_HOME;
  else process.env.GREMLIN_HOME = savedGremlinHome;
  await home.dispose();
});

async function until(pred: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 1500; i++) {
    if (pred()) return;
    await Bun.sleep(2);
  }
  throw new Error(`timeout: ${what}`);
}

async function connected(d: { port: number }): Promise<DaemonClient> {
  const c = new DaemonClient({ port: d.port, token: TEST_TOKEN, backoff: { initialMs: 20, maxMs: 200 } });
  clients.push(c);
  c.start();
  await waitFor(c, (s) => s.connection.status === "connected", "connected");
  return c;
}

test("the window runs the action, answers it, and the call's page is on the tool call", async () => {
  const d = await startDaemon(home, 0, undefined, { browserTools: true });
  daemons.push(d);
  const c = await connected(d);
  const seen: [BrowserActionRequest, string][] = [];
  c.setBrowserHost(async (request, sessionId) => {
    seen.push([request, sessionId]);
    return { ok: true, result: { activeId: "t1", tabs: [{ id: "t1", url: "http://localhost:5173/", title: "App", loading: false, error: null, active: true }] } };
  });
  await until(() => d.manager.browser.hasHost(), "host known");
  d.llm.reply({ toolCalls: [{ name: "browser_tabs", args: {} }] }, { text: ["One tab."] });
  const id = await c.create({ cwd: home.project, inPlace: true, prompt: "tabs" });
  await c.open(id);
  const st = await waitFor(c, (s) => s.sessions.some((x) => x.id === id && x.status === "done") && Object.values(s.transcript?.toolCalls ?? {}).some((t) => t.status === "done"), "done");
  expect(seen).toHaveLength(1);
  expect(seen[0]![0]).toMatchObject({ action: "tabs", id: expect.any(String) });
  expect(seen[0]![1]).toBe(id);
  const call = Object.values(st.transcript!.toolCalls).find((t) => t.name === "browser_tabs")!;
  expect(call.browser).toEqual({ action: "tabs" });
  expect(call.result).toContain("http://localhost:5173/");
});

test("a host that throws answers failed; without a host the daemon says no window", async () => {
  const d = await startDaemon(home, 0, undefined, { browserTools: true });
  daemons.push(d);
  const c = await connected(d);
  c.setBrowserHost(() => {
    throw new Error("broken bridge");
  });
  await until(() => d.manager.browser.hasHost(), "host known");
  d.llm.reply({ toolCalls: [{ name: "browser_tabs", args: {} }] }, { text: ["no"] }, { toolCalls: [{ name: "browser_tabs", args: {} }] }, { text: ["none"] });
  const id = await c.create({ cwd: home.project, inPlace: true, prompt: "tabs" });
  await c.open(id);
  let st = await waitFor(c, (s) => Object.values(s.transcript?.toolCalls ?? {}).some((t) => t.status === "error"), "failed");
  expect(Object.values(st.transcript!.toolCalls)[0]!.result).toContain("browser_tabs failed (failed): The browser could not do it.");
  await waitFor(c, (s) => s.sessions.some((x) => x.id === id && x.status === "done"), "done");

  c.setBrowserHost(null);
  await until(() => !d.manager.browser.hasHost(), "host gone");
  c.prompt(id, "again");
  st = await waitFor(c, (s) => Object.values(s.transcript?.toolCalls ?? {}).filter((t) => t.status === "error").length === 2, "second failed");
  expect(Object.values(st.transcript!.toolCalls).at(-1)!.result).toContain("no_window");
});

test("after a reconnect the client says browser.host again", async () => {
  const d = await startDaemon(home, 0, undefined, { browserTools: true });
  daemons.push(d);
  const c = await connected(d);
  c.setBrowserHost(async () => ({ ok: true, result: { activeId: null, tabs: [] } }));
  await until(() => d.manager.browser.hasHost(), "host known");
  c.stop();
  await until(() => !d.manager.browser.hasHost(), "socket gone");
  c.start();
  await waitFor(c, (s) => s.connection.status === "connected", "reconnected");
  await until(() => d.manager.browser.hasHost(), "host again");
});

test("actions the window still holds are cancelled when the socket goes or the host is replaced (BRW-164)", async () => {
  const d = await startDaemon(home, 0, undefined, { browserTools: true });
  daemons.push(d);
  const c = await connected(d);
  const held: string[] = [];
  const cancelled: string[] = [];
  // A window whose actions wait in a tab's queue: they never answer by themselves.
  c.setBrowserHost(
    (request) => {
      held.push(request.id!);
      return new Promise(() => {});
    },
    (id) => cancelled.push(id),
  );
  await until(() => d.manager.browser.hasHost(), "host known");
  d.llm.reply({ toolCalls: [{ name: "browser_tabs", args: {} }] });
  const id = await c.create({ cwd: home.project, inPlace: true, prompt: "tabs" });
  await c.open(id);
  await until(() => held.length === 1, "held");
  expect(cancelled).toEqual([]);
  // The daemon connection drops: the queued action must not run later (a retry would do it twice).
  c.stop();
  expect(cancelled).toEqual(held);

  // Replaced by another runner (the window's browser went away): the old one's actions are cancelled too.
  c.start();
  await waitFor(c, (s) => s.connection.status === "connected", "reconnected");
  await until(() => d.manager.browser.hasHost(), "host again");
  d.llm.reply({ toolCalls: [{ name: "browser_tabs", args: {} }] });
  await c.create({ cwd: home.project, inPlace: true, prompt: "tabs 2" });
  await until(() => held.length === 2, "held again");
  c.setBrowserHost(null);
  expect(cancelled).toEqual(held);
});
