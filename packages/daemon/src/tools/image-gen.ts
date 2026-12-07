// Tool group `image_gen` (IMG-202): pictures from a local ComfyUI or Draw Things, through the daemon's image servers
// (`imagegen/`). `image_server_start` goes through the permission mode like a dev server's start; the rest does not ask.
// A generated image is saved in the session's images folder and shown in the chat (`ToolResultImage.name`); the model
// gets a short text (name, path, size, seed), never the picture's data.
import type { AgentTool } from "@mariozechner/pi-agent-core";
import { Type } from "typebox";
import { DEFAULT_GENERATE_TIMEOUT_MS, generateImage, ImageGenerateError, MAX_SEED, type GenerateOptions } from "../imagegen/generate.ts";
import type { FoundImageServer, ImageServers, ImageServersSnapshot } from "../imagegen/manager.ts";
import { ImageServerError } from "../imagegen/manager.ts";
import { comfyuiFree, DRAW_THINGS_DEFAULT_PORT, identifyServer, ImageServerHttpError, type ImageServerKind } from "../imagegen/probe.ts";
import { type ComfyModelInfo, comfyuiModelList, modelLine } from "../imagegen/split.ts";
import { formatBytes, textResult, throwIfAborted } from "./common.ts";

export const IMAGE_SERVERS_TOOL = "image_servers";
export const IMAGE_SERVER_START_TOOL = "image_server_start";
export const IMAGE_SERVER_STOP_TOOL = "image_server_stop";
export const IMAGE_MODELS_TOOL = "image_models";
export const IMAGE_GENERATE_TOOL = "image_generate";
export const IMAGE_FREE_TOOL = "image_free";
export const IMAGE_GEN_TOOLS = [IMAGE_SERVERS_TOOL, IMAGE_SERVER_START_TOOL, IMAGE_SERVER_STOP_TOOL, IMAGE_MODELS_TOOL, IMAGE_GENERATE_TOOL, IMAGE_FREE_TOOL] as const;

/** What the tools need of the daemon. */
export interface ImageGenHost {
  imageServers: Pick<ImageServers, "snapshot" | "servers" | "start" | "stop">;
  /** Saves a generated image in session `sessionId`'s images folder under a free name: its name and path there. */
  saveGeneratedImage(sessionId: string, image: { name: string; mimeType: string; data: string }): { name: string; path: string };
}

export interface ImageGenToolOptions {
  /** Default `DEFAULT_GENERATE_TIMEOUT_MS`. */
  timeoutMs?: number;
  /** How often ComfyUI's history is asked (tests). */
  pollMs?: number;
  /** A random seed in 0-`MAX_SEED` (tests). */
  randomSeed?: () => number;
}

/** What an `image_generate` result keeps: the saved image and how it was made (the chat shows it by `name`). */
export interface ImageGenerateDetails {
  name: string;
  path: string;
  mimeType: string;
  bytes: number;
  width: number;
  height: number;
  seed: number;
  steps: number;
  model?: string;
  server: ImageServerKind;
}

const SERVER = Type.Union([Type.Literal("comfyui"), Type.Literal("drawthings")]);

const noParams = Type.Object({});
const idParams = Type.Object({ id: Type.String({ description: "Install id from image_servers" }) });
const modelsParams = Type.Object({ server: Type.Optional(SERVER) });
const generateParams = Type.Object({
  prompt: Type.String({ description: "In English: subject, style, light, composition" }),
  negative: Type.Optional(Type.String({ description: "What to avoid" })),
  width: Type.Integer({ minimum: 256, maximum: 2048, description: "Pixels, a multiple of 64" }),
  height: Type.Integer({ minimum: 256, maximum: 2048 }),
  steps: Type.Optional(Type.Integer({ minimum: 1, maximum: 150 })),
  seed: Type.Optional(Type.Integer({ minimum: 0, maximum: MAX_SEED, description: "Default random" })),
  model: Type.Optional(Type.String({ description: "From image_models; default the server's" })),
  server: Type.Optional(SERVER),
});

const NAMES: Record<ImageServerKind, string> = { comfyui: "ComfyUI", drawthings: "Draw Things" };

function snapshotText(snap: ImageServersSnapshot): string {
  const lines: string[] = [];
  for (const i of snap.installs) {
    lines.push(`${i.id}  ${i.status}${i.url ? `  ${i.url}` : ""}${i.owned ? "  (started by Code Gremlin)" : ""}  ${i.path}`);
  }
  const extra = snap.servers.filter((s) => !snap.installs.some((i) => i.url === s.url));
  for (const s of extra) lines.push(`${NAMES[s.kind]} answers at ${s.url}${s.version ? ` (version ${s.version})` : ""}`);
  if (lines.length === 0) return "No image servers: neither ComfyUI nor Draw Things is installed. Code Gremlin does not install them.";
  const answering = snap.servers.length > 0 ? `Answering: ${snap.servers.map((s) => `${s.kind} ${s.url}`).join(", ")}.` : "None answers now: start one with image_server_start.";
  return `${lines.join("\n")}\n${answering}`;
}

