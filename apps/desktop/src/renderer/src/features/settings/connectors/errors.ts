// Text of a connector error (LINK-105): the connector codes of protocol 15, the rest as the «MCP» section says them.
import type { TFunction } from "i18next";
import type { ClientError } from "@code-gremlin/client";
import { mcpErrorText } from "../mcp/errors";

const CODES = ["unknown_connector", "connector_oauth_unavailable", "connector_token_invalid", "connector_name_taken", "connector_url_mismatch"] as const;

/** `name`: the service's name, for the codes whose params carry only the id. */
export function connectorErrorText(t: TFunction, error: ClientError, name: string): string {
  const code = error.code as string;
  const params = (error.params ?? {}) as Record<string, unknown>;
  if ((CODES as readonly string[]).includes(code)) {
    const tr = t as unknown as (key: string, options?: Record<string, unknown>) => string;
    // `connector_name_taken` names the user's own server; the others the service.
    const value = code === "connector_name_taken" && typeof params.name === "string" ? params.name : name;
    return tr(`settingsConnectors.errors.${code}`, { name: value });
  }
  return mcpErrorText(t, error);
}
