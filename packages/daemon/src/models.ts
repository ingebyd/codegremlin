import { getModel, getProviders, type Model } from "@mariozechner/pi-ai";
import { formatOf, typeOf, urlOf, type ConnectionConfig } from "./connections.ts";
import { DaemonError } from "./errors.ts";
import type { ModelInfo, ServerHint } from "./protocol.ts";

export const DEFAULT_LLM_URL = "http://127.0.0.1:9931/v1";
export const DEFAULT_CONTEXT_WINDOW = 32768;

/** OpenAI-compatible base URL of the local model server, without a trailing slash. */
export const LLM_URL = (process.env.GREMLIN_LLM_URL || DEFAULT_LLM_URL).replace(/\/+$/, "");

/** The default connection made from `GREMLIN_LLM_URL` when `config.json` lists none (Decisions of M4). */
export const LOCAL_CONNECTION_ID = "local";

/** What one look at the model server found. */
export interface ModelsProbe {
  /** The server answered `GET /models` with a model list. */
  online: boolean;
  /**
   * The server answered at all (any HTTP status, any body). A server whose model list fails may still
   * chat, so only an unreachable one holds the run queue. Absent: same as `online`.
   */
  reachable?: boolean;
  /** Empty when the server is offline. */
  models: ModelInfo[];
  /** Why the server does not answer and what helps (SPEC 4.2), when the daemon can tell. */
  hint?: ServerHint;
  /** Models can be loaded and unloaded from the app (LM Studio's native API answered). */
  canLoad?: boolean;
}

/** A positive whole number from a number or a numeric string; anything else is none. */
export function positiveInt(v: unknown): number | undefined {
  const n = typeof v === "number" ? v : typeof v === "string" && /^\s*\d+\s*$/.test(v) ? Number(v) : NaN;
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined;
}

/** Value of a command line option given as `--long N`, `--long=N` or `-s N`. */
function argValue(args: unknown[], long: string, short: string): unknown {
  for (let i = 0; i < args.length; i++) {
    const a = String(args[i]);
    if (a.startsWith(`${long}=`)) return a.slice(long.length + 1);
    if (a === long || a === short) return args[i + 1];
  }
  return undefined;
}

/**
 * Context a request gets from a llama-server command line (llama.app and router mode list it in
 * `status.args`): `--ctx-size` / `-c`, split over the slots of `--parallel` / `-np` unless the KV cache is
 * shared (`--kv-unified` / `-kvu`; llama.cpp also shares it when the slot count is left to it), as llama.cpp
 * does. `--kv-unified-per-slot N` limits each slot to N (with no `--ctx-size` the pool is sized to the slots
 * times N). No size or `-c 0` means the trained size, but only with `--fit off` (or another off value): by default llama.cpp may lower
 * it to fit memory, so the size is not known then. Every slot is capped at the trained size (`n_ctx_slot`).
 */
/** What llama.cpp takes as off (`common_arg_utils::is_falsey`). */
const FALSEY = new Set(["off", "disabled", "false", "0"]);

function contextFromArgs(args: unknown[], trained: number | undefined): number | undefined {
  const perSlot = positiveInt(argValue(args, "--kv-unified-per-slot", "--kv-unified-per-slot"));
  const fit = argValue(args, "--fit", "-fit");
  const fitOff = typeof fit === "string" && FALSEY.has(fit);
  const explicit = positiveInt(argValue(args, "--ctx-size", "-c"));
  // No size but a per-slot one: llama-server sizes the pool to the slots times it, so each slot gets it.
  const total = explicit ?? (perSlot === undefined && fitOff ? trained : undefined);
  let each: number | undefined = perSlot;
  if (total !== undefined) {
    const slots = positiveInt(argValue(args, "--parallel", "-np")) ?? 1;
    const unified = args.some((a) => a === "--kv-unified" || a === "-kvu");
    const split = unified || slots <= 1 ? total : Math.max(1, Math.floor(total / slots));
    each = perSlot === undefined ? split : Math.min(split, perSlot);
  }
  return each === undefined || trained === undefined ? each : Math.min(each, trained);
}

const record = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;

/** A model's window and whether the server said it (`false`: a guess). */
export interface ContextWindow {
  contextWindow: number;
  contextKnown: boolean;
}

/** The guess for a window the server does not say: 32768, or the model's own size when that is smaller. */
export function guessedWindow(own: number | undefined): ContextWindow {
  return { contextWindow: Math.min(DEFAULT_CONTEXT_WINDOW, own ?? DEFAULT_CONTEXT_WINDOW), contextKnown: false };
}

