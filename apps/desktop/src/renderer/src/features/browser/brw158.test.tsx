// BRW-158: a dev server's address and a drawing in the «Браузер» tab. A `dev_server start` line has a button while its
// server runs: the address opens in a browser tab (a tab already on it is selected and loaded again) and the panel shows
// «Браузер». The HTML preview has «Открыть во встроенном браузере» next to «Открыть в браузере»: main opens the drawing
// in the window's browser and the panel follows. Main is a fake `window.agent`, the daemon a scripted socket.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { I18nextProvider } from "react-i18next";
import { DaemonProvider } from "@code-gremlin/client/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { ChatMessage } from "@code-gremlin/client";
import { ConnectedMainWindow } from "@/app/MainWindow";
import { openSession, useOpenSessionStore } from "@/app/openSession";
import { useDaemonStatusStore } from "@/app/daemonStatus";
import { FakeDaemon, session, settle } from "@/features/composer/fakeDaemon.test-util";
import { HtmlPreviewTab } from "@/features/html-preview/HtmlPreviewTab";
import { usePanelStore } from "@/features/right-panel/panelStore";
import { useSidebarStore } from "@/features/sidebar/sidebarStore";
import { createI18n } from "@/i18n";
import type { AgentApi, BrowserState, DaemonStatus, HtmlPreviewApi } from "../../../../shared/api";
import { resetBrowserStore } from "./store";

const READY: DaemonStatus = { state: "ready", connection: { url: "ws://127.0.0.1:47011", port: 47011, token: "t", owned: true, pid: 1 } };
const ru = createI18n("ru");
const en = createI18n("en");
const wrap = (node: ReactNode, lng = ru) => <I18nextProvider i18n={lng}>{node}</I18nextProvider>;

const URL_ = "http://localhost:5173/";
const EMPTY: BrowserState = { tabs: [], activeId: null };

let browser: {
  state: ReturnType<typeof vi.fn<() => Promise<BrowserState>>>;
  open: ReturnType<typeof vi.fn<(url: string) => void>>;
  newTab: ReturnType<typeof vi.fn<(url?: string) => void>>;
  selectTab: ReturnType<typeof vi.fn<(id: string) => void>>;
  reload: ReturnType<typeof vi.fn<(id: string) => void>>;
};
let preview: HtmlPreviewApi & { openInAppBrowser: ReturnType<typeof vi.fn<(s: string, p: string) => Promise<boolean>>> };

beforeEach(() => {
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1441 });
  vi.stubGlobal("ResizeObserver", undefined);
  vi.stubGlobal("requestAnimationFrame", undefined);
  browser = { state: vi.fn(async () => EMPTY), open: vi.fn(), newTab: vi.fn(), selectTab: vi.fn(), reload: vi.fn() };
  preview = {
    stat: vi.fn(async () => ({ ok: true as const, path: "/p/site/index.html", size: 2048, mtimeMs: 1 })),
    read: vi.fn(async () => ({ ok: true as const, path: "/p/site/index.html", size: 2048, mtimeMs: 1, url: "gremlin-preview://t/" })),
    openInBrowser: vi.fn(async () => true),
    openInAppBrowser: vi.fn(async () => true),
    reveal: vi.fn(async () => true),
    export: vi.fn(async () => ({ ok: false as const, code: "canceled" as const })),
  };
  window.agent = {
    daemon: async () => READY,
    homeDir: "/Users/me",
    reveal: () => {},
    prefs: { load: async () => ({}), save: () => {} },
    pickFolder: async () => null,
    htmlPreview: preview,
    browser: {
      onState: () => () => {},
      closeTab: () => {},
      navigate: () => {},
      back: () => {},
      forward: () => {},
      stop: () => {},
      openExternal: () => {},
      setBounds: () => {},
      clearData: async () => true,
      act: async () => ({ ok: true, result: {} }),
      cancel: () => {},
      ...browser,
    },
  } as unknown as AgentApi;
  resetBrowserStore();
  useOpenSessionStore.setState({ openSessionId: null });
  usePanelStore.setState({ open: true, tab: "env", width: undefined, collapsed: [], preview: null });
  useSidebarStore.setState({ collapsed: false });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete window.agent;
  resetBrowserStore();
});

const START = `Started: dev-1 at ${URL_}\n\`pnpm dev\` in /p\nCheck it in the browser: browser_navigate to ${URL_}, then browser_read and browser_console.`;
const messages: ChatMessage[] = [
  { role: "user", text: "запусти сайт", timestamp: 1 },
  { role: "assistant", text: "", thinking: "", toolCalls: [{ id: "d1", name: "dev_server", args: { action: "start", command: "pnpm dev" } }], timestamp: 2 },
  { role: "toolResult", toolCallId: "d1", toolName: "dev_server", text: START, isError: false, timestamp: 3 } as ChatMessage,
  { role: "assistant", text: "Готово.", thinking: "", toolCalls: [], timestamp: 4 },
];

