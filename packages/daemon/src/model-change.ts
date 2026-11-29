// A change of a session's model (POLISH-085, `setModel`): where it happened in the transcript, from what to what.
// Saved with the session record (`SessionRecord.modelChanges`); clients get it as a `modelChange` entry.
import type { ChatMessage, SessionModelRef } from "./protocol.ts";

export interface ModelChangeRecord {
  /** Transcript index the change stands before: the messages from here on went to `to`. */
  at: number;
  from: SessionModelRef;
  to: SessionModelRef;
  /** When it applied (ms since epoch). */
  timestamp: number;
}

/** Whether two model references name the same model of the same connection. */
export function sameModel(a: SessionModelRef | undefined, b: SessionModelRef | undefined): boolean {
  return !!a && !!b && a.connectionId === b.connectionId && a.modelId === b.modelId;
}

/** A model reference from a saved record (an edited file may hold anything); null when it is not one. */
export function modelRefOf(raw: unknown): SessionModelRef | null {
  if (!raw || typeof raw !== "object") return null;
  const { connectionId, modelId } = raw as Record<string, unknown>;
  if (typeof connectionId !== "string" || !connectionId || typeof modelId !== "string" || !modelId) return null;
  return { connectionId, modelId };
}

/** The saved changes that still fit the transcript (`at` within it), in order; anything else is dropped. */
export function restoreModelChanges(raw: unknown, transcriptLength: number): ModelChangeRecord[] {
  if (!Array.isArray(raw)) return [];
  const out: ModelChangeRecord[] = [];
  for (const r of raw as Record<string, unknown>[]) {
    if (!r || typeof r !== "object") continue;
    const from = modelRefOf(r.from);
    const to = modelRefOf(r.to);
    const { at, timestamp } = r;
    if (!from || !to || typeof at !== "number" || !Number.isInteger(at) || at < 0 || at > transcriptLength) continue;
    if (typeof timestamp !== "number" || !Number.isFinite(timestamp)) continue;
    if (out.length > 0 && at < out.at(-1)!.at) continue;
    out.push({ at, from, to, timestamp });
  }
  return out;
}

/** A change as a transcript entry. */
export function modelChangeMessage(r: ModelChangeRecord): ChatMessage {
  return { role: "modelChange", from: { ...r.from }, to: { ...r.to }, timestamp: r.timestamp };
}
