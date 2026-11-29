import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DaemonClient, type ChatMessage, type ServerMessage, type SocketLike } from "@code-gremlin/client";
import { DaemonProvider } from "@code-gremlin/client/react";
import { createI18n } from "@/i18n";
import { Transcript } from "./Transcript";
import { resetStepGroups } from "./StepGroup";

/** A daemon on the other end of a socket: answers hello and open, and sends what the test pushes. */
class FakeSocket implements SocketLike {
  readyState = 0;
  sent: { t: string; id?: string }[] = [];
  /** Answer `open` with this error instead of a snapshot. */
  refuse: ServerMessage | null = null;
  private listeners: Record<string, ((ev: never) => void)[]> = {};
  constructor(private readonly snapshot: () => ChatMessage[]) {
    queueMicrotask(() => {
      this.readyState = 1;
      this.emit("open", undefined);
    });
  }
  addEventListener(type: string, fn: (ev: never) => void) {
    (this.listeners[type] ??= []).push(fn);
  }
  send(data: string) {
    const msg = JSON.parse(data) as { t: string; id?: string };
    this.sent.push(msg);
    if (msg.t === "hello") this.push({ t: "init", sessions: initSessions, models: [], defaultModel: null, llmUrl: "http://llm", llmOnline: true });
    if (msg.t === "open") this.push(this.refuse ? { ...this.refuse, reqId: (msg as { reqId?: string }).reqId } as ServerMessage : { t: "snapshot", id: msg.id!, messages: this.snapshot() });
  }
  close() {
    this.readyState = 3;
  }
  /** The link drops: whatever the client sent last may never have reached the daemon. */
  drop() {
    this.readyState = 3;
    this.emit("close", { code: 1006 });
  }
  push(msg: ServerMessage) {
    queueMicrotask(() => this.emit("message", { data: JSON.stringify(msg) }));
  }
  private emit(type: string, ev: unknown) {
    for (const fn of this.listeners[type] ?? []) fn(ev as never);
  }
}

let socket: FakeSocket;
let client: DaemonClient;
/** Sessions the daemon lists in `init` (none unless a test says so). */
let initSessions: Extract<ServerMessage, { t: "init" }>["sessions"] = [];

async function mount(messages: ChatMessage[], lng: "ru" | "en" = "ru", refuse: ServerMessage | null = null) {
  initSessions = [];
  client = new DaemonClient({
    url: "ws://test",
    token: "t",
    createSocket: () => {
      socket = new FakeSocket(() => messages);
      socket.refuse = refuse;
      return socket;
    },
  });
  client.start();
  await act(async () => {
    await vi.waitFor(() => expect(client.getState().connection.status).toBe("connected"));
  });
  const view = render(
    <I18nextProvider i18n={createI18n(lng)}>
      <DaemonProvider client={client}>
        <Transcript sessionId="s1" />
      </DaemonProvider>
    </I18nextProvider>,
  );
  // The app root opens the session (GUI-012); the transcript only draws it.
  await act(async () => {
    await client.open("s1").catch(() => {});
    await vi.waitFor(() => expect(client.getState().transcript?.status).toBe(refuse ? "error" : "ready"));
  });
  return view;
}

/** Sends server messages and lets React catch up. */
async function push(...msgs: ServerMessage[]) {
  await act(async () => {
    for (const m of msgs) socket.push(m);
    await new Promise((r) => setTimeout(r, 0));
  });
}

const user = (text: string): ChatMessage => ({ role: "user", text, timestamp: 1 });
const reply = (over: Partial<Extract<ChatMessage, { role: "assistant" }>>): ChatMessage => ({
  role: "assistant",
  text: "",
  thinking: "",
  toolCalls: [],
  timestamp: 1,
  ...over,
});

beforeEach(() => {
  // The rows themselves: every step group (POLISH-087) starts open.
  resetStepGroups(true);
  vi.stubGlobal("ResizeObserver", undefined);
});
afterEach(() => {
  cleanup();
  client.stop();
  vi.unstubAllGlobals();
});

