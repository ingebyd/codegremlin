// IMG-203: «Картинки» of the settings. The found installs with their state (running, starting, stopped), «Запустить»
// through `imageServers.start` with «Запускается…» until the answer, «Остановить» only for a server Code Gremlin
// started, a failed start in words, a server someone else started, a git ComfyUI without its Python, the folder of a
// git ComfyUI saved and cleared through `imageGen.settings` (a refused one in words, one with no ComfyUI flagged), the
// Draw Things hint, English, and a daemon before protocol 50.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { I18nextProvider } from "react-i18next";
import { DaemonProvider } from "@code-gremlin/client/react";
import type { ImageServersState, ServerMessage } from "@code-gremlin/client";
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
  act(() => settingsActions.open("images"));
  await settle();
}

const GIT = "/Users/me/ComfyUI";
const STATE: ImageServersState = {
  installs: [
    { id: "comfyui-desktop", kind: "comfyui-desktop", path: "/Applications/Comfy Desktop.app", status: "stopped", owned: false },
    { id: "drawthings", kind: "drawthings", path: "/Applications/Draw Things.app", status: "running", url: "http://127.0.0.1:7860", owned: false },
    { id: `comfyui-git:${GIT}`, kind: "comfyui-git", path: GIT, python: null, status: "stopped", owned: false },
  ],
  servers: [{ kind: "drawthings", url: "http://127.0.0.1:7860", port: 7860 }],
};
/** ComfyUI on 8188 that no install runs (someone else started it). */
const WITH_FOREIGN: ImageServersState = { ...STATE, servers: [...STATE.servers, { kind: "comfyui", url: "http://127.0.0.1:8188", port: 8188, version: "0.3.40" }] };

const row = (id: string) => document.querySelector(`[data-image-install="${id}"]`) as HTMLElement;
const reqOf = (d: FakeDaemon, t: Parameters<FakeDaemon["of"]>[0]) => (d.of(t).at(-1) as { reqId: string }).reqId;

/** Opens the section and answers its first `imageServers.list`. */
async function opened(d: FakeDaemon, lang: "ru" | "en" = "ru", state: ImageServersState = STATE, comfyuiPath: string | null = null) {
  await mount(d, lang);
  expect(d.of("imageServers.list")).toHaveLength(1);
  expect(d.of("imageGen.settings")).toHaveLength(1);
  await d.push({ t: "imageGenSettings", reqId: reqOf(d, "imageGen.settings"), settings: { comfyuiPath } } as ServerMessage);
  await d.push({ t: "imageServers", reqId: reqOf(d, "imageServers.list"), state } as ServerMessage);
  await settle();
}

test("installs with their state, a server someone else started, the git ComfyUI without Python, the Draw Things hint", async () => {
  const d = new FakeDaemon();
  await opened(d, "ru", WITH_FOREIGN);
  expect(screen.getByRole("heading", { name: "Картинки" })).toBeTruthy();
  expect(within(row("comfyui-desktop")).getByText("ComfyUI Desktop")).toBeTruthy();
  // Another ComfyUI answers: a start would use it, so none is offered.
  expect(within(row("comfyui-desktop")).getByText("Остановлен · агент использует ComfyUI на 127.0.0.1:8188")).toBeTruthy();
  expect(within(row("comfyui-desktop")).queryByRole("button", { name: "Запустить" })).toBeNull();
  // Running, not started by Code Gremlin: no buttons.
  expect(within(row("drawthings")).getByText("Работает · 127.0.0.1:7860 · запущен не Code Gremlin")).toBeTruthy();
  expect(within(row("drawthings")).queryByRole("button")).toBeNull();
  // A git ComfyUI without its own Python cannot start.
  const git = row(`comfyui-git:${GIT}`);
  expect(within(git).getByText(/Нет своего окружения Python/)).toBeTruthy();
  // ComfyUI on 8188 answers, but no install runs it.
  expect(document.querySelector('[data-image-server="http://127.0.0.1:8188"]')?.textContent).toContain("127.0.0.1:8188 · 0.3.40 · запущен не Code Gremlin");
  expect(document.querySelector("[data-images-drawthings]")?.textContent).toContain("API Server");
  expect(row("drawthings").getAttribute("data-status")).toBe("running");
  // Without the other ComfyUI: Start, disabled for the git one without Python.
  await d.push({ t: "imageServers", state: STATE } as ServerMessage);
  expect(within(row("comfyui-desktop")).getByText("Остановлен")).toBeTruthy();
  expect(within(row("comfyui-desktop")).getByRole("button", { name: "Запустить" })).toBeTruthy();
  expect((within(row(`comfyui-git:${GIT}`)).getByRole("button", { name: "Запустить" }) as HTMLButtonElement).disabled).toBe(true);
});

