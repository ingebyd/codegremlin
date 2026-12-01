// PANEL-092: the «Главы» block of «Среда» (number, title, start time, the current one), its place among the blocks,
// folding to the count, a click that scrolls the transcript to the chapter's start; `chapter` calls are neither
// drawn in the transcript nor counted in «Инструменты»; no block without chapters (an older daemon). POLISH-124: a
// chapter the daemon set after a chat turn (no call, `userAt`) scrolls to that turn's user message.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { DaemonProvider } from "@code-gremlin/client/react";
import type { Chapter, ChatMessage, SessionMeta } from "@code-gremlin/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ConnectedMainWindow } from "@/app/MainWindow";
import { openSession, useOpenSessionStore } from "@/app/openSession";
import { useDaemonStatusStore } from "@/app/daemonStatus";
import { FakeDaemon, session, settle } from "@/features/composer/fakeDaemon.test-util";
import { usePanelStore } from "@/features/right-panel/panelStore";
import { useChangesStore } from "@/features/changes/store";
import { createI18n } from "@/i18n";
import { chapterItemIndex, useChapterJump } from "./jump";
import type { AgentApi, UiPrefs } from "../../../../shared/api";

let saved: UiPrefs[];

beforeEach(() => {
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1441 });
  vi.stubGlobal("ResizeObserver", undefined);
  saved = [];
  window.agent = {
    daemon: async () => ({ state: "ready", connection: { url: "ws://x", port: 1, token: "t", owned: true, pid: 1 } }),
    homeDir: "/Users/me",
    reveal: () => {},
    prefs: { load: async () => ({}), save: (p: UiPrefs) => void saved.push(p) },
    pickFolder: async () => null,
  } as unknown as AgentApi;
  useOpenSessionStore.setState({ openSessionId: null });
  usePanelStore.setState({ open: true, tab: "env", width: undefined, collapsed: [] });
  useChangesStore.setState({ bySession: {} });
  useChapterJump.setState({ jump: null });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete window.agent;
});

async function mount(d: FakeDaemon, lang: "ru" | "en" = "ru") {
  useDaemonStatusStore.setState({ status: { state: "ready", connection: { url: "ws://x", port: 1, token: "t", owned: true, pid: 1 } }, busy: false, restartFailure: null });
  render(
    <I18nextProvider i18n={createI18n(lang)}>
      <DaemonProvider client={d.client}>
        <ConnectedMainWindow />
      </DaemonProvider>
    </I18nextProvider>,
  );
  await settle();
  await act(async () => openSession("s1"));
  await settle();
  return within(screen.getByRole("tabpanel"));
}

const norm = (s: string | null) => (s ?? "").replace(/\s/g, " ");

const AT1 = new Date(2026, 10, 27, 14, 2).getTime();
const AT2 = new Date(2026, 10, 27, 14, 5).getTime();
const CHAPTERS: Chapter[] = [
  { n: 1, title: "Разбор протокола", at: AT1, toolCallId: "c1", nth: 0 },
  { n: 2, title: "Пишу код", at: AT2, toolCallId: "c2", nth: 0 },
];

const result = (toolCallId: string, toolName: string): ChatMessage => ({ role: "toolResult", toolCallId, toolName, text: "ok", isError: false, timestamp: 2 });
const MESSAGES: ChatMessage[] = [
  { role: "user", text: "go", timestamp: 0 } as ChatMessage,
  {
    role: "assistant",
    text: "Looking around",
    thinking: "",
    toolCalls: [
      { id: "c1", name: "chapter", args: { title: "Разбор протокола" } },
      { id: "r1", name: "read", args: { path: "a" } },
    ],
    timestamp: 1,
  },
  result("c1", "chapter"),
  result("r1", "read"),
  {
    role: "assistant",
    text: "Now writing",
    thinking: "",
    toolCalls: [
      { id: "c2", name: "chapter", args: { title: "Пишу код" } },
      { id: "w1", name: "write", args: { path: "b", content: "x" } },
    ],
    timestamp: 3,
  },
  result("c2", "chapter"),
  result("w1", "write"),
];

