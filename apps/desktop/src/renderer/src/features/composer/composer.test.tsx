import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { I18nextProvider } from "react-i18next";
import { DaemonProvider } from "@code-gremlin/client/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createI18n } from "@/i18n";
import { connectionAddress, connectionName } from "./connection";
import { FakeDaemon, session, settle } from "./fakeDaemon.test-util";
import { enterAction } from "./keys";
import { NewSessionChat, resetFirstLaunchMenu } from "./NewSessionChat";
import { useNewSessionDraft, useSessionDrafts } from "./draft";
import { useQueueStore } from "./queue";
import { QueueDispatcher } from "./QueueDispatcher";
import { SessionComposer } from "./SessionComposer";
import { setRunError, useRunErrors } from "@/features/chat-header/runErrors";
import { settingsActions, useSettingsStore } from "@/features/settings/settingsStore";

const MODELS = [
  { id: "qwen3.8-27b", contextWindow: 65536, loaded: true },
  { id: "gemma-4-12b-it-q6", contextWindow: 32768 },
];

function mount(daemon: FakeDaemon, children: ReactNode) {
  return render(
    <I18nextProvider i18n={createI18n("ru")}>
      <DaemonProvider client={daemon.client}>
        <QueueDispatcher />
        {children}
      </DaemonProvider>
    </I18nextProvider>,
  );
}

const textbox = () => screen.getByRole("textbox") as HTMLTextAreaElement;
const type = (text: string) => fireEvent.change(textbox(), { target: { value: text } });
const enter = (mods: Partial<KeyboardEventInit> = {}) => fireEvent.keyDown(textbox(), { key: "Enter", ...mods });

beforeEach(() => {
  useQueueStore.setState({ queues: {} });
  useNewSessionDraft.setState({ text: "", creating: false, error: null, errorCwd: null });
  useSessionDrafts.setState({ drafts: {} });
  resetFirstLaunchMenu();
});
afterEach(() => {
  cleanup();
  delete window.agent;
});

describe("connection name", () => {
  test("llama.app on its default address, host:port otherwise", () => {
    expect(connectionName("http://127.0.0.1:9931/v1")).toBe("llama.app");
    expect(connectionName("http://localhost:9931/v1")).toBe("llama.app");
    expect(connectionName("http://127.0.0.1:1234/v1")).toBe("127.0.0.1:1234");
    expect(connectionAddress("http://127.0.0.1:9931/v1")).toBe("127.0.0.1:9931");
    expect(connectionName(null)).toBe("");
  });
});

describe("enter", () => {
  const ev = (o: Partial<{ key: string; shiftKey: boolean; altKey: boolean; metaKey: boolean; ctrlKey: boolean; isComposing: boolean }>) =>
    ({ key: "Enter", shiftKey: false, altKey: false, metaKey: false, ctrlKey: false, ...o, nativeEvent: { isComposing: !!o.isComposing } }) as never;
  test("↵ sends, ⌘↵ queues, ⇧↵ and IME are text", () => {
    expect(enterAction(ev({}))).toBe("send");
    expect(enterAction(ev({ metaKey: true }))).toBe("queue");
    expect(enterAction(ev({ shiftKey: true }))).toBeNull();
    expect(enterAction(ev({ isComposing: true }))).toBeNull();
    expect(enterAction(ev({ key: "a" }))).toBeNull();
  });
});

