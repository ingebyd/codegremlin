// The daemon's provider connections: `config.json` plus keys in `secrets.json` (SPEC 4.1, 9).
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { updateConfig } from "./config-file.ts";
import {
  applyInput,
  connectionInfo,
  guessType,
  httpUrl,
  isConnectionId,
  kindOf,
  parseConnections,
  serializeConnection,
  typeOf,
  urlOf,
  type ConnectionConfig,
} from "./connections.ts";
import { DaemonError } from "./errors.ts";
import { checkKey, type KeyStore } from "./keystore.ts";
import { LOCAL_CONNECTION_ID } from "./models.ts";
import type { ConnectionInfo, ConnectionInput } from "./protocol.ts";
import { connectableUrl } from "./server-place.ts";

/** Same type and the same origin (scheme, host, port) in effect: a stored key may go there. */
function sameServer(a: ConnectionConfig, b: ConnectionConfig): boolean {
  if (typeOf(a) !== typeOf(b)) return false;
  try {
    return new URL(urlOf(a)).origin === new URL(urlOf(b)).origin;
  } catch {
    return false;
  }
}

/**
 * Reference of a new key in the key store: the connection id plus a random part, unique across key
 * changes, so a cached key never outlives the settings it was stored with.
 */
function newKeyRef(id: string): string {
  return `${id}.${randomUUID().slice(0, 8)}`;
}

const NO_KEYS: KeyStore = {
  get: async () => null,
  set: async () => {
    throw new DaemonError("keychain_failed", undefined, "no key store");
  },
  delete: async () => {},
};

export interface ConnectionRegistryOptions {
  /** `<GREMLIN_HOME>/config.json`. Absent: nothing is read or written (tests, embedded servers). */
  path?: string;
  /** Default: a store that has no keys and takes none (`keychain_failed`). */
  keys?: KeyStore;
  /** `GREMLIN_LLM_URL` (or the default): the implicit `local` connection when the file lists none. */
  llmUrl: string;
  /** Run limit for connections without their own (`SessionManagerOptions.maxConcurrent`). */
  maxConcurrent?: number;
}

/** What changed, for listeners: the new list and whether the default connection is another one now. */
export interface ConnectionsChange {
  connections: ConnectionConfig[];
  defaultChanged: boolean;
  /**
   * The connection `remove` took out. It may be listed again: removing the last connection `local`
   * brings back the implicit one of `GREMLIN_LLM_URL`, a new connection that only shares the id.
   */
  removed?: string;
}

/**
 * Connections of the daemon. When `config.json` lists none, there is one implicit connection `local`
 * from `GREMLIN_LLM_URL`; the first change writes it into the file with the rest, so sessions on
 * `local` keep their connection. An entry `local` without a URL takes `GREMLIN_LLM_URL`.
 * Changes are written to the file before they take effect here; keys go to the key store first.
 */
export class ConnectionRegistry {
  /** Entries as the file has them (the implicit `local`: with its type and URL, as it would be written). */
  private list: ConnectionConfig[] = [];
  /**
   * Keys read from the store, per key reference (`null`: none stored). A new key always gets a new
   * reference, so a cached key never outlives the connection settings it was stored with.
   */
  private readonly keyCache = new Map<string, string | null>();
  /** Connections being removed: no longer offered to new sessions while the file is written. */
  private readonly removing = new Set<string>();
  private readonly listeners = new Set<(change: ConnectionsChange) => void>();
  /** Changes run one at a time: each sees the list the one before left. */
  private tail: Promise<unknown> = Promise.resolve();

  private readonly keys: KeyStore;

  private readonly opts: ConnectionRegistryOptions;

  private constructor(opts: ConnectionRegistryOptions) {
    // `GREMLIN_LLM_URL=http://0.0.0.0:...` means this Mac, as a typed address does (CONN-252).
    this.opts = { ...opts, llmUrl: connectableUrl(opts.llmUrl) };
    this.keys = opts.keys ?? NO_KEYS;
  }

  /** A registry without a file: the implicit `local` of `llmUrl`, changes kept in memory only. */
  static inMemory(opts: Omit<ConnectionRegistryOptions, "path">): ConnectionRegistry {
    const registry = new ConnectionRegistry(opts);
    registry.setList([]);
    return registry;
  }

