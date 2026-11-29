// A chip the user starts by hand from selected text (POLISH-080): `startChip` on the wire and in the manager.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StreamFn } from "@mariozechner/pi-agent-core";
import type { Context } from "@mariozechner/pi-ai";
import { chipBrief, cleanChipTitle, fallbackChipTitle, QUOTE_ONLY_NOTE } from "./chip-start.ts";
import { DaemonError } from "./errors.ts";
import { gitOk } from "./git.ts";
import { localModel } from "./models.ts";
import { compareProtocol, supportsStartChip } from "./protocol-compat.ts";
import { PROTOCOL_VERSION, type MessageOrigin, type SessionStatus } from "./protocol.ts";
import { startServer, type DaemonServer } from "./server.ts";
import { SessionManager, type SessionManagerOptions } from "./sessions.ts";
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
let repo: string;
const managers: SessionManager[] = [];
const servers: DaemonServer[] = [];
const clients: TestClient[] = [];

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "gremlin-chip-start-")));
  repo = join(root, "repo");
  await mkdir(repo);
  await gitOk(repo, ["init", "-q", "-b", "main"]);
  await writeFile(join(repo, "a.txt"), "base\n");
  await gitOk(repo, ["add", "-A"]);
  await gitOk(repo, ["commit", "-q", "-m", "initial"]);
});

afterEach(async () => {
  for (const c of clients.splice(0)) c.close();
  for (const s of servers.splice(0)) await s.stop();
  for (const m of managers.splice(0)) await m.shutdown();
  await rm(root, { recursive: true, force: true });
});

