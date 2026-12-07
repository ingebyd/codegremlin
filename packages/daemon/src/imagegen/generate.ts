// Text to image on a local server (IMG-202). Checked against the servers' source (2026-12-07):
// - ComfyUI (comfyanonymous/ComfyUI `server.py`, `execution.py`, `nodes.py`): `POST /prompt` takes `{ prompt, client_id }`,
//   the prompt in the API form (`{ "<node id>": { class_type, inputs } }`, a link is `["<node id>", <output index>]`),
//   and answers `{ prompt_id, number, node_errors }`, or 400 `{ error: { type, message, details }, node_errors }`.
//   `GET /history/<prompt_id>` answers `{}` until the prompt is done, then `{ <id>: { prompt, outputs, status } }` with
//   `status: { status_str: "success" | "error", completed, messages: [[event, data], ...] }` and each output node's
//   `ui` (`SaveImage`: `{ images: [{ filename, subfolder, type }] }`). `GET /view?filename=&subfolder=&type=` gives the
//   file. `POST /interrupt` with `{ prompt_id }` stops it while it runs (from 0.3.57, commit 464ba1d "Accept prompt_id in
//   interrupt handler"; an older one stops whatever runs), `POST /queue` with `{ delete: [id] }` drops it while it waits. Node inputs: `CheckpointLoaderSimple` (ckpt_name) gives MODEL, CLIP, VAE; `EmptyLatentImage` (width,
//   height multiples of 8, batch_size); `CLIPTextEncode` (text, clip); `KSampler` (model, seed, steps, cfg, sampler_name,
//   scheduler, positive, negative, latent_image, denoise); `VAEDecode` (samples, vae); `SaveImage` (images,
//   filename_prefix). Split models (diffusion model, text encoder, VAE as separate files, IMG-209): `split.ts`.
// - Draw Things (drawthingsai/draw-things-community `HTTPAPIServer.swift`, `ServerModels.swift`, `Parameters.swift`):
//   `POST /sdapi/v1/txt2img` with the A1111 keys it knows (`prompt`, `negative_prompt`, `width`, `height` 128-8192, `steps`
//   1-150, `seed` -1 to 2^32-1, `model`; a key it does not know fails the request), the rest from the app's settings;
//   answers `{ images: [<base64>] }`, or 422 `{ error, detail }`. No way to stop a generation over HTTP.
import { comfyuiTextEncodersAndVaes, ImageServerHttpError, type ImageServerKind } from "./probe.ts";
import { type ComfyModelInfo, type ComfyModelKind, KIND_FOLDER, type ComfyWorkflow, MissingPartError, modelLine, pickPart, readComfyModels, SAVE_NODE, splitFamily, splitWorkflow } from "./split.ts";

/** How long a generation may take, first model load included. */
export const DEFAULT_GENERATE_TIMEOUT_MS = 10 * 60_000;
/** The largest image file taken from a server. */
export const MAX_IMAGE_BYTES = 50 * 1024 * 1024;
export const MAX_SEED = 4_294_967_295;

export interface GenerateRequest {
  prompt: string;
  negative?: string;
  width: number;
  height: number;
  /** Default by the model (`defaultSteps`). */
  steps?: number;
  seed: number;
  /**
   * ComfyUI: a checkpoint or diffusion model file name; Draw Things: a model file name. Absent: ComfyUI's first
   * checkpoint (else its first usable diffusion model), Draw Things' current.
   */
  model?: string;
}

export interface GeneratedImage {
  bytes: Buffer;
  mimeType: string;
  width: number;
  height: number;
  seed: number;
  steps: number;
  /** The model as the server took it; absent when Draw Things used its current one. */
  model?: string;
  /** Something the agent should know about how it was made (a negative prompt a distilled model does not use). */
  note?: string;
}

export interface GenerateOptions {
  signal?: AbortSignal;
  /** Default `DEFAULT_GENERATE_TIMEOUT_MS`. */
  timeoutMs?: number;
  /** How often ComfyUI's history is asked. Default 500 ms. */
  pollMs?: number;
}

