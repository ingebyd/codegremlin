// POLISH-175: the client keeps the tool calls the model is writing on the streamed reply (`streaming.toolCalls`): a
// call grows with the daemon's `toolCallProgress`, goes when it is whole, with the reply's message and with a stop.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { ToolCallProgress } from "@code-gremlin/daemon/src/protocol.ts";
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

/** Every first call of `streaming.toolCalls` the open transcript showed, in order (repeats dropped). */
function recordCalls(c: DaemonClient): (ToolCallProgress | null)[] {
  const seen: (ToolCallProgress | null)[] = [];
  c.subscribe(() => {
    const call = c.getState().transcript?.streaming?.toolCalls?.[0] ?? null;
    if (seen.at(-1) !== call) seen.push(call);
  });
  return seen;
}

describe("tool call progress with a real daemon", () => {
  test("the call grows on the streamed reply with its path, and is gone once the reply's message has it", async () => {
    const d = await startDaemon(home);
    daemons.push(d);
    const content = "y".repeat(600);
    const json = JSON.stringify({ path: "notes.md", content });
    const chunks: string[] = [];
    for (let i = 0; i < 30; i++) chunks.push(json.slice(Math.floor((i * json.length) / 30), Math.floor(((i + 1) * json.length) / 30)));
    // A first reply that waits, so the client has the session open before the call starts.
    d.llm.reply({ delayMs: 150, chunkDelayMs: 25, toolCalls: [{ name: "write", args: { path: "notes.md", content }, chunks }] }, { text: ["Written."] });
    const c = await connected(d);
    const id = await c.create({ cwd: home.project, inPlace: true, prompt: "write it" });
    await c.open(id);
    const seen = recordCalls(c);
    await waitFor(c, (s) => s.sessions.some((x) => x.id === id && x.status === "done"), "done");

    const calls = seen.filter((x): x is ToolCallProgress => x !== null);
    expect(calls.length).toBeGreaterThanOrEqual(3);
    expect(calls[0]).toMatchObject({ index: 0, name: "write" });
    // It grows and gets its path.
    for (let i = 1; i < calls.length; i++) expect(calls[i]!.bytes).toBeGreaterThanOrEqual(calls[i - 1]!.bytes);
    expect(calls.at(-1)).toMatchObject({ name: "write", path: "notes.md" });
    expect(calls.at(-1)!.bytes).toBeGreaterThan(0);
    // The whole call kept its row until the message (codex round 2).
    expect(calls.at(-1)!.done).toBe(true);
    // Gone in the end, and the reply's message carries the call (its card).
    expect(seen.at(-1)).toBeNull();
    const t = c.getState().transcript!;
    expect(t.streaming).toBeNull();
    expect(t.messages.some((m) => m.role === "assistant" && m.toolCalls.some((x) => x.name === "write"))).toBe(true);
  });

  test("a stop while the call is written: the row's state goes with the stopped reply", async () => {
    const d = await startDaemon(home);
    daemons.push(d);
    const chunks = ['{"path":"big.html",', '"content":"', "<p>", "aaaa", "bbbb"];
    d.llm.reply({ delayMs: 150, chunkDelayMs: 5, toolCalls: [{ name: "write", args: { path: "big.html", content: "" }, chunks, hangAfter: 4 }] });
    const c = await connected(d);
    const id = await c.create({ cwd: home.project, inPlace: true, prompt: "write it" });
    await c.open(id);
    await waitFor(c, (s) => s.transcript?.streaming?.toolCalls?.[0]?.path === "big.html", "the call with its path");
    c.abort(id);
    const s = await waitFor(c, (st) => st.sessions.some((x) => x.id === id && x.status === "stopped"), "stopped");
    expect(s.transcript?.streaming ?? null).toBeNull();
  });

  test("a window that connects while the call is written (codex round 1): the row from the next update, no partial text", async () => {
    const d = await startDaemon(home);
    daemons.push(d);
    const content = "z".repeat(900);
    const json = JSON.stringify({ path: "late.md", content });
    const chunks: string[] = [];
    for (let i = 0; i < 40; i++) chunks.push(json.slice(Math.floor((i * json.length) / 40), Math.floor(((i + 1) * json.length) / 40)));
    d.llm.reply({ text: ["Before."], chunkDelayMs: 25, toolCalls: [{ name: "write", args: { path: "late.md", content }, chunks }] }, { text: ["Written."] });
    const first = await connected(d);
    const id = await first.create({ cwd: home.project, inPlace: true, prompt: "write it" });
    await first.open(id);
    await waitFor(first, (s) => (s.transcript?.streaming?.toolCalls?.[0]?.bytes ?? 0) > 0, "the call under way");
    const late = await connected(d);
    await late.open(id);
    const s = await waitFor(late, (st) => (st.transcript?.streaming?.toolCalls?.length ?? 0) > 0, "the late row");
    expect(s.transcript!.streaming!.toolCalls![0]).toMatchObject({ name: "write", path: "late.md" });
    expect(s.transcript!.streaming!.text).toBe("");
    const done = await waitFor(late, (st) => st.sessions.some((x) => x.id === id && x.status === "done"), "done");
    expect(done.transcript?.streaming ?? null).toBeNull();
  });
});
