// A role from the user's words before the turn (ROLE-204, SPEC 6.18): the phrase set and its false positives, a
// stricter role for this same turn, a wider one asked before the turn, the rules that keep the role (a chip, a small
// model, the user's own choice), and a prompt that does not grow. Fake model only.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Context } from "@mariozechner/pi-ai";
import { formatRoleSwitch } from "./cli.ts";
import { gitOk } from "./git.ts";
import { localModel } from "./models.ts";
import { systemPromptBuilder } from "./prompts/index.ts";
import type { ChatMessage, ServerMessage, SessionMeta, SessionStatus } from "./protocol.ts";
import { restoreRoleChanges } from "./roles.ts";
import { roleFromMessages, roleFromWords } from "./role-words.ts";
import { SessionManager, type SessionManagerOptions } from "./sessions.ts";
import { createFakeLlm, type FakeLlm } from "./testing/fake-llm.ts";
import { createTools } from "./tools/index.ts";

let root: string;
let repo: string;
const managers: SessionManager[] = [];

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "gremlin-role-words-")));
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

function setup(opts: Partial<SessionManagerOptions> = {}): { manager: SessionManager; main: FakeLlm; events: ServerMessage[] } {
  const main = createFakeLlm();
  const manager = new SessionManager({
    streamFn: main.streamFn,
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
const roleLines = (m: SessionManager, id: string) => m.snapshot(id).filter((x): x is Extract<ChatMessage, { role: "roleChange" }> => x.role === "roleChange");
const code = (m: SessionManager, prompt: string, extra: Record<string, unknown> = {}): Promise<SessionMeta> =>
  m.create({ cwd: repo, prompt, model: "m", connectionId: "a", inPlace: true, permissionMode: "auto", ...extra });
const REVIEWER = "# Role: Reviewer";
const asReviewer = (ctx: Context | undefined) => (ctx?.systemPrompt ?? "").includes(REVIEWER);

describe("the phrase set", () => {
  test("an explicit ask for another role's work, in Russian and English", () => {
    const cases: [string, string][] = [
      ["review https://linear.app/x/issue/FE-1", "reviewer"],
      ["сделай ревью PR", "reviewer"],
      ["Проверь, пожалуйста, этот PR", "reviewer"],
      ["проведи код-ревью ветки", "reviewer"],
      ["отревьюй изменения", "reviewer"],
      ["can you review the diff?", "reviewer"],
      ["please review this pull request", "reviewer"],
      ["спланируй переезд на новую базу", "pm"],
      ["распиши требования к экрану входа", "pm"],
      ["разбей это на задачи", "pm"],
      ["write a spec for the login flow", "pm"],
      ["break it down into tasks", "pm"],
      ["нарисуй экран настроек", "designer"],
      ["сделай макет главной", "designer"],
      ["draw a mockup of the settings screen", "designer"],
      ["поправь баг в парсере", "coder"],
      ["исправь найденное", "coder"],
      ["please fix the tests", "coder"],
      ["implement the login", "coder"],
      // REL-206: «preview» does not name a review.
      ["Implement the preview", "coder"],
      ["Поясни ``сделай ревью``, а потом поправь баг", "coder"],
      // Codex round 1: a branch named fix/... is not a second command; an apostrophe is not a quote.
      ["Review the diff between main and fix/login", "reviewer"],
      ["Please review the 'auth' module", "reviewer"],
      // Codex round 2: «fix» as a noun.
      ["Review the root cause and fix for this incident", "reviewer"],
    ];
    for (const [text, role] of cases) expect([text, roleFromWords(text)?.role]).toEqual([text, role]);
  });

  test("false positives: talk about the work, two roles' work, a no, pasted material", () => {
    const none = [
      "сделай ревью и поправь",
      "review my code and fix it",
      "план на сегодня такой: встать, кофе, код",
      "what is a code review?",
      "the review said the tests fail",
      "я посмотрел макет, норм",
      "how do I fix it?",
      "не надо ревью",
      "don't review it yet",
      "сделай экран настроек",
      "добавь кнопку на страницу",
      "посмотри логи",
      "see https://github.com/x/y/pull/1/review-fix-it",
      "```\nreview this PR\n```\nwhat does this script do?",
      "> please review the code\nwhat did they mean?",
      "~~~js\n// please review this\n~~~\nwhat does this code do?",
      "How do I write a spec?",
      "I will review the PR tomorrow",
      "Я уже отревьюил этот PR",
      "проверь дифференциальное уравнение",
      "Don’t review this PR",
      "Напиши не план, а краткий ответ",
      "I will test and review the PR tomorrow",
      "Why did you give me a code review?",
      "Поясни [раздел](docs/поправь.md)",
      "```md\ntext\n```js\nпоправь\n```\nчто это?",
      "Review this PR, I will fix it myself",
      // REL-206: a command in quotes or backticks is cited; a bare «fix» after «and», «then» is a second command.
      "Переведи «сделай ревью PR»",
      'Переведи "сделай ревью PR"',
      "Переведи “сделай ревью PR”",
      "Explain `please review this PR`",
      "Review this PR and fix any errors",
      "Review this PR, then fix bugs",
      "сделай ревью и исправь ошибки",
      // Codex round 1: an address keeps the closing quote; backtick runs; single quotes.
      "Переведи «сделай ревью https://example.com»",
      "Explain ``please review `code` here``",
      "Translate 'please review this PR'",
      "Translate ‘please review this PR’",
      // Codex round 2: an apostrophe inside a quote; a quote or inline code over lines of one paragraph.
      "Translate 'please review Alice's PR'",
      "Translate ‘please review Alice’s PR’",
      'Переведи "Hello.\nPlease review the PR"',
      "Explain `foo\nplease review the PR`",
      "",
    ];
    for (const text of none) expect([text, roleFromWords(text)]).toEqual([text, null]);
  });

  test("a turn's messages are read one by one: two roles across them give none", () => {
    expect(roleFromMessages(["Review this PR", "Implement the fix"])).toBeNull();
    expect(roleFromMessages(["привет", "сделай ревью PR"])?.role).toBe("reviewer");
  });

  test("the words that asked come back for the card", () => {
    expect(roleFromWords("Ок, теперь поправь баг")).toEqual({ role: "coder", phrase: "поправь" });
  });
});

describe("a stricter role: this same turn", () => {
  test("«review <link>» as Coder: the first request already has the Reviewer prompt, the line says «by your words»", async () => {
    const { manager, main, events } = setup();
    main.reply({ text: ["reviewing"] });
    const s = await code(manager, "review https://linear.app/x/issue/FE-1");
    await settled(manager, s.id);
    expect(asReviewer(main.calls[0])).toBe(true);
    expect(manager.get(s.id)!.role).toBe("reviewer");
    expect(events.some((e) => e.t === "roleSwitchRequest")).toBe(false);
    expect(roleLines(manager, s.id)).toEqual([expect.objectContaining({ from: "coder", to: "reviewer", reason: "words" })]);
    // The line stands before the message it came from: that turn worked as the Reviewer.
    const snap = manager.snapshot(s.id);
    expect(snap.findIndex((x) => x.role === "roleChange")).toBeLessThan(snap.findIndex((x) => x.role === "user"));
  });

  test("«сделай ревью PR» as a follow-up turn of a Coder", async () => {
    const { manager, main } = setup();
    main.reply({ text: ["hi"] }, { text: ["reviewing"] });
    const s = await code(manager, "привет");
    await settled(manager, s.id);
    expect(asReviewer(main.calls[0])).toBe(false);
    manager.prompt(s.id, "сделай ревью PR");
    await settled(manager, s.id);
    expect(asReviewer(main.calls[1])).toBe(true);
    expect(manager.get(s.id)!.role).toBe("reviewer");
  });

  test("«сделай ревью и поправь» changes nothing", async () => {
    const { manager, main } = setup();
    main.reply({ text: ["ok"] });
    const s = await code(manager, "сделай ревью и поправь");
    await settled(manager, s.id);
    expect(asReviewer(main.calls[0])).toBe(false);
    expect(manager.get(s.id)!.role).toBe("coder");
    expect(roleLines(manager, s.id)).toEqual([]);
  });

  test("a chat's Companion becomes the Designer for a screen (no more rights: no ask)", async () => {
    const { manager, main, events } = setup();
    main.reply({ text: ["drawing"] });
    const s = await manager.create({ cwd: "", chat: true, prompt: "нарисуй экран входа", model: "m", connectionId: "a" });
    await settled(manager, s.id);
    expect(manager.get(s.id)!.role).toBe("designer");
    expect(main.calls[0]!.systemPrompt).toContain("# Role: Designer");
    expect(events.some((e) => e.t === "roleSwitchRequest")).toBe(false);
  });

  test("the change survives a restart with its reason", () => {
    expect(restoreRoleChanges([{ at: 0, from: "coder", to: "reviewer", reason: "words", timestamp: 5 }], 2)).toEqual([{ at: 0, from: "coder", to: "reviewer", reason: "words", timestamp: 5 }]);
  });
});

describe("a wider role: asked before the turn", () => {
  async function reviewerSession(manager: SessionManager, main: FakeLlm): Promise<SessionMeta> {
    main.reply({ text: ["hi"] });
    const s = await code(manager, "привет", { role: "reviewer" });
    await settled(manager, s.id);
    return s;
  }

  test("Reviewer → Coder by words: the card comes before any request; Yes: this turn works as the Coder", async () => {
    const { manager, main, events } = setup();
    const s = await reviewerSession(manager, main);
    main.reply({ text: ["fixed"] });
    manager.prompt(s.id, "поправь баг в парсере");
    const req = (await asking(manager, s.id)).roleSwitchRequest!;
    expect(req).toMatchObject({ from: "reviewer", to: "coder", source: "words", toolCallId: "", reason: "поправь" });
    expect(main.calls).toHaveLength(1);
    expect(formatRoleSwitch(req)).toBe(`[role switch] your message asks for coder work (now reviewer): "поправь"`);
    manager.roleSwitchReply(s.id, req.id, "yes");
    await settled(manager, s.id);
    expect(events).toContainEqual({ t: "roleSwitchResolved", id: s.id, requestId: req.id, outcome: "yes" });
    expect(asReviewer(main.calls[1])).toBe(false);
    expect(manager.get(s.id)!.role).toBe("coder");
    expect(roleLines(manager, s.id).at(-1)).toMatchObject({ from: "reviewer", to: "coder", reason: "words" });
  });

  test("No: the turn runs in its role", async () => {
    const { manager, main } = setup();
    const s = await reviewerSession(manager, main);
    main.reply({ text: ["here are the findings"] });
    manager.prompt(s.id, "fix it please");
    const req = (await asking(manager, s.id)).roleSwitchRequest!;
    manager.roleSwitchReply(s.id, req.id, "no");
    const done = await settled(manager, s.id);
    expect(done.status).toBe("done");
    expect(asReviewer(main.calls[1])).toBe(true);
    expect(manager.get(s.id)!.role).toBe("reviewer");
    expect(roleLines(manager, s.id)).toEqual([]);
  });

  test("a stop while it asks: stopped, the message kept, the role as it was", async () => {
    const { manager, main } = setup();
    const s = await reviewerSession(manager, main);
    manager.prompt(s.id, "поправь баг");
    await asking(manager, s.id);
    manager.abort(s.id);
    const done = await settled(manager, s.id);
    expect(done.status).toBe("stopped");
    expect(done.roleSwitchRequest).toBeUndefined();
    expect(main.calls).toHaveLength(1);
    expect(manager.get(s.id)!.role).toBe("reviewer");
    expect(manager.snapshot(s.id).some((x) => x.role === "user" && JSON.stringify(x).includes("поправь баг"))).toBe(true);
  });
});

describe("codex round 1", () => {
  test("the message waits with the ask: saved with the session and shown as waiting, then read once", async () => {
    const saved: { messages: unknown[] }[] = [];
    const { manager, main, events } = setup({
      store: { load: async () => [], save: async (r: { messages: unknown[] }) => void saved.push(structuredClone(r)), delete: async () => {} } as never,
    });
    main.reply({ text: ["hi"] });
    const s = await code(manager, "привет", { role: "reviewer" });
    await settled(manager, s.id);
    main.reply({ text: ["fixed"] });
    manager.prompt(s.id, "поправь баг в парсере");
    const req = (await asking(manager, s.id)).roleSwitchRequest!;
    await until(() => saved.some((r) => JSON.stringify(r.messages).includes("поправь баг в парсере") && JSON.stringify(r).includes(req.id)), "the save with the message");
    expect(events.some((e) => e.t === "waiting" && e.id === s.id && JSON.stringify(e.messages).includes("поправь баг в парсере"))).toBe(true);
    manager.roleSwitchReply(s.id, req.id, "yes");
    await settled(manager, s.id);
    expect(manager.snapshot(s.id).filter((x) => x.role === "user" && JSON.stringify(x).includes("поправь баг"))).toHaveLength(1);
    expect(main.calls[1]!.messages.filter((m) => m.role === "user" && JSON.stringify(m).includes("поправь баг"))).toHaveLength(1);
  });

  test("the user's own choice survives a restart until their next message", async () => {
    const records = new Map<string, unknown>();
    const store = { load: async () => [...records.values()], save: async (r: { id: string }) => void records.set(r.id, structuredClone(r)), delete: async () => {} } as never;
    const first = setup({ store });
    first.main.reply({ text: ["hi"] });
    const s = await code(first.manager, "привет");
    await settled(first.manager, s.id);
    await first.manager.setRole(s.id, "pm");
    await first.manager.shutdown();
    const second = setup({ store });
    await second.manager.restore();
    second.main.reply({ text: ["planning"] });
    second.manager.prompt(s.id, "сделай ревью PR");
    await settled(second.manager, s.id);
    expect(second.manager.get(s.id)!.role).toBe("pm");
  });
});

describe("what keeps the role", () => {
  test("a small model: no Reviewer by words", async () => {
    const { manager, main } = setup();
    main.reply({ text: ["ok"] });
    const s = await code(manager, "review https://linear.app/x/issue/FE-1", { model: "small" });
    await settled(manager, s.id);
    expect(manager.get(s.id)!.role).toBe("coder");
    expect(asReviewer(main.calls[0])).toBe(false);
  });

  test("the role the user chose with the message wins: `create` with a role, `setRole` before it", async () => {
    const { manager, main } = setup();
    main.reply({ text: ["designing"] }, { text: ["planning"] }, { text: ["reviewing"] });
    const s = await code(manager, "review this PR", { role: "designer" });
    await settled(manager, s.id);
    expect(manager.get(s.id)!.role).toBe("designer");
    await manager.setRole(s.id, "pm");
    manager.prompt(s.id, "сделай ревью PR");
    await settled(manager, s.id);
    expect(manager.get(s.id)!.role).toBe("pm");
    expect(asReviewer(main.calls[1])).toBe(false);
    // Only that message: the next one goes by its words again.
    manager.prompt(s.id, "сделай ревью PR");
    await settled(manager, s.id);
    expect(manager.get(s.id)!.role).toBe("reviewer");
    expect(asReviewer(main.calls[2])).toBe(true);
  });

  test("a chip never switches by its brief", async () => {
    const { manager, main } = setup();
    main.reply({ toolCalls: [{ name: "start_task", args: { title: "t", brief: "review this PR" } }] }, { text: ["started"] }, { text: ["chip done"] }, { text: ["noted"] });
    const s = await code(manager, "start a background task");
    const chip = await until(() => manager.list().find((x) => x.parentId === s.id), "the chip");
    await settled(manager, chip.id);
    expect(manager.get(chip.id)!.role).toBe("coder");
    expect(main.calls.some(asReviewer)).toBe(false);
  });

  test("off by the option: nothing changes", async () => {
    const { manager, main } = setup({ roleWords: false });
    main.reply({ text: ["ok"] });
    const s = await code(manager, "сделай ревью PR");
    await settled(manager, s.id);
    expect(manager.get(s.id)!.role).toBe("coder");
  });
});

describe("the prompt does not grow", () => {
  test("the first request of a Coder is the same with and without the words rule", async () => {
    const seen: Context[] = [];
    for (const roleWords of [true, false]) {
      const { manager, main } = setup({ roleWords });
      main.reply({ text: ["ok"] });
      const s = await code(manager, "add a test for the parser");
      await settled(manager, s.id);
      seen.push(main.calls[0]!);
    }
    expect(seen[0]!.systemPrompt).toBe(seen[1]!.systemPrompt);
    expect((seen[0]!.tools ?? []).map((t) => [t.name, t.description])).toEqual((seen[1]!.tools ?? []).map((t) => [t.name, t.description]));
  });
});