const withChapters = (extra: Partial<SessionMeta> = {}) =>
  new FakeDaemon({ sessions: [session({ chapters: CHAPTERS, ...extra })], messages: { s1: MESSAGES } });

test("a row per chapter: number, title, start time; the last one is current", async () => {
  const panel = await mount(withChapters());
  const head = panel.getByRole("button", { name: /Главы/, expanded: true });
  expect(norm(head.textContent)).toBe("Главы2");
  const rows = within(head.closest("section")!).getAllByRole("button").filter((b) => b !== head);
  const time = (at: number) => new Intl.DateTimeFormat("ru", { hour: "2-digit", minute: "2-digit" }).format(new Date(at));
  expect(rows.map((r) => norm(r.textContent))).toEqual([`1Разбор протокола${time(AT1)}`, `2Пишу код${time(AT2)}`]);
  expect(rows.map((r) => r.getAttribute("aria-current"))).toEqual([null, "step"]);
  expect(rows[1]!.hasAttribute("data-current")).toBe(true);
  expect(rows[0]!.hasAttribute("data-current")).toBe(false);
});

test("the block sits after «Среда», before «Контекст» and «Инструменты»; folds to the count, remembered", async () => {
  const context = { window: 1000, tokens: 100, threshold: 80, autoCompactAt: 800, categories: { messages: 100, toolOutput: 0, tools: 0, mcpTools: 0, systemPrompt: 0, buffer: 200, free: 700 } };
  const panel = await mount(withChapters({ context }));
  const titles = [...screen.getByRole("tabpanel").querySelectorAll("section > button")].map((x) => x.firstElementChild?.nextElementSibling?.textContent);
  expect(titles).toEqual(["Среда", "Главы", "Контекст", "Инструменты"]);
  fireEvent.click(panel.getByRole("button", { name: /Главы/, expanded: true }));
  expect(saved.at(-1)?.rightPanel?.collapsed).toEqual(["chapters"]);
  const head = panel.getByRole("button", { name: /Главы/, expanded: false });
  expect(norm(head.textContent)).toBe("Главы2");
  expect(within(head.closest("section")!).queryByRole("listitem")).toBeNull();
});

test("`chapter` calls are not drawn in the transcript and not counted in «Инструменты»", async () => {
  const panel = await mount(withChapters());
  expect(screen.queryByText(/chapter/)).toBeNull();
  const tools = panel.getByRole("button", { name: /Инструменты/ });
  expect(norm(tools.textContent)).toBe("Инструменты2 вызова");
  expect(within(tools.closest("section")!).queryByText("chapter")).toBeNull();
});

test("a click scrolls the transcript to the chapter's reply", async () => {
  // jsdom has no layout: the reply «Now writing» stands 300 below the top of the scroll area.
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const top = this.textContent?.startsWith("Now writing") ? 300 : 0;
    return { top, bottom: top, left: 0, right: 0, width: 0, height: 0, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
  });
  const panel = await mount(withChapters());
  const scroller = () => [...document.querySelectorAll<HTMLElement>("*")].find((el) => el.scrollTop === 300);
  expect(scroller()).toBeUndefined();
  await act(async () => fireEvent.click(panel.getByRole("button", { name: /Пишу код/ })));
  await settle();
  const el = scroller();
  expect(el).toBeTruthy();
  expect(el!.textContent).toContain("Looking around");
  // The request is used up.
  expect(useChapterJump.getState().jump).toBeNull();
});

test("no chapters (an older daemon, or none yet): no block, ru and en", async () => {
  const panel = await mount(new FakeDaemon({ sessions: [session()], messages: { s1: [{ role: "user", text: "hi", timestamp: 0 } as ChatMessage] } }));
  expect(panel.getByText("Этот компьютер")).toBeTruthy();
  expect(panel.queryByRole("button", { name: /Главы/ })).toBeNull();
  expect(createI18n("en").t("chaptersBlock.title")).toBe("Chapters");
});