/**
 * The window of a model from its `/models` entry, from every field the known servers use: first the size
 * requests get now (`n_ctx`; llama.app's `status.args`, see `contextFromArgs`), then the advertised one
 * (`context_length` of OpenRouter and others, `context_window`, vLLM `max_model_len`, LM Studio
 * `max_context_length`, `max_input_tokens`, OpenRouter `top_provider.context_length`), last the trained one
 * (llama-server `meta.n_ctx_train`). A llama.app model (a `status` with `args`, or owned by `llamacpp`) whose size requests get is not
 * known has a guess (`guessedWindow` of its own size), never its native size (CONN-178); so does one with no size
 * at all.
 */
export function windowOf(entry: unknown): ContextWindow {
  const m = record(entry);
  if (!m) return guessedWindow(undefined);
  const meta = record(m.meta);
  const status = record(m.status);
  const now = positiveInt(m.n_ctx) ?? positiveInt(meta?.n_ctx);
  if (now !== undefined) return { contextWindow: now, contextKnown: true };
  // llama.app and llama.cpp's router: a `status` with the command line, or with the state of a llama.cpp model.
  if (status && (Array.isArray(status.args) || m.owned_by === "llamacpp")) {
    const trained = positiveInt(m.context_length) ?? positiveInt(meta?.n_ctx_train) ?? positiveInt(m.n_ctx_train);
    const slot = Array.isArray(status.args) ? contextFromArgs(status.args, trained) : undefined;
    return slot === undefined ? guessedWindow(trained) : { contextWindow: slot, contextKnown: true };
  }
  const candidates = [
    m.context_length,
    m.context_window,
    m.max_model_len,
    m.context_size,
    m.max_context_length,
    m.max_context_window,
    m.max_input_tokens,
    record(m.top_provider)?.context_length,
    meta?.n_ctx_train,
    m.n_ctx_train,
  ];
  for (const v of candidates) {
    const n = positiveInt(v);
    if (n !== undefined) return { contextWindow: n, contextKnown: true };
  }
  return guessedWindow(undefined);
}

/** The window a server reports for a model (`windowOf`); undefined when it is a guess. */
export function contextOf(entry: unknown): number | undefined {
  const w = windowOf(entry);
  return w.contextKnown ? w.contextWindow : undefined;
}

/** One entry of an OpenAI-style `GET /models` (`data[]`), or null when it has no id. */
export function openAIModelInfo(entry: unknown): ModelInfo | null {
  const m = record(entry);
  if (!m || typeof m.id !== "string") return null;
  const info: ModelInfo = { id: m.id, ...windowOf(m) };
  const state = record(m.status)?.value;
  if (state === "loaded") info.loaded = true;
  else if (state === "unloaded") info.loaded = false;
  else if (state === "loading") {
    info.loaded = false;
    info.loading = true;
  }
  // llama-server: `meta.size` (bytes); llama-server and OpenRouter: `architecture.input_modalities`.
  const size = positiveInt(record(m.meta)?.size);
  if (size !== undefined) info.sizeBytes = size;
  const modalities = record(m.architecture)?.input_modalities;
  if (Array.isArray(modalities)) info.capabilities = { vision: modalities.includes("image") };
  return info;
}

/** Request headers with a key: OpenAI-style bearer (LM Studio takes its `LM_API_TOKEN` the same way). */
export function bearer(apiKey: string | undefined): Record<string, string> {
  return apiKey ? { authorization: `Bearer ${apiKey}` } : {};
}

/**
 * Asks an OpenAI-compatible server (llama.app / llama-server / LM Studio / Ollama) for its models
 * (`GET /models`). Only a 2xx answer with a `data` array counts as online; a dead server, an HTTP
 * error or a garbage body is offline, a 401/403 also carries the `auth_required` hint. Listing never
 * loads a model. `loaded` is set only when the server reports a known state (llama.app `status.value`:
 * `loaded`; `unloaded` or `loading`, the latter also sets `loading`). Context sizes: `contextOf`.
 */
