// A chip's progress notes to its parent (TALK-122, SPEC 5.3): `notify_parent`. Notes wait without waking the
// parent and come at the start of its next turn (or with the chip's report); limits; restart.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StreamFn } from "@mariozechner/pi-agent-core";
import type { Context } from "@mariozechner/pi-ai";
import { gitOk } from "./git.ts";
import { localModel } from "./models.ts";
import { type ChatMessage, type ServerMessage, type SessionStatus } from "./protocol.ts";
import { SessionManager, type SessionManagerOptions, type SessionRecord } from "./sessions.ts";
import { SessionStore } from "./store.ts";
import { createFakeLlm, deferred, type FakeLlm } from "./testing/fake-llm.ts";
import { MAX_NOTE_LENGTH, MAX_PARENT_NOTES } from "./tools/notify-parent.ts";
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
  root = await realpath(await mkdtemp(join(tmpdir(), "gremlin-notes-")));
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

/** The text of the last tool result the model got in call `n` (0-based). */
function lastResultText(llm: FakeLlm, n: number): string {
  const msgs = llm.calls[n]!.messages;
  const r = msgs.findLast((m) => m.role === "toolResult");
  if (!r || r.role !== "toolResult") return "";
  return r.content.map((c) => (c.type === "text" ? c.text : "")).join("");
}

const notify = (text: string) => ({ name: "notify_parent", args: { text } });
const askParent = (args: Record<string, unknown>) => ({ name: "ask_parent", args });

/** A parent that finished its first turn, and its chip `brief` (the chip's LLM key). */
async function parentWithChip(m: SessionManager, brief: string) {
  const p = await m.create({ cwd, prompt: "parent", model: "m", permissionMode: "ask" });
  await settled(m, p.id);
  const chip = await m.startTask(p.id, { title: "Chip", brief });
  return { p, chip };
}

/** A model-facing message's text. */
function textOfMessage(m: Context["messages"][number]): string {
  if (m.role === "assistant") return "";
  return typeof m.content === "string" ? m.content : (m.content as { type: string; text?: string }[]).map((c) => c.text ?? "").join("");
}

const userTexts = (m: SessionManager, id: string) => m.snapshot(id).filter((x): x is Extract<ChatMessage, { role: "user" }> => x.role === "user");

