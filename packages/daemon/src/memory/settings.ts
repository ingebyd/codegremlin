// Memory settings (MEM-129): `memory` in `<GREMLIN_HOME>/config.json`, written through `config-file.ts`. For now the
// embedding model of the chat index: a connection and a model on it, or none (search by words alone).
import { readFile } from "node:fs/promises";
import { updateConfig } from "../config-file.ts";
import { DaemonError } from "../errors.ts";
import type { MemorySettings } from "../protocol.ts";

export const MEMORY_KEY = "memory";
export const DEFAULT_MEMORY_SETTINGS: MemorySettings = { embeddings: null };
const MAX_ID = 512;

const isId = (v: unknown): v is string => typeof v === "string" && v.trim() !== "" && v.length <= MAX_ID && !/[\u0000-\u001f\u007f]/.test(v);

function embeddingsOf(raw: unknown): MemorySettings["embeddings"] | undefined {
  if (raw === null) return null;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  return isId(r.connectionId) && isId(r.modelId) ? { connectionId: r.connectionId, modelId: r.modelId } : undefined;
}

/** The settings of a `memory` entry; a wrong field is left at its default, with a warning. */
export function parseMemorySettings(raw: unknown): { settings: MemorySettings; warnings: string[] } {
  const settings: MemorySettings = { ...DEFAULT_MEMORY_SETTINGS };
  if (raw === undefined) return { settings, warnings: [] };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { settings, warnings: [`"${MEMORY_KEY}" is not an object`] };
  const r = raw as Record<string, unknown>;
  const warnings: string[] = [];
  if (r.embeddings !== undefined) {
    const e = embeddingsOf(r.embeddings);
    if (e === undefined) warnings.push(`"${MEMORY_KEY}.embeddings" is not null or { connectionId, modelId }`);
    else settings.embeddings = e;
  }
  return { settings, warnings };
}

type Listener = (settings: MemorySettings) => void;

export class MemorySettingsStore {
  private current: MemorySettings = { ...DEFAULT_MEMORY_SETTINGS };
  private readonly listeners = new Set<Listener>();
  private tail: Promise<unknown> = Promise.resolve();

  /**
   * `path` absent: in memory only (tests). `knownConnection`: whether a connection id may be set (one that can
   * embed); absent: any.
   */
  constructor(
    private readonly path?: string,
    private readonly knownConnection?: (id: string) => boolean,
  ) {}

  /** Reads `config.json`; a missing file or key gives the defaults. */
  static async load(path?: string, knownConnection?: (id: string) => boolean): Promise<{ store: MemorySettingsStore; warnings: string[] }> {
    const store = new MemorySettingsStore(path, knownConnection);
    if (path === undefined) return { store, warnings: [] };
    let body: unknown;
    try {
      body = JSON.parse(await readFile(path, "utf8"));
    } catch (err) {
      const missing = (err as NodeJS.ErrnoException).code === "ENOENT";
      return { store, warnings: missing ? [] : [`cannot read the memory settings in ${path}: ${(err as Error).message}`] };
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) return { store, warnings: [] };
    const { settings, warnings } = parseMemorySettings((body as Record<string, unknown>)[MEMORY_KEY]);
    store.current = settings;
    return { store, warnings: warnings.map((w) => `${path}: ${w}`) };
  }

  settings(): MemorySettings {
    return { embeddings: this.current.embeddings ? { ...this.current.embeddings } : null };
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Changes the settings (`memory_settings_invalid` with the field), written to `config.json` first. */
  set(changes: Partial<MemorySettings>): Promise<MemorySettings> {
    const op = this.tail.catch(() => {}).then(async () => {
      if (!changes || typeof changes !== "object" || Array.isArray(changes)) throw new DaemonError("memory_settings_invalid", { field: "changes" });
      const next = this.settings();
      if (changes.embeddings !== undefined) {
        const e = embeddingsOf(changes.embeddings);
        if (e === undefined) throw new DaemonError("memory_settings_invalid", { field: "embeddings" });
        if (e && this.knownConnection && !this.knownConnection(e.connectionId)) throw new DaemonError("memory_settings_invalid", { field: "connectionId" });
        next.embeddings = e;
      }
      if (JSON.stringify(next) === JSON.stringify(this.current)) return this.settings();
      if (this.path !== undefined) {
        await updateConfig(this.path, (body) => {
          // Other fields of the entry (a later daemon's) stay as they are.
          const old = body[MEMORY_KEY];
          const entry = old && typeof old === "object" && !Array.isArray(old) ? (old as Record<string, unknown>) : {};
          body[MEMORY_KEY] = { ...entry, embeddings: next.embeddings };
        });
      }
      this.current = next;
      for (const l of this.listeners) {
        try {
          l(this.settings());
        } catch (err) {
          console.error("memory settings listener failed:", err);
        }
      }
      return this.settings();
    });
    this.tail = op;
    return op;
  }
}
