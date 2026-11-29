// POLISH-079: the bar over text selected in the transcript (DESIGN-SPEC 5.8, screen 8) and the reply
// field under it (screen 9). The bar comes for a selection in a reply or a user message and goes when
// it collapses; «Ответить» opens the field; ↵ sends one message (the quote as markdown `>`, then the
// text), esc closes; a selection in the composer gets no bar; the sent quote shows as a quote.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { ChatMessage, PermissionRequest, SessionMeta } from "@code-gremlin/client";
import { DaemonProvider } from "@code-gremlin/client/react";
import { ConnectedMainWindow } from "@/app/MainWindow";
import { openSession, useOpenSessionStore } from "@/app/openSession";
import { createI18n } from "@/i18n";
import { FakeDaemon, session, settle } from "@/features/composer/fakeDaemon.test-util";
import { useSessionDrafts } from "@/features/composer/draft";
import { cleanQuote, replyMessage, splitQuote } from "./quote";
import { TranscriptView, UserMessage } from "./TranscriptView";
import { transcriptItems } from "./model";

const ru = createI18n("ru");
const en = createI18n("en");

beforeEach(() => {
  useOpenSessionStore.setState({ openSessionId: null });
  useSessionDrafts.setState({ drafts: {} });
});
afterEach(() => {
  document.getSelection()?.removeAllRanges();
  cleanup();
});

const wrap = (children: ReactNode, lng = ru) => <I18nextProvider i18n={lng}>{children}</I18nextProvider>;

const PARAGRAPH = "Сессии уже лежат в SQLite, так что resume - это чтение снапшота и повторная подписка клиента";
const MESSAGES: ChatMessage[] = [
  { role: "user", text: "Добавь resume сессий в демон", timestamp: 1 },
  { role: "assistant", text: `${PARAGRAPH}\n\nДальше план.`, thinking: "", toolCalls: [], timestamp: 2 },
];

async function mount(over: Partial<SessionMeta> = {}, lng = ru) {
  // A daemon before protocol 4: no chip parts here (they are POLISH-080's, polish080.test.tsx).
  const d = new FakeDaemon({ sessions: [session(over)], messages: { s1: MESSAGES }, models: [{ id: "qwen3.8-27b", contextWindow: 65536 }], protocolVersion: 3 });
  render(wrap(<DaemonProvider client={d.client}>{<ConnectedMainWindow />}</DaemonProvider>, lng));
  await settle();
  await act(async () => openSession("s1"));
  await settle();
  return d;
}

