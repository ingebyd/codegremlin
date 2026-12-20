// Model scan by server type (SPEC 4.1, 4.2): LM Studio's native REST API (list, load, unload), the
// OpenAI-style `GET /models` for everything else, and the "installed but off" hint.
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { typeOf, urlOf, type ConnectionConfig } from "./connections.ts";
import { DaemonError } from "./errors.ts";
import { limitedJson, within } from "./http-body.ts";
import { bearer, guessedWindow, portOf, positiveInt, probeModels, type ModelsProbe } from "./models.ts";
import { omlxStatus, withOmlxState } from "./omlx.ts";
import type { ModelCapabilities, ModelInfo, ModelInstance, ServerHint } from "./protocol.ts";
import { placeOf } from "./server-place.ts";

/** Desktop apps whose server the daemon can tell is installed but off. */
export type ServerApp = "lmstudio" | "llama.app";

/** Where each app leaves a trace once installed: the app bundle, or LM Studio's `lms` and data folder. */
function installPaths(app: ServerApp): string[] {
  const home = homedir();
  if (app === "lmstudio") {
    return ["/Applications/LM Studio.app", join(home, "Applications/LM Studio.app"), join(home, ".lmstudio"), join(home, ".cache/lm-studio/bin/lms")];
  }
  return ["/Applications/Llama.app", join(home, "Applications/Llama.app")];
}

/** The app is on this Mac. */
export function isInstalled(app: ServerApp): boolean {
  return installPaths(app).some((p) => existsSync(p));
}

/** A loopback URL: an app installed here may be the server behind it. */
export function isLoopbackUrl(url: string): boolean {
  return placeOf(url) === "mac";
}

/** Hint for a server of `type` at `url` that does not answer at all, when its app is installed here. */
export function offHint(type: string, url: string, installed: (app: ServerApp) => boolean = isInstalled): ServerHint | undefined {
  if (!isLoopbackUrl(url)) return undefined;
  if (type === "lmstudio" && installed("lmstudio")) return { code: "lmstudio_server_off", params: { port: portOf(url) } };
  if (type === "llama.app" && installed("llama.app")) return { code: "llama_app_off", params: { port: portOf(url) } };
  return undefined;
}

export interface ScanOptions {
  timeoutMs?: number;
  /** Is the app installed here (tests replace it). Default: `isInstalled`. */
  installed?: (app: ServerApp) => boolean;
}

/** Server root of an OpenAI-style base URL: LM Studio's native API lives at `/api/v1`, beside `/v1`. */
export function serverRoot(url: string): string {
  return url.replace(/\/+$/, "").replace(/\/v1$/, "");
}

const record = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;

/**
 * One model of LM Studio's `GET /api/v1/models`. The id is its `key` (what `/v1/chat/completions` takes).
 * `contextWindow`: the loaded instance's `context_length` (what requests get now), else a guess (`guessedWindow`
 * of `max_context_length`) until it is loaded.
 */
