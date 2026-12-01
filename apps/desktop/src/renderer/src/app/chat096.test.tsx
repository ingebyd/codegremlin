// CHAT-096 in the window: «Копировать ветку» in the session menu, the worktree note of the header, «Подключения»
// in the model server block, «Повторить ход» in the turn error block and the composer hint after a turn error.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import type { ChatMessage } from "@code-gremlin/client";
import { DaemonProvider } from "@code-gremlin/client/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ConnectedMainWindow } from "@/app/MainWindow";
import { openSession, useOpenSessionStore } from "@/app/openSession";
import { FakeDaemon, session, settle } from "@/features/composer/fakeDaemon.test-util";
import { usePanelStore } from "@/features/right-panel/panelStore";
import { useSettingsStore } from "@/features/settings/settingsStore";
import { createI18n } from "@/i18n";
import { en } from "@/i18n/locales/en";
import { ru } from "@/i18n/locales/ru";
import type { AgentApi, DaemonStatus } from "../../../shared/api";
import { useDaemonStatusStore } from "./daemonStatus";

const READY: DaemonStatus = { state: "ready", connection: { url: "ws://127.0.0.1:47011", port: 47011, token: "t", owned: true, pid: 1 } };

let copied: string[];

beforeEach(() => {
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1441 });
  copied = [];
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: vi.fn(async (text: string) => void copied.push(text)) },
  });
  window.agent = {
    daemon: async () => READY,
    restartDaemon: async () => READY,
    rediscoverDaemon: async () => READY,
    homeDir: "/Users/me",
    reveal: () => {},
    prefs: { load: async () => ({}), save: () => {} },
    pickFolder: async () => null,
  } as unknown as AgentApi;
  useOpenSessionStore.setState({ openSessionId: null });
  usePanelStore.setState({ open: false, tab: "env", width: undefined, collapsed: [] });
  useSettingsStore.setState({ open: false, section: "general", profile: null });
});
afterEach(() => {
  cleanup();
  delete window.agent;
});

async function mount(d: FakeDaemon, open = "s1") {
  useDaemonStatusStore.setState({ status: READY, busy: false, restartFailure: null });
  render(
    <I18nextProvider i18n={createI18n("ru")}>
      <DaemonProvider client={d.client}>
        <ConnectedMainWindow />
      </DaemonProvider>
    </I18nextProvider>,
  );
  await settle();
  await act(async () => openSession(open));
  await settle();
}

const WORKTREE = { isolation: "worktree" as const, branch: "agent/daemon-protocol", worktree: "/Users/me/.code-gremlin/worktrees/cg/s1" };
const user = (text: string): ChatMessage => ({ role: "user", text, timestamp: 1 });
const failed = (error: { code: string; params?: Record<string, unknown>; detail?: string }): ChatMessage =>
  ({ role: "assistant", text: "", thinking: "", toolCalls: [], timestamp: 2, error }) as ChatMessage;

const menuOf = (title: string) => screen.getByRole("button", { name: `Действия с сессией «${title}»` });

test("«Копировать ветку» copies the session's branch and closes the menu", async () => {
  await mount(new FakeDaemon({ sessions: [session(WORKTREE)] }));
  fireEvent.click(menuOf("Демон: протокол сессий"));
  const item = screen.getByRole("menuitem", { name: /Копировать ветку/ });
  expect(item.getAttribute("aria-disabled") === "true" || (item as HTMLButtonElement).disabled).toBe(false);
  fireEvent.click(item);
  await settle();
  expect(copied).toEqual(["agent/daemon-protocol"]);
  expect(screen.queryByRole("menu")).toBeNull();
});

