// BRW-157: the window runs the agent's browser actions. It says `browser.host` to the daemon, runs a forwarded action
// with `window.agent.browser.act` and answers with its result; a navigation of the open session opens «Браузер».
// The agent's browser calls are quiet lines in the transcript that open the tab; permission cards say why typing
// asks. Main is a fake `window.agent.browser`, the daemon a scripted socket behind the real client.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { I18nextProvider } from "react-i18next";
import { DaemonProvider } from "@code-gremlin/client/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { ChatMessage, PermissionRequest } from "@code-gremlin/client";
import { ConnectedMainWindow } from "@/app/MainWindow";
import { openSession, useOpenSessionStore } from "@/app/openSession";
import { useDaemonStatusStore } from "@/app/daemonStatus";
import { FakeDaemon, session, settle } from "@/features/composer/fakeDaemon.test-util";
import { PermissionCard } from "@/features/permissions/PermissionCard";
import { usePanelStore } from "@/features/right-panel/panelStore";
import { useSidebarStore } from "@/features/sidebar/sidebarStore";
import { createI18n } from "@/i18n";
import type { AgentApi, BrowserActionRequest, BrowserActionResult, BrowserState, DaemonStatus } from "../../../../shared/api";
import { resetBrowserStore } from "./store";

const READY: DaemonStatus = { state: "ready", connection: { url: "ws://127.0.0.1:47011", port: 47011, token: "t", owned: true, pid: 1 } };
const ru = createI18n("ru");
const en = createI18n("en");
const wrap = (node: ReactNode, lng = ru) => <I18nextProvider i18n={lng}>{node}</I18nextProvider>;

const STATE: BrowserState = {
  tabs: [{ id: "t1", url: "http://localhost:5173/", title: "App", favicon: null, loading: false, canGoBack: false, canGoForward: false, error: null }],
  activeId: "t1",
};

let cancel$: ReturnType<typeof vi.fn<(id: string) => void>>;
let act$: ReturnType<typeof vi.fn<(r: BrowserActionRequest) => Promise<BrowserActionResult>>>;

beforeEach(() => {
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1441 });
  vi.stubGlobal("ResizeObserver", undefined);
  vi.stubGlobal("requestAnimationFrame", undefined);
  cancel$ = vi.fn();
  act$ = vi.fn(async (r: BrowserActionRequest): Promise<BrowserActionResult> => ({ ok: true, result: { tabId: "t1", url: String(r.args?.url ?? ""), title: "App", status: 200, loading: false } }));
  const browser = {
    state: vi.fn(async () => STATE),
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
    act: act$,
    cancel: cancel$,
  };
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

const call = (id: string, name: string, args: Record<string, unknown>): ChatMessage => ({ role: "assistant", text: "", thinking: "", toolCalls: [{ id, name, args }], timestamp: 2 });
const result = (id: string, name: string, extra: Partial<ChatMessage>, isError = false): ChatMessage =>
  ({ role: "toolResult", toolCallId: id, toolName: name, text: isError ? `${name} failed (no_window): no window` : "ok", isError, timestamp: 3, ...extra }) as ChatMessage;

async function mountWindow(opts: { messages?: ChatMessage[]; protocolVersion?: number; sessions?: ReturnType<typeof session>[] } = {}) {
  const sessions = opts.sessions ?? [session()];
  const d = new FakeDaemon({ sessions, ...(opts.messages ? { messages: { [sessions[0]!.id]: opts.messages } } : {}), ...(opts.protocolVersion ? { protocolVersion: opts.protocolVersion } : {}) });
  useDaemonStatusStore.setState({ status: READY, busy: false, restartFailure: null });
  render(wrap(<DaemonProvider client={d.client}><ConnectedMainWindow /></DaemonProvider>));
  await settle();
  await act(async () => openSession(sessions[0]!.id));
  await settle();
  return d;
}

