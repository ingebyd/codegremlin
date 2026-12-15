// POLISH-066: local or cloud in the form of an OpenAI-compatible connection (by address until picked,
// then stored), the profile's context in the model menu and in «Загрузить» of LM Studio, and a daemon from
// before M4 (no connections) without «Добавить вручную» / «Добавить подключение».
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { DaemonProvider } from "@code-gremlin/client/react";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { ConnectionInfo, ServerMessage } from "@code-gremlin/client";
import { ConnectedMainWindow } from "@/app/MainWindow";
import { useOpenSessionStore } from "@/app/openSession";
import { useNewSessionDraft } from "@/features/composer/draft";
import { FakeDaemon, settle, type FakeDaemonInit } from "@/features/composer/fakeDaemon.test-util";
import { resetFirstLaunchMenu } from "@/features/composer/NewSessionChat";
import { createI18n } from "@/i18n";
import { hintOf } from "@/features/settings/hint.test-util";
import { CONNECTIONS, MODELS } from "@/stand/screens/settings";
import { resetConnectionsUi } from "./connections/connected";
import { addressKind } from "./connections/ConnectionForm";
import { defaultsActions } from "./defaults/defaultsStore";
import { settingsActions, useSettingsStore } from "./settingsStore";

beforeEach(() => {
  useOpenSessionStore.setState({ openSessionId: null });
  useSettingsStore.setState({ open: false, section: "connections", profile: null });
  useNewSessionDraft.setState({ text: "", creating: false, error: null, errorCwd: null });
  defaultsActions.load(undefined);
  resetConnectionsUi();
  resetFirstLaunchMenu();
});
afterEach(cleanup);

const LAN: ConnectionInfo = {
  id: "box",
  type: "openai-compatible",
  displayName: "192.168.1.5:8080",
  url: "http://192.168.1.5:8080/v1",
  format: "chat",
  formats: ["chat", "responses", "messages"],
  kind: "local",
  ownKind: "local",
  limit: 2,
  hasKey: false,
};

async function mount(init: FakeDaemonInit = {}, list: ConnectionInfo[] | null = [...CONNECTIONS, LAN]) {
  const d = new FakeDaemon({ models: [{ id: "qwen3.8-27b", contextWindow: 65536 }], ...init });
  render(
    <I18nextProvider i18n={createI18n("ru")}>
      <DaemonProvider client={d.client}>
        <ConnectedMainWindow />
      </DaemonProvider>
    </I18nextProvider>,
  );
  await settle();
  if (list) {
    await d.push({ t: "connections", connections: list, defaultConnectionId: "local" });
    for (const m of Object.values(MODELS)) await d.push({ t: "connectionModels", ...m });
    await d.push({ t: "connectionModels", id: "box", online: true, reachable: true, canLoad: false, models: [] });
  }
  return d;
}

const region = (name: string) => screen.getByRole("region", { name });
const pick = (scope: HTMLElement, control: string, item: string) => {
  fireEvent.click(within(scope).getByRole("button", { name: control }));
  fireEvent.click(within(scope).getByRole("menuitem", { name: item }));
};

test("the kind by address, as the daemon's: local on this Mac and on the local network", () => {
  expect(addressKind("http://127.0.0.1:8080/v1")).toBe("local");
  expect(addressKind("http://localhost:8080/v1")).toBe("local");
  expect(addressKind("http://[::1]:8080/v1")).toBe("local");
  expect(addressKind("http://192.168.1.5:8080/v1")).toBe("local");
  // A daemon from before CONN-252 makes it a cloud one.
  expect(addressKind("http://192.168.1.5:8080/v1", false)).toBe("cloud");
  expect(addressKind("https://openrouter.ai/api/v1")).toBe("cloud");
  expect(addressKind("")).toBe("local");
});

