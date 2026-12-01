// SPEC 7: whether a tool call runs at once or needs the user's permission.
//
// | Mode   | Read | Edits in the worktree | bash                          | Outside the worktree |
// | ask    | yes  | ask                   | ask                           | ask (dangerous)      |
// | auto   | yes  | yes                   | allowlisted yes, others ask   | ask (dangerous)      |
// | bypass | yes  | yes                   | yes                           | yes                  |
//
// Dangerous (red card, no «Всегда»): a denylist command, or anything outside the session's worktree.
// Project rules from «Всегда» let through what they cover in ask and auto, never a dangerous call.
//
// MCP tools (MCP-048): ask asks every call; auto lets through the tools their server marks read-only
// (`readOnlyHint: true`) and asks the rest; «Всегда» is a project rule on that one tool (`mcpTool`).
//
// Web (WEB-135): `web_search` always runs. `web_fetch` asks in ask; in auto it runs for a URL of this session's
// `web_search` results or the user's messages and asks for any other (layer 4). A target that is not a public http(s)
// one on its own port is dangerous in both (layer 5). A turn that read web content (`CallContext.taint`, layer 3) asks
// before commands, file changes, MCP tools that are not read-only, tasks and memory writes, in ask and auto.
import { homedir } from "node:os";
import { resolvePath } from "../tools/common.ts";
import type { McpScope, PermissionMode, PermissionReason, PermissionRule } from "../protocol.ts";
import { inspectTarget, parseUrl, type Resolver, systemResolver } from "../web/net.ts";
import { analyzeBash } from "./analyze.ts";
import { gitMetadataPath, outsidePath, physicalPath } from "./paths.ts";
import { commandRule, hasUnsafeArgs, isValidPattern, patternWords, sameRule, startsWith } from "./rules.ts";
import type { PermissionRules } from "./store.ts";

export interface CallContext {
  mode: PermissionMode;
  tool: string;
  /** Validated tool arguments. */
  args: unknown;
  /** The session's working folder (relative paths and bash start here). */
  cwd: string;
  /** The session's worktree (`cwd` for an in-place session): the area it may touch freely. */
  scope: string;
  /** The project key the project rules are filed under. */
  project: string;
  /** The call is of an MCP tool of the session (`tool` is its pi name `mcp__<server>__<tool>`). */
  mcp?: { server: string; scope: McpScope; tool: string; readOnly: boolean };
  /**
   * For `web_fetch` (WEB-135): whether a URL came from this session's search results or the user's messages
   * (`known`), and whether the user let this URL through on a card in this turn (`consented`).
   */
  web?: { known: (url: URL) => boolean; consented?: (url: URL) => boolean; resolve?: Resolver; signal?: AbortSignal };
  /** The turn read web content (WEB-135, layer 3): the `web_tainted` reason its risky calls are asked with. */
  taint?: PermissionReason;
}

export type Decision =
  | { allow: true }
  | {
      allow: false;
      dangerous: boolean;
      reasons: PermissionReason[];
      /** What «Всегда» would add; absent when not offered. */
      alwaysRules?: PermissionRule[];
    };

/**
 * Tools that only read, or only manage the session's own chips: never asked about. `ask_user` (CHAT-097) asks
 * the user anyway; `chapter` (PANEL-092) only marks a stage of the work; `update_plan` (CHAT-098) only shows a
 * list; `propose_chip` (CHAT-099) only shows a card, the user starts the chip;
 * `turn_summary` (CHAT-100) only shows the turn's summary. Code Mode (MCP-050):
 * `script` itself only runs code in the sandbox (each call it makes is checked like a direct call), and
 * `mcp_search` / `mcp_describe` only read the session's MCP tool list. `memory_read` / `memory_write` (MEM-128) touch
 * only the daemon's own memory files, which the user sees and edits; `chats_search` / `chat_read` (MEM-129) only read
 * the user's own chats. `design_list` / `design_read` (DES-142) only read the drawing knowledge embedded in the daemon;
 * `design_write` writes only an `.html` file into the chat's own drawings folder under `GREMLIN_HOME`; `design_show`
 * (DES-144) only opens a drawing of the session's own drawings root in the preview.
 */
