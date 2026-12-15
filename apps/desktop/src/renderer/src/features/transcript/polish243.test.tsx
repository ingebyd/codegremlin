// POLISH-243: under a reply the model ended at the reply length limit, a quiet line «Ответ упёрся в лимит длины (N
// токенов)» (or «Модель потратила весь лимит ответа на размышления»), a link to the model's profile and, under the
// transcript's last reply, «Продолжить», which sends «продолжай» to the session. A chip's report says its reply was cut.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { ChatMessage, LengthCut, SessionMeta } from "@code-gremlin/client";
import { DaemonProvider } from "@code-gremlin/client/react";
import { createI18n } from "@/i18n";
import { formatters } from "@/i18n/format";
import { FakeDaemon, session, settle } from "@/features/composer/fakeDaemon.test-util";
import { settingsActions, useSettingsStore } from "@/features/settings/settingsStore";
import { historyItems } from "./model";
import { lengthCutText } from "./LengthCutLine";
import { Transcript } from "./Transcript";

const ru = createI18n("ru");
const en = createI18n("en");

beforeEach(() => vi.stubGlobal("ResizeObserver", undefined));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  settingsActions.close();
});

const cutReply = (cut: LengthCut | undefined, extra: Partial<Extract<ChatMessage, { role: "assistant" }>> = {}): ChatMessage => ({
  role: "assistant",
  text: "План такой: сначала посмотреть",
  thinking: "",
  toolCalls: [],
  timestamp: 2,
  ...(cut ? { lengthCut: cut } : {}),
  ...extra,
});

const wrap = (children: ReactNode, lng = ru) => <I18nextProvider i18n={lng}>{children}</I18nextProvider>;

async function mount(messages: ChatMessage[], lng = ru, over: Partial<SessionMeta> = {}) {
  const d = new FakeDaemon({ sessions: [session(over)], messages: { s1: messages } });
  d.client.start();
  render(wrap(<DaemonProvider client={d.client}>{<Transcript sessionId="s1" />}</DaemonProvider>, lng));
  await settle();
  await d.client.open("s1").catch(() => {});
  await settle();
  return d;
}

const line = () => document.querySelector<HTMLElement>("[data-length-cut]");

describe("the line's text", () => {
  test("ru and en: the limit with its tokens grouped and the right plural; reasoning said plainly", () => {
    const tRu = ru.t.bind(ru);
    const tEn = en.t.bind(en);
    const fRu = formatters("ru");
    const fEn = formatters("en");
    expect(lengthCutText(tRu, fRu, { tokens: 8192 })).toBe("Ответ упёрся в лимит длины (8 192 токена)");
    expect(lengthCutText(tRu, fRu, { tokens: 4096 })).toBe("Ответ упёрся в лимит длины (4 096 токенов)");
    expect(lengthCutText(tRu, fRu, { tokens: 8192, reasoning: true })).toBe("Модель потратила весь лимит ответа (8 192 токена) на размышления");
    expect(lengthCutText(tRu, fRu, {})).toBe("Ответ упёрся в лимит длины");
    expect(lengthCutText(tRu, fRu, { reasoning: true })).toBe("Модель потратила весь лимит ответа на размышления");
    expect(lengthCutText(tEn, fEn, { tokens: 8192 })).toBe("The reply hit the length limit (8,192 tokens)");
    expect(lengthCutText(tEn, fEn, { tokens: 8192, reasoning: true })).toBe("The model spent the whole reply limit (8,192 tokens) on reasoning");
  });

  test("the item goes right under the cut reply, before the turn's stats; none on a normal or failed reply", () => {
    const stats = { durationMs: 10, outputTokens: 5, generationMs: 5, firstTokenMs: 1, requests: 1, estimated: false };
    const kinds = (m: ChatMessage) => historyItems({ sessionId: "s1", messages: [{ role: "user", text: "go", timestamp: 1 }, m], toolCalls: {}, streaming: null } as never).map((x) => x.kind);
    expect(kinds(cutReply({ tokens: 10 }, { turnStats: stats }))).toEqual(["user", "text", "lengthCut", "turnStats"]);
    expect(kinds(cutReply(undefined, { turnStats: stats }))).toEqual(["user", "text", "turnStats"]);
    expect(kinds(cutReply({ tokens: 10 }, { error: { code: "llm_error" } }))).not.toContain("lengthCut");
  });
});

