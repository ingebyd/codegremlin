// Text of an MCP error code in the settings (SPEC 8.1: the daemon sends codes and params, the client writes
// the text). Codes the section does not know go to the connections' text (keychain, config write, other).
import type { TFunction } from "i18next";
import type { ClientError } from "@code-gremlin/client";
import { errorText } from "../connections/errors";

const SIMPLE = [
  "unknown_mcp_server",
  "mcp_server_exists",
  "mcp_project_config_invalid",
  "mcp_needs_approval",
  "mcp_config_changed",
  "mcp_start_failed",
  "mcp_server_exited",
  "mcp_unauthorized",
  "mcp_timeout",
  "mcp_request_failed",
  "mcp_env_missing",
  "mcp_server_changed",
  "mcp_oauth_unsupported",
  "mcp_oauth_unreachable",
  "mcp_oauth_denied",
  "mcp_oauth_timeout",
  "mcp_oauth_cancelled",
  "mcp_oauth_state_invalid",
] as const;

const JSON_REASONS = ["syntax", "end", "duplicate", "root", "servers", "entry", "name", "connector", "unknown_field", "transport_field", "field", "command", "projects", "secret", "size"];

const FIELDS = ["name", "type", "command", "args", "env", "url", "headers", "timeoutMs"] as const;

export function mcpErrorText(t: TFunction, error: ClientError): string {
  const params = (error.params ?? {}) as Record<string, unknown>;
  const tr = t as unknown as (key: string, options?: Record<string, unknown>) => string;
  const code = error.code as string;
  if ((SIMPLE as readonly string[]).includes(code)) return tr(`settingsMcp.errors.${code}`, { ...params });
  switch (code) {
    case "mcp_login_url_invalid":
      return t("mcpLogin.urlInvalid");
    // A limit to projects for a daemon before protocol 44 (MCP-181): the client sent nothing.
    case "unsupported_by_daemon":
      return t("mcpAccess.unsupported");
    case "mcp_server_invalid": {
      // `env.NAME` / `secretEnv.NAME` name one variable, `headers.Name` / `secretHeaders.Name` one header.
      const field = String(params.field ?? "");
      if (field === "projects") return t("mcpAccess.invalid");
      const dot = field.indexOf(".");
      if (dot > 0) {
        const base = field.slice(0, dot);
        const name = field.slice(dot + 1);
        if (base === "env" || base === "secretEnv") return t("settingsMcp.errors.mcp_server_invalid_env", { name });
        if (base === "headers" || base === "secretHeaders") return t("settingsMcp.errors.mcp_server_invalid_header", { name });
      }
      const known = FIELDS.find((f) => f === field);
      return t("settingsMcp.errors.mcp_server_invalid", { label: known ? t(`settingsMcp.errors.fields.${known}`) : field });
    }
    // The servers JSON (MCP-182): what is wrong, on which line.
    case "mcp_json_invalid": {
      const reason = String(params.reason ?? "");
      const field = String(params.field ?? "");
      const key = reason === "field" && field === "command" ? "command" : reason === "field" && field === "projects" ? "projects" : reason;
      return JSON_REASONS.includes(key) ? tr(`mcpJson.errors.${key}`, { ...params }) : tr("mcpJson.errors.field", { ...params });
    }
    case "mcp_json_stale":
      return t("mcpJson.stale");
    case "mcp_unavailable": {
      const ms = Number(params.retryInMs);
      return Number.isFinite(ms) && ms > 0 ? t("settingsMcp.errors.mcp_unavailable_retry", { seconds: Math.max(1, Math.ceil(ms / 1000)) }) : t("settingsMcp.errors.mcp_unavailable");
    }
    case "mcp_settings_invalid":
      return t(params.field === "threshold" ? "settingsMcp.errors.mcp_settings_invalid_threshold" : "settingsMcp.errors.mcp_settings_invalid");
    case "mcp_oauth_failed": {
      const reason = typeof params.reason === "string" ? params.reason : "";
      if (reason === "invalid_grant") return t("settingsMcp.errors.mcp_oauth_failed_grant");
      return reason ? t("settingsMcp.errors.mcp_oauth_failed_reason", { reason }) : t("settingsMcp.errors.mcp_oauth_failed");
    }
    default:
      return errorText(t, error);
  }
}
