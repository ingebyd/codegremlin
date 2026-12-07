// IMG-202: text to image on the fake ComfyUI and Draw Things (`testing/fake-image-server.ts`): the built-in workflow, the
// wait for the result, the image fetched; Draw Things' keys; errors, timeouts and aborts.
import { afterEach, describe, expect, test } from "bun:test";
import { fakePng, startFakeImageServer } from "../testing/fake-image-server.ts";
import { comfyModelList } from "./split.ts";
import { comfyuiGenerate, comfyuiWorkflow, defaultSteps, drawThingsGenerate, hasTargetedInterrupt, ImageGenerateError, pickModel, pngSize, sniffImage } from "./generate.ts";

const stops: (() => unknown)[] = [];
afterEach(async () => {
  for (const s of stops.splice(0)) await s();
});

function server(kind: "comfyui" | "drawthings", init: { checkpoints?: string[] } = {}) {
  const s = startFakeImageServer(kind, init);
  stops.push(s.stop);
  return s;
}

describe("ComfyUI", () => {
  test("posts the built-in workflow with the checkpoint, waits for the history and fetches the image", async () => {
    const s = server("comfyui");
    s.state.generateMs = 150;
    const img = await comfyuiGenerate(s.url, { prompt: "a red fox", negative: "blurry", width: 1000, height: 768, seed: 42, model: "sd_xl" }, { pollMs: 20 });
    expect(img.mimeType).toBe("image/png");
    // Sizes are multiples of 8 for the latent.
    expect([img.width, img.height]).toEqual([1000, 768]);
    expect(img).toMatchObject({ seed: 42, steps: 20, model: "sd_xl_base_1.0.safetensors" });
    const posted = s.state.log.find((l) => l.path === "/prompt")!.body as { prompt: ReturnType<typeof comfyuiWorkflow>; client_id: string };
    // The prompt's id is the daemon's own, sent with it (a stop during the request can cancel it).
    expect((posted as unknown as { prompt_id: string }).prompt_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(posted.prompt["4"]).toEqual({ class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: "sd_xl_base_1.0.safetensors" } });
    expect(posted.prompt["6"]!.inputs.text).toBe("a red fox");
    expect(posted.prompt["7"]!.inputs.text).toBe("blurry");
    expect(posted.prompt["3"]!.inputs).toMatchObject({ seed: 42, steps: 20, cfg: 7, model: ["4", 0], positive: ["6", 0], negative: ["7", 0], latent_image: ["5", 0] });
    expect(posted.prompt["9"]!.class_type).toBe("SaveImage");
    // It asked the history more than once while the image was not ready.
    expect(s.state.log.filter((l) => l.path.startsWith("/history/")).length).toBeGreaterThan(1);
    expect(s.state.log.some((l) => l.path === "/view")).toBe(true);
  });

  test("the first checkpoint by default; a distilled model gets few steps and low guidance", async () => {
    const s = server("comfyui", { checkpoints: ["flux1-schnell.safetensors", "sd15.ckpt"] });
    const img = await comfyuiGenerate(s.url, { prompt: "x", width: 512, height: 512, seed: 1 }, { pollMs: 10 });
    expect(img.model).toBe("flux1-schnell.safetensors");
    expect(img.steps).toBe(4);
    const posted = s.state.log.find((l) => l.path === "/prompt")!.body as { prompt: ReturnType<typeof comfyuiWorkflow> };
    expect(posted.prompt["3"]!.inputs.cfg).toBe(1);
  });

  test("no checkpoints, an unknown checkpoint, an execution error: clear errors", async () => {
    const empty = server("comfyui", { checkpoints: [] });
    await expect(comfyuiGenerate(empty.url, { prompt: "x", width: 512, height: 512, seed: 1 })).rejects.toThrow(/no image models.*does not download models/);
    const s = server("comfyui");
    await expect(comfyuiGenerate(s.url, { prompt: "x", width: 512, height: 512, seed: 1, model: "nope" })).rejects.toThrow(/no model "nope".*sd_xl_base_1.0.safetensors \(checkpoint\)/);
    s.state.failWith = "MPS backend out of memory";
    await expect(comfyuiGenerate(s.url, { prompt: "x", width: 512, height: 512, seed: 1 }, { pollMs: 10 })).rejects.toThrow("ComfyUI failed: KSampler: MPS backend out of memory");
  });

  test("a timeout and an abort drop the prompt from ComfyUI's queue and stop it", async () => {
    const s = server("comfyui");
    s.state.generateMs = 60_000;
    await expect(comfyuiGenerate(s.url, { prompt: "x", width: 512, height: 512, seed: 1 }, { pollMs: 10, timeoutMs: 200 })).rejects.toThrow("not ready within 0 s");
    expect(s.state.log.some((l) => l.path === "/interrupt")).toBe(true);
    expect(s.state.log.find((l) => l.path === "/queue")?.body).toEqual({ delete: [[...s.state.prompts.keys()][0]] });
    const ctl = new AbortController();
    const run = comfyuiGenerate(s.url, { prompt: "x", width: 512, height: 512, seed: 1 }, { pollMs: 10, signal: ctl.signal });
    setTimeout(() => ctl.abort(), 100);
    await expect(run).rejects.toThrow("aborted");
    expect([...s.state.prompts.values()].every((p) => p.cancelled)).toBe(true);
  });

  test("a prompt still waiting behind another is dropped, never interrupted (an old ComfyUI would stop the other)", async () => {
    const s = server("comfyui");
    s.state.generateMs = 60_000;
    s.state.queued = true;
    await expect(comfyuiGenerate(s.url, { prompt: "x", width: 512, height: 512, seed: 1 }, { pollMs: 10, timeoutMs: 150 })).rejects.toThrow("not ready");
    expect(s.state.log.some((l) => l.path === "/queue" && l.method === "POST")).toBe(true);
    expect(s.state.log.some((l) => l.path === "/interrupt")).toBe(false);
  });

  test("REL-205: a running prompt on a ComfyUI older than 0.3.57, or one without a version, is dropped but never interrupted", async () => {
    for (const version of ["0.3.56", null]) {
      const s = server("comfyui");
      s.state.version = version;
      s.state.generateMs = 60_000;
      await expect(comfyuiGenerate(s.url, { prompt: "x", width: 512, height: 512, seed: 1 }, { pollMs: 10, timeoutMs: 150 })).rejects.toThrow("not ready");
      expect(s.state.log.some((l) => l.path === "/queue" && l.method === "POST")).toBe(true);
      expect(s.state.log.some((l) => l.path === "/interrupt")).toBe(false);
    }
  });

  test("REL-205: targeted interrupt from ComfyUI 0.3.57 on", () => {
    expect(["0.3.57", "0.3.99", "0.4.0", "v1.0.0-rc1", "0.10.2"].map(hasTargetedInterrupt)).toEqual([true, true, true, true, true]);
    expect(["0.3.56", "0.2.99", "", "dev", undefined, 3, "0.3.57-rc1", "0.3.57.dev0"].map(hasTargetedInterrupt)).toEqual([false, false, false, false, false, false, false, false]);
  });

  test("a server that does not answer", async () => {
    const s = server("comfyui");
    s.stop();
    await expect(comfyuiGenerate(s.url, { prompt: "x", width: 512, height: 512, seed: 1 })).rejects.toThrow(/does not answer/);
  });
});

