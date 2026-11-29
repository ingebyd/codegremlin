// TALK-120 with POLISH-121: messages between sessions that the model has not read yet are shown as waiting
// with their source, like they show once read: a parent's message to its chip, a chip's report and question.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StreamFn } from "@mariozechner/pi-agent-core";
import type { Context } from "@mariozechner/pi-ai";
import { gitOk } from "./git.ts";
import { localModel } from "./models.ts";
import type { ChatMessage, ServerMessage, SessionStatus } from "./protocol.ts";
import { SessionManager, type SessionManagerOptions } from "./sessions.ts";
import { createFakeLlm, deferred, type FakeLlm } from "./testing/fake-llm.ts";
import { createTools } from "./tools/index.ts";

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

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "gremlin-talk-waiting-")));
  cwd = join(root, "work");
  await mkdir(cwd);
  await gitOk(cwd, ["init", "-q", "-b", "main"]);
  await writeFile(join(cwd, "a.txt"), "base\n");
  await gitOk(cwd, ["add", "-A"]);
  await gitOk(cwd, ["commit", "-q", "-m", "initial"]);
});

afterEach(async () => {
  for (const m of managers.splice(0)) await m.shutdown();
  await rm(root, { recursive: true, force: true });
});

/** One scripted LLM per first message: a session whose first message is `key` uses `llm(key)`. */
function routedLlm() {
  const byFirst = new Map<string, FakeLlm>();
  const firstText = (ctx: Context): string => {
    const m = ctx.messages[0];
    if (!m || m.role !== "user") return "";
    // A chip's brief starts with the parent's source mark (TALK-120): routed by the brief itself.
    return (typeof m.content === "string" ? m.content : m.content.map((c) => (c.type === "text" ? c.text : "")).join("")).replace(/^\[from parent "[^\n]*\]\n/, "");
  };
  const llm = (key: string): FakeLlm => {
    let l = byFirst.get(key);
    if (!l) byFirst.set(key, (l = createFakeLlm()));
    return l;
  };
  const streamFn: StreamFn = (model, ctx, opts) => llm(firstText(ctx)).streamFn(model, ctx, opts);
  return { llm, streamFn };
}

function setup(opts: Partial<SessionManagerOptions> = {}) {
  const llms = routedLlm();
  const events: ServerMessage[] = [];
  const manager = new SessionManager({
    streamFn: llms.streamFn,
    modelFactory: (id) => localModel(id, 4096, "http://llm.test/v1"),
    toolsFactory: createTools,
    taskTools: false,
    worktreesDir: join(root, "home", "worktrees"),
    maxConcurrent: 10,
    ...opts,
  });
  manager.subscribe((m) => events.push(m));
  managers.push(manager);
  return { ...llms, manager, events };
}

const FINAL: SessionStatus[] = ["done", "error", "stopped"];

async function until<T>(fn: () => T | undefined | false, what: string): Promise<T> {
  for (let i = 0; i < 1500; i++) {
    const v = fn();
    if (v) return v;
    await Bun.sleep(2);
  }
  throw new Error(`timeout: ${what}`);
}

const settled = (m: SessionManager, id: string) =>
  until(() => {
    const s = m.get(id);
    return s && FINAL.includes(s.status) ? s : undefined;
  }, `session ${id} settles`);

const asked = (m: SessionManager, id: string) =>
  until(() => {
    const s = m.get(id);
    return s?.status === "waiting" && s.questionRequest ? s : undefined;
  }, `session ${id} asks`);

function toolResults(m: SessionManager, id: string): Extract<ChatMessage, { role: "toolResult" }>[] {
  return m.snapshot(id).filter((x): x is Extract<ChatMessage, { role: "toolResult" }> => x.role === "toolResult");
}
const askParent = (args: Record<string, unknown>) => ({ name: "ask_parent", args });

/** A parent that finished its first turn, and its chip `brief` (the chip's LLM key). */
async function parentWithChip(m: SessionManager, brief: string) {
  const p = await m.create({ cwd, prompt: "parent", model: "m", permissionMode: "ask" });
  await settled(m, p.id);
  const chip = await m.startTask(p.id, { title: "Chip", brief });
  return { p, chip };
}

/** A running parent: its next turn hangs on `gate`. */
async function busyParent(m: SessionManager, llm: (key: string) => FakeLlm, id: string, gate: Promise<void>) {
  llm("parent").reply({ gate, text: ["busy"] });
  m.prompt(id, "more work");
  await until(() => m.get(id)?.status === "running" && llm("parent").calls.length >= 2, "parent runs");
}

const waitingUser = (m: SessionManager, id: string) => m.waiting(id).filter((x): x is Extract<ChatMessage, { role: "user" }> => x.role === "user");

describe("waiting messages between sessions carry their source", () => {
  test("a chip's report to a running parent waits with the chip's source, the text without the model's mark", async () => {
    const { manager, llm, events } = setup();
    const chipGate = deferred();
    const gate = deferred();
    llm("report").reply({ gate: chipGate.promise, text: ["All done"] });
    const { p, chip } = await parentWithChip(manager, "report");
    await busyParent(manager, llm, p.id, gate.promise);
    chipGate.resolve();
    await settled(manager, chip.id);
    const [report] = await until(() => {
      const w = waitingUser(manager, p.id);
      return w.length > 0 ? w : undefined;
    }, "report waits");
    expect(report!.origin?.kind).toBe("taskReport");
    expect(report!.source).toEqual({ kind: "chip", sessionId: chip.id, title: "Chip" });
    expect(report!.text.startsWith("[from task")).toBe(false);
    // The event says the same.
    const sent = events.filter((e): e is Extract<ServerMessage, { t: "waiting" }> => e.t === "waiting" && e.id === p.id).at(-1);
    expect(sent?.messages[0]).toMatchObject({ origin: { kind: "taskReport" }, source: { kind: "chip", sessionId: chip.id } });
    gate.resolve();
    await settled(manager, p.id);
    expect(manager.waiting(p.id)).toEqual([]);
  });

  test("a parent's message to a running chip waits with the parent's source", async () => {
    const { manager, llm } = setup();
    const chipGate = deferred();
    llm("steer").reply({ gate: chipGate.promise, text: ["working"] }, { text: ["done"] });
    const { p, chip } = await parentWithChip(manager, "steer");
    await until(() => manager.get(chip.id)?.status === "running" && llm("steer").calls.length >= 1, "chip runs");
    manager.messageTask(p.id, chip.id, "also check the tests");
    const [msg] = waitingUser(manager, chip.id);
    expect(msg).toMatchObject({ text: "also check the tests", origin: { kind: "parent", parentId: p.id } });
    expect(msg!.source).toMatchObject({ kind: "parent", sessionId: p.id });
    chipGate.resolve();
    await settled(manager, chip.id);
    expect(manager.waiting(chip.id)).toEqual([]);
  });

  test("a chip's question to a running parent waits with the chip's source", async () => {
    const { manager, llm } = setup();
    const gate = deferred();
    const chipGate = deferred();
    llm("ask").reply({ gate: chipGate.promise, toolCalls: [askParent({ question: "Which one?" })] }, { text: ["ok"] });
    const { p, chip } = await parentWithChip(manager, "ask");
    await busyParent(manager, llm, p.id, gate.promise);
    chipGate.resolve();
    const [question] = await until(() => {
      const w = waitingUser(manager, p.id);
      return w.length > 0 ? w : undefined;
    }, "question waits");
    expect(question!.origin?.kind).toBe("taskQuestion");
    expect(question!.source).toEqual({ kind: "chip", sessionId: chip.id, title: "Chip" });
    gate.resolve();
    await settled(manager, p.id);
    manager.messageTask(p.id, chip.id, "the first");
    await settled(manager, chip.id);
  });
});
