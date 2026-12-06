// Connectors (LINK-104): ready remote MCP servers of a small catalog that the user connects from the settings
// with one button. A connected connector is a global MCP server (`config.json` `mcpServers`, named by the
// connector's id, marked `connector`), so every session has it as any global server. It signs in by the
// MCP OAuth flow (`mcp.login`), or, where the service does not let this app in by OAuth, with a personal
// token kept in `secrets.json` and sent as a header.
//
// Catalog (checked against the services' documentation and live on 2026-11-27):
// - GitHub: https://api.githubcopilot.com/mcp/ (Streamable HTTP).
//   Docs: https://docs.github.com/en/copilot/how-tos/provide-context/use-mcp-in-your-ide/set-up-the-github-mcp-server
//   and https://github.com/github/github-mcp-server/blob/main/docs/remote-server.md. A PAT goes as
//   `Authorization: Bearer <PAT>`. OAuth: the authorization server (https://github.com/login/oauth) has no
//   registration endpoint, so a host needs its own GitHub App or OAuth App (docs/host-integration.md). Code
//   Gremlin has its own OAuth App (LINK-107: Client ID below, a public identifier, no secret; Device Flow and
//   expiring user tokens on), and signs in by the device flow
//   (https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps#device-flow): the
//   token goes as `Authorization: Bearer`, and it is refreshed without a client secret (allowed for device flow
//   tokens). Scopes: `repo` (repositories, issues, pull requests, private ones too) and `read:org` (teams and
//   organization issue types), the README's per-tool lists; a tool that needs more (`workflow`, `gist`,
//   `notifications`...) gets the server's scope challenge, which this app does not follow (an error of that call).
// - Linear: https://mcp.linear.app/mcp (Streamable HTTP). Docs: https://linear.app/docs/mcp. OAuth 2.1 with
//   dynamic client registration (live: metadata, registration and the authorization URL all worked); an API
//   key goes as `Authorization: Bearer <key>`.
import { DaemonError, toUserError } from "../errors.ts";
import type { ConnectorAuth, ConnectorDeviceCode, ConnectorInfo, McpServerInfo } from "../protocol.ts";
import type { McpServerConfig } from "./config.ts";
import type { McpManager } from "./manager.ts";
import type { DeviceFlowSpec } from "./oauth.ts";
import type { McpRegistry } from "./registry.ts";

/** One connector of the catalog. */
export interface ConnectorSpec {
  id: string;
  name: string;
  url: string;
  docs: string;
  tokenDocs: string;
  /** The header a token goes in, and what comes before the token in it. */
  tokenHeader: string;
  tokenPrefix: string;
  /** What the live check found: OAuth lets this app in, or why not. */
  oauth: { available: true } | { available: false; reason: string };
  /** OAuth by the device flow of this app's own client id (LINK-107) instead of the MCP OAuth flow. */
  device?: DeviceFlowSpec;
}

/** Code Gremlin's OAuth App in GitHub (LINK-107): a public identifier, no secret. */
export const GITHUB_CLIENT_ID = "Ov23lifhUWDqSmceK65i";

export const CONNECTOR_CATALOG: readonly ConnectorSpec[] = [
  {
    id: "github",
    name: "GitHub",
    url: "https://api.githubcopilot.com/mcp/",
    docs: "https://docs.github.com/en/copilot/how-tos/provide-context/use-mcp-in-your-ide/set-up-the-github-mcp-server",
    tokenDocs: "https://github.com/settings/personal-access-tokens",
    tokenHeader: "Authorization",
    tokenPrefix: "Bearer ",
    oauth: { available: true },
    device: {
      clientId: GITHUB_CLIENT_ID,
      scopes: ["repo", "read:org"],
      codeUrl: "https://github.com/login/device/code",
      tokenUrl: "https://github.com/login/oauth/access_token",
    },
  },
  {
    id: "linear",
    name: "Linear",
    url: "https://mcp.linear.app/mcp",
    docs: "https://linear.app/docs/mcp",
    tokenDocs: "https://linear.app/settings/account/security",
    tokenHeader: "Authorization",
    tokenPrefix: "Bearer ",
    oauth: { available: true },
  },
];

/** A token as the user pastes it: a `Bearer ` prefix dropped; visible ASCII only (it goes into a header). */
function cleanToken(id: string, raw: unknown): string {
  if (typeof raw !== "string") throw new DaemonError("connector_token_invalid", { id });
  let token = raw.trim();
  // A pasted `Bearer <token>` (or `Bearer` alone, which is no token).
  const prefixed = /^bearer(?:\s+([\s\S]*))?$/i.exec(token);
  if (prefixed) token = (prefixed[1] ?? "").trim();
  if (!/^[\x21-\x7e]{1,4000}$/.test(token)) throw new DaemonError("connector_token_invalid", { id });
  return token;
}

