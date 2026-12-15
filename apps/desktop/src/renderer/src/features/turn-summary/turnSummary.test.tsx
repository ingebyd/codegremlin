// CHAT-100: the end-of-turn summary (DESIGN-SPEC 5.5 element 02): the block at the turn's end, without «Не проверено»
// when the agent said nothing, the decision's buttons that send the option, inactive after the answer, and no tool row
// for `turn_summary`. POLISH-221: while the turn still runs a click queues the option in the composer's queue.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { ChatMessage, TurnSummary } from "@code-gremlin/client";
import { DaemonProvider } from "@code-gremlin/client/react";
import { createI18n } from "@/i18n";
import { FakeDaemon, session, settle } from "@/features/composer/fakeDaemon.test-util";
import { QueueDispatcher } from "@/features/composer/QueueDispatcher";
import { useQueueStore } from "@/features/composer/queue";
import { SessionComposer } from "@/features/composer/SessionComposer";
import { useSessionDrafts } from "@/features/composer/draft";
import { Transcript } from "@/features/transcript";
import { withSummaries, type TranscriptItem } from "@/features/transcript/model";
import { useOpenSummaries, useSummaryAnswers } from "./answers";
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

beforeEach(() => {
  useQueueStore.setState({ queues: {} });
  useSummaryAnswers.setState({ sent: {} });
  useOpenSummaries.setState({ open: {} });
  useSessionDrafts.setState({ drafts: {} });
});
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

  test("POLISH-221: an option queued while the turn runs is marked, the buttons inactive until it leaves the queue", () => {
    const calls: string[] = [];
    const ui = (queued: string | null) => (
      <I18nextProvider i18n={ru}>
        <TurnSummaryContext.Provider value={{ canSend: true, queued, send: (o) => (calls.push(o), "queued") }}>
          <TurnSummaryBlock summary={FULL} open />
        </TurnSummaryContext.Provider>
      </I18nextProvider>
    );
    const view = render(ui(null));
    fireEvent.click(option("Не сейчас"));
    expect(calls).toEqual(["Не сейчас"]);
    view.rerender(ui("Не сейчас"));
    expect(option("Не сейчас").getAttribute("aria-pressed")).toBe("true");
    expect((option("Коммит") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(option("Коммит"));
    expect(calls).toHaveLength(1);
    // Taken out of the queue: active again, nothing marked.
    view.rerender(ui(null));
    expect((option("Коммит") as HTMLButtonElement).disabled).toBe(false);
    expect(option("Не сейчас").getAttribute("aria-pressed")).toBe("false");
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
    expect(out[2]).toEqual({ kind: "turnSummary", key: "summary-m0", call: "1:t1", summary: FULL, answer: "Коммит", open: false });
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

  describe("REL-242: the answer taken back while it waited", () => {
    const answer = (timestamp: number, waitingId: string): ChatMessage => ({ role: "user", text: "Коммит", timestamp, waitingId });
    const disabled = (name: string) => (option(name) as HTMLButtonElement).disabled;

    test("sent at once: the buttons are active again, the choice is not marked", async () => {
      const d = new FakeDaemon({ sessions: [session({ status: "done" })], messages: { s1: turn(FULL) } });
      await mount(d);
      fireEvent.click(option("Коммит"));
      await settle();
      const mine = answer(Date.now(), "w1");
      const same = answer(Date.now() + 1, "w2");
      await d.push({ t: "waiting", id: "s1", messages: [mine, same] });
      // Another message, then one with the same words: the answer still waits.
      await d.push({ t: "waiting", id: "s1", messages: [mine, same], removed: { role: "user", text: "другое", timestamp: Date.now() } });
      await d.push({ t: "waiting", id: "s1", messages: [mine], removed: same });
      expect(disabled("Не сейчас")).toBe(true);
      await d.push({ t: "waiting", id: "s1", messages: [], removed: mine });
      expect(disabled("Коммит")).toBe(false);
      expect(disabled("Не сейчас")).toBe(false);
      expect(option("Коммит").getAttribute("aria-pressed")).toBe("false");
      fireEvent.click(option("Не сейчас"));
      await settle();
      expect(d.of("prompt").map((m) => m.text)).toEqual(["Коммит", "Не сейчас"]);
    });

    test("sent from the queue: its mark goes, also while the transcript is not shown", async () => {
      const d = new FakeDaemon({ sessions: [session({ status: "done" })] });
      render(
        <DaemonProvider client={d.client}>
          <QueueDispatcher />
        </DaemonProvider>,
      );
      await settle();
      act(() => useSummaryAnswers.getState().mark("s1", { summary: "x", option: "Коммит", reqId: "r1", sentAt: Date.now() }));
      await d.push({ t: "waiting", id: "s2", messages: [], removed: answer(Date.now(), "w1") });
      expect(useSummaryAnswers.getState().sent).toHaveProperty("s1");
      // The same words taken back while the answer still waits, with the transcript closed (codex round 1).
      await d.push({ t: "waiting", id: "s1", messages: [answer(Date.now(), "w1")], removed: answer(Date.now(), "w2") });
      expect(useSummaryAnswers.getState().sent).toHaveProperty("s1");
      // A picture with the same words is not a copy of the answer (codex round 2).
      const picture = { ...answer(Date.now(), "w3"), images: [{ name: "a.png", mimeType: "image/png", bytes: 3 }] } as ChatMessage;
      await d.push({ t: "waiting", id: "s1", messages: [], removed: picture });
      expect(useSummaryAnswers.getState().sent).toHaveProperty("s1");
      await d.push({ t: "waiting", id: "s1", messages: [picture], removed: answer(Date.now(), "w1") });
      expect(useSummaryAnswers.getState().sent).toEqual({});
    });
  });

  describe("POLISH-221: while the turn still runs the option joins the composer's queue", () => {
    /** The bug's turn: `turn_summary` called beside a long tool that is still running. */
    const runningTurn: ChatMessage[] = [
      { role: "user", text: "нарисуй", timestamp: 1 },
      { role: "assistant", text: "Рисую.", thinking: "", toolCalls: [summaryCall("t1", FULL), { id: "g1", name: "image_generate", args: { prompt: "кот" } }], timestamp: 2 },
      summaryResult("t1", FULL, 3),
    ];
    const disabled = (name: string) => (option(name) as HTMLButtonElement).disabled;
    const queued = () => useQueueStore.getState().queues.s1 ?? [];
    /** The long tool finishes and the agent says its last word: the turn is over. */
    async function endTurn(d: FakeDaemon, status: "done" | "stopped" = "done") {
      await d.push({ t: "message", id: "s1", message: { role: "toolResult", toolCallId: "g1", toolName: "image_generate", text: "ok", isError: false, timestamp: 4 } });
      await d.push({ t: "message", id: "s1", message: { role: "assistant", text: "Готово.", thinking: "", toolCalls: [], timestamp: 5, turnStats: { durationMs: 1, outputTokens: 1 } as never } });
      await d.push({ t: "session", session: session({ status }) });
      await settle();
    }

    async function mountAll(d: FakeDaemon) {
      const view = render(
        <I18nextProvider i18n={ru}>
          <DaemonProvider client={d.client}>
            <QueueDispatcher />
            <Transcript sessionId="s1" />
            <SessionComposer sessionId="s1" />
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

    test("the buttons are active; a click queues the option, marks it, and it is sent when the turn ends", async () => {
      const d = new FakeDaemon({ sessions: [session({ status: "running" })], messages: { s1: runningTurn } });
      await mountAll(d);
      expect(disabled("Коммит")).toBe(false);
      expect(disabled("Не сейчас")).toBe(false);

      fireEvent.click(option("Коммит"));
      await settle();
      // Not sent: it waits in the composer's queue, where the user sees it.
      expect(d.of("prompt")).toHaveLength(0);
      expect(queued().map((m) => m.text)).toEqual(["Коммит"]);
      expect(screen.getByText("1 сообщение в очереди")).toBeTruthy();
      expect(option("Коммит").getAttribute("aria-pressed")).toBe("true");
      expect(option("Не сейчас").getAttribute("aria-pressed")).toBe("false");
      // A second click on the same summary does nothing.
      expect(disabled("Коммит")).toBe(true);
      expect(disabled("Не сейчас")).toBe(true);
      fireEvent.click(option("Не сейчас"));
      fireEvent.click(option("Коммит"));
      expect(queued()).toHaveLength(1);

      // The turn ends: the queue sends it. Until the next turn shows the buttons stay as they were.
      await endTurn(d);
      expect(d.of("prompt").map((m) => m.text)).toEqual(["Коммит"]);
      expect(queued()).toHaveLength(0);
      expect(disabled("Коммит")).toBe(true);
      expect(disabled("Не сейчас")).toBe(true);
      expect(option("Коммит").getAttribute("aria-pressed")).toBe("true");

      await d.push({ t: "message", id: "s1", message: { role: "user", text: "Коммит", timestamp: 7 } });
      await d.push({ t: "session", session: session({ status: "running" }) });
      await settle();
      expect(disabled("Коммит")).toBe(true);
      expect(option("Коммит").getAttribute("aria-pressed")).toBe("true");
      expect(d.of("prompt")).toHaveLength(1);
      expect(Object.keys(useSummaryAnswers.getState().sent)).toHaveLength(0);
    });

    test("taken out of the queue: the buttons are active again, another option can be queued", async () => {
      const d = new FakeDaemon({ sessions: [session({ status: "running" })], messages: { s1: runningTurn } });
      await mountAll(d);
      fireEvent.click(option("Коммит"));
      await settle();
      expect(disabled("Не сейчас")).toBe(true);

      fireEvent.click(screen.getByRole("button", { name: "Убрать из очереди" }));
      await settle();
      expect(queued()).toHaveLength(0);
      expect(disabled("Коммит")).toBe(false);
      expect(disabled("Не сейчас")).toBe(false);
      expect(option("Коммит").getAttribute("aria-pressed")).toBe("false");

      fireEvent.click(option("Не сейчас"));
      await settle();
      expect(queued().map((m) => m.text)).toEqual(["Не сейчас"]);
      expect(option("Не сейчас").getAttribute("aria-pressed")).toBe("true");
      // «Изменить» takes it into the draft: not queued any more either.
      fireEvent.click(screen.getByRole("button", { name: "Изменить" }));
      await settle();
      expect(disabled("Не сейчас")).toBe(false);
      expect(d.of("prompt")).toHaveLength(0);
    });

    test("a free session sends at once, nothing is queued", async () => {
      const d = new FakeDaemon({ sessions: [session({ status: "done" })], messages: { s1: turn(FULL) } });
      await mountAll(d);
      expect(disabled("Коммит")).toBe(false);
      fireEvent.click(option("Коммит"));
      await settle();
      expect(d.of("prompt").map((m) => m.text)).toEqual(["Коммит"]);
      expect(queued()).toHaveLength(0);
      expect(disabled("Не сейчас")).toBe(true);
    });

    test("no connection: the buttons are inactive, during a turn and after it", async () => {
      for (const status of ["running", "done"] as const) {
        const d = new FakeDaemon({ sessions: [session({ status })], messages: { s1: status === "running" ? runningTurn : turn(FULL) } });
        await mountAll(d);
        expect(disabled("Коммит")).toBe(false);
        act(() => d.client.stop());
        await settle();
        expect(disabled("Коммит")).toBe(true);
        expect(disabled("Не сейчас")).toBe(true);
        fireEvent.click(option("Коммит"));
        expect(queued()).toHaveLength(0);
        expect(d.of("prompt")).toHaveLength(0);
        cleanup();
      }
    });

    test("the queued option the daemon refuses: the buttons are active again", async () => {
      const d = new FakeDaemon({ sessions: [session({ status: "running" })], messages: { s1: runningTurn } });
      await mountAll(d);
      fireEvent.click(option("Коммит"));
      await endTurn(d);
      expect(disabled("Коммит")).toBe(true);
      const reqId = (d.of("prompt")[0] as { reqId?: string }).reqId!;
      // Another message's refusal is not this one's.
      await d.push({ t: "error", reqId: "other", code: "worktree_missing", params: { id: "s1" } } as never);
      await settle();
      expect(disabled("Коммит")).toBe(true);
      await d.push({ t: "error", reqId, code: "worktree_missing", params: { id: "s1" } } as never);
      await settle();
      expect(disabled("Коммит")).toBe(false);
      expect(option("Коммит").getAttribute("aria-pressed")).toBe("false");
    });

    test("a second `turn_summary` in the same turn is another question: the first one's queued answer does not hold it", async () => {
      const d = new FakeDaemon({ sessions: [session({ status: "running" })], messages: { s1: runningTurn } });
      await mountAll(d);
      fireEvent.click(option("Коммит"));
      await settle();
      expect(disabled("Коммит")).toBe(true);
      const again: TurnSummary = { changed: "Ещё правка.", decision: { question: "Запушить?", options: ["Пуш", "Коммит"] } };
      await d.push({ t: "message", id: "s1", message: { role: "assistant", text: "", thinking: "", toolCalls: [summaryCall("t2", again)], timestamp: 4 } });
      await d.push({ t: "message", id: "s1", message: summaryResult("t2", again, 5) });
      await settle();
      expect(screen.getByText("Запушить?")).toBeTruthy();
      expect(disabled("Пуш")).toBe(false);
      expect(option("Коммит").getAttribute("aria-pressed")).toBe("false");
    });

    test("REL-224: a queued answer never goes as the answer to a newer question; it waits in the queue and says why", async () => {
      const d = new FakeDaemon({ sessions: [session({ status: "running" })], messages: { s1: runningTurn } });
      await mountAll(d);
      fireEvent.click(option("Коммит"));
      await settle();
      // The turn asks another question with the same option before it ends.
      const again: TurnSummary = { changed: "Ещё правка.", decision: { question: "Запушить?", options: ["Коммит", "Пуш"] } };
      await d.push({ t: "message", id: "s1", message: { role: "assistant", text: "", thinking: "", toolCalls: [summaryCall("t2", again)], timestamp: 4 } });
      await d.push({ t: "message", id: "s1", message: summaryResult("t2", again, 5) });
      await settle();
      expect(option("Коммит").getAttribute("aria-pressed")).toBe("false");
      expect(screen.getByText("Ответ на прежний вопрос итога хода: сам не уйдёт")).toBeTruthy();
      await endTurn(d);
      // Not sent: the model would take «Коммит» for the answer to «Запушить?».
      expect(d.of("prompt")).toHaveLength(0);
      expect(queued().map((m) => m.text)).toEqual(["Коммит"]);
      expect(disabled("Пуш")).toBe(false);
      // A message the user queued behind it waits too, until the user decides.
      act(() => useQueueStore.getState().add("s1", "и ещё"));
      await settle();
      expect(d.of("prompt")).toHaveLength(0);
      // Taking the answer out clears the note, and the message behind it goes.
      fireEvent.click(screen.getByRole("button", { name: "Убрать из очереди" }));
      await settle();
      expect(screen.queryByText("Ответ на прежний вопрос итога хода: сам не уйдёт")).toBeNull();
      expect(d.of("prompt").map((m) => m.text)).toEqual(["и ещё"]);
    });

    test("REL-224: a background session's queued answer waits until its transcript shows its question is still open", async () => {
      const d = new FakeDaemon({ sessions: [session({ status: "running" })], messages: { s1: runningTurn } });
      const view = await mountAll(d);
      fireEvent.click(option("Коммит"));
      await settle();
      // The user opens another session: only the dispatcher stays.
      view.rerender(
        <I18nextProvider i18n={ru}>
          <DaemonProvider client={d.client}>
            <QueueDispatcher />
          </DaemonProvider>
        </I18nextProvider>,
      );
      await settle();
      await endTurn(d);
      expect(d.of("prompt")).toHaveLength(0);
      expect(queued()).toHaveLength(1);
      // Back in the session: its question is still the open one, the answer goes.
      view.rerender(
        <I18nextProvider i18n={ru}>
          <DaemonProvider client={d.client}>
            <QueueDispatcher />
            <Transcript sessionId="s1" />
          </DaemonProvider>
        </I18nextProvider>,
      );
      await settle();
      expect(d.of("prompt").map((m) => m.text)).toEqual(["Коммит"]);
      expect(queued()).toHaveLength(0);
    });

    test("REL-224: the link dropping clears the sent mark of a session that is no longer shown", async () => {
      const d = new FakeDaemon({ sessions: [session({ status: "running" })], messages: { s1: runningTurn } });
      const view = await mountAll(d);
      fireEvent.click(option("Коммит"));
      await endTurn(d);
      expect(d.of("prompt").map((m) => m.text)).toEqual(["Коммит"]);
      expect(Object.keys(useSummaryAnswers.getState().sent)).toEqual(["s1"]);
      // Another session is opened before the daemon answers; then the link drops.
      view.rerender(
        <I18nextProvider i18n={ru}>
          <DaemonProvider client={d.client}>
            <QueueDispatcher />
          </DaemonProvider>
        </I18nextProvider>,
      );
      await settle();
      act(() => d.client.stop());
      await settle();
      expect(Object.keys(useSummaryAnswers.getState().sent)).toHaveLength(0);
    });

    test("a session whose id is an Object.prototype name has an empty queue", () => {
      expect(useQueueStore.getState().shift("constructor")).toBeUndefined();
      useQueueStore.getState().add("constructor", "a");
      expect(useQueueStore.getState().shift("constructor")?.text).toBe("a");
    });

    test("sent with «Отправить сейчас» after a stopped turn: the buttons wait for the next turn", async () => {
      const d = new FakeDaemon({ sessions: [session({ status: "running" })], messages: { s1: runningTurn } });
      await mountAll(d);
      fireEvent.click(option("Не сейчас"));
      // A stopped turn sends nothing: the option stays queued and chosen.
      await endTurn(d, "stopped");
      expect(d.of("prompt")).toHaveLength(0);
      expect(option("Не сейчас").getAttribute("aria-pressed")).toBe("true");
      expect(disabled("Коммит")).toBe(true);
      fireEvent.click(screen.getByRole("button", { name: "Отправить сейчас" }));
      await settle();
      expect(d.of("prompt").map((m) => m.text)).toEqual(["Не сейчас"]);
      expect(disabled("Коммит")).toBe(true);
      expect(option("Не сейчас").getAttribute("aria-pressed")).toBe("true");
    });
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