describe("the window runs the daemon's actions", () => {
  test("it says browser.host; a navigation of the open session runs in main, opens «Браузер» and is answered", async () => {
    const d = await mountWindow();
    expect(d.of("browser.host")).toEqual([{ t: "browser.host", on: true }]);
    await d.push({ t: "browserAction", id: "s1", requestId: "r1", request: { action: "navigate", args: { url: "http://localhost:5173/" } } });
    await settle();
    expect(act$).toHaveBeenCalledWith({ id: "r1", action: "navigate", args: { url: "http://localhost:5173/" } });
    // The daemon gives up on an action: the window drops it by its id.
    await d.push({ t: "browserCancel", requestId: "r1" });
    expect(cancel$).toHaveBeenCalledWith("r1");
    expect(d.of("browser.result")).toEqual([{ t: "browser.result", requestId: "r1", result: { ok: true, result: { tabId: "t1", url: "http://localhost:5173/", title: "App", status: 200, loading: false } } }]);
    expect(usePanelStore.getState()).toMatchObject({ open: true, tab: "browser" });
    expect(screen.getByRole("tab", { name: "Браузер" })).toHaveProperty("ariaSelected", "true");
  });

  test("another session's navigation and a read run without taking the panel; main's refusal goes back as it is", async () => {
    const d = await mountWindow({ sessions: [session(), session({ id: "s2", title: "Другая" })] });
    act$.mockResolvedValueOnce({ ok: false, error: { code: "sensitive_field", message: "password field" } });
    await d.push({ t: "browserAction", id: "s1", requestId: "r1", request: { action: "type", args: { ref: "ref_1", text: "x" } } });
    await d.push({ t: "browserAction", id: "s2", requestId: "r2", request: { action: "navigate", args: { url: "https://example.com/" } } });
    await settle();
    expect(d.of("browser.result").map((m) => [m.requestId, m.result.ok])).toEqual([["r1", false], ["r2", true]]);
    expect(d.of("browser.result")[0]!.result).toEqual({ ok: false, error: { code: "sensitive_field", message: "password field" } });
    expect(usePanelStore.getState().tab).toBe("env");
  });

  test("a daemon before protocol 37 hears nothing of the browser", async () => {
    const d = await mountWindow({ protocolVersion: 36 });
    expect(d.of("browser.host")).toEqual([]);
  });
});

describe("in the transcript", () => {
  const messages: ChatMessage[] = [
    { role: "user", text: "открой мой сайт", timestamp: 1 },
    call("n1", "browser_navigate", { url: "http://localhost:5173/" }),
    result("n1", "browser_navigate", { browser: { action: "navigate", tabId: "t1", url: "http://localhost:5173/", domain: "localhost", title: "App <b>" } }),
    call("c1", "browser_click", { ref: "ref_7" }),
    result("c1", "browser_click", { browser: { action: "click", tabId: "t1", url: "http://localhost:5173/", domain: "localhost", title: "App <b>" } }),
    call("f1", "browser_navigate", { url: "https://down.example/" }),
    result("f1", "browser_navigate", {}, true),
    { role: "assistant", text: "Готово.", thinking: "", toolCalls: [], timestamp: 4 },
  ];

  test("a done call is a line with what it did and the page; a click opens «Браузер»; a failed call stays a row with its URL", async () => {
    await mountWindow({ messages });
    const lines = [...document.querySelectorAll<HTMLElement>("[data-browser-call]")];
    expect(lines.map((l) => l.textContent)).toEqual(["ОткрылlocalhostApp <b>", "Нажалref_7localhostApp <b>"]);
    const open = lines[0]!.querySelector("button")!;
    expect(open.getAttribute("aria-label")).toBe("Открыть вкладку «Браузер»");
    expect(open.title).toBe("http://localhost:5173/\nApp <b>");
    fireEvent.click(open);
    await settle();
    expect(usePanelStore.getState()).toMatchObject({ open: true, tab: "browser" });
    fireEvent.click(screen.getByRole("button", { name: /Вызвал 1 инструмент/ }));
    expect(screen.getByText("https://down.example/")).toBeTruthy();
  });

  test("en", async () => {
    await act(async () => void (await ru.changeLanguage("en")));
    try {
      await mountWindow({ messages });
      expect(document.querySelector("[data-browser-call]")!.textContent).toBe("OpenedlocalhostApp <b>");
    } finally {
      await act(async () => void (await ru.changeLanguage("ru")));
    }
  });
});