test("Start: «Запускается…» until the answer; then Stop for an own server; a failed start in words", async () => {
  const d = new FakeDaemon();
  await opened(d);
  fireEvent.click(within(row("comfyui-desktop")).getByRole("button", { name: "Запустить" }));
  expect(d.of("imageServers.start").at(-1)).toMatchObject({ id: "comfyui-desktop" });
  await settle();
  expect(within(row("comfyui-desktop")).getByText("Запускается…")).toBeTruthy();
  expect(within(row("comfyui-desktop")).queryByRole("button", { name: "Запустить" })).toBeNull();
  // The daemon's broadcast while it starts, then its answer.
  const starting = structuredClone(STATE);
  starting.installs[0] = { ...starting.installs[0]!, status: "starting", url: "http://127.0.0.1:8000", owned: true };
  await d.push({ t: "imageServers", state: starting } as ServerMessage);
  expect(within(row("comfyui-desktop")).getByText("Запускается… · 127.0.0.1:8000 · запущен Code Gremlin")).toBeTruthy();
  const running = structuredClone(STATE);
  running.installs[0] = { ...running.installs[0]!, status: "running", url: "http://127.0.0.1:8000", owned: true };
  await d.push({ t: "imageServers", reqId: reqOf(d, "imageServers.start"), state: running } as ServerMessage);
  await settle();
  expect(within(row("comfyui-desktop")).getByText("Работает · 127.0.0.1:8000 · запущен Code Gremlin")).toBeTruthy();

  fireEvent.click(within(row("comfyui-desktop")).getByRole("button", { name: "Остановить" }));
  expect(d.of("imageServers.stop").at(-1)).toMatchObject({ id: "comfyui-desktop" });
  await settle();
  expect(within(row("comfyui-desktop")).getByText(/^Останавливаем…/)).toBeTruthy();
  await d.push({ t: "imageServers", reqId: reqOf(d, "imageServers.stop"), state: STATE } as ServerMessage);
  await settle();
  expect(within(row("comfyui-desktop")).getByText("Остановлен")).toBeTruthy();

  fireEvent.click(within(row("comfyui-desktop")).getByRole("button", { name: "Запустить" }));
  await d.push({ t: "error", reqId: reqOf(d, "imageServers.start"), code: "image_server_failed", params: { id: "comfyui-desktop" }, detail: "ComfyUI Desktop did not start" } as ServerMessage);
  await settle();
  expect(within(row("comfyui-desktop")).getByRole("alert").textContent).toBe("Не удалось: ComfyUI Desktop did not start");
  expect(within(row("comfyui-desktop")).getByRole("button", { name: "Запустить" })).toBeTruthy();
});

