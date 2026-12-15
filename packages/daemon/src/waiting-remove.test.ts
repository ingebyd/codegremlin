// POLISH-244: the user takes back a message that waits for the model (`waiting.remove`): the model never reads it, the
// saved record drops it, a message the model already took is refused.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentMessage, StreamFn } from "@mariozechner/pi-agent-core";
import type { Context } from "@mariozechner/pi-ai";
import { gitOk } from "./git.ts";
import { localModel } from "./models.ts";
import { PROTOCOL_VERSION, type ChatMessage, type PromptImage, type ServerMessage, type SessionStatus } from "./protocol.ts";
import { supportsWaitingRemove, WAITING_REMOVE_PROTOCOL, compareProtocol } from "./protocol-compat.ts";
import { QueuedAgent } from "./queued-agent.ts";
import { startServer, type DaemonServer } from "./server.ts";
import { SessionManager, type SessionManagerOptions, type SessionRecord } from "./sessions.ts";
import { SessionStore } from "./store.ts";
import { createFakeLlm, deferred, type FakeLlm } from "./testing/fake-llm.ts";
import { TEST_TOKEN, TestClient } from "./testing/ws-client.ts";

const GIT_ENV: Record<string, string> = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.invalid",
};
const savedEnv: Record<string, string | undefined> = {};
beforeAll(() => {
  for (const [k, v] of Object.entries(GIT_ENV)) {
    savedEnv[k] = process.env[k];
    process.env[k] = v;
  }
});
afterAll(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

let root: string;
let cwd: string;
const managers: SessionManager[] = [];
const servers: DaemonServer[] = [];
const clients: TestClient[] = [];

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "gremlin-waiting-remove-")));
  cwd = join(root, "work");
  await mkdir(cwd);
});

afterEach(async () => {
  for (const c of clients.splice(0)) c.close();
  for (const s of servers.splice(0)) await s.stop();
  for (const m of managers.splice(0)) await m.shutdown();
  await rm(root, { recursive: true, force: true });
});

const PNG = "iVBORw0KGgoAAAANSUhEUg==";

function setup(opts: Partial<SessionManagerOptions> & { llm?: FakeLlm } = {}) {
  const { llm: given, ...rest } = opts;
  const llm = given ?? createFakeLlm();
  const manager = new SessionManager({
    streamFn: llm.streamFn,
    modelFactory: (id) => localModel(id, 100_000, "http://llm.test/v1"),
    toolsFactory: () => [],
    imagesDir: join(root, "home", "images"),
    designsDir: join(root, "home", "designs"),
    scratchDir: join(root, "home", "scratch"),
    worktreesDir: join(root, "home", "worktrees"),
    taskTools: false,
    questionTool: false,
    chapterTool: false,
    planTool: false,
    chipProposalTool: false,
    turnSummaryTool: false,
    drawingTools: false,
    devServerTool: false,
    maxConcurrent: 10,
    ...rest,
  });
  managers.push(manager);
  const events: ServerMessage[] = [];
  manager.subscribe((m) => events.push(m));
  return { llm, manager, events };
}

async function until<T>(fn: () => T | undefined | false, what: string): Promise<T> {
  for (let i = 0; i < 1500; i++) {
    const v = fn();
    if (v) return v;
    await Bun.sleep(2);
  }
  throw new Error(`timeout: ${what}`);
}

const status = (m: SessionManager, id: string, want: SessionStatus) => until(() => m.get(id)?.status === want, `${id} is ${want}`);

type UserChat = Extract<ChatMessage, { role: "user" }>;
const waitingOf = (m: SessionManager, id: string) => m.waiting(id) as UserChat[];
const userTexts = (m: SessionManager, id: string) => m.snapshot(id).flatMap((x) => (x.role === "user" ? [x.text] : []));

