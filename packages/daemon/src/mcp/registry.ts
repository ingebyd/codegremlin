// The MCP part of `config.json` (MCP-047): global servers (`mcpServers`) and approvals of project servers
// (`mcpApprovals`), with secret values in the key store (`secrets.json`). See `config.ts` for the format.
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { updateConfig } from "../config-file.ts";
import { DaemonError } from "../errors.ts";
import type { KeyStore } from "../keystore.ts";
import type { McpServerInput, McpToolSettings } from "../protocol.ts";
import { APPROVALS_KEY, SERVERS_KEY, TOOLS_KEY, parseToolSettings, applyInput, isConnectorId, isServerName, parseGlobalEntry, serializeEntry, type McpServerConfig } from "./config.ts";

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
}

/** What changed: a global server (`name`, `undefined` entry when removed) or an approval. */
export type McpRegistryChange = { kind: "server"; name: string } | { kind: "approval"; project: string; name: string } | { kind: "settings" };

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
      if (base.connector !== undefined && !opts.managed) throw new DaemonError("connector_managed", { name });
      if (opts.expect !== undefined && JSON.stringify(serializeEntry(opts.expect)) !== JSON.stringify(serializeEntry(base))) throw new DaemonError("mcp_config_changed", { name });
      return this.save(name, base, input);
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

  private async save(name: string, base: McpServerConfig | undefined, input: McpServerInput, connector?: string): Promise<McpServerConfig> {
    const { entry, secrets } = applyInput(base, input);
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
    this.emit({ kind: "server", name });
    return structuredClone(entry);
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

function checkSettings(v: Record<string, unknown>): McpToolSettings {
  const { settings, warning, field } = parseToolSettings(v);
  if (warning) throw new DaemonError("mcp_settings_invalid", { field: field! });
  return settings;
}
