// The settings MCP servers as one JSON text (MCP-182), in the format of Claude Code and LM Studio:
//
//   { "mcpServers": {
//       "fs":  { "command": "npx", "args": ["-y", "pkg"], "env": { "A": "b", "TOKEN": "<secret:fs/TOKEN>" } },
//       "web": { "type": "http", "url": "https://...", "headers": { "Authorization": "<secret:web/Authorization>" },
//                "projects": ["/path/to/repo"] }
//   } }
//
// A stored secret (`secretEnv`, `secretHeaders`) shows as a placeholder `<secret:SERVER/NAME>` that names it, never
// its value; the placeholder left in place (also under another server or variable name: a rename) keeps the stored
// value. Any other value is stored as typed, as plain `env` / `headers`. Connector entries (LINK-104) are not in the
// text and cannot be named by it: their commands manage them.
import { createHash } from "node:crypto";
import { DaemonError } from "../errors.ts";
import type { McpTransport } from "../protocol.ts";
import { SERVERS_KEY, isServerName, parseGlobalEntry, serializeEntry, type McpServerConfig } from "./config.ts";
import { JsonTextError, readJsonText, type JsonText } from "./json-text.ts";

/** The placeholder of a stored secret: `<secret:SERVER/NAME>` (NAME: a variable or header name). */
export function secretPlaceholder(server: string, name: string): string {
  return `<secret:${server}/${name}>`;
}

const PLACEHOLDER = /^<secret:([^/>]+)\/([^>]+)>$/;

/** Most text `mcp.saveJson` takes. */
export const MAX_JSON_TEXT = 1024 * 1024;

const STDIO_FIELDS = ["type", "command", "args", "env", "timeoutMs", "projects", "direct"] as const;
const HTTP_FIELDS = ["type", "url", "headers", "timeoutMs", "projects", "direct"] as const;

/** The text of the editable entries (`entries`: name and entry, in the order shown). */
export function renderServersJson(entries: readonly (readonly [string, McpServerConfig])[]): string {
  const servers: Record<string, unknown> = {};
  for (const [name, c] of entries) {
    const out: Record<string, unknown> = {};
    if (c.type !== "stdio") out.type = c.type;
    if (c.command !== undefined) out.command = c.command;
    if (c.args?.length) out.args = c.args;
    const env = { ...c.env };
    for (const k of Object.keys(c.secretEnv ?? {})) env[k] = secretPlaceholder(name, k);
    if (Object.keys(env).length) out.env = env;
    if (c.url !== undefined) out.url = c.url;
    const headers = { ...c.headers };
    for (const k of Object.keys(c.secretHeaders ?? {})) headers[k] = secretPlaceholder(name, k);
    if (Object.keys(headers).length) out.headers = headers;
    if (c.timeoutMs !== undefined) out.timeoutMs = c.timeoutMs;
    if (c.projects !== undefined) out.projects = c.projects;
    if (c.direct) out.direct = true;
    servers[name] = out;
  }
  return `${JSON.stringify({ [SERVERS_KEY]: servers }, null, 2)}\n`;
}

/** What the text was made from: `mcp.saveJson` passes it back, so a change made meanwhile is not overwritten. */
export function jsonVersion(entries: readonly (readonly [string, McpServerConfig])[]): string {
  const body = JSON.stringify(entries.map(([name, c]) => [name, serializeEntry(c)]));
  return createHash("sha256").update(body).digest("hex").slice(0, 16);
}

export interface ParseJsonOptions {
  /** The stored reference a placeholder names (its server and variable or header name as the text was made); undefined: none. */
  secretRef(server: string, name: string): string | undefined;
  /** A name the text cannot take (a connector's entry). */
  reserved(name: string): boolean;
}

type Path = (string | number)[];

/**
 * The entries of a JSON text, in its order, each with references in place of the placeholders. Throws
 * `mcp_json_invalid` with params `{ line, column, reason }` and, by reason: `token` (syntax: the character
 * found), `key` (duplicate), `name` (the server), `field` (the field: `env.NAME`, `headers.Name` for one value).
 * Reasons: `syntax`, `end` (the text stops early), `duplicate`, `root` (not an object with `mcpServers`),
 * `servers` (`mcpServers` not an object), `entry` (a server is not an object), `name`, `connector` (a connector's
 * name), `unknown_field`, `transport_field` (a field of the other transport), `field` (a wrong value), `secret`
 * (a placeholder of no stored secret).
 */
