// IMG-209: split ComfyUI models. The fake ComfyUI is set up like the user's ComfyUI Desktop: no checkpoints, Flux 2
// Klein 4B and two 3D models in diffusion_models, the Qwen3 4B text encoder, the Flux 2 VAE and TRELLIS VAEs.
import { afterEach, describe, expect, test } from "bun:test";
import { startFakeImageServer } from "../testing/fake-image-server.ts";
import { comfyuiGenerate } from "./generate.ts";
import { comfyuiDiffusionModels, comfyuiTextEncodersAndVaes } from "./probe.ts";
import { comfyModelList, comfyuiModelList, is3dModel, isImageConditionedModel, modelLine, pickPart, splitFamily, splitWorkflow, type ComfyWorkflow, type SplitFamily } from "./split.ts";

const USER = {
  checkpoints: [] as string[],
  diffusionModels: ["flux-2-klein-4b.safetensors", "pixal3d_int8_convrot.safetensors", "trellis_2_int8_convrot.safetensors"],
  textEncoders: ["qwen_3_4b.safetensors"],
  vaes: ["flux2-vae.safetensors", "trellis_2_shape_dec_int8_convrot.safetensors", "trellis_2_tex_dec_int8_convrot.safetensors"],
};

const stops: (() => unknown)[] = [];
afterEach(async () => {
  for (const s of stops.splice(0)) await s();
});

function server(init: Partial<typeof USER> & { clipTypes?: string[]; comboForm?: boolean; failNode?: string; brokenNode?: string } = {}) {
  const s = startFakeImageServer("comfyui", { ...USER, ...init });
  stops.push(s.stop);
  return s;
}

const family = (name: string): SplitFamily => {
  const f = splitFamily(name);
  if (!("family" in f)) throw new Error(f.unsupported);
  return f.family;
};

