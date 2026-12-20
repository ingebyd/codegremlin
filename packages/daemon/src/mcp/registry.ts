// The MCP part of `config.json` (MCP-047): global servers (`mcpServers`) and approvals of project servers
// (`mcpApprovals`), with secret values in the key store (`secrets.json`). See `config.ts` for the format.
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { updateConfig } from "../config-file.ts";
import { DaemonError } from "../errors.ts";
import type { KeyStore } from "../keystore.ts";
import type { McpServerInput, McpToolSettings } from "../protocol.ts";
import { MAX_JSON_TEXT, jsonVersion, parseServersJson, renderServersJson } from "./json-config.ts";
import { APPROVALS_KEY, SERVERS_KEY, TOOLS_KEY, parseToolSettings, applyInput, entryHash, entryKey, isConnectorId, isServerName, parseGlobalEntry, serializeEntry, type McpServerConfig } from "./config.ts";

const NO_KEYS: KeyStore = {
  get: async () => null,
  set: async () => {
    throw new DaemonError("keychain_failed", undefined, "no key store");
  },
  delete: async () => {},
};

export interface McpRegistryOptions {
  /** `<GREMLIN_HOME>/config.json`. Absent: in memory only (tests). */
  path?: string;
  /** Where secret values live. Default: none (storing one fails with `keychain_failed`). */
  keys?: KeyStore;
  /**
   * The project of a path in `projects` (MCP-181): its repository's main folder. Default: the path as it is. A
   * failure keeps the path.
   */
  projectOf?: (path: string) => Promise<string>;
}

/**
 * What changed: a global server (`name`, `undefined` entry when removed; `access`: only its `projects`, MCP-181) or
 * an approval.
 */
/** What `saveJson` changed (or would change, with `dryRun`): server names. */
export interface McpJsonChanges {
  added: string[];
  changed: string[];
  removed: string[];
}

export type McpRegistryChange = { kind: "server"; name: string; access?: true } | { kind: "approval"; project: string; name: string } | { kind: "settings" };

/** Approved versions of one project server's entry kept per project. */
const MAX_APPROVED = 20;

/** A key-store reference of a new secret value: unique, so a replaced value never comes back from a cache. */
function newRef(name: string): string {
  return `mcp/${name}/${randomUUID().slice(0, 8)}`;
}

function refsOf(c: McpServerConfig | undefined): Set<string> {
  return new Set([...Object.values(c?.secretEnv ?? {}), ...Object.values(c?.secretHeaders ?? {})]);
}

/**
 * Global MCP servers and project approvals. Changes run one at a time and are written to `config.json`
 * before they take effect here; a new secret value is stored before the entry that names it, and a
 * replaced one is deleted after.
 */
export class McpRegistry {
  private readonly servers = new Map<string, McpServerConfig>();
  /**
   * project (main folder of the repository) → server name → approved entry hashes, oldest first. Several:
   * worktrees of one repository may hold different versions of an entry, each approved on its own.
   */
  private readonly approvals = new Map<string, Map<string, string[]>>();
  private readonly listeners = new Set<(change: McpRegistryChange) => void>();
  private tail: Promise<unknown> = Promise.resolve();
  private readonly keys: KeyStore;
  /** How MCP tools reach the model (`mcpTools`, MCP-048). */
  private toolSettings: McpToolSettings = parseToolSettings(undefined).settings;

  private constructor(private readonly opts: McpRegistryOptions) {
    this.keys = opts.keys ?? NO_KEYS;
  }

  static inMemory(opts: Omit<McpRegistryOptions, "path"> = {}): McpRegistry {
    return new McpRegistry(opts);
  }