describe("permission cards", () => {
  const base = { id: "r1", toolCallId: "c1", project: "/p", at: 1 } as const;
  test("typing shows the text and the submit, and says why it asks; a click in Ask mode says so; en", () => {
    const typing: PermissionRequest = { ...base, tool: "browser_type", args: { ref: "ref_1", text: "kittens", submit: true }, dangerous: false, reasons: [{ code: "browser_input", params: { tool: "browser_type", ref: "ref_1" } }] };
    const { rerender } = render(wrap(<PermissionCard request={typing} />));
    const card = screen.getByRole("group", { name: "Запрос разрешения: browser_type" });
    // The card shows where the text goes, that it sends the form, and the text itself.
    const line = within(card).getByRole("button", { name: /ref_1 \+ Enter/ });
    expect(line.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(line);
    expect(card.textContent).toContain("kittens");
    expect(card.querySelector("[data-permission-why]")!.textContent).toBe(
      "Агент введёт текст на странице или нажмёт клавиши, которые могут отправить форму. Пароли и платёжные данные он не вводит никогда",
    );
    const click: PermissionRequest = { ...base, tool: "browser_click", args: { ref: "ref_2" }, dangerous: false, reasons: [{ code: "ask_mode", params: { tool: "browser_click" } }] };
    rerender(wrap(<PermissionCard request={click} />));
    expect(screen.getByRole("group").querySelector("[data-permission-why]")!.textContent).toBe("Режим Запрос: действия в браузере спрашивают");
    const keys: PermissionRequest = { ...base, tool: "browser_key", args: { keys: "Backspace", repeat: 50 }, dangerous: false, reasons: [{ code: "browser_input", params: { tool: "browser_key", keys: "Backspace" } }] };
    rerender(wrap(<PermissionCard request={keys} />));
    expect(screen.getByRole("group").textContent).toContain("Backspace ×50");
    const unresolved: PermissionRequest = { ...base, tool: "browser_navigate", args: { url: "http://nowhere.test/" }, dangerous: false, reasons: [{ code: "web_unresolved", params: { url: "http://nowhere.test/", host: "nowhere.test" } }] };
    rerender(wrap(<PermissionCard request={unresolved} />));
    expect(screen.getByRole("group").querySelector("[data-permission-why]")!.textContent).toBe("Не удалось узнать, куда ведёт nowhere.test: адрес может оказаться на этом Mac или в вашей сети");
    const nav: PermissionRequest = { ...base, tool: "browser_navigate", args: { url: "https://evil.example/?q=1" }, dangerous: false, reasons: [{ code: "web_url_unknown", params: { url: "https://evil.example/?q=1" } }] };
    rerender(wrap(<PermissionCard request={nav} />, en));
    const navCard = screen.getByRole("group");
    expect(navCard.textContent).toContain("https://evil.example/?q=1");
    expect(navCard.querySelector("[data-permission-why]")!.textContent).toMatch(/^The URL is not from search results or your messages/);
  });

  test("an action bound to a page names that page on the card (BRW-164)", () => {
    const keys: PermissionRequest = { ...base, tool: "browser_key", args: { keys: "Enter" }, dangerous: false, reasons: [{ code: "browser_input", params: { tool: "browser_key", keys: "Enter" } }], browserPage: "https://shop.example/cart?a=1&b=2" };
    render(wrap(<PermissionCard request={keys} />));
    const why = screen.getByRole("group").querySelector("[data-permission-why]")!;
    expect([...why.children].map((c) => c.textContent)).toEqual([
      "Агент введёт текст на странице или нажмёт клавиши, которые могут отправить форму. Пароли и платёжные данные он не вводит никогда",
      "Страница: https://shop.example/cart?a=1&b=2",
    ]);
  });
});