export async function probeModels(baseUrl: string = LLM_URL, timeoutMs = 3000, apiKey?: string, raw?: unknown[]): Promise<ModelsProbe> {
  const offline: ModelsProbe = { online: false, models: [] };
  try {
    // With a key, a redirect is not followed: it could take the key to another server.
    const res = await fetch(`${baseUrl}/models`, { headers: bearer(apiKey), ...(apiKey ? { redirect: "manual" as const } : {}), signal: AbortSignal.timeout(timeoutMs) });
    const answered: ModelsProbe = { online: false, models: [], reachable: true };
    if (res.status === 401 || res.status === 403) {
      await res.body?.cancel().catch(() => {});
      return { ...answered, hint: { code: "auth_required", params: { port: portOf(baseUrl) } } };
    }
    if (!res.ok) return answered;
    const body = (await res.json().catch(() => null)) as { data?: unknown } | null;
    if (!body || !Array.isArray(body.data)) return answered;
    const models: ModelInfo[] = [];
    // The entries as the server sent them, for a caller that reads fields of its own (oMLX `model_type`).
    raw?.push(...body.data);
    for (const m of body.data) {
      const info = openAIModelInfo(m);
      if (info) models.push(info);
    }
    return { online: true, models, reachable: true };
  } catch {
    return offline;
  }
}

/** Port of a URL, the scheme's default when it names none; 0 when it is not a URL. */
export function portOf(url: string): number {
  try {
    const u = new URL(url);
    return Number(u.port) || (u.protocol === "https:" ? 443 : 80);
  } catch {
    return 0;
  }
}

/** A pi model pointing at the local server. Compat flags off: llama.cpp ignores or rejects them. */
export function localModel(
  id: string,
  contextWindow = DEFAULT_CONTEXT_WINDOW,
  baseUrl: string = LLM_URL,
): Model<"openai-completions"> {
  return {
    id,
    name: id,
    api: "openai-completions",
    provider: LOCAL_CONNECTION_ID,
    baseUrl,
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow,
    maxTokens: 8192,
    compat: {
      supportsDeveloperRole: false,
      supportsReasoningEffort: false,
      supportsStore: false,
      supportsStrictMode: false,
      maxTokensField: "max_tokens",
    },
  };
}

/** pi-ai's own provider names (and the ones its adapters special-case): a connection id must not pose as one. */
const PI_PROVIDERS = new Set<string>([...getProviders(), "cloudflare-ai-gateway", "cloudflare-workers-ai", "github-copilot", "opencode"]);

/**
 * pi provider of a connection's own model: its id, which pi uses to tell one model's replies from
 * another's (`local` stays `local`, as in older transcripts). An id that is a pi provider name
 * (`openai`, `cloudflare-ai-gateway`) would switch on that provider's special transport, so it gets a prefix.
 */
export function providerId(connectionId: string): string {
  return PI_PROVIDERS.has(connectionId) ? `gremlin:${connectionId}` : connectionId;
}

/**
 * Base URL of the Anthropic SDK for a server whose connection URL is OpenAI-style: the SDK adds
 * `/v1/messages` itself, so a trailing `/v1` goes.
 */
export function messagesBaseUrl(url: string): string {
  return url.replace(/\/+$/, "").replace(/\/v1$/, "");
}

/**
 * The pi model of a session on connection `c` (SPEC 4.1): Anthropic and OpenAI come from pi-ai's
 * catalog (unknown id: `unknown_model`), with the connection's URL when it sets one. Local and other
 * OpenAI-compatible servers get a model built for the connection's format, provider = connection id,
 * compat flags off (SPEC 4.3: checked on llama.app; profiles may turn them on later).
 */
export function connectionModel(c: ConnectionConfig, modelId: string, contextWindow = DEFAULT_CONTEXT_WINDOW): Model<any> {
  const type = typeOf(c);
  const url = urlOf(c);
  if (type === "anthropic" || type === "openai") {
    const known = getModel(type, modelId as never) as Model<any> | undefined;
    if (!known) throw new DaemonError("unknown_model", { connectionId: c.id, modelId });
    const baseUrl = c.url ? (type === "anthropic" ? messagesBaseUrl(url) : url) : known.baseUrl;
    return { ...known, baseUrl };
  }
  const base = {
    id: modelId,
    name: modelId,
    provider: providerId(c.id),
    reasoning: false,
    input: ["text"] as ("text" | "image")[],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow,
    maxTokens: 8192,
  };
  switch (formatOf(c)) {
    case "responses":
      return {
        ...base,
        api: "openai-responses",
        baseUrl: url,
        compat: { sendSessionIdHeader: false, supportsLongCacheRetention: false },
      } satisfies Model<"openai-responses">;
    case "messages":
      return {
        ...base,
        api: "anthropic-messages",
        baseUrl: messagesBaseUrl(url),
        compat: { supportsEagerToolInputStreaming: false, supportsLongCacheRetention: false },
      } satisfies Model<"anthropic-messages">;
    default:
      return { ...localModel(modelId, contextWindow, url), provider: providerId(c.id) };
  }
}
