// POLISH-083: the client puts a finished turn's stats on its last reply, live (`turnStats`) and from a snapshot.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { ServerMessage, TurnStats } from "@code-gremlin/daemon/src/protocol.ts";
import { DaemonClient, supportsTurnStats } from "./client.ts";
import type { ChatMessage, ClientState, SocketLike } from "./types.ts";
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

async function connected(d: { port: number }): Promise<DaemonClient> {
  const c = new DaemonClient({ port: d.port, token: TEST_TOKEN, backoff: { initialMs: 20, maxMs: 200 } });
  clients.push(c);
  c.start();
  await waitFor(c, (s) => s.connection.status === "connected", "connected");
  return c;
}

type Assistant = Extract<ChatMessage, { role: "assistant" }>;
const replies = (s: ClientState): Assistant[] => (s.transcript?.messages ?? []).filter((m): m is Assistant => m.role === "assistant");

describe("turn stats with a real daemon", () => {
  test("the open transcript gets the stats on the turn's last reply; after a restart they come with the snapshot", async () => {
    const d = await startDaemon(home);
    daemons.push(d);
    d.llm.reply(
      { text: ["Looking."], toolCalls: [{ name: "bash", args: { command: "true" } }], usage: { output: 11 }, delayMs: 40 },
      { text: ["All", " done."], usage: { output: 25 }, chunkDelayMs: 30 },
    );
    const c = await connected(d);
    expect(supportsTurnStats(c.getState().protocol)).toBe(true);
    const id = await c.create({ cwd: home.project, inPlace: true, prompt: "go" });
    await c.open(id);
    const s = await waitFor(c, (st) => replies(st).some((m) => m.turnStats !== undefined), "turn stats");
    const list = replies(s);
    expect(list).toHaveLength(2);
    expect(list[0]!.turnStats).toBeUndefined();
    const stats = list[1]!.turnStats!;
    expect(stats).toMatchObject({ requests: 2, outputTokens: 36, estimated: false });
    expect(stats.firstTokenMs).toBeGreaterThanOrEqual(35);
    expect(stats.generationMs).toBeGreaterThanOrEqual(25);
    await waitFor(c, (st) => st.sessions.some((x) => x.id === id && x.status === "done"), "done");
    c.stop();
    await d.stop();
    daemons.splice(0);

    const d2 = await startDaemon(home, d.port);
    daemons.push(d2);
    const c2 = await connected(d2);
    await c2.open(id);
    const after = await waitFor(c2, (st) => st.transcript?.sessionId === id && st.transcript.status === "ready", "snapshot");
    expect(replies(after).map((m) => m.turnStats)).toEqual([undefined, stats]);
  });
});

/** A socket the test drives (see edge.test.ts). */
class ScriptedSocket implements SocketLike {
  readyState = 0;
  private readonly handlers = new Map<string, ((ev: { code: number; data: unknown }) => void)[]>();
  addEventListener(type: string, listener: (ev: { code: number; data: unknown }) => void): void {
    this.handlers.set(type, [...(this.handlers.get(type) ?? []), listener]);
  }
  send(): void {}
  close(): void {}
  private fire(type: string, ev: { code: number; data: unknown } = { code: 0, data: null }): void {
    for (const h of this.handlers.get(type) ?? []) h(ev);
  }
  open(): void {
    this.readyState = 1;
    this.fire("open");
  }
  serve(msg: ServerMessage): void {
    this.fire("message", { code: 0, data: JSON.stringify(msg) });
  }
}

const INIT: ServerMessage = { t: "init", protocolVersion: 5, sessions: [], models: [], defaultModel: null, llmUrl: "x", llmOnline: true, connections: [], defaultConnectionId: "local" };
const STATS: TurnStats = { durationMs: 4200, outputTokens: 120, generationMs: 3100, firstTokenMs: 800, requests: 2, estimated: false };
const reply = (timestamp: number, text = "ok"): Assistant => ({ role: "assistant", text, thinking: "", toolCalls: [], timestamp });

function scripted() {
  const sockets: ScriptedSocket[] = [];
  const client = new DaemonClient({
    port: 1,
    token: "t",
    backoff: { initialMs: 60_000 },
    createSocket: () => {
      const s = new ScriptedSocket();
      sockets.push(s);
      return s;
    },
  });
  clients.push(client);
  client.start();
  const ws = sockets[0]!;
  ws.open();
  ws.serve(INIT);
  return { client, ws };
}

describe("turn stats edge cases", () => {
  test("they go on the reply with their timestamp, the latest one; an unknown timestamp or another session changes nothing", async () => {
    const { client, ws } = scripted();
    const opened = client.open("s1");
    ws.serve({ t: "snapshot", id: "s1", messages: [reply(5, "a"), { role: "user", text: "q", timestamp: 6 }, reply(7, "b"), reply(7, "c")] });
    await opened;
    const before = client.getState().transcript!.messages;
    ws.serve({ t: "turnStats", id: "s1", timestamp: 99, stats: STATS });
    ws.serve({ t: "turnStats", id: "other", timestamp: 7, stats: STATS });
    expect(client.getState().transcript!.messages).toBe(before);
    ws.serve({ t: "turnStats", id: "s1", timestamp: 7, stats: STATS });
    expect(replies(client.getState()).map((m) => m.turnStats)).toEqual([undefined, undefined, STATS]);
  });

  test("while the snapshot is pending the event is left to it", async () => {
    const { client, ws } = scripted();
    const opened = client.open("s1");
    ws.serve({ t: "turnStats", id: "s1", timestamp: 5, stats: STATS });
    ws.serve({ t: "snapshot", id: "s1", messages: [reply(5)] });
    await opened;
    expect(replies(client.getState())[0]!.turnStats).toBeUndefined();
  });

  test("a daemon before protocol 5 does not send them", () => {
    const sockets: ScriptedSocket[] = [];
    const client = new DaemonClient({ port: 1, token: "t", backoff: { initialMs: 60_000 }, createSocket: () => (sockets.push(new ScriptedSocket()), sockets.at(-1)!) });
    clients.push(client);
    client.start();
    sockets[0]!.open();
    sockets[0]!.serve({ ...INIT, protocolVersion: 4 } as ServerMessage);
    expect(supportsTurnStats(client.getState().protocol)).toBe(false);
  });
});
