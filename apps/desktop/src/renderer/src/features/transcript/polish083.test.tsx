// POLISH-083: under the last reply of each finished turn, on the right, a quiet line «4,2 с · 38 т/с»; hovering it
// shows output tokens, the time to the first token and the number of model requests; «≈» when the count is
// the daemon's estimate. No line under a stopped or failed reply, nor without stats (an older daemon).
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { ChatMessage, TurnStats } from "@code-gremlin/client";
import { DaemonProvider } from "@code-gremlin/client/react";
import { createI18n } from "@/i18n";
import { formatters } from "@/i18n/format";
import { FakeDaemon, session, settle } from "@/features/composer/fakeDaemon.test-util";
import { historyItems } from "./model";
import { Transcript } from "./Transcript";
import { formatDuration, tokensPerSecond, turnStatsText } from "./turnStats";

const ru = createI18n("ru");
const en = createI18n("en");

beforeEach(() => vi.stubGlobal("ResizeObserver", undefined));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const STATS: TurnStats = { durationMs: 4230, outputTokens: 120, generationMs: 3150, firstTokenMs: 820, requests: 2, estimated: false };

const turn = (stats: TurnStats | undefined, extra: Partial<Extract<ChatMessage, { role: "assistant" }>> = {}): ChatMessage[] => [
  { role: "user", text: "find the issues", timestamp: 1 },
  { role: "assistant", text: "Reading.", thinking: "", toolCalls: [{ id: "c1", name: "read", args: { path: "a.ts" } }], timestamp: 2 },
  { role: "toolResult", toolCallId: "c1", toolName: "read", text: "x", isError: false, timestamp: 3 },
  { role: "assistant", text: "Found two.", thinking: "", toolCalls: [], timestamp: 4, ...(stats ? { turnStats: stats } : {}), ...extra },
];

const wrap = (children: ReactNode, lng = ru) => <I18nextProvider i18n={lng}>{children}</I18nextProvider>;

async function mount(messages: ChatMessage[], lng = ru, protocolVersion?: number) {
  const d = new FakeDaemon({ sessions: [session()], messages: { s1: messages }, ...(protocolVersion !== undefined ? { protocolVersion } : {}) });
  d.client.start();
  render(wrap(<DaemonProvider client={d.client}>{<Transcript sessionId="s1" />}</DaemonProvider>, lng));
  await settle();
  await d.client.open("s1").catch(() => {});
  await settle();
  return d;
}

const line = () => document.querySelector<HTMLElement>("[class*='turnStatsText']");

describe("the speed line's text", () => {
  const tRu = ru.t.bind(ru);
  const tEn = en.t.bind(en);
  const fRu = formatters("ru");
  const fEn = formatters("en");

  test("ru: seconds with a tenth, whole tokens per second, a comma for the decimal", () => {
    // 120 tokens over 3,15 s of generation: 38 t/s.
    expect(turnStatsText(STATS, tRu, fRu).line).toBe("4,2 с · 38 т/с");
    expect(turnStatsText(STATS, tRu, fRu).details).toEqual(["Токенов вывода: 120", "До первого токена: 0,8 с", "Запросов к модели: 2"]);
  });

  test("en: a point for the decimal, tok/s", () => {
    expect(turnStatsText(STATS, tEn, fEn).line).toBe("4.2 s · 38 tok/s");
    expect(turnStatsText(STATS, tEn, fEn).details).toEqual(["Output tokens: 120", "To the first token: 0.8 s", "Model requests: 2"]);
  });

  test("an estimated count: «≈» before the speed and in the tooltip", () => {
    const est = { ...STATS, estimated: true };
    expect(turnStatsText(est, tRu, fRu).line).toBe("4,2 с · ≈38 т/с");
    expect(turnStatsText(est, tRu, fRu).details[0]).toBe("Токенов вывода: ≈120 (оценка, сервер не прислал счёт)");
    expect(turnStatsText(est, tEn, fEn).line).toBe("4.2 s · ≈38 tok/s");
  });

  test("slow output keeps a tenth; long turns in whole seconds, then minutes; big counts grouped", () => {
    expect(turnStatsText({ ...STATS, outputTokens: 17, generationMs: 5000 }, tRu, fRu).line).toBe("4,2 с · 3,4 т/с");
    expect(formatDuration(9940, tRu, fRu)).toBe("9,9 с");
    expect(formatDuration(9960, tRu, fRu)).toBe("10 с");
    expect(formatDuration(42_400, tRu, fRu)).toBe("42 с");
    expect(formatDuration(59_600, tRu, fRu)).toBe("1 мин 0 с");
    expect(formatDuration(125_000, tEn, fEn)).toBe("2 min 5 s");
    expect(turnStatsText({ ...STATS, outputTokens: 12345 }, tEn, fEn).details[0]).toBe("Output tokens: 12,345");
  });

  test("no generation time to divide by: the time alone", () => {
    expect(tokensPerSecond({ ...STATS, generationMs: 0 })).toBeNull();
    expect(turnStatsText({ ...STATS, generationMs: 0 }, tRu, fRu).line).toBe("4,2 с");
  });
});

describe("the speed line in the transcript", () => {
  test("under the turn's last reply only, on the right; the tooltip on hover", async () => {
    await mount(turn(STATS));
    const items = historyItems({ messages: turn(STATS), toolCalls: {} });
    expect(items.filter((i) => i.kind === "turnStats").map((i) => i.key)).toEqual(["m3-stats"]);
    expect(items.at(-1)?.kind).toBe("turnStats");
    const el = line()!;
    expect(el.textContent).toBe("4,2 с · 38 т/с");
    expect(screen.queryByRole("tooltip")).toBeNull();
    fireEvent.mouseEnter(el);
    expect(screen.getByRole("tooltip").textContent).toBe("Токенов вывода: 120До первого токена: 0,8 сЗапросов к модели: 2");
    fireEvent.mouseLeave(el);
    expect(screen.queryByRole("tooltip")).toBeNull();
    // Keyboard: the line takes focus and shows the same.
    act(() => el.focus());
    expect(screen.getByRole("tooltip")).toBeTruthy();
    expect(el.getAttribute("aria-label")).toBe("Ход: 4,2 с · 38 т/с. Токенов вывода: 120. До первого токена: 0,8 с. Запросов к модели: 2");
  });

  test("en, with an estimated count", async () => {
    await mount(turn({ ...STATS, estimated: true }), en);
    expect(line()!.textContent).toBe("4.2 s · ≈38 tok/s");
  });

  test("no line under a stopped or failed reply, nor without stats (an older daemon)", async () => {
    await mount(turn(STATS, { error: { code: "aborted" } }));
    expect(line()).toBeNull();
    cleanup();
    await mount(turn(STATS, { error: { code: "llm_error", detail: "boom" } }));
    expect(line()).toBeNull();
    cleanup();
    await mount(turn(undefined), ru, 4);
    expect(line()).toBeNull();
  });

  test("a turn that ends while the session is open gets its line from the daemon's event", async () => {
    const d = await mount(turn(undefined));
    expect(line()).toBeNull();
    await d.push({ t: "turnStats", id: "s1", timestamp: 4, stats: STATS });
    expect(line()!.textContent).toBe("4,2 с · 38 т/с");
  });
});
