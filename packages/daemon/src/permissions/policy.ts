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
//
// Browser (BRW-157): reading the page (`browser_read`, `browser_find`, `browser_scroll`, `browser_screenshot`,
// `browser_console`, `browser_network`, `browser_tabs`) always runs. `browser_navigate` is decided like `web_fetch`, but
// a loopback address (a dev server) runs in auto without asking and a port is no reason by itself; a private address
// or another scheme is dangerous. `browser_click` asks in ask. `browser_type`, and `browser_key` with keys that type or
// may send a form, ask in ask and auto (`browser_input`), never with «Всегда».
import { homedir } from "node:os";
import { resolvePath } from "../tools/common.ts";
import type { McpScope, PermissionMode, PermissionReason, PermissionRule } from "../protocol.ts";
import { isIP } from "node:net";
import { addressKind, isLoopbackName } from "../web/address.ts";
import { addressesOf, bareHost, inspectTarget, parseUrl, type Resolver, systemResolver } from "../web/net.ts";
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
   * For `web_fetch` (WEB-135) and `browser_navigate` (BRW-157): whether a URL came from this session's search results or the user's messages
   * (`known`), and whether the user let this URL through on a card in this turn (`consented`).
   */
  web?: {
    known: (url: URL) => boolean;
    consented?: (url: URL) => boolean;
    /**
     * `browser_navigate` (BRW-157): the URL's origin is one of a dev server of the session or of a URL the user gave. A
     * dev server's origin counts only while its own processes still listen on its port (BRW-164), checked now.
     */
    local?: (url: URL) => boolean | Promise<boolean>;
    resolve?: Resolver;
    signal?: AbortSignal;
  };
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
const ALWAYS_ALLOWED = new Set(["browser_read", "browser_find", "browser_scroll", "browser_screenshot", "browser_console", "browser_network", "browser_tabs", "start_task", "message_task", "list_tasks", "ask_user", "ask_parent", "notify_parent", "chapter", "update_plan", "propose_chip", "turn_summary", "script", "mcp_search", "mcp_describe", "memory_read", "memory_write", "chats_search", "chat_read", "web_search", "design_list", "design_read", "design_write", "design_show"]);
const FILE_EDIT_TOOLS = new Set(["write", "edit"]);

