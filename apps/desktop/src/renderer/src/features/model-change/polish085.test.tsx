// POLISH-085 in the window: the model menu of an open session changes its model (also a chip's), a change during
// a turn shows the coming model, a failed change says why, the transcript bar «Модель: A → B», «Сменить модель»
// in the model server block (GUI-015), and a daemon older than protocol 6 that only shows the model.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import type { ChatMessage, ModelInfo } from "@code-gremlin/client";
import { DaemonProvider } from "@code-gremlin/client/react";
import { afterEach, beforeEach, expect, test } from "vitest";
import { ConnectedMainWindow } from "@/app/MainWindow";
import { openSession, useOpenSessionStore } from "@/app/openSession";
import { useDaemonStatusStore } from "@/app/daemonStatus";
import { FakeDaemon, session, settle } from "@/features/composer/fakeDaemon.test-util";
import { createI18n } from "@/i18n";
import type { AgentApi, DaemonStatus } from "../../../../shared/api";
import { useModelChange } from "./store";

const READY: DaemonStatus = { state: "ready", connection: { url: "ws://127.0.0.1:47011", port: 47011, token: "t", owned: true, pid: 1 } };
const MODELS: ModelInfo[] = [
  { id: "qwen3.8-27b", contextWindow: 65536 },
  { id: "gemma-4", contextWindow: 32768 },
];

beforeEach(() => {
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1441 });
  window.agent = {
    daemon: async () => READY,
    restartDaemon: async () => READY,
    rediscoverDaemon: async () => READY,
    homeDir: "/Users/me",
    reveal: () => {},
    prefs: { load: async () => ({}), save: () => {} },
    pickFolder: async () => null,
  } as unknown as AgentApi;
  useOpenSessionStore.setState({ openSessionId: null });
  useModelChange.setState({ errors: new Map(), openRequests: new Map(), changing: new Set() });
});
afterEach(() => {
  cleanup();
  delete window.agent;
});

async function mount(d: FakeDaemon, open = "s1") {
  useDaemonStatusStore.setState({ status: READY, busy: false, restartFailure: null });
  render(
    <I18nextProvider i18n={createI18n("ru")}>
      <DaemonProvider client={d.client}>
        <ConnectedMainWindow />
      </DaemonProvider>
    </I18nextProvider>,
  );
  await settle();
  await act(async () => openSession(open));
  await settle();
}

/** The model button in the row under the composer. */
const modelButton = (id = "qwen3.8-27b") => screen.getByText(id, { selector: "span" }).closest("button") as HTMLButtonElement;

test("the menu of an open session changes its model: setModel, then the button shows the new model", async () => {
  const d = new FakeDaemon({ sessions: [session()], models: MODELS });
  await mount(d);
  const button = modelButton();
  expect(button.getAttribute("aria-haspopup")).toBe("menu");
  fireEvent.click(button);
  const menu = screen.getByRole("menu");
  fireEvent.click(within(menu).getByText("gemma-4"));
  expect(screen.queryByRole("menu")).toBeNull();
  expect(d.of("setModel")).toEqual([expect.objectContaining({ t: "setModel", id: "s1", connectionId: "local", modelId: "gemma-4" })]);

  const reqId = d.of("setModel")[0]!.reqId;
  await d.push({ t: "session", session: session({ model: { connectionId: "local", modelId: "gemma-4" } }) });
  await d.push({ t: "modelSet", reqId, id: "s1", model: { connectionId: "local", modelId: "gemma-4" }, pending: false });
  expect(modelButton("gemma-4")).toBeTruthy();
  expect(screen.queryByRole("alert")).toBeNull();
});

test("the same model sends nothing; Escape closes the menu", async () => {
  const d = new FakeDaemon({ sessions: [session()], models: MODELS });
  await mount(d);
  fireEvent.click(modelButton());
  fireEvent.click(within(screen.getByRole("menu")).getByText("qwen3.8-27b", { selector: "span" }));
  expect(d.of("setModel")).toEqual([]);
  fireEvent.click(modelButton());
  fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
  expect(screen.queryByRole("menu")).toBeNull();
});

test("a change during a turn: the button shows the coming model and says it is from the next turn", async () => {
  const d = new FakeDaemon({
    sessions: [session({ status: "running", pendingModel: { connectionId: "local", modelId: "gemma-4" } })],
    models: MODELS,
  });
  await mount(d);
  const button = modelButton("gemma-4");
  expect(button.title).toBe("Со следующего хода: gemma-4");
  // The menu marks the coming model.
  fireEvent.click(button);
  const highlighted = screen.getByRole("menu").getAttribute("aria-activedescendant");
  expect(document.getElementById(highlighted!)?.textContent).toContain("gemma-4");
});

test("a refused change: a line under the composer says why; the next try clears it", async () => {
  const d = new FakeDaemon({ sessions: [session()], models: MODELS });
  await mount(d);
  fireEvent.click(modelButton());
  fireEvent.click(within(screen.getByRole("menu")).getByText("gemma-4"));
  const reqId = d.of("setModel")[0]!.reqId;
  await d.push({ t: "error", reqId, code: "model_not_found", params: { connectionId: "local", modelId: "gemma-4" } });
  await settle();
  expect(screen.getByRole("alert").textContent).toBe("Сервер llama.app не знает модель gemma-4: модель не сменилась");
  fireEvent.click(modelButton());
  expect(screen.queryByRole("alert")).toBeNull();
});

