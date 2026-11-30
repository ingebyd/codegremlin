// CONN-134 in the window: the new session form and the model menus ask the daemon to look at the model servers
// again (`servers.recheck`), and a server that came up shows as available without «Найти серверы снова».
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
const LM = CONNECTIONS[1]!;
const LOADED = "qwen3.8-27b-instruct-q5";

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

const menu = () => within(screen.getByRole("menu"));
const openMenu = () => {
  if (!screen.queryByRole("menu")) fireEvent.click(screen.getByRole("button", { name: /Выбрать модель/ }));
};

describe("the new session form (CONN-134)", () => {
  test("asks on open and on the menu; LM Studio switched on shows its models without a manual search", async () => {
    const d = new FakeDaemon({ sessions: [] });
    mount(d, <NewSessionChat chat onCreated={() => {}} />);
    await settle();
    // The form opened (and its first menu with it, on a first launch).
    expect(d.of("servers.recheck").length).toBeGreaterThanOrEqual(1);

    await d.push({ t: "connections", connections: [LOCAL, LM], defaultConnectionId: LOCAL.id });
    await d.push({ t: "connectionModels", ...SCANS[LOCAL.id]! });
    await d.push({ t: "connectionModels", ...SCANS[LM.id]! });
    await settle();
    // Closed and opened again: one more look each time it opens.
    if (screen.queryByRole("menu")) fireEvent.click(screen.getByRole("button", { name: /Выбрать модель/ }));
    const before = d.of("servers.recheck").length;
    openMenu();
    await settle();
    expect(d.of("servers.recheck")).toHaveLength(before + 1);
    expect(menu().getByText("сервер выключен")).toBeTruthy();

    // The daemon found the server up: the menu shows it with its model, nobody pressed «Найти серверы снова».
    await d.push({
      t: "connectionModels",
      id: LM.id,
      online: true,
      reachable: true,
      canLoad: true,
      models: [{ id: "gemma-lm", contextWindow: 131072, contextKnown: true, loaded: false }],
    });
    expect(menu().queryByText("сервер выключен")).toBeNull();
    expect(menu().getByText("gemma-lm")).toBeTruthy();
    expect(d.of("discovery.scan")).toEqual([]);
  });

  test("a found server replaces the «server off» hint of discovery", async () => {
    const d = new FakeDaemon({ sessions: [] });
    mount(d, <NewSessionChat chat onCreated={() => {}} />);
    await settle();
    await d.push({ t: "connections", connections: [LOCAL], defaultConnectionId: LOCAL.id });
    await d.push({ t: "connectionModels", ...SCANS[LOCAL.id]! });
    await d.push({ t: "discovery", servers: [], hints: [{ code: "lmstudio_server_off", params: { port: 1234 } }] });
    await settle();
    openMenu();
    expect(menu().getByText("сервер выключен")).toBeTruthy();

    await d.push({ t: "discovery", servers: [{ url: "http://127.0.0.1:1234/v1", port: 1234, type: "lmstudio", server: "lmstudio", modelCount: 3 }], hints: [] });
    expect(menu().queryByText("сервер выключен")).toBeNull();
    expect(menu().getByText("LM Studio")).toBeTruthy();
    expect(d.of("discovery.scan")).toEqual([]);
  });

  test("a daemon before protocol 29 is not asked", async () => {
    const d = new FakeDaemon({ sessions: [], protocolVersion: 28 });
    mount(d, <NewSessionChat chat onCreated={() => {}} />);
    await settle();
    openMenu();
    await settle();
    expect(d.of("servers.recheck")).toEqual([]);
  });
});

test("the model menu of an open session asks when it opens (CONN-134)", async () => {
  const d = new FakeDaemon({ sessions: [session({ model: { connectionId: "local", modelId: LOADED } })] });
  mount(d, <ConnectedMainWindow />);
  await settle();
  await act(async () => openSession("s1"));
  await settle();
  await d.push({ t: "connections", connections: [LOCAL], defaultConnectionId: LOCAL.id });
  await d.push({ t: "connectionModels", ...SCANS[LOCAL.id]! });
  await settle();
  const before = d.of("servers.recheck").length;
  fireEvent.click(screen.getByText(LOADED, { selector: "span" }).closest("button")!);
  await settle();
  expect(d.of("servers.recheck")).toHaveLength(before + 1);
});
