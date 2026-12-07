// Split ComfyUI models (IMG-209): a diffusion model in models/diffusion_models (`UNETLoader`) with its text encoder
// (models/text_encoders, `CLIPLoader`) and VAE (models/vae, `VAELoader`) as separate files. The family is told by the
// file name; only families whose workflow was checked are built, the rest are refused with a reason.
//
// Flux 2 Klein, checked 2026-12-07 against comfyanonymous/ComfyUI master 237920d (`nodes.py`, `comfy/sd.py`,
// `comfy_extras/nodes_flux.py`, `comfy_extras/nodes_custom_sampler.py`) and Comfy-Org/workflow_templates
// `templates/image_flux2_klein_text_to_image.json` (subgraphs "Text to Image (FLUX.2 Klein 4B)" and "... 4B Distilled"),
// `image_flux2_klein_image_edit_9b_distilled.json`, `image_flux2_klein_image_edit_4b_base.json`:
// - `UNETLoader` (unet_name, weight_dtype "default") gives MODEL; `CLIPLoader` (clip_name, type "flux2", device "default")
//   gives CLIP: a Qwen3 4B text encoder for Klein 4B (`qwen_3_4b.safetensors`), Qwen3 8B for Klein 9B
//   (`qwen_3_8b_fp8mixed.safetensors`); `VAELoader` (vae_name) `flux2-vae.safetensors` (the newer templates also use
//   `full_encoder_small_decoder.safetensors`).
// - `CLIPTextEncode` (text, clip) for the prompt. Distilled (`flux-2-klein-4b`, `flux-2-klein-9b`): the negative is
//   `ConditioningZeroOut` (conditioning) of the positive, `CFGGuider` cfg 1, `Flux2Scheduler` 4 steps. Base
//   (`flux-2-klein-base-4b`): the negative is a `CLIPTextEncode` of its own, cfg 5, 20 steps.
// - `CFGGuider` (model, positive, negative, cfg), `EmptyFlux2LatentImage` (width, height multiples of 16, batch_size),
//   `Flux2Scheduler` (steps, width, height) gives SIGMAS, `KSamplerSelect` (sampler_name "euler"), `RandomNoise`
//   (noise_seed), `SamplerCustomAdvanced` (noise, guider, sampler, sigmas, latent_image) whose output 0 is the latent,
//   `VAEDecode` (samples, vae).
import type { GenerateRequest } from "./generate.ts";
import { comfyuiCheckpoints, comfyuiDiffusionModels } from "./probe.ts";

/** What a ComfyUI model is: a full checkpoint or a diffusion model that needs a text encoder and a VAE. */
export type ComfyModelKind = "checkpoint" | "diffusion_model";

/** A model ComfyUI lists, with what Code Gremlin makes of it. */
export interface ComfyModelInfo {
  name: string;
  kind: ComfyModelKind;
  /** A diffusion model of a family Code Gremlin builds a workflow for: its name (`Flux 2 Klein 4B`). */
  family?: string;
  /** A diffusion model Code Gremlin cannot use: why. */
  unsupported?: string;
}

/** A family of split models Code Gremlin builds a text-to-image workflow for. */
export interface SplitFamily {
  label: string;
  /** `CLIPLoader.type`. */
  clipType: string;
  /** Distilled: no negative prompt (zeroed conditioning), few steps, cfg 1. */
  distilled: boolean;
  steps: number;
  cfg: number;
  textEncoder: PartSpec;
  vae: PartSpec;
}

/** A part a family needs: which files fit, the file the official workflow uses, where it goes and where it comes from. */
export interface PartSpec {
  matches: (file: string) => boolean;
  /** Files taken only when none `matches` (a lighter stand-in). */
  fallback?: (file: string) => boolean;
  file: string;
  folder: string;
  from?: string;
}

/** The file name alone, lower case: ComfyUI lists files in subfolders as `sub/name`. */
const stem = (name: string) => (name.split(/[\\/]/).pop() ?? name).toLowerCase();

const FLUX2 = /flux[-_. ]?2(?![0-9])/;
const KLEIN = /klein/;
const word = (w: string) => new RegExp(`(^|[^a-z0-9])${w}(?![a-z0-9])`);
/** A size like `4b`: no digit before it (`14b`, `1.4b` are others), no letter or digit after it (codex round 2). */
const size = (n: string) => new RegExp(`(?<![0-9])(?<![0-9]\\.)${n}b(?![a-z0-9])`);

/**
 * 3D models (TRELLIS, Pixal3D, Hunyuan3D, TripoSG, IDOL, Stable Zero123, ...) live in diffusion_models and checkpoints
 * too: they are not image models. Known families only: a bare "3d" in a name may be an image style
 * (`3D_Animation_Diffusion`, codex round 2), and "idol" one too (`kpop_idol_xl`): IDOL only as ComfyUI's template names
 * it (`idol_fp16.safetensors`, `3d_idol_image_to_gaussian_splat.json`) (REL-210).
 */