describe("Transcript", () => {
  it("shows the messages of the session it is given", async () => {
    await mount([
      user("Добавь resume"),
      reply({ text: "План:\n\n1. `resumeSession` читает снапшот\n2. Тесты\n\n```ts session/resume.ts\nconst a = 1;\n```" }),
    ]);
    expect(socket.sent.filter((m) => m.t === "open")).toHaveLength(1);
    expect(screen.getByText("Добавь resume").className).toContain("bubble");
    expect(document.querySelectorAll("ol.list > li")).toHaveLength(2);
    expect(screen.getByText("resumeSession").className).toContain("inlineCode");
    expect(screen.getByText("session/resume.ts").className).toContain("codePath");
    expect(document.querySelector(".codeLine")?.textContent).toBe("const a = 1;");
    expect(document.querySelector(".caret")).toBeNull();
  });

  it("streams a reply with the caret at the end of the last paragraph", async () => {
    await mount([user("Привет")]);
    await push({ t: "streamStart", id: "s1" });
    expect(document.querySelector(".md .caret")).not.toBeNull();
    await push({ t: "delta", id: "s1", kind: "text", delta: "Пока чипы работают" });
    expect(document.querySelector("p .caret")?.parentElement?.textContent).toBe("Пока чипы работают");
    await push({ t: "message", id: "s1", message: reply({ text: "Пока чипы работают" }) });
    expect(document.querySelector(".caret")).toBeNull();
    expect(screen.getByText("Пока чипы работают")).toBeTruthy();
  });

  it("keeps the caret with the text when the streamed reply has footnotes", async () => {
    await mount([user("Привет")]);
    await push({ t: "streamStart", id: "s1" }, { t: "delta", id: "s1", kind: "text", delta: "Факт[^1]\n\n[^1]: Источник" });
    const caret = document.querySelector(".caret")!;
    expect(caret.closest("section")).toBeNull();
    expect(caret.parentElement?.tagName).toBe("P");
    expect(caret.parentElement?.textContent).toContain("Факт");
  });

  it("shows a running call with the ring and time, then its result on click", async () => {
    await mount([user("Тесты")]);
    await push({ t: "message", id: "s1", message: reply({ toolCalls: [{ id: "c1", name: "bash", args: { command: "pnpm test" } }] }) });
    // The step group's live line and the row itself (the group is open in these tests).
    expect(screen.getAllByText("pnpm test")).toHaveLength(2);
    expect(document.querySelector(".spinner")).not.toBeNull();
    expect(screen.getByText("идёт · 0 s")).toBeTruthy();

    await push({ t: "message", id: "s1", message: { role: "toolResult", toolCallId: "c1", toolName: "bash", text: "23 passed", isError: false, timestamp: 2 } });
    expect(document.querySelector(".spinner")).toBeNull();
    expect(screen.getByLabelText("Выполнено")).toBeTruthy();
    expect(screen.queryByText("23 passed")).toBeNull();
    fireEvent.click(screen.getByRole("button", { expanded: false }));
    expect(screen.getByText("23 passed").className).toContain("outLine");
  });

  it("opens a failed call by itself, with the exit code and red error lines", async () => {
    await mount([
      reply({ toolCalls: [{ id: "c1", name: "bash", args: { command: "git apply x.patch" } }] }),
      { role: "toolResult", toolCallId: "c1", toolName: "bash", text: "error: patch failed\nhint: later\n\nCommand exited with code 1", isError: true, timestamp: 2 },
    ]);
    // The open step group and the row.
    expect(screen.getAllByRole("button", { expanded: true })).toHaveLength(2);
    expect(screen.getByText("код 1")).toBeTruthy();
    expect(screen.getByLabelText("Ошибка")).toBeTruthy();
    expect(screen.getByText("error: patch failed").className).toContain("outError");
    expect(screen.getByText("hint: later").className).not.toContain("outError");
    expect(screen.queryByText(/Command exited/)).toBeNull();
  });

  it("keeps reasoning collapsed until clicked", async () => {
    await mount([reply({ thinking: "Снапшот может отставать", text: "Добавлю доигрывание" })]);
    expect(screen.getByText("Размышления")).toBeTruthy();
    expect(screen.queryByText("Снапшот может отставать")).toBeNull();
    fireEvent.click(screen.getByText("Размышления"));
    expect(screen.getByText("Снапшот может отставать").className).toContain("quote");
  });

  it("ends a failed turn with the error block, text by code", async () => {
    await mount([user("Привет"), reply({ error: { code: "llm_error", detail: "HTTP 500" } })], "en");
    expect(screen.getByRole("alert").textContent).toContain("Turn interrupted");
    expect(screen.getByRole("alert").textContent).toContain("llm_error");
    expect(screen.getByRole("alert").textContent).toContain("The model server returned an error");
  });

  it("marks a reply the user stopped without the error block", async () => {
    await mount([user("Привет"), reply({ text: "Часть", error: { code: "aborted" } })]);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText("Ход остановлен")).toBeTruthy();
  });

  it("copies a code block", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    await mount([reply({ text: "```sh\nls -la\n```" })]);
    await act(async () => {
      fireEvent.click(screen.getByLabelText("Копировать"));
    });
    expect(writeText).toHaveBeenCalledWith("ls -la");
    expect(screen.getByLabelText("Скопировано")).toBeTruthy();
  });
});

