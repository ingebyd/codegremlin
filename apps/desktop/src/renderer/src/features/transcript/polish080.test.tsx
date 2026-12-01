// POLISH-080: a chip the user starts by hand from text selected in the transcript. The bar's «Запустить чип
// с контекстом» and ⌘↵ in the reply field send `startChip`; the field waits for the daemon, closes once the chip
// is there (in the sidebar and the chips panel as any chip) and stays open with the error text on a failure.
// No chip parts in a chip, in a session without a folder, or with a daemon before protocol 4.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { ChatMessage, SessionMeta } from "@code-gremlin/client";
import { DaemonProvider } from "@code-gremlin/client/react";
import { ConnectedMainWindow } from "@/app/MainWindow";
import { openSession, useOpenSessionStore } from "@/app/openSession";
import { createI18n } from "@/i18n";
import { FakeDaemon, session, settle } from "@/features/composer/fakeDaemon.test-util";
import { useSessionDrafts } from "@/features/composer/draft";
import { usePanelStore } from "@/features/right-panel/panelStore";
import { chipStartError } from "@/features/chips/startChip";
import { CommandError } from "@code-gremlin/client";

const ru = createI18n("ru");

beforeEach(() => {
  useOpenSessionStore.setState({ openSessionId: null });
  useSessionDrafts.setState({ drafts: {} });
  usePanelStore.setState({ open: true, width: undefined, collapsed: [] });
});
afterEach(() => {
  document.getSelection()?.removeAllRanges();
  cleanup();
});

const wrap = (children: ReactNode) => <I18nextProvider i18n={ru}>{children}</I18nextProvider>;

const PARAGRAPH = "Кэш пересобирается на каждый запрос, а должен жить между запросами";
const MESSAGES: ChatMessage[] = [
  { role: "user", text: "Почему медленно?", timestamp: 1 },
  { role: "assistant", text: `${PARAGRAPH}\n\nДальше план.`, thinking: "", toolCalls: [], timestamp: 2 },
];

async function mount(opts: { over?: Partial<SessionMeta>; extra?: SessionMeta[]; open?: string; protocolVersion?: number } = {}) {
  const sessions = [session({ isolation: "worktree", branch: "agent/cache", ...opts.over }), ...(opts.extra ?? [])];
  const open = opts.open ?? "s1";
  const d = new FakeDaemon({
    sessions,
    messages: { [open]: MESSAGES },
    models: [{ id: "qwen3.8-27b", contextWindow: 65536 }],
    ...(opts.protocolVersion !== undefined ? { protocolVersion: opts.protocolVersion } : {}),
  });
  render(wrap(<DaemonProvider client={d.client}>{<ConnectedMainWindow />}</DaemonProvider>));
  await settle();
  await act(async () => openSession(open));
  await settle();
  return d;
}

