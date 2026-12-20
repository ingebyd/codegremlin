// MCP tools for the model (MCP-048), direct mode: each tool of a session's servers becomes a pi tool
// `mcp__<server>__<tool>` with the server's description and argument schema (made fit for pi and the
// conversation formats), and its result becomes a pi tool result cut like `read`/`bash` output. Errors
// reach the model as plain English text (pi turns a thrown error into an error result).
import { createHash } from "node:crypto";
import type { AgentTool, AgentToolResult } from "@mariozechner/pi-agent-core";
import type { ImageContent, TextContent } from "@mariozechner/pi-ai";
import { Compile } from "typebox/compile";
import { platform } from "../platform/index.ts";
import { homedir } from "node:os";
import { DaemonError } from "../errors.ts";
import type { McpScope, McpToolInfo, McpToolSettings } from "../protocol.ts";
import { formatBytes, MAX_OUTPUT_BYTES, truncateUtf8 } from "../tools/common.ts";
import { createMcpDescribeTool, createMcpSearchTool, type McpCodeTool } from "./codemode.ts";
import { DEFAULT_TOOL_SETTINGS } from "./config.ts";
import type { CallToolResult } from "./instance.ts";
import { assertOwnFolder, folderOf, withConfigFolder, type McpCallExpectation, type McpFolder, type McpManager, type McpSessionServerTools } from "./manager.ts";

/** Prefix of every MCP tool name: `mcp__<server>__<tool>`. */
export const MCP_TOOL_PREFIX = "mcp__";
/** Longest tool name the conversation formats take (OpenAI: 64). */
const MAX_NAME = 64;
/** Images of one result the model gets; more are named in text. */
const MAX_IMAGES = 4;
/** Base64 size of one image the model gets (about 3.7 MB of image). */
const MAX_IMAGE_BASE64 = 5 * 1024 * 1024;
/** Description of a tool as the model sees it. */
const MAX_DESCRIPTION = 2048;
/** `$ref` levels inlined before a schema part becomes "anything". */
const MAX_REF_DEPTH = 8;
/** Schema nodes the inlining may make: a schema whose `$ref`s multiply past it becomes "any object". */
const MAX_SCHEMA_NODES = 20_000;
/** Keywords whose value is data, not a schema: copied as they are. */
const LITERAL = new Set(["const", "enum", "default", "examples", "example"]);

/** What an MCP tool of a session is: for permissions (SPEC 7) and for clients (the call's server and tool). */
export interface McpCallInfo {
  server: string;
  scope: McpScope;
  tool: string;
  /** The server marked the tool `readOnlyHint: true`: Auto lets it through. */
  readOnly: boolean;
  /** The server's entry the tool was listed from (`McpSessionServerTools.revision`). */
  revision?: string;
}

/** The MCP tools of one turn of a session. */
export interface McpToolSet {
  /** What the model gets: each MCP tool (direct), or `mcp_search` and `mcp_describe` (Code Mode). */
  tools: AgentTool<any>[];
  /** pi tool name → server and tool (in Code Mode too: a script's calls are checked by these names). */
  calls: Map<string, McpCallInfo>;
  /** Code Mode this turn (MCP-050): the tools a `script` calls as `mcp.<server>.<tool>(args)`. */
  code?: McpCodeTool[];
  /**
   * Code Mode: each tool as the direct tool it is up to the threshold, by pi name. A tool the model described
   * (`mcp_describe`) joins its tools from the next request until the turn ends (MCP-110).
   */
  direct?: Map<string, AgentTool<any>>;
}

/** Text of an MCP result a script gets (it filters it; the model sees only what the script returns). */
export const MAX_SCRIPT_RESULT_BYTES = 1024 * 1024;

/** Whether the tools go through Code Mode (Decisions): mode `code`, or `auto` over the threshold. None: never. */
export function useCodeMode(settings: McpToolSettings, toolCount: number): boolean {
  if (toolCount === 0) return false;
  return settings.mode === "code" || (settings.mode === "auto" && toolCount > settings.threshold);
}

