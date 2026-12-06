// CONN-169 in the window: oMLX found without a key shows «oMLX найден, нужен ключ» in the model menu; a click opens
// a new connection's form with type oMLX and the server's address, the focus in the key field. «Добавить» on that
// server in the settings opens the same form instead of adding a connection without a key.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { DaemonProvider } from "@code-gremlin/client/react";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { DiscoveredServer } from "@code-gremlin/client";
import { ConnectedMainWindow } from "@/app/MainWindow";
import { useOpenSessionStore } from "@/app/openSession";
import { FakeDaemon, settle } from "@/features/composer/fakeDaemon.test-util";
import { resetFirstLaunchMenu } from "@/features/composer/NewSessionChat";
import { useNewSessionDraft } from "@/features/composer/draft";
import { buildCatalog } from "@/features/composer/catalog";
import { ModelMenu } from "@/features/composer/ModelMenu";
import { createI18n } from "@/i18n";
import { CONNECTIONS, MODELS } from "@/stand/screens/settings";
import { resetConnectionsUi } from "./connections/connected";
import { settingsActions, useSettingsStore } from "./settingsStore";

const OMLX: DiscoveredServer = { url: "http://127.0.0.1:8000/v1", port: 8000, type: "omlx", server: "omlx", authRequired: true };

beforeEach(() => {
  useOpenSessionStore.setState({ openSessionId: null });
  useSettingsStore.setState({ open: false, section: "connections", profile: null, draft: null });
  useNewSessionDraft.setState({ text: "", creating: false, error: null, errorCwd: null });
  resetConnectionsUi();
  resetFirstLaunchMenu();
});
afterEach(cleanup);

async function mount(protocolVersion?: number) {
  const d = new FakeDaemon({ models: [{ id: "qwen3.8-27b", contextWindow: 65536 }], ...(protocolVersion ? { protocolVersion } : {}) });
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
  await d.push({ t: "discovery", servers: [OMLX], hints: [] });
  await settle();
  return d;
}

const newForm = () => screen.getByRole("form", { name: "Новое подключение" });

/** The form starts with type oMLX, the server's URL, an empty key field that has the focus. */
function expectPrefilled() {
  const form = newForm();
  expect(within(form).getByText("oMLX")).toBeTruthy();
  expect((within(form).getByLabelText("URL") as HTMLInputElement).value).toBe(OMLX.url);
  const key = within(form).getByLabelText("Ключ") as HTMLInputElement;
  expect(key.value).toBe("");
  expect(document.activeElement).toBe(key);
}

describe("the model menu row of a server that wants a key", () => {
  test("catalog: oMLX found without a key is a group «нужен ключ» with a setup row; one that lists models is «найден»", () => {
    const t = createI18n("ru").t;
    const input = {
      connections: { list: [], defaultConnectionId: null, loaded: true },
      scans: {},
      models: { loaded: true, models: [], defaultModel: null, llmUrl: "", llmOnline: false },
    } as unknown as Parameters<typeof buildCatalog>[1];
    const locked = buildCatalog(t, { ...input, discovery: { loaded: true, servers: [OMLX], hints: [] } } as Parameters<typeof buildCatalog>[1]);
    expect(locked.groups).toEqual([
      {
        id: `found:${OMLX.url}`,
        name: "oMLX",
        state: "off",
        meta: "нужен ключ",
        models: [],
        setup: { label: "oMLX найден, нужен ключ", title: expect.any(String), server: { type: "omlx", url: OMLX.url } },
      },
    ]);
    const open = buildCatalog(t, { ...input, discovery: { loaded: true, servers: [{ ...OMLX, authRequired: undefined, modelCount: 2 }], hints: [] } } as Parameters<typeof buildCatalog>[1]);
    expect(open.groups[0]).toMatchObject({ name: "oMLX", state: "online", hint: "Сервер найден. Добавьте подключение, чтобы выбрать его модели" });
    expect(open.groups[0]!.setup).toBeUndefined();
  });

  test("ModelMenu: the row picks the server by click and by Enter; without a handler it is only a line", () => {
    const picked: unknown[] = [];
    const group = { id: "found:x", name: "oMLX", state: "off" as const, models: [], setup: { label: "oMLX найден, нужен ключ", server: { type: "omlx" as const, url: OMLX.url } } };
    const view = render(
      <I18nextProvider i18n={createI18n("ru")}>
        <ModelMenu groups={[group]} onSelect={() => {}} onSetupServer={(s) => picked.push(s)} />
      </I18nextProvider>,
    );
    fireEvent.click(screen.getByRole("menuitem", { name: "oMLX найден, нужен ключ" }));
    fireEvent.keyDown(screen.getByRole("menu"), { key: "ArrowDown" });
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Enter" });
    expect(picked).toEqual([group.setup.server, group.setup.server]);
    view.unmount();
    render(
      <I18nextProvider i18n={createI18n("ru")}>
        <ModelMenu groups={[group]} onSelect={() => {}} />
      </I18nextProvider>,
    );
    expect(screen.queryByRole("menuitem", { name: "oMLX найден, нужен ключ" })).toBeNull();
    expect(screen.getByText("oMLX найден, нужен ключ")).toBeTruthy();
  });

  test("in the window: a click opens the connection form with type and address; Add sends the user's key", async () => {
    const d = await mount();
    fireEvent.click(screen.getByRole("button", { name: /Выбрать модель|qwen/ }));
    if (!screen.queryByRole("menu")) fireEvent.click(screen.getByRole("button", { name: /Выбрать модель|qwen/ }));
    fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "oMLX найден, нужен ключ" }));
    await settle();
    expect(useSettingsStore.getState()).toMatchObject({ open: true, section: "connections", draft: null });
    expectPrefilled();
    fireEvent.change(within(newForm()).getByLabelText("Ключ"), { target: { value: "my-own-key" } });
    fireEvent.click(within(newForm()).getByRole("button", { name: "Добавить" }));
    expect(d.of("connections.add").at(-1)).toMatchObject({ connection: { type: "omlx", url: OMLX.url, apiKey: "my-own-key", format: "chat" } });
  });
});

describe("the settings", () => {
  test("«Добавить» on oMLX that wants a key opens the prefilled form, nothing is added yet", async () => {
    const d = await mount();
    act(() => settingsActions.open("connections"));
    fireEvent.click(within(screen.getByRole("region", { name: "oMLX" })).getByRole("button", { name: "Добавить" }));
    expectPrefilled();
    expect(d.of("connections.add")).toHaveLength(0);
  });

  test("oMLX is a type of the form; a daemon before protocol 43 does not offer it", async () => {
    await mount();
    act(() => settingsActions.open("connections"));
    fireEvent.click(screen.getByRole("button", { name: "Добавить вручную" }));
    fireEvent.click(within(newForm()).getByRole("button", { name: /Тип/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "oMLX" }));
    expect((within(newForm()).getByLabelText("URL") as HTMLInputElement).value).toBe("http://127.0.0.1:8000/v1");
    cleanup();
    resetConnectionsUi();
    await mount(42);
    act(() => settingsActions.open("connections"));
    fireEvent.click(screen.getByRole("button", { name: "Добавить вручную" }));
    fireEvent.click(within(newForm()).getByRole("button", { name: /Тип/ }));
    expect(screen.queryByRole("menuitem", { name: "oMLX" })).toBeNull();
  });
});

