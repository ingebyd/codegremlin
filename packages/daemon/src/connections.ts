// Provider connections (SPEC 4.1, 4.4) and their part of `config.json`: pure rules, no I/O but reading the file.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { DaemonError } from "./errors.ts";
import type { ConnectionInfo, ConnectionInput, ConnectionType, ConversationFormat } from "./protocol.ts";
import { connectableUrl, onThisMac, placeOf } from "./server-place.ts";
import { gremlinHome } from "./store.ts";

/** Concurrent runs per connection by default (SPEC 4.4): a local server shares one GPU. */
export const DEFAULT_LOCAL_RUNS = 2;
export const DEFAULT_CLOUD_RUNS = 8;

export type ConnectionKind = "local" | "cloud";

export const CONNECTION_TYPES: readonly ConnectionType[] = ["llama.app", "lmstudio", "omlx", "openai-compatible", "anthropic", "openai"];

/** Where the cloud providers answer when the connection sets no URL (pi-ai's catalog has the same). */
export const CLOUD_URLS: Record<"anthropic" | "openai", string> = {
  anthropic: "https://api.anthropic.com",
  openai: "https://api.openai.com/v1",
};

/** One provider connection as `config.json` keeps it. */
export interface ConnectionConfig {
  id: string;
  /** Absent in entries written before M4: guessed from the URL (`guessType`). */
  type?: ConnectionType;
  /** Shown in "waits for <name>". Default: host and port of `url`, else the id. */
  name?: string;
  /** Base URL: for OpenAI-style servers with `/v1` (`http://127.0.0.1:1234/v1`). Cloud: default `CLOUD_URLS`. */
  url?: string;
  /** Conversation format. Default by type (`defaultFormat`). */
  format?: ConversationFormat;
  /** Concurrent runs on this connection. Default by kind: 2 local, 8 cloud. */
  maxConcurrent?: number;
  /** Reference of the API key in `secrets.json`. Absent: no key. */
  keyRef?: string;
  /**
   * Overrides the kind the type and URL give: set by the user for an OpenAI-compatible server
   * (POLISH-066), or kept from an entry written before M4. Absent: by type and address (`kindOf`).
   */
  kind?: ConnectionKind;
}

/** Formats a connection type may use (SPEC 4.1; cloud: Decisions of `docs/prd/connections.md`). */
export function formatsOf(type: ConnectionType): ConversationFormat[] {
  if (type === "anthropic") return ["messages"];
  if (type === "openai") return ["responses"];
  return ["chat", "responses", "messages"];
}

/** SPEC 4.1: Chat Completions for local servers, Messages for Anthropic, Responses for OpenAI. */
export function defaultFormat(type: ConnectionType): ConversationFormat {
  if (type === "anthropic") return "messages";
  if (type === "openai") return "responses";
  return "chat";
}

/** Type of an entry that names none: by the port of its URL (9931 llama.app, 1234 LM Studio). */
export function guessType(url: string | undefined): ConnectionType {
  try {
    const port = new URL(url ?? "").port;
    if (port === "9931") return "llama.app";
    if (port === "1234") return "lmstudio";
  } catch {
    // Not a URL.
  }
  return "openai-compatible";
}

export function typeOf(c: ConnectionConfig): ConnectionType {
  return c.type ?? guessType(c.url);
}

export function formatOf(c: ConnectionConfig): ConversationFormat {
  return c.format ?? defaultFormat(typeOf(c));
}

export function urlOf(c: ConnectionConfig): string {
  const type = typeOf(c);
  const url = c.url ?? (type === "anthropic" || type === "openai" ? CLOUD_URLS[type] : "");
  return url.replace(/\/+$/, "");
}

/**
 * A model server of the user's own or a cloud provider: its run limit, waiting for it, cache parameters. Anthropic and
 * OpenAI are cloud; an OpenAI-compatible server is local at a loopback or private address and a `*.local` name
 * (CONN-252), else cloud. "Local" does not mean this Mac: what must not leave it asks `isOnThisMac`.
 */
export function kindOf(c: ConnectionConfig | undefined): ConnectionKind {
  if (!c) return "local";
  if (c.kind) return c.kind;
  const type = typeOf(c);
  if (type === "anthropic" || type === "openai") return "cloud";
  if (type === "openai-compatible") {
    return placeOf(urlOf(c)) === "internet" ? "cloud" : "local";
  }
  return "local";
}

/**
 * What is sent to this connection stays on this Mac (CONN-252): the rule of a review without `--connection` and of a
 * `localOnly` session. A server on the local network is another computer.
 */
export function isOnThisMac(c: ConnectionConfig | undefined): boolean {
  return !!c && onThisMac({ kind: kindOf(c), url: urlOf(c) });
}

