// POLISH-071: a daemon from before M4 (no connections in `init`) has no «Найти серверы» in the settings, as it
// has no «Добавить вручную» (POLISH-066); the model table of the settings shows the context a model's profile
// sets, marked «из профиля», as the model menu does, and the server's otherwise.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { DaemonProvider } from "@code-gremlin/client/react";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { ModelProfileEntry } from "@code-gremlin/client";
import { ConnectedMainWindow } from "@/app/MainWindow";
import { useOpenSessionStore } from "@/app/openSession";
import { useNewSessionDraft } from "@/features/composer/draft";
import { FakeDaemon, settle, type FakeDaemonInit } from "@/features/composer/fakeDaemon.test-util";
import { resetFirstLaunchMenu } from "@/features/composer/NewSessionChat";
import { createI18n } from "@/i18n";
import { CONNECTIONS, MODELS } from "@/stand/screens/settings";
import { resetConnectionsUi } from "./connections/connected";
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

type Lang = "ru" | "en";
const TEXT = {
  ru: {
    findServers: "Найти серверы",
    addManual: "Добавить вручную",
    outdated: "Демон устарел и не знает подключений: перезапустите его, чтобы добавлять их",
    table: "Модель",
    mark: "из профиля",
    title: "Контекст из профиля модели",
  },
  en: {
    findServers: "Find servers",
    addManual: "Add manually",
    outdated: "The daemon is outdated and knows no connections: restart it to add them",
    table: "Model",
    mark: "from profile",
    title: "Context from the model profile",
  },
} as const;

async function mount(lang: Lang, init: FakeDaemonInit = {}, withConnections = true) {
  const d = new FakeDaemon({ models: [{ id: "qwen3.8-27b", contextWindow: 65536 }], ...init });
  render(
    <I18nextProvider i18n={createI18n(lang)}>
      <DaemonProvider client={d.client}>
        <ConnectedMainWindow />
      </DaemonProvider>
    </I18nextProvider>,
  );
  await settle();
  if (withConnections) {
    await d.push({ t: "connections", connections: [...CONNECTIONS], defaultConnectionId: "local" });
    for (const m of Object.values(MODELS)) await d.push({ t: "connectionModels", ...m });
  }
  return d;
}

describe.each(["ru", "en"] as const)("«Найти серверы» and the daemon (%s)", (lang) => {
  const x = TEXT[lang];

  test("a daemon from before M4: no «Найти серверы», no «Добавить вручную», the outdated note", async () => {
    const d = await mount(lang, { protocolVersion: null, permissionRules: null }, false);
    act(() => settingsActions.open("connections"));
    expect(screen.queryByRole("button", { name: x.findServers })).toBeNull();
    expect(screen.queryByRole("button", { name: x.addManual })).toBeNull();
    expect(screen.getByRole("note").textContent).toBe(x.outdated);
    expect(d.of("discovery.scan")).toHaveLength(0);
  });

  test("an M4 daemon keeps «Найти серверы» and it asks the daemon", async () => {
    const d = await mount(lang);
    act(() => settingsActions.open("connections"));
    const before = d.of("discovery.scan").length;
    fireEvent.click(screen.getByRole("button", { name: x.findServers }));
    expect(d.of("discovery.scan")).toHaveLength(before + 1);
    expect(screen.getByRole("button", { name: x.addManual })).toBeTruthy();
  });

  test("before the first `init` the button stays (nothing is known yet)", async () => {
    const d = new FakeDaemon({ models: [] });
    d.rejectToken = true;
    render(
      <I18nextProvider i18n={createI18n(lang)}>
        <DaemonProvider client={d.client}>
          <ConnectedMainWindow />
        </DaemonProvider>
      </I18nextProvider>,
    );
    await settle();
    act(() => settingsActions.open("connections"));
    expect(screen.getByRole("button", { name: x.findServers })).toBeTruthy();
  });
});

describe.each(["ru", "en"] as const)("the context column of the model table (%s)", (lang) => {
  const x = TEXT[lang];
  const PROFILES: ModelProfileEntry[] = [
    { connectionId: "local", modelId: "qwen3.8-27b-instruct-q5", profile: { contextWindow: 24 * 1024 } },
    // A profile without a context leaves the server's size.
    { connectionId: "local", modelId: "qwen3.8-30b-a3b-q4", profile: {} },
    // A profile of the same model id on another connection is not this one's.
    { connectionId: "lmstudio", modelId: "gemma-4-12b-it-q6", profile: { contextWindow: 4096 } },
  ];

  const rows = () => {
    // The default connection (llama.app) is expanded from the start.
    const table = screen.getByRole("table", { name: x.table });
    return { table, row: (id: string) => within(table).getAllByRole("row").find((r) => r.textContent?.includes(id))! };
  };
  const context = (row: HTMLElement) => within(row).getAllByRole("cell")[1]!;

  test("a profile's context shows in place of the server's, marked; others keep the server's", async () => {
    const d = await mount(lang);
    await d.push({ t: "profiles", profiles: PROFILES });
    act(() => settingsActions.open("connections"));
    const { table, row } = rows();
    expect(table.hasAttribute("data-profile-context")).toBe(true);

    const own = context(row("qwen3.8-27b-instruct-q5"));
    expect(own.textContent).toBe(`24k${x.mark}`);
    expect(own.getAttribute("title")).toBe(x.title);
    expect(own.hasAttribute("data-guess")).toBe(false);

    const server = context(row("qwen3.8-30b-a3b-q4"));
    expect(server.textContent).toBe("128k");
    expect(server.getAttribute("title")).toBeNull();
    expect(context(row("gemma-4-12b-it-q6")).textContent).not.toContain(x.mark);
    // The full id leads the model cell's hint: the narrower model column may cut it.
    expect(within(row("qwen3.8-27b-instruct-q5")).getAllByRole("cell")[0]!.getAttribute("title")).toMatch(/^qwen3\.8-27b-instruct-q5/);
  });

  test("no profile context: the server's size and the column as before", async () => {
    const d = await mount(lang);
    await d.push({ t: "profiles", profiles: [] });
    act(() => settingsActions.open("connections"));
    const { table, row } = rows();
    expect(table.hasAttribute("data-profile-context")).toBe(false);
    expect(context(row("qwen3.8-27b-instruct-q5")).textContent).toBe("64k");
    expect(within(table).queryByText(x.mark)).toBeNull();
  });

  test("a profile's context over a guessed size drops the guess", async () => {
    const d = await mount(lang);
    await d.push({
      t: "connectionModels",
      ...MODELS.local!,
      models: MODELS.local!.models.map((m) => (m.id === "qwen3.8-27b-instruct-q5" ? { ...m, contextKnown: false } : m)),
    });
    act(() => settingsActions.open("connections"));
    let cell = context(rows().row("qwen3.8-27b-instruct-q5"));
    expect(cell.hasAttribute("data-guess")).toBe(true);

    await d.push({ t: "profiles", profiles: PROFILES });
    cell = context(within(screen.getByRole("table", { name: x.table })).getAllByRole("row").find((r) => r.textContent?.includes("qwen3.8-27b-instruct-q5"))!);
    expect(cell.hasAttribute("data-guess")).toBe(false);
    expect(cell.textContent).toBe(`24k${x.mark}`);
  });
});
