// CONN-252 in the window: «Найти в локальной сети» with its progress, cancel and end, the servers it found, «в локальной
// сети» in the rows, and the form's notes about 0.0.0.0 and an address without https.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { DaemonProvider } from "@code-gremlin/client/react";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { ConnectionInfo, DiscoveredServer, LanScan } from "@code-gremlin/client";
import { ConnectedMainWindow } from "@/app/MainWindow";
import { useOpenSessionStore } from "@/app/openSession";
import { useNewSessionDraft } from "@/features/composer/draft";
import { FakeDaemon, settle } from "@/features/composer/fakeDaemon.test-util";
import { resetFirstLaunchMenu } from "@/features/composer/NewSessionChat";
import { createI18n } from "@/i18n";
import { CONNECTIONS, MODELS } from "@/stand/screens/settings";
import { resetConnectionsUi } from "./connections/connected";
import { settingsActions, useSettingsStore } from "./settingsStore";

beforeEach(() => {
  useOpenSessionStore.setState({ openSessionId: null });
  useSettingsStore.setState({ open: false, section: "connections", profile: null, draft: null });
  useNewSessionDraft.setState({ text: "", creating: false, error: null, errorCwd: null });
  resetConnectionsUi();
  resetFirstLaunchMenu();
});
afterEach(cleanup);

const OLLAMA: DiscoveredServer = { url: "http://192.168.50.7:11434/v1", port: 11434, type: "openai-compatible", server: "ollama", modelCount: 3 };
const LOCKED: DiscoveredServer = { url: "http://192.168.50.9:1234/v1", port: 1234, type: "lmstudio", server: "lmstudio", authRequired: true };
const scan = (over: Partial<LanScan> = {}): LanScan => ({ state: "running", checked: 0, total: 253, networks: ["192.168.50.0/24"], servers: [], ...over });
const BOX: ConnectionInfo = { id: "box", type: "openai-compatible", displayName: "Box", url: "http://192.168.50.7:11434/v1", format: "chat", formats: ["chat"], kind: "local", limit: 2, hasKey: false };

async function mount({ protocolVersion, lang = "ru", list = CONNECTIONS }: { protocolVersion?: number; lang?: "ru" | "en"; list?: ConnectionInfo[] } = {}) {
  const d = new FakeDaemon({ models: [{ id: "qwen3.8-27b", contextWindow: 65536 }], ...(protocolVersion ? { protocolVersion } : {}) });
  render(
    <I18nextProvider i18n={createI18n(lang)}>
      <DaemonProvider client={d.client}>
        <ConnectedMainWindow />
      </DaemonProvider>
    </I18nextProvider>,
  );
  await settle();
  await d.push({ t: "connections", connections: list, defaultConnectionId: "local" });
  for (const m of Object.values(MODELS)) await d.push({ t: "connectionModels", ...m });
  act(() => settingsActions.open("connections"));
  return d;
}
const findButton = () => screen.getByRole("button", { name: "Найти в локальной сети" });
const row = (url: string) => screen.getByText(url).closest("section")!;

