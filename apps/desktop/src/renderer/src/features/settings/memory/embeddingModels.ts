// The embedding models «Память» offers (MEM-130, the orchestrator's decision on MEM-129's open question): only
// embedding models of the connected servers, by the type the scan reports, else by `embed` in the name. Nothing is
// picked on its own: with none chosen, the first one found is suggested.
import type { ConnectionInfo, ConnectionModels, ModelInfo } from "@code-gremlin/client";

export interface EmbeddingOption {
  connectionId: string;
  /** The connection's name to show. */
  connection: string;
  modelId: string;
}

/** Whether a model computes embeddings: by its type when the server names one, else by its id or name. */
export function isEmbeddingModel(m: Pick<ModelInfo, "id" | "name" | "type">): boolean {
  if (m.type) return /embed/i.test(m.type);
  return /embed/i.test(m.id) || /embed/i.test(m.name ?? "");
}

/**
 * Embedding models of the connections, in their order. Anthropic has no `/embeddings` (the daemon refuses it), and a
 * model the server does not serve now (`servable: false`) is not offered, as in the other pickers.
 */
export function embeddingOptions(connections: readonly ConnectionInfo[], models: Readonly<Record<string, ConnectionModels>>): EmbeddingOption[] {
  const out: EmbeddingOption[] = [];
  for (const c of connections) {
    if (c.type === "anthropic") continue;
    for (const m of models[c.id]?.models ?? []) {
      if (m.servable === false || !isEmbeddingModel(m)) continue;
      out.push({ connectionId: c.id, connection: c.displayName, modelId: m.id });
    }
  }
  return out;
}

/** The id of an option in the picker's menu. */
export const optionId = (o: Pick<EmbeddingOption, "connectionId" | "modelId">) => `${o.connectionId}\u0000${o.modelId}`;