describe("session composer", () => {
  test("idle: ↵ sends the text, the button follows the text", async () => {
    const d = new FakeDaemon({ sessions: [session()], models: MODELS });
    mount(d, <SessionComposer sessionId="s1" />);
    await settle();
    expect(textbox().placeholder).toBe("Ответить или поставить задачу");
    const send = screen.getByRole("button", { name: "Отправить" }) as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    type("привет");
    expect(send.disabled).toBe(false);
    enter({ shiftKey: true });
    expect(d.of("prompt")).toHaveLength(0);
    enter();
    expect(d.of("prompt")).toMatchObject([{ t: "prompt", id: "s1", text: "привет" }]);
    expect(textbox().value).toBe("");
    // Mode and model of the session, display only.
    expect(screen.getByText("Bypass")).toBeTruthy();
    expect(screen.getByText("qwen3.8-27b")).toBeTruthy();
    expect(screen.getByText("llama.app")).toBeTruthy();
  });

  test("running: stop aborts, ⌘↵ queues, the queue goes out after a finished turn", async () => {
    const d = new FakeDaemon({ sessions: [session({ status: "running" })], models: MODELS });
    mount(d, <SessionComposer sessionId="s1" />);
    await settle();
    expect(textbox().placeholder).toBe("↵ отправить, ⌘↵ в очередь");
    fireEvent.click(screen.getByRole("button", { name: "Остановить" }));
    expect(d.of("abort")).toMatchObject([{ t: "abort", id: "s1" }]);

    type("первое");
    enter({ metaKey: true });
    type("второе");
    enter({ metaKey: true });
    expect(d.of("prompt")).toHaveLength(0);
    expect(screen.getByText("2 сообщения в очереди")).toBeTruthy();
    expect(screen.getByText("первое")).toBeTruthy();

    // One message per finished turn.
    await d.push({ t: "session", session: session({ status: "done" }) });
    expect(d.of("prompt").map((m) => m.text)).toEqual(["первое"]);
    expect(screen.getByText("1 сообщение в очереди")).toBeTruthy();
    await d.push({ t: "session", session: session({ status: "running" }) });
    await d.push({ t: "session", session: session({ status: "done" }) });
    expect(d.of("prompt").map((m) => m.text)).toEqual(["первое", "второе"]);
    expect(screen.queryByText(/в очереди$/)).toBeNull();
  });

  test("a stopped or failed turn does not send the queue", async () => {
    const d = new FakeDaemon({ sessions: [session({ status: "running" })], models: MODELS });
    mount(d, <SessionComposer sessionId="s1" />);
    await settle();
    type("потом");
    enter({ metaKey: true });
    await d.push({ t: "session", session: session({ status: "stopped" }) });
    await d.push({ t: "session", session: session({ status: "error" }) });
    expect(d.of("prompt")).toHaveLength(0);
    expect(screen.getByText("1 сообщение в очереди")).toBeTruthy();
  });

  test("queue bar: send now, edit, remove", async () => {
    const d = new FakeDaemon({ sessions: [session({ status: "running" })], models: MODELS });
    mount(d, <SessionComposer sessionId="s1" />);
    await settle();
    for (const text of ["a", "b", "c"]) {
      type(text);
      enter({ metaKey: true });
    }
    fireEvent.click(screen.getByRole("button", { name: "Отправить сейчас" }));
    expect(d.of("prompt")).toMatchObject([{ t: "prompt", id: "s1", text: "a" }]);
    fireEvent.click(screen.getByRole("button", { name: "Изменить" }));
    expect(textbox().value).toBe("b");
    fireEvent.click(screen.getByRole("button", { name: "Убрать из очереди" }));
    expect(screen.queryByText(/в очереди$/)).toBeNull();
    expect(d.of("prompt")).toHaveLength(1);
  });

  test("a send the client could not dispatch keeps the text and the queue", async () => {
    const d = new FakeDaemon({ sessions: [session({ status: "running" })], models: MODELS });
    mount(d, <SessionComposer sessionId="s1" />);
    await settle();
    type("в очередь");
    enter({ metaKey: true });
    d.closing();
    fireEvent.click(screen.getByRole("button", { name: "Отправить сейчас" }));
    expect(screen.getByText("1 сообщение в очереди")).toBeTruthy();
    await d.push({ t: "session", session: session({ status: "done" }) });
    expect(screen.getByText("1 сообщение в очереди")).toBeTruthy();
    type("напрямую");
    enter();
    expect(textbox().value).toBe("напрямую");
    expect(d.of("prompt")).toHaveLength(0);
  });

  test("a queued message that could not go out after the turn goes out after the reconnect", async () => {
    const d = new FakeDaemon({ sessions: [session({ status: "running" })], models: MODELS });
    mount(d, <SessionComposer sessionId="s1" />);
    await settle();
    type("после хода");
    enter({ metaKey: true });
    d.closing();
    await d.push({ t: "session", session: session({ status: "done" }) });
    expect(d.of("prompt")).toHaveLength(0);
    await d.drop({ sessions: [session({ status: "done" })] });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 900));
    });
    await settle();
    expect(d.of("prompt")).toMatchObject([{ id: "s1", text: "после хода" }]);
    expect(screen.queryByText(/в очереди$/)).toBeNull();
  });

  test("a new client (the daemon came back on another address) still sends the queue of a turn that finished meanwhile", async () => {
    const a = new FakeDaemon({ sessions: [session({ status: "running" })], models: MODELS });
    const view = mount(a, <SessionComposer sessionId="s1" />);
    await settle();
    type("после хода");
    enter({ metaKey: true });
    await a.drop({});
    const b = new FakeDaemon({ sessions: [session({ status: "done" })], models: MODELS });
    view.rerender(
      <I18nextProvider i18n={createI18n("ru")}>
        <DaemonProvider client={b.client}>
          <QueueDispatcher />
          <SessionComposer sessionId="s1" />
        </DaemonProvider>
      </I18nextProvider>,
    );
    await settle();
    expect(a.of("prompt")).toHaveLength(0);
    expect(b.of("prompt")).toMatchObject([{ id: "s1", text: "после хода" }]);
    a.client.stop();
  });

  test("no connection: dimmed, nothing is sent", async () => {
    const d = new FakeDaemon({ sessions: [session()], models: MODELS });
    mount(d, <SessionComposer sessionId="s1" />);
    // Before init: not connected.
    expect(textbox().placeholder).toBe("Отправка недоступна, пока нет связи с демоном");
    expect(textbox().disabled).toBe(true);
  });

  test("server down: red dot and «нет связи»", async () => {
    const d = new FakeDaemon({ sessions: [session()], models: [], llmOnline: false });
    mount(d, <SessionComposer sessionId="s1" />);
    await settle();
    expect(screen.getByText("llama.app · нет связи")).toBeTruthy();
  });
});

