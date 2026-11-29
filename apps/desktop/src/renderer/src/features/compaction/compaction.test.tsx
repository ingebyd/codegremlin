// COMPACT-059: the compaction strip (collapsed, expanded), the compaction under way, failures by code and
// «Сжать контекст» of the session menu, against an in-memory daemon behind the real client.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { DaemonClient, PROTOCOL_VERSION, type ChatMessage, type CompactionInfo, type SessionMeta, type SocketLike } from "@code-gremlin/client";
import { DaemonProvider } from "@code-gremlin/client/react";
import { ConnectedMainWindow } from "@/app/MainWindow";
import { openSession, useOpenSessionStore } from "@/app/openSession";
import { useSessionDrafts } from "@/features/composer/draft";
import { useSidebarStore } from "@/features/sidebar/sidebarStore";
import { transcriptItems } from "@/features/transcript/model";
import { createI18n } from "@/i18n";
import { useCompactErrors } from "./actions";
import { CompactionFailed, CompactionRunning, CompactionStrip, compactionFailureText } from "./CompactionStrip";

const INFO: CompactionInfo = {
  id: "c1",
  method: "summary",
  trigger: "manual",
  tokensBefore: 27904,
  tokensAfter: 6310,
  window: 32768,
  summary: "Сделано: парсер ответа.\nОткрыто: тесты стрима.",
  kept: 6,
  summarized: 42,
  at: Date.UTC(2026, 10, 25, 11, 41),
};

function inI18n(node: ReactNode, lng: "ru" | "en" = "ru") {
  return render(<I18nextProvider i18n={createI18n(lng)}>{node}</I18nextProvider>);
}

afterEach(() => cleanup());

describe("the strip", () => {
  test("collapsed: «Контекст сжат: было N, стало M, способ», nothing of the summary", () => {
    inI18n(<CompactionStrip info={INFO} />);
    const head = screen.getByRole("button", { name: "Контекст сжат: было 27,9k, стало 6,3k, пересказ" });
    expect(head.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText(/Сделано: парсер/)).toBeNull();
  });

  test("expanded: what the model gets, the trigger and the summary as it is", () => {
    inI18n(<CompactionStrip info={INFO} />);
    fireEvent.click(screen.getByRole("button", { name: /Контекст сжат/ }));
    expect(screen.getByRole("button", { name: /Контекст сжат/ }).getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("Пересказано 42 сообщения, ещё 6 модель получает как есть")).toBeTruthy();
    expect(screen.getByText(/^вручную · \d\d:\d\d · окно 32,8k$/)).toBeTruthy();
    expect(screen.getByText("Сводка, которую получает модель вместо старых ходов")).toBeTruthy();
    expect(screen.getByText(/Сделано: парсер ответа\.\s+Открыто: тесты стрима\./)).toBeTruthy();
  });

  test("English, small numbers, an unknown method by its id, a fallback", () => {
    inI18n(
      <CompactionStrip
        info={{ ...INFO, method: "other" as never, tokensBefore: 900, tokensAfter: 400, kept: 0, summary: undefined, fallback: { from: "jev", error: { code: "brand_new" as never } } }}
        defaultExpanded
      />,
      "en",
    );
    expect(screen.getByRole("button", { name: "Context compacted: 900 to 400, other (Jev did not help)" })).toBeTruthy();
    expect(screen.getByText("42 messages summarized")).toBeTruthy();
    expect(screen.getByText("Jev did not help: code brand_new")).toBeTruthy();
    expect(screen.queryByText(/Summary the model gets/)).toBeNull();
  });

  test("the transcript puts the strip where the compaction is, a failure after the messages before it", () => {
    const messages: ChatMessage[] = [
      { role: "user", text: "раз", timestamp: 1 },
      { role: "compaction", compaction: INFO, timestamp: 2 },
      { role: "user", text: "два", timestamp: 10 },
    ];
    const kinds = (at: number) =>
      transcriptItems({ messages, streaming: null, toolCalls: {} }, { compactionFailure: { trigger: "auto", method: "summary", error: { code: "nothing_to_compact" }, at } }).map((i) => i.kind);
    expect(kinds(5)).toEqual(["user", "compaction", "compactionFailed", "user"]);
    expect(kinds(20)).toEqual(["user", "compaction", "user", "compactionFailed"]);
  });
});