describe("Draw Things", () => {
  test("txt2img with the keys it knows only; sizes in multiples of 64", async () => {
    const s = server("drawthings");
    const img = await drawThingsGenerate(s.url, { prompt: "a cat", width: 1000, height: 700, seed: 7, steps: 8 });
    // No model asked: the app's current one, as its options say.
    expect(img).toMatchObject({ mimeType: "image/png", width: 1024, height: 704, seed: 7, steps: 8, model: "sd_xl_base_1.0.safetensors" });
    expect(s.state.log.find((l) => l.path === "/sdapi/v1/txt2img")!.body).toEqual({ prompt: "a cat", negative_prompt: "", width: 1024, height: 704, steps: 8, seed: 7, batch_count: 1, batch_size: 1 });
    const withModel = await drawThingsGenerate(s.url, { prompt: "a cat", width: 512, height: 512, seed: 7, model: "sd_v1.5_f16.ckpt" });
    expect(withModel.model).toBe("sd_v1.5_f16.ckpt");
  });

  test("without steps, the steps suit the app's current model (few for a distilled one)", async () => {
    const s = server("drawthings", { checkpoints: ["flux_1_schnell_q5p.ckpt"] });
    const img = await drawThingsGenerate(s.url, { prompt: "x", width: 512, height: 512, seed: 1 });
    expect(img).toMatchObject({ steps: 4, model: "flux_1_schnell_q5p.ckpt" });
  });

  test("a redirect is not followed: the prompt goes nowhere else", async () => {
    const other = server("drawthings");
    const s = server("drawthings");
    s.state.redirectTo = `${other.url}/sdapi/v1/txt2img`;
    await expect(drawThingsGenerate(s.url, { prompt: "secret", width: 512, height: 512, seed: 1, steps: 2 })).rejects.toThrow(/does not answer/);
    const c = server("comfyui");
    c.state.redirectTo = `${other.url}/x`;
    await expect(comfyuiGenerate(c.url, { prompt: "secret", width: 512, height: 512, seed: 1 })).rejects.toThrow(/does not answer/);
    expect(other.state.log.some((l) => l.method === "POST")).toBe(false);
  });

  test("its error answer, and a timeout", async () => {
    const s = server("drawthings");
    s.state.failWith = "Model not found";
    await expect(drawThingsGenerate(s.url, { prompt: "x", width: 512, height: 512, seed: 1 })).rejects.toThrow("Draw Things refused: Model not found");
    s.state.failWith = undefined;
    s.state.generateMs = 800;
    await expect(drawThingsGenerate(s.url, { prompt: "x", width: 512, height: 512, seed: 1 }, { timeoutMs: 100 })).rejects.toBeInstanceOf(ImageGenerateError);
  });
});

