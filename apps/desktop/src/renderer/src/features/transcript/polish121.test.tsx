// POLISH-121: a message sent during a turn shows at once after the reply under way, muted, with «Модель увидит
// после текущего ответа»; once the agent takes it, it is an ordinary message in its place, without a copy.
import { cleanup, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { ChatMessage } from "@code-gremlin/client";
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

async function mount(init: { messages: ChatMessage[]; waiting?: ChatMessage[] }, lng?: ReturnType<typeof createI18n>) {
  const d = new FakeDaemon({ sessions: [session({ status: "running" })], messages: { s1: init.messages }, ...(init.waiting ? { waiting: { s1: init.waiting } } : {}) });
  d.client.start();
  render(wrap(<DaemonProvider client={d.client}>{<Transcript sessionId="s1" />}</DaemonProvider>, lng));
  await settle();
  await d.client.open("s1").catch(() => {});
  await settle();
  return d;
}

const first: ChatMessage = { role: "user", text: "find the issues", timestamp: 1 };
const later: ChatMessage = { role: "user", text: "and check the tests", timestamp: 5 };
const waitingBlocks = () => Array.from(document.querySelectorAll<HTMLElement>("[data-waiting]"));

test("a waiting message is last, muted, with the note; once taken it is ordinary, once", async () => {
  const d = await mount({ messages: [first] });
  await d.push({ t: "streamStart", id: "s1" });
  await d.push({ t: "delta", id: "s1", kind: "text", delta: "Reading the code" });
  await d.push({ t: "waiting", id: "s1", messages: [later] });

  const [block] = waitingBlocks();
  expect(waitingBlocks()).toHaveLength(1);
  expect(block!.textContent).toContain("and check the tests");
  expect(block!.textContent).toContain("Модель увидит после текущего ответа");
  // After the reply under way: the last item of the column.
  expect(block!.parentElement!.lastElementChild).toBe(block!);
  expect(screen.getByText("Reading the code")).toBeTruthy();

  // The agent took it: the reply ended, the message is in the transcript, the list follows without it.
  await d.push({ t: "message", id: "s1", message: { role: "assistant", text: "Reading the code", thinking: "", toolCalls: [], timestamp: 4 } });
  await d.push({ t: "message", id: "s1", message: later });
  expect(waitingBlocks()).toHaveLength(0);
  expect(screen.getAllByText("and check the tests")).toHaveLength(1);
  expect(screen.queryByText("Модель увидит после текущего ответа")).toBeNull();
  await d.push({ t: "waiting", id: "s1", messages: [] });
  expect(screen.getAllByText("and check the tests")).toHaveLength(1);
});

test("a snapshot brings the waiting messages (another window, a reconnect); en note", async () => {
  await mount({ messages: [first], waiting: [later] }, createI18n("en"));
  expect(waitingBlocks()).toHaveLength(1);
  expect(waitingBlocks()[0]!.textContent).toContain("The model sees it after the current reply");
});