/**
 * What a script gets from an MCP result: the structured result when the server gave one; else, when the
 * result is text only and the whole text (its parts joined) is one JSON object or array, that value parsed
 * (MCP-056: many servers answer JSON as text); else the text (cut at `MAX_SCRIPT_RESULT_BYTES`, images and
 * the like named in it). A tool error throws its text.
 */
export function scriptValue(result: CallToolResult, server: string, tool: string): unknown {
  const r = toAgentResult(result, server, tool, MAX_SCRIPT_RESULT_BYTES);
  if (result.structuredContent !== undefined) {
    // It goes to the sandbox's worker whole: bounded like the text a script gets.
    const size = Buffer.byteLength(JSON.stringify(result.structuredContent) ?? "", "utf8");
    if (size > MAX_SCRIPT_RESULT_BYTES) {
      throw new Error(`MCP tool "${tool}" of server "${server}": its structured result (${formatBytes(size)}) is larger than a script takes (${formatBytes(MAX_SCRIPT_RESULT_BYTES)})`);
    }
    return result.structuredContent;
  }
  // A script works with text: images are named, not dropped (a direct call shows them to the model).
  const text = r.content
    .map((c) => (c.type === "text" ? c.text : `[image ${c.mimeType}: not available in a script; it reaches the model only in a direct call]`))
    .join("\n");
  const content = Array.isArray(result.content) ? result.content : [];
  const textOnly = content.length > 0 && content.every((c) => (c as { type?: unknown }).type === "text");
  if (!textOnly || r.details?.truncated) return text;
  const parsed = jsonContainer(text);
  return parsed === undefined ? text : parsed;
}

/**
 * Nesting of JSON text parsed for a script: deeper values stay text. The sandbox took 20 000 levels in a
 * check and stalled at 40 000; no real tool result comes near this.
 */
export const MAX_SCRIPT_JSON_DEPTH = 1000;

function depthWithin(v: unknown, max: number): boolean {
  if (v === null || typeof v !== "object") return true;
  if (max <= 0) return false;
  for (const x of Array.isArray(v) ? v : Object.values(v)) if (!depthWithin(x, max - 1)) return false;
  return true;
}

/** `text` parsed when all of it is one JSON object or array; `undefined` otherwise (other JSON included). */
export function jsonContainer(text: string): object | undefined {
  const s = text.trim();
  if (!(s.startsWith("{") && s.endsWith("}")) && !(s.startsWith("[") && s.endsWith("]"))) return undefined;
  try {
    // An integer past 2^53 would change silently (an id `9007199254740993` read as ...992): the text stays.
    let lossy = false;
    const v: unknown = JSON.parse(s, (_k, x: unknown) => {
      if (typeof x === "number" && Number.isInteger(x) && !Number.isSafeInteger(x)) lossy = true;
      return x;
    });
    return !lossy && v !== null && typeof v === "object" && depthWithin(v, MAX_SCRIPT_JSON_DEPTH) ? v : undefined;
  } catch {
    return undefined;
  }
}

/** What the tools call: `McpManager.callTool` (a fake in tests). */
export type McpCaller = (
  folder: McpFolder,
  server: string,
  tool: string,
  args: Record<string, unknown> | undefined,
  opts: { signal?: AbortSignal; expect?: McpCallExpectation },
) => Promise<CallToolResult>;

/** Details of an MCP tool result (for clients and the transcript). */
export interface McpToolDetails {
  server: string;
  tool: string;
  /** Total bytes of the result's text before the cut. */
  bytes: number;
  truncated: boolean;
  /** The server's `structuredContent`, when it fit in the text cap. */
  structured?: unknown;
}

const NAME_PART = /[^A-Za-z0-9_-]/g;

/**
 * The pi name of an MCP tool: `mcp__<server>__<tool>`, with characters outside `[A-Za-z0-9_-]` as `_`
 * (server names are plain already). A name over 64 characters is cut and ends with a hash of the full
 * name, so it stays the same every turn (a «Всегда» rule names it).
 */
