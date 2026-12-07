// REL-210: the heading of «Модели ComfyUI» counts every ComfyUI found, not only the ones that told their models: with
// two running and one list read, it says whose files these are.
import { cleanup, render } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { afterEach, expect, test } from "vitest";
import type { ImageServersState } from "@code-gremlin/client";
import { createI18n } from "@/i18n";
import { ImagesView } from "./ImagesView";

afterEach(cleanup);

const view = (servers: ImageServersState) =>
  render(
    <I18nextProvider i18n={createI18n("ru")}>
      <ImagesView settings={{ comfyuiPath: null }} servers={servers} onRefresh={() => {}} onStart={() => {}} onStop={() => {}} onSaveFolder={() => true} />
    </I18nextProvider>,
  );

const klein = { name: "flux-2-klein-4b.safetensors", kind: "diffusion_model" as const, family: "Flux 2 Klein 4B" };

test("two ComfyUI, one list: the heading names its address", () => {
  const { container, getByText } = view({
    installs: [],
    servers: [
      { kind: "comfyui", url: "http://127.0.0.1:8000", port: 8000, models: [klein] },
      { kind: "comfyui", url: "http://127.0.0.1:8188", port: 8188 },
    ],
  });
  expect(getByText("Модели ComfyUI на 127.0.0.1:8000")).toBeTruthy();
  expect(container.querySelectorAll("[data-comfy-models]")).toHaveLength(1);
});

test("one ComfyUI next to Draw Things: the plain heading", () => {
  const { getByText, queryByText } = view({
    installs: [],
    servers: [
      { kind: "comfyui", url: "http://127.0.0.1:8188", port: 8188, models: [klein] },
      { kind: "drawthings", url: "http://127.0.0.1:7860", port: 7860 },
    ],
  });
  expect(getByText("Модели ComfyUI")).toBeTruthy();
  expect(queryByText(/Модели ComfyUI на/)).toBeNull();
});
