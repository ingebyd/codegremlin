// Session roles (ROLE-186, SPEC 6.18): the default role by kind, `setRole` from the next turn with its transcript line,
// a role kept over a restart and a compaction, the base roles' prompt as without roles, `skill_read`, the reviewer's
// limits in Auto, the refusal for a small model, the fallback when the model changes to one, a chip's role from
// `start_task`.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StreamFn } from "@mariozechner/pi-agent-core";
import type { Context } from "@mariozechner/pi-ai";
import { estimateOverhead, estimateText } from "./compaction/core.ts";
import { SUMMARY_SYSTEM_PROMPT } from "./compaction/summary.ts";
import { gitOk } from "./git.ts";
import { localModel } from "./models.ts";
import { decide } from "./permissions/policy.ts";
import { PermissionRules } from "./permissions/store.ts";
import { systemPromptBuilder } from "./prompts/index.ts";
import { ROLE_MIN_WINDOW, TOOL_GROUP_NAMES, type ChatMessage, type ServerMessage, type SessionStatus } from "./protocol.ts";
import { baseRole, roleDef, roleInfos, rolePrompt, ROLES, roleRefusal, sessionKindOf, SKILL_READ_TOOL, withoutHeader } from "./roles.ts";
import { SessionManager, type SessionManagerOptions, type SessionRecord } from "./sessions.ts";
import { SessionStore } from "./store.ts";
import { createFakeLlm, deferred, type FakeLlm } from "./testing/fake-llm.ts";
import { COLOR_CONTRAST_TOOL } from "./tools/color-contrast.ts";
import { createTools } from "./tools/index.ts";

let root: string;
let repo: string;
const managers: SessionManager[] = [];

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "gremlin-roles-")));
  repo = join(root, "repo");
  await mkdir(repo);
  await writeFile(join(repo, "README.md"), "hello\n");
  await gitOk(repo, ["init", "-q", "-b", "main"]);
  await gitOk(repo, ["add", "-A"]);
  await gitOk(repo, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "initial"]);
});

afterEach(async () => {
  for (const m of managers.splice(0)) await m.shutdown();
  await rm(root, { recursive: true, force: true });
});

const BIG = 65_536;
const SMALL = 8_192;
/** Model `small*` has an 8K window, any other 64K. */
const windowOf = (id: string) => (id.startsWith("small") ? SMALL : BIG);

function setup(opts: Partial<SessionManagerOptions> & { store?: SessionStore<SessionRecord> } = {}): { manager: SessionManager; main: FakeLlm; summary: FakeLlm; events: ServerMessage[] } {
  const main = createFakeLlm();
  const summary = createFakeLlm();
  const streamFn: StreamFn = (model, context, options) =>
    context.systemPrompt === SUMMARY_SYSTEM_PROMPT ? summary.streamFn(model, context, options) : main.streamFn(model, context, options);
  const manager = new SessionManager({
    streamFn,
    modelFactory: (id) => localModel(id, windowOf(id), "http://llm.test/v1"),
    connections: [{ id: "a" }],
    toolsFactory: createTools,
    worktreesDir: join(root, "worktrees"),
    scratchDir: join(root, "scratch"),
    systemPrompt: systemPromptBuilder(),
    toolGroups: {},
    maxConcurrent: 10,
    ...opts,
  });
  managers.push(manager);
  const events: ServerMessage[] = [];
  manager.subscribe((m) => events.push(m));
  return { manager, main, summary, events };
}

async function until<T>(fn: () => T | undefined | false, what: string): Promise<T> {
  for (let i = 0; i < 1500; i++) {
    const v = fn();
    if (v) return v;
    await Bun.sleep(2);
  }
  throw new Error(`timeout: ${what}`);
}

const FINAL: SessionStatus[] = ["done", "error", "stopped"];
const settled = (m: SessionManager, id: string) => until(() => FINAL.includes(m.get(id)?.status as SessionStatus) && m.get(id), `session ${id} settles`);
const names = (ctx: Context) => (ctx.tools ?? []).map((t) => t.name);
const tokens = (ctx: Context) => estimateOverhead(ctx.systemPrompt ?? "", ctx.tools ?? []);
const roleLines = (m: SessionManager, id: string) => m.snapshot(id).filter((x): x is Extract<ChatMessage, { role: "roleChange" }> => x.role === "roleChange");
const code = (m: SessionManager, prompt: string, extra: Record<string, unknown> = {}) =>
  m.create({ cwd: repo, prompt, model: "m", connectionId: "a", inPlace: true, permissionMode: "bypass", ...extra });

describe("the registry", () => {
  test("four built-in roles; base roles have no text, skills or limits; the large ones need 32K", () => {
    expect(ROLES.map((r) => r.id)).toEqual(["companion", "coder", "orchestrator", "reviewer", "pm", "designer"]);
    expect(baseRole("chat")).toBe("companion");
    for (const k of ["code", "scratch", "chip"] as const) expect(baseRole(k)).toBe("coder");
    expect(rolePrompt("companion")).toBe("");
    expect(rolePrompt("coder")).toBe("");
    expect(roleDef("orchestrator").groups).toEqual(["tasks"]);
    expect(roleDef("reviewer").writes).toBe("none");
    expect(roleDef("pm").writes).toBe("plan");
    expect(roleDef("designer").groups).toEqual(["drawing", "canvas", "image_gen"]);
    // PM and Designer: chats and code, any model.
    for (const id of ["pm", "designer"] as const) {
      expect(roleRefusal(id, "chat", SMALL)).toBeNull();
      expect(roleRefusal(id, "code", SMALL)).toBeNull();
    }
    expect(rolePrompt("reviewer")).toContain("`report`");
    expect(ROLE_MIN_WINDOW).toBe(32768);
    expect(roleRefusal("reviewer", "code", 32767)).toEqual({ reason: "small_model", window: 32767, minWindow: 32768 });
    expect(roleRefusal("reviewer", "code", 32768)).toBeNull();
    expect(roleRefusal("orchestrator", "chip", BIG)).toEqual({ reason: "session_kind", kind: "chip" });
    expect(roleRefusal("coder", "chat", BIG)).toEqual({ reason: "session_kind", kind: "chat" });
    expect(sessionKindOf({ parentId: null })).toBe("code");
    expect(roleInfos().map((r) => [r.id, r.largeModel, r.skills])).toEqual([
      ["companion", false, []],
      ["coder", false, []],
      ["orchestrator", true, ["plan", "accept", "assemble"]],
      ["reviewer", true, ["checklist", "report", "security", "security-agents"]],
      ["pm", false, ["clarify", "write-spec", "task-breakdown"]],
      ["designer", false, ["design-workflow", "ui-checklist", "a11y-check"]],
    ]);
  });
});

