// POLISH-244: the user's own waiting message has a «×» «Удалить» that takes it back at once; its text and pictures go
// back into the session's input when the input is empty; a parent's message has no «×»; a refusal shows a short line.
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import type { ReactNode } from "react";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { ChatMessage, SessionMeta } from "@code-gremlin/client";
import { DaemonProvider } from "@code-gremlin/client/react";
import { createI18n } from "@/i18n";
import { FakeDaemon, session, settle } from "@/features/composer/fakeDaemon.test-util";
import { attachmentsOf, setAttachments, useAttachmentsStore } from "@/features/composer/attachments";
import { sessionDraftOf, setSessionDraft, useSessionDrafts } from "@/features/composer/draft";
import { commentsKey, useCommentsStore, type PreviewComment } from "@/features/html-preview/comments/model";
import { Transcript } from "./Transcript";
import { REMOVE_NOTICE_MS } from "./waitingRemove";
import { turnEnd, type TranscriptItem } from "./model";

beforeEach(() => vi.stubGlobal("ResizeObserver", undefined));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  setSessionDraft("s1", "");
  setAttachments("s1", []);
});

const wrap = (children: ReactNode, lng = createI18n("ru")) => <I18nextProvider i18n={lng}>{children}</I18nextProvider>;

async function mount(waiting: ChatMessage[], opts: { lng?: ReturnType<typeof createI18n>; meta?: Partial<SessionMeta> } = {}) {
  const d = new FakeDaemon({ sessions: [session({ status: "running", ...opts.meta })], messages: { s1: [first] }, waiting: { s1: waiting } });
  d.client.start();
  render(wrap(<DaemonProvider client={d.client}>{<Transcript sessionId="s1" />}</DaemonProvider>, opts.lng));
  await settle();
  await d.client.open("s1").catch(() => {});
  await settle();
  return d;
}

const PNG = "iVBORw0KGgoAAAANSUhEUg==";
const first: ChatMessage = { role: "user", text: "find the issues", timestamp: 1 };
const own: ChatMessage = { role: "user", text: "and check the tests", timestamp: 5, waitingId: "w1" };
const buttons = () => Array.from(document.querySelectorAll<HTMLButtonElement>("[data-waiting-remove]"));
const notice = () => document.querySelector("[data-waiting-remove-notice]");
const draft = () => sessionDraftOf(useSessionDrafts.getState().drafts, "s1");
const pictures = () => attachmentsOf(useAttachmentsStore.getState(), "s1");

test("the user's own waiting message has «Удалить»; one without the daemon's handle has none", async () => {
  await mount([own, { role: "user", text: "sent before 59", timestamp: 6 }]);
  expect(buttons()).toHaveLength(1);
  expect(buttons()[0]!.getAttribute("aria-label")).toBe("Удалить");
  expect(buttons()[0]!.closest("[data-waiting]")!.textContent).toContain("and check the tests");
});

test("a chip: the parent's message has no «×», the user's own one does; en label", async () => {
  const parent: ChatMessage = {
    role: "user",
    text: "also check the docs",
    timestamp: 4,
    origin: { kind: "parent", parentId: "p1" },
    source: { kind: "parent", sessionId: "p1", title: "Parent" },
  };
  await mount([parent, own], { lng: createI18n("en"), meta: { parentId: "p1" } });
  const blocks = Array.from(document.querySelectorAll<HTMLElement>("[data-waiting]"));
  expect(blocks).toHaveLength(2);
  expect(blocks[0]!.querySelector("[data-waiting-remove]")).toBeNull();
  expect(blocks[1]!.querySelector("[data-waiting-remove]")!.getAttribute("aria-label")).toBe("Remove");
});

