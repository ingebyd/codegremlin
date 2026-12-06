// BRW-160: the right panel's tabs as a row of icons. Each tab an icon button with its name in `aria-label` and a
// tooltip (hover, keyboard focus), the open one pressed; the tabs that appear on a condition (changes, terminal,
// preview, browser, chip) appear as before; ru and en. POLISH-165 (after BRW-162 for the browser): no heading over
// any tab's content, the icon alone names it. POLISH-168: the row is in the chat header (a click on the open tab closes
// the panel, `polish168.test.tsx`).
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
import { resetTerminals } from "@/features/terminal/store";
import { createI18n } from "@/i18n";
import type { AgentApi } from "../../../../shared/api";

const READY = { state: "ready", connection: { url: "ws://x", port: 1, token: "t", owned: true, pid: 1 } } as const;

/** A fake main browser: no tabs, the calls do nothing (the tab opens in BRW-162's tests). */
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

/** A fake main terminal: no shell opens (the tab opens in PANEL-094's and POLISH-165's tests). */
const TERMINAL = {
  open: async () => ({ ok: false, code: "folder_missing", detail: "/x" }),
  write: () => {},
  ack: () => {},
  resize: () => {},
  close: () => {},
  onData: () => () => {},
  onExit: () => () => {},
};

/** `window.agent` with or without the terminal and the browser (both need main). */
function agent({ terminal = true, browser = true } = {}) {
  window.agent = {
    daemon: async () => READY,
    homeDir: "/Users/me",
    reveal: () => {},
    prefs: { load: async () => ({}), save: () => {} },
    pickFolder: async () => null,
    ...(terminal ? { terminal: TERMINAL } : {}),
    ...(browser ? { browser: BROWSER } : {}),
  } as unknown as AgentApi;
}

beforeEach(() => {
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1441 });
  vi.stubGlobal("ResizeObserver", undefined);
  agent();
  useOpenSessionStore.setState({ openSessionId: null });
  usePanelStore.setState({ open: true, tab: "env", width: undefined, collapsed: [], preview: null });
  useChangesStore.setState({ bySession: {} });
});
afterEach(() => {
  cleanup();
  resetTerminals();
  resetBrowserStore();
  vi.unstubAllGlobals();
  delete window.agent;
});

