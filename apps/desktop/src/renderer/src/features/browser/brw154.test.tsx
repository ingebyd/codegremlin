// BRW-154: the «Браузер» tab of the right panel. The tab in the header (in a session and on a chip), the browser's
// tabs («+», «×», a pick), the address bar (an address, a local address on http, a search on SearXNG, nothing without
// it), back, forward, reload and stop, «Открыть в системном браузере», a failed load, and the page's area sent to main
// as the panel resizes, hidden on another tab and under a dialog. «Очистить данные браузера» asks first. Main is a
// fake `window.agent.browser`.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { DaemonProvider } from "@code-gremlin/client/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ConnectedMainWindow } from "@/app/MainWindow";
import { openSession, useOpenSessionStore } from "@/app/openSession";
import { useDaemonStatusStore } from "@/app/daemonStatus";
import { FakeDaemon, session, settle } from "@/features/composer/fakeDaemon.test-util";
import { usePanelStore } from "@/features/right-panel/panelStore";
import { useSidebarStore } from "@/features/sidebar/sidebarStore";
import { createI18n } from "@/i18n";
import { Dialog } from "@/ui";
import type { AgentApi, BrowserApi, BrowserBounds, BrowserState, BrowserTabState, DaemonStatus } from "../../../../shared/api";
import { displayAddress, resolveAddress, searchUrl } from "./address";
import { BrowserDataBlock } from "./BrowserData";
import { BrowserTab, BrowserTabStrip } from "./BrowserTab";
import { resetBrowserStore } from "./store";

const READY: DaemonStatus = { state: "ready", connection: { url: "ws://127.0.0.1:47011", port: 47011, token: "t", owned: true, pid: 1 } };

const tab = (over: Partial<BrowserTabState> = {}): BrowserTabState => ({
  id: "t1",
  url: "https://example.com/",
  title: "Example Domain",
  favicon: null,
  loading: false,
  canGoBack: false,
  canGoForward: false,
  error: null,
  ...over,
});

class FakeBrowser implements BrowserApi {
  current: BrowserState;
  listeners = new Set<(s: BrowserState) => void>();
  calls: [string, ...unknown[]][] = [];
  bounds: (BrowserBounds | null)[] = [];
  clearResult = true;
  constructor(state: BrowserState) {
    this.current = state;
  }
  push(state: BrowserState) {
    this.current = state;
    act(() => this.listeners.forEach((l) => l(state)));
  }
  state = vi.fn(async () => this.current);
  onState = (l: (s: BrowserState) => void) => {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  };
  newTab = (url?: string) => void this.calls.push(["new", url]);
  closeTab = (id: string) => void this.calls.push(["close", id]);
  selectTab = (id: string) => void this.calls.push(["select", id]);
  navigate = (id: string, url: string) => void this.calls.push(["navigate", id, url]);
  back = (id: string) => void this.calls.push(["back", id]);
  forward = (id: string) => void this.calls.push(["forward", id]);
  reload = (id: string) => void this.calls.push(["reload", id]);
  stop = (id: string) => void this.calls.push(["stop", id]);
  openExternal = (id: string) => void this.calls.push(["external", id]);
  setBounds = (b: BrowserBounds | null) => void this.bounds.push(b);
  clearData = vi.fn(async () => this.clearResult);
  act = vi.fn(async () => ({ ok: false as const, error: { code: "failed" as const, message: "not in this test" } }));
  cancel = vi.fn();
}

let browser: FakeBrowser;
/** Where the page's area is in the window (jsdom has no layout). */
let rect = { left: 1100, top: 96, width: 320, height: 700 };

