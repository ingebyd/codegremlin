// POLISH-065 in the window: the «Демон устарел» / «Приложение устарело» strip by the daemon's protocol
// version (ru and en), «Перезапустить» for the app's own daemon, a hint for another one, and no mode
// choice with a daemon that has no permission modes.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { PROTOCOL_VERSION } from "@code-gremlin/client";
import { DaemonProvider } from "@code-gremlin/client/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ConnectedMainWindow } from "@/app/MainWindow";
import { openSession, useOpenSessionStore } from "@/app/openSession";
import { FakeDaemon, session, settle, type FakeDaemonInit } from "@/features/composer/fakeDaemon.test-util";
import { usePanelStore } from "@/features/right-panel/panelStore";
import { createI18n } from "@/i18n";
import type { AgentApi, DaemonStatus } from "../../../shared/api";
import { useDaemonStatusStore } from "./daemonStatus";

const READY = (owned: boolean): DaemonStatus => ({ state: "ready", connection: { url: "ws://127.0.0.1:47011", port: 47011, token: "t", owned, pid: 1 } });

let restartDaemon: ReturnType<typeof vi.fn>;

beforeEach(() => {
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1441 });
  restartDaemon = vi.fn(async (): Promise<DaemonStatus> => READY(true));
  window.agent = {
    daemon: async () => READY(true),
    restartDaemon,
    rediscoverDaemon: async () => READY(false),
    homeDir: "/Users/me",
    reveal: () => {},
    prefs: { load: async () => ({}), save: () => {} },
    pickFolder: async () => null,
  } as unknown as AgentApi;
  useOpenSessionStore.setState({ openSessionId: null });
  usePanelStore.setState({ open: false, tab: "env", width: undefined, collapsed: [] });
});
afterEach(() => {
  cleanup();
  delete window.agent;
});

async function mount(init: FakeDaemonInit, { owned = true, lng = "ru" as "ru" | "en" } = {}) {
  const d = new FakeDaemon({ sessions: [session()], ...init });
  useDaemonStatusStore.setState({ status: READY(owned), busy: false, restartFailure: null });
  render(
    <I18nextProvider i18n={createI18n(lng)}>
      <DaemonProvider client={d.client}>
        <ConnectedMainWindow />
      </DaemonProvider>
    </I18nextProvider>,
  );
  await settle();
  return d;
}

const V = PROTOCOL_VERSION;

test("the same version: no strip", async () => {
  await mount({});
  expect(screen.queryByText("Демон устарел")).toBeNull();
  expect(screen.queryByText("Приложение устарело")).toBeNull();
  await act(async () => openSession("s1"));
  expect(screen.queryByText("Демон устарел")).toBeNull();
});

test("a daemon without a version, started by the app: «Перезапустить» restarts it, the current daemon takes the strip away", async () => {
  const d = await mount({ protocolVersion: null });
  expect(screen.getByText("Демон устарел")).toBeTruthy();
  expect(screen.getByText(`демон без версии протокола, приложение ${V}`)).toBeTruthy();
  expect(screen.getByText(/Перезапустите его, чтобы включить новые возможности/)).toBeTruthy();
  // The app's own daemon comes back as the current one.
  restartDaemon.mockImplementation(async () => {
    await d.drop({ protocolVersion: V });
    return READY(true);
  });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Перезапустить" }));
  });
  await settle();
  expect(restartDaemon).toHaveBeenCalledTimes(1);
  expect(d.client.getState().connection.status).toBe("connected");
  expect(screen.queryByText("Демон устарел")).toBeNull();
});

test("an idle app daemon: «Перезапустить» restarts at once", async () => {
  await mount({ protocolVersion: null });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Перезапустить" }));
  });
  expect(restartDaemon).toHaveBeenCalledTimes(1);
});

test("sessions at work (running, waiting, compacting): «Перезапустить» asks first, «Отмена» keeps them, «Перезапустить всё равно» restarts", async () => {
  await mount({ protocolVersion: null, sessions: [session({ status: "running" }), session({ id: "s2", status: "waiting" }), session({ id: "s3", compacting: { trigger: "manual", method: "summary", startedAt: 1 } }), session({ id: "s4" })] });
  fireEvent.click(screen.getByRole("button", { name: "Перезапустить" }));
  expect(restartDaemon).not.toHaveBeenCalled();
  expect(screen.getByText(/Работа в 3 сессиях остановится и сама не продолжится$/)).toBeTruthy();
  // The keyboard lands on «Отмена», the question describes both buttons, «Отмена» gives focus back.
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "Отмена" }));
  expect(screen.getByRole("button", { name: "Перезапустить всё равно" }).getAttribute("aria-describedby")).toBe("protocol-hint");
  fireEvent.click(screen.getByRole("button", { name: "Отмена" }));
  expect(screen.queryByText(/остановится/)).toBeNull();
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "Перезапустить" }));
  expect(restartDaemon).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Перезапустить" }));
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Перезапустить всё равно" }));
  });
  expect(restartDaemon).toHaveBeenCalledTimes(1);
});