export function parseServersJson(text: string, opts: ParseJsonOptions): Map<string, McpServerConfig> {
  let doc: JsonText;
  try {
    doc = readJsonText(text);
  } catch (err) {
    if (!(err instanceof JsonTextError)) throw err;
    const params = { line: err.pos.line, column: err.pos.column, reason: err.reason };
    if (err.reason === "key") throw new DaemonError("mcp_json_invalid", { line: err.pos.line, column: err.pos.column, reason: "unknown_field", field: err.token });
    throw new DaemonError("mcp_json_invalid", err.reason === "duplicate" ? { ...params, key: err.token } : err.reason === "syntax" ? { ...params, token: err.token } : params);
  }
  const fail = (path: Path, reason: string, extra: Record<string, string> = {}): never => {
    const pos = doc.at(path);
    throw new DaemonError("mcp_json_invalid", { line: pos.line, column: pos.column, reason, ...extra });
  };
  const root = doc.value;
  if (!isRecord(root) || root[SERVERS_KEY] === undefined) return fail([], "root");
  for (const k of Object.keys(root)) if (k !== SERVERS_KEY) fail([k], "unknown_field", { field: k });
  const servers = root[SERVERS_KEY];
  if (!isRecord(servers)) return fail([SERVERS_KEY], "servers");
  const out = new Map<string, McpServerConfig>();
  for (const [name, raw] of Object.entries(servers)) {
    const at = [SERVERS_KEY, name];
    if (!isServerName(name)) fail(at, "name", { name });
    if (opts.reserved(name)) fail(at, "connector", { name });
    if (!isRecord(raw)) fail(at, "entry", { name });
    out.set(name, parseEntry(name, raw as Record<string, unknown>, at, opts, fail));
  }
  return out;
}

function parseEntry(name: string, raw: Record<string, unknown>, at: Path, opts: ParseJsonOptions, fail: (path: Path, reason: string, extra?: Record<string, string>) => never): McpServerConfig {
  // No `type`: an address alone is a remote server (Cursor and others write it so), anything else a command. A
  // `type` given is checked before the fields it allows (codex round 1).
  let type: McpTransport;
  if (raw.type === undefined) type = raw.url !== undefined && raw.command === undefined ? "http" : "stdio";
  else if (raw.type === "streamableHttp") type = "http";
  else if (raw.type === "stdio" || raw.type === "http" || raw.type === "sse" || raw.type === "streamable-http") type = raw.type === "streamable-http" ? "http" : raw.type;
  else return fail([...at, "type"], "field", { name, field: "type" });
  const stdio = type === "stdio";
  const allowed: readonly string[] = stdio ? STDIO_FIELDS : HTTP_FIELDS;
  for (const k of Object.keys(raw)) {
    if (allowed.includes(k)) continue;
    const other = (stdio ? HTTP_FIELDS : STDIO_FIELDS) as readonly string[];
    fail([...at, k], other.includes(k) ? "transport_field" : "unknown_field", { name, field: k });
  }
  // Placeholders → references, by the map they are in.
  const split = (field: "env" | "headers"): { plain?: unknown; refs?: Record<string, string> } => {
    const v = raw[field];
    if (!isRecord(v)) return { plain: v };
    const plain: Record<string, unknown> = {};
    const refs: Record<string, string> = {};
    for (const [k, value] of Object.entries(v)) {
      const m = typeof value === "string" ? PLACEHOLDER.exec(value) : null;
      if (!m) {
        plain[k] = value;
        continue;
      }
      const ref = opts.secretRef(m[1]!, m[2]!);
      if (ref === undefined) fail([...at, field, k], "secret", { name, field: `${field}.${k}` });
      refs[k] = ref!;
    }
    return { plain, ...(Object.keys(refs).length ? { refs } : {}) };
  };
  const entry: Record<string, unknown> = { type };
  for (const k of ["command", "args", "url", "timeoutMs", "projects", "direct"]) if (raw[k] !== undefined) entry[k] = raw[k];
  if (raw.env !== undefined) {
    const { plain, refs } = split("env");
    entry.env = plain;
    if (refs) entry.secretEnv = refs;
  }
  if (isRecord(raw.headers)) {
    // A header has no case: two names that differ only in it would send one value (codex round 1).
    const seen = new Set<string>();
    for (const k of Object.keys(raw.headers)) {
      if (seen.has(k.toLowerCase())) fail([...at, "headers", k], "duplicate", { name, key: k });
      seen.add(k.toLowerCase());
    }
  }
  if (raw.headers !== undefined) {
    const { plain, refs } = split("headers");
    entry.headers = plain;
    if (refs) entry.secretHeaders = refs;
  }
  try {
    const c = parseGlobalEntry(entry);
    if (c.env && !Object.keys(c.env).length) delete c.env;
    if (c.headers && !Object.keys(c.headers).length) delete c.headers;
    return c;
  } catch (err) {
    if (!(err instanceof DaemonError) || err.code !== "mcp_server_invalid") throw err;
    const field = String(err.params?.field ?? "type");
    // `secretEnv.X` / `secretHeaders.X`: the value is under `env` / `headers` in the text.
    const shown = field.replace(/^secretEnv\./, "env.").replace(/^secretHeaders\./, "headers.");
    const dot = shown.indexOf(".");
    const path = dot > 0 ? [...at, shown.slice(0, dot), shown.slice(dot + 1)] : [...at, shown];
    return fail(raw[path[2] as string] === undefined ? at : path, "field", { name, field: shown });
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}
