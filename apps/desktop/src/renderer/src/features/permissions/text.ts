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
  const details = request.tool === "bash" ? [] : view.details.filter((d) => d.name === "content" || d.name === "old" || d.name === "new");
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
    const text = t(`permission.reason.${r.code}`, { pattern: param(r, "pattern") });
    if (seen.has(text)) continue;
    seen.add(text);
    parts.push(text);
  }
  return parts.join(" · ");
}

/**
 * What allowing a dangerous call does: the sentence of its most serious dangerous reason (the daemon
 * sends them most serious first; the other reasons are in the title's mono note).
 */
export function consequenceText(t: TFunction, request: Pick<PermissionRequest, "tool" | "reasons">): string {
  for (const r of request.reasons) {
    if (r.code === "denylist") return t("permission.consequence.denylist");
    if (r.code === "outside_worktree")
      return t(request.tool === "read" ? "permission.consequence.outside_worktree_read" : "permission.consequence.outside_worktree", { path: param(r, "path") });
    if (r.code === "git_metadata") return t("permission.consequence.git_metadata", { path: param(r, "path") || ".git" });
  }
  return "";
}

/** What «Всегда» lets through in the project from now on (the button's hint): «pnpm add …», all edits. */
export function alwaysText(t: TFunction, rules: readonly PermissionRule[]): string {
  const parts = rules.map((r) =>
    r.kind === "command"
      ? t("permission.alwaysRule.command", { prefix: r.prefix })
      : r.kind === "edit"
        ? t("permission.alwaysRule.edit")
        : r.kind === "mcpTool"
          ? t("permissionMcp.alwaysRule", { tool: r.tool, server: r.server })
          : t("permission.alwaysRule.tool", { tool: r.tool }),
  );
  return t("permission.alwaysHint", { rules: parts.join(", ") });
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
