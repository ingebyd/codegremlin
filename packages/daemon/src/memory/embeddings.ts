// Embeddings for the chat index (MEM-129): `POST <url>/embeddings` of an OpenAI-compatible server (llama.cpp
// `--embeddings`, LM Studio, Ollama, OpenAI). The model is the one the memory settings name, on one of the daemon's
// connections; Anthropic has no such endpoint.
import type { ConnectionConfig } from "../connections.ts";
import { typeOf, urlOf } from "../connections.ts";
import { bearer } from "../models.ts";
import type { MemorySettings } from "../protocol.ts";

/** A model that turns texts into vectors. `key` names it: vectors of another key are not compared with its. */
export interface Embedder {
  key: string;
  embed(texts: string[], signal?: AbortSignal): Promise<Float32Array[]>;
}

/** Asks `<baseUrl>/embeddings` for the vectors of `texts`, in their order. Throws on any failure. */
export async function requestEmbeddings(baseUrl: string, model: string, texts: string[], apiKey?: string, signal?: AbortSignal): Promise<Float32Array[]> {
  const res = await fetch(`${baseUrl.replace(/\/+$/, "")}/embeddings`, {
    method: "POST",
    headers: { "content-type": "application/json", ...bearer(apiKey) },
    body: JSON.stringify({ model, input: texts }),
    // A redirect is never followed: it could take the chats' text (and the key) to a server the user did not pick.
    redirect: "manual",
    ...(signal ? { signal } : {}),
  });
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`embeddings: HTTP ${res.status}`);
  }
  const body = (await res.json().catch(() => null)) as { data?: unknown } | null;
  if (!body || !Array.isArray(body.data)) throw new Error("embeddings: no `data` in the answer");
  const out: Float32Array[] = new Array(texts.length);
  for (const [i, item] of body.data.entries()) {
    const x = item as { index?: unknown; embedding?: unknown };
    const at = typeof x.index === "number" && Number.isInteger(x.index) ? x.index : i;
    if (at < 0 || at >= texts.length || !Array.isArray(x.embedding) || x.embedding.length === 0) throw new Error("embeddings: a bad item in the answer");
    if (!x.embedding.every((n) => typeof n === "number" && Number.isFinite(n))) throw new Error("embeddings: a vector that is not numbers");
    out[at] = Float32Array.from(x.embedding as number[]);
  }
  for (let i = 0; i < texts.length; i++) if (!out[i]) throw new Error("embeddings: fewer vectors than texts");
  return out;
}

/** Whether a connection's server can have `/embeddings` (all OpenAI-style ones; not Anthropic). */
export function canEmbed(c: ConnectionConfig): boolean {
  return typeOf(c) !== "anthropic";
}

/** What the embedder needs of the daemon's connections. */
export interface EmbedConnections {
  get(id: string): ConnectionConfig | undefined;
  keyOf(c: ConnectionConfig | undefined): Promise<string | undefined>;
}

/**
 * The embedder of the memory settings now, or none: no model set, its connection gone or one without embeddings.
 * The connection's URL and key are taken at each request (they may change).
 */
export function settingsEmbedder(settings: () => MemorySettings, connections: EmbedConnections): () => Embedder | undefined {
  return () => {
    const e = settings().embeddings;
    if (!e) return undefined;
    const c = connections.get(e.connectionId);
    if (!c || !canEmbed(c)) return undefined;
    return {
      // The server's address too: the same model name on another server may be another model.
      key: `${e.connectionId}\u0000${urlOf(c)}\u0000${e.modelId}`,
      async embed(texts, signal) {
        const now = connections.get(e.connectionId);
        // Moved to another server meanwhile: its vectors would not be this key's.
        if (!now || !canEmbed(now) || urlOf(now) !== urlOf(c)) throw new Error(`embeddings: connection ${e.connectionId} is gone or changed`);
        return requestEmbeddings(urlOf(now), e.modelId, texts, await connections.keyOf(now), signal);
      },
    };
  };
}