export function is3dModel(name: string): boolean {
  const s = stem(name);
  return /trellis|pixal3d|hunyuan[-_. ]?3d|hy3d|tripo|sf3d|sv3d|zero[-_. ]?123/.test(s) || /^idol(?:[-_.](?:fp16|bf16|fp32|fp8|int8)[a-z0-9_]*)?\.[a-z]+$/.test(s);
}

/**
 * Models that take an image, not a prompt, and give no picture from text: Stable Video Diffusion (image to video, `svd`,
 * `svd_xt`), SAM (segmentation, `sam3.1_multiplex`, `sam_vit_h_4b8939`, `sam_hq_vit_h`), SDPose (pose), Lotus (depth, normals), RT-DETR (detection), RMBG and
 * BiRefNet (background removal). Names as ComfyUI's templates use them (Comfy-Org/workflow_templates, 2026-12-07; REL-210).
 */
export function isImageConditionedModel(name: string): boolean {
  return /(^|[^a-z0-9])(svd(_xt)?|sam[-_. ]?[0-9]|sam[-_. ](hq[-_. ])?vit|sdpose|lotus[-_. ](depth|normal)|rt[-_]?detr|rmbg|birefnet)(?![a-z])/.test(stem(name));
}

/** Not an image model (a 3D model or an image-conditioned one): left out of the lists, never picked. */
export const notImageModel = (name: string) => is3dModel(name) || isImageConditionedModel(name);

const FLUX2_VAE: PartSpec = {
  matches: (f) => FLUX2.test(stem(f)) || stem(f).startsWith("full_encoder_small_decoder"),
  // ComfyUI lists the tiny Flux 2 autoencoder (`vae_approx/taef2_encoder` and `taef2_decoder`) as `taef2` and loads it
  // with 128 latent channels (`nodes.py` `VAELoader`, codex round 1).
  fallback: (f) => f === "taef2",
  file: "flux2-vae.safetensors",
  folder: "models/vae",
  from: "huggingface.co/Comfy-Org/flux2-dev (split_files/vae)",
};

function klein(size: "4b" | "9b", distilled: boolean): SplitFamily {
  const te: PartSpec =
    size === "4b"
      ? { matches: (f) => /qwen[-_. ]?3[-_. ]?4b(?![0-9])/.test(stem(f)), file: "qwen_3_4b.safetensors", folder: "models/text_encoders", from: "huggingface.co/Comfy-Org/flux2-klein (split_files/text_encoders)" }
      : { matches: (f) => /qwen[-_. ]?3[-_. ]?8b(?![0-9])/.test(stem(f)), file: "qwen_3_8b_fp8mixed.safetensors", folder: "models/text_encoders" };
  return {
    label: `Flux 2 Klein ${size.toUpperCase()}${distilled ? "" : " Base"}`,
    clipType: "flux2",
    distilled,
    steps: distilled ? 4 : 20,
    cfg: distilled ? 1 : 5,
    textEncoder: te,
    vae: FLUX2_VAE,
  };
}

/** The family of diffusion model `name`, or why it is not used. */
export function splitFamily(name: string): { family: SplitFamily } | { unsupported: string } {
  const s = stem(name);
  if (is3dModel(s)) return { unsupported: "a 3D model, not an image model" };
  if (isImageConditionedModel(s)) return { unsupported: "a model that takes an image, not a text-to-image model" };
  if (FLUX2.test(s) && KLEIN.test(s)) {
    const distilled = !word("base").test(s);
    if (size("4").test(s)) return { family: klein("4b", distilled) };
    if (size("9").test(s)) return { family: klein("9b", distilled) };
    return { unsupported: "Flux 2 Klein without 4B or 9B in its file name: its text encoder cannot be picked safely" };
  }
  if (FLUX2.test(s)) return { unsupported: "Flux 2 other than Klein (e.g. Flux 2 Dev) is not supported yet" };
  return { unsupported: "a family Code Gremlin does not build a workflow for yet (only Flux 2 Klein 4B and 9B)" };
}

/** Checkpoints and diffusion models as one list: checkpoints first, 3D and image-conditioned models left out of both. */
export function comfyModelList(checkpoints: readonly string[], diffusionModels: readonly string[]): ComfyModelInfo[] {
  const list: ComfyModelInfo[] = checkpoints.filter((name) => !notImageModel(name)).map((name) => ({ name, kind: "checkpoint" }));
  for (const name of diffusionModels) {
    if (notImageModel(name)) continue;
    const f = splitFamily(name);
    list.push("family" in f ? { name, kind: "diffusion_model", family: f.family.label } : { name, kind: "diffusion_model", unsupported: f.unsupported });
  }
  return list;
}

/**
 * ComfyUI's checkpoints and diffusion models (`comfyModelList`), each list read on its own (REL-210): a list that fails
 * gives none, and `error` is its error (the checkpoints' when both fail), for when nothing usable was read; `failed`
 * has each list's own.
 */
