// IMG-209: ComfyUI's models in «Картинки»: checkpoints and diffusion models by kind, the family of one the agent can use,
// «не используется» for the rest, an empty ComfyUI in words, English, and no block while ComfyUI did not tell them.
import { act, cleanup, render, screen } from "@testing-library/react";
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

const COMFY = "http://127.0.0.1:8000";
const STATE: ImageServersState = {
  installs: [{ id: "comfyui-desktop", kind: "comfyui-desktop", path: "/Applications/Comfy Desktop.app", status: "running", url: COMFY, owned: false }],
  servers: [
    {
      kind: "comfyui",
      url: COMFY,
      port: 8000,
      models: [
        { name: "sd_xl_base_1.0.safetensors", kind: "checkpoint" },
        { name: "flux-2-klein-4b.safetensors", kind: "diffusion_model", family: "Flux 2 Klein 4B" },
        { name: "wan2.2_t2v.safetensors", kind: "diffusion_model", unsupported: "a family Code Gremlin does not build a workflow for yet" },
      ],
    },
  ],
};

async function opened(d: FakeDaemon, state: ImageServersState, lang: "ru" | "en" = "ru") {
  await mount(d, lang);
  const reqOf = (t: Parameters<FakeDaemon["of"]>[0]) => (d.of(t).at(-1) as { reqId: string }).reqId;
  await d.push({ t: "imageGenSettings", reqId: reqOf("imageGen.settings"), settings: { comfyuiPath: null } } as ServerMessage);
  await d.push({ t: "imageServers", reqId: reqOf("imageServers.list"), state } as ServerMessage);
  await settle();
}

const models = () => [...document.querySelectorAll("[data-image-model]")].map((el) => el.textContent);

test("the models of ComfyUI by kind, the family of a usable diffusion model", async () => {
  await opened(new FakeDaemon(), STATE);
  expect(screen.getByRole("heading", { name: "Модели ComfyUI" })).toBeTruthy();
  expect(models()).toEqual([
    "sd_xl_base_1.0.safetensorsчекпойнт",
    "flux-2-klein-4b.safetensorsдиффузионная модель · Flux 2 Klein 4B",
    "wan2.2_t2v.safetensorsдиффузионная модель · агент её пока не использует",
  ]);
  // The daemon's English reason is not shown.
  expect(screen.queryByText(/does not build/)).toBeNull();
});

test("English; an empty ComfyUI in words; no block while ComfyUI did not tell its models", async () => {
  await opened(new FakeDaemon(), STATE, "en");
  expect(screen.getByRole("heading", { name: "ComfyUI models" })).toBeTruthy();
  expect(models()[1]).toBe("flux-2-klein-4b.safetensorsdiffusion model · Flux 2 Klein 4B");
  cleanup();
  await opened(new FakeDaemon(), { ...STATE, servers: [{ ...STATE.servers[0]!, models: [] }] });
  expect(screen.getByText(/В ComfyUI нет моделей для картинок/)).toBeTruthy();
  cleanup();
  const { models: _m, ...bare } = STATE.servers[0]!;
  await opened(new FakeDaemon(), { ...STATE, servers: [bare] });
  expect(screen.queryByRole("heading", { name: "Модели ComfyUI" })).toBeNull();
});
