// CONN-141 in the window: the dot next to a model under the composer shows whether the server has it in memory
// (green), answers without it (yellow), is loading it (yellow, pulsing; the server's own load or one the daemon
// started), or does not answer (red); its tooltip says which, in Russian and English. A server that does not say
// (Ollama, cloud) keeps the green dot without a tooltip.
import { act, cleanup, render } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ReactNode } from "react";
import { I18nextProvider } from "react-i18next";
import type { ModelInfo } from "@code-gremlin/client";
import { DaemonProvider } from "@code-gremlin/client/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ConnectedMainWindow } from "@/app/MainWindow";
import { openSession, useOpenSessionStore } from "@/app/openSession";
import { useDaemonStatusStore } from "@/app/daemonStatus";
import { FakeDaemon, session, settle } from "@/features/composer/fakeDaemon.test-util";
import { NewSessionChat, resetFirstLaunchMenu } from "@/features/composer/NewSessionChat";
import { useNewSessionDraft } from "@/features/composer/draft";
import { useModelChange } from "@/features/model-change/store";
import { useSettingsStore } from "@/features/settings/settingsStore";
import { CONNECTIONS, MODELS as SCANS } from "@/stand/screens/settings";
import { createI18n } from "@/i18n";
import type { AgentApi, DaemonStatus } from "../../../../shared/api";
import { modelDotState } from "./ModelDot";

const READY: DaemonStatus = { state: "ready", connection: { url: "ws://127.0.0.1:47011", port: 47011, token: "t", owned: true, pid: 1 } };
const LOCAL = CONNECTIONS[0]!;
const MODEL = "qwen3.8-27b-instruct-q5";

beforeEach(() => {
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1441 });
  window.agent = {
    daemon: async () => READY,
    restartDaemon: async () => READY,
    rediscoverDaemon: async () => READY,
    homeDir: "/Users/me",
    appVersion: "0.1.0",
    reveal: () => {},
    prefs: { load: async () => ({}), save: () => {} },
    pickFolder: vi.fn(async () => null),
    onNotificationClick: () => () => {},
    systemLanguages: ["ru-RU"],
    onSystemLanguages: () => () => {},
  } as unknown as AgentApi;
  useOpenSessionStore.setState({ openSessionId: null });
  useSettingsStore.setState({ open: false, section: "connections", profile: null });
  useNewSessionDraft.setState({ text: "", creating: false, error: null, errorCwd: null });
  useModelChange.setState({ errors: new Map(), openRequests: new Map(), changing: new Set() });
  resetFirstLaunchMenu();
});
afterEach(() => {
  cleanup();
  delete window.agent;
});

function mount(d: FakeDaemon, children: ReactNode, lang: "ru" | "en" = "ru") {
  useDaemonStatusStore.setState({ status: READY, busy: false, restartFailure: null });
  return render(
    <I18nextProvider i18n={createI18n(lang)}>
      <DaemonProvider client={d.client}>{children}</DaemonProvider>
    </I18nextProvider>,
  );
}

/** The llama.app scan with the session's model changed by `over`. */
async function scan(d: FakeDaemon, over: Partial<ModelInfo> & { online?: boolean } = {}) {
  const { online = true, ...model } = over;
  const base = SCANS[LOCAL.id]!;
  await d.push({
    t: "connectionModels",
    ...base,
    online,
    reachable: online,
    models: online ? base.models.map((m) => (m.id === MODEL ? { ...m, ...model } : m)) : [],
  });
  await settle();
}

async function openOn(lang: "ru" | "en" = "ru") {
  const d = new FakeDaemon({ sessions: [session({ model: { connectionId: "local", modelId: MODEL } })] });
  mount(d, <ConnectedMainWindow />, lang);
  await settle();
  await act(async () => openSession("s1"));
  await settle();
  await d.push({ t: "connections", connections: [LOCAL], defaultConnectionId: LOCAL.id });
  return d;
}

const dot = () => {
  const all = document.querySelectorAll<HTMLElement>("[data-model-dot]");
  expect(all).toHaveLength(1);
  return all[0]!;
};
const shows = (state: string, tip: string | null) => {
  expect(dot().dataset.modelDot).toBe(state);
  expect(dot().getAttribute("title")).toBe(tip);
};