describe("«Где сервер» in the connection form", () => {
  test("a new OpenAI-compatible connection follows its URL until a pick; the pick goes out with it", async () => {
    const d = await mount();
    act(() => settingsActions.open("connections"));
    fireEvent.click(screen.getByRole("button", { name: "Добавить вручную" }));
    const form = screen.getByRole("form", { name: "Новое подключение" });
    const value = () => within(form).getByRole("button", { name: "Где сервер" }).textContent;
    expect(value()).toBe("Локальныйпо адресу");
    fireEvent.change(within(form).getByLabelText("URL"), { target: { value: "http://llm.example.com/v1" } });
    expect(value()).toBe("Облакопо адресу");
    expect(hintOf(within(form).getByRole("button", { name: "Где сервер" }))).toMatch(/Провайдер в интернете/);

    pick(form, "Где сервер", "Локальный");
    expect(value()).toBe("Локальный");
    expect(hintOf(within(form).getByRole("button", { name: "Где сервер" }))).toMatch(/Свой сервер, в том числе в локальной сети/);
    // A check sends the pick too (the daemon checks the draft as it would save it).
    fireEvent.click(within(form).getByRole("button", { name: "Проверить связь" }));
    expect(d.of("connections.test").at(-1)).toMatchObject({ connection: { type: "openai-compatible", url: "http://llm.example.com/v1", kind: "local" } });
    fireEvent.click(within(form).getByRole("button", { name: "Добавить" }));
    expect(d.of("connections.add").at(-1)).toMatchObject({ connection: { type: "openai-compatible", url: "http://llm.example.com/v1", kind: "local" } });
  });

  test("without a pick nothing goes: the daemon takes the address; other types have no such row", async () => {
    const d = await mount();
    act(() => settingsActions.open("connections"));
    fireEvent.click(screen.getByRole("button", { name: "Добавить вручную" }));
    const form = screen.getByRole("form", { name: "Новое подключение" });
    fireEvent.change(within(form).getByLabelText("URL"), { target: { value: "http://192.168.1.5:8080/v1" } });
    fireEvent.click(within(form).getByRole("button", { name: "Добавить" }));
    expect(d.of("connections.add").at(-1)!.connection).not.toHaveProperty("kind");

    pick(form, "Тип", "LM Studio");
    expect(within(form).queryByRole("button", { name: "Где сервер" })).toBeNull();
    pick(form, "Тип", "OpenAI-совместимый");
    pick(form, "Где сервер", "Локальный");
    pick(form, "Тип", "Anthropic");
    fireEvent.click(within(form).getByRole("button", { name: "Добавить" }));
    // A pick made for another type does not go with Anthropic.
    expect(d.of("connections.add").at(-1)!.connection).not.toHaveProperty("kind");
  });

  test("a saved kind shows as set; a change sends only it, other changes leave it", async () => {
    const d = await mount();
    act(() => settingsActions.open("connections"));
    fireEvent.click(screen.getByRole("button", { name: "Показать модели 192.168.1.5:8080" }));
    fireEvent.click(within(region("192.168.1.5:8080")).getByRole("button", { name: "Настроить" }));
    const box = region("192.168.1.5:8080");
    expect(within(box).getByRole("button", { name: "Где сервер" }).textContent).toBe("Локальный");

    fireEvent.change(within(box).getByLabelText("Название"), { target: { value: "Box" } });
    fireEvent.click(within(box).getByRole("button", { name: "Сохранить" }));
    const first = d.of("connections.update").at(-1) as { reqId: string };
    expect(first).toEqual(expect.objectContaining({ id: "box", changes: { name: "Box" } }));
    // Refused: the form stays open with its values.
    await d.push({ t: "error", reqId: first.reqId, code: "config_write_failed" } as ServerMessage);

    pick(box, "Где сервер", "Облако");
    fireEvent.click(within(box).getByRole("button", { name: "Сохранить" }));
    expect(d.of("connections.update").at(-1)).toEqual(expect.objectContaining({ id: "box", changes: { name: "Box", kind: "cloud" } }));
  });

  test("a new URL without a pick: the saved kind goes with the old server, the form follows the new address", async () => {
    await mount();
    act(() => settingsActions.open("connections"));
    fireEvent.click(screen.getByRole("button", { name: "Показать модели 192.168.1.5:8080" }));
    fireEvent.click(within(region("192.168.1.5:8080")).getByRole("button", { name: "Настроить" }));
    const box = region("192.168.1.5:8080");
    fireEvent.change(within(box).getByLabelText("URL"), { target: { value: "https://llm.example.com/v1" } });
    expect(within(box).getByRole("button", { name: "Где сервер" }).textContent).toBe("Облакопо адресу");
  });

  test("a daemon of protocol 1 drops `kind`: no row, nothing sent", async () => {
    const d = await mount({ protocolVersion: 1 });
    act(() => settingsActions.open("connections"));
    fireEvent.click(screen.getByRole("button", { name: "Добавить вручную" }));
    const form = screen.getByRole("form", { name: "Новое подключение" });
    expect(within(form).queryByRole("button", { name: "Где сервер" })).toBeNull();
    fireEvent.change(within(form).getByLabelText("URL"), { target: { value: "http://192.168.1.5:8080/v1" } });
    fireEvent.click(within(form).getByRole("button", { name: "Добавить" }));
    expect(d.of("connections.add").at(-1)!.connection).not.toHaveProperty("kind");
  });

  test("a refused kind names the row", async () => {
    const d = await mount();
    act(() => settingsActions.open("connections"));
    fireEvent.click(screen.getByRole("button", { name: "Добавить вручную" }));
    const form = screen.getByRole("form", { name: "Новое подключение" });
    fireEvent.change(within(form).getByLabelText("URL"), { target: { value: "http://192.168.1.5:8080/v1" } });
    pick(form, "Где сервер", "Локальный");
    fireEvent.click(within(form).getByRole("button", { name: "Добавить" }));
    const sent = d.of("connections.add").at(-1) as { reqId: string };
    await d.push({ t: "error", reqId: sent.reqId, code: "connection_invalid", params: { field: "kind", type: "lmstudio" } } as ServerMessage);
    expect(within(form).getByRole("alert").textContent).toBe("Проверьте поле «Где сервер»");
  });
});

