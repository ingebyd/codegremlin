// TALK-121: a chip's question to its parent (`ask_parent`): the card in the chip (the user can answer it), the
// answered card says who answered, the sidebar recap «Ждёт родителя: …».
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { I18nextProvider } from "react-i18next";
import { afterEach, describe, expect, test } from "vitest";
import type { ChatMessage, QuestionRequest, SessionMeta } from "@code-gremlin/client";
import { DaemonProvider } from "@code-gremlin/client/react";
import { createI18n } from "@/i18n";
import { FakeDaemon, session, settle } from "@/features/composer/fakeDaemon.test-util";
import { recapOf } from "@/features/sidebar/SessionTree";
import { Transcript } from "@/features/transcript";
import { questionItem, withQuestion } from "@/features/transcript/model";
import { QuestionCard } from "./QuestionCard";

const ru = createI18n("ru");
const en = createI18n("en");

const ARGS = { question: "Какую базу взять?", options: ["SQLite", "Postgres"] };
const REQUEST: QuestionRequest = { id: "q1", toolCallId: "c1", ...ARGS, to: "parent", at: 1 };

const ASKING: ChatMessage[] = [
  { role: "user", text: "сделай хранилище", timestamp: 1, origin: { kind: "parent", parentId: "p" }, source: { kind: "parent", sessionId: "p", title: "Родитель" } },
  { role: "assistant", text: "", thinking: "", toolCalls: [{ id: "c1", name: "ask_parent", args: ARGS }], timestamp: 2 },
];

const waiting = (over: Partial<SessionMeta> = {}) => session({ status: "waiting", parentId: "p", permissionMode: "auto", questionRequest: REQUEST, ...over });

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

const card = () => document.querySelector<HTMLElement>("[data-question-card]")!;
const option = (n: number) => card().querySelector<HTMLElement>(`[data-option="${n}"]`)!;

afterEach(() => cleanup());

describe("ask_parent card", () => {
  test("says it asks the parent; without options only the own answer", () => {
    render(
      <I18nextProvider i18n={ru}>
        <QuestionCard question="Продолжать?" options={[]} to="parent" onAnswer={() => {}} />
      </I18nextProvider>,
    );
    expect(screen.getByRole("group", { name: "Вопрос родителю" })).toBeTruthy();
    expect(card().querySelector("[data-to-parent]")!.textContent).toBe("Вопрос родителю: ответит родитель, или ответьте здесь");
    expect(card().querySelector("[data-option]")).toBeNull();
    expect(screen.getByPlaceholderText("Свой ответ")).toBeTruthy();
  });

  test("the waiting chip's card takes the user's answer; answered by the parent, it says so", async () => {
    const d = new FakeDaemon({ sessions: [waiting()], messages: { s1: ASKING } });
    await mount(d, <Transcript sessionId="s1" />);
    expect(document.querySelectorAll("[data-question-card]")).toHaveLength(1);
    expect(card().getAttribute("data-to")).toBe("parent");
    fireEvent.click(option(2));
    expect(d.of("questionReply").map((m) => [m.id, m.requestId, m.answer])).toEqual([["s1", "q1", { option: 2 }]]);

    // Meanwhile the parent answered first: the card shows the parent's answer.
    await d.push({ t: "questionResolved", id: "s1", requestId: "q1", outcome: "answered", answer: { text: "Postgres" }, by: "parent" });
    await d.push({ t: "session", session: session({ status: "running", parentId: "p", permissionMode: "auto" }) });
    await d.push({
      t: "message",
      id: "s1",
      message: { role: "toolResult", toolCallId: "c1", toolName: "ask_parent", text: "The parent session answered: Postgres", isError: false, timestamp: 3, answer: { text: "Postgres" }, asked: { ...ARGS, to: "parent" }, answeredBy: "parent" },
    });
    await settle();
    expect(screen.queryByRole("button", { name: /Postgres/ })).toBeNull();
    expect(card().querySelector("[data-to-parent]")!.textContent).toBe("Вопрос родителю: ответил родитель");
    expect(card().querySelector("[data-chosen]")!.textContent).toBe("Postgres");
  });
});

describe("transcript model", () => {
  test("an ask_parent call is a card, also without options; the pending request goes on it", () => {
    const item = questionItem("1:c1", { id: "c1", name: "ask_parent", args: { question: "Дальше?" }, status: "running" })!;
    expect(item).toMatchObject({ kind: "question", question: "Дальше?", options: [], to: "parent" });
    // ask_user still needs 2-4 options.
    expect(questionItem("1:c1", { id: "c1", name: "ask_user", args: { question: "Дальше?" }, status: "running" })).toBeNull();
    const [live] = withQuestion([item], waiting({ questionRequest: { ...REQUEST, question: "Дальше?", options: [] } }));
    expect(live).toMatchObject({ kind: "question", requestId: "q1", to: "parent" });
    const answered = questionItem("1:c1", { id: "c1", name: "ask_parent", args: ARGS, status: "done", answer: { option: 1 }, answeredBy: "user" });
    expect(answered).toMatchObject({ answer: { option: 1 }, answeredBy: "user", to: "parent" });
  });
});

describe("sidebar", () => {
  test("a chip waiting for its parent says so with the question", () => {
    expect(recapOf(waiting(), undefined, ru.t)).toBe("Ждёт родителя: Какую базу взять?");
    expect(recapOf(waiting(), undefined, en.t)).toBe("Waiting for the parent: Какую базу взять?");
  });
});
