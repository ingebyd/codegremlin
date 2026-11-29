// POLISH-087: tool calls and reasoning between two texts of the model are one block. While the steps run, one
// line with the current step that changes as they go; after, the collapsed summary with counts by kind (ru/en,
// plural forms), a click opens the rows; a failed step marks the summary; a permission card stays visible;
// paths relative to the session's folder, `~` for the home folder.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { toolCallKeys, type ChatMessage, type PermissionRequest, type SessionMeta, type ToolCallState } from "@code-gremlin/client";
import { DaemonProvider } from "@code-gremlin/client/react";
import { createI18n } from "@/i18n";
import { FakeDaemon, session, settle } from "@/features/composer/fakeDaemon.test-util";
import { historyItems, type TranscriptItem } from "./model";
import { currentStep, failedSteps, groupSteps, shortPath, shortPathsIn, type ShownItem, type StepGroupItem } from "./steps";
import { liveLine, resetStepGroups, summaryText } from "./StepGroup";
import { Transcript } from "./Transcript";

const ru = createI18n("ru");
const en = createI18n("en");
const tRu = ru.t.bind(ru);
const tEn = en.t.bind(en);

const HOME = "/Users/me";
const FOLDER = "/Users/me/.code-gremlin/worktrees/Code-Gremlin/0f1e2d3c";

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", undefined);
  vi.stubGlobal("agent", { homeDir: HOME });
  resetStepGroups();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

type Reply = Extract<ChatMessage, { role: "assistant" }>;
const user = (text: string): ChatMessage => ({ role: "user", text, timestamp: 1 });
const reply = (over: Partial<Reply>): ChatMessage => ({ role: "assistant", text: "", thinking: "", toolCalls: [], timestamp: 2, ...over });
const result = (id: string, name: string, text = "ok", isError = false): ChatMessage => ({ role: "toolResult", toolCallId: id, toolName: name, text, isError, timestamp: 3 });
const call = (id: string, name: string, args: Record<string, unknown>) => ({ id, name, args });

/** A turn: reasoning, a text, two reads, reasoning and three commands (one failed), the answer. */
const TURN: ChatMessage[] = [
  user("Найди ошибки"),
  reply({ thinking: "С чего начать", text: "Смотрю код.", toolCalls: [call("c1", "read", { path: `${FOLDER}/src/a.ts` }), call("c2", "read", { path: `${FOLDER}/src/b.ts` })] }),
  result("c1", "read"),
  result("c2", "read"),
  reply({ thinking: "Запущу тесты", toolCalls: [call("c3", "bash", { command: `cd ${FOLDER} && pnpm test` }), call("c4", "bash", { command: "git status" }), call("c5", "bash", { command: "false" })] }),
  result("c3", "bash"),
  result("c4", "bash"),
  result("c5", "bash", "\n\nCommand exited with code 1", true),
  reply({ text: "Нашёл две." }),
];

const groupsOf = (items: readonly ShownItem[]) => items.filter((i): i is StepGroupItem => i.kind === "steps");

/** The client's calls of the messages: a call with a result is done (or failed), else running. */
function callsOf(messages: ChatMessage[]): Record<string, ToolCallState> {
  const calls: Record<string, ToolCallState> = {};
  messages.forEach((m, i) => {
    if (m.role !== "assistant") return;
    const keys = toolCallKeys(i, m.toolCalls);
    m.toolCalls.forEach((c, j) => {
      const r = messages.find((x): x is Extract<ChatMessage, { role: "toolResult" }> => x.role === "toolResult" && x.toolCallId === c.id);
      calls[keys[j]!] = { key: keys[j]!, id: c.id, messageIndex: i, name: c.name, args: c.args, status: r ? (r.isError ? "error" : "done") : "running", ...(r ? { result: r.text } : {}) };
    });
  });
  return calls;
}

const itemsOf = (messages: ChatMessage[]) => historyItems({ messages, toolCalls: callsOf(messages) });
const group = (messages: ChatMessage[], busy = false, prev: ShownItem[] = []) => groupSteps(itemsOf(messages), { sessionId: "s1", busy, folder: FOLDER, home: HOME }, prev);