  /** Reads `config.json`. Broken entries are skipped with warnings; the daemon starts anyway. */
  static async load(opts: ConnectionRegistryOptions): Promise<{ registry: ConnectionRegistry; warnings: string[] }> {
    const registry = new ConnectionRegistry(opts);
    const warnings: string[] = [];
    let body: unknown;
    if (opts.path === undefined) {
      registry.setList([]);
      return { registry, warnings };
    }
    try {
      body = JSON.parse(await readFile(opts.path, "utf8"));
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") warnings.push(err instanceof SyntaxError ? `${opts.path} is not JSON: ${err.message}` : `cannot read ${opts.path}: ${(err as Error).message}`);
    }
    const parsed = parseConnections(body, opts.path);
    warnings.push(...parsed.warnings);
    registry.setList(parsed.connections);
    // A reference without its key (a lost or broken `secrets.json`): the connection has no key.
    for (const c of registry.list) {
      if (c.keyRef && registry.keys.has?.(c.keyRef) === false) warnings.push(`connection ${c.id}: its key is not in the key store; it has no key until one is set`);
    }
    return { registry, warnings };
  }

  /** The implicit `local` of `GREMLIN_LLM_URL`. */
  private implicitLocal(): ConnectionConfig {
    // A local server by definition (SPEC 4.1), whatever host the URL names.
    return { id: LOCAL_CONNECTION_ID, type: guessType(this.opts.llmUrl), url: this.opts.llmUrl, kind: "local" };
  }

  /**
   * No connections: the implicit `local`. A file from before M4 (no entry names a type) that lists
   * others but not `local` keeps the implicit one too: the old daemon always had it, and its sessions
   * are on it. Once M4 has written the file, every entry has a type and a removed `local` stays removed.
   */
  private setList(list: ConnectionConfig[]): void {
    const legacy = list.length > 0 && list.every((c) => c.type === undefined) && !list.some((c) => c.id === LOCAL_CONNECTION_ID);
    if (list.length === 0) this.list = [this.implicitLocal()];
    else this.list = [...(legacy ? [this.implicitLocal()] : []), ...list.map((c) => ({ ...c }))];
  }

  /**
   * A file entry as the daemon uses it: `local` of a local server type without a URL takes
   * `GREMLIN_LLM_URL`. A cloud `local` goes to its provider, never to the local server.
   */
  private view(c: ConnectionConfig): ConnectionConfig {
    if (c.id !== LOCAL_CONNECTION_ID || c.url || c.type === "anthropic" || c.type === "openai") return { ...c };
    return { kind: "local", ...c, type: c.type ?? guessType(this.opts.llmUrl), url: this.opts.llmUrl };
  }

  all(): ConnectionConfig[] {
    return this.list.map((c) => this.view(c));
  }

  get(id: string): ConnectionConfig | undefined {
    const c = this.list.find((x) => x.id === id);
    return c ? this.view(c) : undefined;
  }

  /** A known connection a new session may use (one being removed is not). */
  has(id: string): boolean {
    return !this.removing.has(id) && this.list.some((c) => c.id === id);
  }

  /** The connection of `create` without one: `local` when there is one, else the first. */
  defaultId(): string {
    return this.list.find((c) => c.id === LOCAL_CONNECTION_ID)?.id ?? this.list[0]!.id;
  }

  info(): ConnectionInfo[] {
    return this.all().map((c) => this.wire(c));
  }

  infoOf(id: string): ConnectionInfo {
    return this.wire(this.view(this.raw(id)));
  }

  /** Wire form; a reference whose key the store does not have counts as no key. */
  private wire(c: ConnectionConfig): ConnectionInfo {
    const info = connectionInfo(c, this.opts.maxConcurrent);
    if (c.keyRef && this.keys.has?.(c.keyRef) === false) info.hasKey = false;
    return info;
  }