describe("order", () => {
  test("a stopped chip's divider comes before compactions after the stop", async () => {
    const { withChipStop } = await import("@/features/transcript/model");
    const items = transcriptItems({ messages: [{ role: "user", text: "бриф", timestamp: 1 }, { role: "compaction", compaction: { ...INFO, at: 50 }, timestamp: 50 }], streaming: null, toolCalls: {} });
    const session = { parentId: "p", status: "stopped" as const, stop: { reason: "restart" as const, at: 20 } };
    expect(withChipStop(items, session).map((i) => i.kind)).toEqual(["user", "chipStopped", "compaction"]);
    const early = transcriptItems({ messages: [{ role: "user", text: "бриф", timestamp: 1 }, { role: "compaction", compaction: { ...INFO, at: 10 }, timestamp: 10 }], streaming: null, toolCalls: {} });
    expect(withChipStop(early, session).map((i) => i.kind)).toEqual(["user", "compaction", "chipStopped"]);
  });
});

describe("failures by code", () => {
  const t = createI18n("ru").t;
  test("texts", () => {
    const text = (code: string, params?: Record<string, string>, trigger?: "auto" | "manual" | "overflow") => compactionFailureText(t, { code: code as never, ...(params ? { params } : {}) }, trigger);
    expect(text("nothing_to_compact")).toBe("Сжимать пока нечего: старых ходов для пересказа нет");
    expect(text("compaction_failed", { method: "summary", reason: "llm_unreachable" })).toBe("Сжать контекст не удалось: сервер модели не отвечает");
    expect(text("compaction_failed", { method: "summary", reason: "summary_cut" }, "auto")).toBe(
      "Автосжатие не удалось: сводка дважды упёрлась в предел длины ответа. Ход идёт без него",
    );
    expect(text("compaction_failed", { method: "summary", reason: "no_gain" }, "overflow")).toBe("Сжатие после переполнения не удалось: сжатый контекст не вышел бы меньше прежнего");
    expect(text("compaction_failed", { method: "summary", reason: "brand_new" })).toBe("Сжать контекст не удалось: причина brand_new");
    for (const reason of ["llm_error", "empty_summary", "invalid_view", "window_too_small"]) expect(text("compaction_failed", { reason })).not.toMatch(/причина/);
    expect(text("aborted")).toBe("Сжатие контекста остановлено");
    expect(text("save_failed")).toMatch(/^Контекст сжат, но запись о сжатии не легла на диск/);
    expect(text("not_connected")).toBe("Нет связи с демоном, сжатие не запущено");
    expect(text("connection_lost")).toMatch(/^Связь с демоном прервалась до его ответа/);
    expect(text("unknown_session")).toBe("Сессии больше нет, сжимать нечего");
    expect(text("internal")).toBe("Сжать контекст не удалось: internal");
  });

  test("a failure of the method is an alert with its reason, nothing to compact is a quiet status", () => {
    inI18n(<CompactionFailed failure={{ trigger: "manual", method: "summary", error: { code: "compaction_failed", params: { method: "summary", reason: "llm_error" } }, at: 1 }} />);
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toBe("Сжать контекст не удалось: сервер модели вернул ошибку на запрос сводкиllm_error");
    cleanup();
    inI18n(<CompactionFailed failure={{ trigger: "manual", error: { code: "nothing_to_compact" }, at: 1 }} />);
    expect(screen.getByRole("status").textContent).toBe("Сжимать пока нечего: старых ходов для пересказа нет");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  test("a failed summary after Jev did not help also says why Jev was not used (COMPACT-062)", () => {
    inI18n(
      <CompactionFailed
        failure={{
          trigger: "auto",
          method: "jev",
          error: { code: "compaction_failed", params: { method: "summary", reason: "llm_error" } },
          fallback: { from: "jev", error: { code: "openrouter_unauthorized", params: { status: 401 } } },
          at: 1,
        }}
      />,
    );
    expect(screen.getByRole("alert").textContent).toContain("сервер модели вернул ошибку на запрос сводки");
    expect(screen.getByText("Jev не помог: OpenRouter не принял ключ (HTTP 401)")).toBeTruthy();
    expect(screen.getByText("openrouter_unauthorized 401")).toBeTruthy();
  });

  test("after a cut of the step's results only the Jev fallback's reason is left (POLISH-070, codex round 2)", () => {
    const failure = { trigger: "auto" as const, method: "summary" as const, error: { code: "nothing_to_compact" as const }, fallback: { from: "jev" as const, error: { code: "openrouter_no_key" as const } }, at: 1 };
    const { unmount } = inI18n(<CompactionFailed failure={failure} />);
    expect(document.body.textContent).toContain("Сжимать пока нечего");
    unmount();
    inI18n(<CompactionFailed failure={{ ...failure, onlyFallback: true }} />);
    expect(document.body.textContent).not.toContain("Сжимать пока нечего");
    expect(document.body.textContent).toContain("Jev не помог");
    expect(screen.getByText("openrouter_no_key")).toBeTruthy();
  });

  test("context_overflow ends the turn with a text of its own", async () => {
    const daemon = new FakeDaemon([meta("s1", "Сессия")]);
    daemon.messages = [
      { role: "user", text: "длинная задача", timestamp: 1 },
      { role: "assistant", text: "", thinking: "", toolCalls: [], error: { code: "context_overflow" }, timestamp: 2 },
    ];
    mount(daemon);
    act(() => openSession("s1"));
    expect(await screen.findByText("Запрос не поместился в окно модели, ход остановлен")).toBeTruthy();
  });
});

// ---- connected: an in-memory daemon ----

function meta(id: string, title: string, extra: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id,
    parentId: null,
    title,
    repoRoot: "/w/app",
    cwd: "/w/app",
    branch: null,
    isolation: "in-place",
    model: { connectionId: "c", modelId: "m" },
    permissionMode: "auto",
    status: "done",
    recap: "",
    createdAt: 0,
    updatedAt: 0,
    ...extra,
  };
}

/** init, open and `compact`; `compact` is answered by `answer` (an error code) or held until the test pushes events. */
class FakeDaemon {
  sent: Array<Record<string, unknown>> = [];
  sockets: FakeSocket[] = [];
  messages: unknown[] = [];
  /** `compact` is refused with this code at once (a command error, no compaction started). */
  refuseCompact: string | null = null;
  /** A daemon from before M6 sends no compaction settings in init. */
  m6 = true;
  constructor(public sessions: SessionMeta[]) {}
  broadcast(msg: unknown) {
    for (const s of this.sockets) s.emit(msg);
  }
  handle(sock: FakeSocket, msg: Record<string, unknown>) {
    this.sent.push(msg);
    if (msg.t === "hello")
      sock.emit({ t: "init", sessions: this.sessions, models: [], defaultModel: null, llmUrl: "", llmOnline: false, ...(this.m6 ? { compactionSettings: { threshold: 80 }, protocolVersion: PROTOCOL_VERSION } : {}) });
    else if (msg.t === "open") sock.emit({ t: "snapshot", id: msg.id, messages: this.messages });
    else if (msg.t === "compact" && this.refuseCompact) {
      // Like the daemon: a failure of a compaction that began goes out as compactionEnd before the answer.
      if (this.refuseCompact === "nothing_to_compact" || this.refuseCompact === "compaction_failed")
        this.broadcast({ t: "compactionEnd", id: msg.id, trigger: "manual", method: "summary", error: { code: this.refuseCompact } });
      sock.emit({ t: "error", reqId: msg.reqId, code: this.refuseCompact, params: { id: msg.id } });
    }
  }
}

class FakeSocket implements SocketLike {
  readyState = 0;
  private listeners: Record<string, Array<(ev: never) => void>> = {};
  constructor(private daemon: FakeDaemon) {
    daemon.sockets.push(this);
    queueMicrotask(() => {
      this.readyState = 1;
      this.fire("open", undefined);
    });
  }
  addEventListener(type: string, listener: (ev: never) => void) {
    (this.listeners[type] ??= []).push(listener);
  }
  private fire(type: string, ev: unknown) {
    for (const l of this.listeners[type] ?? []) l(ev as never);
  }
  emit(msg: unknown) {
    queueMicrotask(() => this.fire("message", { data: JSON.stringify(msg) }));
  }
  send(data: string) {
    this.daemon.handle(this, JSON.parse(data) as Record<string, unknown>);
  }
  close() {
    this.readyState = 3;
    this.fire("close", { code: 1000 });
  }
}

function mount(daemon: FakeDaemon) {
  const client = new DaemonClient({ url: "ws://test", token: "t", createSocket: () => new FakeSocket(daemon) });
  render(
    <I18nextProvider i18n={createI18n("ru")}>
      <DaemonProvider client={client}>
        <ConnectedMainWindow />
      </DaemonProvider>
    </I18nextProvider>,
  );
  return client;
}

beforeEach(() => {
  useOpenSessionStore.setState({ openSessionId: null });
  useSessionDrafts.setState({ drafts: {} });
  useSidebarStore.setState({ collapsed: false, overlayOpen: false, renamingId: null, menu: null, deletingId: null, projectOrder: [] });
  useCompactErrors.setState({ errors: new Map() });
  (window as { agent?: unknown }).agent = { homeDir: "/Users/me", reveal: () => {}, prefs: { load: async () => ({}), save: () => {} } };
});
afterEach(() => {
  delete (window as { agent?: unknown }).agent;
});

const openMenu = async (title: string) => fireEvent.click(await screen.findByRole("button", { name: `Действия с сессией «${title}»` }));

describe("connected", () => {
  test("the strip after a reload: the snapshot has it where the compaction happened", async () => {
    const daemon = new FakeDaemon([meta("s1", "Сессия")]);
    daemon.messages = [
      { role: "user", text: "первый ход", timestamp: 1 },
      { role: "compaction", compaction: INFO, timestamp: 2 },
      { role: "user", text: "второй ход", timestamp: 3 },
    ];
    mount(daemon);
    act(() => openSession("s1"));
    const strip = await screen.findByRole("button", { name: /^Контекст сжат: было 27,9k, стало 6,3k, пересказ$/ });
    const order = [...document.querySelectorAll("[role=separator], [class*=bubble]")].map((el) => el.textContent);
    expect(order).toEqual(["первый ход", strip.textContent, "второй ход"]);
  });

  test("«Сжать контекст» sends compact; the compaction under way, then its strip arrives live", async () => {
    const daemon = new FakeDaemon([meta("s1", "Сессия")]);
    daemon.messages = [{ role: "user", text: "привет", timestamp: 1 }];
    mount(daemon);
    act(() => openSession("s1"));
    await screen.findByText("привет");
    await openMenu("Сессия");
    const item = screen.getByRole("menuitem", { name: /Сжать контекст/ });
    expect((item as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(item);
    await waitFor(() => expect(daemon.sent.some((m) => m.t === "compact" && m.id === "s1")).toBe(true));
    expect(screen.queryByRole("menu")).toBeNull();

    const startedAt = Date.now();
    act(() => {
      daemon.broadcast({ t: "session", session: { ...daemon.sessions[0], compacting: { trigger: "manual", method: "summary", startedAt } } });
      daemon.broadcast({ t: "compactionStart", id: "s1", trigger: "manual", method: "summary", tokensBefore: 27904, window: 32768 });
    });
    // The live region is the text without the seconds; the seconds are drawn next to it.
    expect((await screen.findByRole("status")).textContent).toBe("Контекст сжимается: пересказ");
    expect(screen.getByRole("status").parentElement!.textContent).toMatch(/^Контекст сжимается: пересказ · \d+ s$/);
    // While it runs the menu item waits, and «Остановить» stops it (the idle session's status stays «done»).
    await openMenu("Сессия");
    expect((screen.getByRole("menuitem", { name: /Сжать контекст/ }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("menuitem", { name: /Остановить/ }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });

    const compacted = { ...INFO, at: Date.now() };
    act(() => {
      daemon.broadcast({ t: "session", session: { ...daemon.sessions[0] } });
      daemon.broadcast({ t: "compactionEnd", id: "s1", trigger: "manual", method: "summary", compaction: compacted });
      daemon.broadcast({ t: "message", id: "s1", message: { role: "compaction", compaction: compacted, timestamp: compacted.at } });
    });
    expect(await screen.findByRole("button", { name: /^Контекст сжат/ })).toBeTruthy();
    expect(screen.queryByText(/Контекст сжимается/)).toBeNull();
  });

  test("a failed compaction shows by its code until the next one starts", async () => {
    const daemon = new FakeDaemon([meta("s1", "Сессия")]);
    daemon.messages = [{ role: "user", text: "привет", timestamp: 1 }];
    mount(daemon);
    act(() => openSession("s1"));
    await screen.findByText("привет");
    act(() =>
      daemon.broadcast({ t: "compactionEnd", id: "s1", trigger: "auto", method: "summary", error: { code: "compaction_failed", params: { method: "summary", reason: "empty_summary" } } }),
    );
    expect((await screen.findByRole("alert")).textContent).toMatch(/^Автосжатие не удалось: модель дважды вернула пустую сводку\. Ход идёт без него/);
    act(() => daemon.broadcast({ t: "compactionStart", id: "s1", trigger: "manual", method: "summary", tokensBefore: 1, window: 2 }));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  });

  test("a manual compaction waiting for a run slot says it waits in the queue, then that it runs (POLISH-069)", async () => {
    const daemon = new FakeDaemon([meta("s1", "Сессия")]);
    daemon.messages = [{ role: "user", text: "привет", timestamp: 1 }];
    mount(daemon);
    act(() => openSession("s1"));
    await screen.findByText("привет");
    const startedAt = Date.now();
    act(() => daemon.broadcast({ t: "session", session: { ...daemon.sessions[0], compacting: { trigger: "manual", method: "summary", startedAt, queued: true } } }));
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("Сжатие контекста ждёт очереди: пересказ"));
    expect(screen.getByRole("status").parentElement!.textContent).toMatch(/^Сжатие контекста ждёт очереди: пересказ · \d+ s$/);
    // «Остановить» takes it out of the queue, as for a compaction under way.
    await openMenu("Сессия");
    expect((screen.getByRole("menuitem", { name: /Остановить/ }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    act(() => daemon.broadcast({ t: "session", session: { ...daemon.sessions[0], compacting: { trigger: "manual", method: "summary", startedAt: startedAt + 1 } } }));
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("Контекст сжимается: пересказ"));
  });

  test("the queued compaction in English", () => {
    inI18n(<CompactionRunning method="summary" startedAt={Date.now()} queued />, "en");
    return waitFor(() => expect(screen.getByRole("status").textContent).toBe("Context compaction is waiting in the queue: summary"));
  });

  test("«nothing to compact» of the automatic compaction goes once the same step's results are cut (POLISH-069)", async () => {
    const daemon = new FakeDaemon([meta("s1", "Сессия", { status: "running" })]);
    daemon.messages = [
      { role: "user", text: "прочитай файлы", timestamp: 1 },
      { role: "assistant", text: "", thinking: "", toolCalls: [{ id: "", name: "read", args: { path: "a.md" } }], timestamp: 2 },
      { role: "toolResult", toolCallId: "", toolName: "read", text: "строка 1\nстрока 2", isError: false, timestamp: 3 },
    ];
    mount(daemon);
    act(() => openSession("s1"));
    await screen.findByText("прочитай файлы");
    act(() => {
      daemon.broadcast({ t: "compactionStart", id: "s1", trigger: "auto", method: "summary", tokensBefore: 30000, window: 32768 });
      daemon.broadcast({ t: "compactionEnd", id: "s1", trigger: "auto", method: "summary", error: { code: "nothing_to_compact" } });
    });
    await waitFor(() => expect(screen.queryByText("Сжимать пока нечего: старых ходов для пересказа нет")).toBeTruthy());
    act(() =>
      daemon.broadcast({ t: "toolResultTruncated", id: "s1", toolCallId: "", resultIndex: 0, truncation: { totalChars: 17, removedChars: 8, removedLines: 1, removedImages: 0, window: 32768 } }),
    );
    await waitFor(() => expect(screen.queryByText("Сжимать пока нечего: старых ходов для пересказа нет")).toBeNull());
  });

  test("a turn error stays the transcript's last block after a compaction: no copy of it", async () => {
    const daemon = new FakeDaemon([meta("s1", "Сессия", { status: "error", error: { code: "llm_error" } })]);
    daemon.messages = [
      { role: "user", text: "задача", timestamp: 1 },
      { role: "assistant", text: "", thinking: "", toolCalls: [], error: { code: "llm_error" }, timestamp: 2 },
      { role: "compaction", compaction: INFO, timestamp: 3 },
    ];
    mount(daemon);
    act(() => openSession("s1"));
    await screen.findByRole("button", { name: /^Контекст сжат/ });
    // One turn error block (the sidebar row's recap says it too).
    expect(screen.getAllByRole("alert").filter((e) => e.textContent?.includes("Сервер модели вернул ошибку")).length).toBe(1);
  });

  test("a compact the daemon refused without an event (stopped in the queue) still shows", async () => {
    const daemon = new FakeDaemon([meta("s1", "Сессия")]);
    daemon.messages = [{ role: "user", text: "привет", timestamp: 1 }];
    daemon.refuseCompact = "aborted";
    mount(daemon);
    act(() => openSession("s1"));
    await screen.findByText("привет");
    await openMenu("Сессия");
    fireEvent.click(screen.getByRole("menuitem", { name: /Сжать контекст/ }));
    expect((await screen.findByRole("status")).textContent).toBe("Сжатие контекста остановлено");
  });

  test("a daemon from before M6: «Сжать контекст» is inactive", async () => {
    const daemon = new FakeDaemon([meta("s1", "Сессия")]);
    daemon.m6 = false;
    mount(daemon);
    await openMenu("Сессия");
    expect((screen.getByRole("menuitem", { name: /Сжать контекст/ }) as HTMLButtonElement).disabled).toBe(true);
  });

  test("a refused compact command shows its own line; a new try clears it", async () => {
    const daemon = new FakeDaemon([meta("s1", "Сессия")]);
    daemon.messages = [{ role: "user", text: "привет", timestamp: 1 }];
    daemon.refuseCompact = "unknown_session";
    mount(daemon);
    act(() => openSession("s1"));
    await screen.findByText("привет");
    await openMenu("Сессия");
    fireEvent.click(screen.getByRole("menuitem", { name: /Сжать контекст/ }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/^Сессии больше нет, сжимать нечего/);
    daemon.refuseCompact = null;
    await openMenu("Сессия");
    fireEvent.click(screen.getByRole("menuitem", { name: /Сжать контекст/ }));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    // A refusal the daemon also reports as compactionEnd is not kept twice.
    daemon.refuseCompact = "nothing_to_compact";
    await openMenu("Сессия");
    fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: /Сжать контекст/ }));
    await waitFor(() => expect(daemon.sent.filter((m) => m.t === "compact").length).toBe(3));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(useCompactErrors.getState().errors.size).toBe(0);
  });
});

describe("shownFailure", () => {
  test("returns the objects as they are; a lost link only while it is down; an older failure under a newer strip", async () => {
    const { shownFailure } = await import("./actions");
    const reported = { trigger: "auto" as const, method: "summary" as const, error: { code: "compaction_failed" as const }, at: 10 };
    const lost = { trigger: "manual" as const, error: { code: "connection_lost" as const }, at: 20 };
    expect(shownFailure(reported, undefined, undefined, undefined)).toBe(reported);
    expect(shownFailure(reported, lost, undefined, undefined, false)).toBe(lost);
    expect(shownFailure(reported, lost, undefined, undefined, true)).toBe(reported);
    expect(shownFailure(reported, undefined, undefined, 11)).toBeUndefined();
    const compacting = { compacting: { trigger: "manual" as const, method: "summary" as const, startedAt: 1 } };
    expect(shownFailure(reported, undefined, compacting, undefined)).toBeUndefined();
    // The link is down: the last `compacting` heard does not hide the unknown outcome.
    expect(shownFailure(reported, lost, compacting, undefined, false)).toBe(lost);
  });
});