export function mcpToolName(server: string, tool: string): string {
  const full = `${MCP_TOOL_PREFIX}${server}__${tool.replace(NAME_PART, "_")}`;
  if (full.length <= MAX_NAME) return full;
  const hash = createHash("sha256").update(`${server}\0${tool}`).digest("hex").slice(0, 8);
  return `${full.slice(0, MAX_NAME - 9)}_${hash}`;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

/** Keywords that only name or link parts of a schema: dropped once local `$ref`s are inlined. */
const DROPPED = new Set(["$schema", "$id", "$defs", "definitions", "$comment", "$anchor", "$dynamicRef", "$dynamicAnchor", "$vocabulary"]);

/** Accepts any arguments: what a schema pi cannot use becomes. */
const ANY_OBJECT = { type: "object", properties: {}, additionalProperties: true } as const;

/**
 * The argument schema of an MCP tool as pi and the conversation formats take it: an object schema with
 * `properties`, local `$ref`s (`#/$defs/...`, `#/definitions/...`) inlined (a recursive one ends as
 * "anything" after a few levels), naming keywords dropped. A schema pi cannot compile, or one whose top is
 * not an object, becomes "any object". `note` gets each simplification (for the log).
 */
export function toolParameters(schema: unknown, note: (what: string) => void = () => {}): Record<string, unknown> {
  if (!isRecord(schema)) {
    note("no schema");
    return { ...ANY_OBJECT };
  }
  const root = schema;
  const resolve = (ref: string): unknown => {
    const m = /^#\/(\$defs|definitions)\/(.+)$/.exec(ref);
    if (!m) return undefined;
    const defs = root[m[1]!];
    const key = m[2]!.replace(/~1/g, "/").replace(/~0/g, "~");
    return isRecord(defs) ? defs[key] : undefined;
  };
  let budget = MAX_SCHEMA_NODES;
  const walk = (node: unknown, depth: number, seen: string[]): unknown => {
    if (--budget < 0) throw new SchemaTooLarge();
    if (Array.isArray(node)) return node.map((x) => walk(x, depth, seen));
    if (!isRecord(node)) return node;
    if (typeof node.$ref === "string") {
      const ref = node.$ref;
      const target = resolve(ref);
      if (target === undefined || seen.includes(ref) || depth >= MAX_REF_DEPTH) {
        note(target === undefined ? `unresolved $ref ${ref}` : `recursive $ref ${ref}`);
        // Keep what the node says besides the reference (its description); anything goes for the rest.
        const rest: Record<string, unknown> = {};
        if (typeof node.description === "string") rest.description = node.description;
        return rest;
      }
      const { $ref: _ref, ...siblings } = node;
      const inlined = walk(target, depth + 1, [...seen, ref]);
      return isRecord(inlined) ? { ...inlined, ...(walk(siblings, depth, seen) as Record<string, unknown>) } : inlined;
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node)) {
      if (DROPPED.has(k)) continue;
      if (LITERAL.has(k)) {
        out[k] = v;
        continue;
      }
      // Maps of names to schemas: walk each value, never treat a property named like a keyword as one.
      if ((k === "properties" || k === "patternProperties" || k === "dependentSchemas") && isRecord(v)) {
        out[k] = Object.fromEntries(Object.entries(v).map(([name, s]) => [name, walk(s, depth, seen)]));
      } else out[k] = walk(v, depth, seen);
    }
    return out;
  };
  let out: Record<string, unknown>;
  try {
    out = walk(root, 0, []) as Record<string, unknown>;
  } catch (err) {
    if (!(err instanceof SchemaTooLarge)) throw err;
    note(`over ${MAX_SCHEMA_NODES} nodes once $refs are inlined`);
    return { ...ANY_OBJECT };
  }
  const type = out.type;
  if (type === undefined && (out.properties !== undefined || out.required !== undefined)) out.type = "object";
  else if (type !== "object") {
    note(`top-level type ${JSON.stringify(type ?? null)} is not "object"`);
    return { ...ANY_OBJECT };
  }
  // Only what every conversation format sends (Anthropic's sends `properties` and `required` alone): pi
  // checks the arguments against this, so the model is never refused by a rule it was not shown.
  const dropped = Object.keys(out).filter((k) => k !== "type" && k !== "properties" && k !== "required");
  if (dropped.length) note(`top-level ${dropped.join(", ")} not sent`);
  out = { type: "object", properties: isRecord(out.properties) ? out.properties : {}, ...(Array.isArray(out.required) ? { required: out.required } : {}) };
  try {
    Compile(out as never);
  } catch (err) {
    note(`schema pi cannot use: ${(err as Error).message}`);
    return { ...ANY_OBJECT };
  }
  return out;
}

