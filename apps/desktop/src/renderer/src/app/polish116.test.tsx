// POLISH-116: «Тема» in «Общие» is a switch («Как в системе» / «Светлая» / «Тёмная»); the pick goes to the
// prefs at once (main turns it into `nativeTheme.themeSource`) and comes back after a restart.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { DaemonProvider } from "@code-gremlin/client/react";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { App } from "@/app/App";
import { ConnectedMainWindow } from "@/app/MainWindow";
import { useOpenSessionStore } from "@/app/openSession";
import { useDaemonStatusStore } from "./daemonStatus";
import { FakeDaemon, session, settle } from "@/features/composer/fakeDaemon.test-util";
import { settingsActions, useSettingsStore } from "@/features/settings/settingsStore";
import { useThemeStore } from "@/features/settings/themeStore";
import { createI18n } from "@/i18n";
import { hintOf } from "@/features/settings/hint.test-util";
import { useLanguageStore } from "@/i18n/languageStore";
import type { AgentApi, UiPrefs } from "../../../shared/api";

let saved: UiPrefs[];
let remembered: UiPrefs;
let systemDark: boolean;
let mediaListeners: (() => void)[];

beforeEach(() => {
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1441 });
  saved = [];
  remembered = {};
  systemDark = true;
  mediaListeners = [];
  // What Chromium reports for `prefers-color-scheme`: the theme main set, the system's under `system`.
  window.matchMedia = ((query: string) => ({
    get matches() {
      return query.includes("dark") ? systemDark : !systemDark;
    },
    media: query,
    addEventListener: (_: string, l: () => void) => mediaListeners.push(l),
    removeEventListener: (_: string, l: () => void) => (mediaListeners = mediaListeners.filter((x) => x !== l)),
  })) as unknown as typeof window.matchMedia;
  window.agent = {
    daemon: () => new Promise(() => {}),
    restartDaemon: async () => ({ state: "starting" }),
    rediscoverDaemon: async () => ({ state: "starting" }),
    homeDir: "/Users/me",
    appVersion: "0.1.0",
    reveal: () => {},
    prefs: { load: async () => remembered, save: (p: UiPrefs) => void saved.push(p) },
    pickFolder: async () => null,
    onNotificationClick: () => () => {},
    systemLanguages: ["ru-RU"],
    onSystemLanguages: () => () => {},
  } as unknown as AgentApi;
  useLanguageStore.setState({ choice: "system", system: null });
  useThemeStore.setState({ choice: "system" });
  useDaemonStatusStore.setState({ status: { state: "starting" }, busy: false, restartFailure: null });
  useOpenSessionStore.setState({ openSessionId: null });
  useSettingsStore.setState({ open: false, section: "connections", profile: null });
});
afterEach(() => {
  cleanup();
  delete window.agent;
  delete (window as { matchMedia?: unknown }).matchMedia;
});

async function mountSettings() {
  const d = new FakeDaemon({ sessions: [session()] });
  const i18n = createI18n("ru");
  render(
    <I18nextProvider i18n={i18n}>
      <DaemonProvider client={d.client}>
        <ConnectedMainWindow />
      </DaemonProvider>
    </I18nextProvider>,
  );
  await settle();
  await act(async () => settingsActions.open("general"));
  return i18n;
}

const themeButton = () => screen.getByRole("button", { name: /^(Тема|Theme)$/ });

describe("switch in «Общие»", () => {
  test("three choices; a pick applies and goes to the prefs; the old «no switch» note is gone", async () => {
    await mountSettings();
    expect(themeButton().textContent).toBe("Как в системе (Тёмная)");
    expect(screen.queryByText(/Переключателя пока нет/)).toBeNull();
    expect(hintOf(themeButton())).toBe("Применяется сразу; «Как в системе» берёт тему macOS");

    fireEvent.click(themeButton());
    expect(screen.getAllByRole("menuitemradio").map((x) => x.textContent)).toEqual(["Как в системе", "Светлая", "Тёмная"]);
    expect(screen.getAllByRole("menuitemradio").map((x) => x.getAttribute("aria-checked"))).toEqual(["true", "false", "false"]);
    fireEvent.click(screen.getByRole("menuitemradio", { name: "Светлая" }));
    await settle();
    expect(saved).toEqual([{ theme: "light" }]);
    expect(useThemeStore.getState().choice).toBe("light");
    expect(themeButton().textContent).toBe("Светлая");

    fireEvent.click(themeButton());
    expect(screen.getAllByRole("menuitemradio").map((x) => x.getAttribute("aria-checked"))).toEqual(["false", "true", "false"]);
    fireEvent.click(screen.getByRole("menuitemradio", { name: "Тёмная" }));
    await settle();
    expect(saved.at(-1)).toEqual({ theme: "dark" });
    expect(themeButton().textContent).toBe("Тёмная");

    fireEvent.click(themeButton());
    fireEvent.click(screen.getByRole("menuitemradio", { name: "Как в системе" }));
    await settle();
    expect(saved.at(-1)).toEqual({ theme: "system" });
    expect(themeButton().textContent).toBe("Как в системе (Тёмная)");
  });

  test("«Как в системе» shows the system's theme and follows its change", async () => {
    await mountSettings();
    expect(themeButton().textContent).toBe("Как в системе (Тёмная)");
    systemDark = false;
    await act(async () => mediaListeners.forEach((l) => l()));
    expect(themeButton().textContent).toBe("Как в системе (Светлая)");
  });

  test("English texts", async () => {
    const i18n = await mountSettings();
    await act(async () => void (await i18n.changeLanguage("en")));
    expect(themeButton().textContent).toBe("System (Dark)");
    fireEvent.click(themeButton());
    expect(screen.getAllByRole("menuitemradio").map((x) => x.textContent)).toEqual(["System", "Light", "Dark"]);
  });
});

describe("after a restart", () => {
  test("the remembered theme comes back from the prefs", async () => {
    remembered = { theme: "dark" };
    render(<App />);
    await settle();
    expect(useThemeStore.getState().choice).toBe("dark");
    // Loading is not a pick: nothing is written back.
    expect(saved.filter((p) => "theme" in p)).toEqual([]);
  });

  test("nothing remembered: «Как в системе»", async () => {
    render(<App />);
    await settle();
    expect(useThemeStore.getState().choice).toBe("system");
  });
});
