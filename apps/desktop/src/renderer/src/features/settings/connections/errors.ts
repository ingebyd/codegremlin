// Text of a daemon error code in the settings (SPEC 8.1: the daemon sends codes, the client writes text).
import type { TFunction } from "i18next";
import type { ClientError } from "@code-gremlin/client";

const KNOWN = [
  "connection_in_use",
  "connection_invalid",
  "connection_exists",
  "keychain_failed",
  "config_write_failed",
  "unknown_connection",
  "model_control_unsupported",
  "model_not_found",
  "model_load_failed",
  "connection_auth_failed",
  "llm_unreachable",
  "not_connected",
] as const;

export function errorText(t: TFunction, error: ClientError): string {
  const params = (error.params ?? {}) as Record<string, unknown>;
  const code = (KNOWN as readonly string[]).includes(error.code) ? (error.code as (typeof KNOWN)[number]) : null;
  if (!code) return t("settingsConnections.errors.other", { code: error.code });
  if (code === "connection_invalid") {
    const fields = ["type", "name", "url", "format", "maxConcurrent", "apiKey"] as const;
    const field = fields.find((f) => f === params.field);
    const label = field ? t(`settingsConnections.form.fields.${field}`) : params.field === "kind" ? t("connectionKind.label") : String(params.field ?? "");
    return t("settingsConnections.errors.connection_invalid", { label });
  }
  if (code === "connection_in_use") return t("settingsConnections.errors.connection_in_use", { count: Number(params.count) || 1 });
  // Keys are checked above; the params are the daemon's own (field, modelId).
  const tr = t as unknown as (key: string, options?: Record<string, unknown>) => string;
  return tr(`settingsConnections.errors.${code}`, params);
}
