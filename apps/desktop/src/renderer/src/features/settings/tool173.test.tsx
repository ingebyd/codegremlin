// TOOL-173: «Группы с начала сессии» on «Подключения»: a switch per tool group in the protocol's order, the note on
// small windows, every switch sends the whole list through `toolGroups.settings` (a second one before the answer builds
// on the first), a refused change in words, nothing with a daemon that has no tool groups.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { I18nextProvider } from "react-i18next";
import { DaemonProvider } from "@code-gremlin/client/react";
import type { ServerMessage } from "@code-gremlin/client";
import { afterEach, beforeEach, expect, test } from "vitest";
import { ConnectedMainWindow } from "@/app/MainWindow";
import { useOpenSessionStore } from "@/app/openSession";
import { FakeDaemon, settle } from "@/features/composer/fakeDaemon.test-util";
import { settingsActions, useSettingsStore } from "./settingsStore";
import { createI18n } from "@/i18n";
import type { AgentApi } from "../../../../shared/api";

const wrap = (node: ReactNode, lang: "ru" | "en" = "ru") => <I18nextProvider i18n={createI18n(lang)}>{node}</I18nextProvider>;

beforeEach(() => {
  window.agent = { homeDir: "/Users/me", prefs: { load: async () => ({}), save: () => {} } } as unknown as AgentApi;
  useOpenSessionStore.setState({ openSessionId: null });
  useSettingsStore.setState({ open: false, section: "connections", profile: null });
});
afterEach(() => {
  cleanup();
  delete window.agent;
});

async function mount(d: FakeDaemon, lang: "ru" | "en" = "ru") {
  render(wrap(<DaemonProvider client={d.client}><ConnectedMainWindow /></DaemonProvider>, lang));
  await settle();
  act(() => settingsActions.open("connections"));
  await settle();
}

const sw = (name: string) => screen.getByRole("switch", { name }) as HTMLButtonElement;
const NAMES = ["Браузер", "Веб", "Рисование", "Чипы", "Память", "Дев-сервер"];

test("a switch per group with the note; each change sends the whole list in the protocol's order", async () => {
  const d = new FakeDaemon();
  await mount(d);
  // No settings yet (a daemon before protocol 39 never sends them): no block.
  expect(screen.queryByRole("heading", { name: "Группы с начала сессии" })).toBeNull();
  await d.push({ t: "toolGroupsSettings", settings: { startGroups: ["web"] } } as ServerMessage);
  expect(screen.getByRole("heading", { name: "Группы с начала сессии" })).toBeTruthy();
  expect(screen.getByText("Модели с окном до 8K начинают только с ядра; остальные группы модель включает сама, когда они нужны")).toBeTruthy();
  expect(NAMES.map((n) => sw(n).getAttribute("aria-checked"))).toEqual(["false", "true", "false", "false", "false", "false"]);

  fireEvent.click(sw("Дев-сервер"));
  expect(d.of("toolGroups.settings").at(-1)).toMatchObject({ changes: { startGroups: ["web", "dev_server"] } });
  expect(sw("Дев-сервер").getAttribute("aria-checked")).toBe("true");
  // A second switch before the answer: built on the list on its way, in the protocol's order.
  fireEvent.click(sw("Браузер"));
  expect(d.of("toolGroups.settings").at(-1)).toMatchObject({ changes: { startGroups: ["browser", "web", "dev_server"] } });
  const [first, second] = d.of("toolGroups.settings").slice(-2) as { reqId: string }[];
  await d.push({ t: "toolGroupsSettings", reqId: first!.reqId, settings: { startGroups: ["web", "dev_server"] } } as ServerMessage);
  expect(sw("Браузер").getAttribute("aria-checked")).toBe("true");
  await d.push({ t: "toolGroupsSettings", reqId: second!.reqId, settings: { startGroups: ["browser", "web", "dev_server"] } } as ServerMessage);
  await settle();

  fireEvent.click(sw("Веб"));
  expect(d.of("toolGroups.settings").at(-1)).toMatchObject({ changes: { startGroups: ["browser", "dev_server"] } });
  const off = d.of("toolGroups.settings").at(-1) as { reqId: string };
  await d.push({ t: "error", reqId: off.reqId, code: "config_write_failed" } as ServerMessage);
  await settle();
  expect(screen.getByRole("alert").textContent).toBe("Не удалось записать настройки в config.json");
  // Refused: back to the daemon's list.
  expect(sw("Веб").getAttribute("aria-checked")).toBe("true");
});

test("another window's change shows at once; English names", async () => {
  const d = new FakeDaemon();
  await mount(d, "en");
  await d.push({ t: "toolGroupsSettings", settings: { startGroups: [] } } as ServerMessage);
  expect(screen.getByRole("heading", { name: "Groups from the session start" })).toBeTruthy();
  await d.push({ t: "toolGroupsSettings", settings: { startGroups: ["tasks", "memory"] } } as ServerMessage);
  expect(sw("Chips").getAttribute("aria-checked")).toBe("true");
  expect(sw("Memory").getAttribute("aria-checked")).toBe("true");
  expect(sw("Drawing").getAttribute("aria-checked")).toBe("false");
});
