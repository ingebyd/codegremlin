// POLISH-168: the right panel's tab icons at the right end of the chat header (session and chat), in place of the panel
// button. A click opens the panel on that tab, a click on the open tab closes it, none is lit while it is closed. The
// panel's header keeps only the browser's tabs, the shells or the changes' summary. With the sidebar collapsed and in a
// narrow window the title gives way (its ellipsis); the geometry itself is checked by the live run.
import { readFileSync } from "node:fs";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { DaemonProvider } from "@code-gremlin/client/react";
import type { ServerMessage, SessionChanges } from "@code-gremlin/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ConnectedMainWindow } from "@/app/MainWindow";
import { openSession, useOpenSessionStore } from "@/app/openSession";
import { useDaemonStatusStore } from "@/app/daemonStatus";
import { FakeDaemon, session, settle } from "@/features/composer/fakeDaemon.test-util";
import { usePanelStore } from "./panelStore";
import { resetBrowserStore } from "@/features/browser/store";
import { useChangesStore } from "@/features/changes/store";
import { useSidebarStore } from "@/features/sidebar/sidebarStore";
import { useSettingsStore } from "@/features/settings/settingsStore";
import { resetTerminals } from "@/features/terminal/store";
import { createI18n } from "@/i18n";
import type { AgentApi } from "../../../../shared/api";

const READY = { state: "ready", connection: { url: "ws://x", port: 1, token: "t", owned: true, pid: 1 } } as const;

const BROWSER = {
  state: async () => ({ tabs: [], activeId: null }),
  onState: () => () => {},
  newTab: () => {},
  closeTab: () => {},
  selectTab: () => {},
  navigate: () => {},
  back: () => {},
  forward: () => {},
  reload: () => {},
  stop: () => {},
  openExternal: () => {},
  setBounds: () => {},
  clearData: async () => true,
  act: async () => ({ ok: false }),
  cancel: () => {},
};

const TERMINAL = {
  open: async () => ({ ok: false, code: "folder_missing", detail: "/x" }),
  write: () => {},
  ack: () => {},
  resize: () => {},
  close: () => {},
  onData: () => () => {},
  onExit: () => () => {},
};

let saved: unknown[] = [];

beforeEach(() => {
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1441 });
  vi.stubGlobal("ResizeObserver", undefined);
  saved = [];
  window.agent = {
    daemon: async () => READY,
    homeDir: "/Users/me",
    reveal: () => {},
    prefs: { load: async () => ({}), save: (p: unknown) => saved.push(p) },
    pickFolder: async () => null,
    terminal: TERMINAL,
    browser: BROWSER,
  } as unknown as AgentApi;
  useOpenSessionStore.setState({ openSessionId: null });
  usePanelStore.setState({ open: false, tab: "env", width: undefined, collapsed: [], preview: null });
  useChangesStore.setState({ bySession: {} });
  useSidebarStore.setState({ collapsed: false, mode: "projects" });
});
afterEach(() => {
  cleanup();
  resetTerminals();
  resetBrowserStore();
  vi.unstubAllGlobals();
  useSidebarStore.setState({ collapsed: false, mode: "projects" });
  delete window.agent;
});

async function mount(d: FakeDaemon, id: string | null = "s1") {
  useDaemonStatusStore.setState({ status: READY, busy: false, restartFailure: null });
  render(
    <I18nextProvider i18n={createI18n("ru")}>
      <DaemonProvider client={d.client}>
        <ConnectedMainWindow />
      </DaemonProvider>
    </I18nextProvider>,
  );
  await settle();
  if (id) await act(async () => openSession(id));
  await settle();
}

const CHANGES: SessionChanges = {
  root: "/Users/me/dev/Code-Gremlin",
  branch: "main",
  base: "abc",
  baseLabel: "HEAD",
  files: [{ path: "README.md", status: "modified", added: 1, deleted: 0 }],
  added: 1,
  deleted: 0,
};

async function answerChanges(d: FakeDaemon) {
  const reqId = d.of("changes").at(-1)!.reqId;
  await d.push({ t: "changes", reqId, id: "s1", changes: CHANGES } as ServerMessage);
  await settle();
}