export function lmStudioModelInfo(entry: unknown): ModelInfo | null {
  const m = record(entry);
  if (!m) return null;
  const id = typeof m.key === "string" ? m.key : typeof m.id === "string" ? m.id : undefined;
  if (!id) return null;
  const instances: ModelInstance[] = [];
  if (Array.isArray(m.loaded_instances)) {
    for (const raw of m.loaded_instances) {
      const inst = record(raw);
      if (!inst || typeof inst.id !== "string") continue;
      const ctx = positiveInt(record(inst.config)?.context_length);
      instances.push(ctx === undefined ? { id: inst.id } : { id: inst.id, contextLength: ctx });
    }
  }
  const max = positiveInt(m.max_context_length);
  // Requests to the model's own id go to the instance of that id; others have identifiers of their own.
  const own = instances.find((i) => i.id === id) ?? instances.find((i) => i.contextLength !== undefined);
  // Not loaded: a load on the first request takes LM Studio's default size, not the most it takes (CONN-178).
  const info: ModelInfo = { id, ...(own?.contextLength !== undefined ? { contextWindow: own.contextLength, contextKnown: true } : guessedWindow(max)) };
  if (max !== undefined) info.maxContextWindow = max;
  if (Array.isArray(m.loaded_instances)) {
    info.loaded = instances.length > 0;
    info.instances = instances;
  }
  if (typeof m.display_name === "string" && m.display_name) info.name = m.display_name;
  if (typeof m.type === "string" && m.type) info.type = m.type;
  const quant = record(m.quantization);
  if (typeof quant?.name === "string" && quant.name) info.quantization = quant.name;
  else if (typeof m.quantization === "string" && m.quantization) info.quantization = m.quantization;
  const bits = typeof quant?.bits_per_weight === "number" && quant.bits_per_weight > 0 ? quant.bits_per_weight : undefined;
  if (bits !== undefined) info.bitsPerWeight = bits;
  const size = positiveInt(m.size_bytes);
  if (size !== undefined) info.sizeBytes = size;
  if (typeof m.params_string === "string" && m.params_string) info.params = m.params_string;
  if (typeof m.format === "string" && m.format) info.format = m.format;
  const caps = record(m.capabilities);
  if (caps) {
    const c: ModelCapabilities = {};
    if (typeof caps.vision === "boolean") c.vision = caps.vision;
    if (typeof caps.trained_for_tool_use === "boolean") c.tools = caps.trained_for_tool_use;
    // Newer LM Studio versions describe reasoning as an object of options; a flag in older ones.
    if (typeof caps.reasoning === "boolean") c.reasoning = caps.reasoning;
    else if (record(caps.reasoning)) c.reasoning = true;
    info.capabilities = c;
  } else if (m.type === "vlm") {
    info.capabilities = { vision: true };
  }
  return info;
}

/** What LM Studio's native list answered. */
type NativeList =
  | { kind: "models"; models: ModelInfo[] }
  /** 401/403: a key is needed or refused. */
  | { kind: "auth" }
  /** It answered, but not with a native list (an older LM Studio, another server). */
  | { kind: "other" }
  | { kind: "unreachable" };

/**
 * `GET /api/v1/models` of LM Studio (0.4+). With a key a redirect is never followed. `probe` (discovery, REL-253): its own
 * `fetch` (never through a proxy) and a size limit for a server that may be anyone's; a configured connection has neither.
 */
export async function lmStudioList(
  url: string,
  apiKey: string | undefined,
  timeoutMs: number,
  signal?: AbortSignal,
  probe?: { fetch: (url: string, init: { headers?: Record<string, string>; signal?: AbortSignal }) => Promise<Response>; maxBytes: number },
): Promise<NativeList> {
  let res: Response;
  try {
    res = await (probe?.fetch ?? fetch)(`${serverRoot(url)}/api/v1/models`, {
      headers: bearer(apiKey),
      redirect: "manual",
      signal: within(timeoutMs, signal),
    });
  } catch {
    return { kind: "unreachable" };
  }
  if (res.status === 401 || res.status === 403) {
    await res.body?.cancel().catch(() => {});
    return { kind: "auth" };
  }
  // REL-253 (6): the size limit is the scan's; a configured LM Studio with a very large inventory lists it whole.
  const body = res.ok ? record(probe ? await limitedJson(res, probe.maxBytes) : await res.json().catch(() => null)) : (await res.body?.cancel().catch(() => {}), undefined);
  if (!body || !Array.isArray(body.models)) return { kind: "other" };
  const models: ModelInfo[] = [];
  for (const m of body.models) {
    const info = lmStudioModelInfo(m);
    if (info) models.push(info);
  }
  return { kind: "models", models };
}

/**
 * LM Studio's inventory (native list) joined with the ids it serves now (`GET /v1/models`): each downloaded
 * model says whether requests for it work now (`servable`; with just-in-time loading off only loaded ones
 * do), and a loaded instance under its own identifier becomes an entry of its own (`instanceOf`), since
 * requests name that identifier.
 */
export function withServable(inventory: ModelInfo[], served: ModelInfo[]): ModelInfo[] {
  const ids = new Set(served.map((m) => m.id));
  const out: ModelInfo[] = inventory.map((m) => ({ ...m, servable: ids.has(m.id) }));
  for (const s of served) {
    if (inventory.some((m) => m.id === s.id)) continue;
    const parent = inventory.find((m) => m.instances?.some((i) => i.id === s.id));
    const inst = parent?.instances?.find((i) => i.id === s.id);
    if (!parent || !inst) {
      out.push({ ...s, servable: true });
      continue;
    }
    const entry: ModelInfo = { ...parent, id: s.id, instanceOf: parent.id, loaded: true, instances: [inst], servable: true };
    if (inst.contextLength !== undefined) {
      entry.contextWindow = inst.contextLength;
      entry.contextKnown = true;
    }
    out.push(entry);
  }
  return out;
}