/** Why no server of `want` (any when absent) answers, and what to do: what the model reads. */
function noServer(snap: ImageServersSnapshot, want?: ImageServerKind): ImageGenerateError {
  const installs = snap.installs.filter((i) => !want || (want === "drawthings") === (i.kind === "drawthings"));
  const dt = installs.find((i) => i.kind === "drawthings");
  const what = want ? NAMES[want] : "image server";
  if (installs.length === 0) {
    return new ImageGenerateError(`No ${what} found: install ComfyUI Desktop or Draw Things (Code Gremlin does not install them or download models).`);
  }
  let text = `No ${what} answers. Start one with image_server_start: ${installs.map((i) => i.id).join(", ")}.`;
  if (dt) {
    text += ` Draw Things answers only while its HTTP API is on: the user turns it on in Draw Things, Settings, API Server, protocol HTTP, port ${DRAW_THINGS_DEFAULT_PORT}.`;
  }
  return new ImageGenerateError(text);
}

/** The server to use: of `want`, else ComfyUI first, then Draw Things. */
async function pickServer(host: ImageGenHost, want?: ImageServerKind): Promise<FoundImageServer> {
  const servers = await host.imageServers.servers();
  const found = want ? servers.find((s) => s.kind === want) : (servers.find((s) => s.kind === "comfyui") ?? servers.find((s) => s.kind === "drawthings"));
  if (found) return found;
  throw noServer(await host.imageServers.snapshot(), want);
}

/** A file name for an image from its prompt: its first words, plain. */
export function imageNameOf(prompt: string): string {
  const stem = prompt
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/g, "");
  return `${stem || "image"}.png`;
}

/** Errors of the image servers as the model reads them. */
function rethrow(tool: string, err: unknown): never {
  if (err instanceof ImageServerError || err instanceof ImageGenerateError || err instanceof ImageServerHttpError) throw new Error(`${tool}: ${err.message}`);
  throw err;
}