async function selectParagraph() {
  const node = screen.getByText(PARAGRAPH);
  const range = document.createRange();
  range.selectNodeContents(node);
  const sel = document.getSelection()!;
  sel.removeAllRanges();
  sel.addRange(range);
  fireEvent.mouseUp(node);
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

const bar = () => screen.queryByRole("toolbar", { name: "Выделенный текст" });
const field = () => screen.queryByRole("dialog", { name: "Ответ на выделенное" });
const CHIP_BUTTON = "Запустить чип с контекстом";

const chip = (over: Partial<SessionMeta> = {}): SessionMeta =>
  session({ id: "c1", parentId: "s1", title: "Кэш между запросами", isolation: "worktree", branch: "agent/kesh", status: "running", createdAt: 5, updatedAt: 5, ...over });

describe("a chip from the selection", () => {
  test("the bar's button sends startChip with the quote alone; the field waits, then closes; the chip shows up", async () => {
    const d = await mount();
    await selectParagraph();
    fireEvent.click(within(bar()!).getByRole("button", { name: CHIP_BUTTON }));
    expect(d.of("startChip")).toMatchObject([{ id: "s1", quote: PARAGRAPH, text: "" }]);
    // The daemon is naming the chip: the field says so.
    expect(bar()).toBeNull();
    expect(within(field()!).getByRole("status").textContent).toBe("Запускаю чип…");
    expect(screen.queryAllByText("Кэш между запросами")).toHaveLength(0);

    const { reqId } = d.of("startChip")[0]!;
    await d.push({ t: "created", reqId, id: "c1" });
    await d.push({ t: "session", session: chip() });
    await settle();
    expect(field()).toBeNull();
    // In the sidebar under its parent, as any chip; opened, the right panel has its «Чип» tab.
    const row = screen.getByText("Кэш между запросами");
    expect(row.closest("nav, aside, [role=navigation], [data-sidebar]")).toBeTruthy();
    await act(async () => openSession("c1"));
    await settle();
    expect(screen.getByRole("tab", { name: "Чип" })).toBeTruthy();
    expect(screen.getByText("agent/kesh", { selector: "dd span" })).toBeTruthy();
  });

  test("⌘↵ in the field sends the typed text; a failure keeps the field, the text and shows why", async () => {
    const d = await mount();
    await selectParagraph();
    fireEvent.click(within(bar()!).getByRole("button", { name: "Ответить" }));
    const input = within(field()!).getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "почини кэш" } });
    fireEvent.keyDown(input, { key: "Enter", metaKey: true });
    expect(d.of("startChip")).toMatchObject([{ id: "s1", quote: PARAGRAPH, text: "почини кэш" }]);
    // A second ⌘↵ while it waits sends nothing.
    fireEvent.keyDown(input, { key: "Enter", metaKey: true });
    expect(d.of("startChip")).toHaveLength(1);
    expect((within(field()!).getByRole("button", { name: "Чип с этим контекстом" }) as HTMLButtonElement).disabled).toBe(true);

    await d.push({ t: "error", reqId: d.of("startChip")[0]!.reqId, code: "chip_limit", params: { id: "s1", active: 4, max: 4 } });
    await settle();
    expect(field()).toBeTruthy();
    expect(input.value).toBe("почини кэш");
    expect(within(field()!).getByRole("alert").textContent).toBe("Не больше 4 активных чипов: дождитесь, пока один закончит");
    // Another try once a place is free.
    fireEvent.click(within(field()!).getByRole("button", { name: "Чип с этим контекстом" }));
    expect(d.of("startChip")).toHaveLength(2);
    expect(within(field()!).queryByRole("alert")).toBeNull();
    await d.push({ t: "error", reqId: d.of("startChip")[1]!.reqId, code: "not_git_repo", params: { path: "/Users/me/plain" } });
    await settle();
    expect(within(field()!).getByRole("alert").textContent).toBe("Папка /Users/me/plain не в git-репозитории: чипу нужен свой worktree");
    // ↵ still replies here.
    fireEvent.keyDown(input, { key: "Enter" });
    expect(d.of("prompt")).toMatchObject([{ id: "s1", text: `> ${PARAGRAPH}\n\nпочини кэш` }]);
  });

  test("the field closed while the chip starts: the result does not open it again", async () => {
    const d = await mount();
    await selectParagraph();
    fireEvent.click(within(bar()!).getByRole("button", { name: CHIP_BUTTON }));
    fireEvent.keyDown(within(field()!).getByRole("textbox"), { key: "Escape" });
    expect(field()).toBeNull();
    await d.push({ t: "error", reqId: d.of("startChip")[0]!.reqId, code: "chip_limit", params: { id: "s1", active: 4, max: 4 } });
    await settle();
    expect(field()).toBeNull();
  });
});