beforeEach(() => {
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1441 });
  vi.stubGlobal("ResizeObserver", undefined);
  // No frame loop in the tests: the area is measured on mount and on window resizes.
  vi.stubGlobal("requestAnimationFrame", undefined);
  rect = { left: 1100, top: 96, width: 320, height: 700 };
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const r = this.dataset.testid === "browser-page" ? rect : { left: 0, top: 0, width: 0, height: 0 };
    return { ...r, x: r.left, y: r.top, right: r.left + r.width, bottom: r.top + r.height, toJSON: () => r } as DOMRect;
  });
  browser = new FakeBrowser({ tabs: [tab()], activeId: "t1" });
  window.agent = {
    daemon: async () => READY,
    homeDir: "/Users/me",
    reveal: () => {},
    prefs: { load: async () => ({}), save: () => {} },
    pickFolder: async () => null,
    browser,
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

async function mountWindow(sessions = [session()]) {
  const d = new FakeDaemon({ sessions });
  useDaemonStatusStore.setState({ status: READY, busy: false, restartFailure: null });
  render(
    <I18nextProvider i18n={createI18n("ru")}>
      <DaemonProvider client={d.client}>
        <ConnectedMainWindow />
      </DaemonProvider>
    </I18nextProvider>,
  );
  await settle();
  await act(async () => openSession(sessions[0]!.id));
  await settle();
}

/** The tab's body with its strip (in the panel's header since BRW-162). */
async function mountTab(searxngUrl: string | null = null, lang: "ru" | "en" = "ru") {
  render(
    <I18nextProvider i18n={createI18n(lang)}>
      <BrowserTabStrip />
      <BrowserTab searxngUrl={searxngUrl} />
    </I18nextProvider>,
  );
  await act(async () => {});
}

const address = () => screen.getByRole("textbox", { name: "Адрес" }) as HTMLInputElement;
const go = (text: string) => {
  fireEvent.change(address(), { target: { value: text } });
  fireEvent.submit(address().closest("form")!);
};

describe("the tab of the panel", () => {
  test("«Браузер» in the header of a session; picked, it asks main for the tabs and shows the open one", async () => {
    await mountWindow();
    expect(browser.state).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("tab", { name: "Браузер" }));
    await settle();
    expect(browser.state).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("tab", { name: "Example Domain" })).toHaveProperty("ariaSelected", "true");
    expect(address().value).toBe("https://example.com");
    // The page's area went to main.
    expect(browser.bounds.at(-1)).toEqual({ x: 1100, y: 96, width: 320, height: 700 });
  });

  test("on a chip too, and the same browser: switching sessions keeps the tab", async () => {
    await mountWindow([session(), session({ id: "c1", parentId: "s1", title: "Чип" })]);
    fireEvent.click(screen.getByRole("tab", { name: "Браузер" }));
    await settle();
    await act(async () => openSession("c1"));
    await settle();
    expect(screen.getByRole("tab", { name: "Браузер" })).toHaveProperty("ariaSelected", "true");
    expect(address().value).toBe("https://example.com");
  });

  test("the area follows the panel: a resize sends the new rectangle, another tab of the panel hides the page", async () => {
    await mountWindow();
    fireEvent.click(screen.getByRole("tab", { name: "Браузер" }));
    await settle();
    // The panel's edge dragged wider: the area moves left and grows.
    rect = { left: 900, top: 96, width: 520, height: 700 };
    act(() => void window.dispatchEvent(new Event("resize")));
    expect(browser.bounds.at(-1)).toEqual({ x: 900, y: 96, width: 520, height: 700 });
    const count = browser.bounds.length;
    // The same rectangle again is not sent again.
    act(() => void window.dispatchEvent(new Event("resize")));
    expect(browser.bounds).toHaveLength(count);
    fireEvent.click(screen.getByRole("tab", { name: "Среда" }));
    expect(browser.bounds.at(-1)).toBeNull();
  });

  test("a dialog over the window hides the page until it closes", async () => {
    const { rerender } = render(
      <I18nextProvider i18n={createI18n("ru")}>
        <BrowserTab />
      </I18nextProvider>,
    );
    await act(async () => {});
    expect(browser.bounds.at(-1)).not.toBeNull();
    rerender(
      <I18nextProvider i18n={createI18n("ru")}>
        <BrowserTab />
        <Dialog title="?" actions={null} onClose={() => {}} />
      </I18nextProvider>,
    );
    expect(browser.bounds.at(-1)).toBeNull();
    rerender(
      <I18nextProvider i18n={createI18n("ru")}>
        <BrowserTab />
      </I18nextProvider>,
    );
    expect(browser.bounds.at(-1)).toEqual({ x: 1100, y: 96, width: 320, height: 700 });
  });
});

