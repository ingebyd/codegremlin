// MCP server entries (MCP-047): the global ones in `config.json` (key `mcpServers`) and the project ones in
// `.mcp.json` (Claude Code's format). Pure parsing and checking; the files are read and written elsewhere.
//
//   config.json:
//     "mcpServers": {
//       "fs":  { "command": "npx", "args": ["-y", "pkg"], "env": { "A": "b" }, "secretEnv": { "TOKEN": "<ref>" } },
//       "web": { "type": "http", "url": "https://...", "headers": { "X": "y" }, "secretHeaders": { "Authorization": "<ref>" } }
//     },
//     "mcpApprovals": { "/path/to/repo": { "fs": ["<configHash>", ...] } }   // approved versions of the entry
//
// A global entry may carry `"projects": ["/path/to/repo", ...]` (MCP-181): it is then available only to the
// sessions of those projects (a project: a repository's main folder, its worktrees included; a folder outside git:
// that folder). No field: global, available everywhere (as every entry before MCP-181). Never an empty list.
//   .mcp.json:
//     { "mcpServers": { "fs": { "command": "...", "args": [...], "env": {...} }, "web": { "type": "http", "url": "...", "headers": {...} } } }
//
// `<ref>` names a value in `secrets.json` (the key store); secret values never go into `config.json`.
import { createHash } from "node:crypto";
import { DaemonError } from "../errors.ts";
import type { McpServerInput, McpToolSettings, McpTransport } from "../protocol.ts";
import { platform } from "../platform/index.ts";

const { paths } = platform;

export const SERVERS_KEY = "mcpServers";
export const APPROVALS_KEY = "mcpApprovals";
/** How MCP tools reach the model (MCP-048): `{ mode, threshold }`. */
export const TOOLS_KEY = "mcpTools";
/** The project file, in the folder a session works in (its worktree or picked folder). */
export const PROJECT_FILE = ".mcp.json";

/** Default timeout of one tool call (the SDK's default request timeout). */
export const DEFAULT_TOOL_TIMEOUT_MS = 60_000;
const MAX_TIMEOUT_MS = 24 * 60 * 60 * 1000;

/**
 * A server entry the daemon can start. Global entries carry references to secret values; project entries
 * carry their values as the file has them.
 */
export interface McpServerConfig {
  type: McpTransport;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  /** Variable name → key-store reference (global only). */
  secretEnv?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  /** Header name → key-store reference (global only). */
  secretHeaders?: Record<string, string>;
  timeoutMs?: number;
  /**
   * Global only (LINK-104): the catalog connector this entry was made for (`github`, `linear`). The
   * connector commands manage it; `mcp.update` refuses it.
   */
  connector?: string;
  /**
   * Global only (MCP-181): the projects (repository main folders, absolute paths) whose sessions get the server.
   * Absent: every session (global). Not part of what runs: a change of it restarts nothing (`entryKey`).
   */
  projects?: string[];
  /**
   * Global only (MCP-183): the server's tools always reach the model as its own tools, also when the rest go through
   * Code Mode, and they do not count toward its threshold. For a server a small model must find without
   * `mcp_search` (a game client's tools). Not part of what runs: a change of it restarts nothing (`entryKey`).
   */
  direct?: true;
}

/** Most projects one entry may name. */
export const MAX_PROJECTS = 200;

/**
 * `projects` of an entry (MCP-181): a non-empty list of absolute paths, each without a trailing slash, no
 * duplicates (order kept). Throws `mcp_server_invalid` (`projects`).
 */
export function checkProjects(v: unknown): string[] {
  if (!Array.isArray(v) || v.length === 0 || v.length > MAX_PROJECTS) throw invalid("projects");
  const out: string[] = [];
  for (const p of v) {
    // eslint-disable-next-line no-control-regex
    if (typeof p !== "string" || !paths.isFull(p) || p.length > 4096 || /[\x00-\x1f]/.test(p)) throw invalid("projects");
    const path = paths.trim(p);
    if (!out.some((o) => paths.key(o) === paths.key(path))) out.push(path);
  }
  return out;
}

/** Whether a session of `project` gets the entry: a global one always, a limited one only in its projects. */
export function availableIn(c: McpServerConfig, project: string | null): boolean {
  return c.projects === undefined || (project !== null && c.projects.some((p) => paths.key(p) === paths.key(project)));
}