describe("notify_parent", () => {
  test("only chips get it, always allowed (no permission in ask mode)", async () => {
    const { manager, llm } = setup();
    llm("tools").reply({ toolCalls: [notify("started")] }, { text: ["done"] });
    const { chip } = await parentWithChip(manager, "tools");
    await settled(manager, chip.id);
    expect(llm("tools").calls[0]!.tools?.map((t) => t.name)).toContain("notify_parent");
    expect(llm("parent").calls[0]!.tools?.map((t) => t.name)).not.toContain("notify_parent");
    const [result] = toolResults(manager, chip.id);
    expect(result).toMatchObject({ toolName: "notify_parent", isError: false });
  });

  test("notes do not wake the parent: they wait and open its next turn, marked with their source", async () => {
    const { manager, llm, events } = setup();
    const gate = deferred();
    llm("work").reply({ toolCalls: [notify("  The task is bigger than the brief  ")] }, { toolCalls: [notify("Started the review")] }, { gate: gate.promise, text: ["done"] });
    const { p, chip } = await parentWithChip(manager, "work");
    await until(() => llm("work").calls.length >= 3, "chip sent both notes");
    // The chip's card shows the latest note at once.
    const meta = manager.get(chip.id)!;
    expect(meta.parentNote?.text).toBe("Started the review");
    expect(events.some((e) => e.t === "session" && e.session.id === chip.id && e.session.parentNote?.text === "Started the review")).toBe(true);
    // The idle parent was not woken.
    await Bun.sleep(30);
    expect(llm("parent").calls).toHaveLength(1);
    expect(manager.get(p.id)!.status).toBe("done");
    expect(userTexts(manager, p.id).some((m) => m.origin?.kind === "taskNote")).toBe(false);

    // The user's next message: the notes come first, in order, then the message.
    manager.prompt(p.id, "what now?");
    await until(() => llm("parent").calls.length >= 2, "parent's next turn");
    const seen = llm("parent").calls[1]!.messages.slice(-3).map(textOfMessage);
    expect(seen[0]!.startsWith(`[from task "Chip" (id ${chip.id})]\n`)).toBe(true);
    expect(seen[0]).toContain("A progress note from the task");
    expect(seen[0]).toContain("The task is bigger than the brief");
    expect(seen[1]).toContain("Started the review");
    expect(seen[2]).toBe("what now?");
    await settled(manager, p.id);
    const notes = userTexts(manager, p.id).filter((m) => m.origin?.kind === "taskNote");
    expect(notes.map((m) => m.origin)).toEqual([
      { kind: "taskNote", taskId: chip.id, title: "Chip", text: "The task is bigger than the brief" },
      { kind: "taskNote", taskId: chip.id, title: "Chip", text: "Started the review" },
    ]);
    expect(notes[0]!.source).toEqual({ kind: "chip", sessionId: chip.id, title: "Chip" });
    // The client gets the text without the model's mark.
    expect(notes[0]!.text.startsWith("[from task")).toBe(false);
    // Delivered once.
    manager.prompt(p.id, "again");
    await until(() => llm("parent").calls.length >= 3, "third turn");
    await settled(manager, p.id);
    expect(userTexts(manager, p.id).filter((m) => m.origin?.kind === "taskNote")).toHaveLength(2);
    gate.resolve();
    await settled(manager, chip.id);
  });

  test("notes come with the chip's report, before it", async () => {
    const { manager, llm } = setup();
    llm("report").reply({ toolCalls: [notify("Half way")] }, { text: ["All done"] });
    const { p, chip } = await parentWithChip(manager, "report");
    await settled(manager, chip.id);
    await until(() => llm("parent").calls.length >= 2, "parent's turn with the report");
    await settled(manager, p.id);
    const kinds = userTexts(manager, p.id).map((m) => m.origin?.kind ?? "user");
    expect(kinds.slice(-2)).toEqual(["taskNote", "taskReport"]);
    const seen = llm("parent").calls[1]!.messages.slice(-2).map(textOfMessage);
    expect(seen[0]).toContain("Half way");
    expect(seen[1]).toContain("All done");
  });

  test("notes come with the chip's question to the parent", async () => {
    const { manager, llm } = setup();
    llm("ask").reply({ toolCalls: [notify("Found two options")] }, { toolCalls: [askParent({ question: "Which one?" })] }, { text: ["ok"] });
    const { p, chip } = await parentWithChip(manager, "ask");
    await until(() => manager.get(chip.id)?.questionRequest, "chip asks");
    await until(() => llm("parent").calls.length >= 2, "parent's turn with the question");
    const kinds = userTexts(manager, p.id).map((m) => m.origin?.kind ?? "user");
    expect(kinds.slice(-2)).toEqual(["taskNote", "taskQuestion"]);
    await settled(manager, p.id);
    manager.messageTask(p.id, chip.id, "the first");
    await settled(manager, chip.id);
  });

  test("a running parent: notes stay out of its turn (no request each) and open its next one, oldest first", async () => {
    const { manager, llm } = setup();
    const gate = deferred();
    const chipGate = deferred();
    llm("busy").reply({ toolCalls: [notify("first")] }, { toolCalls: [notify("second")] }, { gate: chipGate.promise, text: ["chip done"] });
    const { p, chip } = await parentWithChip(manager, "busy");
    llm("parent").reply({ gate: gate.promise, text: ["busy"] });
    manager.prompt(p.id, "more work");
    await until(() => manager.get(p.id)?.status === "running", "parent runs");
    await until(() => llm("busy").calls.length >= 3, "chip sent both notes");
    chipGate.resolve();
    await settled(manager, chip.id);
    // The chip's report came as a follow-up of the running turn; the notes did not.
    gate.resolve();
    await settled(manager, p.id);
    // The report was read in that turn, without the notes.
    expect(userTexts(manager, p.id).map((m) => m.origin?.kind ?? "user").slice(-2)).toEqual(["user", "taskReport"]);
    const before = llm("parent").calls.length;
    expect(llm("parent").calls.flatMap((c) => c.messages.map(textOfMessage)).some((t) => t.includes("A progress note"))).toBe(false);
    manager.prompt(p.id, "next");
    await until(() => llm("parent").calls.length > before, "next turn");
    const seen = llm("parent").calls[before]!.messages.slice(-3).map(textOfMessage);
    expect(seen[0]).toContain("first");
    expect(seen[1]).toContain("second");
    expect(seen[2]).toBe("next");
    await settled(manager, p.id);
  });

  test("a chip deleted while its parent is idle: its notes go into the history before its last report", async () => {
    const { manager, llm } = setup();
    llm("del").reply({ toolCalls: [notify("working on it")] }, { gate: new Promise(() => {}), text: ["never"] });
    const { p, chip } = await parentWithChip(manager, "del");
    await until(() => llm("del").calls.length >= 2, "note sent");
    await manager.delete(chip.id);
    const kinds = userTexts(manager, p.id).map((m) => m.origin?.kind ?? "user");
    expect(kinds.slice(-2)).toEqual(["taskNote", "taskReport"]);
    expect(manager.get(p.id)!.status).toBe("done");
  });

  test("«Продолжить» of a stopped parent goes on with its turn: notes wait for the next new turn", async () => {
    const { manager, llm } = setup();
    const chipGate = deferred();
    llm("resume").reply({ toolCalls: [notify("news")] }, { gate: chipGate.promise, text: ["chip done"] });
    const { p, chip } = await parentWithChip(manager, "resume");
    llm("parent").reply({ gate: new Promise(() => {}), text: ["never"] });
    manager.prompt(p.id, "long work");
    await until(() => manager.get(p.id)?.status === "running", "parent runs");
    manager.abort(p.id);
    await settled(manager, p.id);
    await until(() => llm("resume").calls.length >= 2, "note sent");
    manager.resume(p.id);
    await until(() => llm("parent").calls.length >= 3, "resumed turn");
    await settled(manager, p.id);
    expect(userTexts(manager, p.id).some((m) => m.origin?.kind === "taskNote")).toBe(false);
    manager.prompt(p.id, "new turn");
    await until(() => llm("parent").calls.length >= 4, "new turn");
    expect(textOfMessage(llm("parent").calls[3]!.messages.at(-2)!)).toContain("news");
    await settled(manager, p.id);
    chipGate.resolve();
    await settled(manager, chip.id);
  });

  test("a message to a parent waiting for its server goes on with the cut turn: notes wait for the next new turn (TALK-123)", async () => {
    const { manager, llm } = setup();
    const noteGate = deferred();
    const chipGate = deferred();
    llm("outage").reply({ gate: noteGate.promise, toolCalls: [notify("news")] }, { gate: chipGate.promise, text: ["chip done"] });
    const { p, chip } = await parentWithChip(manager, "outage");
    manager.setConnectionProbe("local", async () => false);
    llm("parent").reply({ error: "fetch failed: ECONNREFUSED" }, { text: ["went on"] }, { text: ["new turn"] });
    manager.prompt(p.id, "long work");
    await until(() => manager.get(p.id)?.queueReason?.code === "connection_offline", "parent waits for its server");
    // The note comes while the parent's turn waits for its server.
    noteGate.resolve();
    await until(() => llm("outage").calls.length >= 2, "note sent");
    // The user's message joins the cut turn: the note must not come with it.
    manager.prompt(p.id, "and also this");
    manager.setConnectionOnline("local", true);
    await until(() => llm("parent").calls.length >= 3, "the turn goes on");
    await settled(manager, p.id);
    expect(llm("parent").calls[2]!.messages.map(textOfMessage).some((t) => t.includes("A progress note"))).toBe(false);
    expect(userTexts(manager, p.id).some((m) => m.origin?.kind === "taskNote")).toBe(false);
    manager.prompt(p.id, "next");
    await until(() => llm("parent").calls.length >= 4, "next new turn");
    expect(textOfMessage(llm("parent").calls[3]!.messages.at(-2)!)).toContain("news");
    await settled(manager, p.id);
    chipGate.resolve();
    await settled(manager, chip.id);
  });

  test(`limits: at most ${MAX_NOTE_LENGTH} characters and ${MAX_PARENT_NOTES} notes per turn, then an error the model reads`, async () => {
    const { manager, llm } = setup();
    const many = Array.from({ length: MAX_PARENT_NOTES + 1 }, (_, i) => notify(`note ${i + 1}`));
    llm("limits").reply({ toolCalls: [notify("x".repeat(MAX_NOTE_LENGTH + 1)), notify("   ")] }, { toolCalls: many }, { text: ["done"] });
    const { p, chip } = await parentWithChip(manager, "limits");
    await settled(manager, chip.id);
    const results = toolResults(manager, chip.id);
    expect(results).toHaveLength(2 + MAX_PARENT_NOTES + 1);
    expect(results[0]!.isError).toBe(true);
    expect(results[0]!.text).toContain(`at most ${MAX_NOTE_LENGTH}`);
    expect(results[1]!.isError).toBe(true);
    expect(results.slice(2, 2 + MAX_PARENT_NOTES).every((r) => !r.isError)).toBe(true);
    const last = results.at(-1)!;
    expect(last.isError).toBe(true);
    expect(last.text).toContain("the limit");
    // A note of exactly the limit is fine; the too long and the empty one never reach the parent.
    await until(() => llm("parent").calls.length >= 2, "parent's turn with the report");
    await settled(manager, p.id);
    const notes = userTexts(manager, p.id).filter((m) => m.origin?.kind === "taskNote");
    expect(notes.map((m) => (m.origin as { text: string }).text)).toEqual(Array.from({ length: MAX_PARENT_NOTES }, (_, i) => `note ${i + 1}`));
    // A new turn of the chip counts anew.
    llm("limits").reply({ toolCalls: [notify("y".repeat(MAX_NOTE_LENGTH))] }, { text: ["again"] });
    manager.messageTask(p.id, chip.id, "one more");
    await settled(manager, chip.id);
    expect(toolResults(manager, chip.id).at(-1)!.isError).toBe(false);
  });
});