describe("markdown safety", () => {
  it("shows an image's alt text and requests nothing", async () => {
    await mount([reply({ text: "Схема: ![диаграмма](https://example.com/x.png)" })]);
    expect(document.querySelector("img")).toBeNull();
    expect(screen.getByText(/Схема: диаграмма/)).toBeTruthy();
  });

  it("keeps footnote links in the reply and external links in the browser", async () => {
    await mount([reply({ text: "Факт[^1] и [сайт](https://example.com)\n\n[^1]: Источник" })]);
    const ref = document.querySelector('a[href^="#"]') as HTMLAnchorElement;
    expect(ref.target).toBe("");
    expect(ref.id).not.toBe("");
    const note = document.getElementById(decodeURIComponent(ref.hash.slice(1)))!;
    note.scrollIntoView = vi.fn();
    fireEvent.click(ref);
    expect(note.scrollIntoView).toHaveBeenCalled();
    expect((screen.getByText("сайт") as HTMLAnchorElement).target).toBe("_blank");
    expect(screen.getByText("Примечания").className).toContain("sr-only");
    expect(screen.queryByText("Footnotes")).toBeNull();
  });
});

describe("markdown details", () => {
  it("keeps spaces in a code block path", async () => {
    await mount([reply({ text: "```ts My Project/src/app.ts\nconst a = 1;\n```" })]);
    expect(screen.getByText("My Project/src/app.ts").className).toContain("codePath");
  });

  it("follows footnotes with a Cyrillic label and keeps their accessible names", async () => {
    await mount([reply({ text: "Факт[^прим]\n\n[^прим]: Источник" })]);
    const ref = document.querySelector('a[data-footnote-ref]') as HTMLAnchorElement;
    expect(ref.getAttribute("aria-describedby")).toBe("footnote-label");
    const back = document.querySelector("a[data-footnote-backref]") as HTMLAnchorElement;
    expect(back.getAttribute("aria-label")).toContain("Назад к тексту");
    const note = back.closest("li")!;
    note.scrollIntoView = vi.fn();
    fireEvent.click(ref);
    expect(note.scrollIntoView).toHaveBeenCalled();
  });
});

describe("open error", () => {
  it("shows a refused open as an error block with its code", async () => {
    await mount([], "ru", { t: "error", code: "internal", detail: "boom" });
    expect(screen.getByRole("alert").textContent).toContain("Не удалось открыть сессию");
    expect(screen.getByRole("alert").textContent).toContain("internal");
  });
});

