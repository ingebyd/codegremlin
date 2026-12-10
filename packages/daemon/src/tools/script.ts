// `script` tool (Code Mode). Taken from the Code Mode spike (CODEMODE-021, branch `feat/codemode`) and
// extended in MCP-050: the sandbox runs in a Worker (`sandbox-host.ts`), `read` gives the raw text, MCP
// tools are the `mcp.<server>.<tool>(args)` functions, and each call is reported to clients as a call
// nested in the `script` call (`onCall`).
//
// The model writes JS that calls the other tools as async functions inside a QuickJS sandbox. Each call
// goes the way a direct tool call goes: arguments are validated against the tool's schema, the permission
// gate (the agent's `beforeToolCall`) decides first, and the tool itself takes the file locks. Only what
// the script returns (plus its log) reaches the model; intermediate tool output stays in the sandbox.
import type { AgentTool, AgentToolResult } from "@mariozechner/pi-agent-core";
import { validateToolArguments } from "@mariozechner/pi-ai";
import { Type } from "typebox";
import { MAX_NESTED_RESULT_BYTES, MAX_NESTED_RESULTS_BYTES, type McpToolRef } from "../protocol.ts";
import { MAX_OUTPUT_BYTES, formatBytes, textResult, throwIfAborted, truncateUtf8 } from "./common.ts";
import { readRawText } from "./read.ts";
import { DEFAULT_SANDBOX_LIMITS, MCP_HOST_FUNCTION, type HostFunction, type SandboxFailure, type SandboxLimits } from "./sandbox.ts";
import { runInWorker } from "./sandbox-host.ts";

export interface ScriptLimits extends SandboxLimits {
  /** Bytes of the whole result (value, log and call journal) that go back to the model. */
  resultBytes: number;
}

export const DEFAULT_SCRIPT_LIMITS: ScriptLimits = {
  ...DEFAULT_SANDBOX_LIMITS,
  resultBytes: MAX_OUTPUT_BYTES,
};

/** Share of `resultBytes` the call journal may take; the rest is for the value and the log. */
const JOURNAL_SHARE = 0.25;
/** Arguments (UTF-16 code units of JSON) of the calls a script has made that have not started yet. */
const MAX_QUEUED_ARGS = 16 * 1024 * 1024;
/** Arguments (UTF-16 code units of JSON) of one nested call sent whole in its live `start`; longer: their head. */
export const LIVE_ARGS_MAX = 4 * 1024;
/** Arguments of a script's nested calls sent live in all; past it each `start` carries the journal's short form. */
export const LIVE_ARGS_BUDGET = 256 * 1024;
/** Servers named in the tool's description; the rest are counted. */
const MAX_LISTED_SERVERS = 40;

/**
 * Permission check of one call made by a script, in the shape of pi's `beforeToolCall` result.
 * It may wait (for the user's answer in Ask mode); `block` turns the call into an error. `name` is the
 * tool's pi name (`mcp__<server>__<tool>` for an MCP tool), as a direct call of the model has it.
 */
export type ToolGate = (
  call: { id: string; name: string; args: Record<string, unknown>; parentId: string },
  signal?: AbortSignal,
) => Promise<{ block?: boolean; reason?: string } | undefined>;

/** An MCP tool as a script calls it: `mcp.<server>.<tool>(args)`. */
export interface ScriptMcpTool {
  server: string;
  /** The tool's name on its server. */
  tool: string;
  /** Its pi name `mcp__<server>__<tool>`: the permission rules and the card know it by this. */
  name: string;
  /** JSON Schema the arguments are checked against (as the direct tool's). */
  parameters: Record<string, unknown>;
  /** Calls the tool; resolves with what the script gets (structured result or text), throws its error. */
  invoke(args: Record<string, unknown>, signal: AbortSignal): Promise<unknown>;
}