describe("building the groups", () => {
  test("steps between two texts are one group; a text splits them; reasoning before a text is a group of its own", () => {
    const items = group(TURN);
    expect(items.map((i) => i.kind)).toEqual(["user", "steps", "text", "steps", "text"]);
    const [first, second] = groupsOf(items);
    expect(first!.steps.map((s) => s.kind)).toEqual(["thinking"]);
    // The reads of the first reply, the second reply's reasoning and its commands: one run.
    expect(second!.steps.map((s) => s.kind)).toEqual(["tool", "tool", "thinking", "tool", "tool", "tool"]);
    expect(second!.live).toBe(false);
    expect(second!.stateKey).toBe("s1:steps-1:c1");
  });

  test("a group that did not change keeps its object (its rows skip rendering)", () => {
    // The view keeps the items that did not change (reuseItems): the same objects come in again.
    const items = itemsOf(TURN);
    const before = groupSteps(items, { sessionId: "s1", busy: false, folder: FOLDER, home: HOME });
    const after = groupSteps([...items], { sessionId: "s1", busy: false, folder: FOLDER, home: HOME }, before);
    expect(groupsOf(after)[1]).toBe(groupsOf(before)[1]);
  });

  test("the chips table and a script waiting for an answer stay out of the groups", () => {
    const items: TranscriptItem[] = [
      { kind: "tool", key: "m1:c1", call: { name: "read", subject: "a", status: "done", details: [], subjectArg: { name: "path", text: "a" } } },
      { kind: "chips", key: "chips-m1:c2", chips: [] },
      {
        kind: "script",
        key: "m1:c3",
        call: { name: "script", subject: "x", status: "running", details: [], subjectArg: { name: "code", text: "x" } },
        code: "x",
        calls: [],
        permission: { id: "r1", toolCallId: "p.1", parentToolCallId: "c3", tool: "bash", args: {}, dangerous: false, reasons: [], project: FOLDER, at: 1 } as PermissionRequest,
      },
    ];
    expect(groupSteps(items, { sessionId: "s1", busy: true }).map((i) => i.kind)).toEqual(["steps", "chips", "script"]);
  });

  test("live: while a call runs, or at the end of a busy turn until the next reply says something", () => {
    const running = [user("x"), reply({ toolCalls: [call("c1", "read", { path: "a.ts" })] })];
    expect(groupsOf(group(running))[0]!.live).toBe(true);
    const done = [...running, result("c1", "read")];
    expect(groupsOf(group(done, true))[0]!.live).toBe(true);
    expect(groupsOf(group(done, false))[0]!.live).toBe(false);
    // The next reply starts streaming with an empty text: still the same steps.
    const streaming = groupSteps(
      [...itemsOf(done), { kind: "text", key: "m3-text", text: "", live: true }],
      { sessionId: "s1", busy: true },
    );
    // The group's line stands for the empty text (no caret of its own).
    expect(streaming.map((i) => i.kind)).toEqual(["user", "steps"]);
    expect(groupsOf(streaming)[0]!.live).toBe(true);
    const said = groupSteps([...itemsOf(done), { kind: "text", key: "m3-text", text: "Готово", live: true }], { sessionId: "s1", busy: true });
    expect(groupsOf(said)[0]!.live).toBe(false);
  });
});