const ALWAYS_ALLOWED = new Set(["start_task", "message_task", "list_tasks", "ask_user", "ask_parent", "notify_parent", "chapter", "update_plan", "propose_chip", "turn_summary", "script", "mcp_search", "mcp_describe", "memory_read", "memory_write", "chats_search", "chat_read", "web_search", "design_list", "design_read", "design_write", "design_show"]);
const FILE_EDIT_TOOLS = new Set(["write", "edit"]);

/** Calls a turn that read web content asks about (WEB-135, layer 3): they act, or reach other sessions or memory. */
export function taintedCall(call: Pick<CallContext, "tool" | "mcp">): boolean {
  if (call.mcp) return !call.mcp.readOnly;
  return ["bash", "write", "edit", "design_write", "start_task", "message_task", "memory_write"].includes(call.tool);
}

export async function decide(call: CallContext, rules: PermissionRules, home: string = homedir()): Promise<Decision> {
  if (call.mode === "bypass") return { allow: true };
  const decision = await decideMode(call, rules, home);
  if (!call.taint || !taintedCall(call)) return decision;
  // No «Всегда» on a card of a turn that read web content: the page may have steered the call, and a rule would outlive
  // the turn.
  if (decision.allow) return { allow: false, dangerous: false, reasons: [call.taint] };
  return { allow: false, dangerous: decision.dangerous, reasons: [...decision.reasons, call.taint] };
}

/**
 * `web_fetch` (WEB-135): the target first (layer 5), then the mode and the URL's origin (layer 4). A host name is
 * resolved only for a URL the user gave, a search found, or the user let through on a card: a made-up name could carry
 * data out through DNS. Once the user agrees to such a URL, the call is decided again (`checkPermission`) and a name
 * that resolves to a local address then gets its own dangerous card.
 */
async function decideWebFetch(call: CallContext): Promise<Decision> {
  const url = parseUrl((call.args as { url?: unknown } | null | undefined)?.url);
  // Not an URL: the tool refuses it without going anywhere.
  if (!url) return { allow: true };
  url.hash = "";
  const known = call.web?.known(url) ?? false;
  const consented = call.web?.consented?.(url) ?? false;
  const resolve = consented || (call.mode === "auto" && known) ? (call.web?.resolve ?? systemResolver) : undefined;
  const danger = await inspectTarget(url, resolve, call.web?.signal);
  if (danger.length > 0) return { allow: false, dangerous: true, reasons: danger };
  if (consented) return { allow: true };
  if (call.mode === "ask") return { allow: false, dangerous: false, reasons: [{ code: "ask_mode", params: { tool: call.tool } }] };
  if (known) return { allow: true };
  return { allow: false, dangerous: false, reasons: [{ code: "web_url_unknown", params: { url: url.href } }] };
}

