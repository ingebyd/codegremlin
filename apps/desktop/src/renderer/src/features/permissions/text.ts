// Texts of a permission request (CONN-038): what it asks about, why, and what allowing it does. The
// daemon sends codes and parameters only (SPEC 8.1); the words come from the dictionaries.
import type { TFunction } from "i18next";
import type { ClientError, PermissionReason, PermissionRequest, PermissionRule } from "@code-gremlin/client";
import { toolCallView, type McpRef } from "@/features/transcript/model";

/** The server and tool of an MCP call, from the request (MCP-048); the GUI never parses the `mcp__` name (MCP-055). */
export function reasonMcp(request: Pick<PermissionRequest, "tool" | "mcp">): McpRef | undefined {
  return request.mcp ? { server: request.mcp.server, tool: request.mcp.tool } : undefined;
}

/** The command of a bash call, the path of a file tool, the arguments of anything else. */
export function requestSubject(request: Pick<PermissionRequest, "tool" | "args" | "mcp">): { line: string; full: string; details: readonly { name: string; text: string }[] } {
  const view = toolCallView({ name: request.tool, args: request.args, status: "running", ...(request.mcp ? { mcp: request.mcp } : {}) });
  // write / edit: the text they would write (the command of bash is `full` already).
  // dev_server start (BRW-155): the folder it runs in, so two packages' `pnpm dev` cards differ.
  // browser_type (BRW-157): the text the agent would type into the page.
  const shown = request.tool === "dev_server" ? ["cwd", "port"] : request.tool === "browser_type" ? ["text"] : ["content", "old", "new"];
  const details = request.tool === "bash" ? [] : view.details.filter((d) => shown.includes(d.name));
  return { line: view.subject, full: view.subjectArg.text, details };
}

const param = (r: { params?: Record<string, unknown> }, key: string) => {
  const v = r.params?.[key];
  return typeof v === "string" || typeof v === "number" ? String(v) : "";
};

/** «denylist: rm -rf · вне worktree»: the reasons of a dangerous card, most serious first. */
export function reasonsText(t: TFunction, reasons: readonly PermissionReason[]): string {
  const seen = new Set<string>();
  const parts: string[] = [];
  for (const r of reasons) {
    const text = r.code === "web_tainted" ? taintedReason(t, r) : t(`permission.reason.${r.code}`, { pattern: param(r, "pattern") });
    if (seen.has(text)) continue;
    seen.add(text);
    parts.push(text);
  }
  return parts.join(" · ");
}

/** The short `web_tainted` reason of a dangerous card's title: what was read, and by a chip or the parent (WEB-137). */
function taintedReason(t: TFunction, r: PermissionReason): string {
  const domain = param(r, "domain");
  if (r.params?.kind === "fetch" && domain) {
    const via = param(r, "via");
    if (via === "chip") return t("permissionWeb137.reasonChipFetch", { domain });
    if (via === "parent") return t("permissionWeb137.reasonParentFetch", { domain });
    return t("permissionWeb.reasonTaintedFetch", { domain });
  }
  if (r.params?.kind === "search") return t("permissionWeb.reasonTaintedSearch");
  return t("permission.reason.web_tainted");
}

/**
 * The sentence under a card about web data in the context (WEB-136, WEB-137): what was read, and whether the session
 * read it or a chip or the parent did (`via`, protocol 31).
 */
function taintedLine(t: TFunction, r: PermissionReason): string {
  const search = r.params?.kind === "search";
  const values = { domain: param(r, "domain") || "?", query: param(r, "query"), title: param(r, "viaTitle") || "?" };
  const via = param(r, "via");
  if (via === "chip") return t(search ? "permissionWeb137.chipSearch" : "permissionWeb137.chipFetch", values);
  if (via === "parent") return t(search ? "permissionWeb137.parentSearch" : "permissionWeb137.parentFetch", values);
  return t(search ? "permissionWeb137.taintedSearch" : "permissionWeb137.taintedFetch", values);
}

/**
 * What allowing a dangerous call does: the sentence of its most serious dangerous reason (the daemon
 * sends them most serious first; the other reasons are in the title's mono note).
 */
