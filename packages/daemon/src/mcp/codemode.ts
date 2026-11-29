// Code Mode for MCP tools (MCP-050). Over the threshold (or in mode `code`) the model does not get each MCP
// tool as a tool of its own: it gets `mcp_search` (find tools by name and description, a few at a time) and
// `mcp_describe` (their arguments as TypeScript), and calls them from the `script` tool as
// `mcp.<server>.<tool>(args)`. The calls go to the same server the same way a direct call goes (MCP-048).
import type { AgentTool } from "@mariozechner/pi-agent-core";
import { Type } from "typebox";
import type { McpScope } from "../protocol.ts";
import { formatBytes, MAX_OUTPUT_BYTES, textResult, truncateUtf8 } from "../tools/common.ts";
import type { ScriptMcpTool } from "../tools/script.ts";

/** What a script gets from a tool without an output schema: an object or array (JSON parsed), or text. */
export const SCRIPT_RESULT_TYPE = "Record<string, any> | any[] | string";

/** Names of the Code Mode tools the model gets instead of the MCP tools. */
export const MCP_SEARCH_TOOL = "mcp_search";
export const MCP_DESCRIBE_TOOL = "mcp_describe";

/** Matches `mcp_search` gives by default, and at most. */
export const DEFAULT_SEARCH_LIMIT = 10;
export const MAX_SEARCH_LIMIT = 30;
/** Tools one `mcp_describe` call describes. */
export const MAX_DESCRIBE_TOOLS = 10;
/** Described tools a turn adds to the model's direct tools (MCP-110); the oldest give way. */
export const MAX_DESCRIBED_DIRECT = 8;
/** One line of a search match: the head of the tool's description. */
const SEARCH_LINE = 140;
/** Description of one tool in `mcp_describe`. */
const DESCRIBE_TEXT = 1500;
/** Description of one property in a declaration. */
const PROPERTY_TEXT = 200;
/** A value from a schema (default, example, enum) longer than this in a ready call is a placeholder. */
const MAX_SAMPLE_TEXT = 200;
/** Items of an array in a ready call, at most. */
const MAX_SAMPLE_ITEMS = 3;
/** Arguments of a ready call longer than this give way to placeholders of the required ones. */
const MAX_CALL_TEXT = 1000;
/** Nesting of a declared type before it is `any`. */
const MAX_TYPE_DEPTH = 6;
/** Text of one declared type (a huge schema reads as `any` past it). */
const MAX_TYPE_TEXT = 8000;

/** An MCP tool in Code Mode: what search and describe read, and what a script calls. */
export interface McpCodeTool extends ScriptMcpTool {
  scope: McpScope;
  title?: string;
  description: string;
  outputSchema?: Record<string, unknown>;
  readOnly: boolean;
}

/** How a script names a tool: `mcp.github.create_issue`, `mcp["my-server"]["tool.x"]`. */
export function scriptName(server: string, tool: string): string {
  const part = (p: string) => (IDENTIFIER.test(p) ? `.${p}` : `[${JSON.stringify(p)}]`);
  return `mcp${part(server)}${part(tool)}`;
}

const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

function words(text: string): string[] {
  return text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 0);
}

/** First sentence or line of a description, cut to `max` characters. */
function headline(text: string, max: number): string {
  const line = text.trim().split("\n")[0]!.trim();
  const sentence = /^(.+?[.!?])(\s|$)/.exec(line)?.[1] ?? line;
  return sentence.length > max ? `${sentence.slice(0, max - 3)}...` : sentence;
}

/**
 * Tools matching `query`, best first: each word of the query found in the tool's name counts most, in its
 * server's name next, in its description least. A tool that matches no word is left out. An empty query
 * lists the tools in order.
 */