test("nothing is sent while a change is on its way: a refused change never sends the text to the old model", async () => {
  const d = new FakeDaemon({ sessions: [session()], models: MODELS });
  await mount(d);
  fireEvent.click(modelButton());
  fireEvent.click(within(screen.getByRole("menu")).getByText("gemma-4"));
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "дальше" } });
  const send = screen.getByRole("button", { name: "Отправить" }) as HTMLButtonElement;
  expect(send.disabled).toBe(true);
  fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" });
  expect(d.of("prompt")).toEqual([]);
  const reqId = d.of("setModel")[0]!.reqId;
  await d.push({ t: "error", reqId, code: "model_not_found", params: { connectionId: "local", modelId: "gemma-4" } });
  await settle();
  expect((screen.getByRole("button", { name: "Отправить" }) as HTMLButtonElement).disabled).toBe(false);
});

test("a chip changes its own model from its composer", async () => {
  const parent = session();
  const chip = session({ id: "c1", parentId: "s1", title: "Чип", branch: "agent/chip", isolation: "worktree" });
  const d = new FakeDaemon({ sessions: [parent, chip], models: MODELS });
  await mount(d, "c1");
  fireEvent.click(modelButton());
  fireEvent.click(within(screen.getByRole("menu")).getByText("gemma-4"));
  expect(d.of("setModel")).toEqual([expect.objectContaining({ id: "c1", modelId: "gemma-4" })]);
});

test("the transcript bar «Модель: A → B» stands where the change happened", async () => {
  const messages: ChatMessage[] = [
    { role: "user", text: "Привет", timestamp: 1 },
    { role: "assistant", text: "Здравствуйте", thinking: "", toolCalls: [], timestamp: 2 },
    { role: "modelChange", from: { connectionId: "local", modelId: "qwen3.8-27b" }, to: { connectionId: "local", modelId: "gemma-4" }, timestamp: 3 },
    { role: "user", text: "Дальше", timestamp: 4 },
  ];
  const d = new FakeDaemon({ sessions: [session({ model: { connectionId: "local", modelId: "gemma-4" } })], models: MODELS, messages: { s1: messages } });
  await mount(d);
  const bar = screen.getByRole("separator", { name: "Модель: qwen3.8-27b → gemma-4" });
  // After the reply, before the next message.
  const text = document.body.textContent ?? "";
  expect(text.indexOf("Здравствуйте")).toBeLessThan(text.indexOf("Модель: qwen3.8-27b → gemma-4"));
  expect(text.indexOf("Модель: qwen3.8-27b → gemma-4")).toBeLessThan(text.indexOf("Дальше"));
  expect(bar).toBeTruthy();
});

test("«Сменить модель» in the model server block opens the composer's menu, also while the session waits for the server", async () => {
  const messages: ChatMessage[] = [
    { role: "user", text: "Привет", timestamp: 1 },
    {
      role: "assistant",
      text: "Начал",
      thinking: "",
      toolCalls: [],
      timestamp: 2,
      error: { code: "llm_unreachable", params: { url: "http://127.0.0.1:9931/v1" }, detail: "connect ECONNREFUSED 127.0.0.1:9931" },
    },
  ];
  const d = new FakeDaemon({
    sessions: [session({ status: "queued", queueReason: { code: "connection_offline", params: { connectionId: "local", connection: "llama.app", url: "http://127.0.0.1:9931/v1" } } })],
    models: MODELS,
    messages: { s1: messages },
  });
  await mount(d);
  expect(screen.queryByRole("menu")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Сменить модель" }));
  await settle();
  const menu = screen.getByRole("menu");
  fireEvent.click(within(menu).getByText("gemma-4"));
  expect(d.of("setModel")).toEqual([expect.objectContaining({ id: "s1", modelId: "gemma-4" })]);
});

test("a message waiting for the server (POLISH-121) keeps «Сменить модель» on the model server block", async () => {
  const messages: ChatMessage[] = [
    { role: "user", text: "Привет", timestamp: 1 },
    { role: "assistant", text: "", thinking: "", toolCalls: [], timestamp: 2, error: { code: "llm_unreachable", params: { url: "http://127.0.0.1:9931/v1" } } },
  ];
  const d = new FakeDaemon({
    sessions: [session({ status: "queued", queueReason: { code: "connection_offline", params: { connectionId: "local", connection: "llama.app", url: "http://127.0.0.1:9931/v1" } } })],
    models: MODELS,
    messages: { s1: messages },
    waiting: { s1: [{ role: "user", text: "и ещё", timestamp: 3 }] },
  });
  await mount(d);
  expect(screen.getByText("Модель увидит после текущего ответа")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Сменить модель" })).toBeTruthy();
});

test("an older daemon (protocol 5): the model only shows, the block has no «Сменить модель», nothing is sent", async () => {
  const messages: ChatMessage[] = [
    { role: "user", text: "Привет", timestamp: 1 },
    { role: "assistant", text: "", thinking: "", toolCalls: [], timestamp: 2, error: { code: "llm_unreachable", params: { url: "http://127.0.0.1:9931/v1" } } },
  ];
  const d = new FakeDaemon({ sessions: [session({ status: "error" })], models: MODELS, protocolVersion: 5, messages: { s1: messages } });
  await mount(d);
  const button = modelButton();
  expect(button.getAttribute("aria-haspopup")).toBeNull();
  fireEvent.click(button);
  expect(screen.queryByRole("menu")).toBeNull();
  expect(screen.getByRole("button", { name: "Повторить" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Сменить модель" })).toBeNull();
  expect(d.of("setModel")).toEqual([]);
});
