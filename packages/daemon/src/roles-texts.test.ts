// The texts of the Orchestrator and Reviewer roles (ROLE-188): their size by the project's counter, the skills they name,
// the attribution comment kept out of what the model reads; on a fake model, an orchestrator starts a chip and a
// reviewer writes no file.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StreamFn } from "@mariozechner/pi-agent-core";
import type { Context } from "@mariozechner/pi-ai";
import { estimateText } from "./compaction/core.ts";
import { gitOk } from "./git.ts";
import { localModel } from "./models.ts";
import { systemPromptBuilder } from "./prompts/index.ts";
import type { ChatMessage, SessionStatus } from "./protocol.ts";
import { roleDef, rolePrompt, SKILL_READ_TOOL, withoutHeader } from "./roles.ts";
import { SessionManager } from "./sessions.ts";
import { createFakeLlm } from "./testing/fake-llm.ts";
import { createTools } from "./tools/index.ts";

let root: string;
let repo: string;
const managers: SessionManager[] = [];
// The machine's git settings stay out: a global filter (for example git-lfs) makes `git diff` ask, as it should.
const savedGitEnv = { global: process.env.GIT_CONFIG_GLOBAL, nosystem: process.env.GIT_CONFIG_NOSYSTEM };

beforeEach(async () => {
  process.env.GIT_CONFIG_GLOBAL = "/dev/null";
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  root = await realpath(await mkdtemp(join(tmpdir(), "gremlin-role-texts-")));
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
  for (const [key, value] of [["GIT_CONFIG_GLOBAL", savedGitEnv.global], ["GIT_CONFIG_NOSYSTEM", savedGitEnv.nosystem]] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function manager(streamFn: StreamFn): SessionManager {
  const m = new SessionManager({
    streamFn,
    modelFactory: (id) => localModel(id, 65_536, "http://llm.test/v1"),
    connections: [{ id: "a" }],
    toolsFactory: createTools,
    worktreesDir: join(root, "worktrees"),
    scratchDir: join(root, "scratch"),
    systemPrompt: systemPromptBuilder(),
    toolGroups: {},
    maxConcurrent: 10,
  });
  managers.push(m);
  return m;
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
const names = (ctx: Context) => (ctx.tools ?? []).map((t) => t.name);
const results = (m: SessionManager, id: string) => m.snapshot(id).filter((x): x is Extract<ChatMessage, { role: "toolResult" }> => x.role === "toolResult");
const tokens = (text: string) => Math.ceil(estimateText(text));

describe("the texts", () => {
  test("each role's part of the prompt is 300-600 tokens by the project's counter; skills stay short", () => {
    for (const id of ["orchestrator", "reviewer"] as const) {
      const n = tokens(rolePrompt(id));
      expect(n, id).toBeGreaterThanOrEqual(300);
      expect(n, id).toBeLessThanOrEqual(600);
      for (const k of roleDef(id).skills) expect(tokens(k.doc), `${id}/${k.name}`).toBeLessThanOrEqual(700);
    }
  });

  test("the attribution comment is in the files, not in what the model reads; no em dash", async () => {
    const dir = join(import.meta.dir, "prompts/roles");
    const files = [
      join(dir, "orchestrator.md"),
      join(dir, "reviewer.md"),
      ...(await readdir(join(dir, "skills"))).filter((f) => /^(orchestrator|reviewer)-/.test(f)).map((f) => join(dir, "skills", f)),
    ];
    expect(files.length).toBe(9);
    for (const f of files) {
      const raw = await readFile(f, "utf8");
      expect(raw.startsWith("<!--"), f).toBe(true);
      expect(raw, f).toContain("THIRD_PARTY_NOTICES");
      expect(raw, f).not.toContain("\u2014");
      expect(withoutHeader(raw).startsWith("# "), f).toBe(true);
    }
    for (const id of ["orchestrator", "reviewer"] as const) {
      expect(rolePrompt(id)).not.toContain("<!--");
      for (const k of roleDef(id).skills) expect(k.doc).not.toContain("<!--");
    }
    // A text with no comment stays as it is.
    expect(withoutHeader("# Role: X\n\nhi\n")).toBe("# Role: X\n\nhi\n");
  });

  test("every skill a text points to exists; the texts name the app's tools, not outside ones", () => {
    for (const id of ["orchestrator", "reviewer"] as const) {
      const def = roleDef(id);
      const skills = new Set(def.skills.map((k) => k.name));
      for (const doc of [def.text, ...def.skills.map((k) => k.doc)]) {
        for (const [, name] of doc.matchAll(/(?:Read|read) `([\w-]+)`/g)) expect(skills.has(name!), `${id}: ${name}`).toBe(true);
        expect(doc).not.toMatch(/mdtask|codex|SendMessage|mcp__ccd/);
      }
    }
    const orchestrator = roleDef("orchestrator").text;
    for (const tool of ["start_task", "message_task", "list_tasks", "update_plan"]) expect(orchestrator).toContain(`\`${tool}\``);
    const reviewer = roleDef("reviewer").text;
    expect(reviewer).toContain("only read");
    expect(reviewer).toContain("Rejected candidates");
    const report = roleDef("reviewer").skills.find((k) => k.name === "report")!.doc;
    for (const part of ["## Summary", "Where:", "Fails when:", "Evidence:", "Fix:", "## Rejected candidates"]) expect(report).toContain(part);
  });
});

describe("on a fake model", () => {
  test("an orchestrator reads a skill and starts a chip; the chip's report comes back to it", async () => {
    const main = createFakeLlm();
    const chips = createFakeLlm();
    const m = manager((model, context, options) => (context.systemPrompt?.includes("You are a task started by another session") ? chips : main).streamFn(model, context, options));
    chips.reply({ text: ["Done: the parser handles empty input; tests pass."] });
    main.reply(
      { toolCalls: [{ name: SKILL_READ_TOOL, args: { name: "plan" } }] },
      { toolCalls: [{ name: "start_task", args: { title: "Parser: empty input", brief: "Goal: handle empty input in the parser. Acceptance: a test for it passes." } }] },
      { text: ["Started the parser task."] },
      { text: ["Accepted the parser task."] },
    );
    const s = await m.create({ cwd: repo, prompt: "Fix the parser for empty input", model: "m", connectionId: "a", permissionMode: "auto", role: "orchestrator" });
    expect(s.role).toBe("orchestrator");
    const chip = await until(() => m.list().find((x) => x.parentId === s.id), "the chip");
    expect(chip.title).toBe("Parser: empty input");
    expect(chip.role).toBe("coder");
    await until(() => FINAL.includes(m.get(chip.id)!.status) && m.get(s.id)!.status === "done" && main.calls.length >= 4, "the report reaches the orchestrator");
    const first = main.calls[0]!;
    expect(first.systemPrompt).toContain("# Role: Orchestrator");
    expect(first.systemPrompt).not.toContain("<!--");
    expect(names(first)).toEqual(expect.arrayContaining(["start_task", "message_task", "list_tasks", SKILL_READ_TOOL]));
    const [skill, started] = results(m, s.id);
    expect(skill!.text).toContain("# Skill: plan the tasks and write briefs");
    expect(started!.isError).toBe(false);
    expect(started!.text).toContain("Started task");
    // The chip's reply reaches the orchestrator as a task message.
    expect(JSON.stringify(main.calls[3]!.messages)).toContain("the parser handles empty input");
  });

  test("a reviewer in Auto writes no file: each write asks the user, a denial leaves the files as they were", async () => {
    const main = createFakeLlm();
    const m = manager(main.streamFn);
    main.reply(
      { toolCalls: [{ name: SKILL_READ_TOOL, args: { name: "report" } }] },
      { toolCalls: [{ name: "write", args: { path: "REVIEW.md", content: "# Review" } }] },
      { toolCalls: [{ name: "edit", args: { path: "README.md", old: "hello", new: "bye" } }] },
      { toolCalls: [{ name: "bash", args: { command: "echo x > notes.txt" } }] },
      { toolCalls: [{ name: "bash", args: { command: "git diff" } }] },
      { text: ["## Summary\nP0: 0, P1: 0, P2: 0, P3: 0. Verdict: ready."] },
    );
    const s = await m.create({ cwd: repo, prompt: "Review the last change", model: "m", connectionId: "a", permissionMode: "auto", role: "reviewer" });
    for (const tool of ["write", "edit", "bash"]) {
      const w = await until(() => m.get(s.id)?.status === "waiting" && m.get(s.id)!.permissionRequest?.tool === tool && m.get(s.id), `the reviewer asks before ${tool}`);
      expect(w.permissionRequest!.reasons).toContainEqual({ code: "role_limit", params: { role: "reviewer", tool } });
      await m.permissionReply(s.id, w.permissionRequest!.id, "deny");
    }
    const done = await until(() => FINAL.includes(m.get(s.id)!.status) && m.get(s.id), "the reviewer settles");
    expect(done.status).toBe("done");
    expect(main.calls[0]!.systemPrompt).toContain("# Role: Reviewer");
    // The skill and the read-only `git diff` ran without asking.
    const r = results(m, s.id);
    expect(r[0]!.text).toContain("# Skill: the review report");
    expect(r.at(-1)!.isError).toBe(false);
    // The session works in its own worktree: nothing changed there, nor in the project.
    expect(done.cwd).not.toBe(repo);
    for (const dir of [done.cwd, repo]) {
      expect(await readFile(join(dir, "README.md"), "utf8")).toBe("hello\n");
      expect((await readdir(dir)).filter((f) => f !== ".git")).toEqual(["README.md"]);
    }
  });
});