export function searchTools(tools: McpCodeTool[], query: string, server?: string): McpCodeTool[] {
  const pool = server ? tools.filter((t) => t.server === server) : tools;
  const q = words(query);
  if (q.length === 0) return pool;
  const scored = pool.map((t, i) => {
    const name = words(t.tool);
    const nameText = t.tool.toLowerCase();
    const title = words(t.title ?? "");
    const desc = new Set(words(t.description));
    const srv = words(t.server);
    let score = 0;
    let hits = 0;
    for (const w of q) {
      let s = 0;
      if (name.includes(w)) s = 6;
      else if (nameText.includes(w) || name.some((n) => n.startsWith(w) || (n.length > 3 && w.startsWith(n)))) s = 4;
      else if (title.includes(w)) s = 3;
      else if (srv.includes(w)) s = 2;
      else if (desc.has(w) || [...desc].some((d) => d.length > 3 && w.length > 3 && (d.startsWith(w) || w.startsWith(d)))) s = 1;
      if (s > 0) hits++;
      score += s;
    }
    return { t, i, score, hits };
  });
  return scored
    .filter((x) => x.score > 0)
    .sort((a, b) => b.hits - a.hits || b.score - a.score || a.i - b.i)
    .map((x) => x.t);
}

const searchParameters = Type.Object({
  query: Type.String({ description: "Words of what the tool should do or its name, e.g. \"create issue\"; empty lists all tools" }),
  server: Type.Optional(Type.String({ description: "Only this MCP server's tools" })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_SEARCH_LIMIT, description: `Most matches to show (default ${DEFAULT_SEARCH_LIMIT})` })),
});

const describeParameters = Type.Object({
  tools: Type.Array(Type.String(), {
    minItems: 1,
    maxItems: MAX_DESCRIBE_TOOLS,
    description: 'Tools as mcp_search lists them, e.g. ["mcp.github.create_issue"] (or "github.create_issue")',
  }),
});

/** `mcp_search`: names and one line of description of the matching tools, a few at a time. */
export function createMcpSearchTool(tools: McpCodeTool[]): AgentTool<typeof searchParameters> {
  const servers = [...new Set(tools.map((t) => t.server))];
  return {
    name: MCP_SEARCH_TOOL,
    label: "MCP search",
    description: [
      `Search the tools of the MCP servers (${tools.length} tools on ${servers.length} server${servers.length === 1 ? "" : "s"}) by name and description.`,
      "Gives each match as the function a script calls (mcp.<server>.<tool>) with one line about it.",
      `Then use ${MCP_DESCRIBE_TOOL} for the arguments, and call the tool in the script tool.`,
    ].join(" "),
    parameters: searchParameters,
    async execute(_id, { query, server, limit }) {
      if (server !== undefined && !servers.includes(server)) {
        throw new Error(truncateUtf8(`No MCP server "${headline(server, 200)}". Servers: ${servers.join(", ") || "none"}`, MAX_OUTPUT_BYTES));
      }
      const max = Math.min(limit ?? DEFAULT_SEARCH_LIMIT, MAX_SEARCH_LIMIT);
      const found = searchTools(tools, query, server);
      const shown = found.slice(0, max);
      if (shown.length === 0) {
        const text = `No MCP tool matches "${headline(query, 200)}". Try other words, or an empty query to list the tools. Servers: ${servers.join(", ")}`;
        return textResult(truncateUtf8(text, MAX_OUTPUT_BYTES), {
          query,
          total: 0,
        });
      }
      const head = query.trim()
        ? `${found.length} of ${tools.length} MCP tools match "${headline(query, 200)}"${found.length > shown.length ? `, the best ${shown.length}` : ""}:`
        : `MCP tools${server ? ` of ${server}` : ""}: ${shown.length} of ${found.length}:`;
      const lines = shown.map((t) => {
        const about = headline(t.description || t.title || "", SEARCH_LINE);
        return `${scriptName(t.server, t.tool)}${about ? ` - ${about}` : ""}${t.readOnly ? " (read-only)" : ""}`;
      });
      const tail =
        found.length > shown.length
          ? `${found.length - shown.length} more: narrow the query, or raise limit (up to ${MAX_SEARCH_LIMIT}).`
          : "";
      const text = [head, ...lines, ...(tail ? [tail] : []), `Arguments: ${MCP_DESCRIBE_TOOL}({ tools: ${JSON.stringify([scriptName(shown[0]!.server, shown[0]!.tool)])} })`].join("\n");
      return textResult(truncateUtf8(text, MAX_OUTPUT_BYTES), { query, total: found.length, shown: shown.map((t) => t.name) });
    },
  };
}

/** Finds a tool by the names the model may use: `mcp.s.t`, `mcp["s"]["t"]`, `s.t`, or the pi name. */
export function findTool(tools: McpCodeTool[], raw: string): McpCodeTool | undefined {
  const name = raw.trim().replace(/\(.*\)?$/, "");
  return tools.find((t) => {
    const forms = [scriptName(t.server, t.tool), `mcp.${t.server}.${t.tool}`, `${t.server}.${t.tool}`, t.name];
    return forms.includes(name);
  });
}

