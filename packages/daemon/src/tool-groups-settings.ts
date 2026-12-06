// Tool group settings (TOOL-173): `toolGroups` in `<GREMLIN_HOME>/config.json`, written through `config-file.ts`.
// «Группы с начала сессии»: the groups a new session starts with when its model's window is over `SMALL_WINDOW`.
import { readFile } from "node:fs/promises";
import { updateConfig } from "./config-file.ts";
import { DaemonError } from "./errors.ts";
import type { ToolGroupsSettings } from "./protocol.ts";
import { cleanGroups, isToolGroupName } from "./tool-groups.ts";

export const TOOL_GROUPS_KEY = "toolGroups";
export const DEFAULT_TOOL_GROUPS_SETTINGS: ToolGroupsSettings = { startGroups: [] };

/** The settings of a `toolGroups` entry; a wrong field is left at its default, with a warning. */
export function parseToolGroupsSettings(raw: unknown): { settings: ToolGroupsSettings; warnings: string[] } {
  const settings: ToolGroupsSettings = { startGroups: [] };
  if (raw === undefined) return { settings, warnings: [] };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { settings, warnings: [`"${TOOL_GROUPS_KEY}" is not an object`] };
  const r = raw as Record<string, unknown>;
  const warnings: string[] = [];
  if (r.startGroups !== undefined) {
    if (!Array.isArray(r.startGroups)) warnings.push(`"${TOOL_GROUPS_KEY}.startGroups" is not a list`);
    else {
      settings.startGroups = cleanGroups(r.startGroups);
      const unknown = r.startGroups.filter((g) => !isToolGroupName(g));
      if (unknown.length > 0) warnings.push(`"${TOOL_GROUPS_KEY}.startGroups" has unknown groups: ${unknown.map((g) => JSON.stringify(g)).join(", ")}`);
    }
  }
  return { settings, warnings };
}

type Listener = (settings: ToolGroupsSettings) => void;

export class ToolGroupsSettingsStore {
  private current: ToolGroupsSettings = { startGroups: [] };
  private readonly listeners = new Set<Listener>();
  private tail: Promise<unknown> = Promise.resolve();

  /** `path` absent: in memory only (tests). */
  constructor(
    private readonly path?: string,
    initial?: Partial<ToolGroupsSettings>,
  ) {
    if (initial?.startGroups) this.current = { startGroups: cleanGroups(initial.startGroups) };
  }

  /** Reads `config.json`; a missing file or key gives the defaults. */
  static async load(path?: string): Promise<{ store: ToolGroupsSettingsStore; warnings: string[] }> {
    const store = new ToolGroupsSettingsStore(path);
    if (path === undefined) return { store, warnings: [] };
    let body: unknown;
    try {
      body = JSON.parse(await readFile(path, "utf8"));
    } catch (err) {
      const missing = (err as NodeJS.ErrnoException).code === "ENOENT";
      return { store, warnings: missing ? [] : [`cannot read the tool group settings in ${path}: ${(err as Error).message}`] };
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) return { store, warnings: [] };
    const { settings, warnings } = parseToolGroupsSettings((body as Record<string, unknown>)[TOOL_GROUPS_KEY]);
    store.current = settings;
    return { store, warnings: warnings.map((w) => `${path}: ${w}`) };
  }

  settings(): ToolGroupsSettings {
    return { startGroups: [...this.current.startGroups] };
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Changes the settings (`tool_groups_settings_invalid` with the field), written to `config.json` first. */
  set(changes: Partial<ToolGroupsSettings>): Promise<ToolGroupsSettings> {
    const op = this.tail.catch(() => {}).then(async () => {
      if (!changes || typeof changes !== "object" || Array.isArray(changes)) throw new DaemonError("tool_groups_settings_invalid", { field: "changes" });
      const next = this.settings();
      if (changes.startGroups !== undefined) {
        const raw = changes.startGroups as unknown;
        if (!Array.isArray(raw) || !raw.every(isToolGroupName)) throw new DaemonError("tool_groups_settings_invalid", { field: "startGroups" });
        next.startGroups = cleanGroups(raw);
      }
      if (JSON.stringify(next) === JSON.stringify(this.current)) return this.settings();
      if (this.path !== undefined) {
        await updateConfig(this.path, (body) => {
          const old = body[TOOL_GROUPS_KEY];
          const entry = old && typeof old === "object" && !Array.isArray(old) ? (old as Record<string, unknown>) : {};
          body[TOOL_GROUPS_KEY] = { ...entry, startGroups: next.startGroups };
        });
      }
      this.current = next;
      for (const l of this.listeners) {
        try {
          l(this.settings());
        } catch (err) {
          console.error("tool group settings listener failed:", err);
        }
      }
      return this.settings();
    });
    this.tail = op;
    return op;
  }
}