describe("the line in the transcript", () => {
  test("under the last reply: the text, «Настройки модели» and «Продолжить», which sends «продолжай»", async () => {
    const d = await mount([{ role: "user", text: "объясни", timestamp: 1 }, cutReply({ tokens: 8192 })]);
    expect(line()?.textContent).toContain("Ответ упёрся в лимит длины (8 192 токена)");
    fireEvent.click(screen.getByRole("button", { name: "Настройки модели" }));
    expect(useSettingsStore.getState()).toMatchObject({ open: true, section: "profiles", profile: { connectionId: "local", modelId: "qwen3.8-27b" } });
    const go = screen.getByRole("button", { name: "Продолжить" });
    expect((go as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(go);
    expect(d.of("prompt")).toEqual([expect.objectContaining({ t: "prompt", id: "s1", text: "продолжай" })]);
    // Sent once: the button waits for the turn.
    expect((screen.getByRole("button", { name: "Продолжить" }) as HTMLButtonElement).disabled).toBe(true);
  });

  test("the whole limit on reasoning: said plainly", async () => {
    await mount([{ role: "user", text: "go", timestamp: 1 }, cutReply({ tokens: 8192, reasoning: true }, { text: "Sure", thinking: "x".repeat(500) })]);
    expect(line()?.textContent).toContain("Модель потратила весь лимит ответа (8 192 токена) на размышления");
    expect(line()?.dataset.lengthCut).toBe("reasoning");
  });

  test("English UI: English strings, «continue» sent", async () => {
    const d = await mount([{ role: "user", text: "go", timestamp: 1 }, cutReply({ tokens: 300 })], en);
    expect(line()?.textContent).toContain("The reply hit the length limit (300 tokens)");
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect(d.of("prompt")).toEqual([expect.objectContaining({ text: "continue" })]);
  });

  test("an older cut reply keeps its line and link, but only the last reply has «Продолжить»", async () => {
    await mount([
      { role: "user", text: "go", timestamp: 1 },
      cutReply({ tokens: 100 }),
      { role: "user", text: "продолжай", timestamp: 3 },
      { role: "assistant", text: "Готово.", thinking: "", toolCalls: [], timestamp: 4 },
    ]);
    expect(line()).not.toBeNull();
    expect(screen.getByRole("button", { name: "Настройки модели" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Продолжить" })).toBeNull();
  });

  test("a model change after the cut reply keeps «Продолжить» (codex round 1)", async () => {
    await mount([
      { role: "user", text: "go", timestamp: 1 },
      cutReply({ tokens: 100 }),
      { role: "modelChange", from: { connectionId: "local", modelId: "a" }, to: { connectionId: "local", modelId: "qwen3.8-27b" }, timestamp: 5 },
    ]);
    expect((screen.getByRole("button", { name: "Продолжить" }) as HTMLButtonElement).disabled).toBe(false);
  });

  test("a deleted chip's last result after the cut reply keeps «Продолжить» (codex round 2)", async () => {
    await mount([
      { role: "user", text: "go", timestamp: 1 },
      cutReply({ tokens: 100 }),
      { role: "user", text: "The task was deleted.", timestamp: 5, origin: { kind: "taskReport", taskId: "c1", title: "Чип", status: "deleted", branch: null, recap: "" } },
    ]);
    expect((screen.getByRole("button", { name: "Продолжить" }) as HTMLButtonElement).disabled).toBe(false);
  });

  test("while a turn is under way «Продолжить» waits", async () => {
    await mount([{ role: "user", text: "go", timestamp: 1 }, cutReply({ tokens: 100 })], ru, { status: "running" });
    expect((screen.getByRole("button", { name: "Продолжить" }) as HTMLButtonElement).disabled).toBe(true);
  });
});

describe("a chip's report in its parent", () => {
  test("a cut reply is said under the result", async () => {
    await mount([
      {
        role: "user",
        text: "The task finished.",
        timestamp: 1,
        origin: { kind: "taskReport", taskId: "c1", title: "Чип", status: "done", branch: null, recap: "Половина отв", lengthCut: { tokens: 8192 } },
      },
    ]);
    expect(screen.getByText("Ответ чипа обрезан по лимиту длины")).toBeTruthy();
  });

  test("a subagent's report names the subagent, not a chip (REL-242)", async () => {
    await mount([
      {
        role: "user",
        text: "The subagent finished.",
        timestamp: 1,
        origin: { kind: "taskReport", taskId: "c1", title: "Поиск", subagent: true, status: "done", branch: null, recap: "Половина отв", lengthCut: { tokens: 8192 } },
      },
    ]);
    expect(screen.getByText("Ответ субагента обрезан по лимиту длины")).toBeTruthy();
    expect(screen.queryByText("Ответ чипа обрезан по лимиту длины")).toBeNull();
  });
});
