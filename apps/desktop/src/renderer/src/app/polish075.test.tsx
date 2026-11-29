// POLISH-075: «Язык» in «Общие» switches the whole window at once («Системный» / «Русский» / «English»),
// texts the client writes by codes included; the choice goes to the prefs and comes back after a restart;
// «Системный» takes the system's language and follows it.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { DaemonProvider } from "@code-gremlin/client/react";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { App } from "@/app/App";
import { ConnectedMainWindow } from "@/app/MainWindow";
import { openSession, useOpenSessionStore } from "@/app/openSession";
import { useDaemonStatusStore } from "./daemonStatus";
import { FakeDaemon, session, settle } from "@/features/composer/fakeDaemon.test-util";
import { settingsActions, useSettingsStore } from "@/features/settings/settingsStore";
import { createI18n } from "@/i18n";
import { currentLanguage, languageActions, useLanguageStore, useLanguageSync } from "@/i18n/languageStore";
import type { AgentApi, UiPrefs } from "../../../shared/api";
import type { i18n as I18n } from "i18next";

let saved: UiPrefs[];
let remembered: UiPrefs;
let systemListeners: ((languages: string[]) => void)[];

/** The system's languages main hands the window at start (`app.getPreferredSystemLanguages()`). */
function setSystemLocales(locales: string[]) {
  window.agent!.systemLanguages = locales;
}
/** macOS changed its languages while the app runs: main tells the window. */
const systemChanged = (locales: string[]) => systemListeners.forEach((l) => l(locales));

beforeEach(() => {
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1441 });
  saved = [];
  remembered = {};
  systemListeners = [];
  // Chromium's own list puts the app locale first: the switch must not read it.
  Object.defineProperty(navigator, "languages", { configurable: true, get: () => ["fr-FR", "en-US"] });
  window.agent = {
    // The daemon never comes up in the restart test: the window stays the shell.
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
    onSystemLanguages: (l: (languages: string[]) => void) => {
      systemListeners.push(l);
      return () => (systemListeners = systemListeners.filter((x) => x !== l));
    },
  } as unknown as AgentApi;
  useLanguageStore.setState({ choice: "system", system: null });
  useDaemonStatusStore.setState({ status: { state: "starting" }, busy: false, restartFailure: null });
  useOpenSessionStore.setState({ openSessionId: null });
  useSettingsStore.setState({ open: false, section: "connections", profile: null });
});
afterEach(() => {
  cleanup();
  delete window.agent;
  // jsdom's own navigator value again.
  delete (navigator as { languages?: unknown }).languages;
});

/** The app's i18n wiring (as in `App`) around the connected window. */
function Window({ i18n, children }: { i18n: I18n; children: React.ReactNode }) {
  useLanguageSync(i18n);
  return <I18nextProvider i18n={i18n}>{children}</I18nextProvider>;
}

async function mount() {
  const d = new FakeDaemon({ sessions: [session()] });
  const i18n = createI18n(currentLanguage());
  render(
    <Window i18n={i18n}>
      <DaemonProvider client={d.client}>
        <ConnectedMainWindow />
      </DaemonProvider>
    </Window>,
  );
  await settle();
  return { d, i18n };
}

const languageButton = () => screen.getByRole("button", { name: /^(Язык|Language)$/ });

