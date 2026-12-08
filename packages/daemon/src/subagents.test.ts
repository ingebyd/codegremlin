// Background subagents (CHIP-217): start_subagent, list_subagents, reports to the parent, limits, stop, restart.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StreamFn } from "@mariozechner/pi-agent-core";
import type { Context } from "@mariozechner/pi-ai";
import { gitOk } from "./git.ts";
import { localModel } from "./models.ts";
import { systemPromptBuilder } from "./prompts/index.ts";
import type { ChatMessage, MessageOrigin, ServerMessage, SessionStatus } from "./protocol.ts";
import { SessionManager, type SessionManagerOptions, type SessionRecord } from "./sessions.ts";
import { SessionStore } from "./store.ts";
import { pickSubagentName, SUBAGENT_NAMES } from "./subagent-names.ts";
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
let repo: string;
let worktrees: string;
const managers: SessionManager[] = [];

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "gremlin-subagents-")));
  repo = join(root, "repo");
  worktrees = join(root, "home", "worktrees");
  await mkdir(repo);
  await gitOk(repo, ["init", "-q", "-b", "main"]);
  await writeFile(join(repo, "a.txt"), "base\n");
  await gitOk(repo, ["add", "-A"]);
  await gitOk(repo, ["commit", "-q", "-m", "initial"]);
});

afterEach(async () => {
  for (const m of managers.splice(0)) await m.shutdown();
  await rm(root, { recursive: true, force: true });
});

