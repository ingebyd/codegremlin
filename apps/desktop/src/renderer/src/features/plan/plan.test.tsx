// CHAT-098: the agent's plan card (DESIGN-SPEC 5.5 element 01): statuses, the live card under the turn's last
// reply updated in place, the collapsed line after the turn, `update_plan` calls without rows.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { I18nextProvider } from "react-i18next";
import { afterEach, describe, expect, test } from "vitest";
import type { ChatMessage, PlanStep, SessionMeta, TaskPlan } from "@code-gremlin/client";
import { DaemonProvider } from "@code-gremlin/client/react";
import { createI18n } from "@/i18n";
import { FakeDaemon, session, settle } from "@/features/composer/fakeDaemon.test-util";
import { Transcript } from "@/features/transcript";
import { withPlans, type TranscriptItem } from "@/features/transcript/model";
import { PlanCard } from "./PlanCard";

const ru = createI18n("ru");
const en = createI18n("en");

const FIRST: PlanStep[] = [
  { text: "Прочитать store и протокол", status: "done" },
  { text: "Написать resumeSession", status: "in_progress" },
  { text: "Тесты протокола", status: "pending" },
];
const SECOND: PlanStep[] = [
  { text: "Прочитать store и протокол", status: "done" },
  { text: "Написать resumeSession", status: "done" },
  { text: "Тесты протокола", status: "in_progress" },
];

const planCall = (id: string, steps: PlanStep[]) => ({ id, name: "update_plan", args: { steps } });
const planResult = (id: string, steps: PlanStep[], timestamp: number): ChatMessage => ({
  role: "toolResult",
  toolCallId: id,
  toolName: "update_plan",
  text: "Plan updated",
  isError: false,
  timestamp,
  plan: steps,
});

/** A turn that set a plan, read a file and said something. */
const TURN: ChatMessage[] = [
  { role: "user", text: "сделай resume", timestamp: 1 },
  { role: "assistant", text: "Сначала разберусь.", thinking: "", toolCalls: [planCall("p1", FIRST), { id: "r1", name: "read", args: { path: "a.ts" } }], timestamp: 2 },
  planResult("p1", FIRST, 3),
  { role: "toolResult", toolCallId: "r1", toolName: "read", text: "x", isError: false, timestamp: 4 },
  { role: "assistant", text: "Пишу обработчик.", thinking: "", toolCalls: [], timestamp: 5 },
];

const plan = (steps: PlanStep[], toolCallId = "p1"): TaskPlan => ({ steps, toolCallId, at: 3 });

function inRu(children: ReactNode) {
  return render(<I18nextProvider i18n={ru}>{children}</I18nextProvider>);
}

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

const card = () => document.querySelector<HTMLElement>("section[aria-label='План']");
const steps = () => [...(card()?.querySelectorAll("li") ?? [])].map((li) => [li.getAttribute("data-status"), li.textContent]);

afterEach(() => cleanup());