/** `mcp_describe`: each tool's description and its call as a TypeScript declaration. */
export function createMcpDescribeTool(tools: McpCodeTool[], plan: (found: McpCodeTool[]) => DescribePlan = defaultPlan): AgentTool<typeof describeParameters> {
  return {
    name: MCP_DESCRIBE_TOOL,
    label: "MCP describe",
    description: `The full description and the arguments (as a TypeScript declaration) of MCP tools found with ${MCP_SEARCH_TOOL}, up to ${MAX_DESCRIBE_TOOLS} at a time.`,
    parameters: describeParameters,
    async execute(_id, { tools: names }) {
      const declared: string[] = [];
      const found: McpCodeTool[] = [];
      const unknown: string[] = [];
      for (const raw of names.slice(0, MAX_DESCRIBE_TOOLS)) {
        const t = findTool(tools, raw);
        if (!t) unknown.push(raw);
        else {
          // Declared once; the ready calls and the direct tools in the order of each tool's last mention, so
          // the one named last is the newest (MCP-110).
          if (!found.includes(t)) declared.push(declareTool(t));
          else found.splice(found.indexOf(t), 1);
          found.push(t);
        }
      }
      let hint = "";
      if (unknown.length > 0) {
        const hints = unknown.map((u) => {
          const like = searchTools(tools, u.replace(/^mcp\./, "")).slice(0, 3);
          return `${headline(u, 200)}${like.length ? ` (did you mean ${like.map((t) => scriptName(t.server, t.tool)).join(", ")}?)` : ""}`;
        });
        hint = truncateUtf8(`Unknown MCP tool${unknown.length === 1 ? "" : "s"}: ${hints.join("; ")}. Find tools with ${MCP_SEARCH_TOOL}.`, MAX_OUTPUT_BYTES / 4);
      }
      if (declared.length === 0) throw new Error(hint);
      // The ready calls come last (MCP-110): small models read the end of a long result best, and the
      // truncation below must not cut them.
      const promotion = plan(found);
      const calls = callLines(found, promotion);
      let text = ["```ts", ...declared, "```", ...(hint ? [hint] : [])].join("\n");
      const room = MAX_OUTPUT_BYTES - Buffer.byteLength(calls, "utf8") - 200;
      if (Buffer.byteLength(text, "utf8") > room) text = `${truncateUtf8(text, Math.max(0, room))}\n[output truncated at ${formatBytes(MAX_OUTPUT_BYTES)}: describe fewer tools]`;
      text = truncateUtf8(`${text}\n${calls}`, MAX_OUTPUT_BYTES);
      // The tools to become direct, the session checks them again (`promoteDescribed`).
      return textResult(text, { tools: names, described: found.filter((t) => !promotion.tooLarge.includes(t)).map((t) => t.name) });
    },
  };
}

/**
 * The ready calls closing an `mcp_describe` result (MCP-110): the `script` line of each tool and its direct
 * name, which the model has from its next step on until the turn ends.
 */
export function callLines(found: McpCodeTool[], plan: DescribePlan = defaultPlan(found)): string {
  if (found.length === 0) return "";
  const one = found.length === 1;
  const lines = found.map((t) => exampleCall(t));
  const head = one ? "Call it in the script tool's code:" : "Call one in the script tool's code (each line is a script of its own; to call several, await each and return what you need):";
  const names = plan.direct.map((t) => t.name).join(", ");
  const promoted = plan.direct.length;
  const candidates = found.length - plan.tooLarge.length;
  const tail: string[] = [];
  if (promoted > 0) {
    tail.push(
      one
        ? `Or call it directly as the tool ${names}, from your next step until the end of this turn.`
        : promoted === found.length
          ? `Or call them directly as the tools ${names}, from your next step until the end of this turn.`
          : promoted === candidates
            ? `Or call ${promoted === 1 ? "this one" : "these"} directly as the tool${promoted === 1 ? "" : "s"} ${names}, from your next step until the end of this turn.`
            : `Or call ${promoted === 1 ? "this one" : "these"} directly as the tool${promoted === 1 ? "" : "s"} ${names}, from your next step until the end of this turn (only the ones described last stay direct tools).`,
    );
  }
  if (plan.tooLarge.length > 0) {
    const large = plan.tooLarge.map((t) => scriptName(t.server, t.tool)).join(", ");
    tail.push(`Not available as a direct tool, its definition is too large for the context: ${large}; call ${plan.tooLarge.length === 1 ? "it" : "them"} in the script tool.`);
  }
  return [head, ...lines, `(fill in real values for the placeholders).${tail.length ? ` ${tail.join(" ")}` : ""}`].join("\n");
}