describe("«Найти в локальной сети»", () => {
  test("nothing is asked until the click; progress, cancel, the end", async () => {
    const d = await mount();
    expect(d.of("discovery.lan")).toHaveLength(0);
    fireEvent.click(findButton());
    expect(d.of("discovery.lan")).toEqual([{ t: "discovery.lan" }]);
    await d.push({ t: "lanScan", ...scan({ checked: 40 }) });
    expect(screen.getByText("Ищем серверы в локальной сети: проверено адресов 40 из 253")).toBeTruthy();
    expect((findButton() as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Отменить" }));
    expect(d.of("discovery.lanCancel")).toHaveLength(1);
    await d.push({ t: "lanScan", ...scan({ state: "cancelled", checked: 40 }) });
    expect(screen.getByText("Поиск в локальной сети отменён")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Отменить" })).toBeNull();
    expect((findButton() as HTMLButtonElement).disabled).toBe(false);

    // With something found by then (codex round 1): cancelled, and how many.
    await d.push({ t: "lanScan", ...scan({ state: "cancelled", checked: 40, servers: [OLLAMA] }) });
    expect(screen.getByText("Поиск в локальной сети отменён. В локальной сети найден 1 сервер")).toBeTruthy();

    // The system did not tell its networks (WIN-245): not a cancel.
    await d.push({ t: "lanScan", ...scan({ state: "cancelled", failed: true, checked: 0, total: 0, networks: [] }) });
    expect(screen.getByText(/Поиск в локальной сети не удался/)).toBeTruthy();

    await d.push({ t: "lanScan", ...scan({ state: "done", checked: 253 }) });
    expect(screen.getByText(/В локальной сети серверов не найдено.*0\.0\.0\.0.*Локальная сеть/)).toBeTruthy();
    await d.push({ t: "lanScan", ...scan({ state: "done", total: 0, networks: [] }) });
    expect(screen.getByText(/не подключён к локальной сети/)).toBeTruthy();
  });

  test("a found server: address, app, models, «Подключить» adds it with its type and address", async () => {
    const d = await mount();
    fireEvent.click(findButton());
    await d.push({ t: "lanScan", ...scan({ state: "done", checked: 253, servers: [OLLAMA, LOCKED] }) });
    expect(screen.getByText("В локальной сети найдено 2 сервера")).toBeTruthy();
    const found = row(OLLAMA.url);
    expect(found.textContent).toContain("Ollama");
    expect(found.textContent).toContain("в локальной сети");
    expect(found.textContent).toContain("3 модели");
    fireEvent.click(within(found).getByRole("button", { name: "Подключить" }));
    expect(d.of("connections.add").at(-1)).toMatchObject({ connection: { type: "openai-compatible", url: OLLAMA.url } });
  });

  test("a server that wants a key says so and opens the form with its address; nothing is added without the key", async () => {
    const d = await mount();
    await d.push({ t: "lanScan", ...scan({ state: "done", servers: [LOCKED] }) });
    const found = row(LOCKED.url);
    expect(found.textContent).toContain("нужен ключ");
    fireEvent.click(within(found).getByRole("button", { name: "Подключить" }));
    expect(d.of("connections.add")).toHaveLength(0);
    const form = screen.getByRole("form", { name: "Новое подключение" });
    expect((within(form).getByLabelText("URL") as HTMLInputElement).value).toBe(LOCKED.url);
    fireEvent.change(within(form).getByLabelText("Ключ"), { target: { value: "test-key" } });
    fireEvent.click(within(form).getByRole("button", { name: "Добавить" }));
    expect(d.of("connections.add").at(-1)).toMatchObject({ connection: { type: "lmstudio", url: LOCKED.url, apiKey: "test-key" } });
  });

  test("an old result says nothing about itself; a server that is a connection already is shown once", async () => {
    const d = await mount({ list: [...CONNECTIONS, BOX] });
    await d.push({ t: "lanScan", ...scan({ state: "done", servers: [{ ...OLLAMA, connectionId: "box" }] }) });
    expect(screen.queryByText(/В локальной сети найден/)).toBeNull();
    expect(screen.getAllByText(OLLAMA.url)).toHaveLength(1);
  });

  test("a daemon before protocol 61: no button", async () => {
    await mount({ protocolVersion: 60 });
    expect(screen.queryByRole("button", { name: "Найти в локальной сети" })).toBeNull();
    expect(screen.getByRole("button", { name: "Найти серверы" })).toBeTruthy();
  });

  test("English", async () => {
    const d = await mount({ lang: "en" });
    fireEvent.click(screen.getByRole("button", { name: "Find on local network" }));
    await d.push({ t: "lanScan", ...scan({ state: "done", servers: [OLLAMA] }) });
    expect(screen.getByText("1 server found on the local network")).toBeTruthy();
    expect(within(row(OLLAMA.url)).getByRole("button", { name: "Connect" })).toBeTruthy();
  });
});

test("the row of a connection outside this Mac says «в локальной сети», others do not", async () => {
  await mount({ list: [...CONNECTIONS, BOX] });
  expect(screen.getByRole("region", { name: "Box" }).textContent).toContain("в локальной сети");
  expect(screen.getAllByText("в локальной сети")).toHaveLength(1);
});

describe("the form's notes under the address", () => {
  const open = async () => {
    const d = await mount();
    fireEvent.click(screen.getByRole("button", { name: "Добавить вручную" }));
    const form = screen.getByRole("form", { name: "Новое подключение" });
    const url = within(form).getByLabelText("URL") as HTMLInputElement;
    const type = (value: string) => fireEvent.change(url, { target: { value } });
    return { d, form, url, type };
  };

  test("0.0.0.0 becomes 127.0.0.1 with a hint that stays until the next edit", async () => {
    const { d, form, url, type } = await open();
    type("http://0.0.0.0:8080/v1");
    expect(within(form).getByRole("note").textContent).toMatch(/127\.0\.0\.1.*на другом компьютере/);
    // Enter without leaving the field sends the right address too.
    fireEvent.submit(form);
    expect(d.of("connections.add").at(-1)).toMatchObject({ connection: { url: "http://127.0.0.1:8080/v1" } });
    fireEvent.blur(url);
    expect(url.value).toBe("http://127.0.0.1:8080/v1");
    expect(within(form).getByRole("note")).toBeTruthy();
    type("http://127.0.0.1:8081/v1");
    expect(within(form).queryByRole("note")).toBeNull();
  });

  test("plain http to another computer warns; https and this Mac do not; the kind is local by address", async () => {
    const { form, type } = await open();
    type("http://192.168.50.7:8080/v1");
    expect(within(form).getByRole("note").textContent).toMatch(/незашифрованными/);
    expect(within(form).getByRole("button", { name: "Где сервер" }).textContent).toBe("Локальныйпо адресу");
    for (const url of ["https://192.168.50.7/v1", "http://localhost:8080/v1", ""]) {
      type(url);
      expect(within(form).queryByRole("note")).toBeNull();
    }
  });
});
