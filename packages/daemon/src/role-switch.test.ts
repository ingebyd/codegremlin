// The agent's role switch (ROLE-197, SPEC 6.18): `role_switch` to a role with no more rights applies from the next turn
// without asking; to a wider one it asks the user (`RoleSwitchRequest`) in every mode, Bypass too; a no is the model's
// refusal. A small model cannot get Orchestrator or Reviewer, chips have no tool, the role texts say when to switch.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StreamFn } from "@mariozechner/pi-agent-core";
import type { Context } from "@mariozechner/pi-ai";
import { estimateOverhead } from "./compaction/core.ts";
import { SUMMARY_SYSTEM_PROMPT } from "./compaction/summary.ts";
import { gitOk } from "./git.ts";
import { LOCAL_CONNECTION_ID, localModel } from "./models.ts";
import { decide } from "./permissions/policy.ts";
import { PermissionRules } from "./permissions/store.ts";
import { systemPromptBuilder } from "./prompts/index.ts";
import { ROLE_SWITCH_REASON_MAX, type ChatMessage, type ServerMessage, type SessionMeta, type SessionStatus } from "./protocol.ts";
import { availableRoles, restoreRoleChanges, rolePrompt, roleRank, ROLES, ROLE_SWITCH_TOOL, roleSwitchReason, roleWider } from "./roles.ts";
import { SessionManager, type SessionManagerOptions, type SessionRecord } from "./sessions.ts";
import { SessionStore } from "./store.ts";
import { createFakeLlm, deferred, type FakeLlm } from "./testing/fake-llm.ts";
import { createTools } from "./tools/index.ts";
import { formatSession, parseCli, runCli } from "./cli.ts";
import { startServer, type DaemonServer } from "./server.ts";
import { TEST_TOKEN, TestClient } from "./testing/ws-client.ts";

let root: string;
let repo: string;
const managers: SessionManager[] = [];

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "gremlin-role-switch-")));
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

/** Model `small*` has an 8K window, any other 64K. */
const windowOf = (id: string) => (id.startsWith("small") ? 8_192 : 65_536);