async function mount(d: FakeDaemon, id = "s1", lang: "ru" | "en" = "ru") {
  useDaemonStatusStore.setState({ status: READY, busy: false, restartFailure: null });
  render(
    <I18nextProvider i18n={createI18n(lang)}>
      <DaemonProvider client={d.client}>
        <ConnectedMainWindow />
      </DaemonProvider>
    </I18nextProvider>,
  );
  await settle();
  await act(async () => openSession(id));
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

const tablist = () => screen.getByRole("tablist", { name: /Вкладки правой панели|Right panel tabs/ });
const tabNames = () => within(tablist()).getAllByRole("tab").map((x) => x.getAttribute("aria-label"));
/** The right panel's column (its card and its edge), while it is open. */
const panel = () => screen.getByRole("separator", { name: /Ширина правой панели|Right panel width/ }).parentElement!;
/** Headings in the right panel's card: none on any tab since POLISH-165. */
const panelHeadings = () => within(panel()).queryAllByRole("heading");

test("icons, no text: each tab names itself in aria-label; the open one is selected; no heading", async () => {
  const d = new FakeDaemon({ sessions: [session()] });
  await mount(d);
  await answerChanges(d);
  expect(tabNames()).toEqual(["Среда", "Изменения", "Терминал", "Холст", "Браузер"]);
  for (const tab of within(tablist()).getAllByRole("tab")) {
    expect(tab.textContent).toBe("");
    expect(tab.querySelector("svg")).toBeTruthy();
  }
  expect(screen.getByRole("tab", { name: "Среда" }).getAttribute("aria-selected")).toBe("true");
  expect(screen.getByRole("tab", { name: "Изменения" }).getAttribute("aria-selected")).toBe("false");
  expect(panelHeadings()).toEqual([]);
});

test("a click switches: the tab selected, its content, no heading on either", async () => {
  const d = new FakeDaemon({ sessions: [session()] });
  await mount(d);
  await answerChanges(d);
  fireEvent.click(screen.getByRole("tab", { name: "Изменения" }));
  expect(screen.getByRole("tab", { name: "Изменения" }).getAttribute("aria-selected")).toBe("true");
  expect(screen.getByRole("tab", { name: "Среда" }).getAttribute("aria-selected")).toBe("false");
  expect(panelHeadings()).toEqual([]);
  expect(usePanelStore.getState().tab).toBe("changes");
  fireEvent.click(screen.getByRole("tab", { name: "Среда" }));
  expect(panelHeadings()).toEqual([]);
});

test("the tooltip: the name under the icon on hover, gone on leave and after a click", async () => {
  await mount(new FakeDaemon({ sessions: [session()] }));
  const tab = screen.getByRole("tab", { name: "Терминал" });
  expect(screen.queryByRole("tooltip")).toBeNull();
  fireEvent.pointerEnter(tab);
  expect(screen.getByRole("tooltip").textContent).toBe("Терминал");
  fireEvent.pointerLeave(tab);
  expect(screen.queryByRole("tooltip")).toBeNull();
  fireEvent.pointerEnter(screen.getByRole("tab", { name: "Среда" }));
  fireEvent.click(screen.getByRole("tab", { name: "Среда" }));
  expect(screen.queryByRole("tooltip")).toBeNull();
});

test("conditional tabs as before: no changes, no terminal or browser without main, a chat has «Среда» alone", async () => {
  agent({ terminal: false, browser: false });
  await mount(new FakeDaemon({ sessions: [session()] }));
  expect(tabNames()).toEqual(["Среда", "Холст"]);
  cleanup();
  agent();
  await mount(new FakeDaemon({ sessions: [session({ chat: true, repoRoot: "", cwd: "" })] }));
  expect(tabNames()).toEqual(["Среда", "Холст", "Браузер"]);
});

test("the preview tab when a file of the session is open, and a chip's tabs: «Чип» first, no heading", async () => {
  usePanelStore.setState({ preview: { sessionId: "s1", path: "/Users/me/dev/Code-Gremlin/index.html" } });
  await mount(new FakeDaemon({ sessions: [session()] }));
  expect(tabNames()).toEqual(["Среда", "Терминал", "Просмотр", "Холст", "Браузер"]);
  cleanup();
  usePanelStore.setState({ tab: "env", preview: null });
  await mount(new FakeDaemon({ sessions: [session(), session({ id: "c1", parentId: "s1", title: "Чип" })] }), "c1");
  expect(tabNames()).toEqual(["Чип", "Холст", "Браузер"]);
  expect(screen.getByRole("tab", { name: "Чип" }).getAttribute("aria-selected")).toBe("true");
  expect(panelHeadings()).toEqual([]);
});

test("en: the names and the tooltip in English, no heading", async () => {
  await mount(new FakeDaemon({ sessions: [session()] }), "s1", "en");
  expect(tabNames()).toEqual(["Environment", "Terminal", "Canvas", "Browser"]);
  expect(panelHeadings()).toEqual([]);
  fireEvent.pointerEnter(screen.getByRole("tab", { name: "Browser" }));
  expect(screen.getByRole("tooltip").textContent).toBe("Browser");
});

test("keyboard: only the open tab is in the Tab order, the arrows (Home, End) move the focus, Enter opens", async () => {
  await mount(new FakeDaemon({ sessions: [session()] }));
  const [env, terminal, , browser] = within(tablist()).getAllByRole("tab");
  expect([env, terminal, browser].map((x) => x!.tabIndex)).toEqual([0, -1, -1]);
  env!.focus();
  fireEvent.keyDown(env!, { key: "ArrowRight" });
  expect(document.activeElement).toBe(terminal);
  fireEvent.keyDown(terminal!, { key: "ArrowLeft" });
  fireEvent.keyDown(env!, { key: "ArrowLeft" });
  expect(document.activeElement).toBe(browser);
  fireEvent.keyDown(browser!, { key: "Home" });
  expect(document.activeElement).toBe(env);
  fireEvent.keyDown(env!, { key: "End" });
  expect(document.activeElement).toBe(browser);
  // The arrows move the focus only: «Среда» is still the open tab.
  expect(env!.getAttribute("aria-selected")).toBe("true");
  expect(browser!.getAttribute("aria-selected")).toBe("false");
});

test("one tooltip per row: keyboard focus on one tab, the pointer over another shows only the hovered one's", async () => {
  await mount(new FakeDaemon({ sessions: [session()] }));
  const env = screen.getByRole("tab", { name: "Среда" });
  // jsdom has no keyboard modality: count the focus as keyboard focus.
  const matches = vi.spyOn(Element.prototype, "matches").mockImplementation(function (this: Element, sel: string) {
    return sel === ":focus-visible" ? this === env : false;
  });
  act(() => env.focus());
  matches.mockRestore();
  expect(screen.getByRole("tooltip").textContent).toBe("Среда");
  fireEvent.pointerEnter(screen.getByRole("tab", { name: "Терминал" }));
  expect(screen.getAllByRole("tooltip").map((x) => x.textContent)).toEqual(["Терминал"]);
  fireEvent.pointerLeave(screen.getByRole("tab", { name: "Терминал" }));
  expect(screen.getAllByRole("tooltip").map((x) => x.textContent)).toEqual(["Среда"]);
});

test("BRW-162: no heading over the browser, its icon still named; none on another tab either (POLISH-165)", async () => {
  await mount(new FakeDaemon({ sessions: [session()] }));
  fireEvent.click(screen.getByRole("tab", { name: "Браузер" }));
  await settle();
  expect(screen.getByRole("tab", { name: "Браузер" }).getAttribute("aria-selected")).toBe("true");
  expect(panelHeadings()).toEqual([]);
  fireEvent.pointerEnter(screen.getByRole("tab", { name: "Браузер" }));
  expect(screen.getByRole("tooltip").textContent).toBe("Браузер");
  fireEvent.click(screen.getByRole("tab", { name: "Среда" }));
  expect(panelHeadings()).toEqual([]);
});

test("BRW-162: a chip's browser tab has no heading either", async () => {
  await mount(new FakeDaemon({ sessions: [session(), session({ id: "c1", parentId: "s1", title: "Чип" })] }), "c1");
  fireEvent.click(screen.getByRole("tab", { name: "Браузер" }));
  await settle();
  expect(panelHeadings()).toEqual([]);
  expect(screen.getByRole("tab", { name: "Браузер" }).getAttribute("aria-label")).toBe("Браузер");
});

test("BRW-162: the browser's tabs sit in the header left of the icons while «Браузер» is open, gone on another tab", async () => {
  await mount(new FakeDaemon({ sessions: [session()] }));
  const strip = () => screen.queryByRole("tablist", { name: "Вкладки браузера" });
  expect(strip()).toBeNull();
  fireEvent.click(screen.getByRole("tab", { name: "Браузер" }));
  await settle();
  // In the panel's header (alone there since POLISH-168), not in the tab's body; the icons are in the chat header.
  expect(panel().contains(strip())).toBe(true);
  expect(screen.getByRole("tabpanel").contains(strip())).toBe(false);
  expect(panel().contains(tablist())).toBe(false);
  expect(within(strip()!).getByRole("button", { name: "Новая вкладка" })).toBeTruthy();
  // The address bar comes first in the tab's body.
  expect(screen.getByRole("tabpanel").querySelector("input")?.getAttribute("aria-label")).toBe("Адрес");
  fireEvent.click(screen.getByRole("tab", { name: "Среда" }));
  expect(strip()).toBeNull();
});

test("POLISH-165: no tab of the panel shows a heading; each icon keeps its name in aria-label and tooltip", async () => {
  const d = new FakeDaemon({ sessions: [session(), session({ id: "c1", parentId: "s1", title: "Чип" })] });
  usePanelStore.setState({ preview: { sessionId: "s1", path: "/Users/me/dev/Code-Gremlin/index.html" } });
  await mount(d);
  await answerChanges(d);
  const names = tabNames();
  expect(names).toEqual(["Среда", "Изменения", "Терминал", "Просмотр", "Холст", "Браузер"]);
  // Closed first: a click on the open tab («Среда») would close the panel (POLISH-168).
  act(() => usePanelStore.setState({ open: false }));
  for (const name of names) {
    const tab = screen.getByRole("tab", { name: name! });
    fireEvent.click(tab);
    await settle();
    expect(tab.getAttribute("aria-selected")).toBe("true");
    expect(panelHeadings()).toEqual([]);
    expect(screen.queryByText(name!, { selector: "h1, h2, h3" })).toBeNull();
    fireEvent.pointerEnter(tab);
    expect(screen.getByRole("tooltip").textContent).toBe(name);
    fireEvent.pointerLeave(tab);
  }
  // A chip's tab too.
  await act(async () => openSession("c1"));
  await settle();
  fireEvent.click(screen.getByRole("tab", { name: "Чип" }));
  await settle();
  expect(panelHeadings()).toEqual([]);
});