describe("the default role", () => {
  test("a chat is a companion, a session with a folder, one without and a chip are coders", async () => {
    const { manager, main } = setup();
    main.reply({ toolCalls: [{ name: "start_task", args: { title: "t", brief: "fix it" } }] }, { text: ["started"] }, { text: ["chip done"] }, { text: ["noted"] });
    const s = await manager.create({ cwd: repo, prompt: "start a background task", model: "m", connectionId: "a", permissionMode: "bypass" });
    expect(s.role).toBe("coder");
    const chip = await until(() => manager.list().find((x) => x.parentId === s.id), "the chip");
    expect(chip.role).toBe("coder");
    await until(() => manager.list().every((x) => FINAL.includes(x.status)) && main.calls.length >= 4, "all settle");
    main.reply({ text: ["ok"] }, { text: ["ok"] });
    const chat = await manager.create({ cwd: "", chat: true, prompt: "hi", model: "m", connectionId: "a" });
    expect(chat.role).toBe("companion");
    await settled(manager, chat.id);
    const scratch = await manager.create({ cwd: "", scratch: true, prompt: "hi", model: "m", connectionId: "a" });
    expect(scratch.role).toBe("coder");
    await settled(manager, scratch.id);
    // A base role's session has no role lines.
    expect(roleLines(manager, s.id)).toEqual([]);
  });

  test("a chat cannot be a coder, a code session cannot be a companion; an unknown role is refused", async () => {
    const { manager } = setup();
    await expect(manager.create({ cwd: "", chat: true, prompt: "hi", model: "m", connectionId: "a", role: "reviewer" })).rejects.toMatchObject({ code: "role_unavailable", params: { role: "reviewer", reason: "session_kind", kind: "chat" } });
    await expect(code(manager, "hi", { role: "companion" })).rejects.toMatchObject({ code: "role_unavailable" });
    await expect(code(manager, "hi", { role: "pirate" })).rejects.toMatchObject({ code: "unknown_role", params: { role: "pirate" } });
  });
});

describe("the base roles' prompt", () => {
  test("Companion and Coder: the request is the one without roles (same prompt, same tools, same tokens)", async () => {
    const { manager, main } = setup();
    main.reply({ text: ["a"] }, { text: ["b"] }, { text: ["c"] });
    const s = await code(manager, "hi");
    await settled(manager, s.id);
    const chat = await manager.create({ cwd: "", chat: true, prompt: "hi", model: "m", connectionId: "a" });
    await settled(manager, chat.id);
    const coder = main.calls[0]!;
    const companion = main.calls[1]!;
    // The prompt as the builder makes it without a role: nothing added.
    const build = systemPromptBuilder();
    const groups = (ctx: Context) =>
      (ctx.systemPrompt!.match(/^- `(\w+)`: .*$/gm) ?? [])
        .map((l) => ({ name: l.slice(3, l.indexOf("`", 3)), line: l.slice(l.indexOf(": ") + 2) }))
        .filter((g) => (TOOL_GROUP_NAMES as readonly string[]).includes(g.name));
    expect(coder.systemPrompt).toBe(build({ cwd: repo, isChip: false, editMode: "edit", groups: groups(coder), groupDocs: [] }));
    expect(companion.systemPrompt).toBe(build({ cwd: "", chat: true, editMode: "edit", groups: groups(companion), groupDocs: [] }));
    expect(names(coder)).not.toContain(SKILL_READ_TOOL);
    expect(names(companion)).not.toContain(SKILL_READ_TOOL);
    expect(names(coder)).not.toContain(COLOR_CONTRAST_TOOL);
    expect(names(companion)).not.toContain(COLOR_CONTRAST_TOOL);
    expect(coder.systemPrompt).not.toContain("# Role");
    // The project's counter: the measures of the start requests (SPEC 6.18), as before roles.
    expect(tokens(coder)).toBe(tokens({ ...coder, systemPrompt: build({ cwd: repo, isChip: false, editMode: "edit", groups: groups(coder), groupDocs: [] }) }));
    expect(tokens(coder)).toBeLessThan(3000);
    expect(tokens(companion)).toBeLessThan(3000);
  });

  test("a large role adds its text and skill list before the rules, and `skill_read`", async () => {
    const { manager, main } = setup();
    main.reply({ text: ["a"] });
    const s = await code(manager, "review this", { role: "reviewer" });
    await settled(manager, s.id);
    const call = main.calls[0]!;
    expect(call.systemPrompt).toContain("# Role: Reviewer");
    expect(call.systemPrompt!.indexOf("# Role: Reviewer")).toBeLessThan(call.systemPrompt!.indexOf("# Rules"));
    expect(call.systemPrompt).toContain("- `report`: ");
    expect(names(call)).toContain(SKILL_READ_TOOL);
  });
});

describe("skills", () => {
  test("`skill_read` gives the skill's document; an unknown skill is the model's error", async () => {
    const { manager, main } = setup();
    main.reply(
      { toolCalls: [{ name: SKILL_READ_TOOL, args: { name: "report" } }] },
      { toolCalls: [{ name: SKILL_READ_TOOL, args: { name: "poems" } }] },
      { text: ["done"] },
    );
    const s = await code(manager, "review", { role: "reviewer" });
    await settled(manager, s.id);
    const results = manager.snapshot(s.id).filter((m): m is Extract<ChatMessage, { role: "toolResult" }> => m.role === "toolResult");
    expect(results[0]!.isError).toBe(false);
    expect(results[0]!.text).toContain("# Skill: the review report");
    expect(results[1]!.isError).toBe(true);
    expect(results[1]!.text).toContain('Unknown skill "poems"');
    expect(results[1]!.text).toContain("report");
  });
});