/** Which described tools become direct tools (MCP-110), and which are too large to be one. */
export interface DescribePlan {
  direct: McpCodeTool[];
  tooLarge: McpCodeTool[];
}

/** Without a session's budget: the last `MAX_DESCRIBED_DIRECT`, none too large. */
function defaultPlan(found: McpCodeTool[]): DescribePlan {
  return { direct: found.slice(-MAX_DESCRIBED_DIRECT), tooLarge: [] };
}

/**
 * The described tools of a turn after `add` (pi names, oldest first): the ones added go last (an earlier
 * place of theirs goes), then the oldest give way while there are more than `count` or their `cost` together
 * is over `total`.
 */
export function promoteDescribed(current: readonly string[], add: readonly string[], cost: (name: string) => number, count: number, total: number): string[] {
  const added = add.filter((n, i) => add.lastIndexOf(n) === i);
  const list = [...current.filter((n) => !added.includes(n)), ...added];
  let sum = list.reduce((a, n) => a + cost(n), 0);
  while (list.length > 0 && (list.length > count || sum > total)) sum -= cost(list.shift()!);
  return list;
}

/** A ready `script` line for a tool (MCP-110): its required arguments with sample values from the schema. */
export function exampleCall(t: McpCodeTool): string {
  let args = sampleValue(t.parameters, "", 0, true);
  // Too long to be a ready call: the required arguments as placeholders (the declaration gives their types).
  if (args.length > MAX_CALL_TEXT) {
    const required = Array.isArray(t.parameters.required) ? [...new Set(t.parameters.required.map(String))] : [];
    args = required.length ? `{ ${required.map((k) => `${IDENTIFIER.test(k) ? k : JSON.stringify(k)}: ${JSON.stringify(`<${k}>`)}`).join(", ")} }` : "{}";
    if (args.length > MAX_CALL_TEXT) args = "{ /* the arguments as declared above */ }";
  }
  return `return await ${scriptName(t.server, t.tool)}(${args});`;
}

/** One schema of `schema` without `key` and the parts given: keywords of each, properties and required joined. */
function mergeSchemas(schema: Record<string, unknown>, key: string, parts: unknown[]): Record<string, unknown> {
  const { [key]: _drop, ...rest } = schema;
  const merged: Record<string, unknown> = {};
  const properties: Record<string, unknown> = {};
  const required: unknown[] = [];
  for (const part of [rest, ...parts]) {
    if (!isRecord(part)) continue;
    Object.assign(merged, part);
    if (isRecord(part.properties)) Object.assign(properties, part.properties);
    if (Array.isArray(part.required)) required.push(...part.required);
  }
  if (Object.keys(properties).length > 0) merged.properties = properties;
  if (required.length > 0) merged.required = required;
  return merged;
}

/** A number within the schema's bounds (an integer for `integer`), near 1. */
function sampleNumber(schema: Record<string, unknown>, integer: boolean): string {
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
  const exMin = num(schema.exclusiveMinimum);
  const exMax = num(schema.exclusiveMaximum);
  const min = num(schema.minimum);
  const max = num(schema.maximum);
  const step = num(schema.multipleOf);
  const lo = min ?? (exMin !== undefined ? exMin : -Infinity);
  const hi = max ?? (exMax !== undefined ? exMax : Infinity);
  const ok = (v: number) =>
    (min === undefined || v >= min) &&
    (max === undefined || v <= max) &&
    (exMin === undefined || v > exMin) &&
    (exMax === undefined || v < exMax) &&
    (!integer || Number.isInteger(v)) &&
    (step === undefined || step <= 0 || Math.abs(v / step - Math.round(v / step)) < 1e-9);
  const unit = step && step > 0 ? (integer ? Math.max(1, Math.ceil(step)) : step) : 1;
  const candidates = [1, 0, lo, hi, Math.ceil(lo), Math.floor(hi), Math.ceil(lo) + 1, Math.floor(hi) - 1, (lo + hi) / 2];
  if (step && step > 0 && Number.isFinite(lo)) candidates.push(Math.ceil(lo / step) * step, (Math.floor(lo / step) + 1) * step);
  if (step && step > 0 && Number.isFinite(hi)) candidates.push(Math.floor(hi / step) * step, (Math.ceil(hi / step) - 1) * step);
  candidates.push(unit);
  const pick = candidates.find((v) => Number.isFinite(v) && ok(v));
  return String(pick ?? (Number.isFinite(lo) ? lo : 1));
}