test("a click takes it back; text and pictures return to the empty input", async () => {
  const withImage: ChatMessage = { ...own, images: [{ name: "shot.png", mimeType: "image/png", bytes: 16, data: PNG }] };
  const d = await mount([withImage]);
  fireEvent.click(buttons()[0]!);
  await settle();
  const [cmd] = d.of("waiting.remove");
  expect(cmd).toMatchObject({ t: "waiting.remove", id: "s1", waitingId: "w1" });
  // A second click while the first is on its way sends nothing.
  fireEvent.click(buttons()[0]!);
  await settle();
  expect(d.of("waiting.remove")).toHaveLength(1);

  await d.push({ t: "waiting", id: "s1", messages: [] });
  await d.push({ t: "waitingRemoved", reqId: cmd!.reqId, id: "s1", waitingId: "w1", text: "and check the tests", images: [{ name: "shot.png", mimeType: "image/png", data: PNG }] });
  await settle();
  expect(document.querySelectorAll("[data-waiting]")).toHaveLength(0);
  expect(draft()).toBe("and check the tests");
  expect(pictures().map((x) => ({ name: x.name, data: x.data }))).toEqual([{ name: "shot.png", data: PNG }]);
  expect(notice()).toBeNull();
});

test("with something in the input the message is only removed", async () => {
  setSessionDraft("s1", "half typed");
  const d = await mount([own]);
  fireEvent.click(buttons()[0]!);
  await settle();
  const [cmd] = d.of("waiting.remove");
  await d.push({ t: "waitingRemoved", reqId: cmd!.reqId, id: "s1", waitingId: "w1", text: "and check the tests" });
  await settle();
  expect(draft()).toBe("half typed");
  expect(pictures()).toEqual([]);
});

test("REL-242: a removal the daemon could not save: the text comes back and a line says the message may return", async () => {
  const d = await mount([own]);
  fireEvent.click(buttons()[0]!);
  await settle();
  const [cmd] = d.of("waiting.remove");
  await d.push({ t: "waitingRemoved", reqId: cmd!.reqId, id: "s1", waitingId: "w1", text: "and check the tests", saveFailed: true });
  await settle();
  expect(draft()).toBe("and check the tests");
  expect(notice()!.textContent).toBe("Сообщение удалено, но это не сохранилось на диск: после перезапуска демона оно может вернуться");
});

test("REL-242: preview comments queued over the input are a draft: the message is only removed", async () => {
  const comment = { id: "c1", path: "a.html", text: "bigger", target: { kind: "area" } } as unknown as PreviewComment;
  useCommentsStore.getState().add(commentsKey("s1", "a.html"), comment);
  try {
    const d = await mount([own]);
    fireEvent.click(buttons()[0]!);
    await settle();
    const [cmd] = d.of("waiting.remove");
    await d.push({ t: "waitingRemoved", reqId: cmd!.reqId, id: "s1", waitingId: "w1", text: "and check the tests" });
    await settle();
    expect(draft()).toBe("");
  } finally {
    useCommentsStore.getState().remove(commentsKey("s1", "a.html"), "c1");
  }
});

test("the model took it first: it stays as sent, a short line says why, then goes", async () => {
  const d = await mount([own]);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  fireEvent.click(buttons()[0]!);
  await act(async () => {
    await Promise.resolve();
  });
  const [cmd] = d.of("waiting.remove");
  await d.push({ t: "error", reqId: cmd!.reqId, code: "waiting_gone", params: { id: "s1", waitingId: "w1" } });
  await act(async () => {
    await Promise.resolve();
  });
  expect(notice()!.textContent).toBe("Модель уже прочитала сообщение, удалить его нельзя");
  expect(draft()).toBe("");
  // The daemon's own word decides: the message is still listed until it moves to the transcript.
  expect(document.querySelectorAll("[data-waiting]")).toHaveLength(1);
  await act(async () => {
    vi.advanceTimersByTime(REMOVE_NOTICE_MS);
  });
  expect(notice()).toBeNull();
});

test("the line about a refused removal is not the turn's end: the turn error keeps its actions", () => {
  const items: TranscriptItem[] = [
    { kind: "user", key: "u", text: "hi" },
    { kind: "waitingRemoveNotice", key: "n", code: "taken" },
  ];
  expect(turnEnd(items)).toBe(1);
});