/**
 * Scans the models of a non-cloud connection by its type (SPEC 4.2):
 * - LM Studio: native `GET /api/v1/models` with the key as `LM_API_TOKEN` (type, quantization, size,
 *   context, capabilities, loaded instances; `canLoad`). An LM Studio without the native API (before
 *   0.4) is asked `GET /v1/models` instead.
 * - oMLX: `GET /v1/models` with the key, joined with `GET /v1/models/status` (in memory, loading; CONN-169).
 *   Without the status list the models have no load state.
 * - llama.app, Ollama and any other: `GET /v1/models` (`probeModels`).
 * A server that does not answer at all gets `offHint` when its app is installed here.
 */
export async function scanModels(c: ConnectionConfig, apiKey: string | undefined, opts: ScanOptions = {}): Promise<ModelsProbe> {
  const timeoutMs = opts.timeoutMs ?? 3000;
  const type = typeOf(c);
  const url = urlOf(c);
  let state: ModelsProbe;
  if (type === "lmstudio") {
    const native = await lmStudioList(url, apiKey, timeoutMs);
    if (native.kind === "models") {
      const runnable = await probeModels(url, timeoutMs, apiKey);
      return { online: true, reachable: true, models: runnable.online ? withServable(native.models, runnable.models) : native.models, canLoad: true };
    }
    if (native.kind === "auth") return { online: false, reachable: true, models: [], hint: { code: "auth_required", params: { port: portOf(url) } } };
    // Also after no answer at all: a proxy may pass the chat API (and its model list) but not the native one.
    state = await probeModels(url, timeoutMs, apiKey);
  } else if (type === "omlx") {
    const raw: unknown[] = [];
    state = await probeModels(url, timeoutMs, apiKey, raw);
    if (state.online) state = { ...state, models: withOmlxState(state.models, raw, await omlxStatus(url, apiKey, timeoutMs)) };
  } else {
    state = await probeModels(url, timeoutMs, apiKey);
  }
  if (!(state.reachable ?? state.online)) {
    const hint = offHint(type, url, opts.installed);
    if (hint) return { ...state, hint };
  }
  return state;
}

export interface LoadOptions {
  /** Wait for LM Studio to load the model. Default 10 minutes: a large model takes a while. */
  timeoutMs?: number;
}

/** LM Studio's error text (`{ error: { message } }` or `{ error: "..." }`). */
async function errorText(res: Response): Promise<string> {
  const body = record(await res.json().catch(() => null));
  const err = body?.error;
  if (typeof err === "string") return err;
  const msg = record(err)?.message;
  return typeof msg === "string" ? msg : `HTTP ${res.status}`;
}

function requireLmStudio(c: ConnectionConfig): void {
  const type = typeOf(c);
  if (type !== "lmstudio") throw new DaemonError("model_control_unsupported", { id: c.id, type });
}

/**
 * POST to LM Studio's native API; maps refusals to daemon errors about `modelId`. The key never reaches a
 * client in an error's detail (a gateway may echo it).
 */
async function postNative(c: ConnectionConfig, apiKey: string | undefined, path: string, body: unknown, modelId: string, timeoutMs: number): Promise<Record<string, unknown>> {
  try {
    return await postNativeRaw(c, apiKey, path, body, modelId, timeoutMs);
  } catch (err) {
    if (apiKey && err instanceof DaemonError && err.detail?.includes(apiKey)) {
      throw new DaemonError(err.code, err.params, err.detail.split(apiKey).join("[api key]"));
    }
    throw err;
  }
}