/** Calls a turn that read web content asks about (WEB-135, layer 3): they act, or reach other sessions or memory. */
export function taintedCall(call: Pick<CallContext, "tool" | "mcp"> & { args?: unknown }): boolean {
  if (call.mcp) return !call.mcp.readOnly;
  if (call.tool === "dev_server") return devServerStart(call.args) !== null;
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

/** Keys of `browser_key` that only move (focus, scroll, a menu's item): no text goes in, no form is sent. */
const MOVING_KEYS = new Set(["tab", "escape", "esc", "arrowup", "arrowdown", "arrowleft", "arrowright", "up", "down", "left", "right", "home", "end", "pageup", "pagedown"]);

/** Whether `keys` of `browser_key` only move: each press a moving key, with shift at most. */
export function movingKeys(keys: unknown): boolean {
  if (typeof keys !== "string" || keys.trim() === "") return false;
  for (const combo of keys.trim().split(/\s+/)) {
    const parts = combo.split("+");
    const key = parts.pop()!.toLowerCase();
    if (!MOVING_KEYS.has(key)) return false;
    if (parts.some((m) => m.toLowerCase() !== "shift")) return false;
  }
  return true;
}

/** The URL argument of `browser_navigate` as the window takes it (trimmed), and whether it is a history step. */
export function browserNavigateTarget(raw: unknown): { history: boolean; url: URL | null } {
  const text = typeof raw === "string" ? raw.trim() : raw;
  if (text === "back" || text === "forward") return { history: true, url: null };
  return { history: false, url: parseUrl(text) };
}

const askMode = (call: CallContext): Decision => ({ allow: false, dangerous: false, reasons: [{ code: "ask_mode", params: { tool: call.tool } }] });

/**
 * `browser_navigate` (BRW-157), like `web_fetch`: `back` and `forward` go where the browser was; a loopback address
 * (`localhost`, 127.0.0.1, `[::1]`, a name whose every address is loopback) runs in auto, asks in ask, and once the
 * session read web content (`taint`) runs in auto only on the origin of a dev server of the session or of a URL the
 * user gave (a page must not steer the agent to the user's local services); another non-public address or a scheme
 * other than http(s) is dangerous; a public one runs in auto when it came from the user or a search, fragment included
 * (the page reads the fragment), else asks. A name is resolved only for such a URL or one the user let through on a
 * card (layer 4). The browser resolves the name again when it loads (and follows redirects itself): this check is the
 * daemon's, the browser's own rules are BRW-154's. A name that does not resolve here asks (`web_unresolved`): the
 * browser's own lookup may still succeed.
 */
async function decideBrowserNavigate(call: CallContext): Promise<Decision> {
  const target = browserNavigateTarget((call.args as { url?: unknown } | null | undefined)?.url);
  if (target.history) return call.mode === "ask" ? askMode(call) : { allow: true };
  const url = target.url;
  // Not an URL: the window refuses it without going anywhere.
  if (!url) return { allow: true };
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { allow: false, dangerous: true, reasons: [{ code: "web_scheme", params: { url: url.href, scheme: url.protocol.replace(/:$/, "") } }] };
  }
  const consented = call.web?.consented?.(url) ?? false;
  const known = call.web?.known(url) ?? false;
  const host = bareHost(url);
  // Trust only names Chromium itself maps to this machine; an alias such as `ip6-localhost` goes through the normal
  // provenance and address checks (BRW-164): the resolver may send it elsewhere.
  let loopback = isLoopbackName(host) || (isIP(host) !== 0 && addressKind(host) === "loopback");
  if (!loopback && isIP(host) !== 0 && addressKind(host) !== null) {
    return { allow: false, dangerous: true, reasons: [{ code: "web_local_address", params: { url: url.href, host, address: host } }] };
  }
  if (!loopback && isIP(host) === 0 && (consented || (call.mode === "auto" && known))) {
    // Every address of the name: one private address among loopback ones is still a private target.
    const addresses = await addressesOf(url, call.web?.resolve ?? systemResolver, call.web?.signal).catch(() => null);
    // Not resolved here (no answer in time, an error): the browser's own lookup may still succeed, so the target is
    // unchecked. The user decides, unless they already did.
    if (addresses === null || addresses.length === 0) {
      if (!consented) return { allow: false, dangerous: false, reasons: [{ code: "web_unresolved", params: { url: url.href, host } }] };
    } else {
      const bad = addresses.find((a) => addressKind(a.address) !== null && addressKind(a.address) !== "loopback");
      if (bad) return { allow: false, dangerous: true, reasons: [{ code: "web_local_address", params: { url: url.href, host, address: bad.address } }] };
      // A loopback answer next to public ones: the browser may pick it, so the name counts as this machine.
      loopback = addresses.some((a) => addressKind(a.address) === "loopback");
    }
  }
  if (consented) return { allow: true };
  if (call.mode === "ask") return askMode(call);
  if (loopback) {
    if (call.taint && !((await call.web?.local?.(url)) ?? false)) return { allow: false, dangerous: false, reasons: [call.taint] };
    return { allow: true };
  }
  if (known) return { allow: true };
  return { allow: false, dangerous: false, reasons: [{ code: "web_url_unknown", params: { url: url.href } }] };
}

/**
 * `browser_type`, `browser_key` and a `browser_click` with `submit` (BRW-157): text into a page, or keys or a click
 * that may send a form, ask in ask and auto.
 */
