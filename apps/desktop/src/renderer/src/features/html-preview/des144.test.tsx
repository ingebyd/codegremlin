// DES-144: the card of a `write` / `edit` of a `.html` file in the transcript (name, size, the linter's count when the
// result has one; other files and failed calls stay rows), a click opens «Просмотр» in the right panel; the preview
// shows main's snapshot of the file in a frame sandboxed to scripts alone, takes the new text when the file changes, says why it cannot
// show a file (outside the session's folder), switches the width, opens the file in the browser and in Finder; ru, en.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { I18nextProvider } from "react-i18next";
import { DaemonProvider } from "@code-gremlin/client/react";
import type { ChatMessage, ServerMessage, ToolCallState } from "@code-gremlin/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ConnectedMainWindow } from "@/app/MainWindow";
import { openSession, useOpenSessionStore } from "@/app/openSession";
import { useDaemonStatusStore } from "@/app/daemonStatus";
import { FakeDaemon, session, settle } from "@/features/composer/fakeDaemon.test-util";
import { usePanelStore } from "@/features/right-panel/panelStore";
import { useChangesStore } from "@/features/changes/store";
import { lintCount, utf8Length } from "@/features/transcript/model";
import { createI18n } from "@/i18n";
import type { AgentApi, HtmlExportResult, HtmlPreviewApi, HtmlPreviewRead, HtmlPreviewStat } from "../../../../shared/api";
import { HtmlFileCard } from "./HtmlFileCard";
import { HtmlPreviewTab, PREVIEW_POLL_MS, PREVIEW_SANDBOX, PREVIEW_WIDTHS } from "./HtmlPreviewTab";

const ru = createI18n("ru");
const en = createI18n("en");
const wrap = (node: ReactNode, lng = ru) => <I18nextProvider i18n={lng}>{node}</I18nextProvider>;

/** Main serves each read as a new snapshot URL; the fake names it after the text to tell versions apart. */
const snapshotUrl = (html: string) => `gremlin-preview://${encodeURIComponent(html).replace(/%/g, "_").slice(0, 60)}/`;
const frameSrc = () => document.querySelector("iframe")!.getAttribute("src");

/** A fake of main's preview: one file per path, its text and version; `outside` answers as main does. */
function fakePreview(files: Record<string, { html: string; mtimeMs: number }>) {
  const api = {
    stat: vi.fn(async (_s: string, path: string): Promise<HtmlPreviewStat> => {
      if (path.startsWith("../") || path.startsWith("/etc")) return { ok: false, code: "outside" };
      const f = files[path];
      return f ? { ok: true, path: `/Users/me/dev/app/${path}`, size: utf8Length(f.html), mtimeMs: f.mtimeMs } : { ok: false, code: "missing" };
    }),
    read: vi.fn(async (_s: string, path: string): Promise<HtmlPreviewRead> => {
      if (path.startsWith("../") || path.startsWith("/etc")) return { ok: false, code: "outside" };
      const f = files[path];
      return f ? { ok: true, path: `/Users/me/dev/app/${path}`, size: utf8Length(f.html), mtimeMs: f.mtimeMs, url: snapshotUrl(f.html) } : { ok: false, code: "missing" };
    }),
    openInBrowser: vi.fn(async () => true),
    reveal: vi.fn(async () => true),
    export: vi.fn(async (): Promise<HtmlExportResult> => ({ ok: false, code: "canceled" })),
  } satisfies HtmlPreviewApi;
  return api;
}

beforeEach(() => {
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1441 });
  vi.stubGlobal("ResizeObserver", undefined);
  useOpenSessionStore.setState({ openSessionId: null });
  usePanelStore.setState({ open: false, tab: "env", width: undefined, collapsed: [], preview: null });
  useChangesStore.setState({ bySession: {} });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  delete window.agent;
});