export interface ConnectorsOptions {
  registry: McpRegistry;
  manager: McpManager;
  /** Default: `CONNECTOR_CATALOG` (tests point it at fake servers). */
  catalog?: readonly ConnectorSpec[];
  /** A connector changed in a way no MCP event tells (what a `connect` learned of OAuth). */
  onChange?: () => void;
  /** Logs (never a token). Default `console.warn`. */
  log?: (line: string) => void;
}

/** The same URL however written (`URL.href`). */
function sameUrl(a: string | undefined, b: string): boolean {
  try {
    return a !== undefined && new URL(a).href === new URL(b).href;
  } catch {
    return false;
  }
}

/** The connector commands of the protocol (`connectors.*`) over the MCP registry and manager. */
export class Connectors {
  private readonly catalog: readonly ConnectorSpec[];
  /** What a `connect` learned of a service's OAuth since the daemon started (it wins over the catalog's). */
  private readonly learned = new Map<string, ConnectorSpec["oauth"]>();
  private readonly log: (line: string) => void;
  private readonly unsubscribe: () => void;
  /** One command of a connector at a time (a connect's discovery, a token, a disconnect). */
  private readonly locks = new Map<string, Promise<unknown>>();

  constructor(private readonly opts: ConnectorsOptions) {
    this.catalog = opts.catalog ?? CONNECTOR_CATALOG;
    this.log = opts.log ?? ((l) => console.warn(l));
    // A login that worked replaces a stored token: OAuth is what the user chose last. Should this fail (or
    // the daemon stop first), the next `connectors.list` deletes the token again.
    // A connector's entry starts only as the catalog has it: a token never goes to another URL.
    opts.manager.setEntryCheck((name, c) => {
      if (c.connector === undefined) return;
      const spec = this.catalog.find((s) => s.id === c.connector);
      if (!spec || spec.id !== name || c.type !== "http" || !sameUrl(c.url, spec.url)) throw new DaemonError("connector_url_mismatch", { id: c.connector });
    });
    this.unsubscribe = opts.manager.subscribeLogins((r) => {
      if (!r.ok || r.scope !== "global") return;
      const spec = this.catalog.find((s) => s.id === r.name);
      if (!spec || this.registry.get(spec.id)?.connector !== spec.id) return;
      this.learn(spec, { available: true });
      const ref = this.tokenRef(spec);
      if (ref !== undefined) void this.serial(spec.id, () => this.dropToken(spec, ref)).catch((err) => this.log(`[connector ${spec.id}] cannot delete the old token: ${(err as Error).message}`));
    });
  }

  private get registry(): McpRegistry {
    return this.opts.registry;
  }

  private get manager(): McpManager {
    return this.opts.manager;
  }

  /** Whether a global server is a catalog connector's own entry (marked with its id): removed by `disconnect`. */
  ownsEntry(name: string): boolean {
    return this.isConnectorServer(name) && this.registry.get(name)?.connector === name;
  }

  /** Whether a global server name is a connector's (its changes are the connectors' too). */
  isConnectorServer(name: string): boolean {
    return this.catalog.some((s) => s.id === name);
  }

  private spec(id: unknown): ConnectorSpec {
    const spec = this.catalog.find((s) => s.id === id);
    if (!spec) throw new DaemonError("unknown_connector", { id: String(id) });
    return spec;
  }