/**
 * A sample value of a schema, as a JavaScript literal: the default, the first example or enum value, else a
 * placeholder by type (a string reads `"<name>"`). Objects list their required properties only.
 */
function sampleValue(schema: unknown, name: string, depth: number, top = false): string {
  if (!isRecord(schema) || depth > MAX_TYPE_DEPTH) return top ? "{}" : name ? JSON.stringify(`<${name}>`) : "null";
  // A value from the schema, unless it is long (the call must stay short and whole).
  const literal = (v: unknown) => {
    const text = JSON.stringify(v);
    return text !== undefined && text.length <= MAX_SAMPLE_TEXT ? text : undefined;
  };
  const given =
    ("const" in schema ? literal(schema.const) : undefined) ??
    (schema.default !== undefined ? literal(schema.default) : undefined) ??
    (Array.isArray(schema.examples) && schema.examples.length > 0 ? literal(schema.examples[0]) : undefined) ??
    (Array.isArray(schema.enum) && schema.enum.length > 0 ? literal(schema.enum[0]) : undefined);
  if (given !== undefined) return given;
  for (const key of ["anyOf", "oneOf"] as const) {
    const list = schema[key];
    if (Array.isArray(list) && list.length > 0) {
      // A branch together with what stands next to the union (its required properties hold too).
      const pick = list.find((s) => !(isRecord(s) && s.type === "null")) ?? list[0];
      return sampleValue(mergeSchemas(schema, key, [pick]), name, depth + 1, top);
    }
  }
  if (Array.isArray(schema.allOf) && schema.allOf.length > 0) return sampleValue(mergeSchemas(schema, "allOf", schema.allOf), name, depth + 1, top);
  let type = schema.type;
  if (Array.isArray(type)) type = type.find((x) => x !== "null") ?? type[0];
  switch (type) {
    case "string":
      return JSON.stringify(`<${name || "text"}>`);
    case "number":
    case "integer":
      return sampleNumber(schema, type === "integer");
    case "boolean":
      return "true";
    case "null":
      return "null";
    case "array": {
      const min = typeof schema.minItems === "number" ? schema.minItems : 0;
      const max = typeof schema.maxItems === "number" ? schema.maxItems : Infinity;
      const count = Math.max(0, Math.min(Math.max(min, name ? 1 : 0), max, MAX_SAMPLE_ITEMS));
      // A tuple's places have their own schemas; `items` is for the rest. Each schema is sampled once.
      const prefix = Array.isArray(schema.prefixItems) ? schema.prefixItems : [];
      const rest = count > prefix.length ? sampleValue(schema.items, name, depth + 1) : "";
      return `[${Array.from({ length: count }, (_, i) => (i < prefix.length ? sampleValue(prefix[i], name, depth + 1) : rest)).join(", ")}]`;
    }
    default: {
      if (type !== "object" && type !== undefined) return "null";
      const props = isRecord(schema.properties) ? schema.properties : {};
      const required = Array.isArray(schema.required) ? [...new Set(schema.required.map(String))] : [];
      const parts = required.map((key) => `${IDENTIFIER.test(key) ? key : JSON.stringify(key)}: ${sampleValue(props[key], key, depth + 1)}`);
      if (parts.length === 0) return top || type === "object" || isRecord(schema.properties) ? "{}" : name ? JSON.stringify(`<${name}>`) : "{}";
      return `{ ${parts.join(", ")} }`;
    }
  }
}

