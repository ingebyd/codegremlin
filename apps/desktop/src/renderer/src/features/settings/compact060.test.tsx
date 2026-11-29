// COMPACT-060: «Сжатие контекста» in the settings (the view alone and wired to a scripted daemon behind the
// real client), the reasons Jev did not help by code, and Jev's data in the transcript's strip.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { I18nextProvider } from "react-i18next";
import { DaemonProvider } from "@code-gremlin/client/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { ClientError, CompactionInfo, ServerMessage } from "@code-gremlin/client";
import { ConnectedMainWindow } from "@/app/MainWindow";
import { useOpenSessionStore } from "@/app/openSession";
import { CompactionStrip } from "@/features/compaction/CompactionStrip";
import { jevReasonCode, jevReasonText } from "@/features/compaction/reasons";
import { FakeDaemon, settle } from "@/features/composer/fakeDaemon.test-util";
import { createI18n } from "@/i18n";
import { hintOf } from "@/features/settings/hint.test-util";
import { compactionSettingsProps } from "@/stand/screens/compaction";
import { CompactionView, type CompactionViewProps } from "./compaction/CompactionView";
import { compactionSettingsErrorText } from "./compaction/errors";
import { settingsActions, useSettingsStore } from "./settingsStore";

function inI18n(node: ReactNode, lng: "ru" | "en" = "ru") {
  return render(<I18nextProvider i18n={createI18n(lng)}>{node}</I18nextProvider>);
}

afterEach(cleanup);

const CLOUD = "Jev отправляет переписку сессии (пути, команды, диффы) в облако OpenRouter. В каждом запросе стоит запрет хранения данных";
const NO_KEY = "Ключ OpenRouter не задан: пока его нет, сжатие делается пересказом";

function view(over: Partial<CompactionViewProps> = {}) {
  const props = compactionSettingsProps({
    onMethod: vi.fn(),
    onThreshold: vi.fn(),
    onSaveKey: vi.fn(async () => true),
    onTestKey: vi.fn(),
    onDeleteKey: vi.fn(),
    ...over,
  });
  inI18n(<CompactionView {...props} />);
  return props;
}