test("«Копировать ветку» is inactive for a session without a branch", async () => {
  await mount(new FakeDaemon({ sessions: [session()] }));
  fireEvent.click(menuOf("Демон: протокол сессий"));
  const item = screen.getByRole("menuitem", { name: /Копировать ветку/ });
  expect(item.getAttribute("aria-disabled") === "true" || (item as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(item);
  expect(copied).toEqual([]);
});

test("the header shows «worktree» on the right for a worktree session only", async () => {
  const d = new FakeDaemon({ sessions: [session(WORKTREE), session({ id: "s2", title: "На месте" })] });
  await mount(d);
  const note = screen.getByText("worktree");
  // The note sits in the box that shrinks first and drops it whole (DESIGN-SPEC 4; the CSS is not applied in jsdom).
  expect(note.parentElement?.className).toContain("worktree");
  await act(async () => openSession("s2"));
  await settle();
  expect(screen.queryByText("worktree")).toBeNull();
});

test("model server block: «Подключения» opens that settings section", async () => {
  const down = { code: "llm_unreachable" as const, params: { url: "http://127.0.0.1:9931/v1" }, detail: "connect ECONNREFUSED 127.0.0.1:9931" };
  const d = new FakeDaemon({ sessions: [session({ status: "error", error: down })], messages: { s1: [user("Привет"), failed(down)] } });
  await mount(d);
  const block = screen.getByRole("alert");
  expect(within(block).queryByRole("button", { name: "Повторить ход" })).toBeNull();
  // The model server block keeps the usual composer hint (screen 15).
  expect((screen.getByRole("textbox") as HTMLTextAreaElement).placeholder).toBe("Ответить или поставить задачу");
  fireEvent.click(within(block).getByRole("button", { name: "Подключения" }));
  expect(useSettingsStore.getState()).toMatchObject({ open: true, section: "connections" });
});

test("turn error block: «Повторить ход» sends the last message again; the composer asks how to go on", async () => {
  const error = { code: "internal" as const, detail: "boom" };
  const d = new FakeDaemon({ sessions: [session({ status: "error", error })], messages: { s1: [user("Сделай тесты"), failed(error)] } });
  await mount(d);
  const block = screen.getByRole("alert");
  expect(within(block).queryByRole("button", { name: "Подключения" })).toBeNull();
  expect(within(block).queryByRole("button", { name: "Показать конфликт" })).toBeNull();
  expect((screen.getByRole("textbox") as HTMLTextAreaElement).placeholder).toBe("Ответить агенту, как поступить");
  fireEvent.click(within(block).getByRole("button", { name: "Повторить ход" }));
  expect(d.of("prompt")).toEqual([expect.objectContaining({ id: "s1", text: "Сделай тесты" })]);
  // Sent: no second send before the daemon answers.
  expect((within(block).getByRole("button", { name: "Повторить ход" }) as HTMLButtonElement).disabled).toBe(true);
});

test("an earlier turn's error has no «Повторить ход» once another turn followed", async () => {
  const error = { code: "internal" };
  const d = new FakeDaemon({
    sessions: [session()],
    messages: { s1: [user("Раз"), failed(error), user("Два"), { role: "assistant", text: "Готово", thinking: "", toolCalls: [], timestamp: 3 } as ChatMessage] },
  });
  await mount(d);
  expect(screen.getByRole("alert")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Повторить ход" })).toBeNull();
  expect((screen.getByRole("textbox") as HTMLTextAreaElement).placeholder).toBe("Ответить или поставить задачу");
});

test("no label in either locale ends with a period (DESIGN-SPEC 1.3)", () => {
  const ending: string[] = [];
  const walk = (node: unknown, path: string) => {
    if (typeof node === "string") {
      if (/[^.]\.$/.test(node.trim())) ending.push(`${path}: ${node}`);
    } else if (node && typeof node === "object") for (const [k, v] of Object.entries(node)) walk(v, path ? `${path}.${k}` : k);
  };
  walk(ru, "ru");
  walk(en, "en");
  expect(ending).toEqual([]);
});

test("no «Повторить ход» after a failed save: the turn ran, a resend would run its tools again", async () => {
  const error = { code: "save_failed" as const };
  const done = { role: "assistant", text: "Готово", thinking: "", toolCalls: [], timestamp: 2 } as ChatMessage;
  await mount(new FakeDaemon({ sessions: [session({ status: "error", error })], messages: { s1: [user("Сделай"), done] } }));
  expect(screen.getByRole("alert").textContent).toContain("save_failed");
  expect(screen.queryByRole("button", { name: "Повторить ход" })).toBeNull();
});

test("no «Повторить ход» for a turn a chip's report started: the user's earlier message is not its input", async () => {
  const report = {
    role: "user",
    text: '[task "C" finished]',
    timestamp: 3,
    origin: { kind: "taskReport", taskId: "c1", title: "C", status: "done", branch: null, recap: "" },
  } as ChatMessage;
  const error = { code: "internal" as const };
  const ok = { role: "assistant", text: "Ок", thinking: "", toolCalls: [], timestamp: 2 } as ChatMessage;
  await mount(new FakeDaemon({ sessions: [session({ status: "error", error })], messages: { s1: [user("Раз"), ok, report, failed(error)] } }));
  expect(screen.getByRole("alert")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Повторить ход" })).toBeNull();
});

test("no «Повторить ход» on a session error without a failed reply (a missing worktree)", async () => {
  const error = { code: "worktree_missing" as const, params: { path: "/gone" } };
  const done = { role: "assistant", text: "Готово", thinking: "", toolCalls: [], timestamp: 2 } as ChatMessage;
  await mount(new FakeDaemon({ sessions: [session({ status: "error", error })], messages: { s1: [user("Сделай"), done] } }));
  expect(screen.getByRole("alert").textContent).toContain("worktree_missing");
  expect(screen.queryByRole("button", { name: "Повторить ход" })).toBeNull();
});