describe("session error", () => {
  it("shows a reply that could not be saved", async () => {
    await mount([user("Привет"), reply({ text: "Готово" })]);
    await push({
      t: "session",
      session: {
        id: "s1", parentId: null, title: "t", repoRoot: "/r", cwd: "/r", branch: null, isolation: "in-place",
        model: { connectionId: "c", modelId: "m" }, permissionMode: "auto", status: "error", recap: "",
        error: { code: "save_failed", params: { id: "s1" } }, createdAt: 0, updatedAt: 0,
      },
    });
    expect(screen.getByRole("alert").textContent).toContain("Не удалось сохранить сессию на диск");
  });
});

describe("tool arguments", () => {
  it("opens a call that fails even after the user closed it while it ran", async () => {
    await mount([user("Пиши")]);
    await push({ t: "message", id: "s1", message: reply({ toolCalls: [{ id: "c1", name: "write", args: { path: "a.txt", content: "x" } }] }) });
    const row = screen.getByRole("button", { expanded: false });
    fireEvent.click(row);
    fireEvent.click(row);
    expect(row.getAttribute("aria-expanded")).toBe("false");
    await push({ t: "message", id: "s1", message: { role: "toolResult", toolCallId: "c1", toolName: "write", text: "error: denied", isError: true, timestamp: 2 } });
    expect(row.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("error: denied").className).toContain("outError");
  });

  it("shows the whole command when the row cuts it", async () => {
    const widths = vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockReturnValue(500);
    const client = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(100);
    await mount([
      reply({ toolCalls: [{ id: "c1", name: "bash", args: { command: "pnpm vitest run a-very-long-filter" } }] }),
      { role: "toolResult", toolCallId: "c1", toolName: "bash", text: "ok", isError: false, timestamp: 2 },
    ]);
    fireEvent.click(screen.getByRole("button", { expanded: false }));
    expect(screen.getByText("command").className).toContain("outLabel");
    expect(screen.getAllByText("pnpm vitest run a-very-long-filter")).toHaveLength(2);
    widths.mockRestore();
    client.mockRestore();
  });
});

describe("scrolling", () => {
  it("follows the bottom while the user is there and stays put once they scroll up", async () => {
    let grow: () => void = () => {};
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(cb: () => void) {
          grow = cb;
        }
        observe() {}
        disconnect() {}
      },
    );
    await mount([user("Привет")]);
    const el = document.querySelector(".scroll") as HTMLDivElement;
    // A scroll box like the browser's: 400 tall, scrollTop clamped to the content.
    let height = 1000;
    let top = 0;
    Object.defineProperty(el, "scrollHeight", { get: () => height });
    Object.defineProperty(el, "clientHeight", { get: () => 400 });
    Object.defineProperty(el, "scrollTop", { get: () => top, set: (v: number) => (top = Math.max(0, Math.min(v, height - 400))) });

    act(() => grow());
    expect(el.scrollTop).toBe(600);

    // The scroll event of that follow arrives after more text came in: still following.
    height = 1100;
    fireEvent.scroll(el);
    act(() => grow());
    expect(el.scrollTop).toBe(700);

    // The user scrolls up: the view stays where they left it.
    el.scrollTop = 300;
    fireEvent.scroll(el);
    height = 1500;
    act(() => grow());
    expect(el.scrollTop).toBe(300);

    // Back at the bottom: following again.
    el.scrollTop = 1100;
    fireEvent.scroll(el);
    height = 1600;
    act(() => grow());
    expect(el.scrollTop).toBe(1200);
  });
});