describe("role tools (ROLE-191)", () => {
  test("`color_contrast` only for Designer and Reviewer; the base roles' prompt and tools do not grow", async () => {
    expect(ROLES.filter((r) => r.tools.includes("color_contrast")).map((r) => r.id)).toEqual(["reviewer", "designer"]);
    // Their texts send the model to the tool instead of an estimate.
    expect(rolePrompt("designer")).toContain("measure each text and UI color pair with `color_contrast`");
    expect(roleDef("reviewer").skills.find((k) => k.name === "checklist")!.doc).toContain("measured with `color_contrast`");
    const { manager, main } = setup();
    main.reply({ text: ["a"] }, { text: ["b"] }, { text: ["c"] }, { text: ["d"] });
    for (const role of ["reviewer", "designer", "pm", "orchestrator"] as const) await settled(manager, (await code(manager, "hi", { role })).id);
    expect(main.calls.map((c) => names(c).includes(COLOR_CONTRAST_TOOL))).toEqual([true, true, false, false]);
    // The tool's description is the only addition: Designer measured with and without it.
    const designer = main.calls[1]!;
    const without = { ...designer, tools: designer.tools!.filter((t) => t.name !== COLOR_CONTRAST_TOOL) };
    const added = tokens(designer) - tokens(without);
    console.log("color_contrast adds (tokens, estimateOverhead):", added);
    expect(added).toBeGreaterThan(0);
    expect(added).toBeLessThan(120);
  });

  test("measures for the model; a wrong color is the model's error; a change of role takes the tool away", async () => {
    const { manager, main } = setup();
    main.reply(
      { toolCalls: [{ name: COLOR_CONTRAST_TOOL, args: { foreground: "#777", background: "#ffffff" } }] },
      { toolCalls: [{ name: COLOR_CONTRAST_TOOL, args: { foreground: "grayish", background: "#fff" } }] },
      { text: ["done"] },
      { text: ["as coder"] },
    );
    const s = await code(manager, "check contrast", { role: "designer", permissionMode: "auto" });
    await settled(manager, s.id);
    const results = manager.snapshot(s.id).filter((m): m is Extract<ChatMessage, { role: "toolResult" }> => m.role === "toolResult");
    expect(results[0]!.isError).toBe(false);
    expect(results[0]!.text).toContain("Contrast 4.48:1");
    expect(results[0]!.text).toContain("AA normal text, 4.5:1: fail");
    expect(results[1]!.isError).toBe(true);
    expect(results[1]!.text).toContain('"grayish" is not a color');
    await manager.setRole(s.id, "coder");
    manager.prompt(s.id, "go on");
    await settled(manager, s.id);
    expect(names(main.calls[3]!)).not.toContain(COLOR_CONTRAST_TOOL);
  });

  test("never asks, even for a reviewer in Auto", async () => {
    const call = { tool: COLOR_CONTRAST_TOOL, args: { foreground: "#000", background: "#fff" }, cwd: repo, scope: repo, project: repo, roleLimit: { role: "reviewer" as const, writes: "none" as const } };
    for (const mode of ["ask", "auto"] as const) expect(await decide({ ...call, mode }, new PermissionRules())).toEqual({ allow: true });
  });
});

describe("setRole", () => {
  test("between turns: applies at once, with a transcript line; the next turn works as the role", async () => {
    const { manager, main, events } = setup();
    main.reply({ text: ["first"] }, { text: ["second"] });
    const s = await code(manager, "hi");
    await settled(manager, s.id);
    expect(await manager.setRole(s.id, "orchestrator")).toEqual({ role: "orchestrator", pending: false });
    expect(manager.get(s.id)!.role).toBe("orchestrator");
    // The orchestrator's group turns on (TOOL-173).
    expect(manager.get(s.id)!.toolGroups).toEqual(["tasks"]);
    expect(roleLines(manager, s.id)).toEqual([expect.objectContaining({ from: "coder", to: "orchestrator", reason: "user" })]);
    expect(events).toContainEqual({ t: "message", id: s.id, message: expect.objectContaining({ role: "roleChange", to: "orchestrator" }) });
    manager.prompt(s.id, "again");
    await settled(manager, s.id);
    const call = main.calls[1]!;
    expect(call.systemPrompt).toContain("# Role: Orchestrator");
    expect(names(call)).toContain("start_task");
    expect(names(call)).toContain(SKILL_READ_TOOL);
    // The same role again: nothing.
    expect(await manager.setRole(s.id, "orchestrator")).toEqual({ role: "orchestrator", pending: false });
    expect(roleLines(manager, s.id)).toHaveLength(1);
    await expect(manager.setRole(s.id, "pirate")).rejects.toMatchObject({ code: "unknown_role" });
    await expect(manager.setRole(s.id, "companion")).rejects.toMatchObject({ code: "role_unavailable", params: { reason: "session_kind" } });
  });

  test("during a turn: from the next turn; the turn under way keeps its role", async () => {
    const { manager, main } = setup();
    const gate = deferred();
    main.reply({ toolCalls: [{ name: "bash", args: { command: "true" } }], gate: gate.promise }, { text: ["first done"] }, { text: ["second"] });
    const s = await code(manager, "hi");
    await main.waitForCall(1);
    expect(await manager.setRole(s.id, "reviewer")).toEqual({ role: "coder", pending: true });
    expect(manager.get(s.id)!.pendingRole).toBe("reviewer");
    gate.resolve();
    await settled(manager, s.id);
    // The turn's second request was still the coder's.
    expect(main.calls[1]!.systemPrompt).not.toContain("# Role");
    expect(manager.get(s.id)!.role).toBe("reviewer");
    expect(manager.get(s.id)!.pendingRole).toBeUndefined();
    // The line stands after the turn.
    const snap = manager.snapshot(s.id);
    expect(snap.at(-1)).toMatchObject({ role: "roleChange", from: "coder", to: "reviewer" });
    manager.prompt(s.id, "next");
    await settled(manager, s.id);
    expect(main.calls[2]!.systemPrompt).toContain("# Role: Reviewer");
  });

  test("chosen with a model during an idle compaction: the prompt sent meanwhile runs in the new role", async () => {
    const { manager, main, summary } = setup();
    const PAD = `\n${"Some context for the task. ".repeat(60)}`;
    main.reply({ text: ["one"] }, { text: ["two"] });
    const s = await code(manager, "first" + PAD);
    await settled(manager, s.id);
    const gate = deferred();
    summary.reply({ text: ["SUMMARY"], gate: gate.promise });
    const compacted = manager.compact(s.id);
    await summary.waitForCall(1);
    await manager.setModel(s.id, { connectionId: "a", modelId: "m2" });
    expect(await manager.setRole(s.id, "reviewer")).toEqual({ role: "coder", pending: true });
    manager.prompt(s.id, "review now");
    gate.resolve();
    await compacted;
    await until(() => main.calls.length >= 2 && FINAL.includes(manager.get(s.id)!.status) && manager.get(s.id), "the turn");
    expect(main.calls[1]!.systemPrompt).toContain("# Role: Reviewer");
    expect(manager.get(s.id)!.model.modelId).toBe("m2");
  });

  test("the current role while another is pending takes the pending one back", async () => {
    const { manager, main } = setup();
    const gate = deferred();
    main.reply({ text: ["first"], gate: gate.promise });
    const s = await code(manager, "hi");
    await main.waitForCall(1);
    await manager.setRole(s.id, "reviewer");
    expect(await manager.setRole(s.id, "coder")).toEqual({ role: "coder", pending: false });
    gate.resolve();
    await settled(manager, s.id);
    expect(manager.get(s.id)!.role).toBe("coder");
    expect(roleLines(manager, s.id)).toEqual([]);
  });
});

