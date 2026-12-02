// GUI-015 in the window: the «Нет связи с демоном» strip with its buttons and dimmed columns, and the
// right panel «Среда» (open from the header, blocks fold, width within 280 and half the window,
// everything remembered in the prefs).
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { DaemonProvider } from "@code-gremlin/client/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ConnectedMainWindow } from "@/app/MainWindow";
import { openSession, useOpenSessionStore } from "@/app/openSession";
import { FakeDaemon, session, settle } from "@/features/composer/fakeDaemon.test-util";
import { panelActions, panelMaxWidth, panelWidth, usePanelStore } from "@/features/right-panel/panelStore";
import { useSidebarStore } from "@/features/sidebar/sidebarStore";
import { createI18n } from "@/i18n";
import type { AgentApi, DaemonStatus, UiPrefs } from "../../../shared/api";
import { useDaemonStatusStore } from "./daemonStatus";

const READY = (owned: boolean): DaemonStatus => ({ state: "ready", connection: { url: "ws://127.0.0.1:47011", port: 47011, token: "t", owned, pid: 1 } });

let saved: UiPrefs[];
let restartDaemon: ReturnType<typeof vi.fn>;
let rediscoverDaemon: ReturnType<typeof vi.fn>;

beforeEach(() => {
  // The window's default size (jsdom's 1024 is below the app's smallest window).
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1441 });
  saved = [];
  restartDaemon = vi.fn(async (): Promise<DaemonStatus> => READY(true));
  rediscoverDaemon = vi.fn(async (): Promise<DaemonStatus> => READY(false));
  window.agent = {
    daemon: async () => READY(true),
    restartDaemon,
    rediscoverDaemon,
    homeDir: "/Users/me",
    reveal: () => {},
    prefs: { load: async () => ({}), save: (p: UiPrefs) => void saved.push(p) },
    pickFolder: async () => null,
  } as unknown as AgentApi;
  useOpenSessionStore.setState({ openSessionId: null });
  usePanelStore.setState({ open: false, tab: "env", width: undefined, collapsed: [] });
});
afterEach(() => {
  cleanup();
  delete window.agent;
});

function mount(d: FakeDaemon, owned = true) {
  useDaemonStatusStore.setState({ status: READY(owned), busy: false, restartFailure: null });
  render(
    <I18nextProvider i18n={createI18n("ru")}>
      <DaemonProvider client={d.client}>
        <ConnectedMainWindow />
      </DaemonProvider>
    </I18nextProvider>,
  );
}

test("a lost link: the strip with the address and the timer, the footer row, «Повторить» reconnects", async () => {
  const d = new FakeDaemon({ sessions: [session()] });
  mount(d);
  await settle();
  await act(async () => openSession("s1"));
  expect(screen.queryByText("Нет связи с демоном")).toBeNull();

  await d.drop({});
  expect(screen.getByText("Нет связи с демоном")).toBeTruthy();
  expect(screen.getByText(/^ws:\/\/127\.0\.0\.1:47011 · повтор через \d с$/)).toBeTruthy();
  expect(screen.getByText("демон не отвечает")).toBeTruthy();
  expect((screen.getByRole("textbox") as HTMLTextAreaElement).placeholder).toBe("Отправка недоступна, пока нет связи с демоном");

  fireEvent.click(screen.getByRole("button", { name: "Повторить" }));
  await settle();
  expect(d.client.getState().connection.status).toBe("connected");
  expect(screen.queryByText("Нет связи с демоном")).toBeNull();
  expect(screen.queryByText("демон не отвечает")).toBeNull();
});

test("«Перезапустить демон» asks main, then reconnects; a daemon the app attached to has no such button", async () => {
  const d = new FakeDaemon({ sessions: [session()] });
  mount(d);
  await settle();
  await d.drop({});
  fireEvent.click(screen.getByRole("button", { name: "Перезапустить демон" }));
  await settle();
  expect(restartDaemon).toHaveBeenCalledTimes(1);
  expect(d.client.getState().connection.status).toBe("connected");
  cleanup();

  const other = new FakeDaemon({ sessions: [session()] });
  mount(other, false);
  await settle();
  await other.drop({});
  expect(screen.getByText("Нет связи с демоном")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Перезапустить демон" })).toBeNull();
});

test("a failed restart keeps the window and the draft, the strip shows the code", async () => {
  const d = new FakeDaemon({ sessions: [session()] });
  mount(d);
  await settle();
  await act(async () => openSession("s1"));
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "черновик" } });
  await d.drop({});
  restartDaemon.mockResolvedValueOnce({ state: "failed", code: "spawn_failed" });
  fireEvent.click(screen.getByRole("button", { name: "Перезапустить демон" }));
  await settle();
  expect(screen.getByText("ws://127.0.0.1:47011 · spawn_failed")).toBeTruthy();
  expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("черновик");
  expect(useDaemonStatusStore.getState().status.state).toBe("ready");
});

test("an attached daemon is looked up again on each retry: back with another token, the root gets it", async () => {
  const d = new FakeDaemon({ sessions: [session()] });
  mount(d, false);
  await settle();
  await d.drop({});
  await settle();
  expect(rediscoverDaemon).toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Повторить" }));
  await settle();
  expect(d.client.getState().connection.status).toBe("connected");
  // Another token in daemon.json: found by the automatic retry, no click needed.
  const moved: DaemonStatus = { state: "ready", connection: { url: "ws://127.0.0.1:47012", port: 47012, token: "u", owned: false, pid: 1 } };
  rediscoverDaemon.mockResolvedValue(moved);
  await d.drop({});
  await settle();
  expect(useDaemonStatusStore.getState().status).toEqual(moved);
});