describe("new session, first launch (screen 20)", () => {
  test("a daemon before protocol 3: choose model and folder, ↵ creates the session and hands over its id", async () => {
    // Without sessions without a folder (POLISH-078) the folder is still needed.
    const d = new FakeDaemon({ models: MODELS, protocolVersion: 2 });
    window.agent = { daemon: vi.fn(), pickFolder: vi.fn(async () => "/Users/me/dev/Code-Gremlin"), homeDir: "/Users/me" } as unknown as NonNullable<typeof window.agent>;
    const onCreated = vi.fn();
    mount(d, <NewSessionChat onCreated={onCreated} />);
    await settle();
    expect(screen.getByText("Выберите модель и опишите задачу")).toBeTruthy();
    const send = screen.getByRole("button", { name: "Отправить" }) as HTMLButtonElement;
    type("Сделай resume");
    expect(send.disabled).toBe(true);

    // First launch: the list is open by itself.
    expect(screen.getByRole("menu")).toBeTruthy();
    expect(screen.getByText("127.0.0.1:9931")).toBeTruthy();
    expect(screen.getByText("загружена")).toBeTruthy();
    expect(screen.getByText("64k")).toBeTruthy();
    fireEvent.click(screen.getByRole("menuitem", { name: /gemma-4-12b-it-q6/ }));
    expect(screen.queryByRole("menu")).toBeNull();
    expect(screen.getByText("gemma-4-12b-it-q6")).toBeTruthy();
    // Only the folder is missing now (POLISH-208): still grey, but a click asks for the folder.
    expect(send.dataset.blocked).toBe("");

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Выбрать папку/ }));
    });
    expect(screen.getByRole("button", { name: /Code-Gremlin/ })).toBeTruthy();
    expect(send.disabled).toBe(false);

    enter();
    expect(d.of("create")).toMatchObject([{ t: "create", cwd: "/Users/me/dev/Code-Gremlin", prompt: "Сделай resume", model: "gemma-4-12b-it-q6" }]);
    const reqId = d.of("create")[0]!.reqId;
    await d.push({ t: "created", reqId, id: "new" });
    await d.push({ t: "session", session: session({ id: "new", status: "queued" }) });
    await settle();
    expect(onCreated).toHaveBeenCalledWith("new");
  });

  test("the model of the last session is chosen; the list rediscovers servers", async () => {
    const d = new FakeDaemon({ sessions: [session({ createdAt: 1 }), session({ id: "s2", createdAt: 2, model: { connectionId: "local", modelId: "gemma-4-12b-it-q6" } })], models: MODELS });
    mount(d, <NewSessionChat onCreated={() => {}} />);
    await settle();
    fireEvent.click(screen.getByRole("button", { name: /gemma-4-12b-it-q6/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Найти серверы снова" }));
    expect(d.of("refreshModels")).toHaveLength(1);
    // This daemon sends no connections (before M4): no «Добавить подключение», a note instead (POLISH-066).
    expect(screen.queryByRole("menuitem", { name: "Добавить подключение" })).toBeNull();
    expect(screen.getByRole("note").textContent).toContain("Демон устарел и не знает подключений");
  });

  test("a chosen model the server drops leaves no model; focus goes to the text after a choice", async () => {
    const d = new FakeDaemon({ sessions: [session({ model: { connectionId: "local", modelId: "qwen3.8-27b" } })], models: MODELS });
    mount(d, <NewSessionChat onCreated={() => {}} />);
    await settle();
    fireEvent.click(screen.getByRole("button", { name: /qwen3.8-27b/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: /gemma-4-12b-it-q6/ }));
    expect(document.activeElement).toBe(textbox());
    await d.push({ t: "models", models: [MODELS[0]!], defaultModel: "qwen3.8-27b", llmOnline: true });
    expect(screen.getByRole("button", { name: /Выбрать модель/ })).toBeTruthy();
  });

  test("server off: the group says so with a hint", async () => {
    const d = new FakeDaemon({ models: [], llmOnline: false });
    mount(d, <NewSessionChat onCreated={() => {}} />);
    await settle();
    expect(screen.getByText("сервер выключен")).toBeTruthy();
    expect(screen.getByText("Включите сервер в llama.app, и его модели появятся здесь")).toBeTruthy();
  });

  test("the list opens by itself once; then only by the button", async () => {
    const d = new FakeDaemon({ models: MODELS });
    const view = mount(d, <NewSessionChat onCreated={() => {}} />);
    await settle();
    expect(screen.getByRole("menu")).toBeTruthy();
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    view.unmount();
    mount(new FakeDaemon({ models: MODELS }), <NewSessionChat onCreated={() => {}} />);
    await settle();
    expect(screen.queryByRole("menu")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Выбрать модель/ }));
    expect(screen.getByRole("menu")).toBeTruthy();
  });

  test("not on a later new session (sessions exist)", async () => {
    const d = new FakeDaemon({ sessions: [session({ model: { connectionId: "local", modelId: "gone" } })], models: MODELS });
    mount(d, <NewSessionChat onCreated={() => {}} />);
    await settle();
    expect(screen.queryByRole("menu")).toBeNull();
    expect(screen.getByRole("button", { name: /Выбрать модель/ })).toBeTruthy();
  });
});

