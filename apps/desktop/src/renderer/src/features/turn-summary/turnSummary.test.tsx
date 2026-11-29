// CHAT-100: the end-of-turn summary (DESIGN-SPEC 5.5 element 02): the block at the turn's end, without «Не проверено»
// when the agent said nothing, the decision's buttons that send the option, inactive after the answer, and no tool row
// for `turn_summary`.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { afterEach, describe, expect, test } from "vitest";
import type { ChatMessage, TurnSummary } from "@code-gremlin/client";
import { DaemonProvider } from "@code-gremlin/client/react";
import { createI18n } from "@/i18n";
import { FakeDaemon, session, settle } from "@/features/composer/fakeDaemon.test-util";
import { Transcript } from "@/features/transcript";
import { withSummaries, type TranscriptItem } from "@/features/transcript/model";
import { chosenOption, TurnSummaryBlock, TurnSummaryContext } from "./TurnSummaryBlock";

const ru = createI18n("ru");
const en = createI18n("en");

const FULL: TurnSummary = {
  changed: "Resume работает: клиент получает хвост событий с lastSeq.",
  unverified: "Ручной перезапуск в GUI не проверял.",
  decision: { question: "Закоммитить в agent/daemon-protocol?", options: ["Коммит", "Не сейчас"] },
};

const summaryCall = (id: string, args: unknown) => ({ id, name: "turn_summary", args });
const summaryResult = (id: string, summary: TurnSummary, timestamp: number): ChatMessage => ({
  role: "toolResult",
  toolCallId: id,
  toolName: "turn_summary",
  text: "Summary shown to the user.",
  isError: false,
  timestamp,
  summary,
});

/** A turn that read a file, said something and ended with a summary. */
const turn = (summary: TurnSummary): ChatMessage[] => [
  { role: "user", text: "сделай resume", timestamp: 1 },
  { role: "assistant", text: "Читаю.", thinking: "", toolCalls: [{ id: "r1", name: "read", args: { path: "a.ts" } }], timestamp: 2 },
  { role: "toolResult", toolCallId: "r1", toolName: "read", text: "x", isError: false, timestamp: 3 },
  { role: "assistant", text: "Готово.", thinking: "", toolCalls: [summaryCall("t1", summary)], timestamp: 4 },
  summaryResult("t1", summary, 5),
  { role: "assistant", text: "", thinking: "", toolCalls: [], timestamp: 6 },
];

const block = () => document.querySelector<HTMLElement>("section[aria-label='Итог хода']");
const option = (name: string) => screen.getByRole("button", { name });

async function mount(d: FakeDaemon) {
  const view = render(
    <I18nextProvider i18n={ru}>
      <DaemonProvider client={d.client}>
        <Transcript sessionId="s1" />
      </DaemonProvider>
    </I18nextProvider>,
  );
  await settle();
  await act(async () => {
    await d.client.open("s1").catch(() => {});
  });
  await settle();
  return view;
}

afterEach(() => cleanup());