const record = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const t = setTimeout(done, ms);
    function done() {
      clearTimeout(t);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });

/** Steps that suit a model by its name: few for distilled models (turbo, lightning, schnell), else 20. */
export function defaultSteps(model: string | undefined): number {
  return model && /schnell|turbo|lightning|lcm|hyper/i.test(model) ? 4 : 20;
}

/** Classifier-free guidance by the model's name: 1 for Flux and distilled models, else 7. */
export function guidanceFor(model: string): number {
  if (/flux/i.test(model)) return 1;
  if (/turbo|lightning|lcm|hyper/i.test(model)) return 1.5;
  return 7;
}

/** `n` rounded to a multiple of `step` within `min`-`max`. */
export function roundSize(n: number, step: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.round(n / step) * step));
}

/** The type of an image by its first bytes; undefined for anything else. */
export function sniffImage(bytes: Uint8Array): string | undefined {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 12 && String.fromCharCode(...bytes.subarray(0, 4)) === "RIFF" && String.fromCharCode(...bytes.subarray(8, 12)) === "WEBP") return "image/webp";
  return undefined;
}

/** A PNG's size from its header; undefined for another type. */
export function pngSize(bytes: Uint8Array): { width: number; height: number } | undefined {
  if (bytes.length < 24 || sniffImage(bytes) !== "image/png") return undefined;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

/** The built-in text-to-image workflow (API form): checkpoint, prompts, empty latent, KSampler, VAE decode, SaveImage. */
export function comfyuiWorkflow(req: GenerateRequest & { model: string; steps: number }): ComfyWorkflow {
  return {
    "4": { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: req.model } },
    "5": { class_type: "EmptyLatentImage", inputs: { width: req.width, height: req.height, batch_size: 1 } },
    "6": { class_type: "CLIPTextEncode", inputs: { text: req.prompt, clip: ["4", 1] } },
    "7": { class_type: "CLIPTextEncode", inputs: { text: req.negative ?? "", clip: ["4", 1] } },
    "3": {
      class_type: "KSampler",
      inputs: { seed: req.seed, steps: req.steps, cfg: guidanceFor(req.model), sampler_name: "euler", scheduler: "normal", denoise: 1, model: ["4", 0], positive: ["6", 0], negative: ["7", 0], latent_image: ["5", 0] },
    },
    "8": { class_type: "VAEDecode", inputs: { samples: ["3", 0], vae: ["4", 2] } },
    "9": { class_type: "SaveImage", inputs: { images: ["8", 0], filename_prefix: "CodeGremlin" } },
  };
}

/** A generation that failed: what the model reads. */
export class ImageGenerateError extends Error {}

/** The signal of one generation: the caller's, the timeout's, and whether the timeout fired. */
function generationSignal(opts: GenerateOptions): { signal: AbortSignal; timedOut: () => boolean; done: () => void } {
  const ctl = new AbortController();
  let timedOut = false;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_GENERATE_TIMEOUT_MS;
  const timer = setTimeout(() => {
    timedOut = true;
    ctl.abort();
  }, timeoutMs);
  const onAbort = () => ctl.abort();
  if (opts.signal?.aborted) ctl.abort();
  else opts.signal?.addEventListener("abort", onAbort, { once: true });
  return {
    signal: ctl.signal,
    timedOut: () => timedOut,
    done: () => {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
    },
  };
}

function stopped(timedOut: boolean, timeoutMs: number): ImageGenerateError {
  return new ImageGenerateError(timedOut ? `the image was not ready within ${Math.round(timeoutMs / 1000)} s` : "aborted");
}

/**
 * Fetch options of every request to an image server: no redirects (a prompt never goes to another address, codex round
 * 1), and no idle timeout of Bun's own (5 minutes): a generation answers when it is done, `signal` bounds it.
 */
const NO_REDIRECT = { redirect: "error", timeout: false } as RequestInit;