describe("new session in a project (screen 4)", () => {
  test("server down: «Сервер не отвечает» under the model", async () => {
    const d = new FakeDaemon({ sessions: [session()], models: [], llmOnline: false });
    mount(d, <NewSessionChat cwd="/tmp/x" onCreated={() => {}} />);
    await settle();
    expect(screen.getByText("Сервер не отвечает")).toBeTruthy();
  });

  test("⌘↵ starts, ↵ is a new line; the project and model rows", async () => {
    const d = new FakeDaemon({ sessions: [session()], models: MODELS });
    window.agent = { daemon: vi.fn(), pickFolder: vi.fn(async () => null), homeDir: "/Users/me" } as unknown as NonNullable<typeof window.agent>;
    mount(d, <NewSessionChat cwd="/Users/me/dev/Code-Gremlin" onCreated={() => {}} />);
    await settle();
    expect(screen.getByRole("heading", { name: "Новая сессия в Code-Gremlin" })).toBeTruthy();
    expect(screen.getByText("~/dev/Code-Gremlin")).toBeTruthy();
    expect(screen.getByText("Загружена, контекст 64k")).toBeTruthy();
    type("задача");
    enter();
    expect(d.of("create")).toHaveLength(0);
    enter({ metaKey: true });
    expect(d.of("create")).toMatchObject([{ cwd: "/Users/me/dev/Code-Gremlin", model: "qwen3.8-27b", prompt: "задача" }]);
  });

  test("a failed create keeps the text and says why", async () => {
    const d = new FakeDaemon({ sessions: [session()], models: MODELS });
    mount(d, <NewSessionChat cwd="/tmp/x" onCreated={() => {}} />);
    await settle();
    type("задача");
    enter({ metaKey: true });
    // While the daemon has not answered, the text cannot change under the request.
    expect(textbox().readOnly).toBe(true);
    const reqId = d.of("create")[0]!.reqId;
    await d.push({ t: "error", reqId, code: "llm_unreachable", params: { url: "x" } });
    await settle();
    expect(screen.getByText("Сервер модели не отвечает")).toBeTruthy();
    expect(textbox().value).toBe("задача");
    expect(textbox().readOnly).toBe(false);
  });
});