describe("tabs and toolbar", () => {
  test("«+», a pick and «×» go to main", async () => {
    browser.current = { tabs: [tab(), tab({ id: "t2", url: "http://localhost:5173/", title: "" })], activeId: "t1" };
    await mountTab();
    fireEvent.click(screen.getByRole("button", { name: "Новая вкладка" }));
    // A tab without a title is named by its host.
    fireEvent.click(screen.getByRole("tab", { name: "localhost:5173" }));
    fireEvent.click(screen.getByRole("button", { name: "Закрыть Example Domain" }));
    expect(browser.calls).toEqual([["new", undefined], ["select", "t2"], ["close", "t1"]]);
  });

  test("back and forward as the history allows, reload turns into stop while loading, the system browser", async () => {
    await mountTab();
    const back = screen.getByRole("button", { name: "Назад" }) as HTMLButtonElement;
    const forward = screen.getByRole("button", { name: "Вперёд" }) as HTMLButtonElement;
    expect([back.disabled, forward.disabled]).toEqual([true, true]);
    browser.push({ tabs: [tab({ canGoBack: true, loading: true })], activeId: "t1" });
    expect(back.disabled).toBe(false);
    expect(screen.getByRole("progressbar", { name: "Загрузка" })).toBeTruthy();
    fireEvent.click(back);
    fireEvent.click(screen.getByRole("button", { name: "Остановить" }));
    browser.push({ tabs: [tab({ canGoBack: true, canGoForward: true })], activeId: "t1" });
    expect(screen.queryByRole("progressbar")).toBeNull();
    fireEvent.click(forward);
    fireEvent.click(screen.getByRole("button", { name: "Обновить" }));
    fireEvent.click(screen.getByRole("button", { name: "Открыть в системном браузере" }));
    expect(browser.calls).toEqual([["back", "t1"], ["stop", "t1"], ["forward", "t1"], ["reload", "t1"], ["external", "t1"]]);
  });

  test("the site icon shows when main sent one", async () => {
    browser.current = { tabs: [tab({ favicon: "data:image/png;base64,AAAA" })], activeId: "t1" };
    await mountTab();
    const icon = within(screen.getByRole("tab", { name: "Example Domain" })).getByRole("presentation", { hidden: true }) as HTMLImageElement;
    expect(icon.getAttribute("src")).toBe("data:image/png;base64,AAAA");
  });

  test("a failed load says why and tries again; an empty tab says to type an address", async () => {
    browser.current = { tabs: [tab({ error: "ERR_NAME_NOT_RESOLVED", url: "https://nope.invalid/" })], activeId: "t1" };
    await mountTab();
    expect(screen.getByRole("alert").textContent).toBe("Страница не открылась: ERR_NAME_NOT_RESOLVED");
    fireEvent.click(screen.getByRole("button", { name: "Повторить" }));
    expect(browser.calls).toEqual([["reload", "t1"]]);
    // «+» made a new empty tab: the bar takes the focus.
    browser.push({ tabs: [tab({ id: "t2", url: "", title: "" })], activeId: "t2" });
    expect(screen.getByText("Введите адрес страницы")).toBeTruthy();
    expect(document.activeElement).toBe(address());
  });

  test("no tabs: the note, and an address opens a new tab", async () => {
    browser.current = { tabs: [], activeId: null };
    await mountTab();
    expect(screen.getByText("Вкладок нет. «+» откроет новую")).toBeTruthy();
    go("example.org");
    expect(browser.calls).toEqual([["new", "https://example.org/"]]);
  });
});