class SchemaTooLarge extends Error {}

/** A thrown error for the model: plain English, what happened and what to do. */
export function mcpErrorText(err: unknown, server: string, tool: string): string {
  const where = `MCP tool "${tool}" of server "${server}"`;
  if (!(err instanceof DaemonError)) return `${where} failed: ${err instanceof Error ? err.message : String(err)}`;
  const detail = err.detail ? `: ${err.detail}` : "";
  switch (err.code) {
    case "aborted":
      return "Aborted: the session was stopped";
    case "mcp_timeout":
      return `${where} did not answer within ${Math.round(Number(err.params?.timeoutMs ?? 0) / 1000)} s; the call was cancelled. Try again with less work, or continue without it.`;
    case "mcp_server_exited":
      return `${where} failed: the server stopped while answering. It restarts by itself; you may try once more.`;
    case "mcp_unavailable":
      return `${where} is unavailable: the server failed to start and is paused${detail}. Continue without it or tell the user.`;
    case "mcp_start_failed":
      return `${where} is unavailable: the server could not start${detail}. Tell the user; do not retry.`;
    case "mcp_unauthorized":
      return `${where} is unavailable: the server needs the user to log in. Tell the user; do not retry.`;
    case "mcp_needs_approval":
      return `${where} is unavailable: the project's server is not approved by the user. Tell the user; do not retry.`;
    case "unknown_mcp_server":
      return `${where} is unavailable: the server is no longer configured. Continue without it.`;
    case "mcp_request_failed":
      return `${where} failed: the server answered with an error${detail}. Check the arguments against the tool's schema.`;
    case "mcp_server_changed":
      return `${where} was not called: the server changed since this turn's tools were listed. Its current tools come with the next turn; tell the user if it matters.`;
    case "shutting_down":
      return `${where} was not called: the app is shutting down.`;
    default:
      return `${where} failed (${err.code})${detail}`;
  }
}

function sameJson(text: string, value: unknown): boolean {
  try {
    return JSON.stringify(JSON.parse(text)) === JSON.stringify(value);
  } catch {
    return false;
  }
}

/**
 * An MCP tool result as a pi tool result: text, images, embedded resources and links in order; the
 * `structuredContent` as JSON when the server gave no text. Text over `MAX_OUTPUT_BYTES` keeps its head
 * with a note, as `read` does. A tool error (`isError`) is thrown with its text, so the model reads it as
 * the call's error.
 */