/** The body of `res`, at most `max` bytes as they come in: more stops the read. */
async function readBody(res: Response, what: string, max = MAX_IMAGE_BYTES): Promise<Buffer> {
  const over = () => new ImageGenerateError(`${what} is over ${Math.round(max / 1024 / 1024)} MB`);
  if (Number(res.headers.get("content-length") ?? 0) > max) {
    await res.body?.cancel().catch(() => {});
    throw over();
  }
  if (!res.body) return Buffer.alloc(0);
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > max) {
      await reader.cancel().catch(() => {});
      throw over();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

/** ComfyUI's error answer as one line. */
function comfyError(body: unknown): string {
  const b = record(body);
  const err = record(b?.error);
  const parts: string[] = [];
  if (typeof err?.message === "string") parts.push(err.message);
  if (typeof err?.details === "string" && err.details && err.details !== err.message) parts.push(err.details);
  const nodes = record(b?.node_errors);
  for (const n of Object.values(nodes ?? {})) {
    for (const e of (record(n)?.errors as unknown[] | undefined) ?? []) {
      const r = record(e);
      if (typeof r?.message === "string") parts.push(`${r.message}${typeof r.details === "string" && r.details ? `: ${r.details}` : ""}`);
    }
  }
  return parts.join("; ").slice(0, 500) || "unknown error";
}

/** The execution error of a finished ComfyUI prompt (`status.messages`), as one line. */
function executionError(status: Record<string, unknown> | undefined): string {
  for (const m of (status?.messages as unknown[] | undefined) ?? []) {
    if (!Array.isArray(m) || m[0] !== "execution_error") continue;
    const d = record(m[1]);
    const what = [d?.node_type, d?.exception_message].filter((x) => typeof x === "string" && x).join(": ");
    if (what) return what.slice(0, 500);
  }
  return "the workflow failed";
}

/** At most 20 names of `models` for an error. */
function listOf(models: readonly ComfyModelInfo[]): string {
  return models.slice(0, 20).map(modelLine).join(", ") + (models.length > 20 ? `, ... (${models.length})` : "");
}

/**
 * The model for `model` among ComfyUI's checkpoints and diffusion models: by exact name, or the one whose name contains
 * it. Without `model`: the first checkpoint, else the first diffusion model Code Gremlin can use.
 */
export function pickModel(models: readonly ComfyModelInfo[], model: string | undefined): ComfyModelInfo {
  if (models.length === 0) {
    throw new ImageGenerateError("ComfyUI has no image models (models/checkpoints and models/diffusion_models have none). Put a model there yourself: Code Gremlin does not download models");
  }
  if (!model) {
    const first = models.find((m) => m.kind === "checkpoint") ?? models.find((m) => m.family);
    if (first) return first;
    throw new ImageGenerateError(`ComfyUI has no checkpoints and no diffusion model Code Gremlin can use: ${listOf(models)}`);
  }
  // `checkpoints/<name>` or `diffusion_models/<name>` says which one when a name is in both folders (codex rounds 1, 2):
  // tried first, so the form the error below suggests always picks that one.
  for (const k of Object.keys(KIND_FOLDER) as ComfyModelKind[]) {
    const prefix = `${KIND_FOLDER[k]}/`;
    const named = model.startsWith(prefix) ? models.find((m) => m.kind === k && m.name === model.slice(prefix.length)) : undefined;
    if (named) return named;
  }
  const want = model.toLowerCase();
  const exact = models.filter((m) => m.name === model);
  const same = exact.length > 0 ? exact : models.filter((m) => m.name.toLowerCase() === want);
  const part = same.length > 0 ? same : models.filter((m) => m.name.toLowerCase().includes(want));
  if (part.length === 1) return part[0]!;
  if (part.length > 1 && part.every((m) => m.name === part[0]!.name)) {
    throw new ImageGenerateError(`ComfyUI has "${part[0]!.name}" both as a checkpoint and as a diffusion model: say ${part.map((m) => `${KIND_FOLDER[m.kind]}/${m.name}`).join(" or ")}`);
  }
  throw new ImageGenerateError(`ComfyUI has no model "${model}"${part.length > 1 ? " (several match)" : ""}. Models: ${listOf(models)}`);
}

type PartLists = Awaited<ReturnType<typeof comfyuiTextEncodersAndVaes>>;

/** The workflow for `picked` and the request's values as it uses them; `lists` asks ComfyUI for the parts (once). */
async function comfyuiPlan(
  picked: ComfyModelInfo,
  req: GenerateRequest,
  lists: () => Promise<PartLists>,
): Promise<{ workflow: ComfyWorkflow; width: number; height: number; steps: number; note?: string }> {
  const model = picked.name;
  if (picked.kind === "checkpoint") {
    const width = roundSize(req.width, 8, 64, 4096);
    const height = roundSize(req.height, 8, 64, 4096);
    const steps = req.steps ?? defaultSteps(model);
    return { workflow: comfyuiWorkflow({ ...req, model, width, height, steps }), width, height, steps };
  }
  const f = splitFamily(model);
  if ("unsupported" in f) throw new ImageGenerateError(`Cannot generate with ${model}: ${f.unsupported}. Use a checkpoint or a Flux 2 Klein model`);
  const family = f.family;
  const { textEncoders, clipTypes, vaes } = await lists();
  if (!clipTypes.includes(family.clipType)) {
    throw new ImageGenerateError(`This ComfyUI cannot load ${family.label} (its CLIPLoader has no type "${family.clipType}"): update ComfyUI`);
  }
  let parts: { textEncoder: string; vae: string };
  try {
    parts = { textEncoder: pickPart(textEncoders, family.textEncoder, family.label, "text encoder"), vae: pickPart(vaes, family.vae, family.label, "VAE") };
  } catch (err) {
    throw new ImageGenerateError(err instanceof MissingPartError ? err.message : String(err));
  }
  const width = roundSize(req.width, 16, 64, 4096);
  const height = roundSize(req.height, 16, 64, 4096);
  const steps = req.steps ?? family.steps;
  const note = family.distilled && req.negative ? `The negative prompt was not used: ${family.label} is distilled and runs without one.` : undefined;
  return { workflow: splitWorkflow(family, { ...req, model, width, height, steps }, parts), width, height, steps, ...(note ? { note } : {}) };
}

/** The first of `candidates` ComfyUI has every part of, and its plan. */
async function firstReady(candidates: readonly ComfyModelInfo[], req: GenerateRequest, lists: () => Promise<PartLists>): Promise<[ComfyModelInfo, Awaited<ReturnType<typeof comfyuiPlan>>] | undefined> {
  for (const m of candidates) {
    try {
      return [m, await comfyuiPlan(m, req, lists)];
    } catch {
      // Not ready either: the next one.
    }
  }
  return undefined;
}

/** Text to image on the ComfyUI at `url` with the built-in workflow (checkpoint) or one built from parts (`split.ts`). */
export async function comfyuiGenerate(url: string, req: GenerateRequest, opts: GenerateOptions = {}): Promise<GeneratedImage> {
  const base = url.replace(/\/+$/, "");
  const gen = generationSignal(opts);
  const timeoutMs = opts.timeoutMs ?? DEFAULT_GENERATE_TIMEOUT_MS;
  let promptId: string | undefined;
  try {
    const asked = <T>(p: Promise<T>): Promise<T> => p.catch((err) => Promise.reject(new ImageGenerateError(err instanceof ImageServerHttpError ? err.message : String(err))));
    // Each list on its own: a ComfyUI whose UNETLoader or checkpoint list fails still generates with the other (codex
    // round 1, REL-210).
    const { models, error: listError, failed } = await readComfyModels(base, 10_000, gen.signal);
    // A model named with the folder of a list that could not be read: that list's error, never a file of the other
    // folder whose name happens to start with it (codex round 2).
    for (const k of Object.keys(KIND_FOLDER) as ComfyModelKind[]) {
      const err = failed[k];
      if (err !== undefined && req.model?.startsWith(`${KIND_FOLDER[k]}/`)) throw new ImageGenerateError(err instanceof ImageServerHttpError ? err.message : String(err));
    }
    let parts: Promise<PartLists> | undefined;
    const lists = () => (parts ??= asked(comfyuiTextEncodersAndVaes(base, 10_000, gen.signal)));
    let picked: ComfyModelInfo;
    try {
      picked = pickModel(models, req.model);
    } catch (err) {
      // Nothing fits in what was read and a list could not be read: that is the error, not a missing file (codex round 2).
      if (listError !== undefined) throw new ImageGenerateError(listError instanceof ImageServerHttpError ? listError.message : String(listError));
      throw err;
    }
    let plan: Awaited<ReturnType<typeof comfyuiPlan>>;
    try {
      plan = await comfyuiPlan(picked, req, lists);
    } catch (err) {
      // No model named: the next diffusion model whose parts ComfyUI has, before telling what to download (codex round 1).
      const next = req.model || picked.kind === "checkpoint" ? undefined : await firstReady(models.filter((m) => m.family && m !== picked), req, lists);
      if (!next) throw err;
      [picked, plan] = next;
    }
    // The loader takes the file name; the result says the folder too unless the bare name picks this same model again
    // (REL-210): not when it is in both folders, when a folder prefix in it means another one (codex round 1), or when
    // a list could not be read and its names are not known.
    const model = listError === undefined && sameModel(models, picked) ? picked.name : `${KIND_FOLDER[picked.kind]}/${picked.name}`;
    const { workflow, width, height, steps, note } = plan;
    const call = async (path: string, init?: RequestInit): Promise<Response> => {
      try {
        return await fetch(`${base}${path}`, { ...NO_REDIRECT, ...init, signal: gen.signal });
      } catch (err) {
        if (gen.signal.aborted) throw stopped(gen.timedOut(), timeoutMs);
        throw new ImageGenerateError(`ComfyUI at ${base} does not answer: ${err instanceof Error ? err.message : String(err)}`);
      }
    };
    // The prompt's id is ours from before the request (a ComfyUI that takes `prompt_id`): a stop while it is being
    // accepted can still cancel it (codex round 2). An older one makes its own, which its answer gives.
    const ownId = crypto.randomUUID();
    promptId = ownId;
    const posted = await call("/prompt", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ prompt: workflow, client_id: "code-gremlin", prompt_id: ownId }) });
    const answer = await posted.json().catch(() => undefined);
    if (!posted.ok) {
      promptId = undefined;
      throw new ImageGenerateError(`ComfyUI refused the workflow: ${comfyError(answer)}`);
    }
    const id = record(answer)?.prompt_id;
    if (typeof id !== "string" || !id) throw new ImageGenerateError("ComfyUI gave no prompt_id");
    promptId = id;
    let entry: Record<string, unknown> | undefined;
    while (!entry) {
      const res = await call(`/history/${encodeURIComponent(id)}`);
      const body = await res.json().catch(() => undefined);
      if (!res.ok) throw new ImageGenerateError(`ComfyUI answered ${res.status} to history`);
      entry = record(record(body)?.[id]);
      if (!entry) {
        await sleep(opts.pollMs ?? 500, gen.signal);
        if (gen.signal.aborted) throw stopped(gen.timedOut(), timeoutMs);
      }
    }
    promptId = undefined;
    const status = record(entry.status);
    if (status?.status_str === "error") throw new ImageGenerateError(`ComfyUI failed: ${executionError(status)}`);
    const images = record(record(entry.outputs)?.[SAVE_NODE])?.images;
    const first = record(Array.isArray(images) ? images[0] : undefined);
    if (!first || typeof first.filename !== "string") throw new ImageGenerateError("ComfyUI finished without an image");
    const q = new URLSearchParams({ filename: first.filename, subfolder: typeof first.subfolder === "string" ? first.subfolder : "", type: typeof first.type === "string" ? first.type : "output" });
    const view = await call(`/view?${q}`);
    if (!view.ok) {
      await view.body?.cancel().catch(() => {});
      throw new ImageGenerateError(`ComfyUI answered ${view.status} to view`);
    }
    const bytes = await readBody(view, "the image");
    const mimeType = sniffImage(bytes);
    if (!mimeType) throw new ImageGenerateError("ComfyUI gave a file that is not an image");
    const size = pngSize(bytes) ?? { width, height };
    return { bytes, mimeType, ...size, seed: req.seed, steps, model, ...(note ? { note } : {}) };
  } catch (err) {
    if (gen.signal.aborted && !(err instanceof ImageGenerateError && err.message !== "aborted")) throw stopped(gen.timedOut(), timeoutMs);
    throw err;
  } finally {
    gen.done();
    // Stopped while it waited or ran: ComfyUI drops it from the queue and stops it, so the GPU is free again.
    if (promptId) await cancelComfy(base, promptId);
  }
}