describe("kept", () => {
  test("over a daemon restart: the role, its line and a pending change", async () => {
    const store = new SessionStore<SessionRecord>(join(root, "sessions"));
    const first = setup({ store });
    first.main.reply({ text: ["first"] });
    const s = await code(first.manager, "hi");
    await settled(first.manager, s.id);
    await first.manager.setRole(s.id, "reviewer");
    await first.manager.shutdown();
    const second = setup({ store });
    await second.manager.restore();
    expect(second.manager.get(s.id)!.role).toBe("reviewer");
    expect(roleLines(second.manager, s.id)).toEqual([expect.objectContaining({ from: "coder", to: "reviewer" })]);
    second.main.reply({ text: ["again"] });
    second.manager.prompt(s.id, "again");
    await settled(second.manager, s.id);
    expect(second.main.calls[0]!.systemPrompt).toContain("# Role: Reviewer");
    expect(names(second.main.calls[0]!)).toContain(SKILL_READ_TOOL);
  });

  test("a record from before roles comes back in its kind's base role", async () => {
    const store = new SessionStore<SessionRecord>(join(root, "sessions"));
    const first = setup({ store });
    first.main.reply({ text: ["first"] });
    const s = await code(first.manager, "hi");
    await settled(first.manager, s.id);
    await first.manager.shutdown();
    const records = await store.load();
    const old = records.find((r) => r.id === s.id)!;
    delete old.role;
    await store.save(old);
    const second = setup({ store });
    await second.manager.restore();
    expect(second.manager.get(s.id)!.role).toBe("coder");
  });

  test("over a compaction: the role, its text and its line stay", async () => {
    const { manager, main, summary } = setup();
    const PAD = `\n${"Some context for the task. ".repeat(60)}`;
    main.reply({ text: ["one"] }, { text: ["two"] }, { text: ["three"] });
    const s = await code(manager, "first" + PAD, { role: "reviewer" });
    await settled(manager, s.id);
    manager.prompt(s.id, "second" + PAD);
    await settled(manager, s.id);
    summary.reply({ text: ["SUMMARY: a review."] });
    await manager.compact(s.id);
    manager.prompt(s.id, "third");
    await settled(manager, s.id);
    expect(manager.get(s.id)!.role).toBe("reviewer");
    const after = main.calls.at(-1)!;
    expect(after.systemPrompt).toContain("# Role: Reviewer");
    expect(names(after)).toContain(SKILL_READ_TOOL);
  });
});

