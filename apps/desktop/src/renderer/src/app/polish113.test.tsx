// POLISH-113: the sidebar's «Чат / Проекты» switch. The picked mode is lit and remembered; the «Чат» mode lists
// the chats (and the sessions without a folder of before) newest first, its new session screen has the model and
// the text only and makes a chat; the menu of a chat has no folder or branch items; switching away from an open
// session of the other mode shows the new session screen.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { DaemonProvider } from "@code-gremlin/client/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { AppRoot } from "@/app/AppRoot";
import { ConnectedMainWindow } from "@/app/MainWindow";
import { openSession, useOpenSessionStore } from "@/app/openSession";
import { FakeDaemon, session, settle } from "@/features/composer/fakeDaemon.test-util";
import { useNewSessionDraft } from "@/features/composer/draft";
import { resetFirstLaunchMenu } from "@/features/composer/NewSessionChat";
import { SessionMenu } from "@/features/sidebar/SessionMenu";
import { useSidebarStore } from "@/features/sidebar/sidebarStore";
import { useSettingsStore } from "@/features/settings/settingsStore";
import { createI18n } from "@/i18n";
import type { AgentApi, UiPrefs } from "../../../shared/api";

const MODELS = [{ id: "qwen3.8-27b", contextWindow: 65536, loaded: true }];
const SCRATCH = "/Users/me/.code-gremlin/scratch/x1";
const SESSIONS = [
  session({ id: "s1", title: "Проектная", createdAt: 1 }),
  session({ id: "x1", title: "Старая без папки", repoRoot: SCRATCH, cwd: SCRATCH, scratch: true, createdAt: 2 }),
  session({ id: "c1", title: "Свежий чат", repoRoot: "", cwd: "", chat: true, createdAt: 3 }),
];

let saved: UiPrefs[];
let remembered: UiPrefs;

beforeEach(() => {
  saved = [];
  remembered = {};
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1441 });
  window.agent = {
    daemon: () => new Promise(() => {}),
    homeDir: "/Users/me",
    appVersion: "0.1.0",
    reveal: () => {},
    prefs: { load: async () => remembered, save: (p: UiPrefs) => void saved.push(p) },
    pickFolder: vi.fn(async () => null),
    onNotificationClick: () => () => {},
    systemLanguages: ["ru-RU"],
    onSystemLanguages: () => () => {},
  } as unknown as AgentApi;
  useOpenSessionStore.setState({ openSessionId: null, newSessionAsk: null });
  useSidebarStore.setState({ projectOrder: [], collapsedProjects: [], mode: "projects" });
  useSettingsStore.setState({ open: false, section: "connections", profile: null });
  useNewSessionDraft.setState({ text: "", creating: false, error: null, errorCwd: null });
  resetFirstLaunchMenu();
});
afterEach(() => {
  cleanup();
  delete window.agent;
});

function mount(d = new FakeDaemon({ models: MODELS, sessions: SESSIONS }), language: "ru" | "en" = "ru") {
  render(
    <I18nextProvider i18n={createI18n(language)}>
      <DaemonProvider client={d.client}>
        <ConnectedMainWindow />
      </DaemonProvider>
    </I18nextProvider>,
  );
  return d;
}

const radio = (name: string) => screen.getAllByRole("group", { name: /Что показывать|What the sidebar/ })[0]!.querySelector<HTMLElement>(`[aria-label="${name}"]`)!;
const chatTitles = () => [...screen.getAllByRole("group", { name: "Чат" })[0]!.querySelectorAll("[data-row-title]")].map((x) => x.textContent);

describe("the switch", () => {
  test("two buttons on one plate, the picked one checked, with tips; a pick is saved", async () => {
    mount();
    await settle();
    const plate = screen.getAllByRole("group", { name: "Что показывать в сайдбаре" })[0]!;
    // Two toggle buttons: each a Tab stop of its own, Enter or Space presses it.
    expect(within(plate).getAllByRole("button").map((x) => [x.getAttribute("aria-label"), x.getAttribute("aria-pressed"), x.getAttribute("title")])).toEqual([
      ["Чат", "false", "Чат: разговоры без проекта"],
      ["Проекты", "true", "Проекты: сессии в папках"],
    ]);
    // In the title bar, next to «sidebar» and «search», as a button (the bar's buttons do not drag the window).
    expect(plate.closest("[class*=titlebar]")).not.toBeNull();
    expect(radio("Чат").tagName).toBe("BUTTON");
    await act(async () => fireEvent.click(radio("Чат")));
    expect(radio("Чат").getAttribute("aria-pressed")).toBe("true");
    expect(saved).toContainEqual({ sidebarMode: "chat" });
    await act(async () => fireEvent.click(radio("Проекты")));
    expect(saved).toContainEqual({ sidebarMode: "projects" });
  });

  test("the remembered mode comes back at launch", async () => {
    remembered = { sidebarMode: "chat" };
    render(<AppRoot />);
    await waitFor(() => expect(useSidebarStore.getState().mode).toBe("chat"));
  });

  test("English tips", async () => {
    mount(undefined, "en");
    await settle();
    expect(radio("Chat").getAttribute("title")).toBe("Chat: conversations without a project");
    expect(radio("Projects").getAttribute("title")).toBe("Projects: sessions in folders");
  });
});