test("chapterItemIndex: the reply with the call, its step group, or the next item; -1 when not loaded", () => {
  const text = (key: string) => ({ kind: "text" as const, key, text: "t", live: false });
  const step = (key: string) => ({ kind: "tool" as const, key, call: {} as never });
  const group = { kind: "steps" as const, key: "steps-1:r1", steps: [step("1:r1"), step("4:w1")], live: false, stateKey: "", counts: [] };
  const messages = MESSAGES;
  expect(chapterItemIndex([text("m1-text"), group], messages, "c2")).toBe(1);
  expect(chapterItemIndex([text("m1-text"), text("m4-text")], messages, "c2")).toBe(1);
  expect(chapterItemIndex([text("m1-text"), text("m6-text")], messages, "c2")).toBe(1);
  expect(chapterItemIndex([text("m1-text")], messages, "nope")).toBe(-1);
  // A bare key (a user message, a compaction strip) after a reply that shows only the hidden call.
  expect(chapterItemIndex([text("m1-text"), text("m5")], messages, "c2")).toBe(1);
  // A chips table of launches from two replies covers the later reply too.
  const chips = { kind: "chips" as const, key: "chips-1:t1", chips: [{ key: "1:t1", title: "a" }, { key: "4:t2", title: "b" }] };
  expect(chapterItemIndex([text("m1-text"), chips], messages, "c2")).toBe(1);
  // Reused call ids: the `nth` reply with a `chapter` call of that id; another tool's call with the id does not count.
  const reused: ChatMessage[] = [
    { role: "assistant", text: "", thinking: "", toolCalls: [{ id: "x", name: "read", args: {} }], timestamp: 0 },
    { role: "assistant", text: "", thinking: "", toolCalls: [{ id: "x", name: "chapter", args: {} }], timestamp: 1 },
    { role: "assistant", text: "", thinking: "", toolCalls: [{ id: "x", name: "chapter", args: {} }], timestamp: 2 },
  ];
  const keys = [text("m0-text"), text("m1-text"), text("m2-text")];
  expect(chapterItemIndex(keys, reused, "x", 0)).toBe(1);
  expect(chapterItemIndex(keys, reused, "x", 1)).toBe(2);
  expect(chapterItemIndex(keys, reused, "x", 2)).toBe(-1);
});

test("POLISH-124: a chapter without a call (`userAt`) scrolls to its turn's user message", async () => {
  const messages: ChatMessage[] = [
    { role: "user", text: "Что было в X-XII веках?", timestamp: 10 } as ChatMessage,
    { role: "assistant", text: "Rome fell", thinking: "", toolCalls: [], timestamp: 11 },
    { role: "user", text: "А XIII-XVII века?", timestamp: 20 } as ChatMessage,
    { role: "assistant", text: "The Renaissance", thinking: "", toolCalls: [], timestamp: 21 },
  ];
  const chapters: Chapter[] = [
    { n: 1, title: "Ранние века", at: AT1, toolCallId: "user:10", nth: 0, userAt: 10 },
    { n: 2, title: "XIII-XVII века", at: AT2, toolCallId: "user:20", nth: 0, userAt: 20 },
  ];
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const top = this.textContent?.startsWith("А XIII-XVII века?") ? 300 : 0;
    return { top, bottom: top, left: 0, right: 0, width: 0, height: 0, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
  });
  const panel = await mount(new FakeDaemon({ sessions: [session({ chapters, chat: true })], messages: { s1: messages } }));
  const scroller = () => [...document.querySelectorAll<HTMLElement>("*")].find((el) => el.scrollTop === 300);
  expect(scroller()).toBeUndefined();
  await act(async () => fireEvent.click(panel.getByRole("button", { name: /XIII-XVII века/ })));
  await settle();
  const el = scroller();
  expect(el).toBeTruthy();
  expect(el!.textContent).toContain("Rome fell");
  expect(useChapterJump.getState().jump).toBeNull();
  // The index: the item of the `nth` user message with that time; -1 when it is not there.
  const text = (key: string) => ({ kind: "text" as const, key, text: "t", live: false });
  const items = [text("m0"), text("m1-text"), text("m2"), text("m3-text")];
  expect(chapterItemIndex(items, messages, "", 0, 20)).toBe(2);
  expect(chapterItemIndex(items, messages, "", 0, 10)).toBe(0);
  expect(chapterItemIndex(items, messages, "", 1, 20)).toBe(-1);
  expect(chapterItemIndex(items, messages, "", 0, 99)).toBe(-1);
});
