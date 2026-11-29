// POLISH-114: the «Чат» mode lists the chats by their last activity (`updatedAt`), most recent first: a new message
// or a reply puts a chat on top; a session without a usable `updatedAt` goes by its creation time.
import { cleanup, render, screen } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { DaemonProvider } from "@code-gremlin/client/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ConnectedMainWindow } from "@/app/MainWindow";
import { useOpenSessionStore } from "@/app/openSession";
import { FakeDaemon, session, settle } from "@/features/composer/fakeDaemon.test-util";
import { useNewSessionDraft } from "@/features/composer/draft";
import { resetFirstLaunchMenu } from "@/features/composer/NewSessionChat";
import { chatActivity, chatList } from "@/features/sidebar/chatMode";
import { useSidebarStore } from "@/features/sidebar/sidebarStore";
import { useSettingsStore } from "@/features/settings/settingsStore";
import { createI18n } from "@/i18n";
import type { AgentApi } from "../../../shared/api";

const MODELS = [{ id: "qwen3.8-27b", contextWindow: 65536, loaded: true }];
const SCRATCH = "/Users/me/.code-gremlin/scratch/x1";
const chat = (id: string, title: string, createdAt: number, updatedAt: number) =>
  session({ id, title, repoRoot: "", cwd: "", chat: true, createdAt, updatedAt });

beforeEach(() => {
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1441 });
  window.agent = {
    daemon: () => new Promise(() => {}),
    homeDir: "/Users/me",
    appVersion: "0.1.0",
    reveal: () => {},
    prefs: { load: async () => ({}), save: () => {} },
    pickFolder: vi.fn(async () => null),
    onNotificationClick: () => () => {},
    systemLanguages: ["ru-RU"],
    onSystemLanguages: () => () => {},
  } as unknown as AgentApi;
  useOpenSessionStore.setState({ openSessionId: null, newSessionAsk: null });
  useSidebarStore.setState({ projectOrder: [], collapsedProjects: [], mode: "chat" });
  useSettingsStore.setState({ open: false, section: "connections", profile: null });
  useNewSessionDraft.setState({ text: "", creating: false, error: null, errorCwd: null });
  resetFirstLaunchMenu();
});
afterEach(() => {
  cleanup();
  delete window.agent;
});

const chatTitles = () => [...screen.getAllByRole("group", { name: "Чат" })[0]!.querySelectorAll("[data-row-title]")].map((x) => x.textContent);

describe("chatList", () => {
  test("by last activity, then by creation; a missing or broken `updatedAt` falls back to the creation time", () => {
    const list = chatList([
      chat("a", "a", 1, 50),
      chat("b", "b", 2, 10),
      // Older records: no time of activity (0, not a number, or before the creation).
      session({ id: "x", title: "x", repoRoot: SCRATCH, cwd: SCRATCH, scratch: true, createdAt: 30, updatedAt: 0 }),
      chat("n", "n", 20, Number.NaN),
      chat("o", "o", 40, 5),
      // Same activity: the newer one first.
      chat("c", "c", 3, 10),
      session({ id: "p", title: "project", createdAt: 100, updatedAt: 100 }),
    ]);
    expect(list.map((x) => x.id)).toEqual(["a", "o", "x", "n", "c", "b"]);
    expect(chatActivity({ createdAt: 7, updatedAt: undefined as unknown as number })).toBe(7);
  });
});

describe("the «Чат» list in the sidebar", () => {
  test("a new message puts a chat on top, its reply keeps it there; a rename does not move it", async () => {
    const d = new FakeDaemon({
      models: MODELS,
      sessions: [chat("c1", "Первый", 1, 10), chat("c2", "Второй", 2, 20), chat("c3", "Третий", 3, 30)],
    });
    render(
      <I18nextProvider i18n={createI18n("ru")}>
        <DaemonProvider client={d.client}>
          <ConnectedMainWindow />
        </DaemonProvider>
      </I18nextProvider>,
    );
    await settle();
    expect(chatTitles()).toEqual(["Третий", "Второй", "Первый"]);
    // The user writes in the oldest chat: the turn starts (the daemon moves `updatedAt`).
    await d.push({ t: "session", session: { ...chat("c1", "Первый", 1, 40), status: "running" } });
    await settle();
    expect(chatTitles()).toEqual(["Первый", "Третий", "Второй"]);
    // A reply comes in another chat: that one goes on top.
    await d.push({ t: "session", session: { ...chat("c2", "Второй", 2, 50), recap: "Ответ" } });
    await settle();
    expect(chatTitles()).toEqual(["Второй", "Первый", "Третий"]);
    // A rename keeps `updatedAt`: the order stays.
    await d.push({ t: "session", session: chat("c3", "Третий, новое имя", 3, 30) });
    await settle();
    expect(chatTitles()).toEqual(["Второй", "Первый", "Третий, новое имя"]);
  });
});