test("an older daemon the app attached to: no button, a hint how to restart it", async () => {
  await mount({ protocolVersion: V - 1 }, { owned: false });
  expect(screen.getByText("Демон устарел")).toBeTruthy();
  expect(screen.getByText(`протокол демона ${V - 1}, приложения ${V}`)).toBeTruthy();
  expect(screen.getByText(/Демон запущен не приложением: остановите его, закройте приложение \(⌘Q\) и откройте снова, оно запустит свой$/)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Перезапустить" })).toBeNull();
});

test("a newer daemon: «Приложение устарело», no restart", async () => {
  await mount({ protocolVersion: V + 1 });
  expect(screen.getByText("Приложение устарело")).toBeTruthy();
  expect(screen.getByText(`протокол демона ${V + 1}, приложения ${V}`)).toBeTruthy();
  expect(screen.getByText(/Обновите приложение/)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Перезапустить" })).toBeNull();
});

test("POLISH-103: the versions sit on a second line under the hint, the button stays on the right", async () => {
  await mount({ protocolVersion: V - 1 });
  const versions = screen.getByText(`протокол демона ${V - 1}, приложения ${V}`);
  const hint = document.getElementById("protocol-hint")!;
  // Inside the hint, after its text: left-aligned with it, not a column of its own.
  expect(versions.parentElement).toBe(hint);
  expect(hint.lastElementChild).toBe(versions);
  expect(hint.firstChild?.textContent).toMatch(/^Перезапустите его/);
  // The strip's order: icon, title, hint, «Перезапустить» last (on the right).
  const strip = hint.parentElement!;
  const kids = [...strip.children];
  expect(kids.indexOf(screen.getByText("Демон устарел"))).toBeLessThan(kids.indexOf(hint));
  expect(strip.lastElementChild).toBe(screen.getByRole("button", { name: "Перезапустить" }));
  // A block of its own (the second line), the same muted mono, no inline offset; the strip centres the button.
  const bannerCss = readFileSync(resolve(import.meta.dirname, "../features/connection/DaemonBanner.module.css"), "utf8");
  const rule = (name: string) => bannerCss.match(new RegExp(`\\.${name} \\{([^}]*)\\}`))?.[1] ?? "";
  expect(versions.className).toContain("versions");
  expect(rule("versions")).toMatch(/display: block;/);
  expect(rule("versions")).toMatch(/font-family: var\(--mono\);/);
  expect(rule("versions")).toMatch(/color: var\(--text-3\);/);
  expect(rule("versions")).not.toMatch(/margin-left/);
  expect(rule("banner")).toMatch(/align-items: center;/);
});

test("in English", async () => {
  await mount({ protocolVersion: null });
  cleanup();
  await mount({ protocolVersion: null }, { lng: "en" });
  expect(screen.getByText("The daemon is outdated")).toBeTruthy();
  expect(screen.getByText(`daemon without a protocol version, app ${V}`)).toBeTruthy();
  expect(screen.getByRole("button", { name: "Restart" })).toBeTruthy();
  cleanup();
  await mount({ protocolVersion: V + 1 }, { lng: "en" });
  expect(screen.getByText("The app is outdated")).toBeTruthy();
  expect(screen.getByText(`daemon protocol ${V + 1}, app ${V}`)).toBeTruthy();
});

test("the lost link takes the strip's place; back on the old daemon the strip returns", async () => {
  const d = await mount({ protocolVersion: null });
  await d.drop({});
  expect(screen.getByText("Нет связи с демоном")).toBeTruthy();
  expect(screen.queryByText("Демон устарел")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Повторить" }));
  await settle();
  expect(screen.getByText("Демон устарел")).toBeTruthy();
});

test("a daemon without permission modes (before M4): Bypass shows with no choice", async () => {
  await mount({ protocolVersion: null, permissionRules: null, sessions: [] });
  // The new session form: the mode shows as Bypass, nothing opens a mode menu.
  for (const b of screen.queryAllByRole("button", { name: /^Режим разрешений:/ })) {
    expect(b.getAttribute("aria-label")).toBe("Режим разрешений: Bypass");
    expect(b.getAttribute("aria-haspopup")).toBeNull();
    fireEvent.click(b);
  }
  // (The model list opens by itself on first launch; the mode menu would list «Запрос».)
  expect(screen.queryByText("Запрос")).toBeNull();
  expect(screen.getAllByText("Bypass").length).toBeGreaterThan(0);
  expect(screen.getAllByTitle("Демон не знает режимов: всё без вопросов").length).toBeGreaterThan(0);
});

test("an open session on a daemon without modes: its mode is Bypass, not a menu", async () => {
  await mount({ protocolVersion: null, permissionRules: null, sessions: [session({ permissionMode: "ask" })] });
  await act(async () => openSession("s1"));
  expect(screen.queryByRole("button", { name: "Режим разрешений: Запрос" })).toBeNull();
  const mode = screen.getByTitle("Демон не знает режимов: всё без вопросов");
  expect(mode.textContent).toContain("Bypass");
  expect(mode.getAttribute("aria-haspopup")).toBeNull();
  fireEvent.click(mode);
  expect(screen.queryByRole("menu")).toBeNull();
});
