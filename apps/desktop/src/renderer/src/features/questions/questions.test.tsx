// CHAT-097: the agent's question card (DESIGN-SPEC 5.4), its answers by digit, click and own text, the
// recommended option, the answered card in the transcript and the sidebar recap.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { I18nextProvider } from "react-i18next";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { ChatMessage, QuestionRequest, SessionMeta } from "@code-gremlin/client";
import { DaemonProvider } from "@code-gremlin/client/react";
import { createI18n } from "@/i18n";
import { FakeDaemon, session, settle } from "@/features/composer/fakeDaemon.test-util";
import { SessionComposer } from "@/features/composer/SessionComposer";
import { recapOf } from "@/features/sidebar/SessionTree";
import { Transcript } from "@/features/transcript";
import { questionItem, withQuestion, type TranscriptItem } from "@/features/transcript/model";
import { QuestionCard } from "./QuestionCard";

const ru = createI18n("ru");
const en = createI18n("en");

const ARGS = { question: "Где хранить снапшоты сессий?", options: ["В той же SQLite", "Отдельные файлы", "Не хранить"], recommended: 1 };

const REQUEST: QuestionRequest = { id: "q1", toolCallId: "c1", ...ARGS, at: 1 };

/** The reply that asks, as the transcript holds it while the question waits. */
const ASKING: ChatMessage[] = [
  { role: "user", text: "сделай снапшоты", timestamp: 1 },
  { role: "assistant", text: "", thinking: "", toolCalls: [{ id: "c1", name: "ask_user", args: ARGS }], timestamp: 2 },
];

const waiting = (over: Partial<SessionMeta> = {}) => session({ status: "waiting", permissionMode: "auto", questionRequest: REQUEST, ...over });

async function mount(d: FakeDaemon, children: ReactNode) {
  const view = render(
    <I18nextProvider i18n={ru}>
      <DaemonProvider client={d.client}>{children}</DaemonProvider>
    </I18nextProvider>,
  );
  await settle();
  await act(async () => {
    await d.client.open("s1").catch(() => {});
  });
  await settle();
  return view;
}

const chat = () => (
  <>
    <Transcript sessionId="s1" />
    <SessionComposer sessionId="s1" />
  </>
);