/** Whether `pickModel` takes `picked` again by its bare name. */
function sameModel(models: readonly ComfyModelInfo[], picked: ComfyModelInfo): boolean {
  try {
    return pickModel(models, picked.name) === picked;
  } catch {
    return false;
  }
}

/** The first ComfyUI whose `/interrupt` stops only the prompt it names (`prompt_id`). */
export const TARGETED_INTERRUPT_VERSION = [0, 3, 57] as const;

/** Whether ComfyUI `version` (`comfyui_version`, `0.3.57` or `v0.4.0-rc1`) stops only the prompt `/interrupt` names. */
export function hasTargetedInterrupt(version: unknown): boolean {
  if (typeof version !== "string") return false;
  const m = /^v?(\d+)\.(\d+)\.(\d+)(.*)$/.exec(version.trim());
  if (!m) return false;
  const got = [Number(m[1]), Number(m[2]), Number(m[3])];
  for (let i = 0; i < 3; i++) if (got[i] !== TARGETED_INTERRUPT_VERSION[i]) return got[i]! > TARGETED_INTERRUPT_VERSION[i]!;
  // `0.3.57-rc1` or `0.3.57.dev0` comes before 0.3.57: not proven (codex round 1).
  return m[4] === "";
}

/**
 * Drops prompt `id` from ComfyUI's queue and, only while it is the one running, stops it; best effort. An older ComfyUI
 * ignores `prompt_id` of `/interrupt` and stops whatever runs: a prompt still waiting behind the user's is only dropped
 * (codex round 1), and on a ComfyUI that does not say it is 0.3.57 or newer a running one is not interrupted either (the
 * user's next prompt may have started by then, REL-205).
 */