  private serial<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const run = (this.locks.get(id) ?? Promise.resolve()).catch(() => {}).then(fn);
    this.locks.set(id, run);
    void run
      .finally(() => {
        if (this.locks.get(id) === run) this.locks.delete(id);
      })
      .catch(() => {});
    return run;
  }

  private learn(spec: ConnectorSpec, oauth: ConnectorSpec["oauth"]): void {
    const before = JSON.stringify(this.oauthOf(spec));
    this.learned.set(spec.id, oauth);
    if (JSON.stringify(oauth) !== before) this.opts.onChange?.();
  }

  /**
   * What is stored under the connector's name: nothing, the connector's own entry (`own`), or a problem:
   * the user's own server (`connector_name_taken`), or a marked entry on another transport or URL than the
   * catalog's (`connector_url_mismatch`: a token never goes there; only a disconnect touches it).
   */
  private stored(spec: ConnectorSpec): { entry?: McpServerConfig; problem?: DaemonError } {
    const c = this.registry.get(spec.id);
    if (!c) return {};
    if (c.connector !== spec.id) return { entry: c, problem: new DaemonError("connector_name_taken", { id: spec.id, name: spec.id }) };
    if (c.type !== "http" || !sameUrl(c.url, spec.url)) return { entry: c, problem: new DaemonError("connector_url_mismatch", { id: spec.id }) };
    return { entry: c };
  }

  /** The connector's own entry for a change (none: `undefined`); any problem is thrown. */
  private own(spec: ConnectorSpec): McpServerConfig | undefined {
    const { entry, problem } = this.stored(spec);
    if (problem) throw problem;
    return entry;
  }

  private oauthOf(spec: ConnectorSpec): ConnectorSpec["oauth"] {
    return this.learned.get(spec.id) ?? spec.oauth;
  }

  /**
   * The catalog with states. `start` (the `connectors.list` command): connected ones that are idle start in
   * the background (tool counts), and a token an OAuth login left behind is deleted.
   */
  async list(start = false): Promise<ConnectorInfo[]> {
    const out: ConnectorInfo[] = [];
    for (const spec of this.catalog) {
      const info = await this.info(spec);
      out.push(info);
      if (!start) continue;
      // Whatever the status (a 401 too): `dropToken` deletes it only while OAuth credentials are stored.
      const ref = info.hasToken && info.status !== "error" ? this.tokenRef(spec) : undefined;
      if (ref !== undefined && this.oauthStored(spec)) void this.serial(spec.id, () => this.dropToken(spec, ref)).catch((err) => this.log(`[connector ${spec.id}] cannot delete the old token: ${(err as Error).message}`));
      else if (info.status === "connected" && info.toolCount === undefined) void this.manager.tools(spec.id, null).catch(() => {});
    }
    return out;
  }

  async info(spec: ConnectorSpec | string): Promise<ConnectorInfo> {
    const s = typeof spec === "string" ? this.spec(spec) : spec;
    const oauth = this.oauthOf(s);
    const out: ConnectorInfo = {
      id: s.id,
      name: s.name,
      url: s.url,
      docs: s.docs,
      tokenDocs: s.tokenDocs,
      auth: oauth.available ? "oauth" : "token",
      oauth: oauth.available ? { available: true } : { available: false, code: "oauth_unavailable", reason: oauth.reason },
      signIn: s.device ? "device" : "browser",
      status: "not_connected",
      hasToken: false,
    };
    const { entry, problem } = this.stored(s);
    if (!entry) return out;
    if (entry.projects !== undefined) out.projects = [...entry.projects];
    if (problem) {
      out.status = "error";
      out.error = toUserError(problem);
      // The connector's own entry on another URL: whether a token is stored (the disconnect warns of it).
      if (entry.connector === s.id) out.hasToken = this.tokenRef(s) !== undefined;
      return out;
    }
    let server: McpServerInfo;
    try {
      server = await this.manager.serverInfo(s.id, null);
    } catch (err) {
      out.status = "error";
      out.error = toUserError(err);
      return out;
    }
    const hasToken = (server.secretHeaders ?? []).some((h) => h.toLowerCase() === s.tokenHeader.toLowerCase());
    out.hasToken = hasToken;
    const signedInWith: ConnectorAuth | undefined = server.signedIn ? "oauth" : hasToken ? "token" : undefined;
    const st = server.state;
    if (st.status === "needs_auth" || (!signedInWith && st.status !== "error")) {
      out.status = "needs_auth";
      if (st.error) out.error = st.error;
      return out;
    }
    if (st.status === "error") {
      out.status = "error";
      if (st.error) out.error = st.error;
    } else out.status = st.status === "starting" ? "connecting" : "connected";
    if (signedInWith) out.signedInWith = signedInWith;
    if (st.status === "ready" && st.toolCount !== undefined) out.toolCount = st.toolCount;
    return out;
  }

  /**
   * Connects by OAuth: the server (made when there is none) and its login's URL, or (a device flow, LINK-107)
   * the code to enter at the service's page. A service that does not let this app in leaves nothing behind
   * (`connector_oauth_unavailable`); a device login that could not start neither.
   */
  connect(id: unknown): Promise<{ id: string; loginId: string; url: string; device?: ConnectorDeviceCode }> {
    const spec = this.spec(id);
    return this.serial(spec.id, async () => {
      let created: McpServerConfig | undefined;
      if (!this.own(spec)) created = await this.registry.add(spec.id, { type: "http", url: spec.url }, spec.id);
      try {
        if (spec.device) {
          const { loginId, userCode, verificationUri, expiresAt } = await this.manager.deviceLogin(spec.id, null, spec.device);
          return { id: spec.id, loginId, url: verificationUri, device: { userCode, verificationUri, expiresAt } };
        }
        const { loginId, url } = await this.manager.login(spec.id, null);
        this.learn(spec, { available: true });
        return { id: spec.id, loginId, url };
      } catch (err) {
        // Only the entry this call made, as it made it (a user's change since stays).
        if (created) await this.registry.removeIf(spec.id, created).catch((e) => this.log(`[connector ${spec.id}] cannot remove its server: ${(e as Error).message}`));
        if (err instanceof DaemonError && err.code === "mcp_oauth_failed" && err.params?.reason === "no_dynamic_registration") {
          this.learn(spec, { available: false, reason: "no_dynamic_registration" });
          throw new DaemonError("connector_oauth_unavailable", { id: spec.id, reason: "no_dynamic_registration" });
        }
        throw err;
      }
    });
  }

  /** Connects with a personal token; resolves once the server answered (or failed) with it. */
  setToken(id: unknown, raw: unknown): Promise<ConnectorInfo> {
    const spec = this.spec(id);
    const token = cleanToken(spec.id, raw);
    const value = `${spec.tokenPrefix}${token}`;
    return this.serial(spec.id, async () => {
      const entry = this.own(spec);
      if (!entry) await this.registry.add(spec.id, { type: "http", url: spec.url, secretHeaders: { [spec.tokenHeader]: value } }, spec.id);
      else {
        // OAuth tokens go first (revoked when the service can): the server then runs on the personal token only.
        const server = await this.manager.serverInfo(spec.id, null);
        if (server.signedIn) await this.manager.logout(spec.id, null);
        // The entry checked above, still: a token never goes to an entry changed meanwhile.
        // A token replaced gets the new value under its own reference: never one left without a reference.
        const stored = Object.keys(entry.secretHeaders ?? {}).find((h) => h.toLowerCase() === spec.tokenHeader.toLowerCase()) ?? spec.tokenHeader;
        await this.registry.setSecretHeader(spec.id, stored, value, entry);
      }
      await this.manager.tools(spec.id, null).catch(() => {});
      return this.info(spec);
    });
  }

  /**
   * Disconnects: OAuth signed out (revoked when the service can), the server and its secrets removed. A
   * failure to delete the credentials here fails the command and keeps the entry (to try again).
   */
  disconnect(id: unknown): Promise<ConnectorInfo> {
    const spec = this.spec(id);
    return this.serial(spec.id, async () => {
      const c = this.registry.get(spec.id);
      // A marked entry is the connector's even on another URL; the user's own server stays.
      if (c?.connector === spec.id) {
        // Always waited for, also with no access token (a refused refresh leaves the registration): a failure to
        // delete the OAuth credentials fails the command before the entry goes. The server is not started again.
        if (c.type !== "stdio" && c.url) await this.manager.oauth.logout({ name: spec.id, scope: "global", project: null, url: c.url });
        // A grant of the catalog URL when the entry was moved elsewhere (signed out above by its own URL).
        if (c.type !== "http" || !sameUrl(c.url, spec.url)) await this.manager.oauth.logout({ name: spec.id, scope: "global", project: null, url: spec.url });
        if (!(await this.registry.removeIf(spec.id, c))) throw new DaemonError("mcp_config_changed", { name: spec.id });
      }
      return this.info(spec);
    });
  }

  /** Whether OAuth tokens of the connector's URL are stored (`undefined` from the store counts as yes). */
  private oauthStored(spec: ConnectorSpec): boolean {
    return this.manager.oauth.signedIn({ name: spec.id, scope: "global", project: null, url: spec.url }) !== false;
  }

  /** The key-store reference of the connector's stored token, if any. */
  private tokenRef(spec: ConnectorSpec): string | undefined {
    const c = this.registry.get(spec.id);
    if (c?.connector !== spec.id) return undefined;
    const header = Object.keys(c.secretHeaders ?? {}).find((h) => h.toLowerCase() === spec.tokenHeader.toLowerCase());
    return header === undefined ? undefined : c.secretHeaders![header];
  }

  /**
   * Deletes the stored token `ref` an OAuth login superseded: only while it is still that token and the
   * connector is still signed in by OAuth (a newer token set meanwhile stays).
   */
  private async dropToken(spec: ConnectorSpec, ref: string): Promise<void> {
    const c = this.registry.get(spec.id);
    if (c?.connector !== spec.id || this.tokenRef(spec) !== ref) return;
    if ((await this.manager.serverInfo(spec.id, null)).signedIn === false || !this.oauthStored(spec)) return;
    const stored = Object.keys(c.secretHeaders ?? {}).find((h) => h.toLowerCase() === spec.tokenHeader.toLowerCase());
    if (stored === undefined) return;
    // The value goes from the key store before the entry stops naming it: a failure keeps the reference, so the
    // next `connectors.list` (or a disconnect) deletes it again.
    await this.registry.dropSecretHeaders(spec.id, [stored], c);
    // The change stopped the server: it starts again on the OAuth tokens alone.
    void this.manager.tools(spec.id, null).catch(() => {});
  }

  /**
   * Stops following logins. The entry check stays with the manager until it is closed itself (LINK-106): the
   * daemon stops its MCP servers after the sessions drain, and a start in that window must still be refused.
   */
  close(): void {
    this.unsubscribe();
  }
}