/** Every text the model got from the user in call `n` (0-based), source marks included. */
function modelUserTexts(llm: FakeLlm, n: number): string[] {
  return llm.calls[n]!.messages.flatMap((x: Context["messages"][number]) =>
    x.role !== "user" ? [] : [typeof x.content === "string" ? x.content : x.content.map((c) => (c.type === "text" ? c.text : "")).join("")],
  );
}
const allModelTexts = (llm: FakeLlm) => llm.calls.flatMap((_, i) => modelUserTexts(llm, i));

describe("a follow-up taken back", () => {
  test("never reaches the model; the next one still does, in its place", async () => {
    const { llm, manager, events } = setup();
    const gate = deferred();
    llm.reply({ text: ["one"], gate: gate.promise }, { text: ["two"] }, { text: ["three"] });
    const s = await manager.create({ cwd, inPlace: true, prompt: "first", model: "m" });
    await llm.waitForCall(1);
    manager.prompt(s.id, "drop me");
    manager.prompt(s.id, "keep me");
    const [drop, keep] = waitingOf(manager, s.id);
    expect(drop!.text).toBe("drop me");
    expect(typeof drop!.waitingId).toBe("string");
    expect(typeof keep!.waitingId).toBe("string");
    expect(keep!.waitingId).not.toBe(drop!.waitingId);

    const before = events.length;
    const removed = manager.removeWaiting(s.id, drop!.waitingId!);
    expect({ text: removed.text, images: removed.images }).toEqual({ text: "drop me", images: [] });
    // Every client hears of it at once; the other one keeps its id.
    expect(events.slice(before).filter((e) => e.t === "waiting")).toEqual([{ t: "waiting", id: s.id, messages: [expect.objectContaining({ text: "keep me", waitingId: keep!.waitingId })], removed: expect.objectContaining({ role: "user", text: "drop me" }) }]);

    gate.resolve();
    await status(manager, s.id, "done");
    expect(allModelTexts(llm)).not.toContain("drop me");
    expect(allModelTexts(llm)).toContain("keep me");
    expect(userTexts(manager, s.id)).toEqual(["first", "keep me"]);
    // Removed once: a second try finds nothing.
    expect(() => manager.removeWaiting(s.id, drop!.waitingId!)).toThrow(expect.objectContaining({ code: "waiting_gone" }));
  });

  test("the only follow-up taken back: the turn ends without another request", async () => {
    const { llm, manager } = setup();
    const gate = deferred();
    llm.reply({ text: ["one"], gate: gate.promise }, { text: ["never"] });
    const s = await manager.create({ cwd, inPlace: true, prompt: "first", model: "m" });
    await llm.waitForCall(1);
    manager.prompt(s.id, "drop me");
    manager.removeWaiting(s.id, waitingOf(manager, s.id)[0]!.waitingId!);
    gate.resolve();
    await status(manager, s.id, "done");
    expect(llm.calls).toHaveLength(1);
    expect(userTexts(manager, s.id)).toEqual(["first"]);
  });

  test("a message the model already took is refused, and nothing changes", async () => {
    const { llm, manager } = setup();
    const gate = deferred();
    const second = deferred();
    llm.reply({ text: ["one"], gate: gate.promise }, { text: ["two"], gate: second.promise });
    const s = await manager.create({ cwd, inPlace: true, prompt: "first", model: "m" });
    await llm.waitForCall(1);
    manager.prompt(s.id, "taken");
    const { waitingId } = waitingOf(manager, s.id)[0]!;
    gate.resolve();
    // The agent took it: in the transcript, the model reads it now.
    await llm.waitForCall(2);
    expect(userTexts(manager, s.id)).toEqual(["first", "taken"]);
    expect(() => manager.removeWaiting(s.id, waitingId!)).toThrow(expect.objectContaining({ code: "waiting_gone", params: { id: s.id, waitingId } }));
    second.resolve();
    await status(manager, s.id, "done");
    expect(userTexts(manager, s.id)).toEqual(["first", "taken"]);
    expect(modelUserTexts(llm, 1)).toContain("taken");
  });

  test("an unknown id, an ended turn and a deleted session are refused", async () => {
    const { llm, manager } = setup();
    llm.reply({ text: ["one"] });
    const s = await manager.create({ cwd, inPlace: true, prompt: "first", model: "m" });
    await status(manager, s.id, "done");
    expect(() => manager.removeWaiting(s.id, "nope")).toThrow(expect.objectContaining({ code: "waiting_gone" }));
    expect(() => manager.removeWaiting(s.id, 42 as never)).toThrow(expect.objectContaining({ code: "waiting_gone" }));
    await manager.delete(s.id);
    expect(() => manager.removeWaiting(s.id, "nope")).toThrow(expect.objectContaining({ code: "unknown_session" }));
  });

  test("gives back its pictures with their data; its files stay (a freed name could go to another picture)", async () => {
    const { llm, manager, events } = setup();
    llm.reply({ hang: true });
    const s = await manager.create({ cwd, inPlace: true, prompt: "first", model: "m" });
    await llm.waitForCall(1);
    const image: PromptImage = { name: "shot.png", mimeType: "image/png", data: PNG };
    manager.prompt(s.id, "look", [image]);
    manager.prompt(s.id, "keep", [{ ...image, name: "other.png" }]);
    const dir = join(root, "home", "images", s.id);
    expect(existsSync(join(dir, "shot.png"))).toBe(true);
    const removed = manager.removeWaiting(s.id, waitingOf(manager, s.id)[0]!.waitingId!);
    expect({ text: removed.text, images: removed.images }).toEqual({ text: "look", images: [{ name: "shot.png", mimeType: "image/png", data: PNG }] });
    // The event names the message for every client, its picture without the data (protocol 60, REL-242).
    const said = events.findLast((e) => e.t === "waiting" && e.id === s.id && e.removed !== undefined);
    expect(said).toMatchObject({ messages: [{ text: "keep" }], removed: { role: "user", text: "look", images: [{ name: "shot.png", mimeType: "image/png" }] } });
    expect(JSON.stringify(said?.t === "waiting" && said.removed)).not.toContain(PNG);
    expect(await removed.saved).toBe(true);
    expect(existsSync(join(dir, "shot.png"))).toBe(true);
    // Resent from the input: a picture of its own name, never the old one's.
    manager.prompt(s.id, "look", [image]);
    const again = waitingOf(manager, s.id).at(-1)!;
    expect(again.images?.[0]?.name).not.toBe("shot.png");
    manager.abort(s.id);
    await status(manager, s.id, "stopped");
    // The removed one is not in the transcript after the stop (REL-228 keeps only what still waits): the resent one is.
    expect(userTexts(manager, s.id)).toEqual(["first", "keep", "look"]);
  });

  test("while a stopped turn settles, a message kept for the transcript may still go", async () => {
    const { llm, manager } = setup();
    llm.reply({ hang: true });
    const s = await manager.create({ cwd, inPlace: true, prompt: "first", model: "m" });
    await llm.waitForCall(1);
    manager.prompt(s.id, "drop me");
    manager.prompt(s.id, "keep me");
    const [drop] = waitingOf(manager, s.id);
    manager.abort(s.id);
    manager.removeWaiting(s.id, drop!.waitingId!);
    await status(manager, s.id, "stopped");
    expect(userTexts(manager, s.id)).toEqual(["first", "keep me"]);
  });
});

