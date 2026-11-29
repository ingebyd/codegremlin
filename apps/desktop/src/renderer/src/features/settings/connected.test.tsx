// CONN-039: the settings in the window wired to the daemon client: ⌘, and esc, adding, changing and
// removing a connection, the run limit, loading a model.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { DaemonProvider } from "@code-gremlin/client/react";
import { afterEach, beforeEach, expect, test } from "vitest";
import type { ConnectionInfo, ServerMessage } from "@code-gremlin/client";
import { ConnectedMainWindow } from "@/app/MainWindow";
import { useOpenSessionStore } from "@/app/openSession";
import { FakeDaemon, settle } from "@/features/composer/fakeDaemon.test-util";
import { createI18n } from "@/i18n";
import { CONNECTIONS, MODELS } from "@/stand/screens/settings";
import { resetConnectionsUi } from "./connections/connected";
import { settingsActions, useSettingsStore } from "./settingsStore";

beforeEach(() => {
  useOpenSessionStore.setState({ openSessionId: null });
  useSettingsStore.setState({ open: false, section: "connections" });
  resetConnectionsUi();
});
afterEach(cleanup);

async function mount() {
  const d = new FakeDaemon({ models: [{ id: "qwen3.8-27b", contextWindow: 65536 }] });
  render(
    <I18nextProvider i18n={createI18n("ru")}>
      <DaemonProvider client={d.client}>
        <ConnectedMainWindow />
      </DaemonProvider>
    </I18nextProvider>,
  );
  await settle();
  await d.push({ t: "connections", connections: CONNECTIONS, defaultConnectionId: "local" });
  for (const m of Object.values(MODELS)) await d.push({ t: "connectionModels", ...m });
  return d;
}

const key = (k: string, init: KeyboardEventInit = {}) => act(() => void window.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, ...init })));
const region = (name: string) => screen.getByRole("region", { name });

/** Answers the last command of type `t` with `reply` (its reqId filled in). */
async function answer(d: FakeDaemon, t: Parameters<FakeDaemon["of"]>[0], reply: Record<string, unknown>) {
  const sent = d.of(t).at(-1) as { reqId: string };
  await d.push({ ...reply, reqId: sent.reqId } as ServerMessage);
}

test("⌘, opens the settings in place of the tree, esc goes back", async () => {
  await mount();
  expect(screen.queryByRole("button", { name: /Назад к сессиям/ })).toBeNull();
  await key(",", { metaKey: true });
  expect(screen.getByRole("button", { name: /Назад к сессиям/ })).toBeTruthy();
  expect(screen.getByRole("heading", { name: "Подключения" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Новая сессия" })).toBeNull();
  await key("Escape");
  expect(screen.queryByRole("button", { name: /Назад к сессиям/ })).toBeNull();
  // «Настройки» in the sidebar opens them too.
  fireEvent.click(screen.getByRole("button", { name: "Настройки" }));
  expect(useSettingsStore.getState().open).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: /Назад к сессиям/ }));
  expect(useSettingsStore.getState().open).toBe(false);
});

test("add a connection by hand, then its models are scanned", async () => {
  const d = await mount();
  act(() => settingsActions.open("connections"));
  fireEvent.click(screen.getByRole("button", { name: "Добавить вручную" }));
  const form = screen.getByRole("form", { name: "Новое подключение" });
  fireEvent.change(within(form).getByLabelText("URL"), { target: { value: "http://127.0.0.1:8080/v1" } });
  fireEvent.change(within(form).getByLabelText("Название"), { target: { value: "llama-server" } });
  fireEvent.click(within(form).getByRole("button", { name: "Проверить связь" }));
  expect(d.of("connections.test").at(-1)).toMatchObject({ connection: { type: "openai-compatible", url: "http://127.0.0.1:8080/v1", name: "llama-server" } });
  await answer(d, "connections.test", { t: "connectionTest", result: { reachable: true, auth: "unknown", formats: { chat: true, responses: true, messages: false } } });
  expect(within(form).getByRole("status").textContent).toContain("OpenAI Chat: есть");

  fireEvent.click(within(form).getByRole("button", { name: "Добавить" }));
  expect(d.of("connections.add").at(-1)).toMatchObject({ connection: { type: "openai-compatible", url: "http://127.0.0.1:8080/v1", name: "llama-server", format: "chat" } });
  const added: ConnectionInfo = {
    id: "llama-server",
    type: "openai-compatible",
    name: "llama-server",
    displayName: "llama-server",
    url: "http://127.0.0.1:8080/v1",
    format: "chat",
    formats: ["chat", "responses", "messages"],
    kind: "local",
    limit: 2,
    hasKey: false,
  };
  await answer(d, "connections.add", { t: "connectionSaved", connection: added });
  await settle();
  expect(screen.queryByRole("form", { name: "Новое подключение" })).toBeNull();
  expect(d.of("connections.models").at(-1)).toMatchObject({ id: "llama-server" });
});

test("a connection in use is not removed: the dialog says why", async () => {
  const d = await mount();
  act(() => settingsActions.open("connections"));
  fireEvent.click(within(region("llama.app")).getByRole("button", { name: "Настроить" }));
  fireEvent.click(within(region("llama.app")).getByRole("button", { name: "Удалить подключение" }));
  const dialog = screen.getByRole("dialog");
  fireEvent.click(within(dialog).getByRole("button", { name: "Удалить" }));
  expect(d.of("connections.remove").at(-1)).toMatchObject({ id: "local" });
  await answer(d, "connections.remove", { t: "error", code: "connection_in_use", params: { id: "local", count: 3 } });
  expect(within(screen.getByRole("dialog")).getByRole("alert").textContent).toBe("Подключение занято: на нём 3 сессии. Переключите или удалите их");
});