/** A call made by a script, as it starts and as it ends (for clients: a call nested in the `script` call). */
export type ScriptCallEvent =
  /** `args`: as clients see them live (whole, or their head as text, or the journal's short form). */
  | { type: "start"; id: string; parentId: string; name: string; args: unknown; mcp?: McpToolRef }
  | {
      type: "end";
      id: string;
      parentId: string;
      name: string;
      ok: boolean;
      error?: string;
      mcp?: McpToolRef;
      /** What the call gave the script, as `ScriptCall.result` (MCP-055). */
      result?: string;
      resultBytes?: number;
    };

export interface ScriptToolOptions {
  /** Folder `read` resolves paths against (the session's). */
  cwd: string;
  /** A chat (POLISH-222): `cwd` is the home folder and the file functions take full paths only, as the file tools do. */
  fullPaths?: boolean;
  /** The tools the script may call. Only `read`, `write`, `edit` and `bash` are exposed. */
  tools: AgentTool<any>[];
  /** The session's MCP tools (Code Mode). */
  mcp?: ScriptMcpTool[];
  gate?: ToolGate;
  onCall?: (event: ScriptCallEvent) => void;
  /**
   * The script ended, with or without an error: its details. pi keeps no details of a tool that threw, so
   * a session uses this to keep a failed script's calls in its result (`afterToolCall`).
   */
  onDone?: (toolCallId: string, details: ScriptDetails) => void;
  limits?: Partial<ScriptLimits>;
}

export interface ScriptCall {
  /** `<script call id>.<n>`: the id of the call in its permission card and in `toolStart`. */
  id: string;
  /** The tool's pi name (`mcp__<server>__<tool>` for an MCP tool). */
  name: string;
  /** Arguments, shortened for the log. */
  args: string;
  ok: boolean;
  /** First line of the error, for failed calls. */
  error?: string;
  /** An MCP tool: its server and name on the server. */
  mcp?: McpToolRef;
  /**
   * What the call gave the script, for clients (MCP-055): text, or JSON of a value that is not a string, cut
   * at `MAX_NESTED_RESULT_BYTES`; left out once the script's calls used `MAX_NESTED_RESULTS_BYTES`.
   */
  result?: string;
  /** Bytes of the whole text when `result` is cut or left out. */
  resultBytes?: number;
}

/** A value a call gave the script as text: a string as it is, else JSON (pretty while small). */
function valueText(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === undefined) return "";
  const compact = JSON.stringify(value) ?? String(value);
  return compact.length <= MAX_NESTED_RESULT_BYTES ? (JSON.stringify(value, null, 2) ?? compact) : compact;
}

export interface ScriptDetails {
  calls: ScriptCall[];
  cpuMs: number;
  /** Set when the script failed. */
  failure?: SandboxFailure;
  truncated: boolean;
}

/** Positional parameter order of each exposed tool: `read("a.ts")` is `read({ path: "a.ts" })`. */
const EXPOSED: Record<string, string[]> = {
  read: ["path", "offset", "limit"],
  write: ["path", "content"],
  edit: ["path", "old", "new"],
  bash: ["command", "timeout"],
};

const DECLARATIONS: Record<string, string> = {
  read: `/** The file's text as it is (no line numbers); offset/limit pick lines (1-based). Throws if missing or over 1 MB. */
declare function read(args: { path: string; offset?: number; limit?: number }): Promise<string>;`,
  write: `/** Creates or overwrites a file (and its folders). */
declare function write(args: { path: string; content: string }): Promise<string>;`,
  edit: `/** Replaces one unique occurrence of \`old\` in a file. Throws if not found or not unique. */
declare function edit(args: { path: string; old: string; new: string }): Promise<string>;`,
  bash: `/** Runs a shell command in the project folder; resolves with its output (last 30 KB).
 * Throws if the exit code is not 0; the error message holds the output and the code. */
declare function bash(args: { command: string; timeout?: number }): Promise<string>;`,
};