async function postNativeRaw(c: ConnectionConfig, apiKey: string | undefined, path: string, body: unknown, modelId: string, timeoutMs: number): Promise<Record<string, unknown>> {
  const url = urlOf(c);
  let res: Response;
  try {
    res = await fetch(`${serverRoot(url)}/api/v1/models/${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...bearer(apiKey) },
      body: JSON.stringify(body),
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) {
      throw new DaemonError("model_load_failed", { connectionId: c.id, modelId }, detail);
    }
    throw new DaemonError("llm_unreachable", { url }, detail);
  }
  if (res.status === 401 || res.status === 403) {
    await res.body?.cancel().catch(() => {});
    throw new DaemonError("connection_auth_failed", { id: c.id });
  }
  if (res.status === 404) {
    const text = await errorText(res);
    // A 404 about the model ("model_not_found"); an LM Studio without the native API also answers 404.
    if (/model/i.test(text) && !/unexpected endpoint/i.test(text)) throw new DaemonError("model_not_found", { connectionId: c.id, modelId }, text);
    throw new DaemonError("model_control_unsupported", { id: c.id, type: typeOf(c) }, text);
  }
  if (!res.ok) throw new DaemonError("model_load_failed", { connectionId: c.id, modelId }, await errorText(res));
  const out = record(await res.json().catch(() => null)) ?? {};
  // LM Studio answers a path it does not have with 200 and `{ error: "Unexpected endpoint or method..." }`.
  const err = typeof out.error === "string" ? out.error : record(out.error)?.message;
  if (typeof err === "string") {
    if (/unexpected endpoint/i.test(err)) throw new DaemonError("model_control_unsupported", { id: c.id, type: typeOf(c) }, err);
    throw new DaemonError("model_load_failed", { connectionId: c.id, modelId }, err);
  }
  return out;
}

/**
 * Loads `modelId` on an LM Studio connection (`POST /api/v1/models/load`), with `contextLength` when
 * given. Resolves with the new instance's id (what `unloadModel` takes).
 */
export async function loadModel(
  c: ConnectionConfig,
  apiKey: string | undefined,
  modelId: string,
  contextLength?: number,
  opts: LoadOptions = {},
): Promise<{ instanceId: string; contextLength?: number }> {
  requireLmStudio(c);
  const body: Record<string, unknown> = { model: modelId };
  if (contextLength !== undefined) body.context_length = contextLength;
  const res = await postNative(c, apiKey, "load", body, modelId, opts.timeoutMs ?? 600_000);
  // No instance id: not LM Studio's answer (a proxy's fallback page, a cut body); success is not known.
  if (typeof res.instance_id !== "string" || !res.instance_id) throw new DaemonError("model_load_failed", { connectionId: c.id, modelId }, "no instance_id in the answer");
  const instanceId = res.instance_id;
  return contextLength === undefined ? { instanceId } : { instanceId, contextLength };
}

/** Unloads one loaded instance from an LM Studio connection (`POST /api/v1/models/unload`). */
export async function unloadModel(c: ConnectionConfig, apiKey: string | undefined, instanceId: string, opts: LoadOptions = {}): Promise<void> {
  requireLmStudio(c);
  const res = await postNative(c, apiKey, "unload", { instance_id: instanceId }, instanceId, opts.timeoutMs ?? 60_000);
  if (res.instance_id !== instanceId) throw new DaemonError("model_load_failed", { connectionId: c.id, modelId: instanceId }, "no instance_id in the answer");
}

/** What a llama.app (llama.cpp router) server said to `POST /models/load`. */
export type LlamaLoadStart =
  /** It took the request: the load runs on the server now. */
  | "started"
  /** The model is loaded or loading already. */
  | "running"
  /** The server has no such route (a llama.app build without it): it loads on the first request instead. */
  | "unsupported";

/** llama.cpp's error text (`{ error: { message } }`). */
async function llamaErrorText(res: Response): Promise<string> {
  const body = record(await res.json().catch(() => null));
  const msg = record(body?.error)?.message;
  return typeof msg === "string" ? msg : `HTTP ${res.status}`;
}

/** A llama.app error without the connection's key in its detail (a gateway may echo it). */
function redacted(err: unknown, apiKey: string | undefined): unknown {
  if (apiKey && err instanceof DaemonError && err.detail?.includes(apiKey)) return new DaemonError(err.code, err.params, err.detail.split(apiKey).join("[api key]"));
  return err;
}

async function llamaPost(c: ConnectionConfig, apiKey: string | undefined, path: string, modelId: string, timeoutMs: number): Promise<Response> {
  const url = urlOf(c);
  try {
    return await fetch(`${serverRoot(url)}/models/${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...bearer(apiKey) },
      body: JSON.stringify({ model: modelId }),
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw new DaemonError("llm_unreachable", { url }, err instanceof Error ? err.message : String(err));
  }
}

/**
 * Asks a llama.app (llama.cpp router mode) server to load `modelId`: `POST /models/load {model}`. The server
 * answers at once and loads in the background (`llamaModelStatus` follows it). A server without the route
 * answers 404 «File Not Found» like any unknown path (llama.app b12375 has `/models/unload` but no load):
 * `unsupported`.
 */
export async function llamaLoadStart(c: ConnectionConfig, apiKey: string | undefined, modelId: string, opts: LoadOptions = {}): Promise<LlamaLoadStart> {
  try {
    return await llamaLoadStartRaw(c, apiKey, modelId, opts);
  } catch (err) {
    throw redacted(err, apiKey);
  }
}

async function llamaLoadStartRaw(c: ConnectionConfig, apiKey: string | undefined, modelId: string, opts: LoadOptions): Promise<LlamaLoadStart> {
  const res = await llamaPost(c, apiKey, "load", modelId, opts.timeoutMs ?? 30_000);
  if (res.ok) {
    await res.body?.cancel().catch(() => {});
    return "started";
  }
  if (res.status === 401 || res.status === 403) {
    await res.body?.cancel().catch(() => {});
    throw new DaemonError("connection_auth_failed", { id: c.id });
  }
  const text = await llamaErrorText(res);
  if (/already running/i.test(text)) return "running";
  if (res.status === 404 && !/model/i.test(text)) return "unsupported";
  if (res.status === 404) throw new DaemonError("model_not_found", { connectionId: c.id, modelId }, text);
  throw new DaemonError("model_load_failed", { connectionId: c.id, modelId }, text);
}

/** One model's state on a llama.app server (`GET /models`, router mode): `failed` with the exit code when its start failed. */
export type LlamaModelStatus = { state: "loaded" | "loading" | "unloaded" | "other"; failed?: number } | null;

/** The state of `modelId` on a llama.app server; null when it does not list it. Throws when the server does not answer. */
export async function llamaModelStatus(c: ConnectionConfig, apiKey: string | undefined, modelId: string, timeoutMs = 3000): Promise<LlamaModelStatus> {
  const url = urlOf(c);
  let res: Response;
  try {
    res = await fetch(`${serverRoot(url)}/models`, { headers: bearer(apiKey), redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    throw new DaemonError("llm_unreachable", { url }, err instanceof Error ? err.message : String(err));
  }
  if (res.status === 401 || res.status === 403) {
    await res.body?.cancel().catch(() => {});
    throw new DaemonError("connection_auth_failed", { id: c.id });
  }
  const body = res.ok ? record(await res.json().catch(() => null)) : (await res.body?.cancel().catch(() => {}), undefined);
  if (!body || !Array.isArray(body.data)) throw new DaemonError("llm_unreachable", { url }, `HTTP ${res.status}`);
  const entry = body.data.map(record).find((m) => m?.id === modelId);
  if (!entry) return null;
  const status = record(entry.status);
  const value = status?.value;
  const state = value === "loaded" || value === "loading" || value === "unloaded" ? value : "other";
  if (status?.failed === true) return { state, failed: typeof status.exit_code === "number" ? status.exit_code : -1 };
  return { state };
}

/** Unloads `modelId` from a llama.app server (`POST /models/unload {model}`). */
export async function llamaUnload(c: ConnectionConfig, apiKey: string | undefined, modelId: string, opts: LoadOptions = {}): Promise<void> {
  try {
    await llamaUnloadRaw(c, apiKey, modelId, opts);
  } catch (err) {
    throw redacted(err, apiKey);
  }
}

async function llamaUnloadRaw(c: ConnectionConfig, apiKey: string | undefined, modelId: string, opts: LoadOptions): Promise<void> {
  const res = await llamaPost(c, apiKey, "unload", modelId, opts.timeoutMs ?? 60_000);
  if (res.ok) {
    await res.body?.cancel().catch(() => {});
    return;
  }
  const text = await llamaErrorText(res);
  if (res.status === 404 && !/model/i.test(text)) throw new DaemonError("model_control_unsupported", { id: c.id, type: typeOf(c) }, text);
  throw new DaemonError("model_load_failed", { connectionId: c.id, modelId }, text);
}
