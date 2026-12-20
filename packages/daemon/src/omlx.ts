// oMLX (CONN-169): an OpenAI-compatible MLX server for macOS (default `http://127.0.0.1:8000/v1`, wants an API
// key). Known by its own answers, never by its port alone (8000 is a common port): `GET /health` needs no key
// and answers `{ status, default_model, engine_pool, ... }` (503 with `status: "loading"` while it preloads).
// With a key: `GET /v1/models/status` says per model whether it is in memory (`loaded`) or loading
// (`is_loading`); `POST /v1/models/{id}/load` loads one and answers when the load ends. A chat request for a model
// that is not in memory loads it as well. Its `POST /v1/models/{id}/unload` aborts the requests of every client on
// the model, so the daemon never calls it: oMLX evicts models by its own memory limit.
// Model ids: `/v1/models` lists the public ids (a custom alias instead of the model's own id, an exposed profile
// as its own id); status, load and unload take the physical id (status: `id`, with `model_alias` and, for a
// profile, `source_model_id`).
// Context (CONN-178): oMLX checks each prompt against its own limit (`get_max_context_window` in `omlx/server.py`):
// a per-model `max_context_window` setting, else the model's native context capped by the global
// `max_context_window_policy`, else the global fallback `max_context_window` (32768 by default; not a cap), lowered
// to what a loaded Splash engine planned. `/v1/models` lists that limit as `max_model_len`, `/v1/models/status` as
// `max_context_window`, beside the model's native `model_context_length`.
// Checked against oMLX 0.8.5 (its OpenAPI and server source, read only).
import { urlOf, type ConnectionConfig } from "./connections.ts";
import { DaemonError } from "./errors.ts";
import { directFetch, limitedJson, within } from "./http-body.ts";
import { bearer, guessedWindow, positiveInt } from "./models.ts";
import type { ModelInfo } from "./protocol.ts";

const record = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;

/** Server root of a base URL (`/v1` off), as `model-scan.ts` has it (not imported: that module imports this one). */
const serverRoot = (url: string) => url.replace(/\/+$/, "").replace(/\/v1$/, "");

/** Bracketed host for an IPv6 literal. */
const rootOf = (host: string, port: number) => `http://${host.includes(":") ? `[${host}]` : host}:${port}`;

/** `GET /health` of oMLX: a JSON object with a string `status` and the `engine_pool` and `default_model` keys. */
export function isOmlxHealth(body: unknown): boolean {
  const b = record(body);
  return !!b && typeof b.status === "string" && "engine_pool" in b && "default_model" in b && (b.engine_pool === null || !!record(b.engine_pool));
}

/** oMLX answers at `http://<host>:<port>` (its `GET /health`, which needs no key; 200 or 503 while it preloads). */
export async function detectOmlx(host: string, port: number, timeoutMs: number, signal?: AbortSignal): Promise<boolean> {
  try {
    // Never through a proxy (REL-253): only discovery asks, also for servers on the local network.
    const res = await directFetch(`${rootOf(host, port)}/health`, { signal: within(timeoutMs, signal), readBody: (s) => s === 200 || s === 503 });
    if (res.status !== 200 && res.status !== 503) {
      await res.body?.cancel().catch(() => {});
      return false;
    }
    return isOmlxHealth(await limitedJson(res));
  } catch {
    return false;
  }
}

/** One model of `GET /v1/models/status`: whether it is in memory, whether it is loading now, its physical id. */
export interface OmlxModelState {
  loaded: boolean;
  loading: boolean;
  /** The id status, load and unload take (for a profile its source model, for an alias the model's own id). */
  physicalId: string;
  /** The prompt limit the server checks requests against now (`max_context_window`). */
  limit?: number;
  /** The model's own context (`model_context_length`, from its config). */
  native?: number;
}

/**
 * The window of an oMLX model: the server's limit (`max_context_window` of the status, else `max_model_len` of
 * `/v1/models`), no more than the model's native context. Without a limit from the server the window is a guess: 32768,
 * or the native context when that is smaller, never the native context itself (it may be far above what oMLX takes).
 */
export function omlxWindow(listed: number | undefined, st: OmlxModelState | undefined): { contextWindow: number; contextKnown: boolean } {
  // The status is read after the list: its limit is the fresher one (a Splash load may have lowered it between).
  const limit = st?.limit ?? listed;
  const native = st?.native;
  if (limit === undefined) return guessedWindow(native);
  return { contextWindow: native === undefined ? limit : Math.min(limit, native), contextKnown: true };
}

/** Types of oMLX models a chat session can run on; the others (embedding, reranker, audio...) are left out. */
const CHAT_TYPES = new Set(["llm", "vlm"]);

/** What `GET /v1/models/status` answered: its list, a refused key (401/403), or nothing usable. */
type StatusRead = { kind: "list"; models: Map<string, OmlxModelState> } | { kind: "auth" } | { kind: "none" };

