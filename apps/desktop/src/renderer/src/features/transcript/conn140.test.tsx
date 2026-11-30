// CONN-140: while a turn waits for its reply and the session's model loads, the chat shows «Загрузка модели… 12 с»
// with a running timer in place of the reply's caret; it goes with the first text of the reply or the load's end;
// a failed load shows its reason there.
import { act, cleanup, render } from "@testing-library/react";
import type { ReactNode } from "react";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { ChatMessage, SessionMeta } from "@code-gremlin/client";
import { DaemonProvider } from "@code-gremlin/client/react";
import { createI18n } from "@/i18n";
import { FakeDaemon, session, settle } from "@/features/composer/fakeDaemon.test-util";
import { Transcript } from "./Transcript";

beforeEach(() => vi.stubGlobal("ResizeObserver", undefined));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const wrap = (children: ReactNode, lng = createI18n("ru")) => <I18nextProvider i18n={lng}>{children}</I18nextProvider>;
const MODEL = { connectionId: "local", modelId: "qwen3.8-27b" };
const prompt: ChatMessage = { role: "user", text: "hello again", timestamp: 1 };

async function mount(over: Partial<SessionMeta> = {}, lng?: ReturnType<typeof createI18n>) {
  const d = new FakeDaemon({ sessions: [session({ status: "running", ...over })], messages: { s1: [prompt] } });
  d.client.start();
  render(wrap(<DaemonProvider client={d.client}>{<Transcript sessionId="s1" />}</DaemonProvider>, lng));
  await settle();
  await d.client.open("s1").catch(() => {});
  await settle();
  return d;
}

const row = () => document.querySelector<HTMLElement>("[data-model-load]");
const caret = () => document.querySelector("[class*='caret']");

test("loading: the line with its running timer instead of the caret; gone at the first text", async () => {
  const d = await mount();
  await d.push({ t: "streamStart", id: "s1" });
  expect(caret()).not.toBeNull();
  await d.push({ t: "modelLoad", ...MODEL, status: "loading", since: Date.now() - 12_000, untilReply: true });
  expect(row()!.dataset.modelLoad).toBe("loading");
  expect(row()!.textContent).toBe("Загрузка модели…12 с");
  expect(caret()).toBeNull();
  // The timer runs.
  await act(() => new Promise((r) => setTimeout(r, 1100)));
  expect(row()!.textContent).toBe("Загрузка модели…13 с");
  // The reply's first text: the line goes, the text shows (the daemon's `done` may come a moment later).
  await d.push({ t: "delta", id: "s1", kind: "text", delta: "Hi" });
  expect(row()).toBeNull();
  expect(document.body.textContent).toContain("Hi");
});

test("before the reply starts (the daemon loads, the turn waits): the line alone; gone when the load ends; en", async () => {
  const d = await mount({}, createI18n("en"));
  await d.push({ t: "modelLoad", ...MODEL, status: "loading", since: Date.now() - 3_000 });
  expect(row()!.textContent).toBe("Loading the model…3 s");
  await d.push({ t: "modelLoad", ...MODEL, status: "done" });
  expect(row()).toBeNull();
});

test("a failed load shows with its reason in the chat", async () => {
  const d = await mount();
  await d.push({ t: "modelLoad", ...MODEL, status: "failed", error: { code: "model_load_failed", detail: "not enough memory" } });
  expect(row()!.dataset.modelLoad).toBe("failed");
  expect(row()!.getAttribute("role")).toBe("alert");
  expect(row()!.textContent).toBe("Не удалось загрузить модель qwen3.8-27b: not enough memory");
});

test("a load without its start time (an older daemon) counts from when it was seen", async () => {
  const d = await mount();
  await d.push({ t: "modelLoad", ...MODEL, status: "loading" });
  expect(row()!.textContent).toBe("Загрузка модели…0 с");
});

test("no line when the session is not in a turn, or the load is of another model", async () => {
  const d = await mount({ status: "done" });
  await d.push({ t: "modelLoad", ...MODEL, status: "loading", since: Date.now() });
  expect(row()).toBeNull();
  const e = await mount({ status: "running" });
  await e.push({ t: "modelLoad", connectionId: "local", modelId: "other", status: "loading", since: Date.now() });
  expect(document.querySelectorAll("[data-model-load]")).toHaveLength(0);
});

test("a turn whose model answered already (now in a tool call) shows no line for a status other turns share", async () => {
  const d = await mount();
  const since = Date.now() - 5_000;
  await d.push({ t: "message", id: "s1", message: { role: "assistant", text: "Let me look", thinking: "", toolCalls: [], timestamp: since + 1_000 } });
  await d.push({ t: "modelLoad", ...MODEL, status: "loading", since, untilReply: true });
  expect(row()).toBeNull();
});

test("the previous turn's reply does not hide the line while the new prompt waits for the load", async () => {
  // Completed turn, then `running` and the load: the new prompt enters the transcript only after the load.
  const d = new FakeDaemon({
    sessions: [session({ status: "running" })],
    messages: { s1: [prompt, { role: "assistant", text: "Earlier answer", thinking: "", toolCalls: [], timestamp: 2 }] },
  });
  d.client.start();
  render(wrap(<DaemonProvider client={d.client}>{<Transcript sessionId="s1" />}</DaemonProvider>));
  await settle();
  await d.client.open("s1").catch(() => {});
  await settle();
  await d.push({ t: "modelLoad", ...MODEL, status: "loading", since: Date.now() - 4_000 });
  expect(row()!.textContent).toBe("Загрузка модели…4 с");
});