function decideBrowserInput(call: CallContext): Decision {
  const args = (call.args ?? {}) as Record<string, unknown>;
  if (call.tool === "browser_key" && movingKeys(args.keys)) {
    return call.mode === "ask" ? { allow: false, dangerous: false, reasons: [{ code: "ask_mode", params: { tool: call.tool } }] } : { allow: true };
  }
  const params: Record<string, string> = { tool: call.tool };
  if (typeof args.ref === "string") params.ref = args.ref.slice(0, 40);
  if (call.tool === "browser_key" && typeof args.keys === "string") params.keys = args.keys.slice(0, 200);
  if (args.submit === true) params.submit = "true";
  return { allow: false, dangerous: false, reasons: [{ code: "browser_input", params }] };
}

/**
 * A `dev_server` call that runs a command (BRW-155): its command and the folder it runs in (relative to the session's).
 * `null` for the other actions: they only read the session's servers or stop them.
 */
function devServerStart(args: unknown): { command: string; cwd?: string } | null {
  const a = (args ?? {}) as Record<string, unknown>;
  if (a.action !== "start") return null;
  return { command: typeof a.command === "string" ? a.command : "", ...(typeof a.cwd === "string" && a.cwd.length > 0 ? { cwd: a.cwd } : {}) };
}

async function decideMode(call: CallContext, rules: PermissionRules, home: string): Promise<Decision> {
  if (ALWAYS_ALLOWED.has(call.tool)) return { allow: true };
  // `dev_server` (BRW-155): `start` is a command like `bash`'s, run in its folder; the other actions are not asked about.
  if (call.tool === "dev_server" && !call.mcp) {
    const start = devServerStart(call.args);
    if (!start) return { allow: true };
    return await decideCommand(call, rules, home, start.command, start.cwd);
  }
  if (call.tool === "web_fetch" && !call.mcp) return await decideWebFetch(call);
  if (call.tool === "browser_navigate" && !call.mcp) return await decideBrowserNavigate(call);
  if ((call.tool === "browser_type" || call.tool === "browser_key") && !call.mcp) return decideBrowserInput(call);
  if (call.tool === "browser_click" && !call.mcp) {
    // A click that may send a form (`submit: true`, after the window refused it as a submit button) asks like typing.
    if ((call.args as { submit?: unknown } | null | undefined)?.submit === true) return decideBrowserInput(call);
    return call.mode === "ask" ? askMode(call) : { allow: true };
  }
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

  if (call.tool === "bash") return await decideCommand(call, rules, home, typeof args.command === "string" ? args.command : "");

  // A tool these rules do not know: asked about, «Всегда» lets it through in this project.
  if (projectRules.some((r) => r.kind === "tool" && r.tool === call.tool)) return { allow: true };
  return {
    allow: false,
    dangerous: false,
    reasons: [{ code: "unknown_tool", params: { tool: call.tool } }],
    alwaysRules: [{ kind: "tool", tool: call.tool }],
  };
}

/**
 * A shell command (`bash`, `dev_server` start): asked by its parts, the denylist and the paths it reaches. `dir`: the
 * folder it runs in, relative to the session's (`dev_server`'s `cwd`); outside the worktree it is dangerous.
 */
async function decideCommand(call: CallContext, rules: PermissionRules, home: string, command: string, dir?: string): Promise<Decision> {
  const root = await physicalPath(call.scope);
  const projectRules = rules.projectRules(call.project);
  const reasons: PermissionReason[] = [];
  let cwd = call.cwd;
  if (dir !== undefined) {
    cwd = resolvePath(call.cwd, dir);
    const outside = await outsidePath(cwd, "/", root);
    if (outside) reasons.push({ code: "outside_worktree", params: { path: outside } });
    // A command run inside `.git` (an in-place session has it in its folder) may write git's hooks and config.
    const git = outside ? null : await gitMetadataPath(cwd, "/");
    if (git) reasons.push({ code: "git_metadata", params: { path: git } });
  }
  const analysis = await analyzeBash(command, { cwd, root, home, deny: rules.denyList() });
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
  if (call.mode === "ask") reasons.push({ code: "ask_mode", params: { tool: call.tool } });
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