/** One scripted LLM per brief (the first message without the parent's mark); any other session uses `parent`. */
function routedLlm() {
  const parent = createFakeLlm();
  const byBrief = new Map<string, FakeLlm>();
  const firstText = (ctx: Context): string => {
    const m = ctx.messages[0];
    if (!m || m.role !== "user") return "";
    const text = typeof m.content === "string" ? m.content : m.content.map((c) => (c.type === "text" ? c.text : "")).join("");
    return text.replace(/^\[from parent "[^\n]*\]\n/, "");
  };
  const streamFn: StreamFn = (model, ctx, opts) => (byBrief.get(firstText(ctx)) ?? parent).streamFn(model, ctx, opts);
  const sub = (brief: string): FakeLlm => {
    let llm = byBrief.get(brief);
    if (!llm) byBrief.set(brief, (llm = createFakeLlm()));
    return llm;
  };
  return { parent, sub, streamFn };
}

function setup(opts: Partial<SessionManagerOptions> = {}) {
  const llms = routedLlm();
  const manager = new SessionManager({
    streamFn: llms.streamFn,
    modelFactory: (id) => localModel(id, 8192, "http://llm.test/v1"),
    worktreesDir: worktrees,
    systemPrompt: systemPromptBuilder(),
    maxConcurrent: 10,
    ...opts,
  });
  managers.push(manager);
  const events: ServerMessage[] = [];
  manager.subscribe((m) => events.push(m));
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

const startSub = (brief: string, extra: Record<string, unknown> = {}) => ({ name: "start_subagent", args: { brief, ...extra } });

function toolResults(m: SessionManager, id: string, name: string): Extract<ChatMessage, { role: "toolResult" }>[] {
  return m.snapshot(id).filter((x): x is Extract<ChatMessage, { role: "toolResult" }> => x.role === "toolResult" && x.toolName === name);
}

function reports(m: SessionManager, id: string): Extract<MessageOrigin, { kind: "taskReport" }>[] {
  return m.snapshot(id).flatMap((x) => (x.role === "user" && x.origin?.kind === "taskReport" ? [x.origin] : []));
}

const subs = (m: SessionManager, id: string) => m.get(id)?.subagents ?? [];

describe("start_subagent", () => {
  test("starts a hidden helper in the parent's folder on its model: returns at once, no chip tools, no session of its own", async () => {
    const { manager, parent, sub, events } = setup();
    const gate = deferred();
    sub("Check a.txt").reply({ gate: gate.promise, text: ["a.txt says base.\nNothing else there."] });
    parent.reply({ toolCalls: [startSub("Check a.txt")] }, { text: ["Started."] }, { text: ["Got the report."] });
    const p = await manager.create({ cwd: repo, prompt: "Look around", model: "parent-model" });
    // The parent's turn ends while the subagent still waits on its LLM.
    await until(() => manager.get(p.id)?.status === "done" && subs(manager, p.id)[0]?.status === "running", "parent done, subagent running");
    const [info] = subs(manager, p.id);
    expect(SUBAGENT_NAMES).toContain(info!.name);
    const [result] = toolResults(manager, p.id, "start_subagent");
    expect(result!.isError).toBe(false);
    expect(result!.text).toContain(`Started subagent "${info!.name}"`);
    // No session of its own: not listed, not readable, no event about it.
    expect(manager.list().map((s) => s.id)).toEqual([p.id]);
    expect(manager.get(info!.id)).toBeUndefined();
    const ids = events.flatMap((e) => ("id" in e && typeof e.id === "string" ? [e.id] : "session" in e && e.t === "session" ? [e.session.id] : []));
    expect(ids).not.toContain(info!.id);
    // The parent's event names it.
    expect(events.some((e) => e.t === "session" && e.session.id === p.id && e.session.subagents?.some((x) => x.id === info!.id))).toBe(true);

    // One level of nesting: the subagent's LLM sees no chip or subagent tools, nor any that need a window of its own.
    await sub("Check a.txt").waitForCall(1);
    const call = sub("Check a.txt").calls[0]!;
    expect(call.tools?.map((t) => t.name)).toEqual(["design_list", "design_read", "design_edit", "design_insert", "design_remove", "design_show"]);
    expect(call.systemPrompt).toContain("You are a subagent");
    expect(call.systemPrompt).not.toContain("start_task");
    expect(call.systemPrompt).not.toContain("update_plan");
    expect(parent.calls[0]!.tools?.map((t) => t.name).slice(0, 5)).toEqual(["start_task", "message_task", "list_tasks", "start_subagent", "list_subagents"]);
    expect(parent.calls[0]!.systemPrompt).toContain("`start_subagent`");

    // Its result comes back to the idle parent as a new turn, marked as the subagent's.
    gate.resolve();
    await until(() => reports(manager, p.id).length === 1, "report");
    const [report] = reports(manager, p.id);
    expect(report).toMatchObject({ kind: "taskReport", taskId: info!.id, title: info!.name, status: "done", branch: null, subagent: true });
    expect(report!.recap).toBe("a.txt says base.\nNothing else there.");
    const last = manager.snapshot(p.id).filter((x) => x.role === "user").at(-1)!;
    expect(last).toMatchObject({ source: { kind: "chip", sessionId: info!.id, title: info!.name, subagent: true } });
    await until(() => parent.calls.length === 3, "the parent's turn on the report");
    const sent = parent.calls[2]!.messages.at(-1)!;
    const text = typeof sent.content === "string" ? sent.content : (sent.content as { type: string; text?: string }[]).map((c) => c.text ?? "").join("");
    expect(text.startsWith(`[from subagent "${info!.name}" (id ${info!.id})]\nThe subagent finished.\nReport:\na.txt says base.`)).toBe(true);
    await settled(manager, p.id);
    expect(subs(manager, p.id)).toMatchObject([{ id: info!.id, status: "done" }]);
    expect(subs(manager, p.id)[0]!.endedAt).toBeGreaterThan(0);
  });

  test("edits files in the parent's folder; the edit makes the parent's branch", async () => {
    const { manager, parent, sub } = setup({ toolsFactory: createTools });
    sub("Write b.txt").reply({ toolCalls: [{ name: "write", args: { path: "b.txt", content: "from the subagent\n" } }] }, { text: ["Wrote b.txt."] });
    parent.reply({ toolCalls: [startSub("Write b.txt")] }, { text: ["Started."] }, { text: ["Seen."] });
    const p = await manager.create({ cwd: repo, prompt: "Add b", model: "m" });
    expect(p.branch).toBeNull();
    await until(() => reports(manager, p.id).length === 1, "report");
    expect(readFileSync(join(p.cwd, "b.txt"), "utf8")).toBe("from the subagent\n");
    // Not in the user's folder: the parent works in its own worktree.
    expect(existsSync(join(repo, "b.txt"))).toBe(false);
    await settled(manager, p.id);
    expect(manager.get(p.id)!.branch).toMatch(/^agent\//);
    expect((await gitOk(p.cwd, ["branch", "--show-current"])).trim()).toBe(manager.get(p.id)!.branch!);
  });

  test("subagents run in parallel; their names differ; a blank brief or a wrong role is the model's error", async () => {
    const { manager, parent, sub } = setup();
    const gates = [deferred(), deferred(), deferred()];
    for (const [i, g] of gates.entries()) sub(`job ${i}`).reply({ gate: g.promise, text: [`result ${i}`] });
    parent.reply(
      { toolCalls: [startSub("job 0"), startSub("job 1"), startSub("job 2", { role: "pm" }), startSub("  "), startSub("job x", { role: "orchestrator" })] },
      { text: ["Started three."] },
    );
    const p = await manager.create({ cwd: repo, prompt: "fan out", model: "m" });
    await Promise.all([0, 1, 2].map((i) => sub(`job ${i}`).waitForCall(1)));
    await settled(manager, p.id);
    const results = toolResults(manager, p.id, "start_subagent");
    expect(results.map((r) => r.isError)).toEqual([false, false, false, true, true]);
    expect(results[3]!.text).toContain("brief is empty");
    expect(results[4]!.text).toContain('Unknown role "orchestrator"');
    const names = subs(manager, p.id).map((x) => x.name);
    expect(new Set(names).size).toBe(3);
    expect(sub("job 2").calls[0]!.systemPrompt).toContain("product manager");
    // All three run at once.
    expect(subs(manager, p.id).map((x) => x.status)).toEqual(["running", "running", "running"]);
    for (const g of gates) g.resolve();
    await until(() => reports(manager, p.id).length === 3, "three reports");
    expect(reports(manager, p.id).map((r) => r.recap).sort()).toEqual(["result 0", "result 1", "result 2"]);
  });
});

describe("limits", () => {
  test("subagents count toward the connection's run limit: extra ones wait queued", async () => {
    const { manager, parent, sub } = setup({ maxConcurrent: 2 });
    const gates = [deferred(), deferred(), deferred()];
    for (const [i, g] of gates.entries()) sub(`job ${i}`).reply({ gate: g.promise, text: [`result ${i}`] });
    parent.reply({ toolCalls: [startSub("job 0"), startSub("job 1"), startSub("job 2")] }, { text: ["Started."] });
    const p = await manager.create({ cwd: repo, prompt: "fan out", model: "m" });
    // The parent's turn held a slot: while it ran only one subagent could start; now two run and one waits.
    await settled(manager, p.id);
    await until(() => subs(manager, p.id).filter((x) => x.status === "running").length === 2, "two running");
    expect(subs(manager, p.id).map((x) => x.status)).toEqual(["running", "running", "queued"]);
    expect(sub("job 2").calls).toHaveLength(0);
    gates[0]!.resolve();
    // The report wakes the parent, which takes the freed slot first; the queued subagent runs once that turn ends.
    await sub("job 2").waitForCall(1);
    gates[1]!.resolve();
    gates[2]!.resolve();
    await until(() => subs(manager, p.id).every((x) => x.status === "done"), "all done");
  });

  test("a session runs at most maxRunningSubagents at once and keeps at most maxActiveSubagents", async () => {
    const { manager, parent, sub } = setup({ maxRunningSubagents: 2, maxActiveSubagents: 3 });
    const gates = [deferred(), deferred(), deferred()];
    for (const [i, g] of gates.entries()) sub(`job ${i}`).reply({ gate: g.promise, text: [`result ${i}`] });
    parent.reply({ toolCalls: [0, 1, 2, 3].map((i) => startSub(`job ${i}`)) }, { text: ["Started."] });
    const p = await manager.create({ cwd: repo, prompt: "fan out", model: "m" });
    await settled(manager, p.id);
    const results = toolResults(manager, p.id, "start_subagent");
    expect(results.map((r) => r.isError)).toEqual([false, false, false, true]);
    expect(results[3]!.text).toContain("Too many active subagents: 3 of 3");
    await until(() => subs(manager, p.id).filter((x) => x.status === "running").length === 2, "two running");
    expect(subs(manager, p.id).map((x) => x.status)).toEqual(["running", "running", "queued"]);
    gates[0]!.resolve();
    await sub("job 2").waitForCall(1);
    gates[1]!.resolve();
    gates[2]!.resolve();
    await until(() => subs(manager, p.id).every((x) => x.status === "done"), "all done");
  });

  test("names never repeat in a session: plain names first, then numbered ones", () => {
    const used: string[] = [];
    for (let i = 0; i < SUBAGENT_NAMES.length * 2 + 3; i++) used.push(pickSubagentName(used, () => 0.5));
    expect(new Set(used.map((n) => n.toLowerCase())).size).toBe(used.length);
    expect(used.slice(0, SUBAGENT_NAMES.length).sort()).toEqual([...SUBAGENT_NAMES].sort());
    expect(used.slice(SUBAGENT_NAMES.length, SUBAGENT_NAMES.length * 2).every((n) => / 2$/.test(n))).toBe(true);
    expect(used.at(-1)).toMatch(/ 3$/);
    // Taken names are compared without case.
    expect(pickSubagentName(SUBAGENT_NAMES.slice(1).map((n) => n.toUpperCase()))).toBe(SUBAGENT_NAMES[0]!);
  });
});

describe("stop and restart", () => {
  test("stopping the parent stops its subagents: interrupted, no report, queued ones never run", async () => {
    const { manager, parent, sub } = setup({ maxRunningSubagents: 1 });
    sub("long job").reply({ hang: true });
    sub("next job").reply({ text: ["never"] });
    const gate = deferred();
    parent.reply({ toolCalls: [startSub("long job"), startSub("next job")] }, { gate: gate.promise, text: ["Waiting."] });
    const p = await manager.create({ cwd: repo, prompt: "work", model: "m" });
    await sub("long job").waitForCall(1);
    manager.abort(p.id);
    await settled(manager, p.id);
    await until(() => subs(manager, p.id).every((x) => x.status === "interrupted"), "interrupted");
    await Bun.sleep(30);
    expect(reports(manager, p.id)).toHaveLength(0);
    expect(sub("next job").calls).toHaveLength(0);
    expect(manager.get(p.id)!.status).toBe("stopped");
  });

  test("a daemon restart marks running and queued subagents interrupted; their names stay taken", async () => {
    const store = new SessionStore<SessionRecord>(join(root, "sessions"));
    const first = setup({ store, maxRunningSubagents: 1 });
    first.sub("long job").reply({ hang: true });
    first.parent.reply({ toolCalls: [startSub("long job"), startSub("queued job")] }, { text: ["Started."] });
    const p = await first.manager.create({ cwd: repo, prompt: "work", model: "m" });
    await first.sub("long job").waitForCall(1);
    await settled(first.manager, p.id);
    const names = subs(first.manager, p.id).map((x) => x.name);
    await first.manager.shutdown();
    managers.splice(managers.indexOf(first.manager), 1);

    const second = setup({ store });
    await second.manager.restore();
    // Saved `interrupted` at once: a later restart keeps the end time found now.
    let statuses: string[] = [];
    for (let i = 0; i < 500 && !(statuses.length > 0 && statuses.every((x) => x === "interrupted")); i++) {
      statuses = ((await store.load()).find((r) => r.id === p.id)?.subagents ?? []).map((x) => x.status);
      await Bun.sleep(4);
    }
    expect(statuses).toEqual(names.map(() => "interrupted"));
    expect(second.manager.list().map((s) => s.id)).toEqual([p.id]);
    expect(subs(second.manager, p.id).map((x) => [x.name, x.status])).toEqual(names.map((n) => [n, "interrupted"]));
    expect(reports(second.manager, p.id)).toHaveLength(0);
    // A new subagent gets a name none of the old ones had.
    second.sub("after").reply({ text: ["fine"] });
    second.parent.reply({ toolCalls: [startSub("after")] }, { text: ["ok"] }, { text: ["seen"] });
    second.manager.prompt(p.id, "again");
    await until(() => subs(second.manager, p.id).length === 3, "third subagent");
    expect(names).not.toContain(subs(second.manager, p.id)[2]!.name);
  });
});

describe("report", () => {
  test("the report is the last reply only; the subagent's tokens count in the parent", async () => {
    const { manager, parent, sub } = setup({ toolsFactory: createTools });
    sub("Check a").reply({ text: ["Let me look at a.txt first."], toolCalls: [{ name: "read", args: { path: "a.txt" } }], usage: { input: 70, output: 30, totalTokens: 100 } }, { text: [""] });
    parent.reply({ toolCalls: [startSub("Check a")] }, { text: ["Started."] }, { text: ["Seen."] });
    const p = await manager.create({ cwd: repo, prompt: "check", model: "m" });
    await until(() => reports(manager, p.id).length === 1, "report");
    expect(reports(manager, p.id)[0]!.recap).toBe("");
    const transcript = JSON.stringify(manager.snapshot(p.id));
    expect(transcript).toContain("No report text.");
    expect(transcript).not.toContain("Let me look at a.txt first.");
    await settled(manager, p.id);
    // The parent's replies cost nothing here: its total is the subagent's 100 tokens (REL-220: no race with the report).
    expect(manager.get(p.id)!.usage!.totalTokens).toBe(100);
  });
});

describe("client commands", () => {
  test("a subagent's id is unknown to the clients' commands: no delete, prompt, snapshot or stop of it", async () => {
    const { manager, parent, sub } = setup();
    sub("long job").reply({ hang: true });
    parent.reply({ toolCalls: [startSub("long job")] }, { text: ["Started."] });
    const p = await manager.create({ cwd: repo, prompt: "work", model: "m" });
    await sub("long job").waitForCall(1);
    const id = subs(manager, p.id)[0]!.id;
    await expect(manager.delete(id)).rejects.toMatchObject({ code: "unknown_session" });
    expect(() => manager.prompt(id, "hi")).toThrow();
    expect(() => manager.snapshot(id)).toThrow();
    expect(() => manager.abort(id)).toThrow();
    await expect(manager.startChip(id, { quote: "q", text: "t" })).rejects.toMatchObject({ code: "unknown_session" });
    expect(() => manager.designRootRef(id)).toThrow();
    expect(existsSync(p.cwd)).toBe(true);
    expect(subs(manager, p.id)[0]!.status).toBe("running");
    manager.abort(p.id);
    await until(() => subs(manager, p.id)[0]!.status === "interrupted", "interrupted");
  });
});

describe("permissions", () => {
  test("a subagent's card shows in its parent, named; the parent's reply answers it; a stop takes it away", async () => {
    const { manager, parent, sub, events } = setup({ toolsFactory: createTools });
    sub("Write c.txt").reply({ toolCalls: [{ name: "write", args: { path: "c.txt", content: "c\n" } }] }, { text: ["Wrote c.txt."] });
    parent.reply({ toolCalls: [startSub("Write c.txt")] }, { text: ["Started."] }, { text: ["Seen."] });
    const p = await manager.create({ cwd: repo, prompt: "Add c", model: "m", permissionMode: "ask" });
    const waiting = await until(() => {
      const s = manager.get(p.id);
      return s?.status === "waiting" && s.permissionRequest?.subagent ? s : undefined;
    }, "the subagent's card in the parent");
    const [info] = subs(manager, p.id);
    expect(waiting.permissionRequest).toMatchObject({ tool: "write", subagent: { id: info!.id, name: info!.name } });
    expect(events.some((e) => e.t === "permissionRequest" && e.id === p.id && e.request.subagent?.name === info!.name)).toBe(true);
    expect(manager.list()[0]!.permissionRequest?.id).toBe(waiting.permissionRequest!.id);
    await manager.permissionReply(p.id, waiting.permissionRequest!.id, "once");
    expect(events.some((e) => e.t === "permissionResolved" && e.id === p.id && e.requestId === waiting.permissionRequest!.id && e.outcome === "once")).toBe(true);
    await until(() => reports(manager, p.id).length === 1, "report");
    expect(readFileSync(join(p.cwd, "c.txt"), "utf8")).toBe("c\n");
    await settled(manager, p.id);
    expect(manager.get(p.id)!.permissionRequest).toBeUndefined();

    // Asked again; the parent's stop ends the subagent and its card goes.
    sub("Write d.txt").reply({ toolCalls: [{ name: "write", args: { path: "d.txt", content: "d\n" } }] }, { text: ["never"] });
    parent.reply({ toolCalls: [startSub("Write d.txt")] }, { text: ["Started."] });
    manager.prompt(p.id, "one more");
    const again = await until(() => manager.get(p.id)?.permissionRequest?.subagent && manager.get(p.id), "second card");
    manager.abort(p.id);
    await until(() => subs(manager, p.id).at(-1)?.status === "interrupted", "interrupted");
    expect(manager.get(p.id)!.permissionRequest).toBeUndefined();
    expect(manager.get(p.id)!.status).not.toBe("waiting");
    expect(events.some((e) => e.t === "permissionResolved" && e.requestId === again.permissionRequest!.id)).toBe(true);
    expect(existsSync(join(p.cwd, "d.txt"))).toBe(false);
  });

  test("the subagent follows the parent's mode change: a waiting call the new mode allows runs", async () => {
    const { manager, parent, sub } = setup({ toolsFactory: createTools });
    sub("Write e.txt").reply({ toolCalls: [{ name: "write", args: { path: "e.txt", content: "e\n" } }] }, { text: ["Wrote e.txt."] });
    parent.reply({ toolCalls: [startSub("Write e.txt")] }, { text: ["Started."] }, { text: ["Seen."] });
    const p = await manager.create({ cwd: repo, prompt: "Add e", model: "m", permissionMode: "ask" });
    await until(() => manager.get(p.id)?.permissionRequest?.subagent, "card");
    await manager.setPermissionMode(p.id, "bypass");
    await until(() => reports(manager, p.id).length === 1, "report");
    expect(readFileSync(join(p.cwd, "e.txt"), "utf8")).toBe("e\n");
  });
});

describe("review fixes (REL-220)", () => {
  test("a prompt waiting for the slot a subagent holds survives a daemon stop", async () => {
    const store = new SessionStore<SessionRecord>(join(root, "sessions"));
    const first = setup({ store, maxConcurrent: 1 });
    first.sub("long job").reply({ hang: true });
    first.parent.reply({ toolCalls: [startSub("long job")] }, { text: ["Started."] });
    const p = await first.manager.create({ cwd: repo, prompt: "work", model: "m" });
    await first.sub("long job").waitForCall(1);
    await settled(first.manager, p.id);
    // The subagent holds the only slot: the user's next message waits for it.
    first.manager.prompt(p.id, "keep this message");
    expect(first.manager.get(p.id)!.status).toBe("queued");
    await first.manager.shutdown();
    managers.splice(managers.indexOf(first.manager), 1);
    const saved = (await store.load()).find((r) => r.id === p.id)!;
    expect(JSON.stringify(saved.messages)).toContain("keep this message");
    expect(saved.subagents?.map((x) => x.status)).toEqual(["interrupted"]);

    const second = setup({ store });
    await second.manager.restore();
    expect(second.manager.snapshot(p.id).some((m) => m.role === "user" && m.text === "keep this message")).toBe(true);
  });

  test("a subagent's report is on disk with its final status before the parent's turn on it starts", async () => {
    const store = new SessionStore<SessionRecord>(join(root, "sessions"));
    let parentId = "";
    /** What the store had for the parent when a turn of it on the report began to prepare. */
    let atReportTurn: SessionRecord | undefined;
    const { manager, parent, sub } = setup({
      store,
      prepareRun: async (_c, modelId) => {
        const live = parentId ? manager.get(parentId) : undefined;
        if (live?.status === "running" && live.subagents?.[0]?.status === "done" && !atReportTurn) atReportTurn = (await store.load()).find((r) => r.id === parentId);
        return { model: localModel(modelId, 8192, "http://llm.test/v1") };
      },
    });
    const gate = deferred();
    sub("Check a").reply({ gate: gate.promise, text: ["a is fine"] });
    parent.reply({ toolCalls: [startSub("Check a")] }, { text: ["Started."] }, { text: ["Seen."] });
    const p = await manager.create({ cwd: repo, prompt: "check", model: "m" });
    parentId = p.id;
    await sub("Check a").waitForCall(1);
    await settled(manager, p.id);
    gate.resolve();
    await until(() => atReportTurn, "the parent's turn on the report");
    expect(atReportTurn!.subagents?.map((x) => x.status)).toEqual(["done"]);
    const last = atReportTurn!.messages.at(-1) as { origin?: MessageOrigin };
    expect(last.origin).toMatchObject({ kind: "taskReport", subagent: true, recap: "a is fine" });
    await settled(manager, p.id);
  });

  test("a queued reviewer whose model window shrank below the role's minimum fails with the reason, never as a coder", async () => {
    let small = false;
    const { manager, parent, sub } = setup({
      maxRunningSubagents: 1,
      modelFactory: (id) => localModel(id, 65536, "http://llm.test/v1"),
      prepareRun: async (_c, modelId) => ({ model: localModel(modelId, small ? 8192 : 65536, "http://llm.test/v1") }),
    });
    const gate = deferred();
    sub("first").reply({ gate: gate.promise, text: ["first done"] });
    sub("review it").reply({ text: ["should not run"] });
    parent.reply({ toolCalls: [startSub("first"), startSub("review it", { role: "reviewer" })] }, { text: ["Started."] }, { text: ["Seen."] }, { text: ["Seen."] });
    const p = await manager.create({ cwd: repo, prompt: "work", model: "m" });
    await sub("first").waitForCall(1);
    await until(() => subs(manager, p.id).length === 2, "both started");
    expect(subs(manager, p.id).map((x) => x.status)).toEqual(["running", "queued"]);
    // The profile changed while the reviewer waited: the model now has a small window.
    small = true;
    gate.resolve();
    await until(() => reports(manager, p.id).length === 2, "two reports");
    const review = reports(manager, p.id).find((r) => r.taskId === subs(manager, p.id)[1]!.id)!;
    expect(review).toMatchObject({ status: "error", subagent: true, error: { code: "role_unavailable", params: { role: "reviewer", reason: "small_model", window: 8192, minWindow: 32768 } } });
    expect(sub("review it").calls).toHaveLength(0);
    expect(subs(manager, p.id)[1]!.status).toBe("error");
    await settled(manager, p.id);
  });
});
