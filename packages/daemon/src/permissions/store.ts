// The permission rules (SPEC 7) and their part of `config.json`: the `permissions` key.
//
//   "permissions": {
//     "defaultMode": "auto",
//     "auto": { "allow": ["ls", ...], "deny": ["rm -rf", ...] },   // only when changed from the defaults
//     "projects": { "/path/to/repo": [{ "id": "...", "kind": "command", "prefix": "bun test", "createdAt": 0 }] }
//   }
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { updateConfig } from "../config-file.ts";
import { DaemonError } from "../errors.ts";
import type { PermissionMode, PermissionRule, PermissionRulesState, ProjectRule } from "../protocol.ts";
import { DEFAULT_ALLOW, DEFAULT_DENY, isValidPattern, patternWords, sameRule } from "./rules.ts";

export const CONFIG_KEY = "permissions";

/** Mode of new root sessions until the user picks another (user decision 2026-11-24: Auto). */
export const DEFAULT_MODE: PermissionMode = "auto";

export function isPermissionMode(v: unknown): v is PermissionMode {
  return v === "ask" || v === "auto" || v === "bypass";
}

type Listener = (state: PermissionRulesState) => void;

export class PermissionRules {
  private defaultMode: PermissionMode = DEFAULT_MODE;
  private allow: string[] = [...DEFAULT_ALLOW];
  private deny: string[] = [...DEFAULT_DENY];
  private readonly projects = new Map<string, ProjectRule[]>();
  private readonly listeners = new Set<Listener>();
  /** Grows with every change: a check that started before a change is checked again. */
  revision = 0;

  /** `path`: the `config.json` to save to; without it the rules live in memory only (tests). */
  constructor(private readonly path?: string) {}

  /** Reads the rules from `config.json`. A broken part is skipped with a warning: the daemon must start. */
  static async load(path: string): Promise<{ rules: PermissionRules; warnings: string[] }> {
    const rules = new PermissionRules(path);
    const warnings: string[] = [];
    let body: Record<string, unknown>;
    try {
      body = await readConfigObject(path);
    } catch (err) {
      warnings.push(`cannot read the permission rules in ${path}: ${(err as Error).message}`);
      return { rules, warnings };
    }
    const raw = body[CONFIG_KEY];
    if (raw === undefined) return { rules, warnings };
    if (!raw || typeof raw !== "object") {
      warnings.push(`${path}: "${CONFIG_KEY}" is not an object, using the defaults`);
      return { rules, warnings };
    }
    const p = raw as Record<string, unknown>;
    if (p.defaultMode !== undefined) {
      if (isPermissionMode(p.defaultMode)) rules.defaultMode = p.defaultMode;
      else warnings.push(`${path}: permissions.defaultMode is not ask, auto or bypass`);
    }
    const auto = p.auto as Record<string, unknown> | undefined;
    for (const list of ["allow", "deny"] as const) {
      const v = auto?.[list];
      if (v === undefined) continue;
      if (Array.isArray(v) && v.every((x) => typeof x === "string" && isValidPattern(x))) rules[list] = v.map(normalizePattern);
      else warnings.push(`${path}: permissions.auto.${list} is not a list of patterns, using the defaults`);
    }
    const projects = p.projects;
    if (projects && typeof projects === "object") {
      for (const [project, list] of Object.entries(projects as Record<string, unknown>)) {
        if (!Array.isArray(list)) continue;
        const good = list.filter(isProjectRule);
        if (good.length < list.length) warnings.push(`${path}: skipped ${list.length - good.length} bad rule(s) of ${project}`);
        if (good.length > 0) rules.projects.set(project, good);
      }
    }
    return { rules, warnings };
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  state(): PermissionRulesState {
    return {
      defaultMode: this.defaultMode,
      auto: { allow: [...this.allow], deny: [...this.deny], defaults: { allow: [...DEFAULT_ALLOW], deny: [...DEFAULT_DENY] } },
      projects: [...this.projects.entries()]
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([project, rules]) => ({ project, rules: rules.map((r) => ({ ...r })) })),
    };
  }

  getDefaultMode(): PermissionMode {
    return this.defaultMode;
  }

  allowList(): readonly string[] {
    return this.allow;
  }

  denyList(): readonly string[] {
    return this.deny;
  }

  projectRules(project: string): readonly ProjectRule[] {
    return this.projects.get(project) ?? [];
  }

  /**
   * Adds rules to a project (skipping ones it has). In effect at once; the promise settles after the
   * save and fails with `config_write_failed` (the rules still hold until the daemon restarts).
   */
  addProjectRules(project: string, rules: readonly PermissionRule[]): Promise<void> {
    const list = [...(this.projects.get(project) ?? [])];
    for (const r of rules) {
      if (list.some((x) => sameRule(x, r))) continue;
      list.push({ ...r, id: randomUUID(), createdAt: Date.now() } as ProjectRule);
    }
    this.projects.set(project, list);
    return this.changed();
  }