describe("a small model", () => {
  test("Orchestrator and Reviewer are refused below 32K, with the reason", async () => {
    const { manager, main } = setup();
    await expect(manager.create({ cwd: repo, prompt: "hi", model: "small", connectionId: "a", inPlace: true, role: "orchestrator" })).rejects.toMatchObject({
      code: "role_unavailable",
      params: { role: "orchestrator", reason: "small_model", window: SMALL, minWindow: ROLE_MIN_WINDOW },
    });
    main.reply({ text: ["a"] });
    const s = await manager.create({ cwd: repo, prompt: "hi", model: "small", connectionId: "a", inPlace: true, permissionMode: "bypass" });
    await settled(manager, s.id);
    await expect(manager.setRole(s.id, "reviewer")).rejects.toMatchObject({ code: "role_unavailable", params: { reason: "small_model", window: SMALL } });
    expect(manager.get(s.id)!.role).toBe("coder");
  });

  test("a model change to a small one falls back to the base role, with a line after the model's", async () => {
    const { manager, main } = setup();
    main.reply({ text: ["a"] }, { text: ["b"] });
    const s = await code(manager, "hi", { role: "orchestrator" });
    await settled(manager, s.id);
    await manager.setModel(s.id, { connectionId: "a", modelId: "small" });
    expect(manager.get(s.id)!.role).toBe("coder");
    const snap = manager.snapshot(s.id);
    const model = snap.findIndex((m) => m.role === "modelChange");
    const role = snap.findIndex((m) => m.role === "roleChange");
    expect(model).toBeGreaterThan(-1);
    expect(role).toBeGreaterThan(model);
    expect(snap[role]).toMatchObject({ from: "orchestrator", to: "coder", reason: "small_model" });
    manager.prompt(s.id, "again");
    await settled(manager, s.id);
    expect(main.calls[1]!.systemPrompt).not.toContain("# Role");
    expect(names(main.calls[1]!)).not.toContain(SKILL_READ_TOOL);
  });

  test("a pending large role goes when the model changes to a small one during the turn", async () => {
    const { manager, main } = setup();
    const gate = deferred();
    main.reply({ text: ["a"], gate: gate.promise });
    const s = await code(manager, "hi");
    await main.waitForCall(1);
    await manager.setRole(s.id, "reviewer");
    await manager.setModel(s.id, { connectionId: "a", modelId: "small" });
    gate.resolve();
    await settled(manager, s.id);
    expect(manager.get(s.id)!.model.modelId).toBe("small");
    expect(manager.get(s.id)!.role).toBe("coder");
    expect(manager.get(s.id)!.pendingRole).toBeUndefined();
    expect(roleLines(manager, s.id)).toEqual([]);
  });

  test("a fallback keeps a pending role the small model allows; it applies when the turn ends (codex round 2)", async () => {
    const { manager, main } = setup();
    const gate = deferred();
    main.reply({ text: ["a"], gate: gate.promise });
    const s = await code(manager, "hi", { role: "reviewer" });
    await main.waitForCall(1);
    await manager.setRole(s.id, "pm");
    await manager.setModel(s.id, { connectionId: "a", modelId: "small" });
    gate.resolve();
    await settled(manager, s.id);
    expect(manager.get(s.id)!.model.modelId).toBe("small");
    expect(manager.get(s.id)!.role).toBe("pm");
    expect(manager.get(s.id)!.pendingRole).toBeUndefined();
  });

  test("a role chosen after a larger model during the turn is checked on that model (codex round 2)", async () => {
    const { manager, main } = setup();
    const gate = deferred();
    main.reply({ text: ["a"], gate: gate.promise });
    const s = await manager.create({ cwd: repo, prompt: "hi", model: "small", connectionId: "a", inPlace: true, permissionMode: "bypass" });
    await main.waitForCall(1);
    await manager.setModel(s.id, { connectionId: "a", modelId: "m" });
    await manager.setRole(s.id, "reviewer");
    gate.resolve();
    await settled(manager, s.id);
    expect(manager.get(s.id)!.model.modelId).toBe("m");
    expect(manager.get(s.id)!.role).toBe("reviewer");
  });
});

describe("a chip's role from `start_task`", () => {
  test("`role: reviewer` makes a reviewer chip; an unknown or unfit role is the model's error", async () => {
    const main = createFakeLlm();
    const chips = createFakeLlm();
    const { manager } = setup({
      streamFn: (model, context, options) => (context.systemPrompt?.includes("You are a task started by another session") ? chips : main).streamFn(model, context, options),
    });
    chips.reply({ text: ["reviewed"] });
    main.reply(
      { toolCalls: [{ name: "start_task", args: { title: "review", brief: "review the change", role: "reviewer" } }] },
      { toolCalls: [{ name: "start_task", args: { title: "x", brief: "plan", role: "orchestrator" } }] },
      { toolCalls: [{ name: "start_task", args: { title: "y", brief: "plan", role: "pirate" } }] },
      { toolCalls: [{ name: "start_task", args: { title: "z", brief: "small", role: "reviewer", model: "small" } }] },
      { text: ["started"] },
      { text: ["noted"] },
    );
    const s = await manager.create({ cwd: repo, prompt: "start a background task", model: "m", connectionId: "a", permissionMode: "bypass" });
    const chip = await until(() => manager.list().find((x) => x.parentId === s.id), "the chip");
    expect(chip.role).toBe("reviewer");
    await until(() => manager.list().filter((x) => x.parentId === s.id).every((x) => FINAL.includes(x.status)) && manager.get(s.id)!.status === "done" && manager.get(s.id), "all settle");
    expect(manager.list().filter((x) => x.parentId === s.id)).toHaveLength(1);
    const results = manager.snapshot(s.id).filter((m): m is Extract<ChatMessage, { role: "toolResult" }> => m.role === "toolResult" && m.toolName === "start_task");
    expect(results.map((r) => r.isError)).toEqual([false, true, true, true]);
    expect(results[1]!.text).toContain("not for a chip session");
    expect(results[2]!.text).toContain('Unknown role "pirate"');
    expect(results[3]!.text).toContain("at least 32768 tokens");
    expect(chips.calls[0]!.systemPrompt).toContain("# Role: Reviewer");
    expect(names(chips.calls[0]!)).toContain(SKILL_READ_TOOL);
  });
});