/** Selects the contents of `node` (or a part of a text node) and lets go of the mouse. */
async function select(node: Node, from?: number, to?: number) {
  const range = document.createRange();
  if (from === undefined) range.selectNodeContents(node);
  else {
    range.setStart(node, from);
    range.setEnd(node, to ?? from);
  }
  const sel = document.getSelection()!;
  sel.removeAllRanges();
  sel.addRange(range);
  fireEvent.mouseUp(node instanceof Element ? node : node.parentElement!);
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

async function clearSelection() {
  document.getSelection()!.removeAllRanges();
  fireEvent.mouseUp(document.body);
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

const bar = () => screen.queryByRole("toolbar", { name: "Выделенный текст" });
const field = () => screen.queryByRole("dialog", { name: "Ответ на выделенное" });

describe("the bar over a selection", () => {
  test("comes for a selection in a reply, with «Ответить» and no microphone; goes when it collapses", async () => {
    await mount();
    expect(bar()).toBeNull();
    await select(screen.getByText(PARAGRAPH));
    const b = bar()!;
    expect(b).toBeTruthy();
    expect(within(b).getByRole("button", { name: "Ответить" })).toBeTruthy();
    // The chip button waits for POLISH-080; no microphone without voice input.
    expect(within(b).queryByRole("button", { name: "Запустить чип с контекстом" })).toBeNull();
    expect(within(b).getAllByRole("button")).toHaveLength(1);
    await clearSelection();
    expect(bar()).toBeNull();
  });

  test("comes for a selection in a user message", async () => {
    await mount();
    await select(screen.getByText("Добавь resume сессий в демон"));
    expect(bar()).toBeTruthy();
  });

  test("a selection in the composer gets no bar", async () => {
    await mount();
    const composer = screen.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.change(composer, { target: { value: "черновик ответа" } });
    composer.focus();
    composer.setSelectionRange(0, 8);
    // What the browser reports for a selection in a text field: the field's place in the document.
    const sel = document.getSelection()!;
    sel.removeAllRanges();
    sel.selectAllChildren(composer.parentElement!);
    fireEvent.mouseUp(composer);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(bar()).toBeNull();
  });

  test("a selection that leaves the transcript gets no bar", async () => {
    await mount();
    document.getSelection()!.selectAllChildren(document.body);
    fireEvent.mouseUp(document.body);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(bar()).toBeNull();
  });
});

describe("«Ответить»", () => {
  test("opens the field with the quote; ↵ sends one message with the quote and closes it", async () => {
    const d = await mount();
    const text = screen.getByText(PARAGRAPH).firstChild!;
    await select(text, 0, 25);
    fireEvent.click(within(bar()!).getByRole("button", { name: "Ответить" }));
    const f = field()!;
    expect(f).toBeTruthy();
    expect(bar()).toBeNull();
    expect(f.textContent).toContain("Сессии уже лежат в SQLite");
    expect(f.textContent).toContain("↵ ответить здесь");
    expect(f.textContent).toContain("esc закрыть");
    expect(f.textContent).not.toContain("⌘↵");
    const input = within(f).getByRole("textbox") as HTMLTextAreaElement;
    expect(document.activeElement).toBe(input);

    // ↵ with nothing typed sends nothing.
    fireEvent.keyDown(input, { key: "Enter" });
    expect(d.of("prompt")).toHaveLength(0);

    fireEvent.change(input, { target: { value: "А снапшот пишется на каждом ходу?" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(d.of("prompt")).toMatchObject([{ id: "s1", text: "> Сессии уже лежат в SQLite\n\nА снапшот пишется на каждом ходу?" }]);
    expect(field()).toBeNull();
    // The composer keeps its own text.
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("");
  });

  test("⇧↵ adds a line, the send button sends", async () => {
    const d = await mount();
    await select(screen.getByText(PARAGRAPH));
    fireEvent.click(within(bar()!).getByRole("button", { name: "Ответить" }));
    const f = field()!;
    const input = within(f).getByRole("textbox");
    fireEvent.change(input, { target: { value: "первая" } });
    fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    expect(d.of("prompt")).toHaveLength(0);
    fireEvent.click(within(f).getByRole("button", { name: "Отправить" }));
    expect(d.of("prompt")).toMatchObject([{ text: `> ${PARAGRAPH}\n\nпервая` }]);
  });

  test("esc closes the field and sends nothing", async () => {
    const d = await mount();
    await select(screen.getByText(PARAGRAPH));
    fireEvent.click(within(bar()!).getByRole("button", { name: "Ответить" }));
    const input = within(field()!).getByRole("textbox");
    fireEvent.change(input, { target: { value: "не отправлять" } });
    fireEvent.keyDown(input, { key: "Escape" });
    expect(field()).toBeNull();
    expect(d.of("prompt")).toHaveLength(0);
  });

  test("a press outside the field closes it", async () => {
    await mount();
    await select(screen.getByText(PARAGRAPH));
    fireEvent.click(within(bar()!).getByRole("button", { name: "Ответить" }));
    expect(field()).toBeTruthy();
    fireEvent.mouseDown(screen.getByText("Добавь resume сессий в демон"));
    expect(field()).toBeNull();
  });

  test("esc in the field does not deny a waiting permission request", async () => {
    const request: PermissionRequest = {
      id: "r1",
      toolCallId: "c2",
      tool: "bash",
      args: { command: "pnpm add better-sqlite3" },
      dangerous: false,
      reasons: [],
      alwaysRules: [],
      project: "~/dev/Code-Gremlin",
      at: 0,
    };
    const d = await mount({ status: "waiting", permissionMode: "ask", permissionRequest: request });
    await select(screen.getByText(PARAGRAPH));
    fireEvent.click(within(bar()!).getByRole("button", { name: "Ответить" }));
    fireEvent.keyDown(within(field()!).getByRole("textbox"), { key: "Escape" });
    expect(field()).toBeNull();
    expect(d.of("permissionReply")).toHaveLength(0);
  });

  test("english texts", async () => {
    await mount({}, en);
    await select(screen.getByText(PARAGRAPH));
    const b = screen.getByRole("toolbar", { name: "Selected text" });
    fireEvent.click(within(b).getByRole("button", { name: "Reply" }));
    const f = screen.getByRole("dialog", { name: "Reply to the selection" });
    expect(f.textContent).toContain("↵ reply here");
    expect(f.textContent).toContain("esc close");
    expect(within(f).getByRole("button", { name: "Send" })).toBeTruthy();
  });
});

describe("codex round 1", () => {
  test("while the bar is up, esc does not deny a waiting permission request (focus anywhere)", async () => {
    const request: PermissionRequest = {
      id: "r1",
      toolCallId: "c2",
      tool: "bash",
      args: { command: "pnpm add better-sqlite3" },
      dangerous: false,
      reasons: [],
      alwaysRules: [],
      project: "~/dev/Code-Gremlin",
      at: 0,
    };
    const d = await mount({ status: "waiting", permissionMode: "ask", permissionRequest: request });
    await select(screen.getByText(PARAGRAPH));
    expect(bar()).toBeTruthy();
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(d.of("permissionReply")).toHaveLength(0);
    // Without the bar the key is the card's again.
    await clearSelection();
    expect(bar()).toBeNull();
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(d.of("permissionReply")).toMatchObject([{ requestId: "r1", decision: "deny" }]);
  });

  test("Tab to the bar's button keeps the bar", async () => {
    await mount();
    await select(screen.getByText(PARAGRAPH));
    const range = document.getSelection()!.getRangeAt(0).cloneRange();
    const reply = within(bar()!).getByRole("button", { name: "Ответить" });
    reply.focus();
    // jsdom collapses the selection when a button takes the focus; Chromium keeps it.
    document.getSelection()!.removeAllRanges();
    document.getSelection()!.addRange(range);
    fireEvent.keyUp(reply, { key: "Tab" });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(bar()).toBeTruthy();
    fireEvent.click(reply);
    expect(field()).toBeTruthy();
  });

  test("the bar goes under the selection when above it is scrolled out of view", async () => {
    const items = transcriptItems({ messages: MESSAGES, streaming: null, toolCalls: {} });
    const rect = (top: number, height: number, left = 0, width = 720) => ({ top, bottom: top + height, left, right: left + width, x: left, y: top, width, height, toJSON: () => ({}) }) as DOMRect;
    // The scroll area at 100, its content scrolled up by 600; the selected line at 110 (first visible line).
    const boxes = vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      if (this.classList.contains("scroll")) return rect(100, 600);
      if (this.classList.contains("content")) return rect(-500, 2000);
      return rect(0, 0);
    });
    // jsdom has no layout for ranges.
    const ranges = { mockRestore: () => void delete (Range.prototype as { getBoundingClientRect?: unknown }).getBoundingClientRect };
    Range.prototype.getBoundingClientRect = () => rect(110, 20, 40, 300);
    const height = vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(30);
    try {
      render(wrap(<TranscriptView items={items} selection={{ onReply: () => true }} />));
      await select(screen.getByText(PARAGRAPH));
      const layer = bar()!.parentElement!;
      // Under it: 110 + 20 + 8 in the viewport is 638 in the content box.
      expect(layer.style.top).toBe("638px");
    } finally {
      boxes.mockRestore();
      ranges.mockRestore();
      height.mockRestore();
    }
  });
});

describe("codex round 2", () => {
  test("esc on the field's send button closes it too", async () => {
    const d = await mount();
    await select(screen.getByText(PARAGRAPH));
    fireEvent.click(within(bar()!).getByRole("button", { name: "Ответить" }));
    const f = field()!;
    fireEvent.change(within(f).getByRole("textbox"), { target: { value: "текст" } });
    const send = within(f).getByRole("button", { name: "Отправить" });
    send.focus();
    fireEvent.keyDown(send, { key: "Escape" });
    expect(field()).toBeNull();
    expect(d.of("prompt")).toHaveLength(0);
  });

  test("a selection taller than the view: the bar stays at the view's bottom edge", async () => {
    const items = transcriptItems({ messages: MESSAGES, streaming: null, toolCalls: {} });
    const rect = (top: number, height: number, left = 0, width = 720) => ({ top, bottom: top + height, left, right: left + width, x: left, y: top, width, height, toJSON: () => ({}) }) as DOMRect;
    // The scroll area from 100 to 700, the content not scrolled; the selection from 90 to 2000.
    const boxes = vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      if (this.classList.contains("scroll")) return rect(100, 600);
      if (this.classList.contains("content")) return rect(100, 3000);
      return rect(0, 0);
    });
    Range.prototype.getBoundingClientRect = () => rect(90, 1910, 40, 600);
    const height = vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(30);
    try {
      render(wrap(<TranscriptView items={items} selection={{ onReply: () => true }} />));
      await select(screen.getByText(PARAGRAPH));
      // The view's bottom 600 in the content box, 8 and the bar's 30 above it.
      expect(bar()!.parentElement!.style.top).toBe("562px");
    } finally {
      boxes.mockRestore();
      delete (Range.prototype as { getBoundingClientRect?: unknown }).getBoundingClientRect;
      height.mockRestore();
    }
  });
});

describe("the chip hook for POLISH-080", () => {
  test("with onStartChip: the chip button, the chip icon, ⌘↵ and its hint", async () => {
    const onReply = vi.fn(() => true);
    const onStartChip = vi.fn(() => true);
    const items = transcriptItems({ messages: MESSAGES, streaming: null, toolCalls: {} });
    render(wrap(<TranscriptView items={items} selection={{ onReply, onStartChip }} />));
    await select(screen.getByText(PARAGRAPH));
    fireEvent.click(within(bar()!).getByRole("button", { name: "Запустить чип с контекстом" }));
    expect(onStartChip).toHaveBeenLastCalledWith(PARAGRAPH, "");
    expect(bar()).toBeNull();

    await select(screen.getByText(PARAGRAPH));
    fireEvent.click(within(bar()!).getByRole("button", { name: "Ответить" }));
    const f = field()!;
    expect(f.textContent).toContain("⌘↵ чип с этим контекстом");
    expect(within(f).getByRole("button", { name: "Чип с этим контекстом" })).toBeTruthy();
    const input = within(f).getByRole("textbox");
    fireEvent.change(input, { target: { value: "сделай это" } });
    fireEvent.keyDown(input, { key: "Enter", metaKey: true });
    expect(onStartChip).toHaveBeenLastCalledWith(PARAGRAPH, "сделай это");
    expect(onReply).not.toHaveBeenCalled();
    expect(field()).toBeNull();
  });

  test("a reply the owner could not send keeps the field and its text", async () => {
    const onReply = vi.fn(() => false);
    const items = transcriptItems({ messages: MESSAGES, streaming: null, toolCalls: {} });
    render(wrap(<TranscriptView items={items} selection={{ onReply }} />));
    await select(screen.getByText(PARAGRAPH));
    fireEvent.click(within(bar()!).getByRole("button", { name: "Ответить" }));
    const input = within(field()!).getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "потом" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onReply).toHaveBeenCalledWith(PARAGRAPH, "потом", expect.any(Function));
    expect(field()).toBeTruthy();
    expect(input.value).toBe("потом");
  });

  test("without selection actions there is no bar", async () => {
    const items = transcriptItems({ messages: MESSAGES, streaming: null, toolCalls: {} });
    render(wrap(<TranscriptView items={items} />));
    await select(screen.getByText(PARAGRAPH));
    expect(bar()).toBeNull();
  });
});