describe("review fixes, round 1", () => {
  test("while the chip starts the field is read-only and ↵ sends nothing; a quote-only start can be retried in place", async () => {
    const d = await mount();
    await selectParagraph();
    fireEvent.click(within(bar()!).getByRole("button", { name: CHIP_BUTTON }));
    const input = within(field()!).getByRole("textbox") as HTMLTextAreaElement;
    expect(input.readOnly).toBe(true);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(d.of("prompt")).toEqual([]);
    expect((within(field()!).getByRole("button", { name: "Отправить" }) as HTMLButtonElement).disabled).toBe(true);

    await d.push({ t: "error", reqId: d.of("startChip")[0]!.reqId, code: "chip_limit", params: { id: "s1", active: 4, max: 4 } });
    await settle();
    expect(input.readOnly).toBe(false);
    // No text typed: the chip goes again with the quote alone, by the icon or ⌘↵.
    const icon = within(field()!).getByRole("button", { name: "Чип с этим контекстом" }) as HTMLButtonElement;
    expect(icon.disabled).toBe(false);
    fireEvent.keyDown(input, { key: "Enter", metaKey: true });
    expect(d.of("startChip")).toHaveLength(2);
    expect(d.of("startChip")[1]).toMatchObject({ quote: PARAGRAPH, text: "" });
    // A reply still needs text.
    await d.push({ t: "error", reqId: d.of("startChip")[1]!.reqId, code: "chip_limit", params: { id: "s1", active: 4, max: 4 } });
    await settle();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(d.of("prompt")).toEqual([]);
  });

  test("an open chip started from a selection shows the quote of its brief as a quote", async () => {
    const brief: ChatMessage = { role: "user", text: `> ${PARAGRAPH}\n\nпочини кэш`, timestamp: 3, origin: { kind: "parent", parentId: "s1" } };
    const d = new FakeDaemon({ sessions: [session({ isolation: "worktree", branch: "agent/cache" }), chip({ status: "done" })], messages: { c1: [brief] }, models: [{ id: "qwen3.8-27b", contextWindow: 65536 }] });
    render(wrap(<DaemonProvider client={d.client}>{<ConnectedMainWindow />}</DaemonProvider>));
    await settle();
    await act(async () => openSession("c1"));
    await settle();
    const quote = [...document.querySelectorAll("blockquote")].find((b) => b.textContent === PARAGRAPH);
    expect(quote).toBeTruthy();
    expect(quote!.parentElement!.textContent).toBe(`${PARAGRAPH}почини кэш`);
    expect(document.body.textContent).not.toContain(`> ${PARAGRAPH}`);
  });
});

describe("where there is no chip button", () => {
  test("a daemon before protocol 4: only «Ответить»", async () => {
    await mount({ protocolVersion: 3 });
    await selectParagraph();
    expect(within(bar()!).queryByRole("button", { name: CHIP_BUTTON })).toBeNull();
    fireEvent.click(within(bar()!).getByRole("button", { name: "Ответить" }));
    expect(field()!.textContent).not.toContain("⌘↵");
  });

  test("a session without a folder, and a chip's own transcript", async () => {
    await mount({ over: { scratch: true, isolation: "in-place", branch: null } });
    await selectParagraph();
    expect(within(bar()!).queryByRole("button", { name: CHIP_BUTTON })).toBeNull();
    cleanup();
    await mount({ extra: [chip({ status: "done" })], open: "c1" });
    await selectParagraph();
    expect(within(bar()!).queryByRole("button", { name: CHIP_BUTTON })).toBeNull();
  });
});

describe("error texts", () => {
  test("every code the daemon or the client gives has its text; an unknown one names its code", () => {
    const t = ru.t.bind(ru);
    const text = (code: string, params?: Record<string, string | number>) => chipStartError(new CommandError("startChip", { code: code as never, ...(params ? { params } : {}) }), t);
    expect(text("no_commits")).toBe("В репозитории ещё нет коммитов: чипу не от чего ответвиться");
    expect(text("worktree_missing", { path: "/w" })).toBe("Папка сессии /w пропала");
    expect(text("not_connected")).toBe("Нет связи с демоном");
    expect(text("connection_lost")).toBe("Связь с демоном прервалась, чип мог запуститься");
    expect(text("unsupported_by_daemon")).toBe("Демон не умеет запускать чипы вручную, перезапустите его");
    expect(text("nested_chip")).toBe("Чип не запускает своих чипов");
    expect(text("scratch_chip")).toBe("У сессии без папки нет чипов");
    expect(text("git_failed")).toBe("Не удалось запустить чип (git_failed)");
  });
});