describe("the section", () => {
  test("the method with what it does and the cloud note next to it, whichever is chosen", () => {
    view({ settings: { threshold: 80, method: "summary" }, hasKey: false });
    expect(screen.getByRole("heading", { name: "Сжатие контекста" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Способ" }).textContent).toBe("Пересказ");
    expect(hintOf(screen.getByRole("button", { name: "Способ" }))).toMatch(/^Модель сессии пересказывает старые ходы/);
    expect(hintOf(screen.getByRole("button", { name: "Способ" }))).toContain(CLOUD);
    // Summary needs no key: no warning.
    expect(screen.queryByText(NO_KEY)).toBeNull();
    cleanup();
    view({ settings: { threshold: 80, method: "jev" }, hasKey: true });
    expect(screen.getByRole("button", { name: "Способ" }).textContent).toBe("Jev через OpenRouter");
    expect(hintOf(screen.getByRole("button", { name: "Способ" }))).toMatch(/^Jev убирает устаревшие вызовы инструментов/);
    expect(hintOf(screen.getByRole("button", { name: "Способ" }))).toContain(CLOUD);
    expect(screen.queryByText(NO_KEY)).toBeNull();
  });

  test("Jev without a key says the compaction falls back to the summary", () => {
    view({ settings: { threshold: 80, method: "jev" }, hasKey: false });
    expect(screen.getByRole("status").textContent).toBe(NO_KEY);
  });

  test("picking a method calls onMethod", () => {
    const p = view({ settings: { threshold: 80, method: "summary" } });
    fireEvent.click(screen.getByRole("button", { name: "Способ" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Jev через OpenRouter" }));
    expect(p.onMethod).toHaveBeenCalledWith("jev");
  });

  test("the threshold: a whole number from 10 to 100 on Enter or blur, anything else as null, esc as the stored value", () => {
    const p = view({ settings: { threshold: 80, method: "summary" } });
    const field = screen.getByRole("textbox", { name: "Порог заполнения" }) as HTMLInputElement;
    expect(field.value).toBe("80");
    fireEvent.change(field, { target: { value: "65" } });
    fireEvent.keyDown(field, { key: "Enter" });
    expect(p.onThreshold).toHaveBeenLastCalledWith(65);
    for (const bad of ["9", "101", "7.5", "abc", ""]) {
      fireEvent.change(field, { target: { value: bad } });
      fireEvent.blur(field);
      expect(p.onThreshold).toHaveBeenLastCalledWith(null);
    }
    // A blur after Enter sends nothing more (the confirmed value would undo the one just sent).
    const calls = (p.onThreshold as ReturnType<typeof vi.fn>).mock.calls.length;
    fireEvent.change(field, { target: { value: "55" } });
    fireEvent.keyDown(field, { key: "Enter" });
    fireEvent.blur(field);
    expect((p.onThreshold as ReturnType<typeof vi.fn>).mock.calls.slice(calls)).toEqual([[55]]);
    fireEvent.change(field, { target: { value: "50" } });
    fireEvent.keyDown(field, { key: "Escape" });
    expect(p.onThreshold).toHaveBeenLastCalledWith(80);
    expect(field.value).toBe("80");
  });

  test("a refused threshold marks the field and says why", () => {
    view({ settingsError: { code: "compaction_settings_invalid", params: { field: "threshold" } } });
    expect(screen.getByRole("alert").textContent).toBe("Порог: целое число от 10 до 100");
    expect(screen.getByRole("textbox", { name: "Порог заполнения" }).closest("[data-invalid]")).toBeTruthy();
  });

  test("a stored key: only «Ключ задан», check, replace and delete; never a value", () => {
    const p = view({ hasKey: true });
    expect(screen.getByText("Ключ задан")).toBeTruthy();
    expect(screen.queryByLabelText("Ключ OpenRouter")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Проверить" }));
    expect(p.onTestKey).toHaveBeenCalledWith();
    fireEvent.click(screen.getByRole("button", { name: "Удалить" }));
    expect(p.onDeleteKey).toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Заменить" }));
    const field = screen.getByLabelText("Ключ OpenRouter") as HTMLInputElement;
    expect(field.type).toBe("password");
    expect(field.value).toBe("");
    fireEvent.click(screen.getByRole("button", { name: "Отмена" }));
    expect(screen.getByText("Ключ задан")).toBeTruthy();
  });

  test("no key: type one, check it before saving, save it; the field clears after the save", async () => {
    const p = view({ hasKey: false });
    const field = screen.getByLabelText("Ключ OpenRouter") as HTMLInputElement;
    const save = screen.getByRole("button", { name: "Сохранить" }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.change(field, { target: { value: "  sk-or-v1-abc  " } });
    fireEvent.click(screen.getByRole("button", { name: "Проверить" }));
    expect(p.onTestKey).toHaveBeenCalledWith("sk-or-v1-abc");
    await act(async () => {
      fireEvent.click(save);
    });
    expect(p.onSaveKey).toHaveBeenCalledWith("sk-or-v1-abc");
    expect(field.value).toBe("");
  });

  test("a replacement being saved cannot be cancelled; edits of the draft report it", () => {
    const onKeyDraft = vi.fn();
    const { rerender } = inI18n(<CompactionView {...compactionSettingsProps({ hasKey: true, onKeyDraft })} />);
    fireEvent.click(screen.getByRole("button", { name: "Заменить" }));
    expect(onKeyDraft).toHaveBeenCalledTimes(1);
    fireEvent.change(screen.getByLabelText("Ключ OpenRouter"), { target: { value: "sk-or-v1-b" } });
    expect(onKeyDraft).toHaveBeenCalledTimes(2);
    rerender(
      <I18nextProvider i18n={createI18n("ru")}>
        <CompactionView {...compactionSettingsProps({ hasKey: true, onKeyDraft, keyBusy: "save" })} />
      </I18nextProvider>,
    );
    expect((screen.getByRole("button", { name: "Отмена" }) as HTMLButtonElement).disabled).toBe(true);
  });

  test("a failed save keeps what was typed", async () => {
    const p = view({ hasKey: false, onSaveKey: vi.fn(async () => false) });
    const field = screen.getByLabelText("Ключ OpenRouter") as HTMLInputElement;
    fireEvent.change(field, { target: { value: "sk-or-v1-abc" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Сохранить" }));
    });
    expect(p.onSaveKey).toHaveBeenCalled();
    expect(field.value).toBe("sk-or-v1-abc");
  });

  test("the check's result: works, or the error by its code", () => {
    view({ keyTest: { ok: true } });
    expect(screen.getByRole("status").textContent).toBe("Ключ работает: OpenRouter ответил, Jev доступен");
    cleanup();
    view({ hasKey: false, keyTest: { ok: true, draft: true } });
    expect(screen.getByText("Ключ работает: OpenRouter ответил. Сохраните его, чтобы Jev им пользовался")).toBeTruthy();
    cleanup();
    view({ keyTest: { ok: false, error: { code: "openrouter_unauthorized", params: { status: 401 } } } });
    expect(screen.getByRole("alert").textContent).toBe("OpenRouter не принял ключ (HTTP 401)");
    cleanup();
    view({ keyBusy: "test" });
    expect((screen.getByRole("button", { name: "Проверяю…" }) as HTMLButtonElement).disabled).toBe(true);
  });

  test("a daemon that does not report a key or the settings", () => {
    view({ settings: null, hasKey: null });
    expect(screen.getByText("Демон не прислал настройки сжатия")).toBeTruthy();
    expect(screen.getByText("Демон не сообщает о ключе OpenRouter: он старше этой версии приложения")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Способ" })).toBeNull();
  });

  test("English", () => {
    inI18n(<CompactionView {...compactionSettingsProps({ hasKey: false })} />, "en");
    expect(screen.getByRole("heading", { name: "Context compaction" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Method" }).textContent).toBe("Jev via OpenRouter");
    expect(screen.getByText("No OpenRouter key: until there is one, compaction is a summary")).toBeTruthy();
  });
});

describe("reasons by code", () => {
  const t = createI18n("ru").t;
  const text = (code: string, params?: Record<string, unknown>) => jevReasonText(t, { code: code as ClientError["code"], ...(params ? { params: params as never } : {}) });
  test("each code has words; an unknown one goes by its code", () => {
    expect(text("openrouter_no_key")).toBe("ключ OpenRouter не задан");
    expect(text("openrouter_unauthorized", { status: 403 })).toBe("OpenRouter не принял ключ (HTTP 403)");
    expect(text("openrouter_error", { status: 402 })).toBe("на счёте OpenRouter нет средств (HTTP 402)");
    expect(text("openrouter_error", { status: 404 })).toMatch(/нет эндпойнта Jev с запретом хранения/);
    expect(text("openrouter_error", { status: 429 })).toMatch(/ограничил частоту запросов/);
    expect(text("openrouter_error", { status: 503 })).toBe("OpenRouter вернул ошибку HTTP 503");
    expect(text("openrouter_unreachable")).toBe("OpenRouter недоступен: нет сети или он не ответил вовремя");
    expect(text("openrouter_invalid_answer")).toBe("OpenRouter прислал ответ не в формате Jev");
    expect(text("openrouter_key_invalid")).toMatch(/^это не ключ/);
    expect(text("jev_history_too_long")).toBe("история не помещается в один запрос Jev");
    expect(text("jev_low_gain", { reduction: 12 })).toBe("Jev сжал бы контекст только на 12%, нужно от 25%");
    expect(text("jev_low_gain", { reduction: 0 })).toBe("Jev сжал бы контекст меньше чем на 1%, нужно от 25%");
    // The case comes from `reason`, not from the percentage (COMPACT-062).
    expect(text("jev_low_gain", { reduction: 12, reason: "low" })).toBe("Jev сжал бы контекст только на 12%, нужно от 25%");
    expect(text("jev_low_gain", { reduction: 0, reason: "low" })).toBe("Jev сжал бы контекст меньше чем на 1%, нужно от 25%");
    expect(text("jev_low_gain", { reduction: 40, reason: "window" })).toBe("после Jev контекст всё равно не помещается в окно модели");
    expect(text("jev_low_gain", { reduction: 10, reason: "window" })).toBe("после Jev контекст всё равно не помещается в окно модели");
    expect(text("jev_low_gain", { reduction: 0, reason: "no_calls" })).toBe("в старых ходах нет вызовов инструментов, которые Jev мог бы убрать");
    // A record saved before `reason`: 25% or more could only be the window case there.
    expect(text("jev_low_gain", { reduction: 40 })).toBe("после Jev контекст всё равно не помещается в окно модели");
    expect(text("jev_low_gain", { reduction: 12 })).toBe("Jev сжал бы контекст только на 12%, нужно от 25%");
    expect(text("compaction_failed", { method: "jev", reason: "invalid_view" })).toBe("способ сжатия разорвал вызов инструмента и его результат");
    expect(text("compaction_failed", { method: "jev", reason: "no_gain" })).toBe("сжатый контекст не вышел бы меньше прежнего");
    expect(text("internal")).toBe("внутренняя ошибка демона");
    expect(text("brand_new")).toBe("код brand_new");
    expect(jevReasonCode({ code: "openrouter_error", params: { status: 402 } })).toBe("openrouter_error 402");
    expect(jevReasonCode({ code: "compaction_failed", params: { reason: "no_gain" } })).toBe("no_gain");
  });

  test("the settings write them as sentences; other codes as the connections do", () => {
    expect(compactionSettingsErrorText(t, { code: "openrouter_unreachable" })).toBe("OpenRouter недоступен: нет сети или он не ответил вовремя");
    expect(compactionSettingsErrorText(t, { code: "openrouter_key_invalid" })).toMatch(/^Это не ключ/);
    expect(compactionSettingsErrorText(t, { code: "compaction_settings_invalid", params: { field: "method" } })).toBe("Демон не принял способ сжатия");
    expect(compactionSettingsErrorText(t, { code: "not_connected" })).not.toMatch(/not_connected/);
  });
});

// ---- the strip: Jev's data ----

const BASE: CompactionInfo = { id: "c1", method: "summary", trigger: "manual", tokensBefore: 19480, tokensAfter: 5210, window: 32768, summary: "Сводка.", kept: 4, summarized: 26, at: Date.UTC(2026, 10, 25, 11, 41) };

describe("the strip with Jev", () => {
  test("Jev did not help: the label says so, the expanded strip gives the reason by code", () => {
    inI18n(<CompactionStrip info={{ ...BASE, fallback: { from: "jev", error: { code: "openrouter_no_key" } } }} />);
    const head = screen.getByRole("button", { name: "Контекст сжат: было 19,5k, стало 5,2k, пересказ (Jev не помог)" });
    fireEvent.click(head);
    expect(screen.getByText("Jev не помог: ключ OpenRouter не задан")).toBeTruthy();
    expect(screen.getByText("openrouter_no_key")).toBeTruthy();
    expect(screen.getByText("Пересказано 26 сообщений, ещё 4 модель получает как есть")).toBeTruthy();
    expect(screen.getByText("Сводка.")).toBeTruthy();
  });

  test("English fallback with a status", () => {
    inI18n(<CompactionStrip info={{ ...BASE, fallback: { from: "jev", error: { code: "openrouter_error", params: { status: 402 } } } }} defaultExpanded />, "en");
    expect(screen.getByRole("button", { name: "Context compacted: 19.5k to 5.2k, summary (Jev did not help)" })).toBeTruthy();
    expect(screen.getByText("Jev did not help: the OpenRouter account has no credits (HTTP 402)")).toBeTruthy();
  });

  const dropped = Array.from({ length: 14 }, (_, i) => ({ tool: i % 2 ? "bash" : "read", action: (i === 3 ? "result" : "call") as "call" | "result", input: `{"n":${i}}` }));
  const JEV: CompactionInfo = {
    ...BASE,
    method: "jev",
    summary: undefined,
    kept: 9,
    summarized: 23,
    jev: { calls: 31, kept: 14, resultsDropped: 1, callsDropped: 16, reduction: 61, requests: 2, usage: { input: 18240, output: 96 }, dropped },
  };

  test("a Jev compaction: what it removed, its requests, the first entries of the list and «Показать все»", () => {
    inI18n(<CompactionStrip info={JEV} />);
    fireEvent.click(screen.getByRole("button", { name: "Контекст сжат: было 19,5k, стало 5,2k, Jev" }));
    expect(screen.getByText("Изменено или убрано 23 сообщения, ещё 9 модель получает как есть")).toBeTruthy();
    expect(screen.queryByText(/Пересказано/)).toBeNull();
    expect(screen.getByText("Вызовы инструментов: 31; убрано с результатом 16, результат обрезан 1, оставлено 14. История сообщений меньше на 61%")).toBeTruthy();
    expect(screen.getByText("Запросов к OpenRouter: 2 · токенов 18,2k на входе, 96 на выходе")).toBeTruthy();
    const list = screen.getByRole("list", { name: "Что убрал Jev" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(10);
    expect(within(list).getAllByRole("listitem")[3]!.textContent).toBe('bash{"n":3}результат обрезан');
    expect(within(list).getAllByRole("listitem")[0]!.textContent).toBe('read{"n":0}вызов с результатом');
    // 17 went, 14 listed: the rest is counted once the whole list shows.
    expect(screen.queryByText(/не вошедших в список/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Показать все (14)" }));
    expect(within(list).getAllByRole("listitem")).toHaveLength(14);
    expect(screen.getByText("и ещё 3, не вошедших в список")).toBeTruthy();
    expect(screen.queryByText(/Сводка, которую получает модель/)).toBeNull();
  });

  test("malformed entries of a saved record are skipped, not drawn", () => {
    const bad = [null, { tool: "bash", action: "call", input: "ls" }, { tool: 3 }, "x"] as unknown as CompactionInfo["jev"] extends infer J ? (J extends { dropped: infer D } ? D : never) : never;
    inI18n(<CompactionStrip info={{ ...JEV, jev: { ...JEV.jev!, dropped: bad } }} defaultExpanded />);
    expect(within(screen.getByRole("list", { name: "Что убрал Jev" })).getAllByRole("listitem")).toHaveLength(1);
    cleanup();
    inI18n(<CompactionStrip info={{ ...JEV, jev: { ...JEV.jev!, dropped: null as never } }} defaultExpanded />);
    expect(screen.queryByRole("list")).toBeNull();
  });

  test("without usage only the requests; an empty list shows no list", () => {
    inI18n(<CompactionStrip info={{ ...JEV, jev: { ...JEV.jev!, usage: undefined, dropped: [] } }} defaultExpanded />);
    expect(screen.getByText("Запросов к OpenRouter: 2")).toBeTruthy();
    expect(screen.queryByRole("list")).toBeNull();
  });
});

// ---- wired: a scripted daemon behind the real client ----

beforeEach(() => {
  useOpenSessionStore.setState({ openSessionId: null });
  useSettingsStore.setState({ open: false, section: "connections", profile: null });
});

async function answer(d: FakeDaemon, t: Parameters<FakeDaemon["of"]>[0], reply: Record<string, unknown>) {
  const sent = d.of(t).at(-1) as { reqId: string };
  await d.push({ ...reply, reqId: sent.reqId } as ServerMessage);
}

async function mount() {
  const d = new FakeDaemon();
  render(
    <I18nextProvider i18n={createI18n("ru")}>
      <DaemonProvider client={d.client}>
        <ConnectedMainWindow />
      </DaemonProvider>
    </I18nextProvider>,
  );
  await settle();
  await d.push({ t: "compactionSettings", settings: { threshold: 80, method: "summary" } });
  await d.push({ t: "openRouterKey", hasKey: false });
  act(() => settingsActions.open("compaction"));
  await settle();
  return d;
}

describe("wired", () => {
  test("the menu has «Сжатие контекста»; the method and the threshold go to the daemon and follow its answer", async () => {
    const d = await mount();
    expect(screen.getByRole("button", { name: "Сжатие контекста" }).getAttribute("aria-current")).toBe("page");
    fireEvent.click(screen.getByRole("button", { name: "Способ" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Jev через OpenRouter" }));
    expect(d.of("compaction.settings").at(-1)).toMatchObject({ changes: { method: "jev" } });
    await answer(d, "compaction.settings", { t: "compactionSettings", settings: { threshold: 80, method: "jev" } });
    expect(screen.getByRole("button", { name: "Способ" }).textContent).toBe("Jev через OpenRouter");
    expect(screen.getByText(NO_KEY)).toBeTruthy();

    const field = screen.getByRole("textbox", { name: "Порог заполнения" });
    fireEvent.change(field, { target: { value: "70" } });
    fireEvent.keyDown(field, { key: "Enter" });
    expect(d.of("compaction.settings").at(-1)).toMatchObject({ changes: { threshold: 70 } });
    await answer(d, "compaction.settings", { t: "error", code: "config_write_failed" });
    expect(screen.getByRole("alert").textContent).not.toBe("");
    // Not a number: nothing is sent, the section says why.
    const count = d.of("compaction.settings").length;
    fireEvent.change(field, { target: { value: "5" } });
    fireEvent.blur(field);
    expect(d.of("compaction.settings")).toHaveLength(count);
    expect(screen.getByRole("alert").textContent).toBe("Порог: целое число от 10 до 100");
  });

  test("the key: set, check (an error by code), delete; another window's change shows live", async () => {
    const d = await mount();
    fireEvent.change(screen.getByLabelText("Ключ OpenRouter"), { target: { value: "sk-or-v1-secret" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Сохранить" }));
    });
    expect(d.of("openrouter.key.set").at(-1)).toMatchObject({ key: "sk-or-v1-secret" });
    await answer(d, "openrouter.key.set", { t: "openRouterKey", hasKey: true });
    await settle();
    expect(screen.getByText("Ключ задан")).toBeTruthy();
    expect(document.body.textContent).not.toContain("sk-or-v1-secret");

    fireEvent.click(screen.getByRole("button", { name: "Проверить" }));
    expect(d.of("openrouter.key.test").at(-1)).not.toHaveProperty("key");
    await answer(d, "openrouter.key.test", { t: "openRouterKeyTest", ok: false, error: { code: "openrouter_unreachable" } });
    await settle();
    expect(screen.getByRole("alert").textContent).toBe("OpenRouter недоступен: нет сети или он не ответил вовремя");

    fireEvent.click(screen.getByRole("button", { name: "Удалить" }));
    expect(d.of("openrouter.key.delete")).toHaveLength(1);
    await answer(d, "openrouter.key.delete", { t: "openRouterKey", hasKey: false });
    await settle();
    expect(screen.getByLabelText("Ключ OpenRouter")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();

    await d.push({ t: "openRouterKey", hasKey: true });
    expect(screen.getByText("Ключ задан")).toBeTruthy();
  });

  test("a second pick before the daemon answers the first is sent too: the last one wins", async () => {
    const d = await mount();
    fireEvent.click(screen.getByRole("button", { name: "Способ" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Jev через OpenRouter" }));
    fireEvent.click(screen.getByRole("button", { name: "Способ" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Пересказ" }));
    expect(d.of("compaction.settings").map((m) => m.changes)).toEqual([{ method: "jev" }, { method: "summary" }]);
    // The same value twice in a row is sent once.
    fireEvent.click(screen.getByRole("button", { name: "Способ" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Пересказ" }));
    expect(d.of("compaction.settings")).toHaveLength(2);
  });

  test("a check's answer for a key no longer on screen is dropped; editing the key clears a shown one", async () => {
    const d = await mount();
    const field = screen.getByLabelText("Ключ OpenRouter");
    fireEvent.change(field, { target: { value: "sk-or-v1-a" } });
    fireEvent.click(screen.getByRole("button", { name: "Проверить" }));
    fireEvent.change(field, { target: { value: "sk-or-v1-b" } });
    await answer(d, "openrouter.key.test", { t: "openRouterKeyTest", ok: true });
    await settle();
    expect(screen.queryByText(/Ключ работает/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Проверить" }));
    expect(d.of("openrouter.key.test").at(-1)).toMatchObject({ key: "sk-or-v1-b" });
    await answer(d, "openrouter.key.test", { t: "openRouterKeyTest", ok: true });
    await settle();
    expect(screen.getByText(/Ключ работает/)).toBeTruthy();
    fireEvent.change(field, { target: { value: "sk-or-v1-c" } });
    expect(screen.queryByText(/Ключ работает/)).toBeNull();
  });

  test("a key replaced in another window drops the check of the old one", async () => {
    const d = await mount();
    await d.push({ t: "openRouterKey", hasKey: true });
    fireEvent.click(screen.getByRole("button", { name: "Проверить" }));
    await answer(d, "openrouter.key.test", { t: "openRouterKeyTest", ok: true });
    await settle();
    expect(screen.getByText("Ключ работает: OpenRouter ответил, Jev доступен")).toBeTruthy();
    // Another window stored a new key: still «есть ключ», but the result was the old key's.
    await d.push({ t: "openRouterKey", hasKey: true });
    expect(screen.queryByText(/Ключ работает/)).toBeNull();
    // A settings change from elsewhere does not drop a check.
    fireEvent.click(screen.getByRole("button", { name: "Проверить" }));
    await answer(d, "openrouter.key.test", { t: "openRouterKeyTest", ok: true });
    await settle();
    await d.push({ t: "compactionSettings", settings: { threshold: 60, method: "summary" } });
    expect(screen.getByText(/Ключ работает/)).toBeTruthy();
  });

  test("a refused key keeps the field and says why", async () => {
    const d = await mount();
    fireEvent.change(screen.getByLabelText("Ключ OpenRouter"), { target: { value: "bad" } });
    fireEvent.click(screen.getByRole("button", { name: "Сохранить" }));
    await answer(d, "openrouter.key.set", { t: "error", code: "openrouter_key_invalid" });
    await settle();
    expect(screen.getByRole("alert").textContent).toMatch(/^Это не ключ/);
    expect((screen.getByLabelText("Ключ OpenRouter") as HTMLInputElement).value).toBe("bad");
    // Editing the rejected key clears its error.
    fireEvent.change(screen.getByLabelText("Ключ OpenRouter"), { target: { value: "sk-or-v1-good" } });
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