test("the git ComfyUI folder: saved, refused in words, flagged when it holds no ComfyUI, cleared; «Обновить» asks again", async () => {
  const d = new FakeDaemon();
  await opened(d, "ru", { installs: [], servers: [] });
  expect(document.querySelector("[data-images-empty]")?.textContent).toContain("Не нашли ComfyUI и Draw Things");
  const field = screen.getByLabelText("Папка") as HTMLInputElement;
  fireEvent.change(field, { target: { value: "ComfyUI" } });
  fireEvent.click(screen.getByRole("button", { name: "Сохранить" }));
  expect(d.of("imageGen.settings").at(-1)).toMatchObject({ changes: { comfyuiPath: "ComfyUI" } });
  await d.push({ t: "error", reqId: reqOf(d, "imageGen.settings"), code: "image_gen_settings_invalid", params: { field: "comfyuiPath" } } as ServerMessage);
  await settle();
  expect(screen.getByRole("alert").textContent).toBe("Нужна полная папка, например /Users/you/ComfyUI");

  fireEvent.change(field, { target: { value: "/Users/me/Elsewhere" } });
  expect(screen.queryByRole("alert")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Сохранить" }));
  await d.push({ t: "imageGenSettings", reqId: reqOf(d, "imageGen.settings"), settings: { comfyuiPath: "/Users/me/Elsewhere" } } as ServerMessage);
  await settle();
  // Saved: the servers are asked again; none is a ComfyUI in that folder.
  expect(d.of("imageServers.list")).toHaveLength(2);
  await d.push({ t: "imageServers", reqId: reqOf(d, "imageServers.list"), state: { comfyuiPath: "/Users/me/Elsewhere", installs: [], servers: [] } } as ServerMessage);
  await settle();
  expect(field.value).toBe("/Users/me/Elsewhere");
  expect(document.querySelector("[data-images-not-found]")?.textContent).toBe("В этой папке нет ComfyUI: нужны main.py, server.py и папка comfy");

  fireEvent.click(screen.getByRole("button", { name: "Сбросить" }));
  expect(d.of("imageGen.settings").at(-1)).toMatchObject({ changes: { comfyuiPath: null } });
  await d.push({ t: "imageGenSettings", reqId: reqOf(d, "imageGen.settings"), settings: { comfyuiPath: null } } as ServerMessage);
  await settle();
  expect(field.value).toBe("");
  expect(document.querySelector("[data-images-not-found]")).toBeNull();
  // «Проверяем…» while the list after the clear is on its way.
  expect(screen.getByRole("button", { name: "Проверяем…" })).toBeTruthy();
  await d.push({ t: "imageServers", reqId: reqOf(d, "imageServers.list"), state: { installs: [], servers: [] } } as ServerMessage);
  await settle();
  fireEvent.click(screen.getByRole("button", { name: "Обновить" }));
  expect(d.of("imageServers.list")).toHaveLength(4);
});

test("English; a daemon before protocol 50 gets only a note and is sent nothing", async () => {
  const d = new FakeDaemon();
  await opened(d, "en");
  expect(screen.getByRole("heading", { name: "Images" })).toBeTruthy();
  expect(within(row("comfyui-desktop")).getByRole("button", { name: "Start" })).toBeTruthy();
  expect(within(row("drawthings")).getByText("Running · 127.0.0.1:7860 · not started by Code Gremlin")).toBeTruthy();
  expect(screen.getByRole("heading", { name: "ComfyUI from git" })).toBeTruthy();
  cleanup();

  const old = new FakeDaemon({ protocolVersion: 49 });
  await mount(old);
  expect(screen.getByText("Демон старой версии не умеет показывать серверы картинок: обновите Code Gremlin")).toBeTruthy();
  expect(old.of("imageServers.list")).toHaveLength(0);
  expect(old.of("imageGen.settings")).toHaveLength(0);
});

test("codex round 1: Stop for an own install whose server does not answer; an own server of an unlisted install; no Start when another server of the kind answers; the folder flagged only for its own list", async () => {
  const d = new FakeDaemon();
  const state: ImageServersState = {
    comfyuiPath: null,
    installs: [
      // Opened by Code Gremlin, its HTTP API never answered (the start ran out of time).
      { id: "drawthings", kind: "drawthings", path: "/Applications/Draw Things.app", status: "stopped", owned: true },
      // ComfyUI answers on 8188 (an install no longer listed): a start of this one would use that server.
      { id: "comfyui-desktop", kind: "comfyui-desktop", path: "/Applications/Comfy Desktop.app", status: "stopped", owned: false },
    ],
    servers: [{ kind: "comfyui", url: "http://127.0.0.1:8188", port: 8188, ownedBy: "comfyui-git:/Users/me/Old" }],
  };
  await opened(d, "ru", state, null);
  expect(within(row("drawthings")).queryByRole("button", { name: "Запустить" })).toBeNull();
  fireEvent.click(within(row("drawthings")).getByRole("button", { name: "Остановить" }));
  expect(d.of("imageServers.stop").at(-1)).toMatchObject({ id: "drawthings" });

  expect(within(row("comfyui-desktop")).queryByRole("button", { name: "Запустить" })).toBeNull();
  expect(within(row("comfyui-desktop")).getByText("Остановлен · агент использует ComfyUI на 127.0.0.1:8188")).toBeTruthy();
  const old = document.querySelector('[data-image-server="http://127.0.0.1:8188"]') as HTMLElement;
  expect(old.textContent).toContain("127.0.0.1:8188 · запущен Code Gremlin");
  fireEvent.click(within(old).getByRole("button", { name: "Остановить" }));
  expect(d.of("imageServers.stop").at(-1)).toMatchObject({ id: "comfyui-git:/Users/me/Old" });

  // The folder saved before the list looked for it: no warning until a list made with it says so.
  await d.push({ t: "imageGenSettings", settings: { comfyuiPath: "/Users/me/New" } } as ServerMessage);
  expect(document.querySelector("[data-images-not-found]")).toBeNull();
  await d.push({ t: "imageServers", state: { ...state, comfyuiPath: "/Users/me/New" } } as ServerMessage);
  expect(document.querySelector("[data-images-not-found]")).toBeTruthy();
});

test("codex round 2: Stop while the start waits keeps the stop's mark, the start's late refusal is not shown; an older snapshot does not replace a newer one", async () => {
  const d = new FakeDaemon();
  await opened(d, "ru", { ...STATE, seq: 1 });
  fireEvent.click(within(row("comfyui-desktop")).getByRole("button", { name: "Запустить" }));
  const startReq = reqOf(d, "imageServers.start");
  const starting = structuredClone(STATE);
  starting.installs[0] = { ...starting.installs[0]!, status: "starting", owned: true };
  await d.push({ t: "imageServers", state: { ...starting, seq: 2 } } as ServerMessage);
  fireEvent.click(within(row("comfyui-desktop")).getByRole("button", { name: "Остановить" }));
  await settle();
  // The start ends refused (its process was stopped): the stop is still under way, no error.
  await d.push({ t: "error", reqId: startReq, code: "image_server_failed", params: { id: "comfyui-desktop" }, detail: "ComfyUI Desktop exited before its server answered" } as ServerMessage);
  await settle();
  expect(within(row("comfyui-desktop")).queryByRole("alert")).toBeNull();
  expect(within(row("comfyui-desktop")).getByText(/^Останавливаем…/)).toBeTruthy();
  await d.push({ t: "imageServers", reqId: reqOf(d, "imageServers.stop"), state: { ...STATE, seq: 4 } } as ServerMessage);
  await settle();
  expect(within(row("comfyui-desktop")).getByText("Остановлен")).toBeTruthy();
  // A snapshot begun earlier (seq 3) arrives last: the row stays stopped.
  await d.push({ t: "imageServers", state: { ...starting, seq: 3 } } as ServerMessage);
  expect(within(row("comfyui-desktop")).getByText("Остановлен")).toBeTruthy();
});