describe("TurnSummaryBlock", () => {
  test("what changed and what was not verified; the decision's question and buttons, the first one primary", () => {
    const sent: string[] = [];
    render(
      <I18nextProvider i18n={ru}>
        <TurnSummaryContext.Provider value={{ canSend: true, send: (o) => (sent.push(o), true) }}>
          <TurnSummaryBlock summary={FULL} open />
        </TurnSummaryContext.Provider>
      </I18nextProvider>,
    );
    expect(block()!.textContent).toContain(FULL.changed);
    expect(block()!.textContent).toContain("Не проверено: Ручной перезапуск в GUI не проверял.");
    expect(screen.getByText(FULL.decision!.question)).toBeTruthy();
    expect(option("Коммит").className).toContain("primary");
    expect(option("Не сейчас").className).not.toContain("primary");
    fireEvent.click(option("Не сейчас"));
    expect(sent).toEqual(["Не сейчас"]);
    // Sent once: the buttons wait for the next turn.
    expect((option("Коммит") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(option("Коммит"));
    expect(sent).toEqual(["Не сейчас"]);
  });

  test("without `unverified` and `decision`: only what changed, no buttons", () => {
    render(
      <I18nextProvider i18n={ru}>
        <TurnSummaryBlock summary={{ changed: "Поправил опечатку." }} open />
      </I18nextProvider>,
    );
    expect(block()!.textContent).toBe("Поправил опечатку.");
    expect(screen.queryByText(/Не проверено/)).toBeNull();
    expect(screen.queryAllByRole("button")).toHaveLength(0);
  });

  test("answered: the buttons are inactive, the chosen one marked", () => {
    render(
      <I18nextProvider i18n={ru}>
        <TurnSummaryContext.Provider value={{ canSend: true, send: () => true }}>
          <TurnSummaryBlock summary={FULL} answer=" коммит " open={false} />
        </TurnSummaryContext.Provider>
      </I18nextProvider>,
    );
    expect((option("Коммит") as HTMLButtonElement).disabled).toBe(true);
    expect(option("Коммит").getAttribute("aria-pressed")).toBe("true");
    expect(option("Не сейчас").getAttribute("aria-pressed")).toBe("false");
    expect(chosenOption(["a", "b"], "other")).toBe(-1);
  });

  test("English texts", () => {
    render(
      <I18nextProvider i18n={en}>
        <TurnSummaryBlock summary={{ changed: "x", unverified: "y" }} open />
      </I18nextProvider>,
    );
    expect(document.querySelector("section[aria-label='Turn summary']")!.textContent).toContain("Not verified: y");
  });
});

describe("withSummaries", () => {
  const items = (): TranscriptItem[] => [
    { kind: "user", key: "m0", text: "a" },
    { kind: "summaryCall", key: "1:t0", callId: "t0", summary: { changed: "old" } },
    { kind: "summaryCall", key: "1:t1", callId: "t1", summary: FULL },
    { kind: "text", key: "m3-text", text: "done", live: false },
    { kind: "turnStats", key: "m3-stats", stats: { durationMs: 1, outputTokens: 1 } as never },
    { kind: "user", key: "m4", text: "Коммит" },
    { kind: "text", key: "m5-text", text: "next", live: false },
  ];

  test("the calls leave the items; the turn's last summary goes at its end, before its tail; the next message answers it", () => {
    const out = withSummaries(items());
    expect(out.map((x) => x.kind)).toEqual(["user", "text", "turnSummary", "turnStats", "user", "text"]);
    expect(out[2]).toEqual({ kind: "turnSummary", key: "summary-m0", summary: FULL, answer: "Коммит", open: false });
  });

  test("TALK-122: chips' notes before the next message do not hide the answer", () => {
    const base = items();
    const note: TranscriptItem = {
      kind: "taskNote",
      key: "m4n",
      note: { kind: "taskNote", taskId: "c1", title: "Чип", text: "Начал ревью" },
      at: 1,
      source: { kind: "chip", sessionId: "c1", title: "Чип" },
    };
    const out = withSummaries([...base.slice(0, 5), note, ...base.slice(5)]);
    expect(out.find((x) => x.kind === "turnSummary")).toMatchObject({ answer: "Коммит", open: false });
    // Notes after the last turn leave its summary open.
    expect(withSummaries([...base.slice(0, 5), note]).find((x) => x.kind === "turnSummary")).toMatchObject({ open: true });
  });

  test("the last turn's summary is open; a call without its result yet shows nothing", () => {
    const out = withSummaries(items().slice(0, 5));
    expect(out.find((x) => x.kind === "turnSummary")).toMatchObject({ open: true });
    expect(out.find((x) => x.kind === "turnSummary")).not.toHaveProperty("answer");
    const pending = withSummaries([{ kind: "user", key: "m0", text: "a" }, { kind: "summaryCall", key: "1:t1", callId: "t1" }]);
    expect(pending.map((x) => x.kind)).toEqual(["user"]);
  });
});

describe("connected", () => {
  test("the block ends the turn, no tool row for `turn_summary`; a click sends the option as the next message", async () => {
    const d = new FakeDaemon({ sessions: [session({ status: "done" })], messages: { s1: turn(FULL) } });
    await mount(d);
    expect(screen.queryByText(/turn_summary/)).toBeNull();
    // The step group has the read only.
    expect(screen.getByRole("button", { name: /^Прочитал 1 файл/ })).toBeTruthy();
    const b = block()!;
    const last = screen.getByText("Готово.");
    expect(last.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    fireEvent.click(option("Коммит"));
    await settle();
    expect(d.of("prompt").map((m) => m.text)).toEqual(["Коммит"]);
    expect((option("Не сейчас") as HTMLButtonElement).disabled).toBe(true);

    // The next turn starts with the user's message: the buttons stay inactive, «Коммит» marked.
    await d.push({ t: "message", id: "s1", message: { role: "user", text: "Коммит", timestamp: 7 } });
    await d.push({ t: "session", session: session({ status: "running" }) });
    await d.push({ t: "message", id: "s1", message: { role: "assistant", text: "Коммичу.", thinking: "", toolCalls: [], timestamp: 8 } });
    await d.push({ t: "session", session: session({ status: "done" }) });
    await settle();
    expect(option("Коммит").getAttribute("aria-pressed")).toBe("true");
    expect((option("Коммит") as HTMLButtonElement).disabled).toBe(true);
    expect(d.of("prompt")).toHaveLength(1);
  });

  test("a message the daemon refuses: the buttons are active again", async () => {
    const d = new FakeDaemon({ sessions: [session({ status: "done" })], messages: { s1: turn(FULL) } });
    await mount(d);
    fireEvent.click(option("Коммит"));
    await settle();
    expect((option("Коммит") as HTMLButtonElement).disabled).toBe(true);
    const reqId = (d.of("prompt")[0] as { reqId?: string }).reqId!;
    await d.push({ t: "error", reqId, code: "worktree_missing", params: { id: "s1" } } as never);
    await settle();
    expect((option("Коммит") as HTMLButtonElement).disabled).toBe(false);
    expect(option("Коммит").getAttribute("aria-pressed")).toBe("false");
  });

  test("while a turn runs the buttons are inactive", async () => {
    const d = new FakeDaemon({ sessions: [session({ status: "running" })], messages: { s1: turn(FULL) } });
    await mount(d);
    expect((option("Коммит") as HTMLButtonElement).disabled).toBe(true);
  });

  test("no call, no block; a failed call stays a tool row", async () => {
    const failed: ChatMessage[] = [
      { role: "user", text: "go", timestamp: 1 },
      { role: "assistant", text: "", thinking: "", toolCalls: [summaryCall("t9", { changed: "" })], timestamp: 2 },
      { role: "toolResult", toolCallId: "t9", toolName: "turn_summary", text: "turn_summary: `changed` must not be empty", isError: true, timestamp: 3 },
      { role: "assistant", text: "ok", thinking: "", toolCalls: [], timestamp: 4 },
    ];
    const d = new FakeDaemon({ sessions: [session({ status: "done" })], messages: { s1: failed } });
    await mount(d);
    expect(block()).toBeNull();
    const group = screen.getByRole("button", { name: /Вызвал 1 инструмент/ });
    fireEvent.click(group);
    expect(document.body.textContent).toContain("turn_summary");
  });
});