describe("the model", () => {
  const state = (over: Partial<ToolCallState>): ToolCallState => ({ key: "k", id: "c", messageIndex: 0, name: "write", args: {}, status: "done", ...over }) as ToolCallState;
  test("the linter's count: `htmlLint.count` of the result; nothing without it", () => {
    expect(lintCount(state({ htmlLint: { count: 4, p0: 1, rules: ["purple-gradient"] } }))).toBe(4);
    expect(lintCount(state({}))).toBeUndefined();
  });
  test("UTF-8 bytes without encoding", () => {
    for (const text of ["", "abc", "Привет", "日本", "😀 a", "\ud800x"]) expect(utf8Length(text)).toBe(new TextEncoder().encode(text).length);
  });
});

describe("the card", () => {
  test("name, size and the linter's count; a click opens «Просмотр» of the file; en", () => {
    window.agent = { htmlPreview: fakePreview({}), prefs: { load: async () => ({}), save: () => {} } } as unknown as AgentApi;
    const { rerender } = render(wrap(<HtmlFileCard op="write" path="site/landing.html" bytes={2048} lint={3} sessionId="s1" />));
    const card = screen.getByRole("button", { name: "Открыть просмотр landing.html" });
    expect(card.textContent).toBe("Созданlanding.html2 КБ3 недочёта");
    expect(card.title).toBe("site/landing.html");
    fireEvent.click(card);
    expect(usePanelStore.getState()).toMatchObject({ open: true, tab: "preview", preview: { sessionId: "s1", path: "site/landing.html" } });
    expect(card.dataset.active).toBe("true");
    rerender(wrap(<HtmlFileCard op="edit" path="a.html" bytes={10} lint={0} sessionId="s1" />, en));
    expect(screen.getByRole("button", { name: "Open preview of a.html" }).textContent).toBe("Editeda.html10 B");
  });

  test("an edit's size comes from main", async () => {
    const api = fakePreview({ "page.html": { html: "<p>12345</p>", mtimeMs: 1 } });
    window.agent = { htmlPreview: api } as unknown as AgentApi;
    render(wrap(<HtmlFileCard op="edit" path="page.html" sessionId="s1" />));
    await settle();
    expect(api.stat).toHaveBeenCalledWith("s1", "page.html");
    expect(screen.getByRole("button", { name: "Открыть просмотр page.html" }).textContent).toBe("Изменёнpage.html12 Б");
  });
});