const parameters = Type.Object({
  code: Type.String({ description: "JavaScript: an async arrow function, or a function body using await and return" }),
});

function mcpSection(tools: ScriptMcpTool[]): string[] {
  if (tools.length === 0) return [];
  const counts = new Map<string, number>();
  for (const t of tools) counts.set(t.server, (counts.get(t.server) ?? 0) + 1);
  const servers = [...counts].map(([name, n]) => `${name} (${n} tool${n === 1 ? "" : "s"})`);
  const listed = servers.slice(0, MAX_LISTED_SERVERS).join(", ");
  const more = servers.length > MAX_LISTED_SERVERS ? `, and ${servers.length - MAX_LISTED_SERVERS} more` : "";
  return [
    "",
    "MCP tools are methods of the `mcp` object: `await mcp.<server>.<tool>({ ...args })`, one object argument",
    '(use `mcp["my-server"]["tool.name"](...)` for names that are not identifiers). It resolves with the tool\'s',
    "structured result when it has one; else, when its whole text is a JSON object or array, that value parsed;",
    "else its text as a string. A tool error throws.",
    `MCP servers: ${listed}${more}.`,
    "Find tools with mcp_search and read their arguments with mcp_describe before you call them.",
  ];
}

function describe(names: string[], mcp: ScriptMcpTool[], fullPaths = false): string {
  // Without file functions (a chat before POLISH-222) nothing about files: only the MCP tools are there to call.
  const files = names.length > 0;
  return [
    "Run JavaScript in a sandbox to do several tool calls in one step. The code is an async function body",
    "(or `async () => { ... }`); `await` the functions below and `return` what you need to see:",
    "only the returned value (as JSON) and console.log output come back to you, not the output of each call.",
    files
      ? "Use it to read or search many files, apply several edits, call tools in a loop and filter their results."
      : "Use it to call tools in a loop and filter their results.",
    files
      ? fullPaths
        ? "No Node.js APIs: no require, fs, process, fetch or timers; use the functions below. Positional calls work too: read(\"~/notes.txt\").\nPaths are full: absolute or starting with ~ (the home folder); bash runs in the home folder."
        : "No Node.js APIs: no require, fs, process, fetch or timers; use the functions below. Positional calls work too: read(\"a.ts\")."
      : "No Node.js APIs: no require, fs, process, fetch or timers; use the functions below.",
    ...(files ? ["", "```ts", ...names.map((n) => (fullPaths ? DECLARATIONS[n]!.replace("in the project folder", "in the home folder") : DECLARATIONS[n]!)), "```"] : []),
    ...mcpSection(mcp),
  ].join("\n");
}

/** Maps the guest's call arguments to the tool's argument object. */
function toArgs(name: string, args: unknown[]): Record<string, unknown> {
  const first = args[0];
  if (args.length === 1 && first !== null && typeof first === "object" && !Array.isArray(first)) {
    return first as Record<string, unknown>;
  }
  const out: Record<string, unknown> = {};
  EXPOSED[name]!.forEach((key, i) => {
    if (args[i] !== undefined) out[key] = args[i];
  });
  return out;
}

/** The argument object of `mcp.<server>.<tool>(args)`: nothing is `{}`. */
function mcpArgs(name: string, args: unknown): Record<string, unknown> {
  if (args === undefined) return {};
  if (args !== null && typeof args === "object" && !Array.isArray(args)) return args as Record<string, unknown>;
  throw new Error(`${name} takes one object argument, e.g. ${name}({ ... })`);
}

function brief(args: Record<string, unknown>): string {
  const short = Object.fromEntries(
    Object.entries(args).map(([k, v]) => [k, typeof v === "string" && v.length > 60 ? `${v.slice(0, 57)}...` : v]),
  );
  const text = JSON.stringify(short);
  return text.length > 160 ? `${text.slice(0, 157)}...` : text;
}