/** The six tools of group `image_gen` for session `sessionId`. */
export function createImageGenTools(host: ImageGenHost, sessionId: string, options: ImageGenToolOptions = {}): AgentTool<any>[] {
  const servers: AgentTool<typeof noParams, { snapshot: ImageServersSnapshot }> = {
    name: IMAGE_SERVERS_TOOL,
    label: "Image servers",
    description: "List installed image servers (ComfyUI, Draw Things), their state, and the servers that answer.",
    parameters: noParams,
    async execute(_id, _args, signal) {
      throwIfAborted(signal);
      const snapshot = await host.imageServers.snapshot();
      return textResult(snapshotText(snapshot), { snapshot });
    },
  };
  const start: AgentTool<typeof idParams, { server: FoundImageServer }> = {
    name: IMAGE_SERVER_START_TOOL,
    label: "Start image server",
    description: "Start an installed image server and wait until it answers (minutes for ComfyUI).",
    parameters: idParams,
    executionMode: "sequential",
    async execute(_id, args, signal) {
      throwIfAborted(signal);
      try {
        const server = await host.imageServers.start(String(args.id ?? "").trim(), signal);
        return textResult(`${NAMES[server.kind]} answers at ${server.url}${server.ownedBy ? "" : " (it was running already)"}.`, { server });
      } catch (err) {
        rethrow(IMAGE_SERVER_START_TOOL, err);
      }
    },
  };
  const stop: AgentTool<typeof idParams, { id: string }> = {
    name: IMAGE_SERVER_STOP_TOOL,
    label: "Stop image server",
    description: "Stop an image server Code Gremlin started; others are left running.",
    parameters: idParams,
    executionMode: "sequential",
    async execute(_id, args, signal) {
      throwIfAborted(signal);
      const id = String(args.id ?? "").trim();
      try {
        await host.imageServers.stop(id);
        return textResult(`Stopped ${id}.`, { id });
      } catch (err) {
        rethrow(IMAGE_SERVER_STOP_TOOL, err);
      }
    },
  };
  const models: AgentTool<typeof modelsParams, { server: ImageServerKind; models: string[]; comfyui?: ComfyModelInfo[] }> = {
    name: IMAGE_MODELS_TOOL,
    label: "Image models",
    description: "List the models of the image server that answers (ComfyUI's checkpoints and diffusion models, Draw Things' current model).",
    parameters: modelsParams,
    async execute(_id, args, signal) {
      throwIfAborted(signal);
      try {
        const server = await pickServer(host, args.server);
        if (server.kind === "comfyui") {
          const list = await comfyuiModelList(server.url);
          const text =
            list.length > 0
              ? `ComfyUI models:\n${list.map(modelLine).join("\n")}`
              : "ComfyUI has no image models (models/checkpoints and models/diffusion_models have none). Code Gremlin does not download models.";
          return textResult(text, { server: server.kind, models: list.map((m) => m.name), comfyui: list });
        }
        const id = await identifyServer(new URL(server.url).hostname, server.port);
        const current = id.kind === "drawthings" && id.model ? [id.model] : [];
        const text = `Draw Things uses ${current[0] ?? "the model chosen in the app"}. Its HTTP API does not list models: another one is passed by its file name in model, or chosen by the user in the app.`;
        return textResult(text, { server: server.kind, models: current });
      } catch (err) {
        rethrow(IMAGE_MODELS_TOOL, err);
      }
    },
  };
  const generate: AgentTool<typeof generateParams, ImageGenerateDetails> = {
    name: IMAGE_GENERATE_TOOL,
    label: "Generate image",
    description: "Make a picture from a text prompt on a local image server; it is saved in the session's images and shown in the chat.",
    parameters: generateParams,
    executionMode: "sequential",
    async execute(_id, args, signal) {
      throwIfAborted(signal);
      const prompt = String(args.prompt ?? "").trim();
      if (!prompt) throw new Error(`${IMAGE_GENERATE_TOOL}: prompt is empty`);
      try {
        const server = await pickServer(host, args.server);
        const seed = args.seed ?? (options.randomSeed ?? (() => Math.floor(Math.random() * (MAX_SEED + 1))))();
        const model = args.model?.trim() || undefined;
        const opts: GenerateOptions = { timeoutMs: options.timeoutMs ?? DEFAULT_GENERATE_TIMEOUT_MS, ...(signal ? { signal } : {}), ...(options.pollMs !== undefined ? { pollMs: options.pollMs } : {}) };
        const negative = args.negative?.trim();
        const image = await generateImage(server.kind, server.url, { prompt, ...(negative ? { negative } : {}), width: args.width, height: args.height, seed, ...(args.steps !== undefined ? { steps: args.steps } : {}), ...(model ? { model } : {}) }, opts);
        throwIfAborted(signal);
        const saved = host.saveGeneratedImage(sessionId, { name: imageNameOf(prompt), mimeType: image.mimeType, data: image.bytes.toString("base64") });
        const usedModel = image.model;
        const details: ImageGenerateDetails = {
          name: saved.name,
          path: saved.path,
          mimeType: image.mimeType,
          bytes: image.bytes.length,
          width: image.width,
          height: image.height,
          seed: image.seed,
          steps: image.steps,
          ...(usedModel ? { model: usedModel } : {}),
          server: server.kind,
        };
        const text = `Saved ${saved.name} (${image.width}x${image.height}, ${formatBytes(image.bytes.length)}) at ${saved.path}; the user sees it in the chat. Seed ${image.seed}, ${image.steps} steps, ${usedModel ? `model ${usedModel}, ` : ""}${NAMES[server.kind]}.${image.note ? ` ${image.note}` : ""}`;
        return textResult(text, details);
      } catch (err) {
        rethrow(IMAGE_GENERATE_TOOL, err);
      }
    },
  };
  const free: AgentTool<typeof noParams, { freed: boolean }> = {
    name: IMAGE_FREE_TOOL,
    label: "Free image memory",
    description: "Unload ComfyUI's models from memory (they load again on the next image).",
    parameters: noParams,
    executionMode: "sequential",
    async execute(_id, _args, signal) {
      throwIfAborted(signal);
      try {
        const servers = await host.imageServers.servers();
        const comfy = servers.find((s) => s.kind === "comfyui");
        if (!comfy) {
          const dt = servers.some((s) => s.kind === "drawthings");
          const text = dt ? "Draw Things has no API to free memory: it frees it when it quits (image_server_stop, if Code Gremlin started it)." : "No ComfyUI answers: nothing to free.";
          return textResult(text, { freed: false });
        }
        await comfyuiFree(comfy.url);
        return textResult(`ComfyUI at ${comfy.url} unloads its models and frees memory.`, { freed: true });
      } catch (err) {
        rethrow(IMAGE_FREE_TOOL, err);
      }
    },
  };
  return [servers, start, stop, models, generate, free];
}

/** The details of an `image_generate` result as stored, checked; undefined when they are not one. */
export function imageGenerateDetailsOf(details: unknown): ImageGenerateDetails | undefined {
  const d = details as Partial<ImageGenerateDetails> | null | undefined;
  if (!d || typeof d !== "object") return undefined;
  if (typeof d.name !== "string" || !d.name || d.name.includes("/") || d.name.includes("\\") || d.name.startsWith(".")) return undefined;
  if (typeof d.mimeType !== "string" || typeof d.bytes !== "number") return undefined;
  return d as ImageGenerateDetails;
}