describe("the quote in the message", () => {
  test("replyMessage quotes every line, splitQuote reads it back", () => {
    // Trailing spaces and extra empty lines go; the indent of code stays.
    const msg = replyMessage("\nпервая  \n\n\n\n  вторая\n", " ответ ");
    expect(msg).toBe("> первая\n>\n>   вторая\n\nответ");
    expect(splitQuote(msg)).toEqual({ quote: "первая\n\n  вторая", rest: "ответ" });
    expect(splitQuote("без цитаты")).toBeNull();
    expect(splitQuote("> только цитата")).toBeNull();
    expect(cleanQuote("\n\nтекст \n")).toBe("текст");
  });

  test("the user bubble shows a leading quote as a quote", () => {
    render(wrap(<UserMessage text={"> Сессии уже лежат в SQLite\n\nА снапшот?"} />));
    const quote = document.querySelector("blockquote")!;
    expect(quote.textContent).toBe("Сессии уже лежат в SQLite");
    expect(quote.parentElement!.textContent).toBe("Сессии уже лежат в SQLiteА снапшот?");
    expect(document.body.textContent).not.toContain(">");
  });

  test("the sent reply shows in the transcript as a quote", async () => {
    const d = await mount();
    await d.push({ t: "message", id: "s1", message: { role: "user", text: "> Сессии уже лежат\n\nА снапшот?", timestamp: 3 } });
    const quote = [...document.querySelectorAll("blockquote")].find((q) => q.textContent === "Сессии уже лежат");
    expect(quote).toBeTruthy();
  });
});