describe("in the window", () => {
  const call = (id: string, name: string, args: Record<string, unknown>): ChatMessage => ({ role: "assistant", text: "", thinking: "", toolCalls: [{ id, name, args }], timestamp: 2 });
  const result = (id: string, name: string, isError = false): ChatMessage =>
    ({ role: "toolResult", toolCallId: id, toolName: name, text: isError ? "failed" : "ok", isError, timestamp: 3 }) as ChatMessage;
  const messages: ChatMessage[] = [
    { role: "user", text: "нарисуй лендинг", timestamp: 1 },
    call("w1", "write", { path: "landing.html", content: "<h1>Привет</h1>" }),
    { ...result("w1", "write"), htmlLint: { count: 1, p0: 1, rules: ["purple-gradient"] } } as ChatMessage,
    call("w2", "write", { path: "src/app.ts", content: "x" }),
    result("w2", "write"),
    call("w3", "write", { path: "broken.html", content: "x" }),
    result("w3", "write", true),
    { role: "assistant", text: "Готово.", thinking: "", toolCalls: [], timestamp: 4 },
  ];

  async function mountWindow(messages: ChatMessage[], api: HtmlPreviewApi, sessions = [session({ id: "s1" })]) {
    window.agent = {
      daemon: async () => ({ state: "ready", connection: { url: "ws://x", port: 1, token: "t", owned: true, pid: 1 } }),
      homeDir: "/Users/me",
      reveal: () => {},
      prefs: { load: async () => ({}), save: () => {} },
      pickFolder: async () => null,
      htmlPreview: api,
    } as unknown as AgentApi;
    const d = new FakeDaemon({ sessions, messages: { s1: messages } });
    useDaemonStatusStore.setState({ status: { state: "ready", connection: { url: "ws://x", port: 1, token: "t", owned: true, pid: 1 } }, busy: false, restartFailure: null });
    render(wrap(<DaemonProvider client={d.client}><ConnectedMainWindow /></DaemonProvider>));
    await settle();
    await act(async () => openSession("s1"));
    await settle();
    return d;
  }

  test("`design_show` of the open session opens «Просмотр» of the file, again after the user closed the panel; another session's does not", async () => {
    const path = "/Users/me/dev/app/landing.html";
    const api = fakePreview({ [path]: { html: "<h1>hi</h1>", mtimeMs: 1 } });
    const d = await mountWindow([{ role: "user", text: "нарисуй", timestamp: 1 }], api);
    expect(screen.queryByRole("tab", { name: "Просмотр" })).toBeNull();
    await d.push({ t: "designShow", id: "s1", path } as ServerMessage);
    await settle();
    expect(usePanelStore.getState()).toMatchObject({ open: true, tab: "preview", preview: { sessionId: "s1", path } });
    expect(screen.getByRole("tab", { name: "Просмотр" }).getAttribute("aria-selected")).toBe("true");
    expect(api.read).toHaveBeenCalledWith("s1", path);
    expect(frameSrc()).toBe(snapshotUrl("<h1>hi</h1>"));
    // The user closes the panel; the next ask opens it again.
    act(() => usePanelStore.setState({ open: false }));
    await d.push({ t: "designShow", id: "s1", path } as ServerMessage);
    await settle();
    expect(usePanelStore.getState().open).toBe(true);
    // Another session's ask leaves the panel as it is.
    act(() => usePanelStore.setState({ open: false, tab: "env", preview: null }));
    await d.push({ t: "designShow", id: "s2", path: "/x/other.html" } as ServerMessage);
    await settle();
    expect(usePanelStore.getState()).toMatchObject({ open: false, preview: null });
  });

  test("a chat's `design_write` shows as the card of its file, with the linter's count of its result", async () => {
    const api = fakePreview({ "poster.html": { html: "<svg></svg>", mtimeMs: 1 } });
    await mountWindow(
      [
        { role: "user", text: "нарисуй постер", timestamp: 1 },
        call("d1", "design_write", { name: "poster", html: "<svg></svg>" }),
        { ...result("d1", "design_write"), text: "Wrote /h/designs/s1/poster.html (11 bytes).", htmlLint: { count: 2, p0: 1, rules: ["purple-gradient", "emoji-icon"] } } as ChatMessage,
        // DES-150: an overwrite says so; a result of another shape is the neutral «Сохранён».
        call("d2", "design_write", { name: "landing", html: "<p>x</p>" }),
        { ...result("d2", "design_write"), text: "Overwrote /h/designs/s1/landing.html (8 bytes)." } as ChatMessage,
        call("d3", "design_write", { name: "card", html: "<p>y</p>" }),
        result("d3", "design_write"),
      ],
      api,
      [session({ id: "s1", chat: true })],
    );
    expect(screen.getByRole("button", { name: "Открыть просмотр landing.html" }).textContent).toBe("Перезаписанlanding.html8 Б");
    expect(screen.getByRole("button", { name: "Открыть просмотр card.html" }).textContent).toBe("Сохранёнcard.html8 Б");
    const card = screen.getByRole("button", { name: "Открыть просмотр poster.html" });
    expect(card.textContent).toBe("Созданposter.html11 Б2 недочёта");
    await act(async () => fireEvent.click(card));
    await settle();
    expect(api.read).toHaveBeenCalledWith("s1", "poster.html");
  });

  test("point edits of a drawing (CNV-170) show as the «Изменён» card of their file; a failed one stays a tool row", async () => {
    const api = fakePreview({ "poster.html": { html: "<svg></svg>", mtimeMs: 1 }, "card.html": { html: "<p>y</p>", mtimeMs: 1 } });
    await mountWindow(
      [
        { role: "user", text: "поправь", timestamp: 1 },
        call("e1", "design_edit", { file: "poster", selector: "h1", text: "Hi" }),
        { ...result("e1", "design_edit"), htmlLint: { count: 1, p0: 0, rules: ["emoji-icon"] } } as ChatMessage,
        call("e2", "design_insert", { file: "card.html", selector: "p", position: "after", html: "<p>z</p>" }),
        result("e2", "design_insert"),
        call("e3", "design_remove", { file: "gone.html", selector: "p" }),
        { ...result("e3", "design_remove"), isError: true, text: "design_remove: no such file" } as ChatMessage,
      ],
      api,
      [session({ id: "s1", chat: true })],
    );
    const poster = screen.getByRole("button", { name: "Открыть просмотр poster.html" });
    expect(poster.textContent).toBe("Изменёнposter.html11 Б1 недочёт");
    expect(screen.getByRole("button", { name: "Открыть просмотр card.html" }).textContent).toBe("Изменёнcard.html8 Б");
    expect(screen.queryByRole("button", { name: "Открыть просмотр gone.html" })).toBeNull();
    await act(async () => fireEvent.click(poster));
    await settle();
    expect(api.read).toHaveBeenCalledWith("s1", "poster.html");
  });

  test("a card for the written page only; a click opens «Просмотр» with the page in the sandboxed frame", async () => {
    const api = fakePreview({ "landing.html": { html: "<h1>Привет</h1><script>document.title='x'</script>", mtimeMs: 1 } });
    window.agent = {
      daemon: async () => ({ state: "ready", connection: { url: "ws://x", port: 1, token: "t", owned: true, pid: 1 } }),
      homeDir: "/Users/me",
      reveal: () => {},
      prefs: { load: async () => ({}), save: () => {} },
      pickFolder: async () => null,
      htmlPreview: api,
    } as unknown as AgentApi;
    const d = new FakeDaemon({ sessions: [session({ id: "s1" })], messages: { s1: messages } });
    useDaemonStatusStore.setState({ status: { state: "ready", connection: { url: "ws://x", port: 1, token: "t", owned: true, pid: 1 } }, busy: false, restartFailure: null });
    render(wrap(<DaemonProvider client={d.client}><ConnectedMainWindow /></DaemonProvider>));
    await settle();
    await act(async () => openSession("s1"));
    await settle();
    const cards = document.querySelectorAll("[data-html-file]");
    expect(cards).toHaveLength(1);
    const card = screen.getByRole("button", { name: "Открыть просмотр landing.html" });
    // «Привет» is 12 bytes in UTF-8, the tags 9.
    // The linter's count from the result's `htmlLint` (DES-143).
    expect(card.textContent).toBe("Созданlanding.html21 Б1 недочёт");
    // The other file and the failed write stay rows (in the turn's folded steps).
    const steps = screen.getByRole("button", { name: /Изменил 2 файла/ });
    fireEvent.click(steps);
    expect(screen.getByText("src/app.ts")).toBeTruthy();
    expect(screen.getByText("broken.html")).toBeTruthy();
    await act(async () => fireEvent.click(card));
    await settle();
    expect(screen.getByRole("tab", { name: "Просмотр" }).getAttribute("aria-selected")).toBe("true");
    expect(api.read).toHaveBeenCalledWith("s1", "landing.html");
    const frame = document.querySelector("iframe")!;
    expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
    expect(frame.getAttribute("src")).toBe(snapshotUrl("<h1>Привет</h1><script>document.title='x'</script>"));
    expect(frame.getAttribute("srcdoc")).toBeNull();
    // «×» goes back to «Среда»; the tab is gone.
    fireEvent.click(screen.getByRole("button", { name: "Закрыть просмотр" }));
    expect(screen.queryByRole("tab", { name: "Просмотр" })).toBeNull();
    expect(document.querySelector("iframe")).toBeNull();
  });
});