const tablist = () => screen.getByRole("tablist", { name: "Вкладки правой панели" });
const tabNames = () => within(tablist()).getAllByRole("tab").map((x) => x.getAttribute("aria-label"));
const selected = () => within(tablist()).queryAllByRole("tab", { selected: true }).map((x) => x.getAttribute("aria-label"));
/** The chat card's header row (Card's header, stroke at the bottom) with `title` in it. */
const chatHeader = (title: string) => {
  const header = document.querySelector<HTMLElement>("main [data-edge='bottom']")!;
  expect(within(header).getAllByText(title).length).toBeGreaterThan(0);
  return header;
};
/** The right panel's column while it is open, else null. */
const panel = () => screen.queryByRole("separator", { name: "Ширина правой панели" })?.parentElement ?? null;

test("the icons end the session's header, no panel button; closed, none is lit and the first is in the Tab order", async () => {
  const d = new FakeDaemon({ sessions: [session()] });
  await mount(d);
  await answerChanges(d);
  const header = chatHeader("Демон: протокол сессий");
  expect(header.contains(tablist())).toBe(true);
  // At the right end of the row: the last thing in it.
  expect(header.lastElementChild).toBe(tablist());
  expect(tabNames()).toEqual(["Среда", "Изменения", "Терминал", "Холст", "Браузер"]);
  expect(screen.queryByRole("button", { name: "Правая панель" })).toBeNull();
  expect(panel()).toBeNull();
  expect(selected()).toEqual([]);
  expect(within(tablist()).getAllByRole("tab").map((x) => x.tabIndex)).toEqual([0, -1, -1, -1, -1]);
});

test("a click opens the panel on that tab; a click on another switches; a click on the open one closes it", async () => {
  const d = new FakeDaemon({ sessions: [session()] });
  await mount(d);
  await answerChanges(d);
  fireEvent.click(screen.getByRole("tab", { name: "Изменения" }));
  await settle();
  expect(usePanelStore.getState()).toMatchObject({ open: true, tab: "changes" });
  expect(panel()).not.toBeNull();
  expect(selected()).toEqual(["Изменения"]);
  expect(within(tablist()).getAllByRole("tab").map((x) => x.tabIndex)).toEqual([-1, 0, -1, -1, -1]);
  expect(saved.at(-1)).toMatchObject({ rightPanel: { open: true } });

  fireEvent.click(screen.getByRole("tab", { name: "Терминал" }));
  await settle();
  expect(usePanelStore.getState()).toMatchObject({ open: true, tab: "terminal" });
  expect(selected()).toEqual(["Терминал"]);

  fireEvent.click(screen.getByRole("tab", { name: "Терминал" }));
  await settle();
  expect(usePanelStore.getState().open).toBe(false);
  expect(panel()).toBeNull();
  expect(selected()).toEqual([]);
  expect(saved.at(-1)).toMatchObject({ rightPanel: { open: false } });
  // Opened again on another tab, not toggled.
  fireEvent.click(screen.getByRole("tab", { name: "Среда" }));
  await settle();
  expect(usePanelStore.getState()).toMatchObject({ open: true, tab: "env" });
  expect(selected()).toEqual(["Среда"]);
});

test("the shown tab, not the picked one, closes: a chat shows «Среда» though «Терминал» was picked", async () => {
  usePanelStore.setState({ open: true, tab: "terminal" });
  await mount(new FakeDaemon({ sessions: [session({ chat: true, repoRoot: "", cwd: "" })] }));
  expect(tabNames()).toEqual(["Среда", "Холст", "Браузер"]);
  expect(selected()).toEqual(["Среда"]);
  fireEvent.click(screen.getByRole("tab", { name: "Среда" }));
  await settle();
  expect(usePanelStore.getState().open).toBe(false);
});

test("the «Изменения» icon shows with the panel closed: the header loads the changes", async () => {
  const d = new FakeDaemon({ sessions: [session()] });
  await mount(d);
  expect(panel()).toBeNull();
  expect(d.of("changes")).toHaveLength(1);
  expect(tabNames()).toEqual(["Среда", "Терминал", "Холст", "Браузер"]);
  await answerChanges(d);
  expect(tabNames()).toEqual(["Среда", "Изменения", "Терминал", "Холст", "Браузер"]);
  expect(panel()).toBeNull();
});