  removeProjectRule(project: string, id: string): Promise<void> {
    const list = this.projects.get(project) ?? [];
    const at = list.findIndex((r) => r.id === id);
    if (at < 0) throw new DaemonError("unknown_rule", { id });
    const next = list.filter((_, i) => i !== at);
    if (next.length > 0) this.projects.set(project, next);
    else this.projects.delete(project);
    return this.changed();
  }

  /** Removes every rule of a project (the delete of a session without a folder, POLISH-078). None: nothing changes. */
  removeProject(project: string): Promise<void> {
    if (!this.projects.delete(project)) return Promise.resolve();
    return this.changed();
  }

  /**
   * Moves every rule of `from` to `to` (a session without a folder whose data folder moved, POLISH-084); rules
   * `to` already has stay once. None: nothing changes.
   */
  moveProject(from: string, to: string): Promise<void> {
    const moved = this.projects.get(from);
    if (!moved || from === to) return Promise.resolve();
    const list = [...(this.projects.get(to) ?? [])];
    for (const r of moved) if (!list.some((x) => sameRule(x, r))) list.push(r);
    this.projects.delete(from);
    this.projects.set(to, list);
    return this.changed();
  }

  addAutoRule(list: "allow" | "deny", pattern: string): Promise<void> {
    if (list !== "allow" && list !== "deny") throw new DaemonError("invalid_message");
    if (typeof pattern !== "string" || !isValidPattern(pattern)) throw new DaemonError("invalid_rule", { pattern: String(pattern) });
    const p = normalizePattern(pattern);
    if (!this[list].includes(p)) this[list] = [...this[list], p];
    return this.changed();
  }

  removeAutoRule(list: "allow" | "deny", pattern: string): Promise<void> {
    if (list !== "allow" && list !== "deny") throw new DaemonError("invalid_message");
    const p = typeof pattern === "string" ? normalizePattern(pattern) : "";
    if (!this[list].includes(p)) throw new DaemonError("unknown_rule", { list, pattern: String(pattern) });
    this[list] = this[list].filter((x) => x !== p);
    return this.changed();
  }

  /** Puts a list back to its built-in patterns (POLISH-119). */
  resetAutoRules(list: "allow" | "deny"): Promise<void> {
    if (list !== "allow" && list !== "deny") throw new DaemonError("invalid_message");
    this[list] = [...(list === "allow" ? DEFAULT_ALLOW : DEFAULT_DENY)];
    return this.changed();
  }

  setDefaultMode(mode: PermissionMode): Promise<void> {
    if (!isPermissionMode(mode)) throw new DaemonError("invalid_permission_mode", { mode: String(mode) });
    this.defaultMode = mode;
    return this.changed();
  }

  /** Tells listeners, then saves. */
  private async changed(): Promise<void> {
    this.revision++;
    const state = this.state();
    for (const l of this.listeners) {
      try {
        l(state);
      } catch (err) {
        console.error("permission rules listener failed:", err);
      }
    }
    if (!this.path) return;
    // The shared writer of `config.json`: one write at a time, only this key changes. The rules as they
    // are when the write runs, so a later change is never overwritten by an earlier one.
    await updateConfig(this.path, (body) => {
      body[CONFIG_KEY] = this.toConfig();
    });
  }

  private toConfig(): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    if (this.defaultMode !== DEFAULT_MODE) out.defaultMode = this.defaultMode;
    const auto: Record<string, string[]> = {};
    if (!sameList(this.allow, DEFAULT_ALLOW)) auto.allow = this.allow;
    if (!sameList(this.deny, DEFAULT_DENY)) auto.deny = this.deny;
    if (Object.keys(auto).length > 0) out.auto = auto;
    if (this.projects.size > 0) out.projects = Object.fromEntries(this.projects);
    return out;
  }
}

/** `config.json` as an object; a missing or empty file is `{}`. Throws when it is not a JSON object. */
async function readConfigObject(path: string): Promise<Record<string, unknown>> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw err;
  }
  if (!raw.trim()) return {};
  const body: unknown = JSON.parse(raw);
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error(`${path} is not a JSON object`);
  return body as Record<string, unknown>;
}

function normalizePattern(p: string): string {
  return patternWords(p).join(" ");
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

function isProjectRule(v: unknown): v is ProjectRule {
  if (!v || typeof v !== "object") return false;
  const r = v as Record<string, unknown>;
  if (typeof r.id !== "string" || typeof r.createdAt !== "number") return false;
  if (r.kind === "command") return typeof r.prefix === "string" && isValidPattern(r.prefix);
  if (r.kind === "tool") return typeof r.tool === "string" && r.tool !== "";
  if (r.kind === "mcpTool") return (r.scope === "global" || r.scope === "project") && typeof r.server === "string" && r.server !== "" && typeof r.tool === "string" && r.tool !== "";
  return r.kind === "edit";
}
