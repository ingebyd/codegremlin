// Chips in the window (CHIP-026): the chips table of a parent updates in place, chip reports, the
// brief and the notes of an open chip, the «Чип» tab (merge with a conflict, stop, continue) and the
// delete dialogs with their flags and `withChips`.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { DaemonProvider } from "@code-gremlin/client/react";
import type { BranchStatus, ChatMessage, SessionMeta, StopInfo } from "@code-gremlin/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ConnectedMainWindow } from "@/app/MainWindow";
import { openSession, useOpenSessionStore } from "@/app/openSession";
import { FakeDaemon, session, settle } from "@/features/composer/fakeDaemon.test-util";
import { useSessionDrafts } from "@/features/composer/draft";
import { usePanelStore } from "@/features/right-panel/panelStore";
import { useSidebarStore } from "@/features/sidebar/sidebarStore";
import { createI18n } from "@/i18n";
import { commonDir } from "./ConnectedDeleteDialog";
import { findChip } from "./ChipsTable";
import { formatDuration } from "./context";
import { resetStepGroups } from "@/features/transcript/StepGroup";

const NOW = Date.now();

beforeEach(() => {
  // The rows themselves: every step group (POLISH-087) starts open.
  resetStepGroups(true);
  // The fixtures are dated from NOW and the chip time ticks from the real clock (useNow): without a
  // fixed clock «2:14» became «2:16» once the earlier tests of a loaded run took two seconds.
  // Only Date is faked, so the timers React, waitFor and settle() use stay real.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  useOpenSessionStore.setState({ openSessionId: null });
  useSessionDrafts.setState({ drafts: {} });
  usePanelStore.setState({ open: true, width: undefined, collapsed: [] });
  useSidebarStore.setState({ deletingId: null, menu: null, renamingId: null });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function mount(d: FakeDaemon) {
  render(
    <I18nextProvider i18n={createI18n("ru")}>
      <DaemonProvider client={d.client}>
        <ConnectedMainWindow />
      </DaemonProvider>
    </I18nextProvider>,
  );
}

const WT = "/Users/me/.code-gremlin/worktrees/coding-agent";

const parent = (over: Partial<SessionMeta> = {}) =>
  session({ id: "p", title: "Демон: протокол сессий", isolation: "worktree", branch: "agent/daemon-protocol", worktree: `${WT}/p`, cwd: `${WT}/p`, status: "done", ...over });
const chip = (id: string, over: Partial<SessionMeta> = {}) =>
  session({
    id,
    parentId: "p",
    title: id === "c1" ? "Тесты worktree-менеджера" : "Парсер ответа llama.app",
    isolation: "worktree",
    branch: id === "c1" ? "agent/worktree-tests" : "agent/llama-parser",
    worktree: `${WT}/${id}`,
    cwd: `${WT}/${id}`,
    status: "running",
    recap: "",
    createdAt: NOW - 134_000,
    updatedAt: NOW - 1000,
    ...over,
  });

/** The parent's turn that started both chips. */
const parentMessages: ChatMessage[] = [
  { role: "user", text: "Вынеси тесты и парсер в чипы", timestamp: NOW },
  {
    role: "assistant",
    text: "",
    thinking: "",
    toolCalls: [
      { id: "t1", name: "start_task", args: { title: "Тесты worktree-менеджера", brief: "Покрой тестами" } },
      { id: "t2", name: "start_task", args: { title: "Парсер ответа llama.app", brief: "Разбери tool_calls" } },
    ],
    timestamp: NOW,
  },
  { role: "toolResult", toolCallId: "t1", toolName: "start_task", text: 'Started task "Тесты worktree-менеджера" (id c1) on branch agent/worktree-tests, worktree x.', isError: false, timestamp: NOW },
  { role: "toolResult", toolCallId: "t2", toolName: "start_task", text: 'Started task "Парсер ответа llama.app" (id c2) on branch agent/llama-parser, worktree y.', isError: false, timestamp: NOW },
];

async function openWith(d: FakeDaemon, id: string, messages: ChatMessage[]) {
  await act(async () => openSession(id));
  await settle();
  await d.push({ t: "snapshot", id, messages });
}

test("the parent's start_task calls are one chips table that follows the chips in place; a report is not a user message", async () => {
  const d = new FakeDaemon({ sessions: [parent(), chip("c1", { recap: "pnpm test: 41 из 58" }), chip("c2")] });
  mount(d);
  await settle();
  await openWith(d, "p", parentMessages);

  expect(screen.getByText("Запустил 2 чипа")).toBeTruthy();
  const table = screen.getByRole("table");
  const row = within(table).getByText("Тесты worktree-менеджера").closest("[role=row]")!;
  expect(within(row as HTMLElement).getByText("agent/worktree-tests")).toBeTruthy();
  expect(within(row as HTMLElement).getByText("pnpm test: 41 из 58")).toBeTruthy();
  expect(within(row as HTMLElement).getByText("2:14")).toBeTruthy();
  expect(row.getAttribute("data-status")).toBe("running");
  // No start_task tool rows in the transcript (the right panel's «Инструменты» counts the call, PANEL-091).
  expect(screen.queryAllByText("start_task").filter((x) => !x.closest("[role=tabpanel]"))).toEqual([]);

  // The chip ends: the same row changes in place.
  await d.push({ t: "session", session: chip("c1", { status: "done", recap: "58 из 58, всё зелёное", updatedAt: NOW - 1000 - 60_000 }) });
  const same = within(screen.getByRole("table")).getByText("Тесты worktree-менеджера").closest("[role=row]")!;
  expect(same).toBe(row);
  expect(same.getAttribute("data-status")).toBe("done");
  expect(within(same as HTMLElement).getByText("58 из 58, всё зелёное")).toBeTruthy();
  expect(within(same as HTMLElement).getByText("1:13")).toBeTruthy();

  // Its report arrives in the parent as a message from the daemon.
  await d.push({
    t: "message",
    id: "p",
    message: {
      role: "user",
      text: '[task "Тесты worktree-менеджера" finished] ...',
      timestamp: NOW,
      origin: { kind: "taskReport", taskId: "c1", title: "Тесты worktree-менеджера", status: "done", branch: "agent/worktree-tests", recap: "58 из 58, всё зелёное" },
    },
  });
  expect(screen.queryByText(/\[task/)).toBeNull();
  const report = screen.getByRole("button", { name: "Чип «Тесты worktree-менеджера» завершён" });
  expect(report.parentElement!.textContent).toContain("· agent/worktree-tests");
  // The recap: in the table row, in the report and in the chip's row of the sidebar tree (CHIP-025).
  expect(within(report.parentElement!.parentElement!).getByText("58 из 58, всё зелёное")).toBeTruthy();
  expect(screen.getAllByText("58 из 58, всё зелёное").length).toBe(3);
  // A failed chip's report says why, in red.
  await d.push({
    t: "message",
    id: "p",
    message: {
      role: "user",
      text: "[task]",
      timestamp: NOW,
      origin: { kind: "taskReport", taskId: "c2", title: "Парсер ответа llama.app", status: "error", branch: "agent/llama-parser", recap: "", error: { code: "llm_error" } },
    },
  });
  expect(screen.getByText("Чип «Парсер ответа llama.app» упал")).toBeTruthy();
  expect(screen.getByText("Сервер модели вернул ошибку, ход остановлен")).toBeTruthy();
  fireEvent.click(report);
  expect(useOpenSessionStore.getState().openSessionId).toBe("c1");
  await act(async () => openSession("p"));
  await settle();
  await d.push({ t: "snapshot", id: "p", messages: parentMessages });

  // A click on a chip opens it.
  fireEvent.click(within(screen.getByRole("table")).getByText("Парсер ответа llama.app"));
  expect(useOpenSessionStore.getState().openSessionId).toBe("c2");
});

const chipMessages = (stopped: boolean, stop: StopInfo | null = { reason: "user", at: NOW }): ChatMessage[] => [
  { role: "user", text: "Покрой тестами packages/daemon/src/worktree", timestamp: NOW, origin: { kind: "parent", parentId: "p" } },
  {
    role: "assistant",
    text: "Начну с текущего API",
    thinking: "",
    toolCalls: [{ id: "b1", name: "bash", args: { command: "pnpm vitest run worktree" } }],
    timestamp: NOW,
    ...(stopped ? { error: { code: "aborted" as const }, ...(stop ? { stop } : {}) } : {}),
  },
];

test("an open chip: the brief from its parent first, the note while it runs; stopped: «прерван» and the divider", async () => {
  const d = new FakeDaemon({ sessions: [parent(), chip("c1")] });
  mount(d);
  await settle();
  await openWith(d, "c1", chipMessages(false));

  expect(screen.getByText("Задание от «Демон: протокол сессий»")).toBeTruthy();
  expect(screen.getByText("Покрой тестами packages/daemon/src/worktree")).toBeTruthy();
  expect(screen.getByText(/^start_task · \d/)).toBeTruthy();
  expect(screen.getByText("Итог хода уйдёт в «Демон: протокол сессий»")).toBeTruthy();

  await d.push({ t: "session", session: chip("c1", { status: "stopped" }) });
  await d.push({ t: "snapshot", id: "c1", messages: chipMessages(true) });
  expect(screen.queryByText(/Итог хода уйдёт/)).toBeNull();
  expect(screen.getByText(/^прерван( на 0 s)?$/)).toBeTruthy();
  expect(screen.getByRole("separator", { name: "" }).textContent).toMatch(/^остановлен вами · \d\d:\d\d · родитель уведомлён$/);
  expect(screen.queryByText("Ход остановлен")).toBeNull();
});

test("TALK-120: a message with a source is a badge «От родителя / От чипа «X»» that opens that session, not a user reply", async () => {
  const d = new FakeDaemon({ sessions: [parent(), chip("c1")] });
  mount(d);
  await settle();
  // In the chip: the brief and a later message_task from the parent, with the source of protocol 22.
  await openWith(d, "c1", [
    { role: "user", text: "Покрой тестами", timestamp: NOW, origin: { kind: "parent", parentId: "p" }, source: { kind: "parent", sessionId: "p", title: "Старое имя" } },
    { role: "assistant", text: "Начал", thinking: "", toolCalls: [], timestamp: NOW },
    { role: "user", text: "Ещё и парсер", timestamp: NOW, origin: { kind: "parent", parentId: "p" }, source: { kind: "parent", sessionId: "p", title: "Старое имя" } },
  ]);
  // The current title of the parent; no «Задание от», no user bubble with the text.
  const badges = screen.getAllByRole("button", { name: "От родителя «Демон: протокол сессий»" });
  expect(badges).toHaveLength(2);
  expect(screen.queryByText(/Задание от/)).toBeNull();
  expect(screen.getByText("Покрой тестами")).toBeTruthy();
  expect(screen.getByText(/^start_task · \d/)).toBeTruthy();
  expect(screen.getByText(/^message_task · \d/)).toBeTruthy();
  fireEvent.click(badges[0]!);
  expect(useOpenSessionStore.getState().openSessionId).toBe("p");
  await settle();

  // In the parent: a chip's report with its source; a deleted chip keeps the title it was sent with, without a link.
  await d.push({ t: "snapshot", id: "p", messages: [
    ...parentMessages,
    {
      role: "user",
      text: "The task finished, branch agent/worktree-tests.\nResult:\n58 из 58",
      timestamp: NOW,
      origin: { kind: "taskReport", taskId: "c1", title: "Тесты worktree-менеджера", status: "done", branch: "agent/worktree-tests", recap: "58 из 58" },
      source: { kind: "chip", sessionId: "c1", title: "Тесты worktree-менеджера" },
    },
    {
      role: "user",
      text: "The task failed.",
      timestamp: NOW,
      origin: { kind: "taskReport", taskId: "gone", title: "Ушедший", status: "error", branch: null, recap: "", error: { code: "llm_error" } },
      source: { kind: "chip", sessionId: "gone", title: "Ушедший" },
    },
  ] });
  const fromChip = screen.getByRole("button", { name: "От чипа «Тесты worktree-менеджера»" });
  expect(fromChip.closest("div")!.textContent).toContain("· завершён");
  expect(fromChip.closest("div")!.textContent).toContain("· agent/worktree-tests");
  expect(screen.queryByText(/The task finished/)).toBeNull();
  expect(screen.queryByRole("button", { name: /Ушедший/ })).toBeNull();
  expect(screen.getByText("От чипа «Ушедший»")).toBeTruthy();
  expect(screen.getByText("· упал")).toBeTruthy();
  fireEvent.click(fromChip);
  expect(useOpenSessionStore.getState().openSessionId).toBe("c1");
});

test("TALK-120 with POLISH-121: waiting messages between sessions show as their badges with the source, muted", async () => {
  const d = new FakeDaemon({ sessions: [parent({ status: "running" }), chip("c1"), chip("c2")] });
  mount(d);
  await settle();
  await openWith(d, "p", parentMessages);
  const source = { kind: "chip", sessionId: "c1", title: "Тесты worktree-менеджера" } as const;
  await d.push({ t: "waiting", id: "p", messages: [
    {
      role: "user",
      text: "A progress note from the task (it goes on working and waits for no answer):\nНачал ревью",
      timestamp: NOW,
      origin: { kind: "taskNote", taskId: "c1", title: "Тесты worktree-менеджера", text: "Начал ревью" },
      source,
    },
    {
      role: "user",
      text: "The task asks you a question and waits for your answer",
      timestamp: NOW,
      origin: { kind: "taskQuestion", taskId: "c1", title: "Тесты worktree-менеджера", requestId: "q1", question: "Мокать git?", options: ["Да", "Нет"] },
      source,
    },
    {
      role: "user",
      text: "The task finished, branch agent/worktree-tests.\nResult:\n58 из 58",
      timestamp: NOW,
      origin: { kind: "taskReport", taskId: "c1", title: "Тесты worktree-менеджера", status: "done", branch: "agent/worktree-tests", recap: "58 из 58" },
      source,
    },
  ] });
  const blocks = [...document.querySelectorAll<HTMLElement>("[data-waiting]")];
  expect(blocks).toHaveLength(3);
  for (const block of blocks) {
    expect(within(block).getByRole("button", { name: "От чипа «Тесты worktree-менеджера»" })).toBeTruthy();
    expect(block.textContent).toContain("Модель увидит после текущего ответа");
  }
  expect(blocks[0]!.querySelector("[data-task-note]")!.textContent).toContain("Чип сообщает: Начал ревью");
  expect(blocks[1]!.querySelector("[data-task-question]")!.textContent).toContain("Чип спрашивает: Мокать git?");
  expect(blocks[2]!.textContent).toContain("· завершён");
  // No user bubble with the daemon's text for the model.
  expect(screen.queryByText(/The task finished|The task asks you|A progress note from the task/)).toBeNull();
});

test("TALK-121: a chip's question in its parent is a badge «Чип спрашивает: …» with the source, not a user reply", async () => {
  const d = new FakeDaemon({ sessions: [parent(), chip("c1", { status: "waiting" })] });
  mount(d);
  await settle();
  await openWith(d, "p", [
    ...parentMessages,
    {
      role: "user",
      text: "The task asks you a question and waits for your answer",
      timestamp: NOW,
      origin: { kind: "taskQuestion", taskId: "c1", title: "Тесты worktree-менеджера", requestId: "q1", question: "Мокать git?", options: ["Да", "Нет"] },
      source: { kind: "chip", sessionId: "c1", title: "Тесты worktree-менеджера" },
    },
  ]);
  const badge = screen.getByRole("button", { name: "От чипа «Тесты worktree-менеджера»" });
  const block = badge.closest("[data-task-question]")!;
  expect(block.textContent).toContain("Чип спрашивает: Мокать git?");
  expect([...block.querySelectorAll("li")].map((li) => li.textContent)).toEqual(["Да", "Нет"]);
  expect(screen.queryByText(/The task asks you/)).toBeNull();
  fireEvent.click(badge);
  expect(useOpenSessionStore.getState().openSessionId).toBe("c1");
});

test("TALK-122: a chip's progress note in its parent is a badge «Чип сообщает: …»; the chips table shows the latest note", async () => {
  const d = new FakeDaemon({ sessions: [parent(), chip("c1", { parentNote: { text: "Задача шире, чем в брифе", at: NOW } }), chip("c2")] });
  mount(d);
  await settle();
  await openWith(d, "p", [
    ...parentMessages,
    {
      role: "user",
      text: "A progress note from the task (it goes on working and waits for no answer):\nЗадача шире, чем в брифе",
      timestamp: NOW,
      origin: { kind: "taskNote", taskId: "c1", title: "Тесты worktree-менеджера", text: "Задача шире, чем в брифе" },
      source: { kind: "chip", sessionId: "c1", title: "Тесты worktree-менеджера" },
    },
    { role: "user", text: "Что там у чипов?", timestamp: NOW },
  ]);
  const badge = screen.getByRole("button", { name: "От чипа «Тесты worktree-менеджера»" });
  const block = badge.closest("[data-task-note]")!;
  expect(block.textContent).toContain("Чип сообщает: Задача шире, чем в брифе");
  expect(screen.queryByText(/A progress note from the task/)).toBeNull();
  // The user's own message after it stays a user message.
  expect(screen.getByText("Что там у чипов?")).toBeTruthy();
  // The chip's row in the table: its latest note under the title; a chip without notes has none.
  const table = screen.getByRole("table");
  const row = within(table).getByText("Тесты worktree-менеджера").closest("[role=row]")!;
  expect(row.querySelector("[data-chip-note]")!.textContent).toBe("Сообщил: Задача шире, чем в брифе");
  const other = within(table).getByText("Парсер ответа llama.app").closest("[role=row]")!;
  expect(other.querySelector("[data-chip-note]")).toBeNull();
  // A newer note replaces it in place.
  await d.push({ t: "session", session: chip("c1", { parentNote: { text: "Начал ревью", at: NOW + 1 } }) });
  expect(row.querySelector("[data-chip-note]")!.textContent).toBe("Сообщил: Начал ревью");
  fireEvent.click(badge);
  expect(useOpenSessionStore.getState().openSessionId).toBe("c1");
});

test("the «Чип» tab: rows, merge waits for the chip, a conflict lists the files, success says where", async () => {
  const d = new FakeDaemon({ sessions: [parent(), chip("c1")] });
  mount(d);
  await settle();
  await openWith(d, "c1", chipMessages(false));

  expect(screen.getByRole("tab", { name: "Чип" })).toBeTruthy();
  expect(screen.getByText("работает · 2:14")).toBeTruthy();
  expect(screen.getByText("agent/worktree-tests", { selector: "dd span" })).toBeTruthy();
  expect(screen.getByText("…/coding-agent/c1")).toBeTruthy();
  expect(screen.getByText("Bypass, как у родителя")).toBeTruthy();
  const merge = () => screen.getByRole("button", { name: /Слить в ветку сессии|Сливаю/ }) as HTMLButtonElement;
  expect(merge().disabled).toBe(true);
  expect(screen.getByText("Станет доступно, когда чип закончит ход")).toBeTruthy();

  // Stop.
  fireEvent.click(within(screen.getByRole("tabpanel")).getByRole("button", { name: "Остановить" }));
  expect(d.of("abort")).toMatchObject([{ t: "abort", id: "c1" }]);
  await d.push({ t: "session", session: chip("c1", { status: "stopped" }) });
  expect(screen.getByText("Можно слить то, что чип успел сделать")).toBeTruthy();
  expect(merge().disabled).toBe(false);

  // The parent runs: merge waits for it.
  await d.push({ t: "session", session: parent({ status: "running" }) });
  expect(merge().disabled).toBe(true);
  expect(screen.getByText("Станет доступно, когда «Демон: протокол сессий» закончит ход")).toBeTruthy();
  await d.push({ t: "session", session: parent({ status: "done" }) });

  // Conflict.
  fireEvent.click(merge());
  const [req] = d.of("merge");
  expect(req).toMatchObject({ id: "c1" });
  expect(merge().disabled).toBe(true);
  await d.push({ t: "error", reqId: req!.reqId, code: "merge_conflict", params: { branch: "agent/worktree-tests", into: "agent/daemon-protocol", files: "src/a.ts\nsrc/b.ts", count: 2 } });
  const alert = screen.getByRole("alert");
  expect(alert.textContent).toContain("Конфликт в 2 файлах, слияние отменено");
  expect(within(alert).getByText("src/a.ts")).toBeTruthy();
  expect(within(alert).getByText("src/b.ts")).toBeTruthy();

  // Success.
  fireEvent.click(merge());
  const second = d.of("merge")[1]!;
  await d.push({ t: "merged", reqId: second.reqId, id: "c1", branch: "agent/worktree-tests", into: "agent/daemon-protocol", commit: "abc", upToDate: false });
  expect(screen.getByText("Слито в agent/daemon-protocol")).toBeTruthy();
  // The parent starts a turn: the reason merge is unavailable replaces the old result.
  await d.push({ t: "session", session: parent({ status: "running" }) });
  expect(screen.queryByText("Слито в agent/daemon-protocol")).toBeNull();
  expect(screen.getByText("Станет доступно, когда «Демон: протокол сессий» закончит ход")).toBeTruthy();
  await d.push({ t: "session", session: parent({ status: "done" }) });

  // Continue.
  fireEvent.click(within(screen.getByRole("tabpanel")).getByRole("button", { name: "Продолжить" }));
  expect(d.of("resume")).toMatchObject([{ t: "resume", id: "c1" }]);

  // The parent link opens the parent.
  fireEvent.click(within(screen.getByRole("tabpanel")).getByRole("button", { name: "Демон: протокол сессий" }));
  expect(useOpenSessionStore.getState().openSessionId).toBe("p");
});

test("deleting a chip: worktree on, branch off and only with the worktree, the unmerged warning; the parent opens after", async () => {
  const d = new FakeDaemon({ sessions: [parent(), chip("c1", { status: "stopped" })] });
  mount(d);
  await settle();
  await openWith(d, "c1", chipMessages(true));

  fireEvent.click(screen.getByRole("button", { name: "Удалить чип…" }));
  const dialog = screen.getByRole("dialog");
  expect(within(dialog).getByText("Удалить чип «Тесты worktree-менеджера»?")).toBeTruthy();
  expect(within(dialog).getByText("Транскрипт чипа удалится. Его итог останется в истории «Демон: протокол сессий»")).toBeTruthy();
  const [status] = d.of("branchStatus");
  expect(status).toMatchObject({ id: "c1" });
  // Until the check answers, the branch cannot be chosen; deleting without it can.
  expect((within(dialog).getByRole("checkbox", { name: /Удалить ветку/ }) as HTMLInputElement).disabled).toBe(true);
  expect((within(dialog).getByRole("button", { name: "Удалить чип" }) as HTMLButtonElement).disabled).toBe(false);
  await d.push({
    t: "branchStatus",
    reqId: status!.reqId,
    id: "c1",
    status: { branch: "agent/worktree-tests", branchExists: true, unmergedCommits: 2, worktree: `${WT}/c1`, worktreeExists: true, dirty: false, ignored: false },
  });
  expect(within(dialog).getByText("2 коммита")).toBeTruthy();
  expect(within(dialog).getByText("Ветка не слита в agent/daemon-protocol")).toBeTruthy();

  const worktree = within(dialog).getByRole("checkbox", { name: /Удалить worktree/ }) as HTMLInputElement;
  const branch = within(dialog).getByRole("checkbox", { name: /Удалить ветку agent\/worktree-tests/ }) as HTMLInputElement;
  expect(worktree.checked).toBe(true);
  expect(branch.checked).toBe(false);
  fireEvent.click(branch);
  expect(branch.checked).toBe(true);
  // Without the worktree the branch cannot go: it is unchecked and disabled.
  fireEvent.click(worktree);
  expect(branch.checked).toBe(false);
  expect(branch.disabled).toBe(true);
  fireEvent.click(worktree);
  fireEvent.click(branch);

  fireEvent.click(within(dialog).getByRole("button", { name: "Удалить чип" }));
  expect(d.of("delete")).toEqual([{ t: "delete", id: "c1", reqId: expect.any(String), removeWorktree: true, removeBranch: true }]);
  await d.push({ t: "sessionDeleted", id: "c1" });
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(useOpenSessionStore.getState().openSessionId).toBe("p");
});

test("deleting a session with chips names them, warns about every unmerged branch and sends withChips with the chips it named", async () => {
  const d = new FakeDaemon({ sessions: [parent(), chip("c1", { status: "done" }), chip("c2", { status: "done" })] });
  mount(d);
  await settle();
  await openWith(d, "p", parentMessages);
  act(() => useSidebarStore.setState({ deletingId: "p" }));

  const dialog = screen.getByRole("dialog");
  expect(within(dialog).getByText("Удалить сессию «Демон: протокол сессий»?")).toBeTruthy();
  expect(within(dialog).getByText("Транскрипт и 2 чипа удалятся без возможности вернуть")).toBeTruthy();
  expect(within(dialog).getByText("Удалить worktree сессии и чипов")).toBeTruthy();
  expect(within(dialog).getByText("3 папки в /Users/me/.code-gremlin/worktrees/coding-agent")).toBeTruthy();
  expect(within(dialog).getByText("agent/daemon-protocol и 2 ветки чипов")).toBeTruthy();
  // One check for the whole set (CHIP-030).
  expect(d.of("branchStatus")).toEqual([{ t: "branchStatus", reqId: expect.any(String), id: "p", withChips: true }]);
  await answerSet(d, { p: { unmergedCommits: 3 }, c1: { unmergedCommits: 0 }, c2: { unmergedCommits: 1 } });
  expect(within(dialog).getByText("2 ветки не слиты: agent/daemon-protocol, agent/llama-parser")).toBeTruthy();

  fireEvent.click(within(dialog).getByRole("button", { name: "Удалить" }));
  expect(d.of("delete")).toEqual([{ t: "delete", id: "p", reqId: expect.any(String), removeWorktree: true, removeBranch: false, withChips: true, chipIds: ["c1", "c2"] }]);
  for (const id of ["c1", "c2", "p"]) await d.push({ t: "sessionDeleted", id });
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(useOpenSessionStore.getState().openSessionId).toBeNull();
});

test("a failed branch check says so and does not block the delete", async () => {
  const d = new FakeDaemon({ sessions: [parent(), chip("c1", { status: "done" })] });
  mount(d);
  await settle();
  act(() => useSidebarStore.setState({ deletingId: "c1" }));
  const dialog = screen.getByRole("dialog");
  const [req] = d.of("branchStatus");
  await d.push({ t: "error", reqId: req!.reqId, code: "git_failed", detail: "x" });
  expect(within(dialog).getByText("Не удалось проверить ветки")).toBeTruthy();
  const confirm = within(dialog).getByRole("button", { name: "Удалить чип" }) as HTMLButtonElement;
  expect(confirm.disabled).toBe(false);
  fireEvent.click(confirm);
  expect(d.of("delete")).toHaveLength(1);
});

test("a deleted chip's row says so and does not open; merge into an in-place parent is allowed", async () => {
  const d = new FakeDaemon({ sessions: [parent({ isolation: "in-place", branch: null, worktree: undefined }), chip("c2", { status: "done" })] });
  mount(d);
  await settle();
  await openWith(d, "p", parentMessages);
  const gone = within(screen.getByRole("table")).getByText("Тесты worktree-менеджера").closest("[role=row]") as HTMLElement;
  expect(within(gone).getByText("чип удалён")).toBeTruthy();
  expect(within(gone).queryByRole("button")).toBeNull();
  fireEvent.click(within(screen.getByRole("table")).getByText("Парсер ответа llama.app"));
  await settle();
  await d.push({ t: "snapshot", id: "c2", messages: [] });
  expect((screen.getByRole("button", { name: "Слить в ветку сессии" }) as HTMLButtonElement).disabled).toBe(false);
});

test("a chip without a worktree (a folder without git): its folder, no branch and no merge", async () => {
  const d = new FakeDaemon({ sessions: [parent({ isolation: "in-place", branch: null, worktree: undefined }), chip("c2", { status: "done", isolation: "in-place", branch: null, worktree: undefined })] });
  mount(d);
  await settle();
  await openWith(d, "p", parentMessages);
  fireEvent.click(within(screen.getByRole("table")).getByText("Парсер ответа llama.app"));
  await settle();
  await d.push({ t: "snapshot", id: "c2", messages: [] });
  expect(screen.queryByRole("button", { name: "Слить в ветку сессии" })).toBeNull();
  expect(screen.getByText("Чип работает прямо в папке, без git: сливать нечего")).toBeTruthy();
  expect(screen.queryByText("Ветка")).toBeNull();
});

test("helpers", () => {
  expect(formatDuration(134_000)).toBe("2:14");
  expect(formatDuration(3_725_000)).toBe("1:02:05");
  expect(commonDir(["/a/w/r/p", "/a/w/r/c1"])).toBe("/a/w/r");
  const s = [chip("c1"), chip("c3", { title: "Тесты worktree-менеджера" })];
  // No id yet: no chip, even with a same-titled one.
  expect(findChip(s, { key: "k", title: "Тесты worktree-менеджера" })).toBeUndefined();
  expect(findChip(s, { key: "k", id: "c1", title: "x" })?.id).toBe("c1");
});

test("uncommitted changes in a worktree are warned about while «Удалить worktree» is on; ignored files are not", async () => {
  const d = new FakeDaemon({ sessions: [parent(), chip("c1", { status: "done" })] });
  mount(d);
  await settle();
  act(() => useSidebarStore.setState({ deletingId: "c1" }));
  const dialog = screen.getByRole("dialog");
  const [req] = d.of("branchStatus");
  await d.push({
    t: "branchStatus",
    reqId: req!.reqId,
    id: "c1",
    status: { branch: "b", branchExists: true, unmergedCommits: 0, worktree: "w", worktreeExists: true, dirty: true, ignored: true },
  });
  const text = "В worktree есть незакоммиченные изменения, они пропадут";
  expect(within(dialog).getByText(text)).toBeTruthy();
  fireEvent.click(within(dialog).getByRole("checkbox", { name: /Удалить worktree/ }));
  expect(within(dialog).queryByText(text)).toBeNull();
  fireEvent.click(within(dialog).getByRole("checkbox", { name: /Удалить worktree/ }));
  const confirm = within(dialog).getByRole("button", { name: "Удалить чип" }) as HTMLButtonElement;
  expect(confirm.disabled).toBe(false);
  fireEvent.click(confirm);
  expect(d.of("delete")).toMatchObject([{ id: "c1", removeWorktree: true }]);
});

test("a session with several dirty worktrees lists them; a clean one with ignored files is not warned about", async () => {
  const d = new FakeDaemon({ sessions: [parent(), chip("c1", { status: "done" }), chip("c2", { status: "done" })] });
  mount(d);
  await settle();
  act(() => useSidebarStore.setState({ deletingId: "p" }));
  const dialog = screen.getByRole("dialog");
  await answerSet(d, { p: { dirty: true, ignored: true }, c1: { ignored: true }, c2: { dirty: true, ignored: true } });
  expect(
    within(dialog).getByText("В worktree есть незакоммиченные изменения, они пропадут: Демон: протокол сессий, Парсер ответа llama.app"),
  ).toBeTruthy();
});

const status = (over: Partial<BranchStatus> = {}): BranchStatus => ({
  branch: "b",
  branchExists: true,
  unmergedCommits: 0,
  worktree: "w",
  worktreeExists: true,
  dirty: false,
  ignored: false,
  ...over,
});

/** Answers the dialog's `branchStatus` with `withChips` of session «p»: statuses by id (chips in the order given). */
async function answerSet(d: FakeDaemon, by: Record<string, Partial<BranchStatus>>, index = 0) {
  const req = d.of("branchStatus")[index]!;
  const chips = Object.keys(by).filter((id) => id !== "p");
  await d.push({
    t: "branchStatus",
    reqId: req.reqId,
    id: "p",
    status: status(by.p),
    set: { chips: chips.map((id) => ({ id, status: status(by[id]) })), unmergedCommits: 0 },
  });
}

test("CHIP-030: a commit only the session and its chip share warns about the session's branch; a new chip asks again", async () => {
  const d = new FakeDaemon({ sessions: [parent(), chip("c1", { status: "done" })] });
  mount(d);
  await settle();
  act(() => useSidebarStore.setState({ deletingId: "p" }));
  const dialog = screen.getByRole("dialog");
  // Each branch alone looks merged; for the set, the shared commit is unmerged on both.
  await answerSet(d, { p: { unmergedCommits: 1 }, c1: { unmergedCommits: 1 } });
  expect(within(dialog).getByText("2 ветки не слиты: agent/daemon-protocol, agent/worktree-tests")).toBeTruthy();
  const branches = within(dialog).getByRole("checkbox", { name: /Удалить ветки/ }) as HTMLInputElement;
  expect(branches.disabled).toBe(false);
  // A chip launched meanwhile: one new check of the whole set, the branches wait for it.
  await d.push({ t: "session", session: chip("c2", { status: "running" }) });
  expect(d.of("branchStatus")).toHaveLength(2);
  expect(d.of("branchStatus")[1]).toMatchObject({ id: "p", withChips: true });
  expect(branches.disabled).toBe(true);
  await answerSet(d, { p: { unmergedCommits: 0 }, c1: { unmergedCommits: 0 }, c2: { unmergedCommits: 2 } }, 1);
  expect(within(dialog).getByText("1 ветка не слита: agent/llama-parser")).toBeTruthy();
  expect(branches.disabled).toBe(false);
});

test("CHIP-030: the divider of a stopped chip says who stopped it", async () => {
  const d = new FakeDaemon({ sessions: [parent(), chip("c1", { status: "stopped", stop: { reason: "restart", at: NOW } })] });
  mount(d);
  await settle();
  const divider = () => screen.getByRole("separator", { name: "" }).textContent;
  // The daemon stopped the run (shutdown): no «вами», no «родитель уведомлён».
  await openWith(d, "c1", chipMessages(true, { reason: "restart", at: NOW }));
  expect(divider()).toMatch(/^остановлен при перезапуске · \d\d:\d\d$/);
  // A stop the daemon does not know about (an older transcript): only the time.
  await d.push({ t: "snapshot", id: "c1", messages: chipMessages(true, null) });
  expect(divider()).toMatch(/^остановлен · \d\d:\d\d$/);
  // A failed delete stopped it.
  await d.push({ t: "snapshot", id: "c1", messages: chipMessages(true, { reason: "delete", at: NOW }) });
  expect(divider()).toMatch(/^остановлен при удалении · \d\d:\d\d$/);
});

test("CHIP-030: a chip stopped without a stopped reply gets the divider from the session (queue, crash)", async () => {
  const brief: ChatMessage[] = [chipMessages(false)[0]!];
  const d = new FakeDaemon({ sessions: [parent(), chip("c1", { status: "stopped", stop: { reason: "user", at: NOW } })] });
  mount(d);
  await settle();
  // Taken out of the queue by the user: the brief never ran.
  await openWith(d, "c1", brief);
  expect(screen.getAllByRole("separator", { name: "" }).map((x) => x.textContent)).toEqual([expect.stringMatching(/^остановлен вами · \d\d:\d\d · родитель уведомлён$/)]);
  // The daemon died with it running.
  await d.push({ t: "session", session: chip("c1", { status: "stopped", stop: { reason: "restart", at: NOW } }) });
  expect(screen.getAllByRole("separator", { name: "" }).map((x) => x.textContent)).toEqual([expect.stringMatching(/^остановлен при перезапуске · \d\d:\d\d$/)]);
  // A stopped reply already has its divider: no second one.
  await d.push({ t: "snapshot", id: "c1", messages: chipMessages(true, { reason: "restart", at: NOW }) });
  expect(screen.getAllByRole("separator", { name: "" })).toHaveLength(1);
  // Running again: no divider.
  await d.push({ t: "session", session: chip("c1", { status: "running" }) });
  await d.push({ t: "snapshot", id: "c1", messages: brief });
  expect(screen.queryAllByRole("separator", { name: "" })).toHaveLength(0);
});

test("CHIP-030: a deleted chip's report is a report row with its last result, not a link", async () => {
  const d = new FakeDaemon({ sessions: [parent()] });
  mount(d);
  await settle();
  await openWith(d, "p", [
    ...parentMessages,
    {
      role: "user",
      text: '[task "Тесты worktree-менеджера" was deleted by the user] ...',
      timestamp: NOW,
      origin: { kind: "taskReport", taskId: "c1", title: "Тесты worktree-менеджера", status: "deleted", branch: null, recap: "Половина тестов готова" },
    },
    {
      role: "user",
      text: "[task]",
      timestamp: NOW,
      origin: { kind: "taskReport", taskId: "c2", title: "Парсер ответа llama.app", status: "deleted", branch: "agent/llama-parser", recap: "" },
    },
  ]);
  expect(screen.queryByText(/\[task/)).toBeNull();
  const first = screen.getByText("Чип «Тесты worktree-менеджера» удалён");
  expect(first.tagName).toBe("SPAN");
  expect(first.parentElement!.textContent).not.toContain("·");
  expect(within(first.parentElement!.parentElement!).getByText("Половина тестов готова")).toBeTruthy();
  const second = screen.getByText("Чип «Парсер ответа llama.app» удалён");
  expect(second.parentElement!.textContent).toContain("· agent/llama-parser");
  expect(second.closest("[data-status]")!.getAttribute("data-status")).toBe("deleted");
});

test("CHIP-030: a daemon that answers without the set: the dialog checks each session and says the set was not checked", async () => {
  const d = new FakeDaemon({ sessions: [parent(), chip("c1", { status: "done" })] });
  mount(d);
  await settle();
  act(() => useSidebarStore.setState({ deletingId: "p" }));
  const dialog = screen.getByRole("dialog");
  const [set] = d.of("branchStatus");
  await d.push({ t: "branchStatus", reqId: set!.reqId, id: "p", status: status() });
  await settle();
  const each = d.of("branchStatus").slice(1);
  expect(each.map((r) => [r.id, r.withChips])).toEqual([
    ["p", undefined],
    ["c1", undefined],
  ]);
  for (const r of each) await d.push({ t: "branchStatus", reqId: r.reqId, id: r.id, status: status({ dirty: r.id === "c1" }) });
  expect(within(dialog).getByText("В worktree есть незакоммиченные изменения, они пропадут")).toBeTruthy();
  // Each branch alone cannot show a commit only the set holds: the dialog says the check is incomplete.
  expect(within(dialog).getByText(/Не удалось проверить ветки/)).toBeTruthy();
});