describe("restart", () => {
  test("notes the parent has not read survive a restart and come at its next turn; the chip keeps its latest note", async () => {
    const store = new SessionStore<SessionRecord>(join(root, "sessions"));
    const first = setup({ store });
    first.llm("crash").reply({ toolCalls: [notify("Before the crash")] }, { gate: new Promise(() => {}), text: ["never"] });
    const { p, chip } = await parentWithChip(first.manager, "crash");
    await until(() => first.llm("crash").calls.length >= 2, "note sent");
    await until(() => {
      try {
        const rec = JSON.parse(readFileSync(join(root, "sessions", `${p.id}.json`), "utf8")) as SessionRecord;
        const c = JSON.parse(readFileSync(join(root, "sessions", `${chip.id}.json`), "utf8")) as SessionRecord;
        return rec.taskNotes?.length === 1 && c.parentNote?.text === "Before the crash";
      } catch {
        return false;
      }
    }, "saved");
    const second = setup({ store });
    await second.manager.restore();
    expect(second.manager.get(chip.id)!.parentNote?.text).toBe("Before the crash");
    second.manager.prompt(p.id, "status?");
    await until(() => second.llm("parent").calls.length >= 1, "parent's turn after the restart");
    await settled(second.manager, p.id);
    const notes = userTexts(second.manager, p.id).filter((m) => m.origin?.kind === "taskNote");
    expect(notes).toHaveLength(1);
    expect(textOfMessage(second.llm("parent").calls[0]!.messages.at(-2)!)).toContain("Before the crash");
  });
});