describe("a turn waiting for its server", () => {
  test("a prompt it would go on with is taken back; with none left it goes on with «continue»", async () => {
    const { llm, manager } = setup();
    let online = false;
    manager.setConnectionProbe("local", async () => online);
    llm.reply({ error: "fetch failed: ECONNREFUSED" }, { text: ["answered"] });
    const s = await manager.create({ cwd, inPlace: true, prompt: "first", model: "m" });
    await until(() => manager.get(s.id)?.queueReason?.code === "connection_offline", "waits for its server");
    manager.prompt(s.id, "drop me");
    const [drop] = waitingOf(manager, s.id);
    expect(typeof drop!.waitingId).toBe("string");
    manager.removeWaiting(s.id, drop!.waitingId!);
    expect(manager.waiting(s.id)).toEqual([]);
    online = true;
    manager.setConnectionOnline("local", true);
    await status(manager, s.id, "done");
    expect(allModelTexts(llm)).not.toContain("drop me");
    expect(userTexts(manager, s.id)).not.toContain("drop me");
  });
});

describe("in a chip", () => {
  beforeEach(async () => {
    await gitOk(cwd, ["init", "-q", "-b", "main"]);
    await writeFile(join(cwd, "a.txt"), "base\n");
    await gitOk(cwd, ["add", "-A"]);
    await gitOk(cwd, ["commit", "-q", "-m", "initial"]);
  });

  /** One scripted LLM per first message: the parent's (`parent`) and the chip's (its brief). */
  function routed() {
    const byFirst = new Map<string, FakeLlm>();
    const firstText = (ctx: Context): string => {
      const m = ctx.messages[0];
      if (!m || m.role !== "user") return "";
      const text = typeof m.content === "string" ? m.content : m.content.map((c) => (c.type === "text" ? c.text : "")).join("");
      return text.replace(/^\[from parent "[^\n]*\]\n/, "");
    };
    const llm = (key: string): FakeLlm => {
      let l = byFirst.get(key);
      if (!l) byFirst.set(key, (l = createFakeLlm()));
      return l;
    };
    const streamFn: StreamFn = (model, ctx, o) => llm(firstText(ctx)).streamFn(model, ctx, o);
    return { llm, streamFn };
  }

  test("the user's follow-up goes, the parent's steering has no handle and still reaches the chip", async () => {
    const r = routed();
    const { manager } = setup({ streamFn: r.streamFn });
    r.llm("parent").reply({ text: ["started"] });
    const p = await manager.create({ cwd, prompt: "parent", model: "m" });
    await status(manager, p.id, "done");
    const gate = deferred();
    r.llm("brief").reply({ text: ["working"], gate: gate.promise }, { text: ["steered"] }, { text: ["done"] });
    const chip = await manager.startTask(p.id, { title: "Chip", brief: "brief" });
    await r.llm("brief").waitForCall(1);

    expect(manager.messageTask(p.id, chip.id, "from the parent").steered).toBe(true);
    manager.prompt(chip.id, "from the user");
    const waiting = waitingOf(manager, chip.id);
    // Steering first, then follow-ups; only the user's own words can be taken back.
    expect(waiting.map((w) => [w.origin?.kind ?? "user", w.waitingId !== undefined])).toEqual([
      ["parent", false],
      ["user", true],
    ]);
    manager.removeWaiting(chip.id, waiting[1]!.waitingId!);
    gate.resolve();
    await status(manager, chip.id, "done");
    const seen = allModelTexts(r.llm("brief"));
    expect(seen.some((t) => t.endsWith("from the parent"))).toBe(true);
    expect(seen).not.toContain("from the user");
  });
});

describe("restart", () => {
  test("a message taken back does not come back after a restart", async () => {
    const store = new SessionStore<SessionRecord>(join(root, "home", "sessions"));
    const llm = createFakeLlm();
    llm.reply({ hang: true });
    const { manager } = setup({ llm, store });
    const s = await manager.create({ cwd, inPlace: true, prompt: "first", model: "m" });
    await llm.waitForCall(1);
    manager.prompt(s.id, "drop me");
    manager.prompt(s.id, "keep me");
    await manager.removeWaiting(s.id, waitingOf(manager, s.id)[0]!.waitingId!).saved;
    await manager.shutdown();
    managers.splice(managers.indexOf(manager), 1);

    const again = new SessionManager({ streamFn: createFakeLlm().streamFn, modelFactory: (id) => localModel(id, 100_000, "http://llm.test/v1"), toolsFactory: () => [], store });
    managers.push(again);
    await again.restore();
    expect(userTexts(again, s.id)).toEqual(["first", "keep me"]);
    const saved = (await store.load()).find((x) => x.id === s.id)!;
    const savedTexts = saved.messages.flatMap((m: AgentMessage) => (m.role === "user" ? [typeof m.content === "string" ? m.content : ""] : []));
    expect(savedTexts).not.toContain("drop me");
  });
});

describe("QueuedAgent", () => {
  test("steering: the one taken out never reaches the model, the others keep their order", async () => {
    const llm = createFakeLlm();
    const gate = deferred();
    llm.reply({ text: ["one"], gate: gate.promise }, { text: ["two"] }, { text: ["three"] });
    const agent = new QueuedAgent({ initialState: { model: localModel("m", 100_000, "http://llm.test/v1"), systemPrompt: "", tools: [] }, streamFn: llm.streamFn });
    agent.subscribe((e) => {
      if (e.type === "message_start") agent.taken(e.message);
    });
    const msg = (text: string): AgentMessage => ({ role: "user", content: text, timestamp: Date.now() });
    const run = agent.prompt(msg("first"));
    await llm.waitForCall(1);
    const [a, b, c] = [msg("a"), msg("b"), msg("c")];
    agent.steer(a);
    agent.steer(b);
    agent.steer(c);
    expect(agent.removeQueued(b)).toBe(true);
    expect(agent.removeQueued(b)).toBe(false);
    gate.resolve();
    await run;
    expect(llm.calls).toHaveLength(3);
    expect(modelUserTexts(llm, 2)).toEqual(["first", "a", "c"]);
    // Taken by the agent: no longer in its queue.
    expect(agent.removeQueued(a)).toBe(false);
  });

  test("follow-ups and a cleared queue", () => {
    const agent = new QueuedAgent();
    const m: AgentMessage = { role: "user", content: "x", timestamp: 1 };
    agent.followUp(m);
    expect(agent.hasQueuedMessages()).toBe(true);
    expect(agent.removeQueued(m)).toBe(true);
    expect(agent.hasQueuedMessages()).toBe(false);
    agent.followUp(m);
    agent.clearAllQueues();
    expect(agent.removeQueued(m)).toBe(false);
  });
});

describe("protocol", () => {
  test("version 59 and the compat check", () => {
    expect(PROTOCOL_VERSION).toBeGreaterThanOrEqual(WAITING_REMOVE_PROTOCOL);
    expect(supportsWaitingRemove(compareProtocol(59))).toBe(true);
    expect(supportsWaitingRemove(compareProtocol(58))).toBe(false);
    expect(supportsWaitingRemove(null)).toBe(false);
  });

  test("`waiting.remove` over the socket: `waitingRemoved`, then `waiting_gone` with the reqId", async () => {
    const { llm, manager } = setup();
    llm.reply({ hang: true });
    const server = startServer({ manager, port: 0, probeModels: async () => ({ online: true, models: [{ id: "m", contextWindow: 100_000 }] }), llmUrl: "http://llm.test/v1", token: TEST_TOKEN });
    servers.push(server);
    const client = await TestClient.connect(server.url);
    clients.push(client);
    client.send({ t: "hello", token: TEST_TOKEN });
    await client.waitFor("init");
    const s = await manager.create({ cwd, inPlace: true, prompt: "first", model: "m" });
    await llm.waitForCall(1);
    manager.prompt(s.id, "drop me");
    const waitingId = waitingOf(manager, s.id)[0]!.waitingId!;
    client.send({ t: "waiting.remove", reqId: "r1", id: s.id, waitingId });
    expect(await client.waitFor("waitingRemoved")).toEqual({ t: "waitingRemoved", reqId: "r1", id: s.id, waitingId, text: "drop me" });
    client.send({ t: "waiting.remove", reqId: "r2", id: s.id, waitingId });
    expect(await client.waitFor("error")).toMatchObject({ t: "error", reqId: "r2", code: "waiting_gone", params: { id: s.id, waitingId } });
    manager.abort(s.id);
  });
});