describe("model server does not answer (GUI-015)", () => {
  const meta = (status: "error" | "running") => ({
    id: "s1", parentId: null, title: "t", repoRoot: "/r", cwd: "/r", branch: null, isolation: "in-place" as const,
    model: { connectionId: "local", modelId: "m" }, permissionMode: "bypass" as const, status, recap: "",
    createdAt: 0, updatedAt: 0,
  });
  const down = { code: "llm_unreachable" as const, params: { url: "http://127.0.0.1:9931/v1" }, detail: "connect ECONNREFUSED 127.0.0.1:9931" };

  it("names the connection, shows the system error and the address, and retries the last message", async () => {
    await mount([user("Привет"), reply({ text: "Начал", error: down })]);
    await push({ t: "session", session: meta("error") });
    const block = screen.getByRole("alert");
    expect(block.textContent).toContain("llama.app не отвечает");
    expect(block.textContent).toContain("ECONNREFUSED 127.0.0.1:9931");
    fireEvent.click(screen.getByRole("button", { name: "Повторить" }));
    expect(socket.sent.filter((m) => m.t === "prompt")).toEqual([expect.objectContaining({ t: "prompt", id: "s1", text: "Привет" })]);
  });

  it("a deleted chip's report after the failed turn: one block, «Повторить» sends the user's message (CHIP-028)", async () => {
    const report = {
      role: "user" as const,
      text: '[task "C" was deleted by the user]',
      timestamp: 2,
      origin: { kind: "taskReport" as const, taskId: "c1", title: "C", status: "deleted" as const, branch: null, recap: "" },
    };
    await mount([user("Привет"), reply({ text: "Начал", error: down }), report]);
    await push({ t: "session", session: meta("error") });
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Повторить" }));
    expect(socket.sent.filter((m) => m.t === "prompt")).toEqual([expect.objectContaining({ t: "prompt", id: "s1", text: "Привет" })]);
  });

  it("a double click sends once", async () => {
    await mount([user("Привет"), reply({ error: down })]);
    await push({ t: "session", session: meta("error") });
    const button = screen.getByRole("button", { name: "Повторить" });
    fireEvent.click(button);
    fireEvent.click(button);
    expect(socket.sent.filter((m) => m.t === "prompt")).toHaveLength(1);
    // The queued retry was dropped before it started: the block is the last again and can retry.
    await push({ t: "session", session: meta("running") });
    await push({ t: "session", session: meta("error") });
    expect((screen.getByRole("button", { name: "Повторить" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("a retry lost with the link: after the reconnect the block can retry again", async () => {
    await mount([user("Привет"), reply({ error: down })]);
    await push({ t: "session", session: meta("error") });
    fireEvent.click(screen.getByRole("button", { name: "Повторить" }));
    expect((screen.getByRole("button", { name: "Повторить" }) as HTMLButtonElement).disabled).toBe(true);
    // The daemon after the reconnect lists the session as it was: no turn started.
    initSessions = [meta("error")];
    const lost = socket;
    await act(async () => lost.drop());
    await act(async () => {
      await vi.waitFor(() => expect(socket).not.toBe(lost));
      await vi.waitFor(() => expect(client.getState().connection.status).toBe("connected"));
    });
    await act(async () => {
      await vi.waitFor(() => expect((screen.getByRole("button", { name: "Повторить" }) as HTMLButtonElement).disabled).toBe(false));
    });
  });

  it("waits while a turn is under way, and drops the buttons once another turn follows", async () => {
    await mount([user("Привет"), reply({ error: down })]);
    await push({ t: "session", session: meta("running") });
    expect((screen.getByRole("button", { name: "Повторить" }) as HTMLButtonElement).disabled).toBe(true);
    await push({ t: "snapshot", id: "s1", messages: [user("Привет"), reply({ error: down }), user("Ещё раз"), reply({ text: "Готово" })] });
    expect(screen.queryByRole("button", { name: "Повторить" })).toBeNull();
    expect(screen.getByRole("alert").textContent).toContain("llama.app не отвечает");
  });

  it("another server: its address as the name; no system error in the detail: the code", async () => {
    await mount([user("Привет"), reply({ error: { code: "llm_unreachable" as const, params: { url: "http://10.0.0.5:8080/v1" }, detail: "fetch failed" } })]);
    expect(screen.getByRole("alert").textContent).toContain("10.0.0.5:8080 не отвечает");
    expect(screen.getByRole("alert").textContent).toContain("llm_unreachable");
  });
});