describe("the model dot of an open session (CONN-141)", () => {
  test("loaded, unloaded by the server, loading, loaded again, server down: colors and tooltips", async () => {
    const d = await openOn();
    await scan(d, { loaded: true });
    shows("loaded", "Модель загружена");
    expect(dot().className).not.toMatch(/notLoaded|loading|offline/);

    // The server unloaded the model after idle: the next scan says so, nothing else happens.
    await scan(d, { loaded: false });
    shows("notLoaded", "Модель не загружена, загрузится при первом сообщении");
    expect(dot().className).toContain("notLoaded");

    // The server loads it (llama.app `loading`).
    await scan(d, { loaded: false, loading: true });
    shows("loading", "Модель загружается…");
    expect(dot().className).toContain("loading");

    await scan(d, { loaded: true });
    shows("loaded", "Модель загружена");

    await scan(d, { online: false });
    shows("offline", "Сервер недоступен");
    expect(dot().className).toContain("offline");
  });

  test("a load the daemon started (CONN-120, CONN-140) pulses until it is done", async () => {
    const d = await openOn();
    await scan(d, { loaded: false });
    await d.push({ t: "modelLoad", connectionId: "local", modelId: MODEL, status: "loading", since: Date.now(), untilReply: true });
    await settle();
    shows("loading", "Модель загружается…");
    await scan(d, { loaded: true });
    // Still loading by the daemon's word: the reply has not come yet.
    shows("loading", "Модель загружается…");
    await d.push({ t: "modelLoad", connectionId: "local", modelId: MODEL, status: "done" });
    await settle();
    shows("loaded", "Модель загружена");
  });

  test("a model the server cannot run until it is loaded (LM Studio, just-in-time loading off) is still yellow", async () => {
    const d = await openOn();
    await scan(d, { loaded: true });
    shows("loaded", "Модель загружена");
    await scan(d, { loaded: false, servable: false });
    shows("notLoaded", "Модель не загружена, загрузится при первом сообщении");
  });

  test("a server that does not say keeps the green dot without a tooltip", async () => {
    const d = await openOn();
    await scan(d, { loaded: undefined });
    shows("online", null);
  });

  test("tooltips in English", async () => {
    const d = await openOn("en");
    await scan(d, { loaded: true });
    shows("loaded", "Model loaded");
    await scan(d, { loaded: false });
    shows("notLoaded", "Model not loaded, it loads with the first message");
    await scan(d, { loaded: false, loading: true });
    shows("loading", "Model loading…");
    await scan(d, { online: false });
    shows("offline", "Server unavailable");
  });
});

describe("the model dot of the new session form (CONN-141)", () => {
  test("the picked model's dot follows its state", async () => {
    const d = new FakeDaemon({ sessions: [session({ model: { connectionId: "local", modelId: MODEL } })] });
    mount(d, <NewSessionChat chat onCreated={() => {}} />);
    await settle();
    await d.push({ t: "connections", connections: [LOCAL], defaultConnectionId: LOCAL.id });
    await scan(d, { loaded: true });
    // The form starts on the last used model.
    const dots = () => [...document.querySelectorAll<HTMLElement>("[data-model-dot]")].map((x) => x.dataset.modelDot);
    expect(dots().length).toBeGreaterThan(0);
    expect(new Set(dots())).toEqual(new Set(["loaded"]));
    await scan(d, { loaded: false });
    expect(new Set(dots())).toEqual(new Set(["notLoaded"]));
  });
});

describe("modelDotState and its styles", () => {
  test("states by connection and flags", () => {
    expect(modelDotState(false, { loaded: true })).toBe("offline");
    expect(modelDotState(true, { loaded: true, loading: true })).toBe("loading");
    expect(modelDotState(true, { loaded: true })).toBe("loaded");
    expect(modelDotState(true, { loaded: false })).toBe("notLoaded");
    expect(modelDotState(true, {})).toBe("online");
    expect(modelDotState(true, undefined)).toBe("online");
  });

  test("the pulse stops with «Reduce motion»; colors come from theme tokens", () => {
    const css = readFileSync(join(import.meta.dirname, "ModelDot.module.css"), "utf8");
    expect(css).toMatch(/\.loading \{\s*animation: model-dot-pulse/);
    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\) \{\s*\.loading \{\s*animation: none;/);
    expect(css).toMatch(/\.notLoaded,\s*\.loading \{\s*background: var\(--st-waiting\);/);
    expect(css).toMatch(/\.offline \{\s*background: var\(--st-error\);/);
  });
});