async function decideMode(call: CallContext, rules: PermissionRules, home: string): Promise<Decision> {
  if (ALWAYS_ALLOWED.has(call.tool)) return { allow: true };
  if (call.tool === "web_fetch" && !call.mcp) return await decideWebFetch(call);
  const root = await physicalPath(call.scope);
  const projectRules = rules.projectRules(call.project);
  const args = (call.args ?? {}) as Record<string, unknown>;

  if (call.mcp) {
    const { server, scope, tool, readOnly } = call.mcp;
    // The rule names the tool itself (its server's scope and name, the tool's own name), not the model's
    // name for it: a project server of the same name as a global one is another tool.
    if (projectRules.some((r) => r.kind === "mcpTool" && r.scope === scope && r.server === server && r.tool === tool)) return { allow: true };
    if (call.mode === "auto" && readOnly) return { allow: true };
    return {
      allow: false,
      dangerous: false,
      reasons: [{ code: call.mode === "ask" ? "mcp_tool" : "mcp_not_read_only", params: { server, tool } }],
      alwaysRules: [{ kind: "mcpTool", scope, server, tool }],
    };
  }

  if (call.tool === "read" || FILE_EDIT_TOOLS.has(call.tool)) {
    const path = typeof args.path === "string" ? args.path : "";
    const outside = await outsidePath(resolvePath(call.cwd, path), "/", root);
    if (outside) return { allow: false, dangerous: true, reasons: [{ code: "outside_worktree", params: { path: outside } }] };
    if (call.tool === "read") return { allow: true };
    // An in-place session has `.git` inside its folder: its config and hooks are code for later git commands.
    const git = await gitMetadataPath(resolvePath(call.cwd, path), "/");
    if (git) return { allow: false, dangerous: true, reasons: [{ code: "git_metadata", params: { path: git } }] };
    if (call.mode === "auto") return { allow: true };
    if (projectRules.some((r) => r.kind === "edit")) return { allow: true };
    return {
      allow: false,
      dangerous: false,
      reasons: [{ code: "ask_mode", params: { tool: call.tool } }],
      alwaysRules: [{ kind: "edit" }],
    };
  }

  if (call.tool === "bash") {
    const command = typeof args.command === "string" ? args.command : "";
    const analysis = await analyzeBash(command, { cwd: call.cwd, root, home, deny: rules.denyList() });
    const reasons: PermissionReason[] = [];
    for (const d of analysis.denied) reasons.push({ code: "denylist", params: { pattern: d.pattern, command: d.command } });
    for (const path of analysis.outside) reasons.push({ code: "outside_worktree", params: { path } });
    for (const path of analysis.gitMetadata) reasons.push({ code: "git_metadata", params: { path } });
    const dangerous = reasons.length > 0;
    const allow = rules.allowList().map(patternWords);
    const covered = (argv: string[] | null, noRule: boolean): boolean => {
      if (!argv || noRule || hasUnsafeArgs(argv)) return false;
      if (call.mode === "auto" && allow.some((p) => startsWith(argv, p))) return true;
      return projectRules.some((r) => r.kind === "command" && startsWith(argv, patternWords(r.prefix)));
    };
    const uncovered = analysis.parts.filter((p) => !covered(p.argv, p.noRule));
    // Ask mode asks about every command; a project rule may cover all its parts.
    const needAsk = dangerous || uncovered.length > 0 || (call.mode === "ask" && analysis.parts.length === 0);
    if (!needAsk) return { allow: true };
    if (call.mode === "ask") reasons.push({ code: "ask_mode", params: { tool: "bash" } });
    for (const p of uncovered) {
      if (p.argv === null) reasons.push({ code: "dynamic_command", params: { command: p.text } });
      else if (call.mode === "auto") reasons.push({ code: "unknown_command", params: { command: p.text } });
    }
    const decision: Decision = { allow: false, dangerous, reasons };
    // «Всегда» only when every asked part can be a rule that would cover it next time.
    // A rule that would not match its own command (a program path with spaces) is not offered.
    const ruleFits = (argv: string[]) => {
      const rule = commandRule(argv);
      return rule.kind === "command" && isValidPattern(rule.prefix) && startsWith(argv, patternWords(rule.prefix));
    };
    if (!dangerous && uncovered.length > 0 && uncovered.every((p) => p.argv !== null && !p.noRule && !hasUnsafeArgs(p.argv) && ruleFits(p.argv))) {
      const always: PermissionRule[] = [];
      for (const p of uncovered) {
        const rule = commandRule(p.argv!);
        if (!always.some((r) => sameRule(r, rule))) always.push(rule);
      }
      decision.alwaysRules = always;
    }
    return decision;
  }

  // A tool these rules do not know: asked about, «Всегда» lets it through in this project.
  if (projectRules.some((r) => r.kind === "tool" && r.tool === call.tool)) return { allow: true };
  return {
    allow: false,
    dangerous: false,
    reasons: [{ code: "unknown_tool", params: { tool: call.tool } }],
    alwaysRules: [{ kind: "tool", tool: call.tool }],
  };
}