describe("the «Чат» mode", () => {
  test("a flat list of the chats, newest first, the old sessions without a folder among them; no projects", async () => {
    mount();
    await settle();
    await act(async () => fireEvent.click(radio("Чат")));
    await settle();
    expect(chatTitles()).toEqual(["Свежий чат", "Старая без папки"]);
    expect(screen.queryByText("Проектная")).toBeNull();
    expect(screen.getAllByRole("button", { name: "Новый чат" }).length).toBeGreaterThan(0);
    // The old session without a folder opens as a chat.
    await act(async () => openSession("x1"));
    await settle();
    expect(useOpenSessionStore.getState().openSessionId).toBe("x1");
  });

  test("«Новый чат»: the model and the text, no folder or chip model; ↵ makes a chat", async () => {
    const d = mount();
    await settle();
    await act(async () => fireEvent.click(radio("Чат")));
    await act(async () => fireEvent.click(screen.getAllByRole("button", { name: "Новый чат" })[0]!));
    await settle();
    expect(screen.queryByRole("button", { name: /Выбрать папку/ })).toBeNull();
    expect(screen.queryByText(/Модель для чипов/)).toBeNull();
    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "привет" } });
    await act(async () => fireEvent.keyDown(input, { key: "Enter" }));
    const [create] = d.of("create");
    expect(create).toMatchObject({ t: "create", chat: true, cwd: "", prompt: "привет", model: "qwen3.8-27b" });
    expect(create!.scratch).toBeUndefined();
    expect(create!.chipModel).toBeUndefined();
    expect(create!.inPlace).toBeUndefined();
  });

  test("a daemon too old for chats: nothing is sent, the line says why", async () => {
    const d = mount(new FakeDaemon({ models: MODELS, sessions: [], protocolVersion: 17 }));
    await settle();
    await act(async () => fireEvent.click(radio("Чат")));
    await settle();
    const menuItem = screen.queryAllByRole("menuitem").find((m) => m.textContent?.includes("qwen3.8-27b"));
    if (menuItem) await act(async () => fireEvent.click(menuItem));
    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "привет" } });
    await act(async () => fireEvent.keyDown(input, { key: "Enter" }));
    expect(d.of("create")).toEqual([]);
    expect(screen.getByText("Демон не умеет чаты: перезапустите его")).toBeTruthy();
  });

  test("switching from an open project session shows the new chat; back to projects from a chat, the new session", async () => {
    mount();
    await settle();
    await act(async () => openSession("s1"));
    await act(async () => fireEvent.click(radio("Чат")));
    await settle();
    expect(useOpenSessionStore.getState().openSessionId).toBeNull();
    await act(async () => openSession("c1"));
    // A session of the same mode stays open.
    await act(async () => fireEvent.click(radio("Чат")));
    expect(useOpenSessionStore.getState().openSessionId).toBe("c1");
    await act(async () => fireEvent.click(radio("Проекты")));
    expect(useOpenSessionStore.getState().openSessionId).toBeNull();
    // Not reopened at the next launch.
    expect(saved).toContainEqual({ lastSessionId: undefined });
  });

  test("a switch from the new session screen forgets the session remembered for the next launch (codex round 2)", async () => {
    mount();
    await settle();
    await act(async () => fireEvent.click(radio("Чат")));
    expect(saved).toContainEqual({ lastSessionId: undefined });
  });

  test("a session opened from elsewhere (a notification, the last launch) takes the sidebar to its mode (codex round 1)", async () => {
    mount();
    await settle();
    await act(async () => openSession("c1"));
    await settle();
    expect(useSidebarStore.getState().mode).toBe("chat");
    await act(async () => openSession("s1"));
    await settle();
    expect(useSidebarStore.getState().mode).toBe("projects");
  });

  test("a create sent before a switch of the mode does not take over the other mode's screen (codex round 1)", async () => {
    const d = mount();
    await settle();
    await act(async () => fireEvent.click(radio("Чат")));
    await settle();
    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "привет" } });
    await act(async () => fireEvent.keyDown(input, { key: "Enter" }));
    const [create] = d.of("create");
    await act(async () => fireEvent.click(radio("Проекты")));
    await d.push({ t: "created", reqId: create!.reqId, id: "c9" });
    await d.push({ t: "session", session: session({ id: "c9", title: "привет", repoRoot: "", cwd: "", chat: true, createdAt: 9, status: "queued" }) });
    await settle();
    expect(useOpenSessionStore.getState().openSessionId).toBeNull();
    expect(useSidebarStore.getState().mode).toBe("projects");
  });

  test("a chat's menu: rename, stop, compact, delete; no «Показать в Finder» or branch", () => {
    render(
      <I18nextProvider i18n={createI18n("ru")}>
        <SessionMenu anchor={{ kind: "pointer", x: 0, y: 0 }} chat onSelect={() => {}} onClose={() => {}} />
      </I18nextProvider>,
    );
    const items = screen.getAllByRole("menuitem").map((x) => x.textContent);
    expect(items.some((x) => x?.includes("Переименовать"))).toBe(true);
    expect(items.some((x) => x?.includes("Удалить"))).toBe(true);
    expect(items.some((x) => x?.includes("Finder"))).toBe(false);
    expect(items.some((x) => x?.includes("ветк"))).toBe(false);
  });
});