test("an attached daemon that rejects the token is looked up again until daemon.json has the new token", async () => {
  const d = new FakeDaemon({ sessions: [session()] });
  mount(d, false);
  await settle();
  const moved: DaemonStatus = { state: "ready", connection: { url: "ws://127.0.0.1:47011", port: 47011, token: "u", owned: false, pid: 1 } };
  // daemon.json gets the new token only a while after the old one was rejected: the daemon listens
  // before it writes the file. The first lookups after the rejection still see the old token.
  let offlineLookups = 0;
  rediscoverDaemon.mockImplementation(async () => (d.client.getState().connection.status === "offline" && ++offlineLookups >= 3 ? moved : READY(false)));
  d.rejectToken = true;
  await d.drop({});
  await act(async () => d.client.reconnectNow());
  await settle();
  expect(d.client.getState().connection).toEqual({ status: "offline", reason: "auth_failed" });
  expect(useDaemonStatusStore.getState().status).not.toEqual(moved);
  // Looked up again after 1 s and then 2 s more.
  await act(async () => {
    await vi.waitFor(() => expect(useDaemonStatusStore.getState().status).toEqual(moved), { timeout: 4000 });
  });
  expect(offlineLookups).toBe(3);
});

test("the right panel: opened from the header, «Среда» with the computer, project and model; the block folds; remembered", async () => {
  const d = new FakeDaemon({ sessions: [session()] });
  mount(d);
  await settle();
  await act(async () => openSession("s1"));
  // Closed: the tab icons in the chat header (POLISH-168), none lit, no panel.
  expect(screen.queryByRole("tab", { selected: true })).toBeNull();
  expect(screen.queryByRole("tabpanel")).toBeNull();

  fireEvent.click(screen.getByRole("tab", { name: "Среда" }));
  expect(screen.getByRole("tab", { name: "Среда", selected: true })).toBeTruthy();
  const panel = within(screen.getByRole("tabpanel"));
  expect(panel.getByText("Этот компьютер")).toBeTruthy();
  expect(panel.getByText("Code-Gremlin")).toBeTruthy();
  expect(panel.getByText("~/dev")).toBeTruthy();
  expect(panel.getByText("qwen3.8-27b")).toBeTruthy();
  expect(panel.getByText("llama.app")).toBeTruthy();
  expect(saved.at(-1)).toEqual({ rightPanel: { open: true, widths: {}, collapsed: [] } });

  fireEvent.click(screen.getByRole("button", { name: "Среда", expanded: true }));
  expect(screen.queryByText("Этот компьютер")).toBeNull();
  expect(saved.at(-1)).toEqual({ rightPanel: { open: true, widths: {}, collapsed: ["env"] } });

  const edge = screen.getByRole("separator", { name: "Ширина правой панели" });
  fireEvent.keyDown(edge, { key: "ArrowLeft" });
  expect(saved.at(-1)?.rightPanel?.widths).toEqual({ panel: 336 });
});

test("a narrow window: the panel stops where the chat card keeps 520, and widens when the sidebar collapses", async () => {
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1072 });
  try {
    const d = new FakeDaemon({ sessions: [session()] });
    usePanelStore.setState({ open: true, tab: "env", width: 600, collapsed: [] });
    useSidebarStore.setState({ collapsed: false });
    mount(d);
    await settle();
    // The new session form with the sidebar open: the panel stays at its 280.
    const edge = screen.getByRole("separator", { name: "Ширина правой панели" });
    expect(edge.getAttribute("aria-valuenow")).toBe("280");
    expect(edge.getAttribute("aria-valuemax")).toBe("280");
    // Collapsed: 1072 - 8 - 520 - 8 - 8 = 528 leaves the chat card its 520.
    act(() => useSidebarStore.setState({ collapsed: true }));
    expect(edge.getAttribute("aria-valuenow")).toBe("528");
    expect(edge.getAttribute("aria-valuemax")).toBe("528");
  } finally {
    useSidebarStore.setState({ collapsed: false });
  }
});

test("panel width: 320 by default, at least 280, at most half the window and leaving the chat card 520", () => {
  expect(panelWidth(undefined, 1441, true)).toBe(320);
  expect(panelWidth(100, 1441, true)).toBe(280);
  // 1441 with the sidebar open: 1441 - 8 - 264 - 8 - 520 - 8 - 8 = 625, below half the window (720).
  expect(panelWidth(1000, 1441, true)).toBe(625);
  expect(panelWidth(1000, 1441, false)).toBe(720);
  // The smallest window: 280 wins with the sidebar open; collapsed, 1072 - 24 - 520 = 528.
  expect(panelMaxWidth(1072, true)).toBe(280);
  expect(panelWidth(600, 1072, true)).toBe(280);
  expect(panelWidth(600, 1072, false)).toBe(528);
  panelActions.load({ open: true, widths: { env: 400 }, collapsed: ["env"] });
  expect(usePanelStore.getState()).toMatchObject({ open: true, width: 400, collapsed: ["env"] });
});