async function mountWindow(lng = ru) {
  const s = session({ cwd: "/p" });
  const d = new FakeDaemon({ sessions: [s], messages: { [s.id]: messages } });
  useDaemonStatusStore.setState({ status: READY, busy: false, restartFailure: null });
  render(wrap(<DaemonProvider client={d.client}><ConnectedMainWindow /></DaemonProvider>, lng));
  await settle();
  await act(async () => openSession(s.id));
  await settle();
  return { d, id: s.id };
}

const running = (id: string, status: "running" | "exited" = "running", server = "dev-1") => ({ t: "devServers" as const, id, servers: [{ id: server, command: "pnpm dev", cwd: "/p", url: URL_, status, startedAt: 1 }] });

/** The dev server line's button, if any (the step group opened first). */
function openButton(): HTMLButtonElement | null {
  const group = screen.queryByRole("button", { name: /Вызвал 1 инструмент|Called 1 tool/ });
  if (group && group.getAttribute("aria-expanded") !== "true") fireEvent.click(group);
  return document.querySelector<HTMLButtonElement>("[data-dev-server-open]");
}

describe("a dev server's line", () => {
  test("while the server runs: a button opens its address in a new browser tab and the panel on «Браузер»", async () => {
    const { d, id } = await mountWindow();
    expect(openButton()).toBeNull();
    await d.push(running(id));
    await settle();
    const button = openButton()!;
    expect(button.getAttribute("aria-label")).toBe(`Открыть ${URL_} во вкладке «Браузер»`);
    expect(button.title).toBe(`Открыть ${URL_} во вкладке «Браузер»`);
    fireEvent.click(button);
    await settle();
    // Main finds or opens the tab (it knows the tabs; the page's store may not yet).
    expect(browser.open).toHaveBeenCalledWith(URL_);
    expect(browser.newTab).not.toHaveBeenCalled();
    expect(usePanelStore.getState()).toMatchObject({ open: true, tab: "browser" });
  });

  test("a stopped server, or no built-in browser (a plain web page): no button", async () => {
    const { d, id } = await mountWindow();
    await d.push(running(id, "exited"));
    await settle();
    expect(openButton()).toBeNull();
    // Another server took the port since (its id differs): the old line stays without a button.
    await d.push(running(id, "running", "dev-2"));
    await settle();
    expect(openButton()).toBeNull();
    // Another session's server on that address: not this line's either.
    await d.push(running("other", "running", "dev-1"));
    await settle();
    expect(openButton()).toBeNull();
    cleanup();
    delete (window.agent as Partial<AgentApi>).browser;
    const again = await mountWindow();
    await again.d.push(running(again.id));
    await settle();
    expect(openButton()).toBeNull();
  });

  test("en", async () => {
    const { d, id } = await mountWindow(en);
    await d.push(running(id));
    await settle();
    expect(openButton()!.getAttribute("aria-label")).toBe(`Open ${URL_} in the «Browser» tab`);
  });
});

describe("the HTML preview", () => {
  async function mountPreview(lng = ru) {
    const d = new FakeDaemon({ sessions: [session({ id: "s1" })] });
    usePanelStore.setState({ open: true, tab: "preview", preview: null });
    render(wrap(<DaemonProvider client={d.client}><HtmlPreviewTab target={{ sessionId: "s1", path: "site/index.html" }} /></DaemonProvider>, lng));
    await settle();
  }

  test("«Открыть во встроенном браузере» next to «Открыть в браузере»: main opens the drawing, the panel shows «Браузер»", async () => {
    await mountPreview();
    const file = screen.getByRole("group", { name: "Файл" });
    const titles = [...file.querySelectorAll("button")].map((b) => b.title);
    expect(titles.indexOf("Открыть во встроенном браузере")).toBe(titles.indexOf("Открыть в браузере") + 1);
    const button = screen.getByRole("button", { name: "Открыть во встроенном браузере" });
    expect(button).toHaveProperty("disabled", false);
    fireEvent.click(button);
    await settle();
    expect(preview.openInAppBrowser).toHaveBeenCalledWith("s1", "site/index.html");
    expect(usePanelStore.getState().tab).toBe("browser");
  });

  test("main refused the file: the panel stays on the preview", async () => {
    preview.openInAppBrowser.mockResolvedValueOnce(false);
    await mountPreview();
    fireEvent.click(screen.getByRole("button", { name: "Открыть во встроенном браузере" }));
    await settle();
    expect(preview.openInAppBrowser).toHaveBeenCalledTimes(1);
    expect(usePanelStore.getState().tab).toBe("preview");
  });

  test("no built-in browser: the button is there but off; en", async () => {
    delete (window.agent as Partial<AgentApi>).browser;
    await mountPreview(en);
    const button = screen.getByRole("button", { name: "Open in the built-in browser" });
    expect(button).toHaveProperty("disabled", true);
  });
});