describe("the preview", () => {
  test("the frame: scripts only, no same origin, no top navigation, popups, forms or modals", async () => {
    window.agent = { htmlPreview: fakePreview({ "a.html": { html: "<p>a</p>", mtimeMs: 1 } }) } as unknown as AgentApi;
    render(wrap(<HtmlPreviewTab target={{ sessionId: "s1", path: "a.html" }} />));
    await settle();
    const frame = screen.getByTitle("Просмотр a.html");
    expect(PREVIEW_SANDBOX).toBe("allow-scripts");
    const tokens = frame.getAttribute("sandbox")!.split(/\s+/);
    expect(tokens).toEqual(["allow-scripts"]);
    for (const banned of ["allow-same-origin", "allow-top-navigation", "allow-popups", "allow-forms", "allow-modals"]) expect(tokens).not.toContain(banned);
    expect(frame.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(frame.getAttribute("allow")).toBe("");
    // Never a URL of the file, never `srcdoc` (it would take the app page's policy): main's snapshot.
    expect(frame.getAttribute("src")).toBe(snapshotUrl("<p>a</p>"));
    expect(frame.getAttribute("src")!.startsWith("gremlin-preview://")).toBe(true);
    expect(frame.getAttribute("srcdoc")).toBeNull();
  });

  test("the frame takes the new text when the file changes, and says so when it goes", async () => {
    vi.useFakeTimers();
    const files = { "deck.html": { html: "<section>1</section>", mtimeMs: 1 } };
    const api = fakePreview(files);
    window.agent = { htmlPreview: api } as unknown as AgentApi;
    render(wrap(<HtmlPreviewTab target={{ sessionId: "s1", path: "deck.html" }} />));
    await act(async () => vi.advanceTimersByTimeAsync(0));
    expect(frameSrc()).toBe(snapshotUrl("<section>1</section>"));
    expect(api.read).toHaveBeenCalledTimes(1);
    // Unchanged: checked, not read again.
    await act(async () => vi.advanceTimersByTimeAsync(PREVIEW_POLL_MS));
    expect(api.stat).toHaveBeenCalled();
    expect(api.read).toHaveBeenCalledTimes(1);
    files["deck.html"] = { html: "<section>2</section>", mtimeMs: 2 };
    await act(async () => vi.advanceTimersByTimeAsync(PREVIEW_POLL_MS));
    expect(api.read).toHaveBeenCalledTimes(2);
    expect(frameSrc()).toBe(snapshotUrl("<section>2</section>"));
    delete (files as Record<string, unknown>)["deck.html"];
    await act(async () => vi.advanceTimersByTimeAsync(PREVIEW_POLL_MS));
    expect(document.querySelector("iframe")).toBeNull();
    expect(screen.getByRole("alert").textContent).toBe("Файл не найден");
    // Still missing: checked, not read again; back: read and shown.
    const reads = api.read.mock.calls.length;
    await act(async () => vi.advanceTimersByTimeAsync(PREVIEW_POLL_MS));
    expect(api.read).toHaveBeenCalledTimes(reads);
    files["deck.html"] = { html: "<section>3</section>", mtimeMs: 3 };
    await act(async () => vi.advanceTimersByTimeAsync(PREVIEW_POLL_MS));
    expect(frameSrc()).toBe(snapshotUrl("<section>3</section>"));
  });

  test("a check of the old file still under way when another file opens never reads the old one", async () => {
    vi.useFakeTimers();
    const files = { "a.html": { html: "<p>a</p>", mtimeMs: 1 }, "b.html": { html: "<p>b</p>", mtimeMs: 1 } };
    const api = fakePreview(files);
    let release: (v: HtmlPreviewStat) => void = () => {};
    window.agent = { htmlPreview: api } as unknown as AgentApi;
    const { rerender } = render(wrap(<HtmlPreviewTab target={{ sessionId: "s1", path: "a.html" }} />));
    await act(async () => vi.advanceTimersByTimeAsync(0));
    // A's next check hangs until the switch.
    api.stat.mockImplementationOnce(() => new Promise<HtmlPreviewStat>((r) => (release = r)));
    await act(async () => vi.advanceTimersByTimeAsync(PREVIEW_POLL_MS));
    rerender(wrap(<HtmlPreviewTab target={{ sessionId: "s1", path: "b.html" }} />));
    await act(async () => vi.advanceTimersByTimeAsync(0));
    expect(frameSrc()).toBe(snapshotUrl("<p>b</p>"));
    // A changed meanwhile; its late answer comes now.
    await act(async () => release({ ok: true, path: "/Users/me/dev/app/a.html", size: 99, mtimeMs: 2 }));
    await act(async () => vi.advanceTimersByTimeAsync(0));
    expect(api.read.mock.calls.filter(([, p]) => p === "a.html")).toHaveLength(1);
    expect(frameSrc()).toBe(snapshotUrl("<p>b</p>"));
  });

  test("a path outside the session's folder is refused in words, never shown", async () => {
    const api = fakePreview({});
    window.agent = { htmlPreview: api } as unknown as AgentApi;
    const { rerender } = render(wrap(<HtmlPreviewTab target={{ sessionId: "s1", path: "../other/secret.html" }} />));
    await settle();
    expect(document.querySelector("iframe")).toBeNull();
    expect(screen.getByRole("alert").textContent).toBe("Файл вне рабочей папки сессии: просмотр показывает только её файлы");
    rerender(wrap(<HtmlPreviewTab target={{ sessionId: "s1", path: "/etc/x.html" }} />, en));
    await settle();
    expect(screen.getByRole("alert").textContent).toBe("The file is outside the session's working folder: the preview shows only its files");
  });

  test("without main (a plain browser) it says it works in the app only", async () => {
    render(wrap(<HtmlPreviewTab target={{ sessionId: "s1", path: "a.html" }} />));
    await settle();
    expect(screen.getByRole("alert").textContent).toBe("Просмотр работает только в приложении");
  });

  test("the width switch, «Открыть в браузере», «Показать в Finder», «Обновить»", async () => {
    const api = fakePreview({ "a.html": { html: "<p>a</p>", mtimeMs: 1 } });
    window.agent = { htmlPreview: api } as unknown as AgentApi;
    render(wrap(<HtmlPreviewTab target={{ sessionId: "s1", path: "a.html" }} />));
    await settle();
    const widths = within(screen.getByRole("radiogroup", { name: "Ширина" }));
    // Icons (phone, tablet, monitor), the words as the accessible names and tooltips; no text in the buttons.
    const radios = widths.getAllByRole("radio");
    expect(radios.map((r) => r.getAttribute("aria-label"))).toEqual(["Телефон", "Планшет", "Десктоп"]);
    expect(radios.map((r) => r.getAttribute("title"))).toEqual(["Телефон", "Планшет", "Десктоп"]);
    expect(radios.map((r) => r.textContent)).toEqual(["", "", ""]);
    expect(radios.every((r) => r.querySelector("svg"))).toBe(true);
    expect(radios.map((r) => r.getAttribute("aria-checked"))).toEqual(["false", "false", "true"]);
    const sheet = () => document.querySelector<HTMLElement>("[data-width]")!;
    expect(sheet().dataset.width).toBe(String(PREVIEW_WIDTHS.desktop));
    fireEvent.click(widths.getByRole("radio", { name: "Телефон" }));
    expect(widths.getByRole("radio", { name: "Телефон" }).getAttribute("aria-checked")).toBe("true");
    expect(sheet().dataset.width).toBe(String(PREVIEW_WIDTHS.phone));
    fireEvent.click(screen.getByRole("button", { name: "Открыть в браузере" }));
    expect(api.openInBrowser).toHaveBeenCalledWith("s1", "a.html");
    fireEvent.click(screen.getByRole("button", { name: "Показать в Finder" }));
    expect(api.reveal).toHaveBeenCalledWith("s1", "a.html");
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Обновить" })));
    expect(api.read).toHaveBeenCalledTimes(2);
  });

  test("the frame takes the focus once it loads after an open, so the arrows turn a deck's slides", async () => {
    window.agent = { htmlPreview: fakePreview({ "deck.html": { html: "<section>1</section>", mtimeMs: 1 } }) } as unknown as AgentApi;
    render(wrap(<HtmlPreviewTab target={{ sessionId: "s1", path: "deck.html" }} />));
    await settle();
    const frame = document.querySelector("iframe")!;
    fireEvent.load(frame);
    expect(document.activeElement).toBe(frame);
  });
});