async function readStatus(url: string, apiKey: string | undefined, timeoutMs: number): Promise<StatusRead> {
  try {
    const res = await fetch(`${serverRoot(url)}/v1/models/status`, { headers: bearer(apiKey), redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return { kind: res.status === 401 || res.status === 403 ? "auth" : "none" };
    }
    const body = record(await res.json().catch(() => null));
    if (!body || !Array.isArray(body.models)) return { kind: "none" };
    const out = new Map<string, OmlxModelState>();
    for (const entry of body.models) {
      const m = record(entry);
      if (!m || typeof m.id !== "string" || typeof m.loaded !== "boolean") continue;
      const physicalId = typeof m.source_model_id === "string" && m.source_model_id ? m.source_model_id : m.id;
      const st: OmlxModelState = { loaded: m.loaded, loading: m.is_loading === true, physicalId };
      const limit = positiveInt(m.max_context_window);
      if (limit !== undefined) st.limit = limit;
      const native = positiveInt(m.model_context_length);
      if (native !== undefined) st.native = native;
      out.set(m.id, st);
      if (typeof m.model_alias === "string" && m.model_alias && !out.has(m.model_alias)) out.set(m.model_alias, st);
    }
    return { kind: "list", models: out };
  } catch {
    return { kind: "none" };
  }
}

/**
 * `GET /v1/models/status` with the key: load state per public model id (its own id, its alias). Null when it does
 * not answer with the list (no key, a refused key, an older oMLX): the models then have no load state, as on Ollama.
 */
export async function omlxStatus(url: string, apiKey: string | undefined, timeoutMs: number): Promise<Map<string, OmlxModelState> | null> {
  const read = await readStatus(url, apiKey, timeoutMs);
  return read.kind === "list" ? read.models : null;
}

/**
 * A Claude Desktop tier alias of `GET /v1/models` (`claude-sonnet`...): oMLX lists it with the physical model id
 * in `display_name` and the tier fields, while its status list has only the physical id.
 */
function tierTarget(entry: unknown): string | undefined {
  const m = record(entry);
  if (!m || typeof m.display_name !== "string" || !m.display_name) return undefined;
  return typeof m.anthropic_family_tier === "string" || typeof m.is_family_default === "boolean" ? m.display_name : undefined;
}

/** The status of public `modelId`: by its id or alias, else by the model a tier alias of it names. */
function stateIn(status: Map<string, OmlxModelState>, raw: unknown[], modelId: string): OmlxModelState | undefined {
  const own = status.get(modelId);
  if (own) return own;
  const target = tierTarget(raw.find((e) => record(e)?.id === modelId));
  return target ? status.get(target) : undefined;
}

/**
 * oMLX's models (`GET /v1/models`, already read into `models`) with their load state from `GET /v1/models/status`,
 * their type (`model_type`) and their window (`omlxWindow`). Models of a type a chat cannot use (embedding, reranker, audio...) are left out:
 * a session could pick one, or take it as the default. An id the status does not list keeps no state.
 */
export function withOmlxState(models: ModelInfo[], raw: unknown[], status: Map<string, OmlxModelState> | null): ModelInfo[] {
  const types = new Map<string, string>();
  const limits = new Map<string, number>();
  for (const entry of raw) {
    const m = record(entry);
    if (!m || typeof m.id !== "string") continue;
    if (typeof m.model_type === "string" && m.model_type) types.set(m.id, m.model_type);
    const limit = positiveInt(m.max_model_len);
    if (limit !== undefined) limits.set(m.id, limit);
  }
  const chat = models.filter((m) => {
    const type = types.get(m.id);
    return !type || CHAT_TYPES.has(type);
  });
  return chat.map((m) => {
    const out: ModelInfo = { ...m };
    const type = types.get(m.id);
    if (type) {
      out.type = type;
      if (type === "vlm") out.capabilities = { ...out.capabilities, vision: true };
    }
    const st = status ? stateIn(status, raw, m.id) : undefined;
    Object.assign(out, omlxWindow(limits.get(m.id), st));
    if (st) {
      out.loaded = st.loaded;
      if (st.loading && !st.loaded) out.loading = true;
      else delete out.loading;
    }
    return out;
  });
}

/** `GET /v1/models` entries, for a tier alias the status list does not have; empty when it does not answer. */
async function listRaw(url: string, apiKey: string | undefined, timeoutMs: number): Promise<unknown[]> {
  try {
    const res = await fetch(`${serverRoot(url)}/v1/models`, { headers: bearer(apiKey), redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return [];
    }
    const data = record(await res.json().catch(() => null))?.data;
    return Array.isArray(data) ? data : [];
  } catch {
    return [];
  }
}

/** What oMLX says of public `modelId`: its status entry, or why there is none. */
async function lookup(c: ConnectionConfig, apiKey: string | undefined, modelId: string, timeoutMs: number): Promise<{ kind: "state"; state: OmlxModelState } | { kind: "auth" | "missing" | "none" }> {
  const read = await readStatus(urlOf(c), apiKey, timeoutMs);
  if (read.kind !== "list") return { kind: read.kind };
  const own = read.models.get(modelId);
  const state = own ?? stateIn(read.models, await listRaw(urlOf(c), apiKey, timeoutMs), modelId);
  return state ? { kind: "state", state } : { kind: "missing" };
}

const stateWord = (st: OmlxModelState) => (st.loaded ? "loaded" : st.loading ? "loading" : "unloaded");

/** Whether oMLX has `modelId` in memory now; null when it does not say (no status list, or the model is not in it). */
export async function omlxModelState(c: ConnectionConfig, apiKey: string | undefined, modelId: string, timeoutMs: number): Promise<"loaded" | "unloaded" | "loading" | null> {
  const found = await lookup(c, apiKey, modelId, timeoutMs);
  return found.kind === "state" ? stateWord(found.state) : null;
}

/**
 * Like `omlxModelState`, for following a load: a refused key (`connection_auth_failed`) and a model the status list
 * no longer has (`model_not_found`) end the wait; null only when the status could not be read now.
 */
export async function omlxLoadProgress(c: ConnectionConfig, apiKey: string | undefined, modelId: string, timeoutMs: number): Promise<"loaded" | "unloaded" | "loading" | null> {
  const found = await lookup(c, apiKey, modelId, timeoutMs);
  if (found.kind === "auth") throw new DaemonError("connection_auth_failed", { id: c.id });
  if (found.kind === "missing") throw new DaemonError("model_not_found", { connectionId: c.id, modelId });
  return found.kind === "state" ? stateWord(found.state) : null;
}

/** The physical id of public `modelId` (what load takes); `modelId` itself when the status list does not say. */
async function physicalIdOf(c: ConnectionConfig, apiKey: string | undefined, modelId: string, timeoutMs: number): Promise<string> {
  const found = await lookup(c, apiKey, modelId, timeoutMs);
  return found.kind === "state" ? found.state.physicalId : modelId;
}

/** oMLX's error text (`{ detail }` of FastAPI, or OpenAI's `{ error: { message } }`). */
async function detailOf(res: Response): Promise<string> {
  const body = record(await res.json().catch(() => null));
  if (typeof body?.detail === "string") return body.detail;
  const msg = record(body?.error)?.message;
  return typeof msg === "string" ? msg : `HTTP ${res.status}`;
}

/** The key never reaches a client in an error's detail (a gateway may echo it). */
function scrubbed<T>(apiKey: string | undefined, run: () => Promise<T>): Promise<T> {
  return run().catch((err: unknown) => {
    if (apiKey && err instanceof DaemonError && err.detail?.includes(apiKey)) {
      throw new DaemonError(err.code, err.params, err.detail.split(apiKey).join("[api key]"));
    }
    throw err;
  });
}

async function postLoad(c: ConnectionConfig, apiKey: string | undefined, modelId: string, physicalId: string, timeoutMs: number): Promise<Response> {
  const url = urlOf(c);
  try {
    return await fetch(`${serverRoot(url)}/v1/models/${encodeURIComponent(physicalId)}/load`, {
      method: "POST",
      headers: bearer(apiKey),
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
}

/**
 * Loads public `modelId` on oMLX (`POST /v1/models/{physical id}/load`); resolves when the load ended.
 * `loaded`: this call loaded it; `already`: it was in memory; `unsupported`: the server has no such route (an older oMLX answers FastAPI's
 * bare «Not Found»), it loads on the first request instead.
 */
export function omlxLoad(c: ConnectionConfig, apiKey: string | undefined, modelId: string, timeoutMs = 600_000): Promise<"loaded" | "already" | "unsupported"> {
  return scrubbed(apiKey, async () => {
    const res = await postLoad(c, apiKey, modelId, await physicalIdOf(c, apiKey, modelId, Math.min(timeoutMs, 3000)), timeoutMs);
    if (res.status === 401 || res.status === 403) {
      await res.body?.cancel().catch(() => {});
      throw new DaemonError("connection_auth_failed", { id: c.id });
    }
    if (res.status === 404 || res.status === 405) {
      const text = await detailOf(res);
      if (/model not found/i.test(text)) throw new DaemonError("model_not_found", { connectionId: c.id, modelId }, text);
      return "unsupported";
    }
    if (!res.ok) throw new DaemonError("model_load_failed", { connectionId: c.id, modelId }, await detailOf(res));
    const body = record(await res.json().catch(() => null));
    if (body?.status !== "ok") throw new DaemonError("model_load_failed", { connectionId: c.id, modelId }, "no status ok in the answer");
    return typeof body.message === "string" && /^already loaded/i.test(body.message) ? "already" : "loaded";
  });
}