/**
 * The reason of a failed call for the journal. A `bash` error starts with the command's output
 * and ends with the exit code or timeout, so its last line is the reason; other tools lead with it.
 */
function reason(name: string, message: string): string {
  const lines = message.split("\n").filter((l) => l.trim() !== "");
  const line = (name === "bash" ? lines.at(-1) : lines[0]) ?? message;
  return line.length > 160 ? `${line.slice(0, 157)}...` : line;
}

function resultText(result: AgentToolResult<unknown>): string {
  return result.content.map((c) => (c.type === "text" ? c.text : "")).join("");
}

/** The call journal within `maxBytes`: when it does not fit, the first calls and a count of the rest. */
function formatCalls(calls: ScriptCall[], maxBytes: number): string {
  if (calls.length === 0) return "Calls: none";
  const head = `Calls (${calls.length}):`;
  const label = (c: ScriptCall) => (c.mcp ? `mcp.${c.mcp.server}.${c.mcp.tool}` : c.name);
  const lines = calls.map((c, i) => `${i + 1}. ${label(c)} ${c.args} ${c.ok ? "ok" : `error: ${c.error}`}`);
  const kept: string[] = [];
  let size = Buffer.byteLength(head, "utf8");
  for (const [i, line] of lines.entries()) {
    const more = `... ${lines.length - i} more`;
    const next = size + 1 + Buffer.byteLength(line, "utf8");
    // Room for this line, plus the "more" line if any remain after it.
    if (next + (i < lines.length - 1 ? 1 + more.length : 0) > maxBytes) {
      kept.push(more);
      break;
    }
    kept.push(line);
    size = next;
  }
  return [head, ...kept].join("\n");
}

/** Pretty JSON when it is small; compact otherwise, so indentation cannot blow up a big value. */
function formatValue(value: unknown, maxBytes: number): string {
  if (value === undefined) return "(no return value)";
  if (typeof value === "string") return value;
  const compact = JSON.stringify(value) ?? String(value);
  return compact.length * 2 <= maxBytes ? (JSON.stringify(value, null, 2) ?? compact) : compact;
}

