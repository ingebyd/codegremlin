// What a connector card shows (LINK-105), from the daemon's status, the stored credentials and a sign-in started
// in this window. Shared by the section and the right panel's «нужно переподключить N».
import type { ClientError, ConnectorInfo, McpServerInfo } from "@code-gremlin/client";

/** A sign-in of a connector started here: pending until the browser comes back. */
export interface ConnectorLoginView {
  status: "pending" | "done" | "failed";
  error?: ClientError;
  /** Started while the connector was not connected (a first sign-in, not a reconnect). */
  fresh?: boolean;
  /** A device flow (LINK-107): the code to enter on the service's page. */
  device?: DeviceCode;
}

/** The code of a device flow sign-in (LINK-107): entered at `verificationUri` before `expiresAt` (ms since epoch). */
export interface DeviceCode {
  userCode: string;
  verificationUri: string;
  expiresAt: number;
  /** Whether the code went to the clipboard by itself when it came (LINK-108). */
  copied?: boolean;
}

/**
 * - `idle`: not connected;
 * - `waiting`: a sign-in started here waits for the browser;
 * - `connecting`, `connected`, `error`: the daemon's status;
 * - `unfinished`: `needs_auth` after a first sign-in started here (from «не подключён») that did not end
 *   with credentials: abandoned, or the browser said no;
 * - `reconnect`: any other `needs_auth`: credentials the service no longer takes (a revoked OAuth grant leaves
 *   none behind, so the absence of credentials alone does not mean a sign-in was never finished).
 */
export type ConnectorPhase = "idle" | "waiting" | "connecting" | "connected" | "unfinished" | "reconnect" | "error";

/** Whether OAuth tokens of the connector's server are stored (the global MCP list knows it; `ConnectorInfo` does not). */
export function oauthSignedIn(info: ConnectorInfo, servers: readonly McpServerInfo[]): boolean {
  return servers.some((x) => x.scope === "global" && x.name === info.id && x.connector === info.id && x.signedIn === true);
}

/** Whether the connector has credentials of some kind (a token, OAuth tokens). */
export function hasCredentials(info: ConnectorInfo, servers: readonly McpServerInfo[]): boolean {
  return info.hasToken || info.signedInWith !== undefined || oauthSignedIn(info, servers);
}

export function connectorPhase(info: ConnectorInfo, servers: readonly McpServerInfo[], login?: ConnectorLoginView | null): ConnectorPhase {
  if (login?.status === "pending") return "waiting";
  switch (info.status) {
    case "not_connected":
      return "idle";
    case "connecting":
      return "connecting";
    case "connected":
      return "connected";
    case "error":
      return "error";
    case "needs_auth":
      return login?.fresh && !hasCredentials(info, servers) ? "unfinished" : "reconnect";
    default:
      // A status a newer daemon added: shown as not connected.
      return "idle";
  }
}

/** The connectors to reconnect: the right panel's line counts them. */
export function reconnectCount(list: readonly ConnectorInfo[], servers: readonly McpServerInfo[], logins: Readonly<Record<string, ConnectorLoginView>> = {}): number {
  return list.filter((x) => connectorPhase(x, servers, logins[x.id]) === "reconnect").length;
}