const text = (ctx: Context): string => {
  const m = ctx.messages[0];
  if (!m || m.role !== "user") return "";
  // A chip's brief starts with the parent's source mark (TALK-120): routed by the brief itself.
  return (typeof m.content === "string" ? m.content : m.content.map((c) => (c.type === "text" ? c.text : "")).join("")).replace(/^\[from parent "[^\n]*\]\n/, "");
};

/** The title requests go to `title`, a chip's turns to the LLM of its brief, the rest to `parent`. */
function routedLlm() {
  const parent = createFakeLlm();
  const title = createFakeLlm();
  const byBrief = new Map<string, FakeLlm>();
  const streamFn: StreamFn = (model, ctx, opts) => {
    if (ctx.systemPrompt?.startsWith("You name background tasks")) return title.streamFn(model, ctx, opts);
    return (byBrief.get(text(ctx)) ?? parent).streamFn(model, ctx, opts);
  };
  const chip = (brief: string): FakeLlm => {
    let llm = byBrief.get(brief);
    if (!llm) byBrief.set(brief, (llm = createFakeLlm()));
    return llm;
  };
  return { parent, title, chip, streamFn };
}

function setup(opts: Partial<SessionManagerOptions> = {}) {
  const llms = routedLlm();
  const manager = new SessionManager({
    streamFn: llms.streamFn,
    modelFactory: (id) => localModel(id, 4096, "http://llm.test/v1"),
    worktreesDir: join(root, "home", "worktrees"),
    scratchDir: join(root, "home", "scratch"),
    maxConcurrent: 10,
    ...opts,
  });
  managers.push(manager);
  return { ...llms, manager };
}

async function until<T>(fn: () => T | undefined | false, what: string): Promise<T> {
  for (let i = 0; i < 1000; i++) {
    const v = fn();
    if (v) return v;
    await Bun.sleep(2);
  }
  throw new Error(`timeout: ${what}`);
}

const FINAL: SessionStatus[] = ["done", "error", "stopped"];
const settled = (m: SessionManager, id: string) =>
  until(() => {
    const s = m.get(id);
    return s && FINAL.includes(s.status) ? s : undefined;
  }, `session ${id} settles`);

function reports(m: SessionManager, id: string): Extract<MessageOrigin, { kind: "taskReport" }>[] {
  return m.snapshot(id).flatMap((x) => (x.role === "user" && x.origin?.kind === "taskReport" ? [x.origin] : []));
}

async function rejection(p: Promise<unknown>): Promise<DaemonError> {
  try {
    await p;
  } catch (err) {
    if (err instanceof DaemonError) return err;
    throw err;
  }
  throw new Error("expected a rejection");
}

const QUOTE = "The cache is rebuilt on every request.\n\nIt should be kept between requests.";
const BRIEF = `> The cache is rebuilt on every request.\n>\n> It should be kept between requests.\n\nFix this in the server`;

describe("brief and title helpers", () => {
  test("the brief: the quote as markdown, then the text; no text: the note; no quote: the text", () => {
    expect(chipBrief(`${QUOTE}  \n\n`, "  Fix this in the server ")).toBe(BRIEF);
    expect(chipBrief("one line", "")).toBe(`> one line\n\n${QUOTE_ONLY_NOTE}`);
    expect(chipBrief("  \n ", "just text")).toBe("just text");
    expect(chipBrief("", "  ")).toBe("");
  });

  test("the fallback title: the first words of the text, else of the quote", () => {
    expect(fallbackChipTitle(QUOTE, "Fix this in the server")).toBe("Fix this in the server");
    expect(fallbackChipTitle(QUOTE, "  ")).toBe("The cache is rebuilt on every...");
    expect(fallbackChipTitle("short\nquote", "")).toBe("short quote");
  });

  test("the model's answer cleaned: label, quotes, markdown, a period, thinking; a sentence is no title", () => {
    expect(cleanChipTitle("Title: \"Keep the cache\".")).toBe("Keep the cache");
    expect(cleanChipTitle("**Кэш между запросами**\n\nmore")).toBe("Кэш между запросами");
    expect(cleanChipTitle("<think>let me see</think>\n«Fix cache»")).toBe("Fix cache");
    expect(cleanChipTitle("<think>never closed")).toBe("");
    expect(cleanChipTitle("   ")).toBe("");
    expect(cleanChipTitle("This is a very long answer that is clearly a sentence and not a title at all")).toBe("");
  });

  test("protocol 4 starts chips by hand; older daemons do not", () => {
    expect(PROTOCOL_VERSION).toBeGreaterThanOrEqual(4);
    expect(supportsStartChip(compareProtocol(4))).toBe(true);
    expect(supportsStartChip(compareProtocol(3))).toBe(false);
    expect(supportsStartChip(compareProtocol(undefined))).toBe(false);
    expect(supportsStartChip(null)).toBe(false);
  });
});

describe("startChip", () => {
  test("a chip from the parent's HEAD on its model, named by the parent's model; its result reaches the parent", async () => {
    const { manager, parent, title, chip } = setup();
    parent.reply({ text: ["Parent here."] }, { text: ["Noted the chip's result."] });
    const p = await manager.create({ cwd: repo, prompt: "work", model: "parent-model" });
    await settled(manager, p.id);
    title.reply({ text: ["Keep the cache"], usage: { input: 30, output: 4, totalTokens: 34 } });
    const gate = deferred();
    chip(BRIEF).reply({ gate: gate.promise, text: ["Kept the cache.\nTests pass."] });

    const created: string[] = [];
    const c = await manager.startChip(p.id, { quote: QUOTE, text: "Fix this in the server" }, (id) => created.push(id));
    expect(created).toEqual([c.id]);
    expect(c).toMatchObject({ parentId: p.id, title: "Keep the cache", branch: "agent/keep-the-cache", isolation: "worktree", model: { modelId: "parent-model" } });
    expect(await gitOk(c.cwd, ["rev-parse", "HEAD"])).toBe(await gitOk(p.cwd, ["rev-parse", "HEAD"]));
    // The title request: the parent's model, no tools, a small reply limit, the brief in it.
    expect(title.calls).toHaveLength(1);
    expect(title.calls[0]!.tools ?? []).toEqual([]);
    expect(text(title.calls[0]!)).toBe(`Task:\n\n${BRIEF}`);
    // Its tokens count to the parent.
    expect(manager.get(p.id)!.usage?.totalTokens).toBe(34);
    // The brief is the chip's first message, from the parent, as a chip of the model has it.
    expect(manager.snapshot(c.id)[0]).toMatchObject({ role: "user", text: BRIEF, origin: { kind: "parent", parentId: p.id } });
    expect(manager.listTasks(p.id).map((t) => t.id)).toEqual([c.id]);

    gate.resolve();
    await until(() => reports(manager, p.id).length === 1 && manager.get(p.id)!.status === "done", "the report");
    expect(reports(manager, p.id)[0]).toMatchObject({ taskId: c.id, title: "Keep the cache", status: "done", branch: "agent/keep-the-cache", recap: "Kept the cache.\nTests pass." });
  });

  test("the title falls back to the first words: an LLM error, an empty answer, a timeout", async () => {
    const { manager, parent, title } = setup({ chipTitleTimeoutMs: 50 });
    parent.reply({ text: ["ok"] });
    const p = await manager.create({ cwd: repo, prompt: "work", model: "m" });
    await settled(manager, p.id);

    title.reply({ error: "boom" }, { text: ["  "] }, { hang: true });
    const a = await manager.startChip(p.id, { quote: QUOTE, text: "Fix this in the server" });
    expect(a.title).toBe("Fix this in the server");
    const b = await manager.startChip(p.id, { quote: QUOTE, text: "" });
    expect(b.title).toBe("The cache is rebuilt on every...");
    expect(await until(() => manager.snapshot(b.id)[0], "b's brief")).toMatchObject({ text: `> The cache is rebuilt on every request.\n>\n> It should be kept between requests.\n\n${QUOTE_ONLY_NOTE}` });
    const started = Date.now();
    const c = await manager.startChip(p.id, { quote: "x", text: "Speed up the build step now please" });
    expect(c.title).toBe("Speed up the build step now...");
    expect(Date.now() - started).toBeLessThan(2000);
    expect(title.calls).toHaveLength(3);
  });

  test("at most 4 active chips, those being named included: chip_limit with its numbers", async () => {
    const { manager, parent, title, chip } = setup();
    parent.reply({ text: ["ok"] });
    const p = await manager.create({ cwd: repo, prompt: "work", model: "m" });
    await settled(manager, p.id);
    const gates = [0, 1, 2].map(() => deferred());
    for (const [i, g] of gates.entries()) chip(`task ${i}`).reply({ gate: g.promise, text: [`done ${i}`] });
    for (const i of [0, 1, 2]) await manager.startChip(p.id, { quote: "", text: `task ${i}` });
    // The fourth waits for its title: it holds the last place meanwhile.
    const named = deferred();
    title.reply({ gate: named.promise, text: ["Fourth"] });
    const fourth = manager.startChip(p.id, { quote: "", text: "task 3" });
    await title.waitForCall(4);
    const e = await rejection(manager.startChip(p.id, { quote: "", text: "task 4" }));
    expect(e.code).toBe("chip_limit");
    expect(e.params).toEqual({ id: p.id, active: 4, max: 4 });
    named.resolve();
    expect((await fourth).title).toBe("Fourth");
    expect(manager.listTasks(p.id)).toHaveLength(4);

    // A finished chip frees its place.
    gates[0]!.resolve();
    await settled(manager, manager.listTasks(p.id)[0]!.id);
    await manager.startChip(p.id, { quote: "", text: "task 5" });
    expect(manager.listTasks(p.id)).toHaveLength(5);
    for (const g of gates) g.resolve();
  });

  test("refused: a session without a folder, a chip, a folder outside git or without commits, nothing to do, an unknown session", async () => {
    const outside = join(root, "plain");
    await mkdir(outside);
    const { manager, parent, title } = setup();
    parent.reply({ text: ["ok"] }, { text: ["ok"] }, { text: ["ok"] }, { text: ["ok"] });
    const scratch = await manager.create({ cwd: "", scratch: true, prompt: "hi", model: "m" });
    await settled(manager, scratch.id);
    expect(await rejection(manager.startChip(scratch.id, { quote: "q", text: "t" }))).toMatchObject({ code: "scratch_chip", params: { id: scratch.id } });

    const plain = await manager.create({ cwd: outside, inPlace: true, prompt: "hi", model: "m" });
    await settled(manager, plain.id);
    expect(await rejection(manager.startChip(plain.id, { quote: "q", text: "t" }))).toMatchObject({ code: "not_git_repo", params: { path: outside } });
    expect(manager.listTasks(plain.id)).toEqual([]);
    // Refused before the model is asked for a title.
    expect(title.calls).toHaveLength(0);
    const empty = join(root, "empty");
    await mkdir(empty);
    await gitOk(empty, ["init", "-q", "-b", "main"]);
    const fresh = await manager.create({ cwd: empty, inPlace: true, prompt: "hi", model: "m" });
    await settled(manager, fresh.id);
    expect(await rejection(manager.startChip(fresh.id, { quote: "q", text: "t" }))).toMatchObject({ code: "no_commits" });
    expect(title.calls).toHaveLength(0);

    const p = await manager.create({ cwd: repo, prompt: "work", model: "m" });
    await settled(manager, p.id);
    const c = await manager.startChip(p.id, { quote: "q", text: "child" });
    expect(await rejection(manager.startChip(c.id, { quote: "q", text: "t" }))).toMatchObject({ code: "nested_chip", params: { id: c.id } });
    expect((await rejection(manager.startChip(p.id, { quote: " \n ", text: "  " }))).code).toBe("prompt_required");
    expect(await rejection(manager.startChip("nope", { quote: "q", text: "t" }))).toMatchObject({ code: "unknown_session", params: { id: "nope" } });
  });
});

describe("review fixes, round 2", () => {
  test("a quote of non-breaking spaces with no text is nothing to do; the title request keeps within the profile's reply length", async () => {
    expect(chipBrief("\u00a0\u00a0", "x")).toBe("x");
    const seen: number[] = [];
    const llms = routedLlm();
    const manager = new SessionManager({
      streamFn: (model, ctx, opts) => {
        if (ctx.systemPrompt?.startsWith("You name background tasks")) seen.push(opts?.maxTokens ?? -1);
        return llms.streamFn(model, ctx, opts);
      },
      modelFactory: (id) => localModel(id, 4096, "http://llm.test/v1"),
      worktreesDir: join(root, "home", "worktrees"),
      maxConcurrent: 10,
      prepareRun: async (_c, modelId) => ({ model: localModel(modelId, 4096, "http://llm.test/v1"), run: { maxTokens: 64, reasoning: false, editMode: "edit" as const, cacheRetention: "none" as const } }),
    });
    managers.push(manager);
    llms.parent.reply({ text: ["ok"] });
    const p = await manager.create({ cwd: repo, prompt: "work", model: "m" });
    await settled(manager, p.id);
    expect((await rejection(manager.startChip(p.id, { quote: "\u00a0 \u00a0", text: "" }))).code).toBe("prompt_required");
    expect(llms.title.calls).toHaveLength(0);
    llms.title.reply({ text: ["Short"] });
    expect((await manager.startChip(p.id, { quote: "q", text: "do it" })).title).toBe("Short");
    expect(seen).toEqual([64]);
  });
});

describe("startChip on the wire", () => {
  async function startDaemon() {
    const llms = routedLlm();
    const manager = new SessionManager({
      streamFn: llms.streamFn,
      modelFactory: (id) => localModel(id, 4096, "http://llm.test/v1"),
      worktreesDir: join(root, "home", "worktrees"),
      scratchDir: join(root, "home", "scratch"),
      maxConcurrent: 10,
      maxActiveTasks: 1,
    });
    managers.push(manager);
    const server = startServer({
      manager,
      port: 0,
      probeModels: async () => ({ online: true, models: [{ id: "m", contextWindow: 4096 }] }),
      llmUrl: "http://llm.test/v1",
      token: TEST_TOKEN,
    });
    servers.push(server);
    const client = await TestClient.connect(server.url);
    clients.push(client);
    client.send({ t: "hello", token: TEST_TOKEN });
    const init = await client.waitFor("init");
    return { ...llms, manager, client, init };
  }

  test("`created` comes before the chip's session; errors are codes with params; a bad frame is invalid_message", async () => {
    const d = await startDaemon();
    expect(d.init.protocolVersion).toBeGreaterThanOrEqual(4);
    d.parent.reply({ text: ["ok"] });
    d.client.send({ t: "create", reqId: "r1", cwd: repo, prompt: "go", model: "m" });
    const { id: pid } = await d.client.waitFor("created", (m) => m.reqId === "r1");
    await d.client.waitFor("session", (m) => m.session.id === pid && m.session.status === "done");

    d.title.reply({ text: ["Cache fix"] });
    d.chip(BRIEF).reply({ hang: true });
    d.client.send({ t: "startChip", reqId: "c1", id: pid, quote: QUOTE, text: "Fix this in the server" });
    const created = await d.client.waitFor("created", (m) => m.reqId === "c1");
    const chip = await d.client.waitFor("session", (m) => m.session.id === created.id);
    expect(d.client.received.indexOf(chip)).toBeGreaterThan(d.client.received.indexOf(created));
    expect(chip.session).toMatchObject({ parentId: pid, title: "Cache fix", branch: "agent/cache-fix" });

    // The limit here is 1.
    d.client.send({ t: "startChip", reqId: "c2", id: pid, quote: "q" });
    expect(await d.client.waitFor("error", (m) => m.reqId === "c2")).toMatchObject({ code: "chip_limit", params: { id: pid, active: 1, max: 1 } });
    d.client.send({ t: "startChip", reqId: "c3", id: pid, quote: 5 });
    expect(await d.client.waitFor("error", (m) => m.reqId === "c3")).toMatchObject({ code: "invalid_message" });
    d.client.send({ t: "startChip", reqId: "c4", id: created.id, quote: "q" });
    expect(await d.client.waitFor("error", (m) => m.reqId === "c4")).toMatchObject({ code: "nested_chip", params: { id: created.id } });
    d.manager.abort(created.id);
  });
});
