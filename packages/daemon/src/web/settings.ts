// Web settings (WEB-135): `web` in `<GREMLIN_HOME>/config.json`, written through `config-file.ts`. The switch and the
// address of the user's SearXNG; `web_search` and `web_fetch` are in the sessions when both are set.
import { readFile } from "node:fs/promises";
import { updateConfig } from "../config-file.ts";
import { DaemonError } from "../errors.ts";
import type { WebSettings } from "../protocol.ts";

export const WEB_KEY = "web";
export const DEFAULT_WEB_SETTINGS: WebSettings = { enabled: true, searxngUrl: null };
const MAX_URL = 2048;

/**
 * A SearXNG address as stored: http or https, a host, no credentials, query or fragment, no trailing slash. undefined
 * when it cannot be one.
 */
export function normalizeSearxngUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const text = raw.trim();
  // A bare `?` or `#` would leave its mark in the address and push `/search` into the query or fragment.
  if (text === "" || text.length > MAX_URL || /[\x00-\x20\x7f?#]/.test(text)) return undefined;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return undefined;
  }
  // No user name or password: the address is shown in the settings, in errors and to the model.
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.hostname === "" || url.search !== "" || url.hash !== "" || url.username || url.password) return undefined;
  return url.href.replace(/\/+$/, "");
}

function urlOf(raw: unknown): string | null | undefined {
  return raw === null ? null : normalizeSearxngUrl(raw);
}

/** The settings of a `web` entry; a wrong field is left at its default, with a warning. */
export function parseWebSettings(raw: unknown): { settings: WebSettings; warnings: string[] } {
  const settings: WebSettings = { ...DEFAULT_WEB_SETTINGS };
  if (raw === undefined) return { settings, warnings: [] };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { settings, warnings: [`"${WEB_KEY}" is not an object`] };
  const r = raw as Record<string, unknown>;
  const warnings: string[] = [];
  if (r.enabled !== undefined) {
    if (typeof r.enabled === "boolean") settings.enabled = r.enabled;
    else warnings.push(`"${WEB_KEY}.enabled" is not true or false`);
  }
  if (r.searxngUrl !== undefined) {
    const u = urlOf(r.searxngUrl);
    if (u === undefined) warnings.push(`"${WEB_KEY}.searxngUrl" is not null or an http(s) address`);
    else settings.searxngUrl = u;
  }
  return { settings, warnings };
}

/** Whether the web tools are on: switched on and a SearXNG address set. */
export const webOn = (s: WebSettings): boolean => s.enabled && s.searxngUrl !== null;

type Listener = (settings: WebSettings) => void;

export class WebSettingsStore {
  private current: WebSettings = { ...DEFAULT_WEB_SETTINGS };
  private readonly listeners = new Set<Listener>();
  private tail: Promise<unknown> = Promise.resolve();

  /** `path` absent: in memory only (tests). */
  constructor(
    private readonly path?: string,
    initial?: Partial<WebSettings>,
  ) {
    if (initial) this.current = { ...this.current, ...initial };
  }

  /** Reads `config.json`; a missing file or key gives the defaults. */
  static async load(path?: string): Promise<{ store: WebSettingsStore; warnings: string[] }> {
    const store = new WebSettingsStore(path);
    if (path === undefined) return { store, warnings: [] };
    let body: unknown;
    try {
      body = JSON.parse(await readFile(path, "utf8"));
    } catch (err) {
      const missing = (err as NodeJS.ErrnoException).code === "ENOENT";
      return { store, warnings: missing ? [] : [`cannot read the web settings in ${path}: ${(err as Error).message}`] };
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) return { store, warnings: [] };
    const { settings, warnings } = parseWebSettings((body as Record<string, unknown>)[WEB_KEY]);
    store.current = settings;
    return { store, warnings: warnings.map((w) => `${path}: ${w}`) };
  }

  settings(): WebSettings {
    return { ...this.current };
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Changes the settings (`web_settings_invalid` with the field), written to `config.json` first. */
  set(changes: Partial<WebSettings>): Promise<WebSettings> {
    const op = this.tail.catch(() => {}).then(async () => {
      if (!changes || typeof changes !== "object" || Array.isArray(changes)) throw new DaemonError("web_settings_invalid", { field: "changes" });
      const next = this.settings();
      if (changes.enabled !== undefined) {
        if (typeof changes.enabled !== "boolean") throw new DaemonError("web_settings_invalid", { field: "enabled" });
        next.enabled = changes.enabled;
      }
      if (changes.searxngUrl !== undefined) {
        // An empty field clears the address.
        const raw = typeof changes.searxngUrl === "string" && changes.searxngUrl.trim() === "" ? null : changes.searxngUrl;
        const u = urlOf(raw);
        if (u === undefined) throw new DaemonError("web_settings_invalid", { field: "searxngUrl" });
        next.searxngUrl = u;
      }
      if (JSON.stringify(next) === JSON.stringify(this.current)) return this.settings();
      if (this.path !== undefined) {
        await updateConfig(this.path, (body) => {
          const old = body[WEB_KEY];
          const entry = old && typeof old === "object" && !Array.isArray(old) ? (old as Record<string, unknown>) : {};
          body[WEB_KEY] = { ...entry, enabled: next.enabled, searxngUrl: next.searxngUrl };
        });
      }
      this.current = next;
      for (const l of this.listeners) {
        try {
          l(this.settings());
        } catch (err) {
          console.error("web settings listener failed:", err);
        }
      }
      return this.settings();
    });
    this.tail = op;
    return op;
  }
}