/** What the entry runs: the entry without `projects` and `direct` (who may use it and how the model sees its tools change nothing in a running server). */
export function entryKey(c: McpServerConfig): string {
  const { projects: _projects, direct: _direct, ...rest } = c;
  return JSON.stringify(rest);
}

/** A connector id of the catalog (`connector` of an entry). */
export function isConnectorId(id: unknown): id is string {
  return typeof id === "string" && /^[a-z][a-z0-9-]{0,31}$/.test(id);
}

/** A server name: also part of tool names (`mcp__<server>__<tool>`), so plain characters only, no `__`. */
export function isServerName(name: unknown): name is string {
  return typeof name === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(name) && !name.includes("__");
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** RFC 9110 token. */
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

function invalid(field: string): DaemonError {
  return new DaemonError("mcp_server_invalid", { field });
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

/** A value of a variable or header: text without line breaks or NUL (a header could be split by one). */
function plainValue(v: unknown, field: string): string {
  // eslint-disable-next-line no-control-regex
  if (typeof v !== "string" || /[\r\n\x00]/.test(v) || v.length > 32_768) throw invalid(field);
  return v;
}

function checkMap(v: unknown, field: string, names: RegExp): Record<string, string> {
  if (!isRecord(v)) throw invalid(field);
  const out: Record<string, string> = {};
  for (const [k, value] of Object.entries(v)) {
    if (!names.test(k)) throw invalid(`${field}.${k}`);
    out[k] = plainValue(value, `${field}.${k}`);
  }
  return out;
}

function checkUrl(v: unknown): string {
  if (typeof v !== "string") throw invalid("url");
  let url: URL;
  try {
    url = new URL(v.trim());
  } catch {
    throw invalid("url");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw invalid("url");
  return url.href;
}

function checkTimeout(v: unknown): number {
  if (typeof v !== "number" || !Number.isInteger(v) || v < 1000 || v > MAX_TIMEOUT_MS) throw invalid("timeoutMs");
  return v;
}

function checkType(v: unknown): McpTransport {
  if (v === undefined || v === "stdio") return "stdio";
  if (v === "http" || v === "sse") return v;
  // Claude Code also writes "streamable-http" in some versions.
  if (v === "streamable-http") return "http";
  throw invalid("type");
}

/**
 * A `.mcp.json` entry (Claude Code's format: `command`/`args`/`env`, or `type: "http" | "sse"` with
 * `url`/`headers`). Throws `mcp_server_invalid` with the field that is wrong.
 */
export function parseProjectEntry(raw: unknown, variables = true): McpServerConfig {
  if (!isRecord(raw)) throw invalid("type");
  const type = checkType(raw.type);
  const out: McpServerConfig = { type };
  if (type === "stdio") {
    if (typeof raw.command !== "string" || !raw.command.trim()) throw invalid("command");
    out.command = raw.command;
    if (raw.args !== undefined) out.args = checkArgs(raw.args);
    if (raw.env !== undefined) out.env = checkMap(raw.env, "env", ENV_NAME);
  } else {
    // A URL with `${VAR}` is checked once the variables are in (`expandEntry`).
    out.url = variables && typeof raw.url === "string" && hasVariable(raw.url) ? raw.url : checkUrl(raw.url);
    if (raw.headers !== undefined) out.headers = checkMap(raw.headers, "headers", HEADER_NAME);
  }
  return out;
}

function checkArgs(v: unknown): string[] {
  if (!Array.isArray(v) || !v.every((a) => typeof a === "string" && !a.includes("\0"))) throw invalid("args");
  return [...v];
}

/** A global entry of `config.json` as stored (references, not values). Throws `mcp_server_invalid`. */
export function parseGlobalEntry(raw: unknown): McpServerConfig {
  // Global entries get no `${VAR}` (only `.mcp.json` does): their URL is checked here.
  const out = parseProjectEntry(raw, false);
  const r = raw as Record<string, unknown>;
  if (out.type === "stdio" && r.secretEnv !== undefined) out.secretEnv = checkRefs(r.secretEnv, "secretEnv", ENV_NAME);
  if (out.type !== "stdio" && r.secretHeaders !== undefined) out.secretHeaders = checkRefs(r.secretHeaders, "secretHeaders", HEADER_NAME);
  if (r.timeoutMs !== undefined) out.timeoutMs = checkTimeout(r.timeoutMs);
  if (r.connector !== undefined) {
    // A marked entry on another transport is kept (the connector reports it and never starts it).
    if (!isConnectorId(r.connector)) throw invalid("connector");
    out.connector = r.connector;
  }
  if (r.projects !== undefined) out.projects = checkProjects(r.projects);
  if (r.direct !== undefined) {
    if (typeof r.direct !== "boolean") throw invalid("direct");
    if (r.direct) out.direct = true;
  }
  checkOverlap(out);
  return out;
}

function checkRefs(v: unknown, field: string, names: RegExp): Record<string, string> {
  if (!isRecord(v)) throw invalid(field);
  const out: Record<string, string> = {};
  for (const [k, ref] of Object.entries(v)) {
    if (!names.test(k) || typeof ref !== "string" || !ref) throw invalid(`${field}.${k}`);
    out[k] = ref;
  }
  return out;
}

/** A name is either plain or secret. Header names compare without case. */
function checkOverlap(c: McpServerConfig): void {
  for (const k of Object.keys(c.secretEnv ?? {})) if (c.env && k in c.env) throw invalid(`secretEnv.${k}`);
  const plain = new Set(Object.keys(c.headers ?? {}).map((k) => k.toLowerCase()));
  for (const k of Object.keys(c.secretHeaders ?? {})) if (plain.has(k.toLowerCase())) throw invalid(`secretHeaders.${k}`);
}

/** An entry as `config.json` keeps it (field order fixed, empty maps left out). */
export function serializeEntry(c: McpServerConfig): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (c.type !== "stdio") out.type = c.type;
  if (c.command !== undefined) out.command = c.command;
  if (c.args?.length) out.args = c.args;
  if (c.env && Object.keys(c.env).length) out.env = c.env;
  if (c.secretEnv && Object.keys(c.secretEnv).length) out.secretEnv = c.secretEnv;
  if (c.url !== undefined) out.url = c.url;
  if (c.headers && Object.keys(c.headers).length) out.headers = c.headers;
  if (c.secretHeaders && Object.keys(c.secretHeaders).length) out.secretHeaders = c.secretHeaders;
  if (c.timeoutMs !== undefined) out.timeoutMs = c.timeoutMs;
  if (c.connector !== undefined) out.connector = c.connector;
  if (c.projects !== undefined) out.projects = c.projects;
  if (c.direct) out.direct = true;
  return out;
}

/** Secret values of an input, checked; the registry stores them and puts references into the entry. */
export interface SecretChanges {
  env: Record<string, string | null>;
  headers: Record<string, string | null>;
}

/** A secret value: one line of text (the key store's own check, with this field). */
function secretValue(v: unknown, field: string): string | null {
  if (v === null) return null;
  // eslint-disable-next-line no-control-regex
  if (typeof v !== "string" || !v.trim() || v.length > 4096 || /[\x00-\x1f\x7f]/.test(v)) throw invalid(field);
  return v;
}

/**
 * Applies `mcp.add` / `mcp.update` fields to an entry (`base`: the stored one, `undefined` for add).
 * Returns the new entry without the secret changes (references of untouched secrets kept, those of a
 * dropped transport removed) and the secret values to store or delete.
 */
export function applyInput(base: McpServerConfig | undefined, input: McpServerInput): { entry: McpServerConfig; secrets: SecretChanges } {
  if (!isRecord(input)) throw invalid("type");
  const type = input.type === undefined ? (base?.type ?? (input.url !== undefined ? "http" : "stdio")) : checkType(input.type);
  const sameKind = base !== undefined && (base.type === "stdio") === (type === "stdio");
  const entry: McpServerConfig = sameKind ? { ...structuredClone(base), type } : { type };
  if (base?.timeoutMs !== undefined) entry.timeoutMs = base.timeoutMs;
  if (type === "stdio") delete entry.connector;
  const secrets: SecretChanges = { env: {}, headers: {} };
  if (type === "stdio") {
    for (const f of ["url", "headers", "secretHeaders"] as const) if (input[f] !== undefined) throw invalid(f);
    if (input.command !== undefined) {
      if (typeof input.command !== "string" || !input.command.trim()) throw invalid("command");
      entry.command = input.command;
    }
    if (!entry.command) throw invalid("command");
    if (input.args !== undefined) {
      if (input.args === null) delete entry.args;
      else entry.args = checkArgs(input.args);
    }
    if (input.env !== undefined) {
      if (input.env === null) delete entry.env;
      else entry.env = checkMap(input.env, "env", ENV_NAME);
    }
    if (input.secretEnv !== undefined) {
      if (!isRecord(input.secretEnv)) throw invalid("secretEnv");
      for (const [k, v] of Object.entries(input.secretEnv)) {
        if (!ENV_NAME.test(k)) throw invalid(`secretEnv.${k}`);
        secrets.env[k] = secretValue(v, `secretEnv.${k}`);
      }
    }
  } else {
    for (const f of ["command", "args", "env", "secretEnv"] as const) if (input[f] !== undefined) throw invalid(f);
    if (input.url !== undefined) entry.url = checkUrl(input.url);
    if (!entry.url) throw invalid("url");
    if (input.headers !== undefined) {
      if (input.headers === null) delete entry.headers;
      else entry.headers = checkMap(input.headers, "headers", HEADER_NAME);
    }
    if (input.secretHeaders !== undefined) {
      if (!isRecord(input.secretHeaders)) throw invalid("secretHeaders");
      const seen = new Set<string>();
      for (const [k, v] of Object.entries(input.secretHeaders)) {
        if (!HEADER_NAME.test(k)) throw invalid(`secretHeaders.${k}`);
        // Header names have no case: a change of `authorization` replaces (or deletes) the stored `Authorization`.
        if (seen.has(k.toLowerCase())) throw invalid(`secretHeaders.${k}`);
        seen.add(k.toLowerCase());
        const stored = Object.keys(entry.secretHeaders ?? {}).find((x) => x.toLowerCase() === k.toLowerCase());
        if (stored !== undefined && stored !== k) secrets.headers[stored] = null;
        secrets.headers[k] = secretValue(v, `secretHeaders.${k}`);
      }
    }
  }
  if (input.timeoutMs !== undefined) {
    if (input.timeoutMs === null) delete entry.timeoutMs;
    else entry.timeoutMs = checkTimeout(input.timeoutMs);
  }
  // Who may use it is not the transport's: kept across a change of transport.
  if (base?.projects !== undefined) entry.projects = [...base.projects];
  if (input.projects !== undefined) {
    if (input.projects === null) delete entry.projects;
    else entry.projects = checkProjects(input.projects);
  }
  // How the model sees its tools is not the transport's either (MCP-183).
  if (base?.direct) entry.direct = true;
  if (input.direct !== undefined) {
    if (input.direct === null || input.direct === false) delete entry.direct;
    else if (input.direct === true) entry.direct = true;
    else throw invalid("direct");
  }
  // The names the entry will have as secrets once the changes are in (for the overlap check).
  const after: McpServerConfig = { ...entry };
  if (type === "stdio") after.secretEnv = withNames(entry.secretEnv, secrets.env);
  else after.secretHeaders = withNames(entry.secretHeaders, secrets.headers);
  checkOverlap(after);
  return { entry, secrets };
}

function withNames(refs: Record<string, string> | undefined, changes: Record<string, string | null>): Record<string, string> {
  const out = { ...refs };
  for (const [k, v] of Object.entries(changes)) {
    if (v === null) delete out[k];
    else out[k] = "?";
  }
  return out;
}

/** Hash of a `.mcp.json` entry as written (keys sorted), for approvals: any change of the entry changes it. */
export function entryHash(raw: unknown): string {
  return createHash("sha256").update(canonical(raw)).digest("hex").slice(0, 32);
}

function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (isRecord(v)) {
    return `{${Object.keys(v)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v) ?? "null";
}

/** One entry of `.mcp.json`: usable (`config`) or not (`error`), with its hash either way. */
export interface ProjectEntry {
  name: string;
  hash: string;
  config?: McpServerConfig;
  error?: DaemonError;
}

/**
 * The entries of a `.mcp.json` text. A file that is not an object with an `mcpServers` object fails as a
 * whole (`mcp_project_config_invalid`); a bad entry (or name) fails alone.
 */
export function parseProjectFile(text: string, path: string): ProjectEntry[] {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    // Not the parser's message: it may quote a bare word of the file (a header token missing its quotes).
    throw new DaemonError("mcp_project_config_invalid", { path }, "not valid JSON");
  }
  if (!isRecord(body)) throw new DaemonError("mcp_project_config_invalid", { path }, "not a JSON object");
  const servers = body.mcpServers;
  if (servers === undefined) return [];
  if (!isRecord(servers)) throw new DaemonError("mcp_project_config_invalid", { path }, "mcpServers is not an object");
  const out: ProjectEntry[] = [];
  for (const [name, raw] of Object.entries(servers)) {
    const entry: ProjectEntry = { name, hash: entryHash(raw) };
    try {
      if (!isServerName(name)) throw invalid("name");
      entry.config = parseProjectEntry(raw);
    } catch (err) {
      entry.error = err instanceof DaemonError ? err : invalid("type");
    }
    out.push(entry);
  }
  return out;
}

/** Default of the tool settings until the measurement of MCP-053 picks the threshold. */
export const DEFAULT_TOOL_SETTINGS: McpToolSettings = { mode: "auto", threshold: 20 };
const MAX_THRESHOLD = 1000;

/**
 * The `mcpTools` value of `config.json`: defaults for what is absent; a wrong field is replaced by its
 * default with a `warning` naming it (`field`).
 */
export function parseToolSettings(raw: unknown): { settings: McpToolSettings; warning?: string; field?: string } {
  const settings = { ...DEFAULT_TOOL_SETTINGS };
  if (raw === undefined) return { settings };
  if (!isRecord(raw)) return { settings, warning: `"${TOOLS_KEY}" is not an object`, field: "changes" };
  const r = raw;
  if (r.mode !== undefined) {
    if (r.mode !== "auto" && r.mode !== "direct" && r.mode !== "code") return { settings, warning: `"${TOOLS_KEY}.mode" is not auto, direct or code`, field: "mode" };
    settings.mode = r.mode;
  }
  if (r.threshold !== undefined) {
    const t = r.threshold;
    if (typeof t !== "number" || !Number.isInteger(t) || t < 1 || t > MAX_THRESHOLD) return { settings: { ...settings, threshold: DEFAULT_TOOL_SETTINGS.threshold }, warning: `"${TOOLS_KEY}.threshold" is not an integer from 1 to ${MAX_THRESHOLD}`, field: "threshold" };
    settings.threshold = t;
  }
  return { settings };
}

/** `${VAR}` or `${VAR:-default}` (Claude Code's `.mcp.json` syntax). */
const VARIABLE = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g;

/** The same without `g`: `test` keeps no position between calls. */
const ONE_VARIABLE = new RegExp(VARIABLE.source);

function hasVariable(text: string): boolean {
  return ONE_VARIABLE.test(text);
}

/** The variables a project entry takes from the environment (`${VAR}`), by name, sorted: shown before approval. */
export function entryVariables(c: McpServerConfig): string[] {
  const names = new Set<string>();
  const scan = (text: string | undefined) => {
    if (text === undefined) return;
    for (const m of text.matchAll(new RegExp(VARIABLE.source, "g"))) names.add(m[1]!);
  };
  scan(c.command);
  c.args?.forEach(scan);
  Object.values(c.env ?? {}).forEach(scan);
  scan(c.url);
  Object.values(c.headers ?? {}).forEach(scan);
  return [...names].sort();
}

/**
 * A project entry with `${VAR}` and `${VAR:-default}` replaced from `env` (the daemon's environment) in
 * `command`, `args`, `env` values, `url` and `headers` values, as Claude Code does. A variable that is not
 * set and has no default fails with `mcp_env_missing` (params: name, variable); a URL that is not one
 * after the replacement with `mcp_server_invalid` (`url`). `values`: what came from the environment (the
 * log masks them: a `${TOKEN}` is a secret).
 */
export function expandEntry(name: string, c: McpServerConfig, env: Record<string, string | undefined>): { config: McpServerConfig; values: string[] } {
  const values: string[] = [];
  const sub = (text: string): string =>
    text.replace(VARIABLE, (_m, variable: string, fallback: string | undefined) => {
      const v = env[variable];
      if (v !== undefined && v !== "") {
        values.push(v);
        return v;
      }
      if (fallback !== undefined) return fallback;
      if (v !== undefined) return v;
      throw new DaemonError("mcp_env_missing", { name, variable });
    });
  const map = (m: Record<string, string> | undefined) => (m ? Object.fromEntries(Object.entries(m).map(([k, v]) => [k, sub(v)])) : undefined);
  const out: McpServerConfig = { ...c };
  if (c.command !== undefined) out.command = sub(c.command);
  if (c.args) out.args = c.args.map(sub);
  if (c.env) out.env = map(c.env);
  if (c.url !== undefined) out.url = checkUrl(sub(c.url));
  if (c.headers) {
    out.headers = map(c.headers);
    // A value with a line break would split the request's headers.
    for (const [k, v] of Object.entries(out.headers!)) plainValue(v, `headers.${k}`);
  }
  if (c.env) for (const [k, v] of Object.entries(out.env!)) if (v.includes("\0")) throw invalid(`env.${k}`);
  return { config: out, values };
}