test("opening the panel loads the changes again: what changed while it was closed shows in «Среда»", async () => {
  const d = new FakeDaemon({ sessions: [session()] });
  await mount(d);
  await answerChanges(d);
  expect(d.of("changes")).toHaveLength(1);
  fireEvent.click(screen.getByRole("tab", { name: "Среда" }));
  await settle();
  expect(d.of("changes")).toHaveLength(2);
  // Back from Settings (they hide the panel): again.
  act(() => useSettingsStore.setState({ open: true }));
  await settle();
  act(() => useSettingsStore.setState({ open: false }));
  await settle();
  expect(d.of("changes")).toHaveLength(4);
});

test("the panel's header has no icons: empty on «Среда», the shells alone on «Терминал»", async () => {
  await mount(new FakeDaemon({ sessions: [session()] }));
  fireEvent.click(screen.getByRole("tab", { name: "Среда" }));
  await settle();
  const header = panel()!.querySelector<HTMLElement>("[data-edge='bottom']")!;
  expect(header).toBeTruthy();
  expect(header.children).toHaveLength(0);
  expect(within(panel()!).queryByRole("tablist")).toBeNull();
  expect(within(panel()!).queryAllByRole("tab")).toEqual([]);
  fireEvent.click(screen.getByRole("tab", { name: "Терминал" }));
  await settle();
  const strip = screen.getByRole("tablist", { name: "Оболочки" });
  expect(header.contains(strip)).toBe(true);
  expect(header.children).toHaveLength(1);
  expect(header.contains(tablist())).toBe(false);
});

test("a new chat and the new session screen have the icons too", async () => {
  useSidebarStore.setState({ mode: "chat" });
  await mount(new FakeDaemon({ sessions: [] }), null);
  expect(tabNames()).toEqual(["Среда", "Браузер"]);
  expect(chatHeader("Новый чат").contains(tablist())).toBe(true);
  fireEvent.click(screen.getByRole("tab", { name: "Среда" }));
  await settle();
  expect(panel()).not.toBeNull();
  expect(selected()).toEqual(["Среда"]);
});

test("a chip: «Чип» after «Остановить», at the end of its header", async () => {
  await mount(new FakeDaemon({ sessions: [session(), session({ id: "c1", parentId: "s1", title: "Чип", status: "running" })] }), "c1");
  const header = chatHeader("Чип");
  expect(header.lastElementChild).toBe(tablist());
  expect(tabNames()).toEqual(["Чип", "Холст", "Браузер"]);
  const stop = within(header).getByRole("button", { name: "Остановить" });
  expect(stop.compareDocumentPosition(tablist()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  fireEvent.click(screen.getByRole("tab", { name: "Чип" }));
  await settle();
  expect(selected()).toEqual(["Чип"]);
});

test("the sidebar collapsed: the icons stay at the end of the header, after the window controls and the title", async () => {
  useSidebarStore.setState({ collapsed: true });
  await mount(new FakeDaemon({ sessions: [session()] }));
  const header = chatHeader("Демон: протокол сессий");
  expect(header.lastElementChild).toBe(tablist());
  expect(within(header).getByRole("button", { name: "Новая сессия" })).toBeTruthy();
  fireEvent.click(screen.getByRole("tab", { name: "Браузер" }));
  await settle();
  expect(selected()).toEqual(["Браузер"]);
});

test("a narrow window: the title cuts with an ellipsis and gives way; the icon row never shrinks", () => {
  const css = (p: string) => readFileSync(new URL(p, import.meta.url), "utf8");
  const rule = (src: string, sel: string) => src.match(new RegExp(`(?:^|\\n)${sel.replace(".", "\\.")} \\{([^}]*)\\}`))![1]!;
  const title = rule(css("../chat/ChatCard.module.css"), ".title");
  expect(title).toContain("min-width: 0");
  expect(title).toContain("text-overflow: ellipsis");
  expect(title).toContain("white-space: nowrap");
  const tabs = rule(css("./RightPanel.module.css"), ".tabs");
  expect(tabs).toContain("flex: none");
});