const card = () => document.querySelector<HTMLElement>("[data-question-card]")!;
const option = (n: number) => card().querySelector<HTMLElement>(`[data-option="${n}"]`)!;

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("QuestionCard", () => {
  test("the question, numbered options, the recommended one highlighted, «Свой ответ» last", () => {
    render(
      <I18nextProvider i18n={ru}>
        <QuestionCard {...ARGS} onAnswer={() => {}} />
      </I18nextProvider>,
    );
    expect(screen.getByRole("group", { name: "Вопрос агента" })).toBeTruthy();
    expect(card().textContent).toContain("Где хранить снапшоты сессий?");
    expect([1, 2, 3].map((n) => option(n).textContent)).toEqual(["1В той же SQLite  (рекомендую)", "2Отдельные файлы", "3Не хранить"]);
    expect(option(1).hasAttribute("data-recommended")).toBe(true);
    expect(option(2).hasAttribute("data-recommended")).toBe(false);
    expect(screen.getByPlaceholderText("Свой ответ")).toBeTruthy();
    expect(card().querySelector("[data-option='4']")).toBeNull();
  });

  test("a digit picks while the card has the focus and the field is empty; a digit past the options does nothing", () => {
    const onAnswer = vi.fn();
    render(
      <I18nextProvider i18n={ru}>
        <QuestionCard {...ARGS} onAnswer={onAnswer} />
      </I18nextProvider>,
    );
    fireEvent.keyDown(card(), { key: "4" });
    expect(onAnswer).not.toHaveBeenCalled();
    const field = screen.getByPlaceholderText("Свой ответ") as HTMLInputElement;
    fireEvent.change(field, { target: { value: "в Redis" } });
    fireEvent.keyDown(field, { key: "2" });
    expect(onAnswer).not.toHaveBeenCalled();
    fireEvent.change(field, { target: { value: "" } });
    fireEvent.keyDown(field, { key: "2" });
    expect(onAnswer).toHaveBeenLastCalledWith({ option: 2 });
    fireEvent.keyDown(card(), { key: "3" });
    expect(onAnswer).toHaveBeenLastCalledWith({ option: 3 });
    // With a modifier it is a shortcut, not an answer.
    fireEvent.keyDown(card(), { key: "1", metaKey: true });
    expect(onAnswer).toHaveBeenCalledTimes(2);
  });

  test("a draft of the own answer keeps a digit from picking, wherever the focus is", () => {
    const onAnswer = vi.fn();
    render(
      <I18nextProvider i18n={ru}>
        <QuestionCard {...ARGS} onAnswer={onAnswer} />
      </I18nextProvider>,
    );
    fireEvent.change(screen.getByPlaceholderText("Свой ответ"), { target: { value: "в Redis" } });
    fireEvent.keyDown(option(1), { key: "2" });
    fireEvent.keyDown(card(), { key: "2" });
    expect(onAnswer).not.toHaveBeenCalled();
  });

  test("the own answer goes with ↵, trimmed; an empty field sends nothing", () => {
    const onAnswer = vi.fn();
    render(
      <I18nextProvider i18n={en}>
        <QuestionCard {...ARGS} onAnswer={onAnswer} />
      </I18nextProvider>,
    );
    const field = screen.getByPlaceholderText("Your own answer") as HTMLInputElement;
    fireEvent.keyDown(field, { key: "Enter" });
    expect(onAnswer).not.toHaveBeenCalled();
    fireEvent.change(field, { target: { value: "  in Redis  " } });
    fireEvent.keyDown(field, { key: "Enter" });
    expect(onAnswer).toHaveBeenCalledWith({ text: "in Redis" });
    expect(option(1).textContent).toContain("(recommended)");
  });

  test("answered: read-only, the chosen option marked, the own text shown", () => {
    const { rerender } = render(
      <I18nextProvider i18n={ru}>
        <QuestionCard {...ARGS} answer={{ option: 2 }} />
      </I18nextProvider>,
    );
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(option(2).hasAttribute("data-chosen")).toBe(true);
    expect(option(1).hasAttribute("data-chosen")).toBe(false);
    rerender(
      <I18nextProvider i18n={ru}>
        <QuestionCard {...ARGS} answer={{ text: "в Redis" }} />
      </I18nextProvider>,
    );
    expect(card().querySelector("[data-chosen]")!.textContent).toBe("в Redis");
  });
});

describe("connected card", () => {
  test("a waiting session's card answers by click; while it is on its way the card waits", async () => {
    const d = new FakeDaemon({ sessions: [waiting()], messages: { s1: ASKING } });
    await mount(d, chat());
    // One card, in the place of the call (no tool row for it).
    expect(document.querySelectorAll("[data-question-card]")).toHaveLength(1);
    fireEvent.click(option(2));
    expect(d.of("questionReply").map((m) => [m.id, m.requestId, m.answer])).toEqual([["s1", "q1", { option: 2 }]]);
    expect((option(1) as HTMLButtonElement).disabled).toBe(true);
    // The answer reaches the transcript: the card stays with it marked.
    await d.push({ t: "questionResolved", id: "s1", requestId: "q1", outcome: "answered", answer: { option: 2 } });
    await d.push({ t: "session", session: session({ status: "running", permissionMode: "auto" }) });
    await d.push({ t: "message", id: "s1", message: { role: "toolResult", toolCallId: "c1", toolName: "ask_user", text: "The user chose option 2: Отдельные файлы", isError: false, timestamp: 3, answer: { option: 2 } } });
    await settle();
    expect(screen.queryByRole("button", { name: /Отдельные файлы/ })).toBeNull();
    expect(option(2).hasAttribute("data-chosen")).toBe(true);
  });

  test("a digit on the focused card and the own answer reach the daemon", async () => {
    const d = new FakeDaemon({ sessions: [waiting()], messages: { s1: ASKING } });
    await mount(d, chat());
    card().focus();
    fireEvent.keyDown(card(), { key: "3" });
    expect(d.of("questionReply").map((m) => m.answer)).toEqual([{ option: 3 }]);
    const reqId = d.of("questionReply")[0]!.reqId!;
    await d.push({ t: "error", reqId, code: "invalid_answer", params: { id: "s1", requestId: "q1" } });
    await settle();
    expect(screen.getByRole("alert").textContent).toBe("Такой ответ демон не принял");
    const field = screen.getByPlaceholderText("Свой ответ");
    fireEvent.change(field, { target: { value: "в Redis" } });
    fireEvent.keyDown(field, { key: "Enter" });
    expect(d.of("questionReply").map((m) => m.answer)).toEqual([{ option: 3 }, { text: "в Redis" }]);
  });

  test("a digit in the composer is text, not an answer", async () => {
    const d = new FakeDaemon({ sessions: [waiting()], messages: { s1: ASKING } });
    await mount(d, chat());
    const box = document.querySelector("textarea") as HTMLTextAreaElement;
    fireEvent.keyDown(box, { key: "1" });
    expect(d.of("questionReply")).toHaveLength(0);
  });
});

