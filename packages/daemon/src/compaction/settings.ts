// Compaction settings (M6): `compaction` in `<GREMLIN_HOME>/config.json`, written through `config-file.ts`.
import { readFile } from "node:fs/promises";
import { updateConfig } from "../config-file.ts";
import { DaemonError } from "../errors.ts";
import type { CompactionMethodId, CompactionSettings } from "../protocol.ts";

export const COMPACTION_KEY = "compaction";
export const DEFAULT_THRESHOLD = 80;
const MIN_THRESHOLD = 10;
const MAX_THRESHOLD = 100;

export const DEFAULT_METHOD: CompactionMethodId = "summary";
const METHODS: readonly CompactionMethodId[] = ["summary", "jev"];

export const DEFAULT_COMPACTION_SETTINGS: CompactionSettings = { threshold: DEFAULT_THRESHOLD, method: DEFAULT_METHOD };

/** The settings of a `compaction` entry; a wrong field is left at its default, with a warning. */
export function parseCompactionSettings(raw: unknown): { settings: CompactionSettings; warnings: string[] } {
  const settings = { ...DEFAULT_COMPACTION_SETTINGS };
  const warnings: string[] = [];
  if (raw === undefined) return { settings, warnings };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { settings, warnings: [`"${COMPACTION_KEY}" is not an object`] };
  const r = raw as Record<string, unknown>;
  if (r.threshold !== undefined) {
    if (isThreshold(r.threshold)) settings.threshold = r.threshold;
    else warnings.push(`"${COMPACTION_KEY}.threshold" is not a number from ${MIN_THRESHOLD} to ${MAX_THRESHOLD}`);
  }
  if (r.method !== undefined) {
    if (isMethod(r.method)) settings.method = r.method;
    else warnings.push(`"${COMPACTION_KEY}.method" is not one of ${METHODS.map((m) => `"${m}"`).join(", ")}`);
  }
  return { settings, warnings };
}

function isMethod(v: unknown): v is CompactionMethodId {
  return typeof v === "string" && (METHODS as readonly string[]).includes(v);
}

function isThreshold(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && v >= MIN_THRESHOLD && v <= MAX_THRESHOLD;
}

type Listener = (settings: CompactionSettings) => void;

export class CompactionSettingsStore {
  private current: CompactionSettings = { ...DEFAULT_COMPACTION_SETTINGS };
  private readonly listeners = new Set<Listener>();
  private tail: Promise<unknown> = Promise.resolve();

  /** `path` absent: in memory only (tests). */
  constructor(private readonly path?: string) {}

  /** Reads `config.json`; a missing file or key gives the defaults. */
  static async load(path?: string): Promise<{ store: CompactionSettingsStore; warnings: string[] }> {
    const store = new CompactionSettingsStore(path);
    if (path === undefined) return { store, warnings: [] };
    let body: unknown;
    try {
      body = JSON.parse(await readFile(path, "utf8"));
    } catch (err) {
      const missing = (err as NodeJS.ErrnoException).code === "ENOENT";
      return { store, warnings: missing ? [] : [`cannot read the compaction settings in ${path}: ${(err as Error).message}`] };
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) return { store, warnings: [] };
    const { settings, warnings } = parseCompactionSettings((body as Record<string, unknown>)[COMPACTION_KEY]);
    store.current = settings;
    return { store, warnings: warnings.map((w) => `${path}: ${w}`) };
  }

  settings(): CompactionSettings {
    return { ...this.current };
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Changes the settings (`compaction_settings_invalid` with the field), written to `config.json` first. */
  set(changes: Partial<CompactionSettings>): Promise<CompactionSettings> {
    const op = this.tail.catch(() => {}).then(async () => {
      if (!changes || typeof changes !== "object" || Array.isArray(changes)) throw new DaemonError("compaction_settings_invalid", { field: "changes" });
      const next = { ...this.current };
      if (changes.threshold !== undefined) {
        if (!isThreshold(changes.threshold)) throw new DaemonError("compaction_settings_invalid", { field: "threshold" });
        next.threshold = changes.threshold;
      }
      if (changes.method !== undefined) {
        if (!isMethod(changes.method)) throw new DaemonError("compaction_settings_invalid", { field: "method" });
        next.method = changes.method;
      }
      if (JSON.stringify(next) === JSON.stringify(this.current)) return this.settings();
      if (this.path !== undefined) {
        await updateConfig(this.path, (body) => {
          // Other fields of the entry (a later daemon's) stay as they are.
          const old = body[COMPACTION_KEY];
          const entry = old && typeof old === "object" && !Array.isArray(old) ? (old as Record<string, unknown>) : {};
          body[COMPACTION_KEY] = { ...entry, threshold: next.threshold, method: next.method };
        });
      }
      this.current = next;
      for (const l of this.listeners) {
        try {
          l(this.settings());
        } catch (err) {
          console.error("compaction settings listener failed:", err);
        }
      }
      return this.settings();
    });
    this.tail = op;
    return op;
  }
}