export function toAgentResult(result: CallToolResult, server: string, tool: string, maxBytes = MAX_OUTPUT_BYTES): AgentToolResult<McpToolDetails> {
  // Blocks in the server's order (a caption stays next to its picture); neighbouring texts joined.
  const parts: (TextContent | ImageContent)[] = [];
  const texts: string[] = [];
  let images = 0;
  const pushText = (t: string) => {
    texts.push(t);
    const last = parts.at(-1);
    if (last?.type === "text") last.text += `\n${t}`;
    // After a picture: its own line, as clients join the text blocks.
    else parts.push({ type: "text", text: parts.some((p) => p.type === "text") ? `\n${t}` : t });
  };
  const content = Array.isArray(result.content) ? result.content : [];
  for (const raw of content) {
    const c = raw as Record<string, unknown>;
    switch (c.type) {
      case "text":
        pushText(String(c.text ?? ""));
        break;
      case "image": {
        const data = typeof c.data === "string" ? c.data : "";
        const mimeType = typeof c.mimeType === "string" ? c.mimeType : "image/png";
        if (images < MAX_IMAGES && data.length > 0 && data.length <= MAX_IMAGE_BASE64) {
          images++;
          parts.push({ type: "image", data, mimeType });
        } else pushText(`[image ${mimeType}, ${formatBytes(Math.floor((data.length * 3) / 4))}: not shown]`);
        break;
      }
      case "audio":
        pushText(`[audio ${String(c.mimeType ?? "")}: not shown]`);
        break;
      case "resource": {
        const r = isRecord(c.resource) ? c.resource : {};
        const head = `[resource ${String(r.uri ?? "")}${r.mimeType ? ` (${String(r.mimeType)})` : ""}]`;
        if (typeof r.text === "string") pushText(`${head}\n${r.text}`);
        else pushText(`${head} binary, ${formatBytes(Math.floor((String(r.blob ?? "").length * 3) / 4))}: not shown`);
        break;
      }
      case "resource_link":
        pushText(`[resource link ${String(c.uri ?? "")}${c.name ? ` "${String(c.name)}"` : ""}${c.description ? `: ${String(c.description)}` : ""}]`);
        break;
      default:
        pushText(`[${String(c.type)} content: not shown]`);
    }
  }
  const structured = result.structuredContent;
  // The structured result reaches the model as JSON, unless a text block already is that JSON.
  if (structured !== undefined && !texts.some((t) => sameJson(t, structured))) pushText(JSON.stringify(structured, null, 2));
  const text = texts.join("\n");
  if (result.isError) throw new Error(`${`MCP tool "${tool}" of server "${server}" returned an error`}${text ? `:\n${truncateUtf8(text, maxBytes)}` : "."}`);
  const bytes = Buffer.byteLength(text, "utf8");
  const truncated = bytes > maxBytes;
  let out = parts;
  if (truncated) {
    // The text's head up to `maxBytes` over all text blocks; the pictures stay in their places.
    let left = maxBytes;
    out = [];
    for (const p of parts) {
      if (p.type === "image") out.push(p);
      else if (left > 0) {
        const size = Buffer.byteLength(p.text, "utf8");
        out.push(size > left ? { type: "text", text: truncateUtf8(p.text, left) } : p);
        left = Math.max(0, left - size - 1);
      }
    }
    const note = `[output truncated: showing first ${formatBytes(maxBytes)} of ${formatBytes(bytes)}]`;
    const last = out.at(-1);
    if (last?.type === "text") out[out.length - 1] = { type: "text", text: `${last.text}\n${note}` };
    else out.push({ type: "text", text: out.length > 0 ? `\n${note}` : note });
  }
  if (out.length === 0) out = [{ type: "text", text: "(no output)" }];
  const details: McpToolDetails = { server, tool, bytes, truncated };
  // Kept for clients only while it is small (the transcript is saved).
  if (structured !== undefined && Buffer.byteLength(JSON.stringify(structured), "utf8") <= maxBytes) details.structured = structured;
  return { content: out, details };
}

/** Lines already logged: the tool set is built every turn, the same note once is enough. */
const logged = new Set<string>();

function warnOnce(line: string): void {
  if (logged.has(line)) return;
  if (logged.size >= 1000) logged.clear();
  logged.add(line);
  console.warn(line);
}

/**
 * The pi tools of a session's MCP servers for one turn. Up to the threshold (mode `auto`) or in mode
 * `direct` each tool is a tool of the model; in mode `code`, or `auto` over the threshold, the model gets
 * Code Mode (`mcp_search`, `mcp_describe`, and `script` from the session) and the tools are in `code`. A server
 * marked `direct` (MCP-183) is outside both: its tools are always the model's own and do not count toward the threshold.
 */