describe("the address bar", () => {
  test("an address loads in the open tab: https by default, http for a local one, a full URL as it is", async () => {
    await mountTab();
    go("github.com/user/repo");
    go("localhost:5173/app");
    go("http://192.168.1.10:8080");
    go("https://example.com/a?b=c#d");
    expect(browser.calls).toEqual([
      ["navigate", "t1", "https://github.com/user/repo"],
      ["navigate", "t1", "http://localhost:5173/app"],
      ["navigate", "t1", "http://192.168.1.10:8080/"],
      ["navigate", "t1", "https://example.com/a?b=c#d"],
    ]);
  });

  test("without SearXNG a search is not sent: the bar says to type an address", async () => {
    await mountTab(null);
    expect(address().placeholder).toBe("Адрес страницы");
    go("how to center a div");
    expect(browser.calls).toEqual([]);
    expect(screen.getByRole("status").textContent).toContain("Поиск не настроен");
    // A file: or javascript: address is never sent either.
    go("file:///etc/passwd");
    go("javascript:alert(1)");
    expect(browser.calls).toEqual([]);
  });

  test("with SearXNG words search there", async () => {
    await mountTab("https://searx.example.org/");
    expect(address().placeholder).toBe("Адрес или поиск");
    go("how to center a div");
    expect(browser.calls).toEqual([["navigate", "t1", "https://searx.example.org/search?q=how+to+center+a+div"]]);
    // Another scheme is not a search: the bar says what it opens.
    go("ftp://example.org/file");
    go("mailto:me@example.org");
    go("data:text/html,<b>x</b>");
    expect(browser.calls).toHaveLength(1);
    expect(screen.getByRole("status").textContent).toBe("Браузер открывает только адреса http и https");
  });

  test("esc puts the address back; a page that moved on shows its new address", async () => {
    await mountTab();
    fireEvent.change(address(), { target: { value: "half-typ" } });
    fireEvent.keyDown(address(), { key: "Escape" });
    expect(address().value).toBe("https://example.com");
    browser.push({ tabs: [tab({ url: "https://example.com/next" })], activeId: "t1" });
    expect(address().value).toBe("https://example.com/next");
  });

  test("in English", async () => {
    await mountTab(null, "en");
    expect(screen.getByRole("tab", { name: "Example Domain" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Open in the system browser" })).toBeTruthy();
    expect((screen.getByRole("textbox", { name: "Address" }) as HTMLInputElement).placeholder).toBe("Page address");
  });

  test("resolveAddress and searchUrl", () => {
    expect(resolveAddress("  ", "https://s.test")).toBeNull();
    expect(resolveAddress("example.com", null)).toBe("https://example.com/");
    expect(resolveAddress("[::1]:3000", null)).toBe("http://[::1]:3000/");
    expect(resolveAddress("my-app.test:8080", null)).toBe("http://my-app.test:8080/");
    expect(resolveAddress("node", null)).toBeNull();
    expect(resolveAddress("ftp://x.test/", "https://s.test")).toBeNull();
    expect(resolveAddress("https://u:p@x.test/", null)).toBeNull();
    expect(resolveAddress("node", "https://s.test/searxng/")).toBe("https://s.test/searxng/search?q=node");
    expect(searchUrl("a&b", "https://s.test?x=1#h")).toBe("https://s.test/search?q=a%26b");
    expect(searchUrl("x", "file:///tmp")).toBeNull();
    expect(displayAddress("https://a.test/")).toBe("https://a.test");
    expect(displayAddress("https://a.test/p/")).toBe("https://a.test/p/");
  });
});

describe("«Очистить данные браузера»", () => {
  async function mountBlock() {
    render(
      <I18nextProvider i18n={createI18n("ru")}>
        <BrowserDataBlock />
      </I18nextProvider>,
    );
    await act(async () => {});
  }

  test("asks first; «Отмена» clears nothing, «Очистить» clears and says so", async () => {
    await mountBlock();
    fireEvent.click(screen.getByRole("button", { name: "Очистить данные браузера" }));
    const dialog = screen.getByRole("dialog", { name: "Очистить данные браузера?" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Отмена" }));
    expect(browser.clearData).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Очистить данные браузера" }));
    await act(async () => fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Очистить" })));
    expect(browser.clearData).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("status").textContent).toBe("Данные браузера очищены");
  });

  test("a failure says so", async () => {
    browser.clearResult = false;
    await mountBlock();
    fireEvent.click(screen.getByRole("button", { name: "Очистить данные браузера" }));
    await act(async () => fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Очистить" })));
    expect(screen.getByRole("alert").textContent).toBe("Не удалось очистить данные браузера");
  });

  test("without the browser (a plain web page) there is no block", async () => {
    delete (window.agent as Partial<AgentApi>).browser;
    await mountBlock();
    expect(screen.queryByRole("button", { name: "Очистить данные браузера" })).toBeNull();
  });
});
