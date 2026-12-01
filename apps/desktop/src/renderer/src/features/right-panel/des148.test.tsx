// DES-148: one width of the right panel for all tabs. Resized on «Среда», «Просмотр» keeps it (and back); the format
// before DES-148 (a width per tab) migrates to the largest stored width; a first start is 320 on every tab; the window
// still limits it (`panelMaxWidth`).
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { DaemonProvider } from "@code-gremlin/client/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ConnectedMainWindow } from "@/app/MainWindow";
import { useDaemonStatusStore } from "@/app/daemonStatus";
import { openSession, useOpenSessionStore } from "@/app/openSession";
import { FakeDaemon, session, settle } from "@/features/composer/fakeDaemon.test-util";
import { useSidebarStore } from "@/features/sidebar/sidebarStore";
import { createI18n } from "@/i18n";
import type { AgentApi, DaemonStatus, HtmlPreviewApi, UiPrefs } from "../../../../shared/api";
import { PANEL_WIDTH_KEY, panelActions, storedPanelWidth, usePanelStore } from "./panelStore";

const READY: DaemonStatus = { state: "ready", connection: { url: "ws://127.0.0.1:47011", port: 47011, token: "t", owned: true, pid: 1 } };

let saved: UiPrefs[];

beforeEach(() => {
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1441 });
  vi.stubGlobal("ResizeObserver", undefined);
  saved = [];
  const htmlPreview = {
    stat: vi.fn(async () => ({ ok: false as const, code: "missing" as const })),
    read: vi.fn(async () => ({ ok: false as const, code: "missing" as const })),
    openInBrowser: vi.fn(async () => true),
    reveal: vi.fn(async () => true),
    export: vi.fn(async () => ({ ok: false as const, code: "canceled" as const })),
  } satisfies HtmlPreviewApi;
  window.agent = {
    daemon: async () => READY,
    homeDir: "/Users/me",
    reveal: () => {},
    prefs: { load: async () => ({}), save: (p: UiPrefs) => void saved.push(p) },
    pickFolder: async () => null,
    htmlPreview,
  } as unknown as AgentApi;
  useOpenSessionStore.setState({ openSessionId: null });
  usePanelStore.setState({ open: false, tab: "env", width: undefined, collapsed: [], preview: null });
  useSidebarStore.setState({ collapsed: false });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete window.agent;
  useSidebarStore.setState({ collapsed: false });
});

async function mountWithPreview() {
  const d = new FakeDaemon({ sessions: [session()] });
  useDaemonStatusStore.setState({ status: READY, busy: false, restartFailure: null });
  render(
    <I18nextProvider i18n={createI18n("ru")}>
      <DaemonProvider client={d.client}>
        <ConnectedMainWindow />
      </DaemonProvider>
    </I18nextProvider>,
  );
  await settle();
  await act(async () => openSession("s1"));
  // The panel open on «Просмотр» of an HTML file, the way a click on its card opens it.
  act(() => panelActions.showPreview({ sessionId: "s1", path: "site/index.html" }));
  await settle();
}

const edge = () => screen.getByRole("separator", { name: "Ширина правой панели" });
const width = () => edge().getAttribute("aria-valuenow");
const pick = (name: string) => fireEvent.click(screen.getByRole("tab", { name }));

test("resized on one tab, the other tab has the same width; the one width is remembered", async () => {
  await mountWithPreview();
  // A first start: 320 on every tab, «Просмотр» no wider.
  expect(width()).toBe("320");
  pick("Среда");
  expect(width()).toBe("320");

  // Wider on «Среда»: «Просмотр» shows the same width.
  for (let i = 0; i < 5; i++) fireEvent.keyDown(edge(), { key: "ArrowLeft" });
  expect(width()).toBe("400");
  expect(saved.at(-1)?.rightPanel?.widths).toEqual({ [PANEL_WIDTH_KEY]: 400 });
  pick("Просмотр");
  expect(width()).toBe("400");

  // Narrower on «Просмотр»: «Среда» follows.
  fireEvent.keyDown(edge(), { key: "ArrowRight" });
  expect(width()).toBe("384");
  pick("Среда");
  expect(width()).toBe("384");
  expect(saved.at(-1)?.rightPanel?.widths).toEqual({ [PANEL_WIDTH_KEY]: 384 });
});

test("the old format (a width per tab) migrates to the largest stored width, on every tab", async () => {
  panelActions.load({ open: true, widths: { env: 360, changes: 560, preview: 500 }, collapsed: [] });
  expect(usePanelStore.getState().width).toBe(560);
  await mountWithPreview();
  expect(width()).toBe("560");
  pick("Среда");
  expect(width()).toBe("560");
  // The next save writes the new format only.
  fireEvent.keyDown(edge(), { key: "ArrowRight" });
  expect(saved.at(-1)?.rightPanel?.widths).toEqual({ [PANEL_WIDTH_KEY]: 544 });
});

test("the remembered width: its own key wins over leftovers of the old format; junk is ignored", () => {
  expect(storedPanelWidth({ [PANEL_WIDTH_KEY]: 420, changes: 600 })).toBe(420);
  expect(storedPanelWidth({ env: 330 })).toBe(330);
  expect(storedPanelWidth({ [PANEL_WIDTH_KEY]: Number.NaN, env: 0, terminal: 450 })).toBe(450);
  expect(storedPanelWidth({})).toBeUndefined();
  expect(storedPanelWidth(undefined)).toBeUndefined();
  panelActions.load({ open: true, collapsed: [] });
  expect(usePanelStore.getState().width).toBeUndefined();
});

test("the window still limits the one width, on every tab", async () => {
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1072 });
  usePanelStore.setState({ width: 600 });
  await mountWithPreview();
  // 1072 with the sidebar open: the panel stays at its 280 on both tabs.
  expect(width()).toBe("280");
  expect(edge().getAttribute("aria-valuemax")).toBe("280");
  pick("Среда");
  expect(width()).toBe("280");
  // Collapsed: 1072 - 8 - 520 - 8 - 8 = 528, the same on «Просмотр».
  act(() => useSidebarStore.setState({ collapsed: true }));
  expect(width()).toBe("528");
  pick("Просмотр");
  expect(width()).toBe("528");
  // The remembered width is the user's, not the limit.
  expect(usePanelStore.getState().width).toBe(600);
});