export function buildMcpTools(
  servers: McpSessionServerTools[],
  folder: McpFolder,
  call: McpCaller,
  settings: McpToolSettings = DEFAULT_TOOL_SETTINGS,
  log: (line: string) => void = warnOnce,
): McpToolSet {
  const tools: AgentTool<any>[] = [];
  const code: McpCodeTool[] = [];
  // Tools of servers marked `direct` (MCP-183): the model's own tools in Code Mode too, out of its search and threshold.
  const pinned: AgentTool<any>[] = [];
  const calls = new Map<string, McpCallInfo>();
  for (const s of servers) {
    if (s.error) log(`[mcp] ${folder.root}: server ${s.name} has no tools this turn: ${s.error.code}${s.error.detail ? `: ${s.error.detail}` : ""}`);
    for (const t of s.tools) {
      const name = mcpToolName(s.name, t.name);
      if (calls.has(name)) {
        log(`[mcp] ${folder.root}: tool ${t.name} of ${s.name} skipped: its name ${name} is taken`);
        continue;
      }
      calls.set(name, { server: s.name, scope: s.scope, tool: t.name, readOnly: t.annotations?.readOnlyHint === true, ...(s.revision ? { revision: s.revision } : {}) });
      const expect: McpCallExpectation = { scope: s.scope, ...(s.revision ? { revision: s.revision } : {}), ...(t.annotations?.readOnlyHint === true ? { readOnly: true } : {}) };
      const direct = agentTool(name, s.name, t, folder, call, log, expect);
      if (s.direct) {
        pinned.push(direct);
        continue;
      }
      tools.push(direct);
      code.push(codeTool(name, s.name, s.scope, t, direct.parameters as Record<string, unknown>, folder, call, expect));
    }
  }
  if (!useCodeMode(settings, tools.length)) return { tools: [...tools, ...pinned], calls };
  return { tools: [createMcpSearchTool(code), createMcpDescribeTool(code), ...pinned], calls, code, direct: new Map(tools.map((t) => [t.name, t])) };
}

function codeTool(
  name: string,
  server: string,
  scope: McpScope,
  t: McpToolInfo,
  parameters: Record<string, unknown>,
  folder: McpFolder,
  call: McpCaller,
  expect: McpCallExpectation,
): McpCodeTool {
  const notes: string[] = [];
  const output = t.outputSchema ? toolParameters(t.outputSchema, (n) => notes.push(n)) : undefined;
  return {
    server,
    tool: t.name,
    name,
    scope,
    ...(t.title ?? t.annotations?.title ? { title: t.title ?? t.annotations?.title } : {}),
    description: (t.description ?? "").trim(),
    parameters,
    // An output schema that had to be simplified is not worth declaring.
    ...(output && notes.length === 0 ? { outputSchema: output } : {}),
    readOnly: t.annotations?.readOnlyHint === true,
    invoke: async (args, signal) => {
      if (signal.aborted) throw new Error("Aborted: the session was stopped");
      let result: CallToolResult;
      try {
        result = await call(folder, server, t.name, args, { signal, expect });
      } catch (err) {
        throw new Error(mcpErrorText(err, server, t.name));
      }
      return scriptValue(result, server, t.name);
    },
  };
}

function agentTool(
  name: string,
  server: string,
  t: McpToolInfo,
  folder: McpFolder,
  call: McpCaller,
  log: (line: string) => void,
  expect: McpCallExpectation,
): AgentTool<any, McpToolDetails> {
  const notes: string[] = [];
  const parameters = toolParameters(t.inputSchema, (what) => notes.push(what));
  if (notes.length) log(`[mcp] tool ${t.name} of ${server}: schema simplified (${notes.join("; ")})`);
  const title = t.title ?? t.annotations?.title;
  const text = (t.description ?? title ?? "").trim();
  const description = `${text ? truncateUtf8(text, MAX_DESCRIPTION) : `Tool ${t.name}`} (MCP server "${server}")`;
  return {
    name,
    label: `${server}: ${title ?? t.name}`,
    description,
    parameters: parameters as never,
    execute: async (_id, params, signal) => {
      if (signal?.aborted) throw new Error("Aborted: the session was stopped");
      let result: CallToolResult;
      try {
        result = await call(folder, server, t.name, isRecord(params) ? params : {}, { ...(signal ? { signal } : {}), expect });
      } catch (err) {
        throw new Error(mcpErrorText(err, server, t.name));
      }
      return toAgentResult(result, server, t.name);
    },
  };
}