async function cancelComfy(base: string, id: string): Promise<void> {
  const opts = { ...NO_REDIRECT, signal: AbortSignal.timeout(3000) };
  const post = (path: string, body: unknown) =>
    fetch(`${base}${path}`, { ...opts, method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
      .then((r) => r.body?.cancel())
      .catch(() => {});
  await post("/queue", { delete: [id] });
  const queue = await fetch(`${base}/queue`, opts)
    .then((r) => (r.ok ? r.json() : undefined))
    .catch(() => undefined);
  const running = record(queue)?.queue_running;
  // A queue item is `[number, prompt_id, prompt, extra_data, outputs_to_execute]`.
  if (!Array.isArray(running) || !running.some((item) => Array.isArray(item) && item[1] === id)) return;
  const stats = await fetch(`${base}/system_stats`, opts)
    .then((r) => (r.ok ? r.json() : undefined))
    .catch(() => undefined);
  if (hasTargetedInterrupt(record(record(stats)?.system)?.comfyui_version)) await post("/interrupt", { prompt_id: id });
}

/** The model Draw Things uses now (`GET /sdapi/v1/options`); undefined when it does not say. */
async function drawThingsModel(base: string, signal: AbortSignal): Promise<string | undefined> {
  try {
    const res = await fetch(`${base}/sdapi/v1/options`, { ...NO_REDIRECT, signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]) });
    const model = record(await res.json())?.model;
    return typeof model === "string" && model ? model : undefined;
  } catch {
    return undefined;
  }
}