describe("review fixes", () => {
  test("a reply's calls all run at first: the line names the first that has not ended", () => {
    const g = groupsOf(group([user("x"), reply({ toolCalls: [call("c1", "read", { path: "a.ts" }), call("c2", "bash", { command: "ls" })] })], true))[0]!;
    expect(liveLine(currentStep(g.steps), tRu)).toEqual({ verb: "Читает", subject: "a.ts" });
    const next = groupsOf(group([user("x"), reply({ toolCalls: [call("c1", "read", { path: "a.ts" }), call("c2", "bash", { command: "ls" })] }), result("c1", "read")], true))[0]!;
    expect(liveLine(currentStep(next.steps), tRu)).toEqual({ verb: "Выполняет", subject: "ls" });
    // Every call ended, the turn goes on: the model works on its next reply, no ended command is named.
    const between = groupsOf(group([user("x"), reply({ toolCalls: [call("c1", "bash", { command: "ls" })] }), result("c1", "bash")], true))[0]!;
    expect(between.live).toBe(true);
    expect(liveLine(currentStep(between.steps), tRu)).toEqual({ verb: "Размышляет", subject: "" });
  });

  test("a call before a chips table still runs: its group stays live", () => {
    const tool = (key: string, status: "running" | "done"): TranscriptItem => ({ kind: "tool", key, call: { name: "bash", subject: "ls", status, details: [], subjectArg: { name: "command", text: "ls" } } });
    const items = groupSteps([tool("1:c1", "running"), { kind: "chips", key: "chips-1:c2", chips: [] }, tool("1:c3", "running")], { sessionId: "s1", busy: true });
    expect(groupsOf(items).map((g) => g.live)).toEqual([true, true]);
  });

  test("reasoning still streamed while the answer's text comes: the group is over", () => {
    const items: TranscriptItem[] = [
      { kind: "user", key: "m0", text: "x" },
      { kind: "thinking", key: "m1-thinking", text: "хм", live: true },
      { kind: "text", key: "m1-text", text: "", live: true },
    ];
    const thinking = groupSteps(items, { sessionId: "s1", busy: true });
    // The line stands for the empty text: no second indicator (the caret).
    expect(thinking.map((i) => i.kind)).toEqual(["user", "steps"]);
    expect(groupsOf(thinking)[0]!.live).toBe(true);
    const answer = groupSteps([...items.slice(0, 2), { kind: "text", key: "m1-text", text: "Ответ", live: true }], { sessionId: "s1", busy: true });
    expect(answer.map((i) => i.kind)).toEqual(["user", "steps", "text"]);
    expect(groupsOf(answer)[0]!.live).toBe(false);
  });

  test("a script that caught a failed call marks the summary", () => {
    const script = (status: "done" | "error"): TranscriptItem => ({
      kind: "script",
      key: "m1:c1",
      call: { name: "script", subject: "x", status: "done", details: [], subjectArg: { name: "code", text: "x" } },
      code: "x",
      calls: [{ id: "p.1", name: "read", subject: "a", args: "{}", status }],
    });
    expect(failedSteps(groupsOf(groupSteps([script("error")], { sessionId: "s1", busy: false }))[0]!.steps)).toBe(1);
    expect(failedSteps(groupsOf(groupSteps([script("done")], { sessionId: "s1", busy: false }))[0]!.steps)).toBe(0);
  });
});

describe("the summary and the live line", () => {
  const second = groupsOf(group(TURN))[1]!;
  const steps = second.steps;

  test("ru: counts by kind with plural forms, the first letter capital", () => {
    expect(summaryText(second.counts, tRu)).toBe("Прочитал 2 файла, выполнил 3 команды, размышлял 1 раз");
    expect(failedSteps(steps)).toBe(1);
  });

  test("en", () => {
    expect(summaryText(second.counts, tEn)).toBe("Read 2 files, ran 3 commands, thought 1 time");
  });

  test("plural forms: 1, 2, 5, 21", () => {
    const n = (count: number) => tRu("steps.count.read", { count });
    expect([n(1), n(2), n(5), n(21)]).toEqual(["прочитал 1 файл", "прочитал 2 файла", "прочитал 5 файлов", "прочитал 21 файл"]);
    const r = (count: number) => tRu("steps.count.thinking", { count });
    expect([r(1), r(3), r(11)]).toEqual(["размышлял 1 раз", "размышлял 3 раза", "размышлял 11 раз"]);
    expect(tRu("steps.failed", { count: 2 })).toBe("2 ошибки");
    expect(tEn("steps.count.bash", { count: 1 })).toBe("ran 1 command");
  });

  test("a file read twice counts once; edits and writes are changed files; MCP calls and other tools", () => {
    const items = group([
      user("x"),
      reply({
        toolCalls: [
          call("c1", "read", { path: "a.ts" }),
          call("c2", "read", { path: `${FOLDER}/a.ts`, offset: 10 }),
          call("c3", "edit", { path: "a.ts", old: "1", new: "2" }),
          call("c4", "write", { path: "b.ts", content: "" }),
          call("c5", "mcp_search", { query: "issues" }),
          call("c6", "list_tasks", {}),
        ],
      }),
    ]);
    expect(summaryText(groupsOf(items)[0]!.counts, tRu)).toBe("Прочитал 1 файл, изменил 2 файла, сделал 1 вызов MCP, вызвал 1 инструмент");
  });

  test("the line names the step: a read, a command, reasoning, an MCP tool, a script", () => {
    const line = (messages: ChatMessage[]) => {
      const g = groupsOf(group(messages, true))[0]!;
      const { verb, subject } = liveLine(currentStep(g.steps), tRu);
      return `${verb} ${subject}`.trim();
    };
    expect(line([user("x"), reply({ toolCalls: [call("c1", "read", { path: `${FOLDER}/src/a.ts` })] })])).toBe("Читает src/a.ts");
    expect(line([user("x"), reply({ toolCalls: [call("c1", "bash", { command: `ls ${HOME}/dev` })] })])).toBe("Выполняет ls ~/dev");
    expect(line([user("x"), reply({ thinking: "хм", toolCalls: [] }), reply({ thinking: "ещё" })])).toBe("Размышляет");
    expect(line([user("x"), reply({ toolCalls: [call("c1", "mcp_search", { query: "issues" })] })])).toBe("Ищет инструменты MCP «issues»");
    expect(line([user("x"), reply({ toolCalls: [call("c1", "script", { code: "await github.list()" })] })])).toBe("Выполняет скрипт await github.list()");
    expect(liveLine(groupsOf(group([user("x"), reply({ toolCalls: [call("c1", "read", { path: "a.ts" })] })], true))[0]!.steps[0]!, tEn).verb).toBe("Reading");
  });
});

