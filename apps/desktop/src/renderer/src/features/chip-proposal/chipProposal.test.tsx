// CHAT-099: the agent's chip proposal card (DESIGN-SPEC 5.5 element 04): the card at its call, «Запустить» and
// «Не сейчас» send `chipProposalReply`, the outcome (a link to the chip, «Отклонено»), start errors as text.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { afterEach, describe, expect, test } from "vitest";
import type { ChatMessage, ChipProposal, SessionMeta } from "@code-gremlin/client";
import { DaemonProvider } from "@code-gremlin/client/react";
import { createI18n } from "@/i18n";
import { FakeDaemon, session, settle } from "@/features/composer/fakeDaemon.test-util";
import { Transcript } from "@/features/transcript";
import { chipProposalItem } from "@/features/transcript/model";
import { ChipProposalCard } from "./ChipProposalCard";

const ru = createI18n("ru");
const en = createI18n("en");

const TITLE = "Обрезка вывода bash по символам";
const BRIEF = "Резать хвост вывода по границе символа, а не байта.";

const PROPOSAL: ChipProposal = { id: "pr1", toolCallId: "c1", title: TITLE, brief: BRIEF, status: "pending", at: 3 };

const TURN: ChatMessage[] = [
  { role: "user", text: "сделай resume", timestamp: 1 },
  { role: "assistant", text: "Это отдельная работа, предлагаю чип:", thinking: "", toolCalls: [{ id: "c1", name: "propose_chip", args: { title: TITLE, brief: BRIEF } }], timestamp: 2 },
  { role: "toolResult", toolCallId: "c1", toolName: "propose_chip", text: "Proposed", isError: false, timestamp: 3, chipProposal: "pr1" },
  { role: "assistant", text: "Продолжаю resume.", thinking: "", toolCalls: [], timestamp: 4 },
];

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

const card = () => document.querySelector<HTMLElement>(`section[aria-label='Предложение чипа: ${TITLE}']`);
const button = (name: string) => screen.queryByRole("button", { name });
const withProposal = (p: ChipProposal, over: Partial<SessionMeta> = {}) => session({ chipProposals: [p], ...over });

afterEach(() => cleanup());

describe("chipProposalItem", () => {
  test("a card from the arguments, the proposal id from the result; a failed call or bad arguments: a row", () => {
    expect(chipProposalItem("1:c1", { id: "c1", args: { title: "  a \n b ", brief: " x " }, status: "done", chipProposal: "pr1" })).toEqual({
      kind: "chipProposal",
      key: "1:c1",
      callId: "c1",
      title: "a b",
      brief: "x",
      proposalId: "pr1",
    });
    expect(chipProposalItem("k", { id: "c1", args: { title: "a", brief: "b" }, status: "running" })).not.toHaveProperty("proposalId");
    expect(chipProposalItem("k", { id: "c1", args: { title: "a", brief: "b" }, status: "error" })).toBeNull();
    expect(chipProposalItem("k", { id: "c1", args: { title: "", brief: "b" }, status: "done" })).toBeNull();
    // pi turns a number into text for the call: so does the card; a kept proposal is a card whatever its arguments.
    expect(chipProposalItem("k", { id: "c1", args: { title: 42, brief: "b" }, status: "done" })).toMatchObject({ title: "42" });
    expect(chipProposalItem("k", { id: "c1", args: { title: {}, brief: "b" }, status: "done", chipProposal: "pr1" })).toMatchObject({ kind: "chipProposal", proposalId: "pr1" });
  });
});

