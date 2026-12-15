// Image generation settings (IMG-201): `imageGen` in `<GREMLIN_HOME>/config.json`, written through `config-file.ts`.
// For now one field: the folder of a git install of ComfyUI that is not in a typical place (`comfyuiPath`).
import { readFile } from "node:fs/promises";
import { normalize } from "node:path";
import { updateConfig } from "../config-file.ts";
import { platform } from "../platform/index.ts";

export const IMAGE_GEN_KEY = "imageGen";

export interface ImageGenSettings {
  /** Absolute folder of a git ComfyUI (the one with `main.py`), null: only the typical folders are looked at. */
  comfyuiPath: string | null;
}

export const DEFAULT_IMAGE_GEN_SETTINGS: ImageGenSettings = { comfyuiPath: null };

/** An absolute folder as stored (normalized, no trailing slash), undefined when `raw` cannot be one. */
export function normalizeFolder(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const text = raw.trim();
  // eslint-disable-next-line no-control-regex
  if (text === "" || text.length > 4096 || /[\x00-\x1f\x7f]/.test(text) || !platform.paths.isFull(text)) return undefined;
  return platform.paths.trim(normalize(platform.paths.resolve(text, text)));
}

/** The settings of an `imageGen` entry; a wrong field is left at its default, with a warning. */
export function parseImageGenSettings(raw: unknown): { settings: ImageGenSettings; warnings: string[] } {
  const settings: ImageGenSettings = { ...DEFAULT_IMAGE_GEN_SETTINGS };
  if (raw === undefined) return { settings, warnings: [] };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { settings, warnings: [`"${IMAGE_GEN_KEY}" is not an object`] };
  const r = raw as Record<string, unknown>;
  const warnings: string[] = [];
  if (r.comfyuiPath !== undefined && r.comfyuiPath !== null) {
    const p = normalizeFolder(r.comfyuiPath);
    if (p === undefined) warnings.push(`"${IMAGE_GEN_KEY}.comfyuiPath" is not null or an absolute folder`);
    else settings.comfyuiPath = p;
  }
  return { settings, warnings };
}

/** A refused settings change: the field and why. */
export class ImageGenSettingsError extends Error {
  constructor(readonly field: string) {
    super(`invalid image generation setting: ${field}`);
  }
}

type Listener = (settings: ImageGenSettings) => void;

export class ImageGenSettingsStore {
  private current: ImageGenSettings = { ...DEFAULT_IMAGE_GEN_SETTINGS };
  private readonly listeners = new Set<Listener>();
  private tail: Promise<unknown> = Promise.resolve();

  /** `path` absent: in memory only (tests). */
  constructor(
    private readonly path?: string,
    initial?: Partial<ImageGenSettings>,
  ) {
    if (initial?.comfyuiPath) this.current.comfyuiPath = normalizeFolder(initial.comfyuiPath) ?? null;
  }

  /** Reads `config.json`; a missing file or key gives the defaults. */
  static async load(path?: string): Promise<{ store: ImageGenSettingsStore; warnings: string[] }> {
    const store = new ImageGenSettingsStore(path);
    if (path === undefined) return { store, warnings: [] };
    let body: unknown;
    try {
      body = JSON.parse(await readFile(path, "utf8"));
    } catch (err) {
      const missing = (err as NodeJS.ErrnoException).code === "ENOENT";
      return { store, warnings: missing ? [] : [`cannot read the image generation settings in ${path}: ${(err as Error).message}`] };
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) return { store, warnings: [] };
    const { settings, warnings } = parseImageGenSettings((body as Record<string, unknown>)[IMAGE_GEN_KEY]);
    store.current = settings;
    return { store, warnings: warnings.map((w) => `${path}: ${w}`) };
  }

  settings(): ImageGenSettings {
    return { ...this.current };
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Changes the settings (`ImageGenSettingsError` with the field), written to `config.json` first. */
  set(changes: Partial<ImageGenSettings>): Promise<ImageGenSettings> {
    const op = this.tail.catch(() => {}).then(async () => {
      if (!changes || typeof changes !== "object" || Array.isArray(changes)) throw new ImageGenSettingsError("changes");
      const next = this.settings();
      if (changes.comfyuiPath !== undefined) {
        if (changes.comfyuiPath === null) next.comfyuiPath = null;
        else {
          const p = normalizeFolder(changes.comfyuiPath);
          if (p === undefined) throw new ImageGenSettingsError("comfyuiPath");
          next.comfyuiPath = p;
        }
      }
      if (next.comfyuiPath === this.current.comfyuiPath) return this.settings();
      if (this.path !== undefined) {
        await updateConfig(this.path, (body) => {
          const old = body[IMAGE_GEN_KEY];
          const entry = old && typeof old === "object" && !Array.isArray(old) ? (old as Record<string, unknown>) : {};
          body[IMAGE_GEN_KEY] = { ...entry, comfyuiPath: next.comfyuiPath };
        });
      }
      this.current = next;
      for (const l of this.listeners) {
        try {
          l(this.settings());
        } catch (err) {
          console.error("image generation settings listener failed:", err);
        }
      }
      return this.settings();
    });
    this.tail = op;
    return op;
  }
}