test("change the key of a connection: «Заменить», then only the key goes", async () => {
  const d = await mount();
  act(() => settingsActions.open("connections"));
  fireEvent.click(screen.getByRole("button", { name: "Показать модели Anthropic API" }));
  fireEvent.click(within(region("Anthropic API")).getByRole("button", { name: "Настроить" }));
  fireEvent.click(within(region("Anthropic API")).getByRole("button", { name: "Заменить" }));
  fireEvent.change(within(region("Anthropic API")).getByLabelText("Ключ"), { target: { value: "sk-ant-test" } });
  fireEvent.click(within(region("Anthropic API")).getByRole("button", { name: "Сохранить" }));
  expect(d.of("connections.update").at(-1)).toMatchObject({ id: "anthropic", changes: { apiKey: "sk-ant-test" } });
});

test("run limit and model load go to the daemon; a failed load says why under the server", async () => {
  const d = await mount();
  await d.push({
    t: "connectionModels",
    id: "lmstudio",
    online: true,
    reachable: true,
    canLoad: true,
    models: [{ id: "qwen/qwen3.8-27b", contextWindow: 32768, loaded: false }],
  });
  act(() => settingsActions.open("connections"));
  fireEvent.click(within(region("llama.app")).getByRole("button", { name: "Одновременных запусков" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "3" }));
  expect(d.of("connections.update").at(-1)).toMatchObject({ id: "local", changes: { maxConcurrent: 3 } });

  fireEvent.click(screen.getByRole("button", { name: "Показать модели LM Studio" }));
  fireEvent.click(within(region("LM Studio")).getByRole("button", { name: "Загрузить" }));
  expect(d.of("models.load").at(-1)).toMatchObject({ connectionId: "lmstudio", modelId: "qwen/qwen3.8-27b" });
  expect(within(region("LM Studio")).getByText("загружается…")).toBeTruthy();
  await answer(d, "models.load", { t: "error", code: "model_load_failed", params: { connectionId: "lmstudio", modelId: "qwen/qwen3.8-27b" } });
  expect(within(region("LM Studio")).getByRole("alert").textContent).toBe("Не удалось загрузить модель");
});

test("esc with the remove dialog open closes only the dialog", async () => {
  await mount();
  act(() => settingsActions.open("connections"));
  fireEvent.click(within(region("llama.app")).getByRole("button", { name: "Настроить" }));
  fireEvent.click(within(region("llama.app")).getByRole("button", { name: "Удалить подключение" }));
  (document.activeElement as HTMLElement | null)?.blur();
  await key("Escape");
  expect(useSettingsStore.getState().open).toBe(true);
});

test("«Добавить» on a found server sends one request even when clicked twice", async () => {
  const d = await mount();
  await d.push({ t: "discovery", servers: [{ url: "http://127.0.0.1:11434/v1", port: 11434, type: "openai-compatible", server: "ollama", modelCount: 2 }], hints: [] });
  act(() => settingsActions.open("connections"));
  const add = within(region("Ollama")).getByRole("button", { name: "Добавить" });
  fireEvent.click(add);
  fireEvent.click(add);
  expect(d.of("connections.add")).toHaveLength(1);
});

test("a test answer for a form that is closed meanwhile does not land in the next one", async () => {
  const d = await mount();
  act(() => settingsActions.open("connections"));
  fireEvent.click(screen.getByRole("button", { name: "Добавить вручную" }));
  fireEvent.click(within(screen.getByRole("form", { name: "Новое подключение" })).getByRole("button", { name: "Проверить связь" }));
  fireEvent.click(within(screen.getByRole("form", { name: "Новое подключение" })).getByRole("button", { name: "Отмена" }));
  fireEvent.click(screen.getByRole("button", { name: "Добавить вручную" }));
  await answer(d, "connections.test", { t: "connectionTest", result: { reachable: false, auth: "unknown", formats: { chat: null, responses: null, messages: null } } });
  expect(within(screen.getByRole("form", { name: "Новое подключение" })).queryByRole("status")).toBeNull();
});

test("the new session form keeps its state while the settings are open", async () => {
  await mount();
  const before = document.querySelector("textarea");
  act(() => settingsActions.open("connections"));
  act(() => settingsActions.close());
  expect(document.querySelector("textarea")).toBe(before);
});

test("a model load under way survives leaving the section", async () => {
  const d = await mount();
  await d.push({ t: "connectionModels", id: "lmstudio", online: true, reachable: true, canLoad: true, models: [{ id: "qwen/qwen3.8-27b", contextWindow: 32768, loaded: false }] });
  act(() => settingsActions.open("connections"));
  fireEvent.click(screen.getByRole("button", { name: "Показать модели LM Studio" }));
  fireEvent.click(within(region("LM Studio")).getByRole("button", { name: "Загрузить" }));
  act(() => settingsActions.select("general"));
  act(() => settingsActions.select("connections"));
  expect(within(region("LM Studio")).getByText("загружается…")).toBeTruthy();
  expect(within(region("LM Studio")).queryByRole("button", { name: "Загрузить" })).toBeNull();
  await answer(d, "models.load", { t: "error", code: "model_load_failed" });
});

test("Bypass can be chosen as the default mode", async () => {
  const d = await mount();
  await d.push({ t: "permissionRules", rules: { defaultMode: "auto", auto: { allow: [], deny: [] }, projects: [] } });
  act(() => settingsActions.open("connections"));
  fireEvent.click(screen.getByRole("button", { name: "Режим разрешений" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "Bypass" }));
  expect(d.of("permissions.setDefaultMode").at(-1)).toMatchObject({ mode: "bypass" });
});