describe("transcript model", () => {
  test("an answered call is a card with its answer; a failed one without an answer is a tool row", () => {
    expect(questionItem("0:c1", { id: "c1", args: ARGS, status: "done", answer: { text: "x" } })).toMatchObject({ kind: "question", answer: { text: "x" }, recommended: 1 });
    expect(questionItem("0:c1", { id: "c1", args: ARGS, status: "error" })).toBeNull();
    expect(questionItem("0:c1", { id: "c1", args: { question: "Q", options: ["one"] }, status: "running" })).toBeNull();
  });

  test("an answered card shows the question as the daemon asked it, not the raw arguments", () => {
    const asked = { question: "Port?", options: ["8080", "null"], recommended: 2 };
    expect(questionItem("0:c1", { id: "c1", args: { question: " Port? ", options: [8080, null], recommended: "2" }, status: "done", answer: { option: 2 }, asked })).toMatchObject({ ...asked, answer: { option: 2 } });
  });

  test("options the model gave as numbers are shown as the daemon asked them", () => {
    expect(questionItem("0:c1", { id: "c1", args: { question: "Port?", options: [8080, 9090] }, status: "done", answer: { option: 1 } })).toMatchObject({ options: ["8080", "9090"] });
  });

  test("two asks with one id in a reply: the question goes on the first running one", () => {
    const first = questionItem("1:c1", { id: "c1", args: ARGS, status: "running" })!;
    const second = questionItem("1.1:c1", { id: "c1", args: { question: "Другой?", options: ["x", "y"] }, status: "running" })!;
    const out = withQuestion([first, second], waiting());
    expect(out[0]).toMatchObject({ key: "1:c1", requestId: "q1" });
    expect(out[1]).toBe(second);
  });

  test("withQuestion puts the request on its call's card, or adds a card when the call is not loaded", () => {
    const item = questionItem("1:c1", { id: "c1", args: ARGS, status: "running" })!;
    const [live] = withQuestion([item], waiting());
    expect(live).toMatchObject({ kind: "question", key: "1:c1", requestId: "q1" });
    const added = withQuestion([] as TranscriptItem[], waiting());
    expect(added).toEqual([{ kind: "question", key: "question-q1", callId: "c1", status: "running", question: ARGS.question, options: ARGS.options, recommended: 1, requestId: "q1" }]);
    expect(withQuestion([item], session({ status: "running" }))).toEqual([item]);
  });
});

describe("sidebar", () => {
  test("a session waiting for an answer says what it asks", () => {
    expect(recapOf(waiting(), undefined, ru.t)).toBe("Ждёт ответа: Где хранить снапшоты сессий?");
    expect(recapOf(waiting(), undefined, en.t)).toBe("Waiting for an answer: Где хранить снапшоты сессий?");
  });
});
