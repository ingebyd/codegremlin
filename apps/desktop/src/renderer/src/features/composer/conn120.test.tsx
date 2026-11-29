// CONN-120 in the window: a picked model shows «Загружается…» in the model menu and a line above the composer
// while the daemon loads it; a failed load says why and keeps the choice; the new session form asks the daemon to
// load the model it picks (`models.autoload`).
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { I18nextProvider } from "react-i18next";
import { DaemonProvider } from "@code-gremlin/client/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ConnectedMainWindow } from "@/app/MainWindow";
import { openSession, useOpenSessionStore } from "@/app/openSession";
import { useDaemonStatusStore } from "@/app/daemonStatus";
import { FakeDaemon, session, settle } from "@/features/composer/fakeDaemon.test-util";
import { NewSessionChat, resetFirstLaunchMenu } from "@/features/composer/NewSessionChat";
import { useNewSessionDraft } from "@/features/composer/draft";
import { useModelChange } from "@/features/model-change/store";
import { useSettingsStore } from "@/features/settings/settingsStore";
import { CONNECTIONS, MODELS as SCANS } from "@/stand/screens/settings";
import { createI18n } from "@/i18n";
import type { AgentApi, DaemonStatus } from "../../../../shared/api";

const READY: DaemonStatus = { state: "ready", connection: { url: "ws://127.0.0.1:47011", port: 47011, token: "t", owned: true, pid: 1 } };
const LOCAL = CONNECTIONS[0]!;
const LOADED = "qwen3.8-27b-instruct-q5";
const PICKED = "gemma-4-12b-it-q6";

beforeEach(() => {
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1441 });
  window.agent = {
    daemon: async () => READY,
    restartDaemon: async () => READY,
    rediscoverDaemon: async () => READY,
    homeDir: "/Users/me",
    appVersion: "0.1.0",
    reveal: () => {},
    prefs: { load: async () => ({}), save: () => {} },
    pickFolder: vi.fn(async () => null),
    onNotificationClick: () => () => {},
    systemLanguages: ["ru-RU"],
    onSystemLanguages: () => () => {},
  } as unknown as AgentApi;
  useOpenSessionStore.setState({ openSessionId: null });
  useSettingsStore.setState({ open: false, section: "connections", profile: null });
  useNewSessionDraft.setState({ text: "", creating: false, error: null, errorCwd: null });
  useModelChange.setState({ errors: new Map(), openRequests: new Map(), changing: new Set() });
  resetFirstLaunchMenu();
});
afterEach(() => {
  cleanup();
  delete window.agent;
});

function mount(d: FakeDaemon, children: ReactNode) {
  useDaemonStatusStore.setState({ status: READY, busy: false, restartFailure: null });
  return render(
    <I18nextProvider i18n={createI18n("ru")}>
      <DaemonProvider client={d.client}>{children}</DaemonProvider>
    </I18nextProvider>,
  );
}

/** The daemon's connections and the llama.app scan. */
async function connections(d: FakeDaemon) {
  await d.push({ t: "connections", connections: [LOCAL], defaultConnectionId: LOCAL.id });
  await d.push({ t: "connectionModels", ...SCANS[LOCAL.id]! });
  await settle();
}

const loadLine = () => screen.queryByText(/загружается…$/);
const menuRow = (id: string) => within(screen.getByRole("menu")).getAllByRole("menuitem").find((m) => m.textContent?.includes(id))!;

describe("an open session (CONN-120)", () => {
  test("a pick shows «Загружается…» in the menu and above the composer; a failure says why; done clears it", async () => {
    const d = new FakeDaemon({ sessions: [session({ model: { connectionId: "local", modelId: LOADED } })] });
    mount(d, <ConnectedMainWindow />);
    await settle();
    await act(async () => openSession("s1"));
    await settle();
    await connections(d);
    expect(loadLine()).toBeNull();

    fireEvent.click(screen.getByText(LOADED, { selector: "span" }).closest("button")!);
    fireEvent.click(menuRow(PICKED));
    expect(d.of("setModel")).toMatchObject([{ id: "s1", connectionId: "local", modelId: PICKED }]);
    const reqId = d.of("setModel")[0]!.reqId;
    await d.push({ t: "modelLoad", connectionId: "local", modelId: PICKED, status: "loading" });
    await d.push({ t: "session", session: session({ model: { connectionId: "local", modelId: PICKED } }) });
    await d.push({ t: "modelSet", reqId, id: "s1", model: { connectionId: "local", modelId: PICKED }, pending: false });

    expect(screen.getByRole("status").textContent).toBe(`${PICKED}: загружается…`);
    // The send button stays usable: a message waits for the load in the daemon.
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "привет" } });
    expect((screen.getByRole("button", { name: "Отправить" }) as HTMLButtonElement).disabled).toBe(false);
    // The menu marks the model being loaded.
    fireEvent.click(screen.getByText(PICKED, { selector: "span" }).closest("button")!);
    expect(menuRow(PICKED).textContent).toContain("Загружается…");
    expect(menuRow(LOADED).textContent).toContain("загружена");
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });

    await d.push({
      t: "modelLoad",
      connectionId: "local",
      modelId: PICKED,
      status: "failed",
      error: { code: "model_load_failed", params: { connectionId: "local", modelId: PICKED }, detail: "not enough memory" },
    });
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.getByRole("alert").textContent).toBe(`${PICKED}: не удалось загрузить. not enough memory`);
    // The choice stays.
    expect(screen.getByText(PICKED, { selector: "span" })).toBeTruthy();

    // Picked again: the daemon tries again.
    fireEvent.click(screen.getByText(PICKED, { selector: "span" }).closest("button")!);
    fireEvent.click(menuRow(PICKED));
    expect(d.of("models.autoload")).toEqual([{ t: "models.autoload", connectionId: "local", modelId: PICKED }]);
    await d.push({ t: "modelLoad", connectionId: "local", modelId: PICKED, status: "loading" });
    await d.push({ t: "modelLoad", connectionId: "local", modelId: PICKED, status: "done" });
    expect(loadLine()).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("the new session form (CONN-120)", () => {
  test("a pick asks the daemon to load the model; the line shows while it loads", async () => {
    const d = new FakeDaemon({ sessions: [] });
    mount(d, <NewSessionChat chat onCreated={() => {}} />);
    await settle();
    await connections(d);
    if (!screen.queryByRole("menu")) fireEvent.click(screen.getByRole("button", { name: /Выбрать модель/ }));
    fireEvent.click(menuRow(PICKED));
    expect(d.of("models.autoload")).toEqual([{ t: "models.autoload", connectionId: "local", modelId: PICKED }]);
    await d.push({ t: "modelLoad", connectionId: "local", modelId: PICKED, status: "loading" });
    expect(screen.getByRole("status").textContent).toBe(`${PICKED}: загружается…`);
    await d.push({ t: "modelLoad", connectionId: "local", modelId: PICKED, status: "done" });
    expect(loadLine()).toBeNull();
  });
});