export function createScriptTool(opts: ScriptToolOptions): AgentTool<typeof parameters, ScriptDetails> {
  const limits: ScriptLimits = { ...DEFAULT_SCRIPT_LIMITS, ...opts.limits };
  const tools = new Map(opts.tools.filter((t) => t.name in EXPOSED).map((t) => [t.name, t]));
  const names = Object.keys(EXPOSED).filter((n) => tools.has(n));
  const mcpTools = opts.mcp ?? [];
  const mcpByKey = new Map(mcpTools.map((t) => [`${t.server}\0${t.tool}`, t]));
  // No prototype: a server named `constructor` or `toString` is a server like any other.
  const tree: Record<string, string[]> = Object.create(null);
  for (const t of mcpTools) (tree[t.server] ??= []).push(t.tool);
  return {
    name: "script",
    label: "Script",
    description: describe(names, mcpTools, opts.fullPaths === true),
    parameters,
    // Its calls change files and run commands: never alongside other tools of the batch.
    executionMode: "sequential",
    async execute(toolCallId, { code }, signal) {
      throwIfAborted(signal);
      const calls: ScriptCall[] = [];
      // Clients keep what a live `start` carries: whole arguments while small, their head (as text) past
      // LIVE_ARGS_MAX, the journal's short form once the script's budget is spent. The call runs with all of them.
      let liveArgsSent = 0;
      const liveArgs = (args: Record<string, unknown>): unknown => {
        let text: string;
        try {
          text = JSON.stringify(args) ?? "{}";
        } catch {
          return brief({});
        }
        const preview = text.length > LIVE_ARGS_MAX ? `${text.slice(0, LIVE_ARGS_MAX)}... (${text.length} characters)` : null;
        const cost = preview?.length ?? text.length;
        if (liveArgsSent + cost > LIVE_ARGS_BUDGET) return brief(args);
        liveArgsSent += cost;
        return preview ?? args;
      };
      /** Bytes of result text the calls' entries hold: past `MAX_NESTED_RESULTS_BYTES` the rest keep only their size. */
      let resultsBytes = 0;
      const keepResult = (entry: ScriptCall, value: unknown) => {
        const text = valueText(value);
        const bytes = Buffer.byteLength(text, "utf8");
        const room = Math.min(MAX_NESTED_RESULT_BYTES, MAX_NESTED_RESULTS_BYTES - resultsBytes);
        if (bytes <= room) {
          entry.result = text;
          resultsBytes += bytes;
          return;
        }
        entry.resultBytes = bytes;
        if (room <= 0) return;
        entry.result = truncateUtf8(text, room);
        resultsBytes += Buffer.byteLength(entry.result, "utf8");
      };
      let ended = false;
      let reported = false;
      const onCall = (e: ScriptCallEvent) => {
        if (!reported) opts.onCall?.(e);
      };
      // Stops the gate and the tools when the run is stopped or the script ends: a call the
      // script did not wait for, or one waiting for approval, must not run after the script.
      const lifetime = new AbortController();
      const onAbort = () => lifetime.abort();
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) lifetime.abort();
      const inner = lifetime.signal;
      const stopped = new Promise<never>((_, reject) =>
        inner.addEventListener("abort", () => reject(new Error("Script ended before the call ran")), { once: true }),
      );
      stopped.catch(() => undefined);

      /** One call: the journal, the events, validation, the gate, then `run`. */
      const callTool = async (
        name: string,
        args: Record<string, unknown>,
        schema: { name: string; description: string; parameters: any },
        run: (valid: Record<string, unknown>, id: string) => Promise<unknown>,
        mcp?: { server: string; tool: string },
      ): Promise<unknown> => {
        // Queued behind a call that was running when the script ended.
        if (ended) throw new Error("Script ended");
        const entry: ScriptCall = { id: `${toolCallId}.${calls.length + 1}`, name, args: brief(args), ok: false, ...(mcp ? { mcp } : {}) };
        calls.push(entry);
        const id = entry.id;
        const live = () => {
          throwIfAborted(signal);
          if (ended) throw new Error("Script ended before the call ran");
        };
        onCall({ type: "start", id, parentId: toolCallId, name, args: liveArgs(args), ...(mcp ? { mcp } : {}) });
        try {
          live();
          const valid = validateToolArguments(schema as never, { type: "toolCall", id, name, arguments: args });
          // A hook that ignores the abort must not keep the script (and the run slot) waiting.
          const verdict = await Promise.race([opts.gate?.({ id, name, args: valid, parentId: toolCallId }, inner), stopped]);
          if (verdict?.block) throw new Error(verdict.reason || `Tool ${name} was blocked`);
          // The answer may come after the script ended or the run was stopped.
          live();
          const value = await run(valid, id);
          entry.ok = true;
          keepResult(entry, value);
          onCall({
            type: "end",
            id,
            parentId: toolCallId,
            name,
            ok: true,
            ...(mcp ? { mcp } : {}),
            ...(entry.result !== undefined ? { result: entry.result } : {}),
            ...(entry.resultBytes !== undefined ? { resultBytes: entry.resultBytes } : {}),
          });
          return value;
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          entry.error = reason(name, message);
          onCall({ type: "end", id, parentId: toolCallId, name, ok: false, error: entry.error, ...(mcp ? { mcp } : {}) });
          throw new Error(message);
        }
      };

      // Calls run one at a time, in the order the script makes them, like a sequential batch.
      let queue: Promise<unknown> = Promise.resolve();
      // Calls not awaited pile up behind a slow one: their arguments are bounded in total, so one script
      // cannot hold the daemon's memory outside its sandbox's limit.
      let queued = 0;
      const enqueue = (args: unknown, fn: () => Promise<unknown>) => {
        const size = JSON.stringify(args ?? null)?.length ?? 0;
        if (queued + size > MAX_QUEUED_ARGS) {
          return Promise.reject(new Error("Too many calls waiting with large arguments: await earlier calls before making more"));
        }
        queued += size;
        const run = queue.then(() => {
          queued -= size;
          return fn();
        });
        queue = run.catch(() => undefined);
        return run;
      };
      const functions: Record<string, HostFunction> = Object.fromEntries(
        names.map((name) => [
          name,
          (args: unknown[]) =>
            enqueue(args, () => {
              const tool = tools.get(name)!;
              return callTool(name, toArgs(name, args), tool, async (valid, id) =>
                // Raw text inside a script: line numbers would break parsing, and writing it back.
                name === "read"
                  ? readRawText({ cwd: opts.cwd, fullPaths: opts.fullPaths === true }, String(valid.path), { offset: valid.offset as number | undefined, limit: valid.limit as number | undefined }, inner)
                  : resultText(await tool.execute(id, valid, inner)),
              );
            }),
        ]),
      );
      if (mcpTools.length > 0) {
        functions[MCP_HOST_FUNCTION] = ([server, tool, args]) =>
          enqueue(args, () => {
            const t = mcpByKey.get(`${String(server)}\0${String(tool)}`);
            if (!t) throw new Error(`Unknown MCP tool mcp.${String(server)}.${String(tool)}: find tools with mcp_search, then mcp_describe`);
            const label = `mcp.${t.server}.${t.tool}`;
            return callTool(
              t.name,
              mcpArgs(label, args),
              { name: t.name, description: "", parameters: t.parameters },
              (valid) => t.invoke(valid, inner),
              { server: t.server, tool: t.tool },
            );
          });
      }

      const outcome = await runInWorker(code, functions, limits, signal, mcpTools.length > 0 ? { mcp: tree } : {});
      ended = true;
      lifetime.abort();
      signal?.removeEventListener("abort", onAbort);
      // A call still running when the script ended (stopped, out of time, or not awaited) must not outlive
      // it: a write under way settles first. Waits end at the abort (a file lock another session holds, the
      // user's answer), and the tools check it before they change anything.
      await queue;
      // Clients learn nothing about the calls after the result: a call still running is reported as such.
      reported = true;
      for (const c of calls) if (!c.ok && c.error === undefined) c.error = "Still running when the script was stopped";

      const parts: string[] = [];
      if (outcome.ok) parts.push(formatValue(outcome.value, limits.resultBytes));
      else parts.push(`Script failed (${outcome.kind}): ${outcome.error}`);
      if (outcome.logs.length > 0) parts.push(`Log:\n${outcome.logs.join("\n")}`);
      let body = parts.join("\n\n");
      const journal = formatCalls(calls, Math.floor(limits.resultBytes * JOURNAL_SHARE));
      const notice = `\n[result truncated at ${formatBytes(limits.resultBytes)}: return less]`;
      // The whole text stays within the limit: the value and the log get what the journal leaves.
      const room = limits.resultBytes - Buffer.byteLength(journal, "utf8") - 2;
      let truncated = false;
      if (Buffer.byteLength(body, "utf8") > room) {
        truncated = true;
        body = `${truncateUtf8(body, Math.max(0, room - Buffer.byteLength(notice, "utf8")))}${notice}`;
      }
      const text = `${body}\n\n${journal}`;
      const details: ScriptDetails = { calls, cpuMs: Math.round(outcome.cpuMs), truncated };
      if (!outcome.ok) details.failure = outcome.kind;
      opts.onDone?.(toolCallId, details);
      // Also when stopped: the journal tells which calls already changed files.
      if (!outcome.ok) throw new Error(text);
      return textResult(text, details);
    },
  };
}
