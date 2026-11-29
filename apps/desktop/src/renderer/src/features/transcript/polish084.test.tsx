// POLISH-084: a reply to selected text that the daemon refused (its prompt answered with an error) is not
// lost: its field opens again with the quote, the text the user typed and why it was not sent.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { ChatMessage, ServerMessage } from "@code-gremlin/client";
import { DaemonProvider } from "@code-gremlin/client/react";
import { ConnectedMainWindow } from "@/app/MainWindow";
import { openSession, useOpenSessionStore } from "@/app/openSession";
import { createI18n } from "@/i18n";
import { FakeDaemon, session, settle } from "@/features/composer/fakeDaemon.test-util";
import { useSessionDrafts } from "@/features/composer/draft";

const ru = createI18n("ru");

beforeEach(() => {
  useOpenSessionStore.setState({ openSessionId: null });
  useSessionDrafts.setState({ drafts: {} });
});
afterEach(() => {
  document.getSelection()?.removeAllRanges();
  cleanup();
});

const PARAGRAPH = "Сессии уже лежат в SQLite, так что resume - это чтение снапшота и повторная подписка клиента";
const MESSAGES: ChatMessage[] = [
  { role: "user", text: "Добавь resume сессий в демон", timestamp: 1 },
  { role: "assistant", text: PARAGRAPH, thinking: "", toolCalls: [], timestamp: 2 },
];

async function mount(over: { scratch?: boolean; protocolVersion?: number } = {}) {
  const d = new FakeDaemon({
    sessions: [session(over.scratch === false ? {} : { scratch: true })],
    messages: { s1: MESSAGES },
    models: [{ id: "qwen3.8-27b", contextWindow: 65536 }],
    protocolVersion: over.protocolVersion ?? 3,
  });
  render(
    <I18nextProvider i18n={ru}>
      <DaemonProvider client={d.client}>
        <ConnectedMainWindow />
      </DaemonProvider>
    </I18nextProvider>,
  );
  await settle();
  await act(async () => openSession("s1"));
  await settle();
  return d;
}

async function reply(text: string, send = true) {
  const node = screen.getByText(PARAGRAPH).firstChild!;
  const range = document.createRange();
  range.setStart(node, 0);
  range.setEnd(node, 25);
  document.getSelection()!.removeAllRanges();
  document.getSelection()!.addRange(range);
  fireEvent.mouseUp(node.parentElement!);
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
  fireEvent.click(within(screen.getByRole("toolbar", { name: "Выделенный текст" })).getByRole("button", { name: "Ответить" }));
  const input = within(field()!).getByRole("textbox");
  fireEvent.change(input, { target: { value: text } });
  if (send) fireEvent.keyDown(input, { key: "Enter" });
}

const field = () => screen.queryByRole("dialog", { name: "Ответ на выделенное" });

describe("a reply the daemon refused", () => {
  test("opens its field again with the text and why", async () => {
    const d = await mount();
    await reply("А снапшот пишется на каждом ходу?");
    expect(field()).toBeNull();
    const sent = d.of("prompt")[0] as { reqId?: string };
    expect(sent.reqId).toBeTruthy();
    await d.push({ t: "error", reqId: sent.reqId, code: "scratch_failed", params: { path: "/home/scratch/s1" } } as ServerMessage);
    const f = field()!;
    expect(f).toBeTruthy();
    expect((within(f).getByRole("textbox") as HTMLTextAreaElement).value).toBe("А снапшот пишется на каждом ходу?");
    expect(f.textContent).toContain("Сессии уже лежат в SQLite");
    expect(within(f).getByRole("alert").textContent).toBe("Папку сессии /home/scratch/s1 подменили: ответ не отправлен");
    // Sent again from there: the field closes as usual.
    fireEvent.keyDown(within(f).getByRole("textbox"), { key: "Enter" });
    expect(d.of("prompt")).toHaveLength(2);
    expect(field()).toBeNull();
  });

  test("refused while another reply field is open: offered once that one closes (codex round 1)", async () => {
    const d = await mount();
    await reply("первый ответ");
    const sent = d.of("prompt")[0] as { reqId?: string };
    await reply("второй, ещё пишу", false);
    await d.push({ t: "error", reqId: sent.reqId, code: "scratch_failed", params: { path: "/p" } } as ServerMessage);
    // The field the user is typing in stays as it is.
    expect((within(field()!).getByRole("textbox") as HTMLTextAreaElement).value).toBe("второй, ещё пишу");
    fireEvent.keyDown(within(field()!).getByRole("textbox"), { key: "Escape" });
    await settle();
    const f = field()!;
    expect((within(f).getByRole("textbox") as HTMLTextAreaElement).value).toBe("первый ответ");
    expect(within(f).getByRole("alert").textContent).toContain("ответ не отправлен");
  });

  test("a chip started from a field opened again keeps its text when it fails (codex round 1)", async () => {
    const d = await mount({ scratch: false, protocolVersion: 5 });
    await reply("сделай это в чипе");
    const sent = d.of("prompt")[0] as { reqId?: string };
    await d.push({ t: "error", reqId: sent.reqId, code: "worktree_missing", params: { path: "/w" } } as ServerMessage);
    const input = within(field()!).getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "сделай это в чипе, поправил" } });
    fireEvent.keyDown(input, { key: "Enter", metaKey: true });
    await settle();
    const chip = d.of("startChip")[0] as { reqId?: string };
    expect(chip).toBeDefined();
    await d.push({ t: "error", reqId: chip.reqId, code: "chip_limit", params: { active: 4, max: 4 } } as ServerMessage);
    await settle();
    expect((within(field()!).getByRole("textbox") as HTMLTextAreaElement).value).toBe("сделай это в чипе, поправил");
    expect(within(field()!).getByRole("alert").textContent).toContain("4");
  });

  test("an error of another request does not open it", async () => {
    const d = await mount();
    await reply("текст");
    await d.push({ t: "error", reqId: "r-other", code: "scratch_failed", params: { path: "/x" } } as ServerMessage);
    await d.push({ t: "error", code: "internal" } as ServerMessage);
    expect(field()).toBeNull();
    expect(d.of("prompt")).toHaveLength(1);
  });
});