describe("families", () => {
  test("Flux 2 Klein by file name: size, distilled or base; 3D models apart; the rest refused with a reason", () => {
    expect(family("flux-2-klein-4b.safetensors")).toMatchObject({ label: "Flux 2 Klein 4B", clipType: "flux2", distilled: true, steps: 4, cfg: 1 });
    expect(family("flux-2-klein-base-4b-fp8.safetensors")).toMatchObject({ label: "Flux 2 Klein 4B Base", distilled: false, steps: 20, cfg: 5 });
    expect(family("flux-2-klein-9b-fp8.safetensors")).toMatchObject({ label: "Flux 2 Klein 9B", distilled: true });
    expect(family("Flux2/FLUX.2-klein-4B.safetensors").label).toBe("Flux 2 Klein 4B");
    expect(splitFamily("flux-2-klein.safetensors")).toEqual({ unsupported: expect.stringContaining("without 4B or 9B") });
    expect(splitFamily("flux-2-klein-14b.safetensors")).toEqual({ unsupported: expect.stringContaining("without 4B or 9B") });
    expect(splitFamily("flux2_dev_fp8mixed.safetensors")).toEqual({ unsupported: expect.stringContaining("Flux 2 other than Klein") });
    for (const other of ["flux1-dev.safetensors", "wan2.2_t2v_14B.safetensors", "qwen_image_fp8.safetensors", "hidream_i1_dev.safetensors"]) {
      expect(splitFamily(other)).toEqual({ unsupported: expect.stringContaining("only Flux 2 Klein 4B and 9B") });
    }
    for (const m of ["pixal3d_int8_convrot.safetensors", "trellis_2_int8_convrot.safetensors", "hunyuan3d-dit-v2.safetensors"]) expect(is3dModel(m)).toBe(true);
    // A 3D image style is not a 3D model (codex round 2).
    for (const m of ["flux-2-klein-4b.safetensors", "sd3.5_large.safetensors", "3D_Animation_Diffusion.ckpt"]) expect(is3dModel(m)).toBe(false);
    // A dot as a separator, not as a decimal point (codex round 2).
    expect(family("FLUX.2.klein.4B.safetensors").label).toBe("Flux 2 Klein 4B");
    expect(splitFamily("flux-2-klein-1.4b.safetensors")).toEqual({ unsupported: expect.stringContaining("without 4B or 9B") });
  });

  test("REL-210: IDOL, Stable Zero123, TripoSplat and image-conditioned models (SVD, SAM, SDPose, Lotus, RT-DETR, RMBG) are not image models", () => {
    // Names from Comfy-Org/workflow_templates (2026-12-07) and Stable Zero123's own.
    for (const m of ["idol_fp16.safetensors", "idol.safetensors", "stable_zero123.ckpt", "zero123-xl.ckpt", "triposplat_fp16.safetensors", "hunyuan_3d_v2.1.safetensors"]) expect(is3dModel(m)).toBe(true);
    // "idol" in a style or character model is not IDOL.
    for (const m of ["kpop_idol_xl.safetensors", "idol_xl_v2.safetensors", "idolMix.safetensors"]) expect(is3dModel(m)).toBe(false);
    for (const m of ["svd_xt.safetensors", "svd.safetensors", "sam3.1_multiplex_fp16.safetensors", "sam_vit_h_4b8939.pth", "sam_hq_vit_h.pth", "lotus-normal-d-v1-1.safetensors", "sdpose_wholebody_fp16.safetensors", "lotus-depth-d-v1-1.safetensors", "rt_detr_v4-x-hgnet_fp16.safetensors", "rmbg3_int8_convrot.safetensors", "birefnet.safetensors"]) {
      expect(isImageConditionedModel(m)).toBe(true);
    }
    for (const m of ["sd_xl_base_1.0.safetensors", "samaritan_xl.safetensors", "lotus_flowers_xl.safetensors", "flux-2-klein-4b.safetensors", "svdxl_style.safetensors"]) expect(isImageConditionedModel(m)).toBe(false);
    const list = comfyModelList(
      ["stable_zero123.ckpt", "svd_xt.safetensors", "sam3.1_multiplex_fp16.safetensors", "sd15.ckpt"],
      ["idol_fp16.safetensors", "triposplat_fp16.safetensors", "lotus-depth-d-v1-1.safetensors", "flux-2-klein-4b.safetensors"],
    );
    expect(list.map((m) => m.name)).toEqual(["sd15.ckpt", "flux-2-klein-4b.safetensors"]);
    expect(splitFamily("idol_fp16.safetensors")).toEqual({ unsupported: "a 3D model, not an image model" });
    expect(splitFamily("lotus-depth-d-v1-1.safetensors")).toEqual({ unsupported: "a model that takes an image, not a text-to-image model" });
  });

  test("3D checkpoints are left out too", () => {
    expect(comfyModelList(["hunyuan3d-dit-v2_fp16.safetensors", "sd15.ckpt"], []).map((m) => m.name)).toEqual(["sd15.ckpt"]);
  });

  test("the list: checkpoints first, diffusion models marked, 3D models left out", () => {
    const list = comfyModelList(["sd15.ckpt"], [...USER.diffusionModels, "wan2.2_t2v.safetensors"]);
    expect(list).toEqual([
      { name: "sd15.ckpt", kind: "checkpoint" },
      { name: "flux-2-klein-4b.safetensors", kind: "diffusion_model", family: "Flux 2 Klein 4B" },
      { name: "wan2.2_t2v.safetensors", kind: "diffusion_model", unsupported: expect.any(String) },
    ]);
    expect(list.map(modelLine)).toEqual(["sd15.ckpt (checkpoint)", "flux-2-klein-4b.safetensors (diffusion model, Flux 2 Klein 4B)", expect.stringMatching(/^wan2.2_t2v.safetensors \(diffusion model, not usable: /)]);
  });

  test("parts: the official file first, another that fits next, never one of another family", () => {
    const klein4 = family("flux-2-klein-4b.safetensors");
    expect(pickPart(["qwen_3_4b_fp4.safetensors", "qwen_3_4b.safetensors"], klein4.textEncoder, klein4.label, "text encoder")).toBe("qwen_3_4b.safetensors");
    expect(pickPart(["t5xxl.safetensors", "qwen3-4b-fp8.safetensors"], klein4.textEncoder, klein4.label, "text encoder")).toBe("qwen3-4b-fp8.safetensors");
    // The 8B encoder (Klein 9B's), a Qwen3-VL or Qwen2.5 one does not fit Klein 4B.
    expect(() => pickPart(["qwen_3_8b_fp8mixed.safetensors", "qwen3-vl-4b.safetensors", "qwen_2.5_vl_7b.safetensors"], klein4.textEncoder, klein4.label, "text encoder")).toThrow(
      "Flux 2 Klein 4B needs a text encoder that ComfyUI does not have: put qwen_3_4b.safetensors into ComfyUI's models/text_encoders folder (from huggingface.co/Comfy-Org/flux2-klein (split_files/text_encoders)) and restart ComfyUI or refresh its model list. Code Gremlin does not download models.",
    );
    expect(pickPart(USER.vaes.slice().reverse(), klein4.vae, klein4.label, "VAE")).toBe("flux2-vae.safetensors");
    expect(pickPart(["ae.safetensors", "full_encoder_small_decoder.safetensors"], klein4.vae, klein4.label, "VAE")).toBe("full_encoder_small_decoder.safetensors");
    expect(() => pickPart(["ae.safetensors", ...USER.vaes.slice(1)], klein4.vae, klein4.label, "VAE")).toThrow(/needs a VAE.*put flux2-vae.safetensors into ComfyUI's models\/vae folder/);
    // The tiny Flux 2 autoencoder ComfyUI lists as `taef2`, only when no full VAE fits.
    expect(pickPart(["ae.safetensors", "taef2", "pixel_space"], klein4.vae, klein4.label, "VAE")).toBe("taef2");
    expect(pickPart(["taef2", "flux2-vae.safetensors"], klein4.vae, klein4.label, "VAE")).toBe("flux2-vae.safetensors");
    const klein9 = family("flux-2-klein-9b.safetensors");
    expect(pickPart(["qwen_3_4b.safetensors", "qwen_3_8b_fp8mixed.safetensors"], klein9.textEncoder, klein9.label, "text encoder")).toBe("qwen_3_8b_fp8mixed.safetensors");
  });
});

describe("ComfyUI lists", () => {
  test("diffusion models, text encoders, CLIPLoader types and VAEs, in the old and the new node API form", async () => {
    for (const comboForm of [false, true]) {
      const s = server({ comboForm });
      expect(await comfyuiDiffusionModels(s.url)).toEqual(USER.diffusionModels);
      const parts = await comfyuiTextEncodersAndVaes(s.url);
      expect(parts.textEncoders).toEqual(USER.textEncoders);
      expect(parts.clipTypes).toContain("flux2");
      expect(parts.vaes).toEqual([...USER.vaes, "pixel_space"]);
    }
  });
});

describe("Flux 2 Klein workflow", () => {
  test("distilled: node by node as the official template", () => {
    const wf = splitWorkflow(family("flux-2-klein-4b.safetensors"), { prompt: "a fox", negative: "blur", seed: 7, model: "flux-2-klein-4b.safetensors", steps: 4, width: 1024, height: 768 }, { textEncoder: "qwen_3_4b.safetensors", vae: "flux2-vae.safetensors" });
    expect(wf).toEqual({
      "1": { class_type: "UNETLoader", inputs: { unet_name: "flux-2-klein-4b.safetensors", weight_dtype: "default" } },
      "2": { class_type: "CLIPLoader", inputs: { clip_name: "qwen_3_4b.safetensors", type: "flux2", device: "default" } },
      "3": { class_type: "VAELoader", inputs: { vae_name: "flux2-vae.safetensors" } },
      "4": { class_type: "CLIPTextEncode", inputs: { text: "a fox", clip: ["2", 0] } },
      "5": { class_type: "ConditioningZeroOut", inputs: { conditioning: ["4", 0] } },
      "6": { class_type: "CFGGuider", inputs: { model: ["1", 0], positive: ["4", 0], negative: ["5", 0], cfg: 1 } },
      "7": { class_type: "EmptyFlux2LatentImage", inputs: { width: 1024, height: 768, batch_size: 1 } },
      "8": { class_type: "Flux2Scheduler", inputs: { steps: 4, width: 1024, height: 768 } },
      "10": { class_type: "KSamplerSelect", inputs: { sampler_name: "euler" } },
      "11": { class_type: "RandomNoise", inputs: { noise_seed: 7 } },
      "12": { class_type: "SamplerCustomAdvanced", inputs: { noise: ["11", 0], guider: ["6", 0], sampler: ["10", 0], sigmas: ["8", 0], latent_image: ["7", 0] } },
      "13": { class_type: "VAEDecode", inputs: { samples: ["12", 0], vae: ["3", 0] } },
      "9": { class_type: "SaveImage", inputs: { images: ["13", 0], filename_prefix: "CodeGremlin" } },
    });
  });

  test("base: a negative prompt of its own and cfg 5", () => {
    const wf = splitWorkflow(family("flux-2-klein-base-4b.safetensors"), { prompt: "a fox", negative: "blur", seed: 7, model: "flux-2-klein-base-4b.safetensors", steps: 20, width: 1024, height: 1024 }, { textEncoder: "qwen_3_4b.safetensors", vae: "flux2-vae.safetensors" });
    expect(wf["5"]).toEqual({ class_type: "CLIPTextEncode", inputs: { text: "blur", clip: ["2", 0] } });
    expect(wf["6"]!.inputs.cfg).toBe(5);
    expect(wf["8"]!.inputs.steps).toBe(20);
  });
});

describe("generation with the user's setup", () => {
  const posted = (s: ReturnType<typeof server>) => (s.state.log.find((l) => l.path === "/prompt")!.body as { prompt: ComfyWorkflow }).prompt;

  test("no model named: Flux 2 Klein 4B with its parts, 4 steps, sizes multiples of 16, the negative prompt noted as unused", async () => {
    const s = server();
    const img = await comfyuiGenerate(s.url, { prompt: "a red fox", negative: "blurry", width: 1000, height: 770, seed: 42 }, { pollMs: 10 });
    expect(img).toMatchObject({ mimeType: "image/png", width: 1008, height: 768, seed: 42, steps: 4, model: "flux-2-klein-4b.safetensors" });
    expect(img.note).toBe("The negative prompt was not used: Flux 2 Klein 4B is distilled and runs without one.");
    const wf = posted(s);
    expect(wf["1"]!.inputs.unet_name).toBe("flux-2-klein-4b.safetensors");
    expect(wf["2"]!.inputs).toEqual({ clip_name: "qwen_3_4b.safetensors", type: "flux2", device: "default" });
    expect(wf["3"]!.inputs.vae_name).toBe("flux2-vae.safetensors");
    expect(wf["11"]!.inputs.noise_seed).toBe(42);
    expect(wf["7"]!.inputs).toEqual({ width: 1008, height: 768, batch_size: 1 });
    expect(Object.values(wf).some((n) => n.class_type === "CheckpointLoaderSimple" || n.class_type === "KSampler")).toBe(false);
    // The lists were asked of ComfyUI, not guessed.
    for (const node of ["CheckpointLoaderSimple", "UNETLoader", "CLIPLoader", "VAELoader"]) expect(s.state.log.some((l) => l.path === `/object_info/${node}`)).toBe(true);
  });

  test("steps given are kept; no negative, no note", async () => {
    const s = server();
    const img = await comfyuiGenerate(s.url, { prompt: "x", width: 512, height: 512, seed: 1, steps: 8, model: "klein" }, { pollMs: 10 });
    expect(img.steps).toBe(8);
    expect(img.note).toBeUndefined();
    expect(posted(s)["8"]!.inputs.steps).toBe(8);
  });

  test("a checkpoint keeps today's workflow even next to Flux 2", async () => {
    const s = server({ checkpoints: ["sd_xl_base_1.0.safetensors"] });
    const img = await comfyuiGenerate(s.url, { prompt: "x", width: 512, height: 512, seed: 1 }, { pollMs: 10 });
    expect(img.model).toBe("sd_xl_base_1.0.safetensors");
    expect(posted(s)["4"]!.class_type).toBe("CheckpointLoaderSimple");
  });

  test("a missing text encoder or VAE: the error names the file and the folder; nothing is posted", async () => {
    const noTe = server({ textEncoders: [] });
    await expect(comfyuiGenerate(noTe.url, { prompt: "x", width: 512, height: 512, seed: 1 })).rejects.toThrow(/Flux 2 Klein 4B needs a text encoder.*qwen_3_4b.safetensors into ComfyUI's models\/text_encoders folder/);
    const noVae = server({ vaes: ["trellis_2_shape_dec_int8_convrot.safetensors"] });
    await expect(comfyuiGenerate(noVae.url, { prompt: "x", width: 512, height: 512, seed: 1 })).rejects.toThrow(/Flux 2 Klein 4B needs a VAE.*flux2-vae.safetensors into ComfyUI's models\/vae folder/);
    expect([...noTe.state.log, ...noVae.state.log].some((l) => l.path === "/prompt")).toBe(false);
  });

  test("no model named: the first Flux 2 model whose parts ComfyUI has, not the first one", async () => {
    const s = server({ diffusionModels: ["flux-2-klein-4b.safetensors", "flux-2-klein-9b-fp8.safetensors"], textEncoders: ["qwen_3_8b_fp8mixed.safetensors"] });
    const img = await comfyuiGenerate(s.url, { prompt: "x", width: 512, height: 512, seed: 1 }, { pollMs: 10 });
    expect(img.model).toBe("flux-2-klein-9b-fp8.safetensors");
    expect(posted(s)["2"]!.inputs.clip_name).toBe("qwen_3_8b_fp8mixed.safetensors");
    // Named: the exact error about the missing file.
    await expect(comfyuiGenerate(s.url, { prompt: "x", width: 512, height: 512, seed: 1, model: "flux-2-klein-4b" })).rejects.toThrow(/Klein 4B needs a text encoder.*qwen_3_4b/);
  });

  test("a name in both folders is said with its folder", async () => {
    const s = server({ checkpoints: ["flux-2-klein-4b.safetensors"] });
    await expect(comfyuiGenerate(s.url, { prompt: "x", width: 512, height: 512, seed: 1, model: "flux-2-klein-4b.safetensors" })).rejects.toThrow(
      'ComfyUI has "flux-2-klein-4b.safetensors" both as a checkpoint and as a diffusion model: say checkpoints/flux-2-klein-4b.safetensors or diffusion_models/flux-2-klein-4b.safetensors',
    );
    const img = await comfyuiGenerate(s.url, { prompt: "x", width: 512, height: 512, seed: 1, model: "diffusion_models/flux-2-klein-4b.safetensors" }, { pollMs: 10 });
    // REL-210: the result keeps the folder, so the same call can be made again from it; the loader gets the file name.
    expect(img.model).toBe("diffusion_models/flux-2-klein-4b.safetensors");
    expect(posted(s)["1"]!.class_type).toBe("UNETLoader");
    expect(posted(s)["1"]!.inputs.unet_name).toBe("flux-2-klein-4b.safetensors");
    const again = await comfyuiGenerate(s.url, { prompt: "x", width: 512, height: 512, seed: img.seed, model: img.model }, { pollMs: 10 });
    expect(again.model).toBe("diffusion_models/flux-2-klein-4b.safetensors");
    const ckpt = await comfyuiGenerate(s.url, { prompt: "x", width: 512, height: 512, seed: 1, model: "checkpoints/flux-2-klein-4b.safetensors" }, { pollMs: 10 });
    expect(ckpt.model).toBe("checkpoints/flux-2-klein-4b.safetensors");
    // A name in one folder only stays bare.
    const one = server();
    expect((await comfyuiGenerate(one.url, { prompt: "x", width: 512, height: 512, seed: 1, model: "diffusion_models/flux-2-klein-4b.safetensors" }, { pollMs: 10 })).model).toBe("flux-2-klein-4b.safetensors");
  });

  test("a qualified name wins over a checkpoint in a subfolder of the same name (codex round 2)", async () => {
    const s = server({ checkpoints: ["flux-2-klein-4b.safetensors", "diffusion_models/flux-2-klein-4b.safetensors"] });
    await comfyuiGenerate(s.url, { prompt: "x", width: 512, height: 512, seed: 1, model: "diffusion_models/flux-2-klein-4b.safetensors" }, { pollMs: 10 });
    expect(posted(s)["1"]!.class_type).toBe("UNETLoader");
  });

  test("a failing UNETLoader list does not stop a checkpoint, and is the error when no checkpoint fits", async () => {
    const s = server({ checkpoints: ["sd_xl_base_1.0.safetensors"], failNode: "UNETLoader" });
    const img = await comfyuiGenerate(s.url, { prompt: "x", width: 512, height: 512, seed: 1 }, { pollMs: 10 });
    // The diffusion models are not known: the folder is kept (REL-210, codex round 1).
    expect(img.model).toBe("checkpoints/sd_xl_base_1.0.safetensors");
    expect(await comfyuiModelList(s.url)).toEqual([{ name: "sd_xl_base_1.0.safetensors", kind: "checkpoint" }]);
    const empty = server({ failNode: "UNETLoader" });
    await expect(comfyuiGenerate(empty.url, { prompt: "x", width: 512, height: 512, seed: 1 })).rejects.toThrow(/answered 500 to object_info/);
    await expect(comfyuiModelList(empty.url)).rejects.toThrow(/answered 500/);
  });

  test("REL-210: a failing checkpoint list does not stop a split model, the list shows the diffusion models, and is the error when nothing fits", async () => {
    const s = server({ failNode: "CheckpointLoaderSimple" });
    const named = await comfyuiGenerate(s.url, { prompt: "x", width: 512, height: 512, seed: 1, model: "diffusion_models/flux-2-klein-4b.safetensors" }, { pollMs: 10 });
    expect(named.model).toBe("diffusion_models/flux-2-klein-4b.safetensors");
    expect(posted(s)["1"]!.inputs.unet_name).toBe("flux-2-klein-4b.safetensors");
    expect(await comfyuiModelList(s.url)).toEqual([{ name: "flux-2-klein-4b.safetensors", kind: "diffusion_model", family: "Flux 2 Klein 4B" }]);
    // A checkpoint named that the failed list would have had: the list's error, not "no model".
    await expect(comfyuiGenerate(s.url, { prompt: "x", width: 512, height: 512, seed: 1, model: "sd_xl_base_1.0.safetensors" })).rejects.toThrow(/answered 500 to object_info/);
    const empty = server({ failNode: "CheckpointLoaderSimple", diffusionModels: ["trellis_2_int8_convrot.safetensors"] });
    await expect(comfyuiGenerate(empty.url, { prompt: "x", width: 512, height: 512, seed: 1 })).rejects.toThrow(/answered 500 to object_info/);
    await expect(comfyuiModelList(empty.url)).rejects.toThrow(/answered 500/);
  });

  test("REL-210: a qualified name is kept when the bare one would pick another model or a list was not read (codex round 1)", async () => {
    // The checkpoint `diffusion_models/<name>` in a subfolder: its bare name says the other loader.
    const sub = server({ checkpoints: ["diffusion_models/flux-2-klein-4b.safetensors"] });
    const img = await comfyuiGenerate(sub.url, { prompt: "x", width: 512, height: 512, seed: 1, model: "checkpoints/diffusion_models/flux-2-klein-4b.safetensors" }, { pollMs: 10 });
    expect(img.model).toBe("checkpoints/diffusion_models/flux-2-klein-4b.safetensors");
    expect(posted(sub)["4"]!.class_type).toBe("CheckpointLoaderSimple");
    const again = await comfyuiGenerate(sub.url, { prompt: "x", width: 512, height: 512, seed: 1, model: img.model }, { pollMs: 10 });
    expect(again.model).toBe(img.model);
    // The checkpoint list failed: whether the name is in both folders is not known.
    // The folder named is the one whose list failed: its error, not a diffusion model in a `checkpoints` subfolder (codex round 2).
    const lookalike = server({ failNode: "CheckpointLoaderSimple", diffusionModels: ["flux-2-klein-4b.safetensors", "checkpoints/flux-2-klein-4b.safetensors"] });
    await expect(comfyuiGenerate(lookalike.url, { prompt: "x", width: 512, height: 512, seed: 1, model: "checkpoints/flux-2-klein-4b.safetensors" })).rejects.toThrow(/answered 500 to object_info/);
    expect(lookalike.state.log.some((l) => l.path === "/prompt")).toBe(false);
    const failed = server({ failNode: "CheckpointLoaderSimple" });
    expect((await comfyuiGenerate(failed.url, { prompt: "x", width: 512, height: 512, seed: 1 }, { pollMs: 10 })).model).toBe("diffusion_models/flux-2-klein-4b.safetensors");
  });

  test("REL-210: Stable Zero123 or SAM as the first checkpoint is never picked: the Klein model is", async () => {
    for (const ckpt of ["sam_vit_h_4b8939.pth", "sam_hq_vit_h.pth"]) {
      const sam = server({ checkpoints: [ckpt] });
      expect((await comfyuiGenerate(sam.url, { prompt: "x", width: 512, height: 512, seed: 1 }, { pollMs: 10 })).model).toBe("flux-2-klein-4b.safetensors");
    }
    const s = server({ checkpoints: ["stable_zero123.ckpt"] });
    const img = await comfyuiGenerate(s.url, { prompt: "x", width: 512, height: 512, seed: 1 }, { pollMs: 10 });
    expect(img.model).toBe("flux-2-klein-4b.safetensors");
    expect(posted(s)["1"]!.class_type).toBe("UNETLoader");
  });

  test("REL-210: a VAE list that cannot be read is that error, not a VAE to download", async () => {
    const s = server({ brokenNode: "VAELoader" });
    const err = await comfyuiGenerate(s.url, { prompt: "x", width: 512, height: 512, seed: 1 }).catch((e: unknown) => e);
    expect(String(err)).toMatch(/unreadable answer to object_info\/VAELoader/);
    expect(String(err)).not.toMatch(/needs a VAE/);
  });

  test("a 3D model, an unsupported family, a ComfyUI too old for Flux 2: clear errors", async () => {
    const s = server();
    await expect(comfyuiGenerate(s.url, { prompt: "x", width: 512, height: 512, seed: 1, model: "trellis" })).rejects.toThrow(/no model "trellis".*flux-2-klein-4b.safetensors \(diffusion model, Flux 2 Klein 4B\)/);
    const dev = server({ diffusionModels: ["flux2_dev_fp8mixed.safetensors"] });
    await expect(comfyuiGenerate(dev.url, { prompt: "x", width: 512, height: 512, seed: 1, model: "flux2_dev" })).rejects.toThrow("Cannot generate with flux2_dev_fp8mixed.safetensors: Flux 2 other than Klein (e.g. Flux 2 Dev) is not supported yet");
    const old = server({ clipTypes: ["stable_diffusion", "sd3", "flux"] });
    await expect(comfyuiGenerate(old.url, { prompt: "x", width: 512, height: 512, seed: 1 })).rejects.toThrow('This ComfyUI cannot load Flux 2 Klein 4B (its CLIPLoader has no type "flux2"): update ComfyUI');
  });
});