/** Text to image on Draw Things at `url` (`txt2img`); the other settings are the app's own. */
export async function drawThingsGenerate(url: string, req: GenerateRequest, opts: GenerateOptions = {}): Promise<GeneratedImage> {
  const base = url.replace(/\/+$/, "");
  const gen = generationSignal(opts);
  const timeoutMs = opts.timeoutMs ?? DEFAULT_GENERATE_TIMEOUT_MS;
  const width = roundSize(req.width, 64, 128, 8192);
  const height = roundSize(req.height, 64, 128, 8192);
  try {
    // Without a model the app uses its own: its steps suit that one (a Schnell or Turbo model needs few, codex round 1).
    const current = req.model ? undefined : await drawThingsModel(base, gen.signal);
    const steps = req.steps ?? defaultSteps(req.model ?? current);
    // One image: the app's own batch settings would make several, of which only the first is kept (codex round 2).
    const body: Record<string, unknown> = { prompt: req.prompt, negative_prompt: req.negative ?? "", width, height, steps, seed: req.seed, batch_count: 1, batch_size: 1 };
    if (req.model) body.model = req.model;
    let res: Response;
    try {
      res = await fetch(`${base}/sdapi/v1/txt2img`, { ...NO_REDIRECT, method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: gen.signal });
    } catch (err) {
      if (gen.signal.aborted) throw stopped(gen.timedOut(), timeoutMs);
      throw new ImageGenerateError(`Draw Things at ${base} does not answer: ${err instanceof Error ? err.message : String(err)}`);
    }
    // Base64 of the image plus the JSON around it, read with a limit as it comes in.
    const text = (await readBody(res, "the answer", Math.ceil((MAX_IMAGE_BYTES * 4) / 3) + 64 * 1024)).toString("utf8");
    let answer: unknown;
    try {
      answer = JSON.parse(text);
    } catch {
      answer = undefined;
    }
    if (!res.ok) {
      const a = record(answer);
      const detail = typeof a?.detail === "string" && a.detail ? a.detail : typeof a?.error === "string" ? a.error : text.slice(0, 200);
      throw new ImageGenerateError(`Draw Things refused: ${detail || `status ${res.status}`}`);
    }
    const images = record(answer)?.images;
    const first = Array.isArray(images) ? images[0] : undefined;
    if (typeof first !== "string" || !first) throw new ImageGenerateError("Draw Things answered without an image");
    if (first.length > (MAX_IMAGE_BYTES * 4) / 3 + 4) throw new ImageGenerateError(`the image is over ${MAX_IMAGE_BYTES / 1024 / 1024} MB`);
    const bytes = Buffer.from(first, "base64");
    const mimeType = sniffImage(bytes);
    if (!mimeType) throw new ImageGenerateError("Draw Things gave data that is not an image");
    const size = pngSize(bytes) ?? { width, height };
    const model = req.model ?? current;
    return { bytes, mimeType, ...size, seed: req.seed, steps, ...(model ? { model } : {}) };
  } catch (err) {
    if (gen.signal.aborted && !(err instanceof ImageGenerateError && err.message !== "aborted")) throw stopped(gen.timedOut(), timeoutMs);
    throw err;
  } finally {
    gen.done();
  }
}

/** Text to image on a server of `kind` at `url`. */
export function generateImage(kind: ImageServerKind, url: string, req: GenerateRequest, opts: GenerateOptions = {}): Promise<GeneratedImage> {
  return kind === "comfyui" ? comfyuiGenerate(url, req, opts) : drawThingsGenerate(url, req, opts);
}