describe("switch in «Общие»", () => {
  test("«English» and back to «Русский» apply at once, without a restart, and go to the prefs", async () => {
    const { i18n } = await mount();
    await act(async () => settingsActions.open("general"));
    expect(languageButton().textContent).toBe("Системный (Русский)");
    expect(screen.getByText("Назад к сессиям")).toBeTruthy();

    fireEvent.click(languageButton());
    expect(screen.getAllByRole("menuitemradio").map((x) => x.textContent)).toEqual(["Системный", "Русский", "English"]);
    expect(screen.getAllByRole("menuitemradio").map((x) => x.getAttribute("aria-checked"))).toEqual(["true", "false", "false"]);
    fireEvent.click(screen.getByRole("menuitemradio", { name: "English" }));
    await settle();
    expect(i18n.language).toBe("en");
    expect(document.documentElement.lang).toBe("en");
    expect(saved).toEqual([{ language: "en" }]);
    // The whole window, the settings menu included.
    expect(screen.getByText("Back to sessions")).toBeTruthy();
    expect(screen.getAllByText("General").length).toBeGreaterThan(0);
    expect(screen.queryByText("Назад к сессиям")).toBeNull();
    expect(languageButton().textContent).toBe("English");

    fireEvent.click(languageButton());
    expect(screen.getAllByRole("menuitemradio").map((x) => x.textContent)).toEqual(["System", "Русский", "English"]);
    fireEvent.click(screen.getByRole("menuitemradio", { name: "Русский" }));
    await settle();
    expect(i18n.language).toBe("ru");
    expect(document.documentElement.lang).toBe("ru");
    expect(screen.getByText("Назад к сессиям")).toBeTruthy();
    expect(saved.at(-1)).toEqual({ language: "ru" });
  });

  test("texts the client writes by codes switch too: the «no link» strip of the open session", async () => {
    useDaemonStatusStore.setState({
      status: { state: "ready", connection: { url: "ws://127.0.0.1:47011", port: 47011, token: "t", owned: true, pid: 1 } },
      busy: false,
      restartFailure: null,
    });
    const { d } = await mount();
    await act(async () => openSession("s1"));
    await d.drop({});
    expect(screen.getByText("Нет связи с демоном")).toBeTruthy();
    expect(screen.getByText("демон не отвечает")).toBeTruthy();

    await act(async () => languageActions.set("en"));
    expect(screen.getByText("No connection to the daemon")).toBeTruthy();
    expect(screen.getByText("daemon not responding")).toBeTruthy();
    expect(screen.queryByText("Нет связи с демоном")).toBeNull();
  });

  test("«Системный» takes the system's language and follows it while picked", async () => {
    setSystemLocales(["en-US", "ru-RU"]);
    const { i18n } = await mount();
    expect(i18n.language).toBe("en");
    await act(async () => settingsActions.open("general"));
    expect(languageButton().textContent).toBe("System (English)");

    // macOS switched to Russian while the app runs.
    await act(async () => systemChanged(["ru-RU"]));
    expect(i18n.language).toBe("ru");
    expect(languageButton().textContent).toBe("Системный (Русский)");

    // A language picked by hand does not follow the system.
    await act(async () => languageActions.set("en"));
    await act(async () => systemChanged(["ru-RU", "en-US"]));
    expect(i18n.language).toBe("en");

    await act(async () => languageActions.set("system"));
    expect(i18n.language).toBe("ru");
    expect(saved.at(-1)).toEqual({ language: "system" });
  });
});

test("codex round 2 (POLISH-076): an empty list from main is the system's answer, not a reason to read Chromium's", () => {
  setSystemLocales([]);
  Object.defineProperty(navigator, "languages", { configurable: true, get: () => ["ru-RU"] });
  // As main's notifications: `pickLanguage([])` is English.
  expect(currentLanguage()).toBe("en");
  // Without the preload (the stand in a browser), Chromium's list is all there is.
  delete window.agent;
  expect(currentLanguage()).toBe("ru");
});

describe("after a restart", () => {
  test("the remembered language applies when the app starts, over the system's", async () => {
    remembered = { language: "en" };
    render(<App />);
    await settle();
    expect(useLanguageStore.getState().choice).toBe("en");
    expect(document.documentElement.lang).toBe("en");
    expect(screen.getAllByText("New session").length).toBeGreaterThan(0);
    expect(screen.queryByText("Новая сессия")).toBeNull();
  });

  test("the saved language from the preload draws the first frame, before the prefs load (POLISH-076)", async () => {
    setSystemLocales(["ru-RU"]);
    window.agent!.languageChoice = "en";
    // The prefs never come: what is drawn is from the preload's choice alone.
    window.agent!.prefs.load = () => new Promise(() => {});
    render(<App />);
    expect(useLanguageStore.getState().choice).toBe("en");
    expect(document.documentElement.lang).toBe("en");
    expect(screen.getAllByText("New session").length).toBeGreaterThan(0);
    expect(screen.queryByText("Новая сессия")).toBeNull();
  });

  test("nothing remembered: the system's language", async () => {
    setSystemLocales(["ru-RU"]);
    remembered = {};
    render(<App />);
    await settle();
    expect(useLanguageStore.getState().choice).toBe("system");
    expect(document.documentElement.lang).toBe("ru");
    expect(screen.getAllByText("Новая сессия").length).toBeGreaterThan(0);
  });
});