describe("ChipProposalCard", () => {
  test("en: the buttons and the outcome", () => {
    render(
      <I18nextProvider i18n={en}>
        <ChipProposalCard title="T" brief="B" status="pending" onReply={async () => true} />
        <ChipProposalCard title="U" brief="B" status="dismissed" />
      </I18nextProvider>,
    );
    expect(screen.getByRole("button", { name: "Start" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Not now" })).toBeTruthy();
    expect(screen.getByText("Dismissed")).toBeTruthy();
  });

  test("no buttons while the daemon has not said where the proposal stands", () => {
    render(
      <I18nextProvider i18n={ru}>
        <ChipProposalCard title={TITLE} brief={BRIEF} />
      </I18nextProvider>,
    );
    expect(card()!.textContent).toContain(BRIEF);
    expect(button("Запустить")).toBeNull();
  });
});

describe("connected", () => {
  test("the card at its call, no tool row; «Запустить» sends the reply; the started chip is a link", async () => {
    const d = new FakeDaemon({ sessions: [withProposal(PROPOSAL)], messages: { s1: TURN } });
    await mount(d);
    expect(screen.queryByText(/propose_chip/)).toBeNull();
    const c = card()!;
    expect(c.textContent).toContain(BRIEF);
    // Between the two replies.
    expect(screen.getByText("Это отдельная работа, предлагаю чип:").compareDocumentPosition(c) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(c.compareDocumentPosition(screen.getByText("Продолжаю resume.")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    fireEvent.click(button("Запустить")!);
    await settle();
    const [sent] = d.of("chipProposalReply");
    expect(sent).toMatchObject({ id: "s1", proposalId: "pr1", action: "start" });
    // Waits for the daemon: the buttons are disabled.
    expect((button("Запустить") as HTMLButtonElement).disabled).toBe(true);

    const chip = session({ id: "chip1", parentId: "s1", title: TITLE, branch: "agent/bash-truncate", isolation: "worktree", status: "running" });
    const started: ChipProposal = { ...PROPOSAL, status: "started", chipId: "chip1", decidedAt: 5 };
    await d.push({ t: "session", session: chip });
    await d.push({ t: "session", session: withProposal(started) });
    await d.push({ t: "chipProposalReplied", reqId: sent!.reqId, id: "s1", proposal: started });
    await settle();
    expect(button("Запустить")).toBeNull();
    expect(button(`Чип запущен: ${TITLE}`)).toBeTruthy();
    expect(card()!.textContent).toContain("agent/bash-truncate");
  });

  test("«Не сейчас» dismisses; the card then says «Отклонено»", async () => {
    const d = new FakeDaemon({ sessions: [withProposal(PROPOSAL)], messages: { s1: TURN } });
    await mount(d);
    fireEvent.click(button("Не сейчас")!);
    await settle();
    const [sent] = d.of("chipProposalReply");
    expect(sent).toMatchObject({ proposalId: "pr1", action: "dismiss" });
    const dismissed: ChipProposal = { ...PROPOSAL, status: "dismissed", decidedAt: 5 };
    await d.push({ t: "session", session: withProposal(dismissed) });
    await d.push({ t: "chipProposalReplied", reqId: sent!.reqId, id: "s1", proposal: dismissed });
    await settle();
    expect(button("Не сейчас")).toBeNull();
    expect(card()!.textContent).toContain("Отклонено");
  });

  test("a failed start: the client's text in the card, the buttons back", async () => {
    const d = new FakeDaemon({ sessions: [withProposal(PROPOSAL)], messages: { s1: TURN } });
    await mount(d);
    fireEvent.click(button("Запустить")!);
    await settle();
    const [sent] = d.of("chipProposalReply");
    await d.push({ t: "error", reqId: sent!.reqId, code: "chip_limit", params: { id: "s1", active: 4, max: 4 } });
    await settle();
    expect(screen.getByRole("alert").textContent).toBe(ru.t("chipStart.errors.chipLimit", { max: 4 }));
    expect((button("Запустить") as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(button("Запустить")!);
    await settle();
    const second = d.of("chipProposalReply")[1]!;
    await d.push({ t: "error", reqId: second.reqId, code: "chip_proposal_gone", params: { id: "s1", proposalId: "pr1" } });
    await settle();
    expect(screen.getByRole("alert").textContent).toBe("На предложение уже ответили");
  });
});