  /** Reads `config.json`. A broken entry is skipped with a warning (and left in the file as it is). */
  static async load(opts: McpRegistryOptions): Promise<{ registry: McpRegistry; warnings: string[] }> {
    const registry = new McpRegistry(opts);
    const warnings: string[] = [];
    if (opts.path === undefined) return { registry, warnings };
    let body: unknown;
    try {
      body = JSON.parse(await readFile(opts.path, "utf8"));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") warnings.push(`cannot read the MCP servers in ${opts.path}: ${(err as Error).message}`);
      return { registry, warnings };
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) return { registry, warnings };
    const b = body as Record<string, unknown>;
    const servers = b[SERVERS_KEY];
    if (servers !== undefined) {
      if (!servers || typeof servers !== "object" || Array.isArray(servers)) warnings.push(`${opts.path}: "${SERVERS_KEY}" is not an object`);
      else {
        for (const [name, raw] of Object.entries(servers)) {
          try {
            if (!isServerName(name)) throw new DaemonError("mcp_server_invalid", { field: "name" });
            registry.servers.set(name, parseGlobalEntry(raw));
          } catch (err) {
            warnings.push(`${opts.path}: MCP server ${JSON.stringify(name)} skipped: ${(err as Error).message}`);
          }
        }
      }
    }
    const tools = parseToolSettings(b[TOOLS_KEY]);
    registry.toolSettings = tools.settings;
    if (tools.warning) warnings.push(`${opts.path}: ${tools.warning}`);
    const approvals = b[APPROVALS_KEY];
    if (approvals && typeof approvals === "object" && !Array.isArray(approvals)) {
      for (const [project, names] of Object.entries(approvals)) {
        if (!names || typeof names !== "object" || Array.isArray(names)) continue;
        const map = new Map<string, string[]>();
        for (const [name, hashes] of Object.entries(names)) {
          const list = (typeof hashes === "string" ? [hashes] : Array.isArray(hashes) ? hashes : []).filter((h): h is string => typeof h === "string" && !!h);
          if (list.length) map.set(name, list);
        }
        if (map.size) registry.approvals.set(project, map);
      }
    }
    // Paths written by hand (MCP-181): each as its repository's main folder, as a change through the daemon stores them.
    // One lookup per path (servers often share a list), so a long config does not hold the start (codex round 2).
    const seen = new Map<string, Promise<string>>();
    for (const c of registry.servers.values()) if (c.projects !== undefined) c.projects = await registry.projectsOf(c.projects, seen);
    for (const [name, c] of registry.servers) {
      for (const ref of refsOf(c)) if (registry.keys.has?.(ref) === false) warnings.push(`MCP server ${name}: a secret value is not in the key store; it starts without it`);
    }
    return { registry, warnings };
  }