describe("short paths", () => {
  test("in the folder: relative; the folder itself: «.»; under home: «~»; elsewhere: as it is", () => {
    expect(shortPath(`${FOLDER}/src/a.ts`, FOLDER, HOME)).toBe("src/a.ts");
    expect(shortPath(FOLDER, FOLDER, HOME)).toBe(".");
    expect(shortPath(`${FOLDER}-other/a.ts`, FOLDER, HOME)).toBe("~/.code-gremlin/worktrees/Code-Gremlin/0f1e2d3c-other/a.ts");
    expect(shortPath("/etc/hosts", FOLDER, HOME)).toBe("/etc/hosts");
    expect(shortPath("src/a.ts", FOLDER, HOME)).toBe("src/a.ts");
    expect(shortPath("/Users/me", null, HOME)).toBe("~");
  });

  test("in a command", () => {
    expect(shortPathsIn(`cd ${FOLDER} && cat ${FOLDER}/src/a.ts "${FOLDER}/b c.ts"`, FOLDER, HOME)).toBe(`cd . && cat src/a.ts "b c.ts"`);
    expect(shortPathsIn(`ls ${HOME}/dev /tmp${HOME}`, FOLDER, HOME)).toBe(`ls ~/dev /tmp${HOME}`);
    expect(shortPathsIn(`cat ${FOLDER}x/a`, FOLDER, null)).toBe(`cat ${FOLDER}x/a`);
    // Only at the start of a path: a folder of the same name inside another path stays.
    expect(shortPathsIn(`cat /tmp/архив${FOLDER}/a /tmp/x+${FOLDER}/b`, FOLDER, null)).toBe(`cat /tmp/архив${FOLDER}/a /tmp/x+${FOLDER}/b`);
    expect(shortPathsIn(`git -C=${FOLDER}/a`, FOLDER, null)).toBe("git -C=a");
  });

  test("the rows show short paths, the opened row the whole one", () => {
    const g = groupsOf(group(TURN))[1]!;
    const first = g.steps[0]!;
    expect(first.kind === "tool" && first.call.subject).toBe("src/a.ts");
    expect(first.kind === "tool" && first.call.subjectArg.text).toBe(`${FOLDER}/src/a.ts`);
    const cd = g.steps[3]!;
    expect(cd.kind === "tool" && cd.call.subject).toBe("cd . && pnpm test");
    // The command it ran, in the opened row: the short one may name another file.
    expect(cd.kind === "tool" && cd.call.details[0]).toEqual({ name: "command", text: `cd ${FOLDER} && pnpm test` });
    const plain = g.steps[4]!;
    expect(plain.kind === "tool" && plain.call.details).toEqual([]);
  });
});

// The window: a session in the worktree folder.
async function mount(messages: ChatMessage[], over: Partial<SessionMeta> = {}, lng = ru) {
  const d = new FakeDaemon({ sessions: [session({ cwd: FOLDER, ...over })], messages: { s1: messages } });
  d.client.start();
  const view = render(
    <I18nextProvider i18n={lng}>
      <DaemonProvider client={d.client}>
        <Transcript sessionId="s1" />
      </DaemonProvider>
    </I18nextProvider>,
  );
  await settle();
  await act(async () => {
    await d.client.open("s1").catch(() => {});
  });
  await settle();
  return { d, view };
}