export async function readComfyModels(
  url: string,
  timeoutMs = 10_000,
  signal?: AbortSignal,
): Promise<{ models: ComfyModelInfo[]; error?: unknown; failed: Partial<Record<ComfyModelKind, unknown>> }> {
  const [checkpoints, diffusionModels] = await Promise.allSettled([comfyuiCheckpoints(url, timeoutMs, signal), comfyuiDiffusionModels(url, timeoutMs, signal)]);
  if (signal?.aborted) throw signal.reason;
  const models = comfyModelList(checkpoints.status === "fulfilled" ? checkpoints.value : [], diffusionModels.status === "fulfilled" ? diffusionModels.value : []);
  const failed: Partial<Record<ComfyModelKind, unknown>> = {};
  if (checkpoints.status === "rejected") failed.checkpoint = checkpoints.reason;
  if (diffusionModels.status === "rejected") failed.diffusion_model = diffusionModels.reason;
  const first = failed.checkpoint ?? failed.diffusion_model;
  return first !== undefined ? { models, error: first, failed } : { models, failed };
}

/**
 * The image models of the ComfyUI at `url`: what its lists gave, 3D models left out. Never an empty list that is not
 * known to be empty: with nothing read and a list that failed, its error (codex round 2).
 */
export async function comfyuiModelList(url: string, timeoutMs = 10_000, signal?: AbortSignal): Promise<ComfyModelInfo[]> {
  const { models, error } = await readComfyModels(url, timeoutMs, signal);
  if (error !== undefined && models.length === 0) throw error;
  return models;
}

/** ComfyUI's folder of a model kind: `image_generate` takes `<folder>/<name>` when a name is in both. */
export const KIND_FOLDER: Record<ComfyModelKind, string> = { checkpoint: "checkpoints", diffusion_model: "diffusion_models" };

/** One line of the model list the agent reads. */
export function modelLine(m: ComfyModelInfo): string {
  if (m.kind === "checkpoint") return `${m.name} (checkpoint)`;
  return `${m.name} (diffusion model, ${m.family ?? `not usable: ${m.unsupported}`})`;
}

/** A split model's part that ComfyUI lacks: what the agent and the user read. */
export class MissingPartError extends Error {}

/** The file of `part` among `files`: the official one first, then the first that fits; an error names what to get. */
export function pickPart(files: readonly string[], part: PartSpec, family: string, what: string): string {
  const fits = files.filter((f) => part.matches(f));
  const found = fits.find((f) => stem(f) === part.file) ?? fits[0] ?? (part.fallback ? files.find(part.fallback) : undefined);
  if (found) return found;
  throw new MissingPartError(
    `${family} needs a ${what} that ComfyUI does not have: put ${part.file} into ComfyUI's ${part.folder} folder${part.from ? ` (from ${part.from})` : ""} and restart ComfyUI or refresh its model list. Code Gremlin does not download models.`,
  );
}

export type ComfyWorkflow = Record<string, { class_type: string; inputs: Record<string, unknown> }>;

/** The node of every built-in workflow whose output is the image. */
export const SAVE_NODE = "9";

/** Text to image with a split model of `family` (API form); width and height multiples of 16. */
export function splitWorkflow(
  family: SplitFamily,
  req: Pick<GenerateRequest, "prompt" | "negative" | "seed"> & { model: string; steps: number; width: number; height: number },
  parts: { textEncoder: string; vae: string },
): ComfyWorkflow {
  return {
    "1": { class_type: "UNETLoader", inputs: { unet_name: req.model, weight_dtype: "default" } },
    "2": { class_type: "CLIPLoader", inputs: { clip_name: parts.textEncoder, type: family.clipType, device: "default" } },
    "3": { class_type: "VAELoader", inputs: { vae_name: parts.vae } },
    "4": { class_type: "CLIPTextEncode", inputs: { text: req.prompt, clip: ["2", 0] } },
    "5": family.distilled ? { class_type: "ConditioningZeroOut", inputs: { conditioning: ["4", 0] } } : { class_type: "CLIPTextEncode", inputs: { text: req.negative ?? "", clip: ["2", 0] } },
    "6": { class_type: "CFGGuider", inputs: { model: ["1", 0], positive: ["4", 0], negative: ["5", 0], cfg: family.cfg } },
    "7": { class_type: "EmptyFlux2LatentImage", inputs: { width: req.width, height: req.height, batch_size: 1 } },
    "8": { class_type: "Flux2Scheduler", inputs: { steps: req.steps, width: req.width, height: req.height } },
    "10": { class_type: "KSamplerSelect", inputs: { sampler_name: "euler" } },
    "11": { class_type: "RandomNoise", inputs: { noise_seed: req.seed } },
    "12": { class_type: "SamplerCustomAdvanced", inputs: { noise: ["11", 0], guider: ["6", 0], sampler: ["10", 0], sigmas: ["8", 0], latent_image: ["7", 0] } },
    "13": { class_type: "VAEDecode", inputs: { samples: ["12", 0], vae: ["3", 0] } },
    [SAVE_NODE]: { class_type: "SaveImage", inputs: { images: ["13", 0], filename_prefix: "CodeGremlin" } },
  };
}