describe("PlanCard", () => {
  test("live: «План» and «N из M», each step with its status mark", () => {
    inRu(<PlanCard steps={FIRST} live />);
    expect(card()!.textContent).toContain("План1 из 3");
    expect(steps()).toEqual([
      ["done", "Прочитать store и протокол"],
      ["in_progress", "Написать resumeSession"],
      ["pending", "Тесты протокола"],
    ]);
    expect(screen.getByRole("img", { name: "сделан" })).toBeTruthy();
    expect(screen.getByRole("img", { name: "идёт" }).querySelector("[class*='spinner']")).not.toBeNull();
    expect(screen.getByRole("img", { name: "ожидает" })).toBeTruthy();
  });

  test("after the turn: the collapsed line «План: N из M»; a click opens the card, its ring not turning", () => {
    inRu(<PlanCard steps={FIRST} live={false} />);
    expect(card()).toBeNull();
    const line = screen.getByRole("button", { name: "План: 1 из 3" });
    expect(line.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(line);
    expect(line.getAttribute("aria-expanded")).toBe("true");
    expect(steps()).toHaveLength(3);
    expect(card()!.querySelector("[class*='spinner']")).toBeNull();
  });

  test("English texts", () => {
    render(
      <I18nextProvider i18n={en}>
        <PlanCard steps={SECOND} live={false} />
      </I18nextProvider>,
    );
    expect(screen.getByRole("button", { name: "Plan: 2 of 3" })).toBeTruthy();
  });
});

describe("withPlans", () => {
  const items = (): TranscriptItem[] => [
    { kind: "user", key: "m0", text: "a" },
    { kind: "planUpdate", key: "1:p1", callId: "p1", steps: FIRST },
    { kind: "text", key: "m3-text", text: "done", live: false },
    { kind: "turnStats", key: "m3-stats", stats: { durationMs: 1, outputTokens: 1 } as never },
    { kind: "user", key: "m4", text: "b" },
    { kind: "text", key: "m5-text", text: "next", live: false },
  ];

  test("the call leaves the items; its turn's card goes under the last reply, before the turn's tail", () => {
    const out = withPlans(items(), session({ status: "done" }));
    expect(out.map((x) => x.kind)).toEqual(["user", "text", "plan", "turnStats", "user", "text"]);
    expect(out[2]).toMatchObject({ kind: "plan", key: "plan-m0", live: false, steps: FIRST });
  });

  test("the turn under way shows the session's plan live, newer than its last result", () => {
    const busy = items().slice(0, 3);
    const out = withPlans(busy, session({ status: "running", plan: plan(SECOND) }));
    expect(out.at(-1)).toMatchObject({ kind: "plan", key: "plan-m0", live: true, steps: SECOND });
  });

  test("a new message waiting in the queue: the last turn's plan stays collapsed, not live", () => {
    const ended = items().slice(0, 4);
    const out = withPlans(ended, session({ status: "queued" }));
    expect(out.find((x) => x.kind === "plan")).toMatchObject({ live: false, steps: FIRST });
  });

  test("an earlier turn keeps its collapsed plan when the live one has the same call id", () => {
    const out = withPlans(items(), session({ status: "running", plan: plan(SECOND, "p1") }));
    const cards = out.filter((x) => x.kind === "plan");
    expect(cards).toEqual([
      { kind: "plan", key: "plan-m0", steps: FIRST, live: false },
      { kind: "plan", key: "plan-m4", steps: SECOND, live: true },
    ]);
  });
});

describe("withPlans: messages during a run", () => {
  test("a message that came while the run went on stays in its turn: one card, under the final reply", () => {
    const items: TranscriptItem[] = [
      { kind: "user", key: "m0", text: "a" },
      { kind: "planUpdate", key: "1:p1", callId: "p1", steps: FIRST },
      { kind: "text", key: "m1-text", text: "working", live: false },
      { kind: "user", key: "m3", text: "also this" },
      { kind: "planUpdate", key: "4:p2", callId: "p2", steps: SECOND },
      { kind: "text", key: "m5-text", text: "done", live: false },
      { kind: "turnStats", key: "m5-stats", stats: { durationMs: 1, outputTokens: 1 } as never },
    ];
    const out = withPlans(items, session({ status: "done" }));
    expect(out.map((x) => x.kind)).toEqual(["user", "text", "user", "text", "plan", "turnStats"]);
    expect(out[4]).toMatchObject({ key: "plan-m0", steps: SECOND });
    // While it runs, the live card is under the last reply too.
    const live = withPlans(items.slice(0, 4), session({ status: "running", plan: plan(FIRST) }));
    expect(live.map((x) => x.kind)).toEqual(["user", "text", "user", "plan"]);
  });
});

describe("connected", () => {
  const running = (over: Partial<SessionMeta> = {}) => session({ status: "running", ...over });

  test("the card sits under the last reply while the turn runs, is updated in place, and collapses at the end", async () => {
    const d = new FakeDaemon({ sessions: [running({ plan: plan(FIRST) })], messages: { s1: TURN } });
    await mount(d);
    // No tool row for `update_plan`: only the read's step group and the card.
    expect(screen.queryByText(/update_plan/)).toBeNull();
    const first = card()!;
    expect(steps().map((x) => x[0])).toEqual(["done", "in_progress", "pending"]);
    // Under the agent's last message.
    const last = screen.getByText("Пишу обработчик.");
    expect(last.compareDocumentPosition(first) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    // A new plan: the same card, new statuses.
    await d.push({ t: "plan", id: "s1", plan: plan(SECOND, "p2") });
    await d.push({ t: "session", session: running({ plan: plan(SECOND, "p2") }) });
    await settle();
    expect(card()).toBe(first);
    expect(first.textContent).toContain("2 из 3");
    expect(steps().map((x) => x[0])).toEqual(["done", "done", "in_progress"]);

    // The turn ends: the collapsed line stays with it.
    await d.push({ t: "message", id: "s1", message: { role: "assistant", text: "", thinking: "", toolCalls: [planCall("p2", SECOND)], timestamp: 6 } });
    await d.push({ t: "message", id: "s1", message: planResult("p2", SECOND, 7) });
    await d.push({ t: "message", id: "s1", message: { role: "assistant", text: "Готово.", thinking: "", toolCalls: [], timestamp: 8 } });
    await d.push({ t: "session", session: session({ status: "done", plan: plan(SECOND, "p2") }) });
    await settle();
    expect(card()).toBeNull();
    expect(screen.getByRole("button", { name: "План: 2 из 3" })).toBeTruthy();
  });

  test("a failed update_plan stays a tool row with its error", async () => {
    const failed: ChatMessage[] = [
      { role: "user", text: "go", timestamp: 1 },
      { role: "assistant", text: "", thinking: "", toolCalls: [{ id: "p9", name: "update_plan", args: { steps: [] } }], timestamp: 2 },
      { role: "toolResult", toolCallId: "p9", toolName: "update_plan", text: "update_plan: give 1-12 steps, got 0", isError: true, timestamp: 3 },
      { role: "assistant", text: "ok", thinking: "", toolCalls: [], timestamp: 4 },
    ];
    const d = new FakeDaemon({ sessions: [session({ status: "done" })], messages: { s1: failed } });
    await mount(d);
    expect(card()).toBeNull();
    expect(screen.queryByRole("button", { name: /^План:/ })).toBeNull();
    // The step group holds the failed call as a row: «Вызвал 1 инструмент», «1 ошибка».
    const group = screen.getByRole("button", { name: /Вызвал 1 инструмент/ });
    expect(group.textContent).toContain("1 ошибка");
    fireEvent.click(group);
    expect(document.body.textContent).toContain("update_plan");
  });
});