describe("the profile's context", () => {
  const PROFILES = [{ connectionId: "local", modelId: "qwen3.8-27b-instruct-q5", profile: { contextWindow: 24 * 1024 } }];

  test("the model menu shows it in place of the server's", async () => {
    const d = await mount();
    await d.push({ t: "profiles", profiles: PROFILES });
    const menu = screen.getByRole("menu");
    const row = within(menu).getByRole("menuitem", { name: /qwen3.8-27b-instruct-q5/ });
    const ctx = within(row).getByTitle("Контекст из профиля модели");
    expect(ctx.textContent).toBe("24k");
    // A model without one keeps the server's size, without the note.
    const other = within(menu).getByRole("menuitem", { name: /qwen3.8-30b-a3b-q4/ });
    expect(other.textContent).toContain("128k");
    expect(within(other).queryByTitle("Контекст из профиля модели")).toBeNull();
  });

  test("«Загрузить» of LM Studio sends it; without one no size goes", async () => {
    const d = await mount();
    await d.push({
      t: "connectionModels",
      id: "lmstudio",
      online: true,
      reachable: true,
      canLoad: true,
      models: [
        { id: "qwen/qwen3.8-27b", contextWindow: 32768, loaded: false },
        { id: "gemma", contextWindow: 8192, loaded: false },
      ],
    });
    await d.push({ t: "profiles", profiles: [{ connectionId: "lmstudio", modelId: "qwen/qwen3.8-27b", profile: { contextWindow: 49152 } }] });
    act(() => settingsActions.open("connections"));
    fireEvent.click(screen.getByRole("button", { name: "Показать модели LM Studio" }));
    const [first, second] = within(region("LM Studio")).getAllByRole("button", { name: "Загрузить" });
    fireEvent.click(first!);
    expect(d.of("models.load").at(-1)).toMatchObject({ connectionId: "lmstudio", modelId: "qwen/qwen3.8-27b", contextLength: 49152 });
    fireEvent.click(second!);
    expect(d.of("models.load").at(-1)).toMatchObject({ modelId: "gemma" });
    expect(d.of("models.load").at(-1)).not.toHaveProperty("contextLength");
  });
});

describe("a daemon from before M4 (no connections in `init`)", () => {
  test("the settings have no «Добавить вручную», a note says the daemon is outdated", async () => {
    await mount({ protocolVersion: null, permissionRules: null }, null);
    act(() => settingsActions.open("connections"));
    expect(screen.queryByRole("button", { name: "Добавить вручную" })).toBeNull();
    expect(screen.getByRole("note").textContent).toBe("Демон устарел и не знает подключений: перезапустите его, чтобы добавлять их");
  });

  test("the model menu has no «Добавить подключение», the same note instead", async () => {
    await mount({ protocolVersion: null, permissionRules: null }, null);
    const menu = screen.getByRole("menu");
    expect(within(menu).queryByRole("menuitem", { name: "Добавить подключение" })).toBeNull();
    expect(within(menu).getByRole("note").textContent).toContain("Демон устарел и не знает подключений");
    // Its models are still there to pick.
    expect(within(menu).getByRole("menuitem", { name: /qwen3.8-27b/ })).toBeTruthy();
  });

  test("before the first `init` nothing says the daemon is outdated", async () => {
    const d = new FakeDaemon({ models: [] });
    d.rejectToken = true;
    render(
      <I18nextProvider i18n={createI18n("ru")}>
        <DaemonProvider client={d.client}>
          <ConnectedMainWindow />
        </DaemonProvider>
      </I18nextProvider>,
    );
    await settle();
    act(() => settingsActions.open("connections"));
    expect(screen.queryByText(/Демон устарел и не знает подключений/)).toBeNull();
  });

  test("an M4 daemon keeps both", async () => {
    await mount();
    expect(within(screen.getByRole("menu")).getByRole("menuitem", { name: "Добавить подключение" })).toBeTruthy();
    act(() => settingsActions.open("connections"));
    expect(screen.getByRole("button", { name: "Добавить вручную" })).toBeTruthy();
    expect(screen.queryByText(/Демон устарел и не знает подключений/)).toBeNull();
  });
});