export function consequenceText(t: TFunction, request: Pick<PermissionRequest, "tool" | "reasons">): string {
  // A dangerous `web_fetch` may need several exceptions at once (a local address on another port, WEB-136): allowing
  // it grants them all, so the card says each.
  const web: string[] = [];
  for (const r of request.reasons) {
    if (r.code === "denylist") return t("permission.consequence.denylist");
    if (r.code === "outside_worktree")
      return t(request.tool === "read" ? "permission.consequence.outside_worktree_read" : "permission.consequence.outside_worktree", { path: param(r, "path") });
    if (r.code === "git_metadata") return t("permission.consequence.git_metadata", { path: param(r, "path") || ".git" });
    // A chat's protected place (POLISH-222): keys, passwords, the daemon's data.
    if (r.code === "sensitive_path")
      return t(request.tool === "read" ? "permission.consequence.sensitive_path_read" : "permission.consequence.sensitive_path", { path: param(r, "path") });
    if (r.code === "hard_link")
      return t(request.tool === "read" ? "permission.consequence.hard_link_read" : "permission.consequence.hard_link", { path: param(r, "path") });
    if (r.code === "web_local_address") {
      const host = param(r, "host");
      const address = param(r, "address");
      const target = address && address !== host ? `${host} (${address})` : host || address || param(r, "url");
      web.push(t("permissionWeb.local", { target }));
    }
    if (r.code === "web_scheme") web.push(t("permissionWeb.scheme", { scheme: param(r, "scheme") || param(r, "url") }));
    if (r.code === "web_port") web.push(t("permissionWeb.port", { port: param(r, "port") }));
  }
  return web.join(". ");
}

/**
 * Why a call asks because of the web (WEB-136), one sentence per reason, for the line under the card: a `web_fetch`
 * of a URL not from search or the user, a `web_fetch` in Запрос, and any risky action while web content is in the
 * context («в контексте есть текст страницы <домен>», «чип «X» прочитал страницу <домен>»). Other reasons say nothing here (the card shows them as before).
 */
export function webReasonLines(t: TFunction, request: Pick<PermissionRequest, "tool" | "reasons" | "browserPage">): string[] {
  const lines: string[] = [];
  for (const r of request.reasons) {
    let line = "";
    if (r.code === "web_url_unknown") line = t("permissionWeb.urlUnknown");
    else if (r.code === "ask_mode" && request.tool === "web_fetch") line = t("permissionWeb.askMode");
    // The built-in browser (BRW-157): typing and form keys always ask; in Запрос every action does.
    else if (r.code === "browser_input") line = t("permissionBrowser.input");
    else if (r.code === "web_unresolved") line = t("permissionBrowser.unresolved", { host: param(r, "host") || param(r, "url") });
    else if (r.code === "ask_mode" && request.tool.startsWith("browser_")) line = t("permissionBrowser.askMode");
    else if (r.code === "web_tainted") line = taintedLine(t, r);
    if (line && !lines.includes(line)) lines.push(line);
  }
  // The page a browser action is bound to (BRW-164): the tab the agent acts on, whatever tab is open now.
  if (request.browserPage) lines.push(t("permissionBrowser.page", { url: request.browserPage, interpolation: { escapeValue: false } }));
  return lines;
}

/**
 * What «Всегда» lets through in the project from now on (the button's hint): «pnpm add …», all edits. A chat's rule
 * (POLISH-222, `project` `chat:<id>`) holds in that chat only.
 */
export function alwaysText(t: TFunction, rules: readonly PermissionRule[], project = ""): string {
  const chat = project.startsWith("chat:");
  const parts = rules.map((r) =>
    r.kind === "command"
      ? t("permission.alwaysRule.command", { prefix: r.prefix })
      : r.kind === "edit"
        ? t(chat ? "permission.alwaysRule.editChat" : "permission.alwaysRule.edit")
        : r.kind === "mcpTool"
          ? t("permissionMcp.alwaysRule", { tool: r.tool, server: r.server })
          : t("permission.alwaysRule.tool", { tool: r.tool }),
  );
  return t(chat ? "permission.alwaysHintChat" : "permission.alwaysHint", { rules: parts.join(", ") });
}

/** The sidebar recap of a session waiting for an answer (screen 1: «Ждёт разрешения: pnpm add»). */
export function waitingRecap(t: TFunction, request: Pick<PermissionRequest, "tool" | "args" | "mcp">): string {
  // An MCP call: which tool of which server, not its arguments.
  const mcp = reasonMcp(request);
  const subject = mcp ? `${mcp.server} · ${mcp.tool}` : requestSubject(request).line || request.tool;
  return t("permission.recap", { subject });
}

/** The line under the composer for a failed answer or mode change. */
export function permissionErrorText(t: TFunction, command: "permissionReply" | "setPermissionMode", error: ClientError): string {
  switch (error.code) {
    case "permission_request_gone":
      return t("permission.errors.gone");
    case "always_not_offered":
      return t("permission.errors.alwaysNotOffered");
    case "config_write_failed":
      return t("permission.errors.configWriteFailed", { path: param(error, "path") || "config.json" });
    case "not_connected":
    case "connection_lost":
      return t("permission.errors.notConnected");
    case "mode_follows_parent":
      return t("permission.errors.modeFollowsParent");
    case "save_failed":
      return t("permission.errors.modeSaveFailed");
    default:
      return t(command === "permissionReply" ? "permission.errors.replyFailed" : "permission.errors.modeFailed", { code: error.code });
  }
}