/** One tool for `mcp_describe`: its description as a comment, then its call with typed arguments. */
export function declareTool(t: McpCodeTool): string {
  const text = (t.description || t.title || "").trim();
  const notes = [`server "${t.server}"`, ...(t.readOnly ? ["read-only"] : [])].join(", ");
  const about = text ? `${truncateUtf8(text, DESCRIBE_TEXT)}\n(${notes})` : `(${notes})`;
  const args = tsType(t.parameters, 0);
  // Without an output schema a server may still send structured content, or JSON as text (the script then
  // gets it parsed, MCP-056); other text comes as a string.
  const result = t.outputSchema ? tsType(t.outputSchema, 0) : SCRIPT_RESULT_TYPE;
  const optional = !(Array.isArray(t.parameters.required) && t.parameters.required.length > 0);
  return `${comment(about, "")}\n${scriptName(t.server, t.tool)}(args${optional ? "?" : ""}: ${args}): Promise<${result}>;`;
}

function comment(text: string, indent: string): string {
  const body = text.replace(/\*\//g, "*\\/").split("\n");
  if (body.length === 1) return `${indent}/** ${body[0]} */`;
  return [`${indent}/**`, ...body.map((l) => `${indent} * ${l}`.trimEnd()), `${indent} */`].join("\n");
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

/** A JSON Schema as a TypeScript type (best effort: what the model needs to call the tool right). */
export function tsType(schema: unknown, depth: number): string {
  const out = typeOf(schema, depth, "");
  return out.length > MAX_TYPE_TEXT ? "any" : out;
}

function typeOf(schema: unknown, depth: number, indent: string): string {
  if (schema === true || schema === undefined) return "any";
  if (!isRecord(schema) || depth > MAX_TYPE_DEPTH) return "any";
  if ("const" in schema) return JSON.stringify(schema.const) ?? "any";
  if (Array.isArray(schema.enum)) return schema.enum.map((v) => JSON.stringify(v) ?? "any").join(" | ") || "never";
  for (const key of ["anyOf", "oneOf"] as const) {
    const list = schema[key];
    if (Array.isArray(list) && list.length > 0) return [...new Set(list.map((s) => paren(typeOf(s, depth + 1, indent))))].join(" | ");
  }
  if (Array.isArray(schema.allOf) && schema.allOf.length > 0) return schema.allOf.map((s) => paren(typeOf(s, depth + 1, indent))).join(" & ");
  const type = schema.type;
  if (Array.isArray(type)) return type.map((t) => paren(typeOf({ ...schema, type: t }, depth, indent))).join(" | ");
  switch (type) {
    case "string":
      return "string";
    case "number":
    case "integer":
      return "number";
    case "boolean":
      return "boolean";
    case "null":
      return "null";
    case "array": {
      if (Array.isArray(schema.prefixItems)) return `[${schema.prefixItems.map((s) => typeOf(s, depth + 1, indent)).join(", ")}]`;
      return `${paren(typeOf(schema.items, depth + 1, indent))}[]`;
    }
    case "object":
    case undefined:
      if (type === undefined && !isRecord(schema.properties) && schema.additionalProperties === undefined) return "any";
      return objectType(schema, depth, indent);
    default:
      return "any";
  }
}

function paren(t: string): string {
  return /[|&]/.test(t) && !/^[{[]/.test(t) ? `(${t})` : t;
}

function objectType(schema: Record<string, unknown>, depth: number, indent: string): string {
  const props = isRecord(schema.properties) ? schema.properties : {};
  const required = new Set(Array.isArray(schema.required) ? schema.required.map(String) : []);
  const inner = `${indent}  `;
  const lines: string[] = [];
  for (const [key, value] of Object.entries(props)) {
    const desc = isRecord(value) && typeof value.description === "string" ? value.description.trim() : "";
    const extra = isRecord(value) && value.default !== undefined ? ` Default: ${JSON.stringify(value.default)}.` : "";
    if (desc || extra) lines.push(comment(truncateUtf8(`${desc}${extra}`.trim(), PROPERTY_TEXT).replace(/\s*\n\s*/g, " "), inner));
    const name = IDENTIFIER.test(key) ? key : JSON.stringify(key);
    lines.push(`${inner}${name}${required.has(key) ? "" : "?"}: ${typeOf(value, depth + 1, inner)};`);
  }
  const additional = schema.additionalProperties;
  if (isRecord(additional)) lines.push(`${inner}[key: string]: ${typeOf(additional, depth + 1, inner)};`);
  else if (lines.length === 0) return additional === false ? "{}" : "Record<string, any>";
  return `{\n${lines.join("\n")}\n${indent}}`;
}
