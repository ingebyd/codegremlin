// POLISH-088: a reply the daemon stopped because its text repeated itself (`text_loop`). The block says the
// model got stuck in a loop, with the start of the repeated text, in ru and en; the kept text stays above it
// and the code on the right.
import { cleanup, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { ChatMessage, UserError } from "@code-gremlin/client";
import { DaemonProvider } from "@code-gremlin/client/react";
import { createI18n } from "@/i18n";
import { FakeDaemon, session, settle } from "@/features/composer/fakeDaemon.test-util";
import { Transcript } from "./Transcript";
import { turnErrorText } from "./TurnError";

const ru = createI18n("ru");
const en = createI18n("en");

beforeEach(() => vi.stubGlobal("ResizeObserver", undefined));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const wrap = (children: ReactNode, lng = ru) => <I18nextProvider i18n={lng}>{children}</I18nextProvider>;

const SAMPLE = "1. Проверить, что сервер отвечает на запрос";
const looped = (error: UserError): ChatMessage[] => [
  { role: "user", text: "list the steps", timestamp: 1 },
  { role: "assistant", text: `Шаги:\n${SAMPLE}`, thinking: "", toolCalls: [], error, timestamp: 2 },
];

async function mount(messages: ChatMessage[], lng = ru) {
  const d = new FakeDaemon({ sessions: [session()], messages: { s1: messages } });
  d.client.start();
  render(wrap(<DaemonProvider client={d.client}>{<Transcript sessionId="s1" />}</DaemonProvider>, lng));
  await settle();
  await d.client.open("s1").catch(() => {});
  await settle();
  return d;
}

const loop = (params?: Record<string, string | number>): UserError => ({ code: "text_loop", ...(params ? { params } : {}) });

describe("the stop for a text loop in the transcript", () => {
  test("ru: the words and the start of the repeated text, not the code alone", async () => {
    await mount(looped(loop({ repeats: 8, sample: SAMPLE })));
    const block = screen.getByRole("alert");
    expect(block.textContent).toContain(`Модель зациклилась, ответ остановлен. Повторялось: «${SAMPLE}»`);
    expect(block.textContent).toContain("text_loop");
    expect(block.textContent).not.toContain("Ход остановлен из-за ошибки");
    // The reply kept before the second copy is shown.
    expect(screen.getByText(/Шаги:/)).toBeTruthy();
  });

  test("en: the same in English", async () => {
    await mount(looped(loop({ repeats: 8, sample: SAMPLE })), en);
    expect(screen.getByRole("alert").textContent).toContain(`The model got stuck in a loop, the reply was stopped. It kept repeating: “${SAMPLE}”`);
  });
});

describe("turnErrorText for text_loop", () => {
  test("without a sample: the short text", () => {
    expect(turnErrorText(ru.t.bind(ru), loop())).toBe("Модель зациклилась, ответ остановлен");
    expect(turnErrorText(en.t.bind(en), loop({ repeats: 8, sample: "  " }))).toBe("The model got stuck in a loop, the reply was stopped");
  });

  test("the sample is shown as it is (no HTML escaping)", () => {
    expect(turnErrorText(ru.t.bind(ru), loop({ repeats: 8, sample: "a < b && c" }))).toBe("Модель зациклилась, ответ остановлен. Повторялось: «a < b && c»");
  });
});