describe("the reviewer's limits", () => {
  // Only the test repository's own git configuration (codex rounds 1 and 2): none of the developer's global or system one.
  const saved: Record<string, string | undefined> = {};
  const isolated = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_EXTERNAL_DIFF: undefined, GIT_CONFIG: undefined };
  beforeAll(() => {
    for (const [k, v] of Object.entries(isolated)) {
      saved[k] = process.env[k];
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  afterAll(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  const rules = () => new PermissionRules();
  const base = (tool: string, args: unknown) => ({ mode: "auto" as const, tool, args, cwd: repo, scope: repo, project: repo, roleLimit: { role: "reviewer" as const, writes: "none" as const } });

  test("in Auto: writes and commands that may change files ask, with no «Всегда»; reads and read-only commands run", async () => {
    const r = rules();
    for (const [tool, args] of [
      ["write", { path: "a.txt", content: "x" }],
      ["edit", { path: "README.md", edits: [] }],
      ["bash", { command: "touch x" }],
      ["bash", { command: "echo hi > out.txt" }],
      ["bash", { command: "pnpm build" }],
      ["bash", { command: "find . -delete" }],
      ["bash", { command: "git diff --output=x.patch" }],
      ["bash", { command: "ls; rm x" }],
      ["bash", { command: "bun test" }],
      ["bash", { command: "make test" }],
      ["bash", { command: "rg --pre=./x foo" }],
      ["bash", { command: "git diff --ext-diff" }],
      ["bash", { command: "file -C -m magic" }],
      ["bash", { command: "rg --hostname-bin=./x foo" }],
      ["start_task", { title: "t", brief: "write it" }],
      ["message_task", { id: "x", text: "write it" }],
    ] as const) {
      const d = await decide(base(tool, args), r);
      expect(d.allow, `${tool} ${JSON.stringify(args)}`).toBe(false);
      if (d.allow) continue;
      expect(d.reasons).toContainEqual({ code: "role_limit", params: { role: "reviewer", tool } });
      expect(d.alwaysRules).toBeUndefined();
    }
    // An MCP tool not marked read-only asks; a read-only one runs.
    const mcp = (readOnly: boolean) => ({ ...base("mcp__fs__write", {}), mcp: { server: "fs", scope: "global" as const, tool: "write", readOnly } });
    expect((await decide(mcp(false), r)).allow).toBe(false);
    expect(await decide(mcp(true), r)).toEqual({ allow: true });
    for (const [tool, args] of [
      ["read", { path: "README.md" }],
      ["bash", { command: "git diff HEAD~1" }],
      ["bash", { command: "grep -rn foo . | head" }],
      ["bash", { command: "rg -n foo src 2>/dev/null" }],
      ["bash", { command: "cat README.md 2>&1" }],
      [SKILL_READ_TOOL, { name: "report" }],
    ] as const) {
      expect(await decide(base(tool, args), r), `${tool} ${JSON.stringify(args)}`).toEqual({ allow: true });
    }
    // Without the role, the same write runs in Auto.
    const { roleLimit: _, ...coder } = base("write", { path: "a.txt", content: "x" });
    expect(await decide(coder, r)).toEqual({ allow: true });
  });

  test("in Auto: git asks when its configuration names a helper program, unless the command's own flags turn it off (REL-193)", async () => {
    const r = rules();
    // Whether the role asks (Auto itself asks about `git blame`, an unknown command).
    const asks = async (command: string) => {
      const d = await decide(base("bash", { command }), r);
      return !d.allow && d.reasons.some((x) => x.code === "role_limit");
    };
    // No helper configured: plain read-only git runs.
    expect(await asks("git diff")).toBe(false);
    expect(await asks("git log -p")).toBe(false);
    await gitOk(repo, ["config", "diff.external", "./x.sh"]);
    for (const command of ["git diff", "git diff HEAD~1 && ls", "git status -v"]) expect(await asks(command), command).toBe(true);
    expect(await asks("git diff --no-ext-diff --no-textconv HEAD")).toBe(false);
    expect(await asks("git status")).toBe(false);
    // A `cd` may reach another repository: ask even if the helpers there may be off.
    expect(await asks("cd .. && git diff --no-ext-diff --no-textconv && git status")).toBe(true);
    await gitOk(repo, ["config", "--unset", "diff.external"]);
    await gitOk(repo, ["config", "diff.bin.textconv", "./conv.sh"]);
    for (const command of ["git log -p", "git show HEAD", "git blame README.md", "git diff --no-ext-diff"]) expect(await asks(command), command).toBe(true);
    expect(await asks("git blame --no-textconv README.md")).toBe(false);
    expect(await asks("git log --no-textconv --no-ext-diff -p")).toBe(false);
    // The flags count right after the subcommand only: after `--` they are paths, elsewhere maybe an option's value.
    for (const command of ["git log -p --no-ext-diff --no-textconv", "git diff -- --no-ext-diff --no-textconv", "git log --grep --no-ext-diff --no-textconv -p", "git blame README.md --no-textconv"]) {
      expect(await asks(command), command).toBe(true);
    }
    await gitOk(repo, ["config", "--unset", "diff.bin.textconv"]);
    // fsmonitor naming a program has no flag that turns it off; a boolean one is git's own daemon.
    await gitOk(repo, ["config", "core.fsmonitor", "true"]);
    expect(await asks("git status")).toBe(false);
    await gitOk(repo, ["config", "core.fsmonitor", "./hook.sh"]);
    for (const command of ["git status", "git diff --no-ext-diff --no-textconv"]) expect(await asks(command), command).toBe(true);
    await gitOk(repo, ["config", "--unset", "core.fsmonitor"]);
    // Helpers no flag turns off: a clean filter, a signature program, an initialized submodule.
    for (const [key, value] of [["filter.lfs.clean", "./clean.sh"], ["gpg.program", "./gpg.sh"], ["gpg.ssh.program", "./ssh.sh"], ["submodule.lib.url", "../lib"]] as const) {
      await gitOk(repo, ["config", key, value]);
      expect(await asks("git status"), key).toBe(true);
      expect(await asks("git log --no-ext-diff --no-textconv"), key).toBe(true);
      await gitOk(repo, ["config", "--unset", key]);
    }
    // A gitlink with no submodule configuration at all (security review): status may run git in its folder.
    await gitOk(repo, ["update-index", "--add", "--cacheinfo", `160000,${(await gitOk(repo, ["rev-parse", "HEAD"])).trim()},vendor/lib`]);
    expect(await asks("git status")).toBe(true);
    // Also from a subfolder of the repository: status there still looks at the whole work tree.
    await mkdir(join(repo, "docs"), { recursive: true });
    expect((await decide({ ...base("bash", { command: "git status" }), cwd: join(repo, "docs") }, r)).allow).toBe(false);
    await gitOk(repo, ["rm", "-q", "--cached", "vendor/lib"]);
    expect(await asks("git status")).toBe(false);
    // A system path to git, abbreviated or bundled flags that turn a helper on again (security review).
    await gitOk(repo, ["config", "diff.external", "./x.sh"]);
    for (const command of ["/usr/bin/git diff", "git diff --no-ext-diff --no-textconv --ext-d", "git log -p --no-ext-diff --no-textconv --textc", "git status -sv", "git status --verb"]) {
      expect(await asks(command), command).toBe(true);
    }
    expect(await asks("/usr/bin/git diff --no-ext-diff --no-textconv")).toBe(false);
    expect(await asks("git status -sb")).toBe(false);
    await gitOk(repo, ["config", "--unset", "diff.external"]);
    // A post-index-change hook (codex round 1): status may write the index; in the hooks folder or core.hooksPath.
    await writeFile(join(repo, ".git", "hooks", "post-index-change"), "#!/bin/sh\n", { mode: 0o755 });
    expect(await asks("git status")).toBe(true);
    await rm(join(repo, ".git", "hooks", "post-index-change"));
    expect(await asks("git status")).toBe(false);
    await mkdir(join(root, "hooks"));
    await writeFile(join(root, "hooks", "post-index-change"), "#!/bin/sh\n", { mode: 0o755 });
    await gitOk(repo, ["config", "core.hooksPath", join(root, "hooks")]);
    expect(await asks("git diff --no-ext-diff --no-textconv")).toBe(true);
    await gitOk(repo, ["config", "--unset", "core.hooksPath"]);
    // An alternate's refs command, a partial clone (codex round 2): no flag turns them off.
    for (const [key, value] of [["core.alternateRefsCommand", "./refs.sh"], ["extensions.partialClone", "origin"], ["remote.origin.promisor", "true"]] as const) {
      await gitOk(repo, ["config", key, value]);
      expect(await asks("git log --no-ext-diff --no-textconv -p"), key).toBe(true);
      await gitOk(repo, ["config", "--unset", key]);
    }
    // `GIT_CONFIG` in the daemon's environment: git config would read only that file, diff the usual ones.
    await gitOk(repo, ["config", "diff.external", "./x.sh"]);
    process.env.GIT_CONFIG = "/dev/null";
    try {
      expect(await asks("git diff")).toBe(true);
    } finally {
      delete process.env.GIT_CONFIG;
    }
  });

  test("PM in Auto: a Markdown plan document runs, code and commands that change files ask", async () => {
    const r = rules();
    await writeFile(join(repo, "notes.md"), "x");
    const pm = (tool: string, args: unknown) => ({ ...base(tool, args), roleLimit: { role: "pm" as const, writes: "plan" as const } });
    expect(await decide(pm("write", { path: "docs/plan.md", content: "x" }), r)).toEqual({ allow: true });
    expect(await decide(pm("edit", { path: "notes.MD", edits: [] }), r)).toEqual({ allow: true });
    for (const [tool, args] of [
      ["write", { path: "src/app.ts", content: "x" }],
      ["edit", { path: "README" , edits: [] }],
      ["bash", { command: "touch src/a.ts" }],
      ["bash", { command: "echo x > plan.md" }],
    ] as const) {
      const d = await decide(pm(tool, args), r);
      expect(d.allow, `${tool} ${JSON.stringify(args)}`).toBe(false);
      if (!d.allow) expect(d.reasons).toContainEqual({ code: "role_limit", params: { role: "pm", tool } });
    }
    // A link named `.md` to a file that is not one.
    await writeFile(join(repo, "code.ts"), "x");
    await Bun.$`ln -s code.ts ${join(repo, "code.md")}`.quiet();
    expect((await decide(pm("write", { path: "code.md", content: "x" }), r)).allow).toBe(false);
    // A Markdown name that is a hard link to code (codex round 2): a write there changes the code.
    await writeFile(join(repo, "lib.ts"), "x");
    await Bun.$`ln ${join(repo, "lib.ts")} ${join(repo, "lib.md")}`.quiet();
    expect((await decide(pm("write", { path: "lib.md", content: "x" }), r)).allow).toBe(false);
  });

  test("a PM session in Auto waits before writing code, writes its plan", async () => {
    const { manager, main } = setup();
    main.reply({ toolCalls: [{ name: "write", args: { path: "PLAN.md", content: "# Plan" } }] }, { toolCalls: [{ name: "write", args: { path: "a.ts", content: "x" } }] }, { text: ["after"] });
    const s = await code(manager, "plan it", { role: "pm", permissionMode: "auto" });
    const w = await until(() => manager.get(s.id)?.status === "waiting" && manager.get(s.id), "PM waits");
    expect(w.permissionRequest!.tool).toBe("write");
    expect(w.permissionRequest!.reasons).toContainEqual({ code: "role_limit", params: { role: "pm", tool: "write" } });
    await manager.permissionReply(s.id, w.permissionRequest!.id, "deny");
    await settled(manager, s.id);
    expect(await Bun.file(join(repo, "PLAN.md")).text()).toBe("# Plan");
    expect(await Bun.file(join(repo, "a.ts")).exists()).toBe(false);
  });

  test("a reviewer session in Auto waits for permission before a write; a coder one writes", async () => {
    const { manager, main } = setup();
    main.reply({ toolCalls: [{ name: "write", args: { path: "a.txt", content: "x" } }] }, { text: ["after"] });
    const s = await code(manager, "write it", { role: "reviewer", permissionMode: "auto" });
    const w = await until(() => manager.get(s.id)?.status === "waiting" && manager.get(s.id), "the reviewer waits");
    expect(w.permissionRequest!.reasons).toContainEqual({ code: "role_limit", params: { role: "reviewer", tool: "write" } });
    expect(w.permissionRequest!.alwaysRules).toBeUndefined();
    await manager.permissionReply(s.id, w.permissionRequest!.id, "deny");
    await settled(manager, s.id);
    main.reply({ toolCalls: [{ name: "write", args: { path: "b.txt", content: "x" } }] }, { text: ["after"] });
    const c = await code(manager, "write it", { permissionMode: "auto" });
    expect((await settled(manager, c.id)).status).toBe("done");
  });
});

describe("Designer", () => {
  test("gets `drawing` and `canvas` from the start on a large window, not on a small one (they come on demand)", async () => {
    const { manager, main } = setup({ canvasTools: true });
    main.reply({ text: ["a"] }, { text: ["b"] }, { text: ["c"] });
    const big = await code(manager, "hi", { role: "designer" });
    await settled(manager, big.id);
    expect(manager.get(big.id)!.toolGroups).toEqual(["drawing", "canvas"]);
    expect(names(main.calls[0]!)).toContain("design_edit");
    expect(names(main.calls[0]!)).toContain("canvas_read");
    expect(main.calls[0]!.systemPrompt).toContain("# Role: Designer");
    const small = await manager.create({ cwd: repo, prompt: "hi", model: "small", connectionId: "a", inPlace: true, permissionMode: "bypass", role: "designer" });
    await settled(manager, small.id);
    expect(manager.get(small.id)!.role).toBe("designer");
    expect(manager.get(small.id)!.toolGroups).toBeUndefined();
    expect(names(main.calls[1]!)).toContain("tools_enable");
    expect(names(main.calls[1]!)).not.toContain("canvas_read");
    // A chat too, and a change to Designer on a large window turns the groups on.
    const chat = await manager.create({ cwd: "", chat: true, prompt: "hi", model: "m", connectionId: "a" });
    await settled(manager, chat.id);
    await manager.setRole(chat.id, "designer");
    expect(manager.get(chat.id)!.toolGroups).toEqual(["drawing", "canvas"]);
  });
});

describe("PM and Designer texts (ROLE-189)", () => {
  test("role texts are 300-600 tokens by the project's counter, skills short; attribution headers are not sent", () => {
    const sizes: Record<string, number> = {};
    for (const id of ["pm", "designer"] as const) {
      const def = roleDef(id);
      const text = Math.round(estimateText(withoutHeader(def.text).trim()));
      sizes[id] = text;
      expect(text, id).toBeGreaterThanOrEqual(300);
      expect(text, id).toBeLessThanOrEqual(600);
      sizes[`${id} prompt`] = Math.round(estimateText(rolePrompt(id)));
      expect(rolePrompt(id)).not.toContain("<!--");
      for (const k of def.skills) {
        const n = Math.round(estimateText(k.doc));
        sizes[`${id}/${k.name}`] = n;
        expect(k.doc.startsWith("# Skill: "), k.name).toBe(true);
        expect(k.doc).not.toContain("<!--");
        expect(n, k.name).toBeLessThanOrEqual(900);
        expect(rolePrompt(id)).toContain(`- \`${k.name}\`: `);
      }
    }
    // The measures for the report (ROLE-189).
    console.log("role sizes (tokens, estimateText):", JSON.stringify(sizes));
    expect(withoutHeader("<!--\nby X\n-->\n# Skill: a\n")).toBe("# Skill: a\n");
    expect(withoutHeader("# Skill: a <!-- kept -->")).toBe("# Skill: a <!-- kept -->");
  });

  test("PM reads its skills, writes its plan as Markdown and waits before code (Auto)", async () => {
    const { manager, main } = setup();
    main.reply(
      { toolCalls: [{ name: SKILL_READ_TOOL, args: { name: "task-breakdown" } }] },
      { toolCalls: [{ name: "write", args: { path: "docs/plan/login.md", content: "- [ ] T1 Login form" } }] },
      { toolCalls: [{ name: "write", args: { path: "src/login.ts", content: "export {}" } }] },
      { text: ["after"] },
    );
    const s = await code(manager, "plan the login screen", { role: "pm", permissionMode: "auto" });
    const w = await until(() => manager.get(s.id)?.status === "waiting" && manager.get(s.id), "PM waits before code");
    expect(w.permissionRequest!.tool).toBe("write");
    expect(w.permissionRequest!.reasons).toContainEqual({ code: "role_limit", params: { role: "pm", tool: "write" } });
    await manager.permissionReply(s.id, w.permissionRequest!.id, "deny");
    await settled(manager, s.id);
    const call = main.calls[0]!;
    expect(call.systemPrompt).toContain("# Role: PM");
    expect(call.systemPrompt).toContain("You do not write code.");
    for (const k of ["clarify", "write-spec", "task-breakdown"]) expect(call.systemPrompt).toContain(`- \`${k}\`: `);
    expect(names(call)).toContain(SKILL_READ_TOOL);
    const results = manager.snapshot(s.id).filter((m): m is Extract<ChatMessage, { role: "toolResult" }> => m.role === "toolResult");
    expect(results[0]!.text).toContain("# Skill: break the work into tasks");
    expect(results[0]!.text).not.toContain("THIRD_PARTY_NOTICES");
    expect(await Bun.file(join(repo, "docs/plan/login.md")).text()).toBe("- [ ] T1 Login form");
    expect(await Bun.file(join(repo, "src/login.ts")).exists()).toBe(false);
  });

  test("Designer: its skills on any window; drawing and canvas from the start only on a large one", async () => {
    const { manager, main } = setup({ canvasTools: true });
    main.reply({ toolCalls: [{ name: SKILL_READ_TOOL, args: { name: "a11y-check" } }] }, { text: ["a"] }, { text: ["b"] });
    const big = await code(manager, "draw a login screen", { role: "designer" });
    await settled(manager, big.id);
    const small = await manager.create({ cwd: repo, prompt: "hi", model: "small", connectionId: "a", inPlace: true, permissionMode: "bypass", role: "designer" });
    await settled(manager, small.id);
    const [onBig, , onSmall] = main.calls;
    for (const call of [onBig!, onSmall!]) {
      expect(call.systemPrompt).toContain("# Role: Designer");
      for (const k of ["design-workflow", "ui-checklist", "a11y-check"]) expect(call.systemPrompt).toContain(`- \`${k}\`: `);
      expect(names(call)).toContain(SKILL_READ_TOOL);
    }
    expect(names(onBig!)).toContain("design_show");
    expect(names(onBig!)).toContain("canvas_add_frame");
    expect(names(onSmall!)).not.toContain("design_show");
    expect(names(onSmall!)).not.toContain("canvas_add_frame");
    expect(names(onSmall!)).toContain("tools_enable");
    const read = manager.snapshot(big.id).find((m): m is Extract<ChatMessage, { role: "toolResult" }> => m.role === "toolResult")!;
    expect(read.text).toContain("# Skill: accessibility check");
    // The skill has the model measure contrast with the tool, not estimate it (ROLE-191).
    expect(read.text).toContain("Measure every pair with `color_contrast`");
    expect(read.text).not.toContain("(estimated)");
  });
});