  subscribe(listener: (change: ConnectionsChange) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** The connection's API key, from the key store once, then from memory; `undefined` when none is set. */
  async apiKey(id: string): Promise<string | undefined> {
    return this.keyOf(this.list.find((x) => x.id === id));
  }

  /**
   * The key of exactly these settings (`get(id)` taken at one moment): a run builds its model and takes
   * its key from the same snapshot, so a key change never pairs a new URL with an old key.
   */
  async keyOf(c: ConnectionConfig | undefined): Promise<string | undefined> {
    const ref = c?.keyRef;
    if (!ref) return undefined;
    // The store's own word wins over the cache: a key it no longer has is not used (and `hasKey` is false).
    if (this.keys.has?.(ref) === false) {
      this.keyCache.delete(ref);
      return undefined;
    }
    if (!this.keyCache.has(ref)) {
      const key = await this.keys.get(ref);
      // Not cached when the reference went meanwhile (rotated or removed).
      if (!this.list.some((x) => x.keyRef === ref)) return key ?? undefined;
      this.keyCache.set(ref, key);
    }
    return this.keyCache.get(ref) ?? undefined;
  }

  /** A new connection; `id` absent: made from the type. Resolves with its wire form. */
  add(id: string | undefined, input: ConnectionInput): Promise<ConnectionInfo> {
    return this.serial(async () => {
      if (!input || typeof input !== "object") throw new DaemonError("invalid_message");
      if (input.type === undefined) throw new DaemonError("connection_invalid", { field: "type" });
      const newId = id === undefined ? this.freeId(String(input.type)) : id;
      if (!isConnectionId(newId)) throw new DaemonError("connection_invalid", { field: "id" });
      if (this.has(newId)) throw new DaemonError("connection_exists", { id: newId });
      const next = applyInput({ id: newId }, input);
      const key = input.apiKey === undefined || input.apiKey === null ? undefined : checkKey(input.apiKey);
      if (key !== undefined) {
        next.keyRef = newKeyRef(newId);
        await this.keys.set(next.keyRef, key);
      }
      try {
        await this.write([...this.list, next]);
      } catch (err) {
        if (next.keyRef) await this.keys.delete(next.keyRef).catch(() => {});
        throw err;
      }
      if (key !== undefined) this.keyCache.set(next.keyRef!, key);
      return this.infoOf(newId);
    });
  }

  /** Changes a connection; `apiKey` string stores a new key, `null` deletes it. */
  update(id: string, changes: ConnectionInput): Promise<ConnectionInfo> {
    return this.serial(async () => {
      if (!changes || typeof changes !== "object") throw new DaemonError("invalid_message");
      const current = this.raw(id);
      const next = applyInput(this.view(current), changes);
      // `local` without a URL of its own keeps following `GREMLIN_LLM_URL` unless the change sets one.
      if (!current.url && changes.url === undefined) delete next.url;
      if (!current.url && changes.url === undefined && changes.type === undefined) {
        if (!current.type) delete next.type;
        // The kind the view gives it (`local`) is not stored, unless the change asks for one.
        if (!current.kind && changes.kind === undefined) delete next.kind;
      }
      // A key belongs to the server it was given for: another origin or type without a new key drops it.
      const dropKey = changes.apiKey === null || (changes.apiKey === undefined && !sameServer(this.view(current), this.view(next)));
      // A new key goes under a fresh account and the file switches URL and key reference in one write,
      // so nothing ever pairs the new key with the old URL (or the old key with the new one). The old
      // key goes only after the write succeeded.
      let staged: { account: string; key: string } | undefined;
      // A key pins the server it was given for: `local` without a URL of its own stops following
      // `GREMLIN_LLM_URL` once it has a key, or a restart with another URL would send the key there.
      // Its kind goes with it (a LAN URL stays local for scheduling); a URL a client could not set
      // (with credentials in it) is refused before the key is stored.
      if (!dropKey && (changes.apiKey !== undefined ? changes.apiKey !== null : next.keyRef) && !next.url) {
        const seen = this.view(next);
        if (seen.url) {
          if (!httpUrl(seen.url)) throw new DaemonError("connection_invalid", { field: "url" });
          next.url = seen.url;
          if (!next.kind && seen.kind) next.kind = seen.kind;
          if (!next.type && seen.type) next.type = seen.type;
        }
      }
      if (dropKey) delete next.keyRef;
      else if (changes.apiKey !== undefined) {
        const key = checkKey(changes.apiKey);
        const account = newKeyRef(id);
        await this.keys.set(account, key);
        staged = { account, key };
        next.keyRef = account;
      }
      try {
        await this.write(this.list.map((c) => (c.id === id ? next : c)));
      } catch (err) {
        if (staged) await this.keys.delete(staged.account).catch(() => {});
        throw err;
      }
      if (staged) this.keyCache.set(staged.account, staged.key);
      if (current.keyRef && current.keyRef !== next.keyRef) {
        this.keyCache.delete(current.keyRef);
        await this.keys.delete(current.keyRef).catch((err) => console.warn(`cannot delete the old key of connection ${id}:`, err));
      }
      return this.infoOf(id);
    });
  }

  /**
   * Removes a connection and its key. `inUse` counts the sessions on it: more than none refuses with
   * `connection_in_use`. The file goes first: a key left behind by a failed delete is only logged.
   */
  remove(id: string, inUse: (id: string) => number): Promise<void> {
    return this.serial(async () => {
      const current = this.raw(id);
      const count = inUse(id);
      if (count > 0) throw new DaemonError("connection_in_use", { id, count });
      // From the check on, no new session may pick it; if the write fails it is offered again.
      this.removing.add(id);
      try {
        await this.write(this.list.filter((c) => c.id !== id), id);
      } finally {
        this.removing.delete(id);
      }
      if (current.keyRef) {
        this.keyCache.delete(current.keyRef);
        await this.keys.delete(current.keyRef).catch((err) => console.warn(`cannot delete the key of connection ${id}:`, err));
      }
    });
  }

  /**
   * A connection as `connections.test` should check it: a saved one, or a draft (`changes` over the
   * saved `id`, or a new one), with the key it would use.
   */
  async draft(id: string | undefined, changes: ConnectionInput | undefined): Promise<{ connection: ConnectionConfig; apiKey?: string }> {
    const saved = id === undefined ? undefined : this.view(this.raw(id));
    if (!changes) {
      if (!saved) throw new DaemonError("invalid_message");
      return { connection: saved, apiKey: await this.apiKey(saved.id) };
    }
    if (typeof changes !== "object") throw new DaemonError("invalid_message");
    if (!saved && changes.type === undefined) throw new DaemonError("connection_invalid", { field: "type" });
    const connection = applyInput(saved ?? { id: "draft" }, changes);
    let apiKey: string | undefined;
    if (typeof changes.apiKey === "string") apiKey = checkKey(changes.apiKey);
    // The stored key only goes to the server it was given for.
    else if (changes.apiKey === undefined && saved && sameServer(saved, connection)) apiKey = await this.apiKey(saved.id);
    return { connection, apiKey };
  }

  /** Kind (local or cloud) of a connection; unknown ones are local. */
  kindOf(id: string): "local" | "cloud" {
    return kindOf(this.get(id));
  }

  private raw(id: string): ConnectionConfig {
    const c = this.list.find((x) => x.id === id);
    if (!c) throw new DaemonError("unknown_connection", { id });
    return { ...c };
  }

  private freeId(type: string): string {
    const base = isConnectionId(type) ? type : "connection";
    if (!this.has(base)) return base;
    for (let n = 2; ; n++) if (!this.has(`${base}-${n}`)) return `${base}-${n}`;
  }

  private serial<T>(op: () => Promise<T>): Promise<T> {
    const run = this.tail.catch(() => {}).then(op);
    this.tail = run;
    return run;
  }

  /** Writes `list` as the file's connections, then makes it the current list and tells listeners. */
  private async write(list: ConnectionConfig[], removed?: string): Promise<void> {
    const before = this.defaultId();
    // Every entry gets its type: the file is in the M4 form from now on, so `setList` never takes it
    // for a file from before M4 again (a removed `local` stays removed).
    const typed = list.map((c) => (c.type ? c : { ...c, type: this.view(c).type ?? typeOf(c) }));
    if (this.opts.path !== undefined) {
      await updateConfig(this.opts.path, (body) => {
        body.connections = typed.map(serializeConnection);
        // A removed connection's model profiles (SPEC 4.3) go in the same write: a crash in between must
        // not leave them for a later connection of the same id (the implicit `local`). `ProfileRegistry`
        // drops them from memory when it hears of the removal.
        if (removed !== undefined && Array.isArray(body.profiles)) {
          const kept = body.profiles.filter((p) => !(p && typeof p === "object" && (p as { connectionId?: unknown }).connectionId === removed));
          if (kept.length > 0) body.profiles = kept;
          else delete body.profiles;
        }
      });
    }
    this.setList(typed);
    const change: ConnectionsChange = { connections: this.all(), defaultChanged: this.defaultId() !== before, ...(removed === undefined ? {} : { removed }) };
    for (const l of this.listeners) {
      try {
        l(change);
      } catch (err) {
        console.error("connections listener failed:", err);
      }
    }
  }
}
