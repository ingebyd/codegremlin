// POLISH-127: the «Главы» block marks the chapter the reader is in. The last chapter whose start went past the top of
// the transcript (the first while none has), the last one at the bottom; a click makes its chapter active at once;
// a new chapter while the transcript follows the bottom becomes active. Chapters the daemon set (`userAt`) too.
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
import { useActiveChapter, useChapterJump } from "./jump";
import type { AgentApi } from "../../../../shared/api";

/**
 * jsdom has no layout. The transcript is 2000 tall in a 200 tall view (scrollTop up to 1800); an item whose text
 * starts with a key of `layout` stands that far below the top of the content.
 */
let layout: Record<string, number>;
const HEIGHT = 2000;
const VIEW = 200;

beforeEach(() => {
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1441 });
  vi.stubGlobal("ResizeObserver", undefined);
  vi.stubGlobal("requestAnimationFrame", (fn: FrameRequestCallback) => (fn(0), 1));
  layout = {};
  window.agent = {
    daemon: async () => ({ state: "ready", connection: { url: "ws://x", port: 1, token: "t", owned: true, pid: 1 } }),
    homeDir: "/Users/me",
    reveal: () => {},
    prefs: { load: async () => ({}), save: () => {} },
    pickFolder: async () => null,
  } as unknown as AgentApi;
  useOpenSessionStore.setState({ openSessionId: null });
  usePanelStore.setState({ open: true, tab: "env", width: undefined, collapsed: [] });
  useChangesStore.setState({ bySession: {} });
  useChapterJump.setState({ jump: null });
  useActiveChapter.setState({ active: null });
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(() => HEIGHT);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(() => VIEW);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    // The view itself stands at 0 (its text starts like its first item).
    const key = this.classList.contains("scroll") ? undefined : Object.keys(layout).find((k) => this.textContent?.startsWith(k));
    const top = key === undefined ? 0 : layout[key]! - (scrollerOrNull()?.scrollTop ?? 0);
    return { top, bottom: top, left: 0, right: 0, width: 0, height: 0, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete window.agent;
});

function scrollerOrNull(): HTMLElement | null {
  return [...document.querySelectorAll<HTMLElement>(".scroll")].find((el) => el.querySelector("[class~=column]")) ?? null;
}

async function mount(d: FakeDaemon) {
  useDaemonStatusStore.setState({ status: { state: "ready", connection: { url: "ws://x", port: 1, token: "t", owned: true, pid: 1 } }, busy: false, restartFailure: null });
  render(
    <I18nextProvider i18n={createI18n("ru")}>
      <DaemonProvider client={d.client}>
        <ConnectedMainWindow />
      </DaemonProvider>
    </I18nextProvider>,
  );
  await settle();
  await act(async () => openSession("s1"));
  await settle();
  const el = scrollerOrNull()!;
  // A real view stops at the bottom.
  let top = el.scrollTop;
  Object.defineProperty(el, "scrollTop", {
    configurable: true,
    get: () => top,
    set: (v: number) => void (top = Math.max(0, Math.min(HEIGHT - VIEW, v))),
  });
  return within(screen.getByRole("tabpanel"));
}

/** The user scrolls the transcript to `top`. */
async function scrollTo(top: number) {
  const el = scrollerOrNull()!;
  await act(async () => {
    el.scrollTop = top;
    fireEvent.scroll(el);
  });
}

/** The number of the chapter marked current in the block. */
function current(panel: { getAllByRole(role: string): HTMLElement[] }): string | undefined {
  const rows = panel.getAllByRole("button").filter((b) => b.closest("ol"));
  return rows.find((r) => r.getAttribute("aria-current") === "step")?.firstElementChild?.textContent ?? undefined;
}

const AT = new Date(2026, 10, 27, 14, 2).getTime();
const result = (toolCallId: string, toolName: string): ChatMessage => ({ role: "toolResult", toolCallId, toolName, text: "ok", isError: false, timestamp: 2 });
const reply = (text: string, chapter: string, timestamp: number): ChatMessage => ({
  role: "assistant",
  text,
  thinking: "",
  toolCalls: [{ id: chapter, name: "chapter", args: { title: text } }],
  timestamp,
});
const MESSAGES: ChatMessage[] = [
  { role: "user", text: "go", timestamp: 0 } as ChatMessage,
  reply("Looking around", "c1", 1),
  result("c1", "chapter"),
  reply("Now writing", "c2", 3),
  result("c2", "chapter"),
  reply("Testing it", "c3", 5),
  result("c3", "chapter"),
];
const chapter = (n: number, title: string): Chapter => ({ n, title, at: AT + n, toolCallId: `c${n}`, nth: 0 });
const CHAPTERS = [chapter(1, "Разбор"), chapter(2, "Пишу код"), chapter(3, "Проверка")];

