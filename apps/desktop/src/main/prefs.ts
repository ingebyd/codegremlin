// Window state the app remembers between launches (GUI-012): the last open session, the order of
// projects in the sidebar and the collapsed ones (POLISH-081), the sidebar mode (POLISH-113), the UI language (POLISH-075), the theme (POLISH-116), automatic update checks (REL-129). Kept in Electron's userData, not in the daemon (docs/prd/gui.md, Decisions).
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isLanguageChoice } from "../shared/language";
import { isThemeChoice } from "../shared/theme";
import { webUrl } from "../shared/webUrl";
import type { BrowserPrefs, DefaultsPrefs, DraftPrefs, ModelRefPrefs, RightPanelPrefs, UiPrefs } from "../shared/api";

const MAX_PROJECTS = 1000;
const MAX_KEYS = 50;
const PREFS_FILE = "ui-state.json";

/**
 * Moves `ui-state.json` from the userData folder of the app before the rename to Code Gremlin
 * (GUI-018) into the current one, when the old file exists and the new one does not. The rest of
 * the old folder (Chromium caches) is left alone.
 */
export function migratePrefsFile(oldDir: string, newDir: string): "moved" | "no-legacy" | "exists" {
  const from = join(oldDir, PREFS_FILE);
  const to = join(newDir, PREFS_FILE);
  if (from === to || !existsSync(from)) return "no-legacy";
  if (existsSync(to)) return "exists";
  mkdirSync(newDir, { recursive: true });
  renameSync(from, to);
  return "moved";
}

/** Keeps only well-formed fields; anything else is dropped. */
export function sanitizePrefs(raw: unknown): UiPrefs {
  const out: UiPrefs = {};
  if (!raw || typeof raw !== "object") return out;
  const r = raw as Record<string, unknown>;
  if (typeof r.lastSessionId === "string" && r.lastSessionId) out.lastSessionId = r.lastSessionId;
  if (Array.isArray(r.projectOrder)) {
    const roots = r.projectOrder.filter((x): x is string => typeof x === "string" && x.length > 0);
    out.projectOrder = [...new Set(roots)].slice(0, MAX_PROJECTS);
  }
  if (Array.isArray(r.collapsedProjects)) {
    const roots = r.collapsedProjects.filter((x): x is string => typeof x === "string" && x.length > 0);
    out.collapsedProjects = [...new Set(roots)].slice(0, MAX_PROJECTS);
  }
  const panel = sanitizeRightPanel(r.rightPanel);
  if (panel) out.rightPanel = panel;
  const drafts = sanitizeDrafts(r.drafts);
  if (drafts) out.drafts = drafts;
  const defaults = sanitizeDefaults(r.defaults);
  if (defaults) out.defaults = defaults;
  // `system` is the default: not written, so the file stays as before the setting existed.
  if (isLanguageChoice(r.language) && r.language !== "system") out.language = r.language;
  // `projects` is the default: not written (POLISH-113).
  if (r.sidebarMode === "chat") out.sidebarMode = "chat";
  // `system` is the default: not written (POLISH-116).
  if (isThemeChoice(r.theme) && r.theme !== "system") out.theme = r.theme;
  // On is the default: only `false` is written (REL-129).
  if (r.autoUpdate === false) out.autoUpdate = false;
  const browser = sanitizeBrowser(r.browser);
  if (browser) out.browser = browser;
  return out;
}

/** The built-in browser (BRW-154): its last address, only an http(s) one. */
function sanitizeBrowser(raw: unknown): BrowserPrefs | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const url = webUrl((raw as Record<string, unknown>).lastUrl);
  return url ? { lastUrl: url } : undefined;
}

const isRef = (x: unknown): x is ModelRefPrefs => {
  if (!x || typeof x !== "object") return false;
  const r = x as Record<string, unknown>;
  return typeof r.connectionId === "string" && r.connectionId.length > 0 && r.connectionId.length <= 200 && typeof r.modelId === "string" && r.modelId.length > 0 && r.modelId.length <= 500;
};

/** Default models of new sessions (CONN-039): a connection id and a model id each. */
function sanitizeDefaults(raw: unknown): DefaultsPrefs | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  const out: DefaultsPrefs = {};
  if (isRef(r.model)) out.model = { connectionId: r.model.connectionId, modelId: r.model.modelId };
  if (isRef(r.chipModel)) out.chipModel = { connectionId: r.chipModel.connectionId, modelId: r.chipModel.modelId };
  return out;
}

const isKey = (x: unknown): x is string => typeof x === "string" && x.length > 0 && x.length <= 64;

/** Right panel state (GUI-015): open, widths per tab (positive whole px), collapsed block ids. */
function sanitizeRightPanel(raw: unknown): RightPanelPrefs | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  const out: RightPanelPrefs = {};
  if (typeof r.open === "boolean") out.open = r.open;
  if (r.widths && typeof r.widths === "object" && !Array.isArray(r.widths)) {
    const widths: Record<string, number> = {};
    for (const [k, v] of Object.entries(r.widths as Record<string, unknown>).slice(0, MAX_KEYS)) {
      if (isKey(k) && typeof v === "number" && Number.isFinite(v) && v > 0 && v < 100000) widths[k] = Math.round(v);
    }
    out.widths = widths;
  }
  if (Array.isArray(r.collapsed)) out.collapsed = [...new Set(r.collapsed.filter(isKey))].slice(0, MAX_KEYS);
  return out;
}

/** Composer drafts (GUI-019): non-empty strings only, session ids as keys. */
function sanitizeDrafts(raw: unknown): DraftPrefs | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  const out: DraftPrefs = {};
  if (typeof r.newSession === "string" && r.newSession) out.newSession = r.newSession;
  if (r.sessions && typeof r.sessions === "object" && !Array.isArray(r.sessions)) {
    const sessions: Record<string, string> = {};
    // No cap on the count: a draft the app shows must come back after a restart.
    for (const [k, v] of Object.entries(r.sessions as Record<string, unknown>)) if (k && typeof v === "string" && v) sessions[k] = v;
    out.sessions = sessions;
  }
  return out;
}

export class PrefsFile {
  private prefs: UiPrefs | undefined;
  constructor(private readonly path: string) {}

  static in(dir: string): PrefsFile {
    return new PrefsFile(join(dir, PREFS_FILE));
  }

  load(): UiPrefs {
    if (!this.prefs) {
      try {
        this.prefs = sanitizePrefs(JSON.parse(readFileSync(this.path, "utf8")));
      } catch {
        this.prefs = {};
      }
    }
    return this.prefs;
  }

  /** Merges `patch` (already sanitized fields win) and writes the file atomically. */
  save(patch: unknown): void {
    const p = patch && typeof patch === "object" ? (patch as Record<string, unknown>) : {};
    const next: Record<string, unknown> = { ...this.load() };
    for (const key of ["lastSessionId", "projectOrder", "collapsedProjects", "rightPanel", "drafts", "defaults", "language", "sidebarMode", "theme", "autoUpdate", "browser"] as const) if (key in p) next[key] = p[key];
    this.prefs = sanitizePrefs(next);
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.prefs));
    renameSync(tmp, this.path);
  }
}