const head = () => document.querySelector<HTMLButtonElement>("[class*='stepsHead']");
/** The head's parts, a space between them (they are apart by the layout's gap). */
const words = (el: Element | null | undefined) => [...(el?.children ?? [])].map((c) => c.textContent).filter(Boolean).join(" ");

describe("in the transcript", () => {
  test("the line changes as the steps run; after the answer the summary, a click opens the rows", async () => {
    const { d } = await mount([user("Найди ошибки")], { status: "running" });
    await d.push({ t: "message", id: "s1", message: reply({ toolCalls: [call("c1", "read", { path: `${FOLDER}/src/a.ts` })] }) });
    expect(words(head())).toBe("Читает src/a.ts");
    expect(head()?.querySelector("[class*='spinner']")).not.toBeNull();
    // The rows are hidden while the line runs.
    expect(document.querySelector("[class*='toolHead']")).toBeNull();

    await d.push({ t: "message", id: "s1", message: result("c1", "read") });
    await d.push({ t: "message", id: "s1", message: reply({ toolCalls: [call("c2", "bash", { command: "pnpm test" })] }) });
    expect(words(head())).toBe("Выполняет pnpm test");
    expect(document.querySelectorAll("[class*='stepsHead']")).toHaveLength(1);

    await d.push({ t: "message", id: "s1", message: result("c2", "bash") });
    await d.push({ t: "message", id: "s1", message: reply({ text: "Готово." }) });
    await d.push({ t: "session", session: session({ cwd: FOLDER, status: "done" }) });
    expect(head()?.textContent).toBe("Прочитал 1 файл, выполнил 1 команду");
    expect(head()?.getAttribute("aria-expanded")).toBe("false");
    expect(document.querySelector("[class*='spinner']")).toBeNull();

    fireEvent.click(head()!);
    const rows = [...document.querySelectorAll("[class*='toolHead']")].map((r) => r.textContent);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toContain("src/a.ts");
    expect(rows[0]).not.toContain(FOLDER);
    // Each row opens as before.
    fireEvent.click(document.querySelectorAll<HTMLElement>("[class*='toolHead']")[1]!);
    expect(screen.getByText("ok").className).toContain("outLine");
  });

  test("English summary", async () => {
    await mount(TURN, {}, en);
    const heads = [...document.querySelectorAll("[class*='stepsHead']")].map(words);
    expect(heads).toEqual(["Thought 1 time", "Read 2 files, ran 3 commands, thought 1 time 1 failed"]);
  });

  test("a failed step: the red cross and the count on the summary, not opened by itself", async () => {
    await mount(TURN);
    const failed = document.querySelectorAll("[class*='stepsHead']")[1]!;
    expect(words(failed)).toBe("Прочитал 2 файла, выполнил 3 команды, размышлял 1 раз 1 ошибка");
    expect(failed.querySelector("[class*='fail'] svg")).not.toBeNull();
    expect(failed.getAttribute("aria-expanded")).toBe("false");
  });

  test("the open state lives as long as the window: a session opened again keeps it", async () => {
    const { view } = await mount(TURN);
    fireEvent.click(document.querySelectorAll<HTMLElement>("[class*='stepsHead']")[1]!);
    expect(document.querySelectorAll("[class*='toolHead']")).toHaveLength(5);
    view.unmount();
    await mount(TURN);
    expect(document.querySelectorAll("[class*='toolHead']")).toHaveLength(5);
    expect(document.querySelectorAll("[class*='stepsHead']")[0]!.getAttribute("aria-expanded")).toBe("false");
  });

  test("a step waiting for permission: its card is shown, the group does not hide it", async () => {
    const request: PermissionRequest = { id: "r1", toolCallId: "c2", tool: "bash", args: { command: "rm -rf build" }, dangerous: false, reasons: [], project: FOLDER, at: 1 };
    await mount(
      [user("x"), reply({ toolCalls: [call("c1", "read", { path: "a.ts" }), call("c2", "bash", { command: "rm -rf build" })] }), result("c1", "read")],
      { status: "waiting", permissionMode: "auto", permissionRequest: request },
    );
    expect(screen.getAllByText("rm -rf build").length).toBeGreaterThan(0);
    expect(screen.getByRole("button", { name: /Разрешить/ })).toBeTruthy();
    // The group holds the read only, its summary is not under way.
    expect(head()?.textContent).toBe("Прочитал 1 файл");
  });
});