/** Concurrent runs allowed on a connection: its own setting, else `fallback`, else the kind's default. */
export function connectionLimit(c: ConnectionConfig | undefined, fallback?: number): number {
  const own = c?.maxConcurrent ?? fallback;
  if (own !== undefined) return Math.max(1, Math.floor(own));
  return kindOf(c) === "cloud" ? DEFAULT_CLOUD_RUNS : DEFAULT_LOCAL_RUNS;
}

/** The name clients show for a connection. */
export function connectionName(id: string, c: ConnectionConfig | undefined): string {
  if (c?.name) return c.name;
  // oMLX is named, not addressed (CONN-169): its URL is a port number shared by many programs.
  if (c && typeOf(c) === "omlx") return "oMLX";
  const url = c ? urlOf(c) : "";
  if (url) {
    try {
      return new URL(url).host || id;
    } catch {
      // Not a URL: fall back to the id.
    }
  }
  return id;
}

/** Wire form: never the key, only whether one is set. */
export function connectionInfo(c: ConnectionConfig, fallbackLimit?: number): ConnectionInfo {
  const type = typeOf(c);
  const info: ConnectionInfo = {
    id: c.id,
    type,
    displayName: connectionName(c.id, c),
    url: urlOf(c),
    format: formatOf(c),
    formats: formatsOf(type),
    kind: kindOf(c),
    limit: connectionLimit(c, fallbackLimit),
    hasKey: c.keyRef !== undefined,
  };
  if (c.name) info.name = c.name;
  if (c.maxConcurrent !== undefined) info.maxConcurrent = c.maxConcurrent;
  if (c.kind) info.ownKind = c.kind;
  return info;
}

export function configPath(home: string = gremlinHome()): string {
  return join(home, "config.json");
}

/** Connection ids: a letter or digit first, then letters, digits, `.`, `_`, `-` (the start of a key reference). */
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export function isConnectionId(id: unknown): id is string {
  return typeof id === "string" && ID.test(id);
}

function invalid(field: string, params: Record<string, string> = {}): DaemonError {
  return new DaemonError("connection_invalid", { field, ...params });
}

/** `value` as a connection keeps it, null when it is no http(s) URL. `0.0.0.0` and `[::]` become `127.0.0.1` (CONN-252). */
export function httpUrl(value: string): string | null {
  try {
    const u = new URL(value);
    // Credentials in the URL would land in config.json, in every client's connection list and in logs:
    // a key goes into the key field (secrets.json) instead.
    if (u.username || u.password) return null;
    return u.protocol === "http:" || u.protocol === "https:" ? connectableUrl(value.replace(/\/+$/, "")) : null;
  } catch {
    return null;
  }
}

/**
 * Applies `changes` from a client to `base` (a new connection: `{ id }`) and checks the result.
 * `null` or `""` clears an optional field (name, url of a cloud connection, format, maxConcurrent, kind).
 * The key is not handled here. Throws `connection_invalid` with the field.
 */
export function applyInput(base: ConnectionConfig, changes: ConnectionInput): ConnectionConfig {
  const next: ConnectionConfig = { ...base };
  if (changes.type !== undefined) {
    if (!CONNECTION_TYPES.includes(changes.type as ConnectionType)) throw invalid("type");
    // An old entry's kind no longer says anything about a new type (the same type repeated keeps it).
    if (changes.type !== typeOf(base)) delete next.kind;
    next.type = changes.type;
  }
  if (!next.type) next.type = typeOf(next);
  if (changes.name !== undefined) {
    if (changes.name !== null && typeof changes.name !== "string") throw invalid("name");
    const name = (changes.name ?? "").replace(/[\r\n]+/g, " ").trim();
    if (name) next.name = name;
    else delete next.name;
  }
  if (changes.url !== undefined) {
    if (changes.url !== null && typeof changes.url !== "string") throw invalid("url");
    // An old entry's kind was about the old server.
    const raw = (changes.url ?? "").trim();
    if (connectableUrl(raw.replace(/\/+$/, "")) !== (base.url ?? "")) delete next.kind;
    if (raw) {
      const url = httpUrl(raw);
      if (!url) throw invalid("url");
      next.url = url;
    } else delete next.url;
  }
  if (changes.format !== undefined) {
    if (changes.format === null) delete next.format;
    else if (!(["chat", "responses", "messages"] as unknown[]).includes(changes.format)) throw invalid("format");
    else next.format = changes.format;
  }
  if (changes.maxConcurrent !== undefined) {
    const n = changes.maxConcurrent;
    if (n === null) delete next.maxConcurrent;
    else if (typeof n === "number" && Number.isInteger(n) && n >= 1 && n <= 64) next.maxConcurrent = n;
    else throw invalid("maxConcurrent");
  }
  const type = next.type;
  // After type and URL: a change of either drops the old kind, the one asked for with it stays.
  if (changes.kind !== undefined) {
    if (changes.kind === null) delete next.kind;
    else if (changes.kind !== "local" && changes.kind !== "cloud") throw invalid("kind");
    // Only an OpenAI-compatible server can be either; the other types have their own (SPEC 4.1).
    else if (type !== "openai-compatible") throw invalid("kind", { type });
    else next.kind = changes.kind;
  }
  // Local servers have no default address.
  if (!next.url && type !== "anthropic" && type !== "openai") throw invalid("url");
  // A format the new type does not take falls back to the type's default only when the client did not ask for it.
  if (next.format && !formatsOf(type).includes(next.format)) {
    if (changes.format !== undefined) throw invalid("format", { type });
    delete next.format;
  }
  return next;
}

