// COMPACT-063: a tool result the model got cut (its step did not fit the model's window). The row says so,
// the open output says what the model got, and the output itself is the whole result. The mark comes with
// the snapshot and live (`toolResultTruncated`).
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { ChatMessage } from "@code-gremlin/client";
import { DaemonProvider } from "@code-gremlin/client/react";
import { createI18n } from "@/i18n";
import { FakeDaemon, session, settle } from "@/features/composer/fakeDaemon.test-util";
import { Transcript } from "./Transcript";
import { resetStepGroups } from "./StepGroup";

const ru = createI18n("ru");
const en = createI18n("en");

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", undefined);
  // The rows themselves: every step group (POLISH-087) starts open.
  resetStepGroups(true);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const wrap = (children: ReactNode, lng = ru) => <I18nextProvider i18n={lng}>{children}</I18nextProvider>;

const FULL = Array.from({ length: 30 }, (_, i) => `${i + 1}\tline ${i + 1}`).join("\n");
const CUT = { totalChars: 12_345, removedChars: 9_876, removedLines: 210, removedImages: 0, window: 32_768 };

const call: ChatMessage = { role: "assistant", text: "", thinking: "", toolCalls: [{ id: "c1", name: "read", args: { path: "notes1.md" } }], timestamp: 1 };
const result = (extra: Partial<Extract<ChatMessage, { role: "toolResult" }>> = {}): ChatMessage => ({
  role: "toolResult",
  toolCallId: "c1",
  toolName: "read",
  text: FULL,
  isError: false,
  timestamp: 2,
  ...extra,
});

async function mount(messages: ChatMessage[], lng = ru) {
  const d = new FakeDaemon({ sessions: [session()], messages: { s1: messages } });
  d.client.start();
  render(wrap(<DaemonProvider client={d.client}>{<Transcript sessionId="s1" />}</DaemonProvider>, lng));
  await settle();
  await d.client.open("s1").catch(() => {});
  await settle();
  return d;
}

const row = () => screen.getByText("notes1.md").closest("button")!;

describe("a result the model got cut", () => {
  test("from the snapshot: a mark on the row; open, the numbers above the whole output", async () => {
    await mount([call, result({ truncated: CUT })]);
    expect(row().textContent).toContain("модели ушло не всё");
    fireEvent.click(row());
    const note = screen.getByRole("note");
    // Numbers as the language writes them (thin or no-break spaces in Russian).
    expect(note.textContent!.replace(/[\u00a0\u202f]/g, " ")).toBe(
      "Результаты этого шага не поместились в окно модели (32 768 токенов). Модель получила начало и конец, середину убрали (строк: 210, символов: 9 876 из 12 345). Ниже полный результат",
    );
    // The user sees all of it.
    const out = note.nextElementSibling!.textContent!;
    expect(out).toContain("30\tline 30");
    expect(out).toContain("15\tline 15");
  });

  test("a result the model got whole has no mark", async () => {
    await mount([call, result()]);
    expect(row().textContent).not.toContain("модели ушло не всё");
    fireEvent.click(row());
    expect(screen.queryByRole("note")).toBeNull();
  });

  test("live: the mark comes with the event; images the model did not get are counted (English)", async () => {
    const d = await mount([call, result()], en);
    expect(row().textContent).not.toContain("model got part of it");
    await d.push({ t: "toolResultTruncated", id: "s1", toolCallId: "c1", resultIndex: 0, truncation: { ...CUT, removedImages: 2 } });
    await settle();
    expect(row().textContent).toContain("model got part of it");
    fireEvent.click(row());
    expect(screen.getByRole("note").textContent).toContain("The model did not get 2 images of the result");
    expect(screen.getByRole("note").textContent).toContain("(lines: 210, characters: 9,876 of 12,345)");
  });

  test("an event for another result (the id does not match its place) changes nothing", async () => {
    const d = await mount([call, result()]);
    await d.push({ t: "toolResultTruncated", id: "s1", toolCallId: "other", resultIndex: 0, truncation: CUT });
    await settle();
    expect(row().textContent).not.toContain("модели ушло не всё");
  });
});