function setup(opts: Partial<SessionManagerOptions> & { store?: SessionStore<SessionRecord> } = {}): { manager: SessionManager; main: FakeLlm; events: ServerMessage[] } {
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
  return { manager, main, events };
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
const asking = (m: SessionManager, id: string) => until(() => m.get(id)?.status === "waiting" && m.get(id)!.roleSwitchRequest && m.get(id), "the role switch ask");
const names = (ctx: Context) => (ctx.tools ?? []).map((t) => t.name);
const roleLines = (m: SessionManager, id: string) => m.snapshot(id).filter((x): x is Extract<ChatMessage, { role: "roleChange" }> => x.role === "roleChange");
const switchResults = (m: SessionManager, id: string) =>
  m.snapshot(id).filter((x): x is Extract<ChatMessage, { role: "toolResult" }> => x.role === "toolResult" && x.toolName === ROLE_SWITCH_TOOL);
const code = (m: SessionManager, prompt: string, extra: Record<string, unknown> = {}): Promise<SessionMeta> =>
  m.create({ cwd: repo, prompt, model: "m", connectionId: "a", inPlace: true, permissionMode: "auto", ...extra });
const switchTo = (role: string, reason = "the user wants it") => ({ toolCalls: [{ name: ROLE_SWITCH_TOOL, args: { role, reason } }] });

describe("strictness from the registry", () => {
  test("writes none < plan < any; Orchestrator above Coder; Companion, Coder and Designer equal", () => {
    expect(Object.fromEntries(ROLES.map((r) => [r.id, roleRank(r.id)]))).toEqual({ companion: 2, coder: 2, orchestrator: 3, reviewer: 0, pm: 1, designer: 2 });
    expect(roleWider("reviewer", "coder")).toBe(true);
    expect(roleWider("pm", "coder")).toBe(true);
    expect(roleWider("reviewer", "pm")).toBe(true);
    expect(roleWider("coder", "orchestrator")).toBe(true);
    expect(roleWider("coder", "reviewer")).toBe(false);
    expect(roleWider("coder", "designer")).toBe(false);
    expect(roleWider("designer", "coder")).toBe(false);
    expect(roleWider("orchestrator", "coder")).toBe(false);
  });

  test("available roles by kind and window; a reason is one line, cut at the limit", () => {
    expect(availableRoles("code", 65_536)).toEqual(["coder", "orchestrator", "reviewer", "pm", "designer"]);
    expect(availableRoles("code", 8_192)).toEqual(["coder", "pm", "designer"]);
    expect(availableRoles("chat", 8_192)).toEqual(["companion", "pm", "designer"]);
    expect(roleSwitchReason("  fix\n the  bug ")).toBe("fix the bug");
    expect(roleSwitchReason(42)).toBe("");
    const long = roleSwitchReason("x".repeat(500));
    expect(long).toHaveLength(ROLE_SWITCH_REASON_MAX);
    expect(long.endsWith("…")).toBe(true);
  });

  test("never asked about by the permission rules, in any mode and role", async () => {
    const call = { tool: ROLE_SWITCH_TOOL, args: { role: "coder", reason: "x" }, cwd: repo, scope: repo, project: repo, roleLimit: { role: "reviewer" as const, writes: "none" as const } };
    for (const mode of ["ask", "auto", "bypass"] as const) expect(await decide({ ...call, mode }, new PermissionRules())).toEqual({ allow: true });
  });

  test("an agent's change comes back over a restart with its reason", () => {
    const saved = [{ at: 1, from: "coder", to: "reviewer", reason: "agent", agentReason: "review asked", timestamp: 5 }];
    expect(restoreRoleChanges(saved, 2)).toEqual([{ at: 1, from: "coder", to: "reviewer", reason: "agent", agentReason: "review asked", timestamp: 5 }]);
  });
});

describe("a stricter role", () => {
  test("applies from the next turn without asking, with a line «agent: reason»", async () => {
    const { manager, main, events } = setup();
    main.reply(switchTo("reviewer", "the user asks for a review"), { text: ["switching"] }, { text: ["reviewing"] });
    const s = await code(manager, "look at the branch");
    await settled(manager, s.id);
    expect(events.some((e) => e.t === "roleSwitchRequest")).toBe(false);
    const [result] = switchResults(manager, s.id);
    expect(result!.isError).toBe(false);
    expect(result!.text).toContain("From the next turn you work as Reviewer");
    // The rest of the turn was still the coder's.
    expect(main.calls[1]!.systemPrompt).not.toContain("# Role: Reviewer");
    expect(manager.get(s.id)!.role).toBe("reviewer");
    expect(manager.get(s.id)!.pendingRole).toBeUndefined();
    expect(manager.get(s.id)!.pendingRoleReason).toBeUndefined();
    expect(roleLines(manager, s.id)).toEqual([
      expect.objectContaining({ from: "coder", to: "reviewer", reason: "agent", agentReason: "the user asks for a review" }),
    ]);
    manager.prompt(s.id, "go");
    await settled(manager, s.id);
    expect(main.calls[2]!.systemPrompt).toContain("# Role: Reviewer");
  });

  test("pending with the agent's reason during the turn; the user's own choice replaces it", async () => {
    const { manager, main } = setup();
    const gate = deferred();
    main.reply(switchTo("pm", "plan first"), { text: ["ok"], gate: gate.promise });
    const s = await code(manager, "let us plan");
    await main.waitForCall(2);
    expect(manager.get(s.id)).toMatchObject({ role: "coder", pendingRole: "pm", pendingRoleReason: "plan first" });
    expect(await manager.setRole(s.id, "designer")).toEqual({ role: "coder", pending: true });
    expect(manager.get(s.id)!.pendingRoleReason).toBeUndefined();
    gate.resolve();
    await settled(manager, s.id);
    expect(roleLines(manager, s.id)).toEqual([expect.objectContaining({ to: "designer", reason: "user" })]);
  });
});

describe("a wider role", () => {
  test("Yes: the ask names both roles and the reason; the role applies from the next turn", async () => {
    const { manager, main, events } = setup();
    main.reply(switchTo("coder", "the user wants the findings fixed"), { text: ["fixing next turn"] }, { text: ["fixed"] });
    const s = await code(manager, "fix what you found", { role: "reviewer" });
    const w = await asking(manager, s.id);
    const req = w.roleSwitchRequest!;
    expect(req).toMatchObject({ from: "reviewer", to: "coder", reason: "the user wants the findings fixed" });
    expect(events).toContainEqual({ t: "roleSwitchRequest", id: s.id, request: req });
    manager.roleSwitchReply(s.id, req.id, "yes");
    await settled(manager, s.id);
    expect(events).toContainEqual({ t: "roleSwitchResolved", id: s.id, requestId: req.id, outcome: "yes" });
    expect(manager.get(s.id)!.roleSwitchRequest).toBeUndefined();
    const [result] = switchResults(manager, s.id);
    expect(result!.isError).toBe(false);
    expect(result!.text).toContain("The user agreed");
    expect(manager.get(s.id)!.role).toBe("coder");
    expect(roleLines(manager, s.id).at(-1)).toMatchObject({ from: "reviewer", to: "coder", reason: "agent", agentReason: "the user wants the findings fixed" });
    // A late other answer finds nothing; the same one is no error (another client's double).
    expect(() => manager.roleSwitchReply(s.id, req.id, "no")).toThrow(expect.objectContaining({ code: "role_switch_request_gone" }));
  });

  test("No: the model reads the refusal, the role stays", async () => {
    const { manager, main, events } = setup();
    main.reply(switchTo("coder", "to fix it"), { text: ["staying a reviewer"] });
    const s = await code(manager, "fix it", { role: "reviewer" });
    const req = (await asking(manager, s.id)).roleSwitchRequest!;
    manager.roleSwitchReply(s.id, req.id, "no");
    await settled(manager, s.id);
    expect(events).toContainEqual({ t: "roleSwitchResolved", id: s.id, requestId: req.id, outcome: "no" });
    const [result] = switchResults(manager, s.id);
    expect(result!.isError).toBe(true);
    expect(result!.text).toContain("The user said no: you stay Reviewer");
    expect(manager.get(s.id)!.role).toBe("reviewer");
    expect(roleLines(manager, s.id)).toEqual([]);
  });

  test("Bypass asks too, and so does Запрос; Coder to Orchestrator asks", async () => {
    for (const permissionMode of ["bypass", "ask"] as const) {
      const { manager, main } = setup();
      main.reply(switchTo("orchestrator", "several tasks"), { text: ["ok"] });
      const s = await code(manager, "split this into tasks", { permissionMode });
      const req = (await asking(manager, s.id)).roleSwitchRequest!;
      expect(req).toMatchObject({ from: "coder", to: "orchestrator" });
      // The permission request is not used: no «Всегда», nothing to let through by a mode change.
      expect(manager.get(s.id)!.permissionRequest).toBeUndefined();
      await manager.setPermissionMode(s.id, "bypass");
      expect(manager.get(s.id)!.status).toBe("waiting");
      manager.roleSwitchReply(s.id, req.id, "yes");
      await settled(manager, s.id);
      expect(manager.get(s.id)!.role).toBe("orchestrator");
    }
  });

  test("compared with the pending role: back to the session's own role after a stricter pick asks", async () => {
    const { manager, main } = setup();
    main.reply(switchTo("reviewer", "review"), switchTo("coder", "fix after all"), { text: ["ok"] });
    const s = await code(manager, "look, then decide");
    const req = (await asking(manager, s.id)).roleSwitchRequest!;
    expect(req).toMatchObject({ from: "reviewer", to: "coder" });
    manager.roleSwitchReply(s.id, req.id, "yes");
    await settled(manager, s.id);
    // Back to its own role: the pending one is taken back, no line.
    expect(manager.get(s.id)!.role).toBe("coder");
    expect(manager.get(s.id)!.pendingRole).toBeUndefined();
    expect(roleLines(manager, s.id)).toEqual([]);
  });

  test("a stop while asking: aborted, the role stays", async () => {
    const { manager, main, events } = setup();
    main.reply(switchTo("coder", "fix"));
    const s = await code(manager, "fix", { role: "pm" });
    const req = (await asking(manager, s.id)).roleSwitchRequest!;
    manager.abort(s.id);
    await settled(manager, s.id);
    expect(events).toContainEqual({ t: "roleSwitchResolved", id: s.id, requestId: req.id, outcome: "aborted" });
    expect(manager.get(s.id)).toMatchObject({ role: "pm", status: "stopped" });
    expect(manager.get(s.id)!.roleSwitchRequest).toBeUndefined();
    expect(() => manager.roleSwitchReply(s.id, req.id, "yes")).toThrow(expect.objectContaining({ code: "role_switch_request_gone" }));
  });
});

describe("refusals", () => {
  test("a small model: no Orchestrator or Reviewer in the list, a call for them is the model's error", async () => {
    const { manager, main } = setup();
    main.reply(switchTo("reviewer"), switchTo("orchestrator"), switchTo("pirate"), switchTo("companion"), { toolCalls: [{ name: ROLE_SWITCH_TOOL, args: { role: "pm", reason: "  " } }] }, { text: ["ok"] });
    const s = await code(manager, "hi", { model: "small" });
    await settled(manager, s.id);
    const tool = main.calls[0]!.tools!.find((t) => t.name === ROLE_SWITCH_TOOL)!;
    expect(tool.description).toContain("Roles: coder (code), pm (plans only), designer (screens).");
    const results = switchResults(manager, s.id);
    expect(results.map((r) => r.isError)).toEqual([true, true, true, true, true]);
    expect(results[0]!.text).toContain("at least 32768 tokens");
    expect(results[1]!.text).toContain("at least 32768 tokens");
    expect(results[2]!.text).toContain('Unknown role "pirate"');
    expect(results[3]!.text).toContain("not for a code session");
    expect(results[4]!.text).toContain("give a `reason`");
    expect(manager.get(s.id)!.role).toBe("coder");
    expect(manager.get(s.id)!.pendingRole).toBeUndefined();
  });

  test("a chip has no `role_switch` and no switch line in its role text", async () => {
    const main = createFakeLlm();
    const chips = createFakeLlm();
    const { manager } = setup({
      streamFn: (model, context, options) => (context.systemPrompt?.includes("You are a task started by another session") ? chips : main).streamFn(model, context, options),
    });
    chips.reply({ text: ["reviewed"] });
    main.reply({ toolCalls: [{ name: "start_task", args: { title: "review", brief: "review the change", role: "reviewer" } }] }, { text: ["started"] }, { text: ["noted"] });
    const s = await manager.create({ cwd: repo, prompt: "start a background task", model: "m", connectionId: "a", permissionMode: "bypass" });
    await chips.waitForCall(1);
    await until(() => manager.list().filter((x) => x.parentId === s.id).every((x) => FINAL.includes(x.status)) && manager.get(s.id)!.status === "done" && manager.get(s.id), "all settle");
    expect(names(main.calls[0]!)).toContain(ROLE_SWITCH_TOOL);
    expect(names(chips.calls[0]!)).not.toContain(ROLE_SWITCH_TOOL);
    expect(chips.calls[0]!.systemPrompt).toContain("# Role: Reviewer");
    expect(chips.calls[0]!.systemPrompt).not.toContain("role_switch");
  });

  test("off by the option: no tool, the prompt as without it", async () => {
    const { manager, main } = setup({ roleSwitchTool: false });
    main.reply({ text: ["a"] });
    await settled(manager, (await code(manager, "hi", { role: "reviewer" })).id);
    expect(names(main.calls[0]!)).not.toContain(ROLE_SWITCH_TOOL);
    expect(main.calls[0]!.systemPrompt).not.toContain("role_switch");
  });
});

describe("the prompt", () => {
  test("each non-base role text ends with its switch line when the session has the tool; the base roles grow only by the tool", async () => {
    for (const r of ROLES) {
      if (r.text) expect(rolePrompt(r.id, true)).toContain(r.switchHint);
      else expect(r.switchHint).toBe("");
      expect(rolePrompt(r.id, false)).not.toContain("role_switch");
    }
    const { manager, main } = setup();
    main.reply({ text: ["a"] }, { text: ["b"] }, { text: ["c"] });
    await settled(manager, (await code(manager, "hi")).id);
    await settled(manager, (await manager.create({ cwd: "", chat: true, prompt: "hi", model: "m", connectionId: "a" })).id);
    await settled(manager, (await code(manager, "hi", { role: "reviewer" })).id);
    const [coder, companion, reviewer] = main.calls;
    expect(reviewer!.systemPrompt).toContain(ROLES.find((r) => r.id === "reviewer")!.switchHint);
    const size = (ctx: Context) => estimateOverhead(ctx.systemPrompt ?? "", ctx.tools ?? []);
    const without = (ctx: Context) => ({ ...ctx, tools: ctx.tools!.filter((t) => t.name !== ROLE_SWITCH_TOOL) });
    for (const [name, ctx] of [["coder", coder!], ["companion", companion!]] as const) {
      expect(ctx.systemPrompt).not.toContain("role_switch");
      const added = size(ctx) - size(without(ctx));
      console.log(`role_switch: ${name} prompt ${size(ctx)} tokens, the tool ${added} (estimateOverhead)`);
      expect(added).toBeGreaterThan(40);
      expect(added).toBeLessThanOrEqual(100);
    }
  });
});

describe("codex round 1", () => {
  test("a yes sets the role at once, before the run slot comes back; a later choice of the user wins", async () => {
    const { manager, main } = setup({ maxConcurrent: 1 });
    const gate = deferred();
    main.reply(switchTo("coder", "fix it"), { text: ["other"], gate: gate.promise }, { text: ["fixing next turn"] });
    const s = await code(manager, "fix it", { role: "reviewer" });
    const req = (await asking(manager, s.id)).roleSwitchRequest!;
    // Another session takes the only slot while the user thinks.
    const other = await code(manager, "something else");
    await main.waitForCall(2);
    manager.roleSwitchReply(s.id, req.id, "yes");
    expect(manager.get(s.id)).toMatchObject({ pendingRole: "coder", pendingRoleReason: "fix it" });
    // The same answer from another client a moment later is taken, no error; another answer is gone.
    expect(() => manager.roleSwitchReply(s.id, req.id, "yes")).not.toThrow();
    expect(() => manager.roleSwitchReply(s.id, req.id, "no")).toThrow(expect.objectContaining({ code: "role_switch_request_gone" }));
    expect(await manager.setRole(s.id, "pm")).toEqual({ role: "reviewer", pending: true });
    gate.resolve();
    await settled(manager, other.id);
    await settled(manager, s.id);
    expect(manager.get(s.id)!.role).toBe("pm");
    expect(roleLines(manager, s.id)).toEqual([expect.objectContaining({ to: "pm", reason: "user" })]);
    // The model reads the role it will have, not the one it asked for (codex round 2).
    expect(switchResults(manager, s.id)[0]!.text).toContain("The user agreed, then chose PM (pm) themselves");
  });

  test("off the tool groups too, the roles follow a model change of the window (codex round 2)", async () => {
    const { manager, main } = setup({ toolGroups: undefined });
    main.reply({ text: ["a"] }, { text: ["b"] });
    const s = await code(manager, "hi", { model: "small" });
    await settled(manager, s.id);
    await manager.setModel(s.id, { connectionId: "a", modelId: "m" });
    manager.prompt(s.id, "again");
    await settled(manager, s.id);
    const description = (i: number) => main.calls[i]!.tools!.find((t) => t.name === ROLE_SWITCH_TOOL)!.description;
    expect(description(0)).not.toContain("orchestrator");
    expect(description(1)).toContain("orchestrator (runs chips)");
  });

  test("an answer after the session was deleted finds the request gone", async () => {
    const { manager, main } = setup();
    main.reply(switchTo("coder", "fix"));
    const s = await code(manager, "fix", { role: "reviewer" });
    const req = (await asking(manager, s.id)).roleSwitchRequest!;
    await manager.delete(s.id);
    expect(() => manager.roleSwitchReply(s.id, req.id, "yes")).toThrow(expect.objectContaining({ code: "role_switch_request_gone" }));
  });

  test("the roles of the tool follow a model change of the window", async () => {
    const { manager, main } = setup();
    main.reply({ text: ["a"] }, { text: ["b"] });
    const s = await code(manager, "hi", { model: "small" });
    await settled(manager, s.id);
    await manager.setModel(s.id, { connectionId: "a", modelId: "m" });
    manager.prompt(s.id, "again");
    await settled(manager, s.id);
    const description = (i: number) => main.calls[i]!.tools!.find((t) => t.name === ROLE_SWITCH_TOOL)!.description;
    expect(description(0)).not.toContain("orchestrator");
    expect(description(1)).toContain("orchestrator (runs chips)");
  });

  test("the CLI shows the ask with how to answer it", () => {
    const meta = { id: "s1", status: "waiting", updatedAt: 0, title: "t", cwd: "/p", model: { modelId: "m", connectionId: "a" }, permissionMode: "bypass", roleSwitchRequest: { id: "r1", toolCallId: "c", from: "pm", to: "coder", reason: "build it", at: 0 } } as unknown as SessionMeta;
    const text = formatSession(meta);
    expect(text).toContain("[role switch] the agent asks to work as coder (now pm): build it");
    expect(text).toContain("--reply s1 --request r1 yes|no");
  });
});

describe("ROLE-199: the codex review from main", () => {
  test("1: the tool lists the roles of the next turn's model; a model chosen during the turn changes them at once", async () => {
    const { manager, main } = setup();
    const gate = deferred();
    main.reply({ toolCalls: [{ name: "read", args: { path: "README.md" } }], gate: gate.promise }, switchTo("reviewer", "review"), { text: ["ok"] });
    const s = await code(manager, "hi");
    await main.waitForCall(1);
    // A small model chosen during the turn: the next turn has its window, so the tool no longer offers Reviewer.
    expect(await manager.setModel(s.id, { connectionId: "a", modelId: "small" })).toMatchObject({ pending: true });
    gate.resolve();
    await settled(manager, s.id);
    const description = (i: number) => main.calls[i]!.tools!.find((t) => t.name === ROLE_SWITCH_TOOL)!.description;
    expect(description(0)).toContain("reviewer (");
    expect(description(1)).not.toContain("reviewer (");
    expect(description(1)).toContain("Roles: coder (code), pm (plans only), designer (screens).");
    // The call checks by the same list: refused.
    expect(switchResults(manager, s.id)[0]!.text).toContain("at least 32768 tokens");
  });

  test("1: the other way, a large model chosen during the turn offers the large roles at once", async () => {
    const { manager, main } = setup();
    const gate = deferred();
    main.reply({ toolCalls: [{ name: "read", args: { path: "README.md" } }], gate: gate.promise }, { text: ["ok"] });
    const s = await code(manager, "hi", { model: "small" });
    await main.waitForCall(1);
    await manager.setModel(s.id, { connectionId: "a", modelId: "m" });
    gate.resolve();
    await settled(manager, s.id);
    const description = (i: number) => main.calls[i]!.tools!.find((t) => t.name === ROLE_SWITCH_TOOL)!.description;
    expect(description(0)).not.toContain("orchestrator (");
    expect(description(1)).toContain("orchestrator (runs chips)");
  });

  test("2: a yes whose role became unavailable meanwhile reaches the clients as such", async () => {
    const { manager, main, events } = setup();
    main.reply(switchTo("orchestrator", "several tasks"), { text: ["staying"] });
    const s = await code(manager, "split it");
    const req = (await asking(manager, s.id)).roleSwitchRequest!;
    await manager.setModel(s.id, { connectionId: "a", modelId: "small" });
    expect(manager.roleSwitchReply(s.id, req.id, "yes")).toBe("settled");
    await settled(manager, s.id);
    const unavailable = { role: "orchestrator", reason: "small_model", window: 8_192, minWindow: 32_768 } as const;
    expect(events).toContainEqual({ t: "roleSwitchResolved", id: s.id, requestId: req.id, outcome: "yes", unavailable });
    // The same answer again (a client whose link broke) hears the same.
    expect(manager.roleSwitchReply(s.id, req.id, "yes")).toEqual({ repeated: unavailable });
    expect(manager.get(s.id)!.role).toBe("coder");
    expect(switchResults(manager, s.id)[0]!.text).toContain("at least 32768 tokens");
  });

  test("5: a stricter switch reads the role after the save: the user's choice meanwhile is what the model reads", async () => {
    const gate = deferred();
    let hold = false;
    class SlowStore extends SessionStore<SessionRecord> {
      override async save(record: SessionRecord): Promise<void> {
        if (hold && record.pendingRole === "reviewer") {
          hold = false;
          await gate.promise;
        }
        return super.save(record);
      }
    }
    const { manager, main } = setup({ store: new SlowStore(join(root, "store")) });
    main.reply(switchTo("reviewer", "review"), { text: ["ok"] });
    hold = true;
    const s = await code(manager, "look at it");
    await until(() => manager.get(s.id)?.pendingRole === "reviewer" && !hold, "the save waits");
    // The user's choice is set at once; its own save waits behind the held one.
    const set = manager.setRole(s.id, "pm");
    expect(manager.get(s.id)!.pendingRole).toBe("pm");
    gate.resolve();
    await set;
    await settled(manager, s.id);
    expect(manager.get(s.id)!.role).toBe("pm");
    const [result] = switchResults(manager, s.id);
    expect(result!.isError).toBe(false);
    expect(result!.text).toContain("The user changed the role or the model meanwhile: from the next turn you work as PM (pm).");
  });
});

describe("ROLE-199: codex round 1", () => {
  test("a pending role is kept by the next turn's model when the current one's window shrinks at the turn's end", async () => {
    // Model `big` has a window a profile can shrink; `m` 64K.
    let bigWindow = 65_536;
    const { manager, main } = setup({ modelFactory: (id) => localModel(id, id === "big" ? bigWindow : windowOf(id), "http://llm.test/v1") });
    main.reply(switchTo("orchestrator", "several tasks"), { text: ["next turn"] });
    const s = await code(manager, "split it", { model: "big" });
    const req = (await asking(manager, s.id)).roleSwitchRequest!;
    await manager.setModel(s.id, { connectionId: "a", modelId: "m" });
    bigWindow = 8_192;
    manager.roleSwitchReply(s.id, req.id, "yes");
    await settled(manager, s.id);
    expect(manager.get(s.id)).toMatchObject({ model: { modelId: "m" }, role: "orchestrator" });
  });
});

describe("ROLE-199: codex round 2", () => {
  test("a stricter switch whose role a small model chosen during the save drops: the model reads the role it keeps", async () => {
    const gate = deferred();
    let hold = false;
    class SlowStore extends SessionStore<SessionRecord> {
      override async save(record: SessionRecord): Promise<void> {
        if (hold && record.pendingRole === "reviewer") {
          hold = false;
          await gate.promise;
        }
        return super.save(record);
      }
    }
    const { manager, main } = setup({ store: new SlowStore(join(root, "store")) });
    main.reply(switchTo("reviewer", "review"), { text: ["ok"] });
    hold = true;
    const s = await code(manager, "look at it");
    await until(() => manager.get(s.id)?.pendingRole === "reviewer" && !hold, "the save waits");
    const set = manager.setModel(s.id, { connectionId: "a", modelId: "small" });
    gate.resolve();
    await set;
    await settled(manager, s.id);
    expect(manager.get(s.id)!.role).toBe("coder");
    expect(switchResults(manager, s.id)[0]!.text).toContain("from the next turn you work as Coder (coder).");
  });
});

describe("ROLE-199: the CLI over a daemon", () => {
  let server: DaemonServer;
  let manager: SessionManager;
  let main: FakeLlm;
  const cli = async (args: string[]): Promise<{ code: number | string; out: string; err: string }> => {
    const { command } = parseCli(args, "/");
    let out = "";
    let err = "";
    const run = runCli(command as Exclude<typeof command, { kind: "help" | "version" }>, { url: `ws://127.0.0.1:${server.port}`, token: TEST_TOKEN, out: (x) => void (out += x), err: (x) => void (err += x) });
    const code = await Promise.race([run, Bun.sleep(3000).then(() => "hangs")]);
    return { code, out, err };
  };

  beforeEach(() => {
    ({ manager, main } = setup());
    server = startServer({ manager, port: 0, probeModels: async () => ({ online: true, models: [] }), llmUrl: "http://llm.test/v1", token: TEST_TOKEN });
  });
  afterEach(async () => {
    await server.stop();
  });

  test("4: `--reply ... yes` again after a lost connection is taken: the daemon confirms the answer it has", async () => {
    main.reply(switchTo("coder", "fix it"), { text: ["fixing next turn"] });
    const s = await code(manager, "fix it", { role: "reviewer" });
    const req = (await asking(manager, s.id)).roleSwitchRequest!;
    // The first answer reached the daemon, its confirmation did not reach the CLI.
    manager.roleSwitchReply(s.id, req.id, "yes");
    await settled(manager, s.id);
    const again = await cli(["--reply", s.id, "--request", req.id, "yes"]);
    expect(again).toMatchObject({ code: 0 });
    expect(again.out).toContain("[role switch yes]");
    // Another answer than the one taken is gone.
    const other = await cli(["--reply", s.id, "--request", req.id, "no"]);
    expect(other.code).toBe(1);
    expect(other.err).toContain("role_switch_request_gone");
  });

  test("2: a yes whose role became unavailable meanwhile ends the CLI with `role_unavailable`", async () => {
    main.reply(switchTo("orchestrator", "several tasks"), { text: ["staying"] });
    const s = await code(manager, "split it", { connectionId: LOCAL_CONNECTION_ID });
    const req = (await asking(manager, s.id)).roleSwitchRequest!;
    await manager.setModel(s.id, { connectionId: LOCAL_CONNECTION_ID, modelId: "small" });
    const r = await cli(["--reply", s.id, "--request", req.id, "yes"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("role_unavailable");
    expect(r.err).toContain("small_model");
  });
});

describe("ROLE-200: the review before 0.8.0", () => {
  test("1: rights are compared with the role the next turn really has: a pending role a small model drops gives none", async () => {
    const { manager, main } = setup();
    const gate = deferred();
    main.reply({ toolCalls: [{ name: "read", args: { path: "README.md" } }], gate: gate.promise }, switchTo("coder", "write the code"), { text: ["ok"] });
    const s = await code(manager, "plan it", { role: "pm" });
    await main.waitForCall(1);
    // Orchestrator for the next turn, then a small model: the next turn stays PM.
    expect(await manager.setRole(s.id, "orchestrator")).toMatchObject({ pending: true });
    expect(await manager.setModel(s.id, { connectionId: "a", modelId: "small" })).toMatchObject({ pending: true });
    gate.resolve();
    // PM to Coder is wider: the user is asked.
    const req = (await asking(manager, s.id)).roleSwitchRequest!;
    expect(req).toMatchObject({ from: "pm", to: "coder" });
    manager.roleSwitchReply(s.id, req.id, "no");
    await settled(manager, s.id);
    expect(manager.get(s.id)).toMatchObject({ role: "pm", model: { modelId: "small" } });
    expect(switchResults(manager, s.id)[0]!.text).toContain("you stay PM (pm)");
  });

  test("2: a yes sent after a model change still being checked waits for it and is checked against the model it picks", async () => {
    const { manager, main } = setup();
    const probeGate = deferred();
    let hang = false;
    const server = startServer({
      manager,
      port: 0,
      probeModels: async () => {
        if (hang) await probeGate.promise;
        return { online: true, models: [{ id: "small", contextWindow: 8_192 }] };
      },
      modelPollMs: 60_000,
      llmUrl: "http://llm.test/v1",
      token: TEST_TOKEN,
    });
    const c = await TestClient.connect(`ws://127.0.0.1:${server.port}`);
    try {
      c.send({ t: "hello", token: TEST_TOKEN });
      await c.waitFor("init");
      main.reply(switchTo("orchestrator", "several tasks"), { text: ["staying"] });
      const s = await code(manager, "split it", { connectionId: LOCAL_CONNECTION_ID });
      const req = (await asking(manager, s.id)).roleSwitchRequest!;
      // The model change asks the server for its models and hangs there; the yes comes right after it.
      hang = true;
      c.send({ t: "setModel", reqId: "m1", id: s.id, connectionId: LOCAL_CONNECTION_ID, modelId: "small" });
      c.send({ t: "roleSwitchReply", id: s.id, requestId: req.id, decision: "yes" });
      await Bun.sleep(30);
      expect(manager.get(s.id)!.roleSwitchRequest).toBeDefined();
      probeGate.resolve();
      await c.waitFor("modelSet", (m) => m.reqId === "m1");
      const resolved = await c.waitFor("roleSwitchResolved", (m) => m.requestId === req.id);
      expect(resolved).toMatchObject({ outcome: "yes", unavailable: { role: "orchestrator", reason: "small_model" } });
      await settled(manager, s.id);
      expect(manager.get(s.id)).toMatchObject({ role: "coder", model: { modelId: "small" } });
    } finally {
      c.close();
      await server.stop();
    }
  });

  test("4: a reason is cut by code points, never inside a surrogate pair", () => {
    const max = ROLE_SWITCH_REASON_MAX;
    // An emoji right where a UTF-16 cut would split it: it is the 199th character and stays whole.
    const cut = roleSwitchReason(`${"x".repeat(max - 2)}😀 and more`);
    expect(cut).toBe(`${"x".repeat(max - 2)}😀…`);
    expect(cut).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    // Emoji count as one character each: 199 of them and the ellipsis.
    const emoji = roleSwitchReason("😀".repeat(max + 10));
    expect(Array.from(emoji)).toHaveLength(max);
    expect(emoji).toBe(`${"😀".repeat(max - 1)}…`);
    // At the limit nothing is cut.
    expect(roleSwitchReason("😀".repeat(max))).toBe("😀".repeat(max));
  });

  test("3: a yes, then a small model while the turn waits for its run slot: the model reads that the role is lost", async () => {
    const { manager, main } = setup({ maxConcurrent: 1 });
    const gate = deferred();
    main.reply(switchTo("orchestrator", "several tasks"), { text: ["other"], gate: gate.promise }, { text: ["staying"] });
    const s = await code(manager, "split it");
    const req = (await asking(manager, s.id)).roleSwitchRequest!;
    // Another session takes the only slot while the user thinks.
    const other = await code(manager, "something else");
    await main.waitForCall(2);
    expect(manager.roleSwitchReply(s.id, req.id, "yes")).toBe("settled");
    expect(manager.get(s.id)).toMatchObject({ pendingRole: "orchestrator" });
    // The yes is in place; the next turn's model changes before the slot comes back.
    expect(await manager.setModel(s.id, { connectionId: "a", modelId: "small" })).toMatchObject({ pending: true });
    gate.resolve();
    await settled(manager, other.id);
    await settled(manager, s.id);
    expect(manager.get(s.id)).toMatchObject({ role: "coder", model: { modelId: "small" } });
    const [result] = switchResults(manager, s.id);
    expect(result!.isError).toBe(true);
    expect(result!.text).toContain("The user agreed, but the model of the next turn changed meanwhile.");
    expect(result!.text).toContain("at least 32768 tokens");
    expect(result!.text).toContain("From the next turn you work as Coder (coder).");
  });
});

describe("ROLE-200: codex round 1", () => {
  test("a model chosen during the turn may be taken back: rights are compared with the role on the session's own model too", async () => {
    const { manager, main } = setup();
    const gate = deferred();
    main.reply({ toolCalls: [{ name: "read", args: { path: "README.md" } }], gate: gate.promise }, switchTo("designer", "draw it"), { text: ["ok"] });
    const s = await code(manager, "review it", { role: "reviewer" });
    await main.waitForCall(1);
    // The small model would make the next turn Coder, but the user may take it back: Reviewer to Designer asks.
    await manager.setModel(s.id, { connectionId: "a", modelId: "small" });
    gate.resolve();
    const req = (await asking(manager, s.id)).roleSwitchRequest!;
    expect(req).toMatchObject({ from: "reviewer", to: "designer" });
    manager.roleSwitchReply(s.id, req.id, "no");
    await settled(manager, s.id);
  });

  test("a switch to the role the next turn keeps takes back a pending role the next turn's model drops", async () => {
    const { manager, main } = setup();
    const gate = deferred();
    const end = deferred();
    main.reply({ toolCalls: [{ name: "read", args: { path: "README.md" } }], gate: gate.promise }, switchTo("pm", "plans only"), { text: ["ok"], gate: end.promise });
    const s = await code(manager, "plan it", { role: "pm" });
    await main.waitForCall(1);
    await manager.setRole(s.id, "orchestrator");
    await manager.setModel(s.id, { connectionId: "a", modelId: "small" });
    gate.resolve();
    await main.waitForCall(3);
    expect(manager.get(s.id)!.pendingRole).toBeUndefined();
    // The model change taken back before the turn ends: the session stays PM.
    expect(await manager.setModel(s.id, { connectionId: "a", modelId: "m" })).toMatchObject({ pending: false });
    end.resolve();
    await settled(manager, s.id);
    expect(manager.get(s.id)).toMatchObject({ role: "pm", model: { modelId: "m" } });
  });

  test("a yes, then the user's own role and a small model while the turn waits for its slot: the model reads the user's choice", async () => {
    const { manager, main } = setup({ maxConcurrent: 1 });
    const gate = deferred();
    main.reply(switchTo("orchestrator", "several tasks"), { text: ["other"], gate: gate.promise }, { text: ["planning"] });
    const s = await code(manager, "split it");
    const req = (await asking(manager, s.id)).roleSwitchRequest!;
    const other = await code(manager, "something else");
    await main.waitForCall(2);
    manager.roleSwitchReply(s.id, req.id, "yes");
    await manager.setRole(s.id, "pm");
    await manager.setModel(s.id, { connectionId: "a", modelId: "small" });
    gate.resolve();
    await settled(manager, other.id);
    await settled(manager, s.id);
    expect(manager.get(s.id)!.role).toBe("pm");
    const [result] = switchResults(manager, s.id);
    expect(result!.isError).toBe(false);
    expect(result!.text).toContain("The user agreed, then chose PM (pm) themselves");
  });
});

describe("ROLE-200: codex round 2", () => {
  test("a profile that shrank the window during the turn may be put back: rights are compared with the role on the live window too", async () => {
    let bigWindow = 65_536;
    const { manager, main } = setup({ modelFactory: (id) => localModel(id, id === "big" ? bigWindow : windowOf(id), "http://llm.test/v1") });
    const gate = deferred();
    main.reply({ toolCalls: [{ name: "read", args: { path: "README.md" } }], gate: gate.promise }, switchTo("designer", "draw it"), { text: ["ok"] });
    const s = await code(manager, "review it", { model: "big", role: "reviewer" });
    await main.waitForCall(1);
    // The profile shrinks the window: the next turn would be Coder, but the profile may be put back.
    bigWindow = 8_192;
    gate.resolve();
    const req = (await asking(manager, s.id)).roleSwitchRequest!;
    expect(req).toMatchObject({ from: "reviewer", to: "designer" });
    manager.roleSwitchReply(s.id, req.id, "no");
    await settled(manager, s.id);
  });

  test("a switch to the role the user already chose for the next turn changes nothing and does not ask", async () => {
    const { manager, main } = setup();
    const gate = deferred();
    main.reply({ toolCalls: [{ name: "read", args: { path: "README.md" } }], gate: gate.promise }, switchTo("orchestrator", "several tasks"), { text: ["ok"] });
    const s = await code(manager, "split it", { model: "small" });
    await main.waitForCall(1);
    await manager.setModel(s.id, { connectionId: "a", modelId: "m" });
    expect(await manager.setRole(s.id, "orchestrator")).toMatchObject({ pending: true });
    gate.resolve();
    await settled(manager, s.id);
    expect(manager.get(s.id)!.roleSwitchRequest).toBeUndefined();
    expect(manager.get(s.id)).toMatchObject({ role: "orchestrator", model: { modelId: "m" } });
    expect(switchResults(manager, s.id)[0]!.text).toContain("You already work as Orchestrator (orchestrator) from the next turn");
    expect(roleLines(manager, s.id)).toEqual([expect.objectContaining({ to: "orchestrator", reason: "user" })]);
  });

  test("a yes back to the session's own role, then a small model while the turn waits for its slot: the model reads that the role is lost", async () => {
    const { manager, main } = setup({ maxConcurrent: 1 });
    const gate = deferred();
    const other = deferred();
    main.reply(
      { toolCalls: [{ name: "read", args: { path: "README.md" } }], gate: gate.promise },
      switchTo("orchestrator", "several tasks"),
      { text: ["other"], gate: other.promise },
      { text: ["staying"] },
    );
    const s = await code(manager, "split it", { role: "orchestrator" });
    await main.waitForCall(1);
    expect(await manager.setRole(s.id, "pm")).toMatchObject({ pending: true });
    gate.resolve();
    const req = (await asking(manager, s.id)).roleSwitchRequest!;
    expect(req).toMatchObject({ from: "pm", to: "orchestrator" });
    const o = await code(manager, "something else");
    await main.waitForCall(3);
    manager.roleSwitchReply(s.id, req.id, "yes");
    expect(manager.get(s.id)!.pendingRole).toBeUndefined();
    await manager.setModel(s.id, { connectionId: "a", modelId: "small" });
    other.resolve();
    await settled(manager, o.id);
    await settled(manager, s.id);
    expect(manager.get(s.id)).toMatchObject({ role: "coder", model: { modelId: "small" } });
    const [result] = switchResults(manager, s.id);
    expect(result!.isError).toBe(true);
    expect(result!.text).toContain("The user agreed, but the model of the next turn changed meanwhile.");
  });
});