describe("new session fields and git errors (CHIP-027)", () => {
  const CWD = "/Users/me/dev/Code-Gremlin";
  async function form() {
    const d = new FakeDaemon({ sessions: [session()], models: MODELS });
    window.agent = { daemon: vi.fn(), pickFolder: vi.fn(async () => "/Users/me/dev/other"), homeDir: "/Users/me" } as unknown as NonNullable<typeof window.agent>;
    mount(d, <NewSessionChat cwd={CWD} onCreated={() => {}} />);
    await settle();
    return d;
  }
  const startWith = (text: string) => {
    type(text);
    enter({ metaKey: true });
  };

  test("defaults: chips as the session, a worktree; neither goes into create", async () => {
    const d = await form();
    expect(screen.getByText("Модель для чипов")).toBeTruthy();
    expect(screen.getByRole("button", { name: /как у сессии/ })).toBeTruthy();
    const toggle = screen.getByRole("switch", { name: "Работать в текущей ветке" });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(screen.getByText("Выключено: новый worktree от текущей ветки, ветка agent/<slug> появится с первой правкой файлов; без коммитов git - прямо в папке")).toBeTruthy();
    expect(screen.getByText("Агент работает в своём worktree и своей ветке, ваша рабочая копия не меняется (без коммитов git - прямо в папке)")).toBeTruthy();
    startWith("задача");
    const [msg] = d.of("create");
    expect(msg).toMatchObject({ cwd: CWD, model: "qwen3.8-27b", prompt: "задача" });
    expect(msg).not.toHaveProperty("inPlace");
    expect(msg).not.toHaveProperty("chipModel");
  });

  test("a chip model and in-place go into create; «как у сессии» clears the chip model", async () => {
    const d = await form();
    fireEvent.click(screen.getByRole("button", { name: /как у сессии/ }));
    expect(screen.getByRole("menuitem", { name: "как у сессии" })).toBeTruthy();
    fireEvent.click(screen.getByRole("menuitem", { name: /gemma-4-12b-it-q6/ }));
    expect(screen.queryByRole("menu")).toBeNull();
    expect(screen.getByText("gemma-4-12b-it-q6")).toBeTruthy();
    expect(screen.getByText("Контекст 32k")).toBeTruthy();
    fireEvent.click(screen.getByRole("switch", { name: "Работать в текущей ветке" }));
    expect(screen.getByText("Включено: агент работает прямо в папке, в текущей ветке")).toBeTruthy();
    expect(screen.queryByText("Агент работает в своём worktree и своей ветке, ваша рабочая копия не меняется (без коммитов git - прямо в папке)")).toBeNull();
    startWith("задача");
    expect(d.of("create")[0]).toMatchObject({ inPlace: true, chipModel: "gemma-4-12b-it-q6", model: "qwen3.8-27b" });

    // Back to «как у сессии», and the label next to the switch turns it off.
    await d.push({ t: "error", reqId: d.of("create")[0]!.reqId, code: "llm_unreachable", params: { url: "x" } });
    await settle();
    fireEvent.click(screen.getByRole("button", { name: /gemma-4-12b-it-q6/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "как у сессии" }));
    fireEvent.click(screen.getByText("Работать в текущей ветке"));
    enter({ metaKey: true });
    const second = d.of("create")[1]!;
    expect(second).not.toHaveProperty("chipModel");
    expect(second).not.toHaveProperty("inPlace");
  });

  test("not_git_repo: «Работать в папке» creates in place", async () => {
    const d = await form();
    startWith("задача");
    await d.push({ t: "error", reqId: d.of("create")[0]!.reqId, code: "not_git_repo", params: { path: CWD } });
    await settle();
    expect(screen.getByText(/Папка не git-репозиторий/)).toBeTruthy();
    expect(textbox().value).toBe("задача");
    fireEvent.click(screen.getByRole("button", { name: "Работать в папке" }));
    expect(d.of("create")[1]).toMatchObject({ cwd: CWD, prompt: "задача", inPlace: true });
    expect(screen.getByRole("switch", { name: "Работать в текущей ветке" }).getAttribute("aria-checked")).toBe("true");
  });

  test("not_git_repo: «git init» warns first, then inits and creates in a worktree", async () => {
    const d = await form();
    startWith("задача");
    await d.push({ t: "error", reqId: d.of("create")[0]!.reqId, code: "not_git_repo", params: { path: CWD } });
    await settle();
    fireEvent.click(screen.getByRole("button", { name: "git init" }));
    const dialog = screen.getByRole("dialog", { name: "Создать git-репозиторий в «Code-Gremlin»?" });
    expect(dialog.textContent).toContain("первый коммит «Initial commit» со всеми файлами папки, кроме перечисленных в .gitignore");
    // Cancel sends nothing.
    fireEvent.click(screen.getByRole("button", { name: "Отмена" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(d.of("gitInit")).toHaveLength(0);

    fireEvent.click(screen.getByRole("button", { name: "git init" }));
    fireEvent.click(screen.getByRole("button", { name: "Создать и начать" }));
    expect(d.of("gitInit")).toMatchObject([{ cwd: CWD }]);
    expect(d.of("create")).toHaveLength(1);
    await d.push({ t: "gitInitialized", reqId: d.of("gitInit")[0]!.reqId, cwd: CWD, commit: "a".repeat(40) });
    await settle();
    expect(screen.queryByRole("dialog")).toBeNull();
    const retry = d.of("create")[1]!;
    expect(retry).toMatchObject({ cwd: CWD, prompt: "задача" });
    expect(retry).not.toHaveProperty("inPlace");
  });

  test("a failed git init says so and creates nothing", async () => {
    const d = await form();
    startWith("задача");
    await d.push({ t: "error", reqId: d.of("create")[0]!.reqId, code: "not_git_repo", params: { path: CWD } });
    await settle();
    fireEvent.click(screen.getByRole("button", { name: "git init" }));
    fireEvent.click(screen.getByRole("button", { name: "Создать и начать" }));
    await d.push({ t: "error", reqId: d.of("gitInit")[0]!.reqId, code: "git_failed", detail: "no identity" });
    await settle();
    expect(screen.getByText("Не удалось создать git-репозиторий (git_failed)")).toBeTruthy();
    expect(d.of("create")).toHaveLength(1);
  });

  test("no_commits offers only «Работать в папке»; another folder clears the git error", async () => {
    const d = await form();
    startWith("задача");
    await d.push({ t: "error", reqId: d.of("create")[0]!.reqId, code: "no_commits", params: { path: CWD } });
    await settle();
    expect(screen.getByText(/В репозитории ещё нет коммитов/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "git init" })).toBeNull();
    expect(screen.getByRole("button", { name: "Работать в папке" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Выбрать папку" }));
    await settle();
    expect(screen.queryByText(/В репозитории ещё нет коммитов/)).toBeNull();
  });

  test("a failed git init keeps the actions; the text cannot change while git init runs", async () => {
    const d = await form();
    startWith("задача");
    await d.push({ t: "error", reqId: d.of("create")[0]!.reqId, code: "not_git_repo", params: { path: CWD } });
    await settle();
    fireEvent.click(screen.getByRole("button", { name: "git init" }));
    fireEvent.click(screen.getByRole("button", { name: "Создать и начать" }));
    expect(textbox().readOnly).toBe(true);
    expect(useNewSessionDraft.getState().creating).toBe(true);
    await d.push({ t: "error", reqId: d.of("gitInit")[0]!.reqId, code: "git_failed" });
    await settle();
    expect(screen.getByText(/Не удалось создать git-репозиторий/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Работать в папке" }));
    expect(d.of("create")[1]).toMatchObject({ inPlace: true });
  });

  test("git init is not sent when nothing could start after it; the draft is not held", async () => {
    const d = await form();
    startWith("задача");
    await d.push({ t: "error", reqId: d.of("create")[0]!.reqId, code: "not_git_repo", params: { path: CWD } });
    await settle();
    fireEvent.click(screen.getByRole("button", { name: "git init" }));
    // The server drops the chosen model while the dialog is open.
    await d.push({ t: "models", models: [], defaultModel: null, llmOnline: true });
    fireEvent.click(screen.getByRole("button", { name: "Создать и начать" }));
    expect(d.of("gitInit")).toHaveLength(0);
    expect(useNewSessionDraft.getState().creating).toBe(false);
    expect(textbox().readOnly).toBe(false);
  });

  test("a git error of another folder offers nothing here", async () => {
    useNewSessionDraft.setState({ text: "задача", error: { code: "not_git_repo", params: { path: "/elsewhere" } }, errorCwd: "/elsewhere" });
    await form();
    expect(screen.queryByText(/Папка не git-репозиторий/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Работать в папке" })).toBeNull();
  });

  test("first launch: «Работать в папке» is one-shot; another folder starts in a worktree again", async () => {
    const d = new FakeDaemon({ sessions: [session()], models: MODELS });
    const pick = vi.fn(async () => "/tmp/a");
    window.agent = { daemon: vi.fn(), pickFolder: pick, homeDir: "/Users/me" } as unknown as NonNullable<typeof window.agent>;
    mount(d, <NewSessionChat onCreated={() => {}} />);
    await settle();
    fireEvent.click(screen.getByRole("button", { name: /Выбрать папку/ }));
    await settle();
    type("задача");
    enter();
    await d.push({ t: "error", reqId: d.of("create")[0]!.reqId, code: "not_git_repo", params: { path: "/tmp/a" } });
    await settle();
    fireEvent.click(screen.getByRole("button", { name: "Работать в папке" }));
    expect(d.of("create")[1]).toMatchObject({ cwd: "/tmp/a", inPlace: true });
    await d.push({ t: "error", reqId: d.of("create")[1]!.reqId, code: "llm_unreachable", params: { url: "x" } });
    await settle();
    pick.mockResolvedValue("/tmp/b");
    fireEvent.click(screen.getByRole("button", { name: /^a/ }));
    await settle();
    enter();
    expect(d.of("create")[2]).toMatchObject({ cwd: "/tmp/b" });
    expect(d.of("create")[2]).not.toHaveProperty("inPlace");
  });

  test("first launch layout: not_git_repo offers the same actions", async () => {
    const d = new FakeDaemon({ sessions: [session()], models: MODELS });
    window.agent = { daemon: vi.fn(), pickFolder: vi.fn(async () => "/tmp/plain"), homeDir: "/Users/me" } as unknown as NonNullable<typeof window.agent>;
    mount(d, <NewSessionChat onCreated={() => {}} />);
    await settle();
    fireEvent.click(screen.getByRole("button", { name: /Выбрать папку/ }));
    await settle();
    type("задача");
    enter();
    await d.push({ t: "error", reqId: d.of("create")[0]!.reqId, code: "not_git_repo", params: { path: "/tmp/plain" } });
    await settle();
    fireEvent.click(screen.getByRole("button", { name: "Работать в папке" }));
    expect(d.of("create")[1]).toMatchObject({ cwd: "/tmp/plain", inPlace: true });
  });
});

describe("mode and model under the box (GUI-031)", () => {
  /** The composer box: the textarea's frame. */
  const box = () => textbox().closest('[data-stroke="line"]') as HTMLElement;
  /** Whether `a` comes after `b` in the document. */
  const after = (a: Node, b: Node) => (b.compareDocumentPosition(a) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;

  afterEach(() => useRunErrors.setState({ errors: new Map() }));

  test("open session: the box holds the text and send; mode and model sit in the row under it", async () => {
    const d = new FakeDaemon({ sessions: [session()], models: MODELS });
    mount(d, <SessionComposer sessionId="s1" />);
    await settle();
    const send = screen.getByRole("button", { name: "Отправить" });
    expect(box().contains(send)).toBe(true);
    // «+» for pictures before the text (POLISH-176).
    expect([...box().querySelectorAll("textarea, button")]).toEqual([screen.getByRole("button", { name: "Прикрепить картинку" }), textbox(), send]);
    const mode = screen.getByText("Bypass");
    const model = screen.getByText("qwen3.8-27b");
    expect(box().contains(mode)).toBe(false);
    expect(box().contains(model)).toBe(false);
    // One row under the box: mode left, model right.
    const row = mode.closest("button")!.parentElement!.parentElement!;
    expect(row.contains(model)).toBe(true);
    expect(after(row, box())).toBe(true);
    expect(after(model, mode)).toBe(true);
    // Still display only, still sends.
    type("привет");
    enter();
    expect(d.of("prompt")).toMatchObject([{ t: "prompt", id: "s1", text: "привет" }]);
  });

  test("no connection: the row is dimmed with the box", async () => {
    const d = new FakeDaemon({ sessions: [session()], models: MODELS });
    mount(d, <SessionComposer sessionId="s1" />);
    await settle();
    const row = () => screen.getByText("Bypass").closest("button")!.parentElement!.parentElement!;
    expect(row().className).not.toMatch(/barDimmed/);
    await d.drop({});
    expect(row().className).toMatch(/barDimmed/);
    expect(box().className).toMatch(/dimmed/);
  });

  test("open session: a failed stop shows under the row, not over it", async () => {
    const d = new FakeDaemon({ sessions: [session({ status: "running" })], models: MODELS });
    mount(d, <SessionComposer sessionId="s1" />);
    await settle();
    act(() => setRunError("s1", { command: "abort", error: { code: "internal" }, status: "running" }));
    const line = screen.getByRole("alert");
    expect(after(line, screen.getByText("qwen3.8-27b"))).toBe(true);
    expect(box().contains(line)).toBe(false);
  });

  test("first launch: mode and folder left, model right under the box; the list opens from the row", async () => {
    const d = new FakeDaemon({ sessions: [session()], models: MODELS });
    window.agent = { daemon: vi.fn(), pickFolder: vi.fn(async () => "/Users/me/dev/Code-Gremlin"), homeDir: "/Users/me" } as unknown as NonNullable<typeof window.agent>;
    mount(d, <NewSessionChat onCreated={() => {}} />);
    await settle();
    const mode = screen.getByText("Авто");
    const folder = screen.getByRole("button", { name: /Выбрать папку/ });
    const model = screen.getByRole("button", { name: /qwen3.8-27b/ });
    for (const el of [mode, folder, model]) expect(box().contains(el)).toBe(false);
    expect(box().contains(screen.getByRole("button", { name: "Отправить" }))).toBe(true);
    // Mode first, then the folder, then the model, all after the box.
    expect(after(mode, box())).toBe(true);
    expect(after(folder, mode)).toBe(true);
    expect(after(model, folder)).toBe(true);

    fireEvent.click(model);
    expect(model.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(screen.getByRole("menuitem", { name: /gemma-4-12b-it-q6/ }));
    expect(screen.getByRole("button", { name: /gemma-4-12b-it-q6/ })).toBeTruthy();
    await act(async () => {
      fireEvent.click(folder);
    });
    expect(screen.getByRole("button", { name: /Code-Gremlin/ })).toBeTruthy();

    // A failed create: the line comes after the row.
    type("задача");
    enter();
    const reqId = d.of("create")[0]!.reqId;
    await d.push({ t: "error", reqId, code: "llm_unreachable", params: { url: "x" } });
    await settle();
    const err = screen.getByText("Сервер модели не отвечает");
    expect(after(err, screen.getByRole("button", { name: /gemma-4-12b-it-q6/ }))).toBe(true);
    expect(box().contains(err)).toBe(false);
  });
});