describe("helpers", () => {
  test("image type and PNG size", () => {
    const png = fakePng(640, 480);
    expect(sniffImage(png)).toBe("image/png");
    expect(pngSize(png)).toEqual({ width: 640, height: 480 });
    expect(sniffImage(Buffer.from("<html>"))).toBeUndefined();
  });

  test("model choice and default steps", () => {
    const pick = (ckpts: string[], model: string | undefined, unets: string[] = []) => pickModel(comfyModelList(ckpts, unets), model).name;
    expect(pick(["a.safetensors", "B.ckpt"], "b.ckpt")).toBe("B.ckpt");
    expect(pick(["sdxl-turbo.safetensors", "sd15.ckpt"], "turbo")).toBe("sdxl-turbo.safetensors");
    expect(() => pick(["sd-a", "sd-b"], "sd")).toThrow(/several match/);
    // Checkpoints come first by default; without any, the first diffusion model Code Gremlin can use.
    expect(pick(["sd15.ckpt"], undefined, ["flux-2-klein-4b.safetensors"])).toBe("sd15.ckpt");
    expect(pick([], undefined, ["wan2.2_t2v.safetensors", "flux-2-klein-4b.safetensors"])).toBe("flux-2-klein-4b.safetensors");
    expect(pick(["sd15.ckpt"], "klein", ["flux-2-klein-4b.safetensors"])).toBe("flux-2-klein-4b.safetensors");
    expect(() => pick([], undefined, ["wan2.2_t2v.safetensors"])).toThrow(/no checkpoints and no diffusion model Code Gremlin can use: wan2.2_t2v.safetensors \(diffusion model, not usable/);
    expect(() => pick([], undefined, ["trellis_2_int8_convrot.safetensors"])).toThrow(/has no image models.*does not download models/);
    expect(defaultSteps("sdxl-turbo")).toBe(4);
    expect(defaultSteps(undefined)).toBe(20);
  });
});