/** Field order in `config.json`, for a stable, readable file. */
export function serializeConnection(c: ConnectionConfig): Record<string, unknown> {
  const out: Record<string, unknown> = { id: c.id };
  if (c.type) out.type = c.type;
  if (c.name) out.name = c.name;
  if (c.url) out.url = c.url;
  if (c.format) out.format = c.format;
  if (c.maxConcurrent !== undefined) out.maxConcurrent = c.maxConcurrent;
  if (c.keyRef) out.keyRef = c.keyRef;
  if (c.kind) out.kind = c.kind;
  return out;
}

/**
 * Reads the connections from a parsed `config.json` body. A broken entry is skipped (or a broken field
 * dropped) with a warning: the daemon must start. `listed`: the file has a `connections` list at all.
 */
export function parseConnections(body: unknown, path: string): { connections: ConnectionConfig[]; warnings: string[]; listed: boolean } {
  const warnings: string[] = [];
  const list = body && typeof body === "object" ? (body as { connections?: unknown }).connections : undefined;
  if (list === undefined) return { connections: [], warnings, listed: false };
  if (!Array.isArray(list)) {
    warnings.push(`${path}: "connections" is not a list`);
    return { connections: [], warnings, listed: false };
  }
  const connections: ConnectionConfig[] = [];
  const seen = new Set<string>();
  for (const [i, entry] of list.entries()) {
    const e = (entry && typeof entry === "object" ? entry : {}) as Record<string, unknown>;
    const id = typeof e.id === "string" ? e.id.trim() : "";
    if (!id || seen.has(id)) {
      warnings.push(`${path}: connection #${i + 1} has ${id ? `a repeated id "${id}"` : "no id"}, skipped`);
      continue;
    }
    const c: ConnectionConfig = { id };
    if (CONNECTION_TYPES.includes(e.type as ConnectionType)) c.type = e.type as ConnectionType;
    else if (e.type !== undefined) {
      warnings.push(`${path}: connection "${id}" has an unknown type, skipped`);
      continue;
    }
    seen.add(id);
    if (e.kind === "local" || e.kind === "cloud") c.kind = e.kind;
    else if (e.kind !== undefined) warnings.push(`${path}: connection "${id}" has an unknown kind, ignored`);
    if (typeof e.name === "string" && e.name.trim()) c.name = e.name.trim();
    let urlRejected = false;
    if (typeof e.url === "string" && e.url.trim()) {
      const url = httpUrl(e.url.trim());
      if (url) c.url = url;
      else {
        urlRejected = true;
        warnings.push(`${path}: connection "${id}": url is not an http(s) URL without credentials, ignored`);
      }
    }
    if (e.format !== undefined) {
      if ((formatsOf(typeOf(c)) as unknown[]).includes(e.format)) c.format = e.format as ConversationFormat;
      else warnings.push(`${path}: connection "${id}": format does not fit its type, using the default`);
    }
    if (e.maxConcurrent !== undefined) {
      const n = e.maxConcurrent;
      if (typeof n === "number" && Number.isInteger(n) && n >= 1) c.maxConcurrent = n;
      else warnings.push(`${path}: connection "${id}": maxConcurrent must be a whole number from 1, using the default`);
    }
    if (typeof e.keyRef === "string" && e.keyRef) {
      // The key was given for the URL that is refused: it never goes to a default server instead
      // (a cloud provider's public endpoint). The connection runs without it until the URL is fixed.
      if (urlRejected) warnings.push(`${path}: connection "${id}": its key is not used until the url is fixed`);
      else c.keyRef = e.keyRef;
    }
    connections.push(c);
  }
  return { connections, warnings, listed: true };
}

/**
 * Reads the connection settings from `config.json` (SPEC 9). A missing file is no settings; a broken
 * file is no settings with a warning.
 */
export async function loadConnections(path: string = configPath()): Promise<{ connections: ConnectionConfig[]; warnings: string[] }> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") return { connections: [], warnings: [`cannot read ${path}: ${(err as Error).message}`] };
    return { connections: [], warnings: [] };
  }
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch (err) {
    return { connections: [], warnings: [`${path} is not JSON: ${(err as Error).message}`] };
  }
  const { connections, warnings } = parseConnections(body, path);
  return { connections, warnings };
}