/**
 * The `mcpTools` hook of `SessionManager`: the folder of the session's `cwd`, its servers' tools (started
 * if needed) and the settings of the registry as they are at this turn.
 */
export function sessionMcpTools(
  manager: Pick<McpManager, "sessionTools" | "callTool">,
  settings: () => McpToolSettings,
): (ctx: { cwd: string; parentCwd?: string; scratch?: boolean; chat?: boolean; mcpOff?: readonly string[] }) => Promise<McpToolSet & { root: string }> {
  return async ({ cwd, parentCwd, scratch, chat, mcpOff }) => {
    const folder = chat ? chatFolder() : await sessionFolder(cwd, parentCwd, scratch);
    // Servers the session turned off (MCP-184) are not started and do not count toward the Code Mode threshold.
    const servers = await manager.sessionTools(folder, mcpOff && mcpOff.length > 0 ? new Set(mcpOff) : undefined);
    const call: McpCaller = (f, server, tool, args, opts) => manager.callTool(f, server, tool, args, opts);
    return { ...buildMcpTools(servers, folder, call, settings()), root: folder.root };
  };
}

/**
 * The MCP folder of a session: a chip has its parent's servers (the parent's `.mcp.json`, maybe not committed), run in its own worktree.
 * A session without a folder (`scratch`, POLISH-078) is a project of its own, even when `GREMLIN_HOME` sits in a repository: no
 * `.mcp.json` of anyone else, so only the global servers.
 */
export async function sessionFolder(cwd: string, parentCwd?: string, scratch?: boolean): Promise<McpFolder> {
  if (scratch) {
    // Its own folder, never through a link at it or at the scratch folder (POLISH-084): servers must not start
    // in another folder. Checked before anything starts there.
    await assertOwnFolder(cwd);
    const real = await platform.paths.real(cwd).catch(() => cwd);
    return { project: real, root: real, globalOnly: true };
  }
  const folder: McpFolder = await folderOf(cwd);
  if (parentCwd === undefined) return folder;
  // A parent folder gone (its worktree deleted): the chip reads its own.
  return withConfigFolder(folder, await folderOf(parentCwd).catch(() => null));
}

/**
 * The MCP folder of a chat session (POLISH-113): it has no folder, so only the global servers, and their processes
 * run in the home folder, as those the settings start without a folder do. All chats share them.
 */
export function chatFolder(): McpFolder {
  const home = homedir();
  return { project: home, root: home, globalOnly: true, home: true };
}

/** The `mcpServerRevision` hook of `SessionManager`: the server a session gets under a name now. */
export function sessionMcpRevision(
  manager: Pick<McpManager, "serverRevision">,
): (ctx: { cwd: string; parentCwd?: string; scratch?: boolean; chat?: boolean }, server: string) => Promise<{ scope: McpScope; revision: string } | null> {
  return async ({ cwd, parentCwd, scratch, chat }, server) => manager.serverRevision(chat ? chatFolder() : await sessionFolder(cwd, parentCwd, scratch), server);
}

/** The key of an MCP server in `SessionMeta.mcpOff` (MCP-184): its scope and name, as `global:<name>` or `project:<name>`. */
export function mcpServerKey(scope: McpScope, name: string): string {
  return `${scope}:${name}`;
}

/** Most keys `mcpOff` keeps (MCP-184): a list longer than any real set of servers is cut. */
export const MAX_MCP_OFF = 256;

/**
 * `mcpOff` from the wire or a saved session (MCP-184): well-formed keys only (`global:` or `project:` and a name), each
 * once, in the order given. Null: not a list, or more than `MAX_MCP_OFF` keys (refused, never cut: a key dropped would
 * start a server the user turned off).
 */
export function cleanMcpOff(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const out: string[] = [];
  for (const v of value) {
    if (typeof v !== "string" || v.length > 300 || !/^(global|project):./s.test(v) || out.includes(v)) continue;
    out.push(v);
    if (out.length > MAX_MCP_OFF) return null;
  }
  return out;
}