  subscribe(listener: (change: McpRegistryChange) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(change: McpRegistryChange): void {
    for (const l of this.listeners) l(change);
  }

  names(): string[] {
    return [...this.servers.keys()];
  }

  get(name: string): McpServerConfig | undefined {
    const c = this.servers.get(name);
    return c ? structuredClone(c) : undefined;
  }

  /** The key store of secret values (also OAuth tokens, MCP-049). */
  get keyStore(): KeyStore {
    return this.keys;
  }

  /** Whether the key store has the value of `ref` (`undefined`: it cannot tell without a read). */
  hasSecret(ref: string): boolean | undefined {
    return this.keys.has?.(ref);
  }

  /**
   * The values of an entry's secrets, by variable or header name. A reference the store has no value for
   * is left out (the server starts without it). Values never leave the daemon.
   */
  async secretsOf(c: McpServerConfig): Promise<{ env: Record<string, string>; headers: Record<string, string> }> {
    const env: Record<string, string> = {};
    const headers: Record<string, string> = {};
    for (const [k, ref] of Object.entries(c.secretEnv ?? {})) {
      const v = await this.keys.get(ref);
      if (v !== null) env[k] = v;
    }
    for (const [k, ref] of Object.entries(c.secretHeaders ?? {})) {
      const v = await this.keys.get(ref);
      if (v !== null) headers[k] = v;
    }
    return { env, headers };
  }

  /** Adds a global server; `connector` (LINK-104): the catalog connector the entry is made for. */
  add(name: string, input: McpServerInput, connector?: string): Promise<McpServerConfig> {
    return this.serial(async () => {
      if (!isServerName(name)) throw new DaemonError("mcp_server_invalid", { field: "name" });
      if (this.servers.has(name)) throw new DaemonError("mcp_server_exists", { name });
      return this.save(name, undefined, input, connector);
    });
  }

  /**
   * Changes a global server. A connector's entry (LINK-104) is refused with `connector_managed` unless the
   * connector commands change it (`managed`), checked on the entry as it is when the change runs.
   */
  update(name: string, input: McpServerInput, opts: { managed?: boolean; expect?: McpServerConfig } = {}): Promise<McpServerConfig> {
    return this.serial(async () => {
      const base = this.servers.get(name);
      if (!base) throw new DaemonError("unknown_mcp_server", { name });
      const accessOnly = !!input && typeof input === "object" && Object.keys(input).every((k) => k === "projects" || k === "direct");
      if (base.connector !== undefined && !opts.managed && !accessOnly) throw new DaemonError("connector_managed", { name });
      if (opts.expect !== undefined && JSON.stringify(serializeEntry(opts.expect)) !== JSON.stringify(serializeEntry(base))) throw new DaemonError("mcp_config_changed", { name });
      // `projects` alone: the rest of the entry as it is, a connector's mark included (`applyInput` drops it from a
      // stdio entry, which a broken connector's may be: it must stay refused, codex round 1).
      return this.save(name, base, input, undefined, accessOnly);
    });
  }

  /**
   * Sets a secret header of a connector's entry (LINK-106) while it is `expect`. One the entry names already gets
   * its new value under the same reference: one write of the key store, nothing left without a reference
   * whatever fails; the entry's instances stop (they start again with it). A new one is added as `update` does.
   */
  setSecretHeader(name: string, header: string, value: string, expect: McpServerConfig): Promise<McpServerConfig> {
    return this.serial(async () => {
      const base = this.servers.get(name);
      if (!base) throw new DaemonError("unknown_mcp_server", { name });
      if (JSON.stringify(serializeEntry(expect)) !== JSON.stringify(serializeEntry(base))) throw new DaemonError("mcp_config_changed", { name });
      const ref = base.secretHeaders?.[header];
      if (ref === undefined) return this.save(name, base, { secretHeaders: { [header]: value } });
      await this.keys.set(ref, value);
      this.emit({ kind: "server", name });
      return structuredClone(base);
    });
  }

  /**
   * Deletes secret headers of a connector's entry (LINK-106) while it is `expect`: the values go from the key
   * store first, and a failure fails the change with the entry still naming them (a later call tries again);
   * then the entry stops naming them. Errors: `unknown_mcp_server`, `mcp_config_changed`, the store's.
   */
  dropSecretHeaders(name: string, headers: string[], expect: McpServerConfig): Promise<McpServerConfig> {
    return this.serial(async () => {
      const base = this.servers.get(name);
      if (!base) throw new DaemonError("unknown_mcp_server", { name });
      if (JSON.stringify(serializeEntry(expect)) !== JSON.stringify(serializeEntry(base))) throw new DaemonError("mcp_config_changed", { name });
      const named = headers.filter((h) => base.secretHeaders?.[h] !== undefined);
      if (!named.length) return structuredClone(base);
      for (const h of named) await this.keys.delete(base.secretHeaders![h]!);
      return this.save(name, base, { secretHeaders: Object.fromEntries(named.map((h) => [h, null])) });
    });
  }

  /** Removes a global server only while its entry is `expect` (a connector's rollback, LINK-104). Returns whether it did. */
  removeIf(name: string, expect: McpServerConfig): Promise<boolean> {
    return this.serial(async () => {
      const base = this.servers.get(name);
      if (!base || JSON.stringify(serializeEntry(expect)) !== JSON.stringify(serializeEntry(base))) return false;
      // The secret values go first, and a failure fails the removal: the entry stays to try again (an
      // entry naming a deleted value starts without it).
      for (const ref of refsOf(base)) await this.keys.delete(ref);
      await this.write((all) => {
        delete all[name];
      });
      this.servers.delete(name);
      this.emit({ kind: "server", name });
      return true;
    });
  }

  remove(name: string): Promise<void> {
    return this.serial(async () => {
      const base = this.servers.get(name);
      if (!base) throw new DaemonError("unknown_mcp_server", { name });
      await this.write((all) => {
        delete all[name];
      });
      this.servers.delete(name);
      await this.dropRefs(refsOf(base));
      this.emit({ kind: "server", name });
    });
  }

  private async save(name: string, base: McpServerConfig | undefined, input: McpServerInput, connector?: string, accessOnly = false): Promise<McpServerConfig> {
    const { entry, secrets } = applyInput(base, input);
    if (accessOnly && base?.connector !== undefined) entry.connector = base.connector;
    if (entry.projects !== undefined) entry.projects = await this.projectsOf(entry.projects);
    if (connector !== undefined) {
      if (!isConnectorId(connector) || entry.type === "stdio") throw new DaemonError("mcp_server_invalid", { field: "connector" });
      entry.connector = connector;
    }
    // New values first, under new references: the file never names a value the store does not have.
    const stored: string[] = [];
    try {
      const put = async (map: "secretEnv" | "secretHeaders", changes: Record<string, string | null>) => {
        for (const [k, v] of Object.entries(changes)) {
          const refs = { ...entry[map] };
          if (v === null) delete refs[k];
          else {
            const ref = newRef(name);
            await this.keys.set(ref, v);
            stored.push(ref);
            refs[k] = ref;
          }
          if (Object.keys(refs).length) entry[map] = refs;
          else delete entry[map];
        }
      };
      await put("secretEnv", secrets.env);
      await put("secretHeaders", secrets.headers);
      await this.write((all) => {
        all[name] = serializeEntry(entry);
      });
    } catch (err) {
      await this.dropRefs(new Set(stored));
      throw err;
    }
    this.servers.set(name, entry);
    // References the entry no longer names (replaced, deleted, or of the transport it left).
    const kept = refsOf(entry);
    await this.dropRefs(new Set([...refsOf(base)].filter((r) => !kept.has(r))));
    // Only who may use it changed (MCP-181): running instances stay where they are still allowed.
    const access = base !== undefined && entryKey(base) === entryKey(entry);
    this.emit(access ? { kind: "server", name, access: true } : { kind: "server", name });
    return structuredClone(entry);
  }

  /** The entries the JSON text shows (MCP-182): all but connectors' (LINK-104), in the registry's order. */
  private editable(): [string, McpServerConfig][] {
    return [...this.servers].filter(([, c]) => c.connector === undefined);
  }

  /**
   * The settings servers as one JSON text (MCP-182, `json-config.ts`): stored secrets as placeholders. `version`
   * goes back with `saveJson`; `connectors`: names of the entries left out (a connector's).
   */
  json(): { text: string; version: string; connectors: string[] } {
    const entries = this.editable();
    return {
      text: renderServersJson(entries),
      version: jsonVersion(entries),
      connectors: [...this.servers].filter(([, c]) => c.connector !== undefined).map(([name]) => name),
    };
  }

  /**
   * Makes the editable entries what `text` says (MCP-182), if they are still those of `version` (else
   * `mcp_json_stale`): new servers added, changed ones replaced, those the text lacks removed; one write of
   * `config.json`. A placeholder keeps its stored secret (also under a new name); a placeholder used twice gets a
   * copy of the value, so each entry owns its own. Each changed server's instances stop as after `update`; an
   * unchanged one keeps running. `dryRun`: only checks and says what would change. Errors: `mcp_json_invalid`,
   * `mcp_json_stale`, the key store's, `config_write_failed`.
   */
  saveJson(text: string, version: string, dryRun = false): Promise<McpJsonChanges> {
    return this.serial(async () => {
      if (typeof text !== "string" || Buffer.byteLength(text) > MAX_JSON_TEXT) throw new DaemonError("mcp_json_invalid", { line: 1, column: 1, reason: "size" });
      const before = this.editable();
      if (version !== jsonVersion(before)) throw new DaemonError("mcp_json_stale");
      const old = new Map(before);
      // The stored references whose value the key store has (one read each where it cannot tell otherwise, codex round 2).
      const present = new Set<string>();
      for (const [, c] of before) for (const ref of refsOf(c)) if (this.keys.has?.(ref) ?? (await this.keys.get(ref)) !== null) present.add(ref);
      const next = parseServersJson(text, {
        // A placeholder names a stored value: one whose value the key store lost names none (codex round 1).
        secretRef: (server, name) => {
          const c = old.get(server);
          const ref = (c?.secretEnv && Object.hasOwn(c.secretEnv, name) ? c.secretEnv[name] : undefined) ?? (c?.secretHeaders && Object.hasOwn(c.secretHeaders, name) ? c.secretHeaders[name] : undefined);
          return ref !== undefined && present.has(ref) ? ref : undefined;
        },
        reserved: (name) => this.servers.get(name)?.connector !== undefined,
      });
      // One lookup per path for the whole text (servers often share a list).
      const seenProjects = new Map<string, Promise<string>>();
      for (const c of next.values()) if (c.projects !== undefined) c.projects = await this.projectsOf(c.projects, seenProjects);
      if (Buffer.byteLength(renderServersJson([...next])) > MAX_JSON_TEXT) throw new DaemonError("mcp_json_invalid", { line: 1, column: 1, reason: "size" });
      // A reference named more than once: its owner keeps it (the entry and name that had it, if they still do; else the
      // first in the text), every other place gets a copy of the value under a new reference (codex round 1).
      const owners = new Map<string, string>();
      const at = (name: string, map: "secretEnv" | "secretHeaders", k: string) => JSON.stringify([name, map, k]);
      for (const [name, c] of old)
        for (const map of ["secretEnv", "secretHeaders"] as const)
          for (const [k, ref] of Object.entries(c[map] ?? {})) if (next.get(name)?.[map]?.[k] === ref) owners.set(ref, at(name, map, k));
      const copies: { name: string; map: "secretEnv" | "secretHeaders"; key: string; ref: string }[] = [];
      for (const [name, c] of next)
        for (const map of ["secretEnv", "secretHeaders"] as const)
          for (const [k, ref] of Object.entries(c[map] ?? {})) {
            if (!owners.has(ref)) owners.set(ref, at(name, map, k));
            else if (owners.get(ref) !== at(name, map, k)) copies.push({ name, map, key: k, ref });
          }
      // A copy is a new reference: its entry changes. Marked so before the comparison, filled in when saved.
      for (const x of copies) next.get(x.name)![x.map]![x.key] = `copy:${x.ref}`;
      const changes: McpJsonChanges = { added: [], changed: [], removed: [] };
      for (const name of old.keys()) if (!next.has(name)) changes.removed.push(name);
      for (const [name, c] of next) {
        const was = old.get(name);
        if (!was) changes.added.push(name);
        else if (!sameEntry(was, c)) changes.changed.push(name);
      }
      if (dryRun) return changes;
      // Only `projects` changed: the old entry with the new list, so what runs keeps its key (codex round 2).
      for (const name of changes.changed) {
        const was = old.get(name)!;
        const now = next.get(name)!;
        if (!sameEntry(was, now, true)) continue;
        const kept: McpServerConfig = { ...was };
        if (now.projects === undefined) delete kept.projects;
        else kept.projects = now.projects;
        if (now.direct) kept.direct = true;
        else delete kept.direct;
        next.set(name, kept);
      }
      const stored: string[] = [];
      try {
        for (const x of copies) {
          const value = await this.keys.get(x.ref);
          const entry = next.get(x.name)!;
          if (value === null) {
            delete entry[x.map]![x.key];
            continue;
          }
          const copy = newRef(x.name);
          await this.keys.set(copy, value);
          stored.push(copy);
          entry[x.map]![x.key] = copy;
        }
        const touched = [...changes.added, ...changes.changed];
        if (changes.removed.length || touched.length) {
          await this.write((all) => {
            for (const name of changes.removed) delete all[name];
            for (const name of touched) all[name] = serializeEntry(next.get(name)!);
          });
        }
      } catch (err) {
        await this.dropRefs(new Set(stored));
        throw err;
      }
      // The registry's order: entries in place, new ones last. An unchanged entry stays the same object (what runs
      // with it is not restarted).
      const changed = new Set(changes.changed);
      const servers = [...this.servers].filter(([name, c]) => c.connector !== undefined || next.has(name)).map(([name, c]): [string, McpServerConfig] => [name, changed.has(name) ? next.get(name)! : c]);
      for (const name of changes.added) servers.push([name, next.get(name)!]);
      this.servers.clear();
      for (const [name, c] of servers) this.servers.set(name, c);
      const kept = new Set([...this.servers.values()].flatMap((c) => [...refsOf(c)]));
      await this.dropRefs(new Set(before.flatMap(([, c]) => [...refsOf(c)]).filter((r) => !kept.has(r))));
      for (const name of changes.removed) this.emit({ kind: "server", name });
      for (const name of changes.added) this.emit({ kind: "server", name });
      for (const name of changes.changed) {
        const access = sameEntry(old.get(name)!, next.get(name)!, true);
        this.emit(access ? { kind: "server", name, access: true } : { kind: "server", name });
      }
      return changes;
    });
  }

  /** `projects` as main folders of their repositories (MCP-181), duplicates dropped. */
  private async projectsOf(paths: string[], seen = new Map<string, Promise<string>>()): Promise<string[]> {
    const of = this.opts.projectOf;
    if (!of) return paths;
    const out: string[] = [];
    // Each path's lookup started at once (side by side), each once.
    for (const p of paths) if (!seen.has(p)) seen.set(p, of(p).catch(() => p));
    for (const p of paths) {
      const project = await seen.get(p)!;
      if (!out.includes(project)) out.push(project);
    }
    return out;
  }

  private async dropRefs(refs: Set<string>): Promise<void> {
    for (const ref of refs) {
      await this.keys.delete(ref).catch((err) => console.warn(`[mcp] cannot delete a secret value of ${ref}:`, (err as Error).message));
    }
  }

  // ---- approvals of project servers ----

  /** Whether a project server is approved with exactly this entry (its hash). */
  isApproved(project: string, name: string, hash: string): boolean {
    return this.approvals.get(project)?.get(name)?.includes(hash) ?? false;
  }

  /** How MCP tools reach the model now. */
  settings(): McpToolSettings {
    return { ...this.toolSettings };
  }

  /** Changes the tool settings (fields checked: `mcp_settings_invalid`), written to `config.json` first. */
  setSettings(changes: Partial<McpToolSettings>): Promise<McpToolSettings> {
    return this.serial(async () => {
      if (!changes || typeof changes !== "object" || Array.isArray(changes)) throw new DaemonError("mcp_settings_invalid", { field: "changes" });
      const next = checkSettings({ ...this.toolSettings, ...changes });
      if (JSON.stringify(next) === JSON.stringify(this.toolSettings)) return this.settings();
      if (this.opts.path !== undefined) {
        await updateConfig(this.opts.path, (body) => {
          body[TOOLS_KEY] = { ...next };
        });
      }
      this.toolSettings = next;
      this.emit({ kind: "settings" });
      return this.settings();
    });
  }

  /** Whether a project server has any approval in the project (any version of its entry). */
  hasApproval(project: string, name: string): boolean {
    return (this.approvals.get(project)?.get(name)?.length ?? 0) > 0;
  }

  /** Approves this version of a project server's entry (the newest `MAX_APPROVED` versions are kept). */
  approve(project: string, name: string, hash: string): Promise<void> {
    return this.serial(async () => {
      const current = this.approvals.get(project)?.get(name) ?? [];
      if (current.includes(hash)) return;
      const next = [...current, hash].slice(-MAX_APPROVED);
      await this.writeApprovals(project, name, next);
      let map = this.approvals.get(project);
      if (!map) this.approvals.set(project, (map = new Map()));
      map.set(name, next);
      this.emit({ kind: "approval", project, name });
    });
  }

  /** Removes every approval of a project server in the project. */
  revoke(project: string, name: string): Promise<void> {
    return this.serial(async () => {
      if (!this.hasApproval(project, name)) return;
      await this.writeApprovals(project, name, null);
      const map = this.approvals.get(project)!;
      map.delete(name);
      if (map.size === 0) this.approvals.delete(project);
      this.emit({ kind: "approval", project, name });
    });
  }

  private async writeApprovals(project: string, name: string, hashes: string[] | null): Promise<void> {
    if (this.opts.path === undefined) return;
    await updateConfig(this.opts.path, (body) => {
      const all = (body[APPROVALS_KEY] && typeof body[APPROVALS_KEY] === "object" && !Array.isArray(body[APPROVALS_KEY]) ? body[APPROVALS_KEY] : {}) as Record<string, Record<string, unknown>>;
      const names = { ...(all[project] && typeof all[project] === "object" ? all[project] : {}) };
      if (hashes === null) delete names[name];
      else names[name] = hashes;
      if (Object.keys(names).length) all[project] = names;
      else delete all[project];
      if (Object.keys(all).length) body[APPROVALS_KEY] = all;
      else delete body[APPROVALS_KEY];
    });
  }

  /** Changes `mcpServers` of the file by name; entries this daemon skipped as broken stay as they are. */
  private async write(change: (all: Record<string, unknown>) => void): Promise<void> {
    if (this.opts.path === undefined) return;
    await updateConfig(this.opts.path, (body) => {
      const cur = body[SERVERS_KEY];
      const all = (cur && typeof cur === "object" && !Array.isArray(cur) ? cur : {}) as Record<string, unknown>;
      change(all);
      if (Object.keys(all).length) body[SERVERS_KEY] = all;
      else delete body[SERVERS_KEY];
    });
  }

  private serial<T>(op: () => Promise<T>): Promise<T> {
    const run = this.tail.catch(() => {}).then(op);
    this.tail = run;
    return run;
  }
}

/** Whether two entries are the same whatever the order of their fields and map keys; `run`: what runs only (no `projects`, no `direct`). */
function sameEntry(a: McpServerConfig, b: McpServerConfig, run = false): boolean {
  const strip = (c: McpServerConfig) => {
    const out = serializeEntry(c);
    if (run) {
      delete out.projects;
      delete out.direct;
    }
    return out;
  };
  return entryHash(strip(a)) === entryHash(strip(b));
}

function checkSettings(v: Record<string, unknown>): McpToolSettings {
  const { settings, warning, field } = parseToolSettings(v);
  if (warning) throw new DaemonError("mcp_settings_invalid", { field: field! });
  return settings;
}