const daemon = (chapters: Chapter[], extra: Partial<SessionMeta> = {}) =>
  new FakeDaemon({ sessions: [session({ chapters, ...extra })], messages: { s1: MESSAGES } });

test("scrolling changes the active chapter: the last whose start went past the top, the first before any", async () => {
  layout = { "Looking around": 100, "Now writing": 700, "Testing it": 1300 };
  const panel = await mount(daemon(CHAPTERS));
  // Opened at the bottom.
  expect(current(panel)).toBe("3");
  await scrollTo(0);
  expect(current(panel)).toBe("1");
  await scrollTo(150);
  expect(current(panel)).toBe("1");
  await scrollTo(800);
  expect(current(panel)).toBe("2");
  await scrollTo(1350);
  expect(current(panel)).toBe("3");
  await scrollTo(650);
  expect(current(panel)).toBe("1");
});

test("at the bottom the last chapter is active, even when its start never reaches the top", async () => {
  layout = { "Looking around": 100, "Now writing": 700, "Testing it": 1900 };
  const panel = await mount(daemon(CHAPTERS));
  await scrollTo(1700);
  expect(current(panel)).toBe("2");
  await scrollTo(1800);
  expect(current(panel)).toBe("3");
});

test("a click scrolls to the chapter and makes it active at once, until the reader scrolls on", async () => {
  // Chapters 2 and 3 start near the end: a click on 2 stops at the bottom, where 3 would be the active one.
  layout = { "Looking around": 100, "Now writing": 1850, "Testing it": 1900 };
  const panel = await mount(daemon(CHAPTERS));
  await scrollTo(0);
  expect(current(panel)).toBe("1");
  await act(async () => fireEvent.click(panel.getByRole("button", { name: /Пишу код/ })));
  await settle();
  expect(scrollerOrNull()!.scrollTop).toBe(1800);
  expect(current(panel)).toBe("2");
  // The scroll event of the jump itself does not take it back.
  await act(async () => fireEvent.scroll(scrollerOrNull()!));
  expect(current(panel)).toBe("2");
  // The reader scrolls up and back down: the transcript decides again.
  await scrollTo(1000);
  expect(current(panel)).toBe("1");
  await scrollTo(1800);
  expect(current(panel)).toBe("3");
  // A click on the first chapter from the bottom.
  await act(async () => fireEvent.click(panel.getByRole("button", { name: /Разбор/ })));
  await settle();
  expect(scrollerOrNull()!.scrollTop).toBe(100);
  expect(current(panel)).toBe("1");
});

test("a new chapter during a turn becomes active while the transcript follows the bottom, not when scrolled up", async () => {
  layout = { "Looking around": 100, "Now writing": 700, "Testing it": 1300 };
  const d = daemon(CHAPTERS.slice(0, 2), { status: "running" });
  const panel = await mount(d);
  expect(current(panel)).toBe("2");
  await d.push({ t: "session", session: session({ chapters: CHAPTERS, status: "running" }) });
  expect(current(panel)).toBe("3");

  // Scrolled up: the reader stays in their chapter.
  cleanup();
  useActiveChapter.setState({ active: null });
  const d2 = daemon(CHAPTERS.slice(0, 2), { status: "running" });
  const panel2 = await mount(d2);
  await scrollTo(150);
  expect(current(panel2)).toBe("1");
  await d2.push({ t: "session", session: session({ chapters: CHAPTERS, status: "running" }) });
  expect(current(panel2)).toBe("1");
});

test("chapters the daemon set at a user message (`userAt`, POLISH-124) follow the scroll and the click", async () => {
  const messages: ChatMessage[] = [
    { role: "user", text: "Что было в X-XII веках?", timestamp: 10 } as ChatMessage,
    { role: "assistant", text: "Rome fell", thinking: "", toolCalls: [], timestamp: 11 },
    { role: "user", text: "А XIII-XVII века?", timestamp: 20 } as ChatMessage,
    { role: "assistant", text: "The Renaissance", thinking: "", toolCalls: [], timestamp: 21 },
  ];
  const chapters: Chapter[] = [
    { n: 1, title: "Ранние века", at: AT, toolCallId: "user:10", nth: 0, userAt: 10 },
    { n: 2, title: "XIII-XVII века", at: AT + 1, toolCallId: "user:20", nth: 0, userAt: 20 },
  ];
  layout = { "Что было": 0, "А XIII": 900 };
  const panel = await mount(new FakeDaemon({ sessions: [session({ chapters, chat: true })], messages: { s1: messages } }));
  expect(current(panel)).toBe("2");
  await scrollTo(300);
  expect(current(panel)).toBe("1");
  await scrollTo(950);
  expect(current(panel)).toBe("2");
  await act(async () => fireEvent.click(panel.getByRole("button", { name: /Ранние века/ })));
  await settle();
  expect(scrollerOrNull()!.scrollTop).toBe(0);
  expect(current(panel)).toBe("1");
});
