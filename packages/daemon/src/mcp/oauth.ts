// OAuth login of HTTP MCP servers (MCP-049), as the MCP authorization spec has it: the SDK's `auth()` does
// the discovery (protected resource and authorization server metadata), the dynamic client registration,
// authorization code + PKCE and the refresh; this file keeps what it obtains in the key store
// (`secrets.json`), waits for the browser on the daemon's own port (127.0.0.1) and turns failures into codes.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { UnauthorizedError, auth, buildDiscoveryUrls, extractWWWAuthenticateParams, type OAuthClientProvider, type OAuthDiscoveryState } from "@modelcontextprotocol/sdk/client/auth.js";
import { OAuthError, ServerError, TemporarilyUnavailableError, TooManyRequestsError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { OAuthClientInformationMixed, OAuthClientMetadata, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import { DaemonError, toUserError } from "../errors.ts";
import type { KeyStore } from "../keystore.ts";
import type { McpScope, UserError } from "../protocol.ts";

/** Path of the daemon's page the browser comes back to (`redirect_uri`). */
export const OAUTH_CALLBACK_PATH = "/mcp/oauth/callback";

/** Whose credentials: one server entry (a project server per project), bound to the server's URL. */
export interface OAuthTarget {
  name: string;
  scope: McpScope;
  /** Project servers: the project (main folder of the repository); global ones: `null`. */
  project: string | null;
  url: string;
}

/** The end of a login (`mcpLoginResult`). */
export interface McpLoginResult {
  loginId: string;
  name: string;
  scope: McpScope;
  project: string | null;
  ok: boolean;
  error?: UserError;
}

/** A login waiting for the browser. */
interface Pending {
  id: string;
  target: OAuthTarget;
  base: string;
  state: string;
  provider: GremlinOAuthProvider;
  timer: ReturnType<typeof setTimeout>;
  hooks: LoginHooks;
  /** `cancel(loginId)` came while the browser's code was being exchanged: the grant is not stored. */
  cancelled?: boolean;
  /** The grant passed its last check and is being stored: too late to cancel. */
  committing?: boolean;
}

/** What the manager checks and does around a login. */
export interface LoginHooks {
  /** Before the code is exchanged: the entry is still there, approved and at the same URL (throws a DaemonError if not). */
  check: () => Promise<void>;
  /** After the tokens are stored: the server starts again. */
  onSignedIn: () => Promise<void>;
}

/** A device flow (RFC 8628) of an app this daemon has a client id of (LINK-107: GitHub's OAuth App). */
export interface DeviceFlowSpec {
  clientId: string;
  scopes: readonly string[];
  /** Where the device and user codes are asked for (`https://github.com/login/device/code`). */
  codeUrl: string;
  /** The token endpoint: polled for the grant, and refreshes (`https://github.com/login/oauth/access_token`). */
  tokenUrl: string;
}

/** What the user needs to sign in on another page: the code, where to enter it, until when. */
export interface DeviceLoginStart {
  loginId: string;
  userCode: string;
  verificationUri: string;
  /** When the code ends (ms since epoch). */
  expiresAt: number;
}

/** A device login being polled. */
interface DevicePending {
  id: string;
  target: OAuthTarget;
  base: string;
  flow: DeviceFlowSpec;
  hooks: LoginHooks;
  /** Aborts the wait and the request under way (cancel, logout, a newer login, the daemon stops). */
  abort: AbortController;
  /** The credentials' epoch at the start: a logout or another login since makes the grant stale. */
  epoch: number;
  /** Ended (its `mcpLoginResult` went out). */
  done?: boolean;
  /** The grant passed its last check and is being stored: too late to cancel. */
  committing?: boolean;
}

/**
 * The bearer token of a device flow grant for a server's requests (LINK-107): refreshed by the daemon before it
 * ends and once on a 401 (the SDK's own refresh is not used: GitHub's token endpoint answers errors with 200).
 */
export interface BearerAuth {
  /** The access token to send now (refreshed first when it is at its end). Throws `mcp_unauthorized` with none. */
  token(): Promise<string>;
  /** The server refused `used` (401): whether a newer token is there now (refreshed, or by another request). */
  refreshAfter(used: string): Promise<boolean>;
  /** Token values seen: masked in logs and error details. */
  readonly seen: Set<string>;
}

/** The shortest wait between two polls of a device login, in seconds (whatever the server says). */
const DEVICE_POLL_FLOOR_S = 1;
/** A 401 right after a refresh a 401 caused does not refresh again within this time (a server that refuses every token). */
const DEVICE_REFRESH_QUIET_MS = 60_000;

/** Deadline of one HTTP request of a login, a refresh or a revocation (discovery, registration, token). */
const OAUTH_REQUEST_TIMEOUT_MS = 20_000;
/** Refreshes one start may store within `STORM_WINDOW_MS` before it gives up (a server that keeps refusing fresh tokens). */
const MAX_REFRESHES = 3;
const STORM_WINDOW_MS = 60_000;

type Fetch = (url: string | URL, init?: RequestInit) => Promise<Response>;

/** An OAuth endpoint the daemon may send a code, a verifier or a token to: https, or http on loopback only. */
export function isSafeOAuthUrl(url: string | URL): boolean {
  const u = new URL(url);
  if (u.protocol === "https:") return true;
  return u.protocol === "http:" && /^(127\.\d+\.\d+\.\d+|localhost|\[::1\])$/.test(u.hostname);
}

/** fetch with a deadline per request that refuses plain http to anything but loopback. */
function boundedFetch(ms = OAUTH_REQUEST_TIMEOUT_MS, base: Fetch = fetch): Fetch {
  return (url, init) => {
    if (!isSafeOAuthUrl(url)) return Promise.reject(new DaemonError("mcp_oauth_failed", { reason: "insecure_endpoint" }, `not https: ${new URL(url).origin}`));
    return base(url, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms) });
  };
}

/** A token endpoint answer kept to hand to a second request that sent the same refresh token. */
interface SharedAnswer {
  status: number;
  headers: [string, string][];
  body: string;
}

/**
 * Where the credentials of a target live in the key store: `mcp-oauth/<name>/<hash>/...`. The hash takes
 * the scope, the project and the URL: another URL (an edited entry) never gets the old tokens.
 */
export function credentialsBase(t: OAuthTarget): string {
  const h = createHash("sha256").update(`${t.scope}\0${t.project ?? ""}\0${t.url}`).digest("hex").slice(0, 16);
  return `mcp-oauth/${t.name}/${h}`;
}

/** What is kept of a token answer besides the two tokens (each in its own entry: a store value is at most 4096 characters). */
interface TokenMeta {
  token_type: string;
  scope?: string;
  issuer?: string;
  /** When the access token ends (ms since epoch), from `expires_in`. */
  expiresAt?: number;
  /** The authorization server and the protected resource metadata the login found (refreshes use them). */
  authorizationServerUrl?: string;
  resourceMetadataUrl?: string;
  /** A grant of the device flow (LINK-107): refreshed by the daemon itself at this token endpoint. */
  device?: DeviceGrant;
}

/** Where a device flow grant came from: its app's client id and token endpoint (refreshes go there). */
export interface DeviceGrant {
  clientId: string;
  tokenUrl: string;
}

/**
 * The credentials in the key store: `<base>/client` (the registration, JSON), `<base>/token` (TokenMeta,
 * JSON), `<base>/access`, `<base>/refresh`. Nothing of it is in `config.json` or sent to a client. A
 * grant (with a login's new registration) and a sign-out are one change of the store (`KeyStore.update`):
 * an interrupted write never leaves a new access token with the old metadata or refresh token.
 */
export class OAuthStore {
  constructor(
    private readonly keys: KeyStore,
    private readonly now: () => number = Date.now,
  ) {}

  async client(base: string): Promise<OAuthClientInformationMixed | undefined> {
    return parse<OAuthClientInformationMixed>(await this.keys.get(`${base}/client`));
  }

  async saveClient(base: string, name: string, info: OAuthClientInformationMixed): Promise<void> {
    await this.put(`${base}/client`, storable(JSON.stringify(info), name), name);
  }

  async tokens(base: string): Promise<{ tokens: OAuthTokens; expiresAt?: number; discovery?: { authorizationServerUrl: string; resourceMetadataUrl?: string }; device?: DeviceGrant } | undefined> {
    const meta = parse<TokenMeta>(await this.keys.get(`${base}/token`));
    const access = await this.keys.get(`${base}/access`);
    if (!meta || !access) return undefined;
    const refresh = await this.keys.get(`${base}/refresh`);
    const tokens: OAuthTokens = { access_token: access, token_type: meta.token_type };
    if (refresh) tokens.refresh_token = refresh;
    if (meta.scope !== undefined) tokens.scope = meta.scope;
    if (meta.issuer !== undefined) tokens.issuer = meta.issuer;
    if (meta.expiresAt !== undefined) tokens.expires_in = Math.max(0, Math.floor((meta.expiresAt - this.now()) / 1000));
    const discovery = meta.authorizationServerUrl
      ? { authorizationServerUrl: meta.authorizationServerUrl, ...(meta.resourceMetadataUrl ? { resourceMetadataUrl: meta.resourceMetadataUrl } : {}) }
      : undefined;
    const device = meta.device && typeof meta.device.clientId === "string" && typeof meta.device.tokenUrl === "string" ? meta.device : undefined;
    return { tokens, ...(meta.expiresAt !== undefined ? { expiresAt: meta.expiresAt } : {}), ...(discovery ? { discovery } : {}), ...(device ? { device } : {}) };
  }

  /**
   * Stores a token answer. `replace` (a login): the whole grant is new, an answer without a refresh token
   * drops the old one. Else (a refresh) an answer without one keeps the old one (RFC 6749 6).
   */
  /** Throws `mcp_oauth_failed` (`token_not_storable`) when a login's grant cannot be stored whole. */
  checkGrant(name: string, t: OAuthTokens, discovery?: OAuthDiscoveryState): void {
    for (const v of [t.access_token, t.refresh_token]) if (v !== undefined) storable(v, name);
    storable(JSON.stringify(this.metaOf(t, undefined, discovery)), name);
  }

  /**
   * `client`: a login's new registration, stored in the same change as its grant. `device`: a device flow
   * grant (a refresh keeps the old grant's mark).
   */
  async saveTokens(base: string, name: string, t: OAuthTokens, replace = false, discovery?: OAuthDiscoveryState, client?: OAuthClientInformationMixed, device?: DeviceGrant): Promise<void> {
    // Every value is checked before anything is written: a grant is stored whole or not at all.
    for (const v of [t.access_token, t.refresh_token]) if (v !== undefined) storable(v, name);
    const old = replace ? undefined : parse<TokenMeta>(await this.keys.get(`${base}/token`));
    const meta = this.metaOf(t, old, discovery);
    const mark = device ?? old?.device;
    if (mark) meta.device = { clientId: mark.clientId, tokenUrl: mark.tokenUrl };
    const changes: Array<readonly [string, string | null]> = [];
    if (client) changes.push([`${base}/client`, storable(JSON.stringify(client), name)]);
    changes.push([`${base}/access`, t.access_token]);
    if (t.refresh_token) changes.push([`${base}/refresh`, t.refresh_token]);
    else if (replace) changes.push([`${base}/refresh`, null]);
    changes.push([`${base}/token`, storable(JSON.stringify(meta), name)]);
    await this.apply(changes, name);
  }

  private metaOf(t: OAuthTokens, old: TokenMeta | undefined, discovery?: OAuthDiscoveryState): TokenMeta {
    const meta: TokenMeta = { token_type: t.token_type };
    const as = discovery?.authorizationServerUrl ?? old?.authorizationServerUrl;
    const prm = discovery?.resourceMetadataUrl ?? old?.resourceMetadataUrl;
    if (as) meta.authorizationServerUrl = as;
    if (prm) meta.resourceMetadataUrl = prm;
    if (t.scope !== undefined) meta.scope = t.scope;
    if (t.issuer !== undefined) meta.issuer = t.issuer;
    if (typeof t.expires_in === "number" && Number.isFinite(t.expires_in)) meta.expiresAt = this.now() + t.expires_in * 1000;
    return meta;
  }

  async clearTokens(base: string): Promise<void> {
    await this.apply(["token", "access", "refresh"].map((k) => [`${base}/${k}`, null] as const), "");
  }

  async clearClient(base: string): Promise<void> {
    await this.keys.delete(`${base}/client`);
  }

  async clear(base: string): Promise<void> {
    await this.apply(["token", "access", "refresh", "client"].map((k) => [`${base}/${k}`, null] as const), "");
  }

  /** Whether tokens are stored (`undefined`: the store cannot tell without a read). */
  signedIn(base: string): boolean | undefined {
    return this.keys.has?.(`${base}/access`);
  }

  private async put(ref: string, value: string, name: string): Promise<void> {
    await this.apply([[ref, value]], name);
  }

  /** One change of the store (a store without `update`: one by one, as before). */
  private async apply(changes: ReadonlyArray<readonly [string, string | null]>, name: string): Promise<void> {
    try {
      if (this.keys.update) await this.keys.update(changes);
      else for (const [ref, value] of changes) await (value === null ? this.keys.delete(ref) : this.keys.set(ref, value));
    } catch (err) {
      // The store takes one line of at most 4096 characters: a longer token cannot be kept.
      if (err instanceof DaemonError && err.code === "connection_invalid") throw new DaemonError("mcp_oauth_failed", { name, reason: "token_not_storable" });
      throw err;
    }
  }
}

/** A value the key store takes (one line of at most 4096 characters), else `mcp_oauth_failed` token_not_storable. */
function storable(value: string, name: string): string {
  // eslint-disable-next-line no-control-regex
  if (value.length > 4096 || value !== value.trim() || /[\x00-\x1f\x7f]/.test(value) || !value) throw new DaemonError("mcp_oauth_failed", { name, reason: "token_not_storable" });
  return value;
}

function parse<T>(text: string | null): T | undefined {
  if (!text) return undefined;
  try {
    const v = JSON.parse(text) as unknown;
    return v && typeof v === "object" ? (v as T) : undefined;
  } catch {
    return undefined;
  }
}

interface ProviderOptions {
  store: OAuthStore;
  base: string;
  name: string;
  redirectUrl: string;
  /** A login (the browser is opened): the state it sends, where the authorization URL goes. Absent: a start or a call, no browser. */
  interactive?: { state: string; onUrl: (url: URL) => void };
  /** False once a logout or a newer login made this provider's writes stale: they are refused. */
  current: () => boolean;
  /** Runs a write under the credentials' lock (one write at a time; `current` is checked inside). */
  lock: <T>(fn: () => Promise<T>) => Promise<T>;
  /** A login stored its grant: older providers become stale. */
  replaced: () => void;
  /** A login: checked right before its grant is stored (the entry may no longer be approved). */
  beforeCommit?: () => Promise<void>;
  /** Background: where the login found the authorization server (a refresh does not discover again). */
  discovery?: OAuthDiscoveryState;
  now: () => number;
}

/**
 * The SDK's view of one target's credentials. Interactive (a login): starts from no tokens, so the user
 * always goes through the browser, and never drops stored tokens (a failed login leaves the old ones).
 * Background (a start or a call): stored tokens and their refresh; when only the browser could help it
 * gives up (the server is `needs_auth`): no registration, no authorization URL.
 */
export class GremlinOAuthProvider implements OAuthClientProvider {
  private verifier: string | undefined;
  private discovery: OAuthDiscoveryState | undefined;
  /** A login's new registration: stored only with the tokens it got (a failed login keeps the old one). */
  private staged: OAuthClientInformationMixed | undefined;
  /** The refresh token this provider last handed to the SDK. */
  private handedRefresh: string | undefined;
  /** Token values this provider has seen: masked in logs and error details. */
  readonly seen = new Set<string>();
  private readonly saves: number[] = [];

  constructor(private readonly o: ProviderOptions) {
    this.discovery = o.discovery;
  }

  get redirectUrl(): string {
    return this.o.redirectUrl;
  }

  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: "Code Gremlin",
      redirect_uris: [this.o.redirectUrl],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    };
  }

  state(): string {
    return this.o.interactive?.state ?? randomBytes(24).toString("base64url");
  }

  async clientInformation(): Promise<OAuthClientInformationMixed | undefined> {
    if (this.o.interactive && this.staged) return this.staged;
    const info = await this.o.store.client(this.o.base);
    if (!this.o.interactive) {
      // A new registration needs the browser after it: that is a login.
      if (!info) throw new UnauthorizedError("no client registration");
      return info;
    }
    // Registered for another redirect URL (the daemon's port changed): register again.
    const uris = (info as { redirect_uris?: unknown } | undefined)?.redirect_uris;
    if (info && Array.isArray(uris) && !uris.includes(this.o.redirectUrl)) return undefined;
    return info;
  }

  async saveClientInformation(info: OAuthClientInformationMixed): Promise<void> {
    if (this.o.interactive) {
      this.staged = info;
      return;
    }
    await this.o.lock(async () => {
      this.guard();
      await this.o.store.saveClient(this.o.base, this.o.name, info);
    });
  }

  async tokens(): Promise<OAuthTokens | undefined> {
    if (this.o.interactive) return undefined;
    const t = (await this.o.store.tokens(this.o.base))?.tokens;
    this.handedRefresh = t?.refresh_token;
    if (t) this.note(t);
    return t;
  }

  async saveTokens(tokens: OAuthTokens): Promise<void> {
    this.note(tokens);
    if (!this.o.interactive) {
      // A server that refuses every fresh token would make the SDK refresh again and again (its SSE
      // transport has no guard): a few refreshes in a short time, then the start gives up (needs_auth).
      const now = this.o.now();
      while (this.saves.length && now - this.saves[0]! > STORM_WINDOW_MS) this.saves.shift();
      if (this.saves.length >= MAX_REFRESHES) throw new UnauthorizedError("the server refuses refreshed tokens");
      this.saves.push(now);
    }
    await this.o.lock(async () => {
      this.guard();
      if (this.o.interactive) {
        // The tokens are checked before anything is written or the old grant is retired: a token the store
        // cannot keep must not leave the new registration paired with the old grant.
        this.o.store.checkGrant(this.o.name, tokens, this.discovery);
        await this.o.beforeCommit?.();
        this.guard();
        // From here older providers (a refresh of the previous grant under way) may not write.
        this.o.replaced();
        // The new registration and its grant: one write.
        await this.o.store.saveTokens(this.o.base, this.o.name, tokens, true, this.discovery, this.staged);
        return;
      }
      await this.o.store.saveTokens(this.o.base, this.o.name, tokens, false);
    });
  }

  /** Refuses a write after a logout made this provider stale. */
  private guard(): void {
    if (!this.o.current()) throw new DaemonError("mcp_oauth_cancelled", { name: this.o.name });
  }

  private note(t: OAuthTokens): void {
    for (const v of [t.access_token, t.refresh_token]) if (v && v.length >= 4) this.seen.add(v);
  }

  redirectToAuthorization(url: URL): void {
    // Background: nothing opens a browser; the start fails with `UnauthorizedError` (needs_auth).
    this.o.interactive?.onUrl(url);
  }

  saveCodeVerifier(verifier: string): void {
    this.verifier = verifier;
  }

  codeVerifier(): string {
    if (!this.verifier) throw new Error("no PKCE code verifier for this login");
    return this.verifier;
  }

  async invalidateCredentials(scope: "all" | "client" | "tokens" | "verifier" | "discovery"): Promise<void> {
    if (scope === "all" || scope === "client") {
      if (this.o.interactive) this.staged = undefined;
      else await this.o.lock(async () => void (this.o.current() && (await this.o.store.clearClient(this.o.base))));
    }
    // A login keeps the tokens it has not replaced yet. In the background a dead refresh token is dropped,
    // unless newer tokens were stored meanwhile (refreshes of one token are shared, see `McpOAuth.fetchFor`).
    if ((scope === "all" || scope === "tokens") && !this.o.interactive) {
      const handed = this.handedRefresh;
      await this.o.lock(async () => {
        if (!this.o.current()) return;
        const stored = await this.o.store.tokens(this.o.base);
        if (stored && stored.tokens.refresh_token === handed) await this.o.store.clearTokens(this.o.base);
      });
    }
    if (scope === "all" || scope === "verifier") this.verifier = undefined;
    if (scope === "all" || scope === "discovery") this.discovery = undefined;
  }

  saveDiscoveryState(state: OAuthDiscoveryState): void {
    this.discovery = state;
  }

  discoveryState(): OAuthDiscoveryState | undefined {
    return this.discovery;
  }
}

/** Whether an error of `auth()` means the credentials are no good (a login is needed), not a passing failure. */
export function isAuthRejection(err: unknown): boolean {
  if (err instanceof UnauthorizedError) return true;
  // Signed out while a refresh was under way.
  if (err instanceof DaemonError && (err.code === "mcp_oauth_cancelled" || err.code === "mcp_unauthorized")) return true;
  return err instanceof OAuthError && !(err instanceof ServerError || err instanceof TemporarilyUnavailableError || err instanceof TooManyRequestsError);
}

/** A network failure (no answer at all), as fetch in Bun and Node reports it. */
function isUnreachable(err: unknown): boolean {
  if (err instanceof OAuthError) return false;
  const e = err as { code?: unknown; message?: unknown; name?: unknown; cause?: { code?: unknown } } | null;
  if (e?.name === "TimeoutError" || e?.name === "AbortError") return true;
  const code = String(e?.code ?? e?.cause?.code ?? "");
  if (/^(ECONNREFUSED|ECONNRESET|ENOTFOUND|ETIMEDOUT|EHOSTUNREACH|ConnectionRefused|ConnectionClosed|FailedToOpenSocket|UND_ERR_)/.test(code)) return true;
  return /fetch failed|Unable to connect|ECONNREFUSED|socket connection was closed/i.test(String(e?.message ?? ""));
}

export interface McpOAuthOptions {
  keys: KeyStore;
  /** How long a login waits for the browser. Default 10 min. */
  loginTimeoutMs?: number;
  /** Access tokens this close to their end are refreshed before a start. Default 60 s. */
  refreshMarginMs?: number;
  /** Logs (never a token). Default `console.warn`. */
  log?: (line: string) => void;
  now?: () => number;
  /** How long one second of a device login's intervals lasts, in ms. Default 1000 (tests make it short). */
  deviceSecondMs?: number;
}

/**
 * Logins of HTTP MCP servers: starts one (the authorization URL for the browser), takes the browser back
 * (`callback`), signs out, and gives each start the provider that adds the token (and refreshes it).
 */
export class McpOAuth {
  readonly store: OAuthStore;
  /** Pending logins by `state`. */
  private readonly pending = new Map<string, Pending>();
  /** Logins whose browser came back and whose code is being exchanged, by id (`cancel` still reaches them). */
  private readonly exchanging = new Map<string, Pending>();
  /** Device logins being polled, by id (LINK-107). */
  private readonly devices = new Map<string, DevicePending>();
  /** When each device grant was last refreshed because of a 401, by credentials (see `DEVICE_REFRESH_QUIET_MS`). */
  private readonly deviceRefreshedAt = new Map<string, number>();
  private readonly listeners = new Set<(r: McpLoginResult) => void>();
  /** Refreshes before a start in flight, by credentials: two starts share one. */
  private readonly refreshing = new Map<string, Promise<void>>();
  /** Grows with each logout and each login of the credentials: providers made before it may no longer write. */
  private readonly epochs = new Map<string, number>();
  /** One write of the credentials at a time. */
  private readonly locks = new Map<string, Promise<unknown>>();
  /** Token endpoint answers to a refresh, by the refresh token sent: a second request with it gets the same answer. */
  private readonly sharedRefreshes = new Map<string, { answer: Promise<SharedAnswer>; at: number }>();
  private redirect: string | null = null;
  private readonly timeoutMs: number;
  private readonly marginMs: number;
  private readonly log: (line: string) => void;
  private readonly now: () => number;
  private readonly deviceSecondMs: number;
  /** `close()` ran (the daemon stops): no device login starts any more. */
  private closed = false;

  constructor(opts: McpOAuthOptions) {
    this.now = opts.now ?? Date.now;
    this.store = new OAuthStore(opts.keys, this.now);
    this.timeoutMs = opts.loginTimeoutMs ?? 10 * 60_000;
    this.marginMs = opts.refreshMarginMs ?? 60_000;
    this.log = opts.log ?? ((l) => console.warn(l));
    this.deviceSecondMs = opts.deviceSecondMs ?? 1000;
  }

  /** The daemon's callback URL (`http://127.0.0.1:<port>/mcp/oauth/callback`), set once it listens. */
  setRedirectUrl(url: string | null): void {
    this.redirect = url;
  }

  subscribe(listener: (r: McpLoginResult) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  signedIn(t: OAuthTarget): boolean | undefined {
    return this.store.signedIn(credentialsBase(t));
  }

  private provider(base: string, name: string, redirectUrl: string, extra: Partial<Pick<ProviderOptions, "interactive" | "beforeCommit" | "discovery">> = {}): GremlinOAuthProvider {
    const epoch = this.epochs.get(base) ?? 0;
    return new GremlinOAuthProvider({
      store: this.store,
      base,
      name,
      redirectUrl,
      current: () => (this.epochs.get(base) ?? 0) === epoch,
      lock: (fn) => this.serial(base, fn),
      replaced: () => this.bump(base),
      now: this.now,
      ...extra,
    });
  }

  private bump(base: string): void {
    this.epochs.set(base, (this.epochs.get(base) ?? 0) + 1);
  }

  private serial<T>(base: string, fn: () => Promise<T>): Promise<T> {
    const run = (this.locks.get(base) ?? Promise.resolve()).catch(() => {}).then(fn);
    this.locks.set(base, run);
    void run.finally(() => {
      if (this.locks.get(base) === run) this.locks.delete(base);
    }).catch(() => {});
    return run;
  }

  /**
   * The fetch of a target's OAuth requests (also those its MCP transport makes on a 401): https only
   * (http on loopback), and refreshes of one refresh token share one answer, so two 401s at once do not
   * spend a rotating refresh token twice (the second would be refused and drop the grant).
   */
  fetchFor(): Fetch {
    const shared = this.sharedRefreshes;
    const now = this.now;
    return boundedFetch(OAUTH_REQUEST_TIMEOUT_MS, async (url, init) => {
      const body = init?.body instanceof URLSearchParams ? init.body : typeof init?.body === "string" ? new URLSearchParams(init.body) : null;
      const rt = init?.method === "POST" && body?.get("grant_type") === "refresh_token" ? body.get("refresh_token") : null;
      if (!rt) return fetch(url, init);
      for (const [k, v] of shared) if (now() - v.at > 30_000) shared.delete(k);
      // One grant: the same endpoint and the same request (client, resource, scope and the token itself).
      const key = `${new URL(url).href}\n${body!.toString()}`;
      let entry = shared.get(key);
      if (!entry) {
        const answer = fetch(url, init).then(async (res) => ({ status: res.status, headers: [...res.headers.entries()], body: await res.text() }));
        entry = { answer, at: now() };
        shared.set(key, entry);
        // Only a grant is kept for a late second request; a refusal or a failure is asked anew.
        const own = entry;
        answer.then(
          (a) => {
            if (!(a.status >= 200 && a.status < 300) && shared.get(key) === own) shared.delete(key);
          },
          () => {
            if (shared.get(key) === own) shared.delete(key);
          },
        );
      }
      const a = await entry.answer;
      return new Response(a.body, { status: a.status, headers: a.headers });
    });
  }

  /**
   * The server's own 401 challenge: its protected resource metadata URL and the scope it wants, when its
   * `WWW-Authenticate` names them (else the SDK looks at the well-known places). Best effort.
   */
  private async challenge(url: string): Promise<{ resourceMetadataUrl?: URL; scope?: string }> {
    try {
      const res = await boundedFetch(10_000)(url, {
        method: "POST",
        redirect: "manual",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "code-gremlin", version: "0.1.0" } } }),
      });
      await res.body?.cancel().catch(() => {});
      let challenged = res;
      if (res.status !== 401 && res.status >= 400 && res.status < 500) {
        // An old HTTP+SSE server refuses the POST and challenges the stream's GET.
        challenged = await boundedFetch(10_000)(url, { method: "GET", redirect: "manual", headers: { accept: "text/event-stream" } });
        await challenged.body?.cancel().catch(() => {});
      }
      if (challenged.status !== 401) return {};
      const { resourceMetadataUrl, scope } = extractWWWAuthenticateParams(challenged);
      return { ...(resourceMetadataUrl ? { resourceMetadataUrl } : {}), ...(scope ? { scope } : {}) };
    } catch {
      return {};
    }
  }

  /**
   * Starts a login: discovery, registration when needed, and the authorization URL (with PKCE and a
   * fresh `state`) for the user's browser. A login of the same credentials in flight is cancelled.
   * `onSignedIn` runs after the tokens are stored (the server starts again). Errors: `mcp_oauth_unreachable`,
   * `mcp_oauth_failed`.
   */
  async start(target: OAuthTarget, hooks: LoginHooks): Promise<{ loginId: string; url: string }> {
    const redirectUrl = this.redirect;
    if (!redirectUrl) throw new DaemonError("mcp_oauth_failed", { name: target.name, reason: "no_callback" });
    const base = credentialsBase(target);
    const state = randomBytes(24).toString("base64url");
    let url: URL | undefined;
    let p: Pending | undefined;
    const beforeCommit = async () => {
      await hooks.check();
      if (p?.cancelled) throw new DaemonError("mcp_oauth_cancelled", { name: target.name });
      // From here the grant is stored: a cancel answers that it came too late.
      if (p) p.committing = true;
    };
    const provider = this.provider(base, target.name, redirectUrl, { interactive: { state, onUrl: (u) => (url = u) }, beforeCommit });
    try {
      const challenge = await this.challenge(target.url);
      await auth(provider, { serverUrl: target.url, ...challenge, fetchFn: this.fetchFor() });
    } catch (err) {
      throw this.error(target, err);
    }
    if (!url) throw new DaemonError("mcp_oauth_failed", { name: target.name }, "the authorization server gave no authorization URL");
    // The browser gets the code there: the same rule as the daemon's own OAuth requests.
    if (!isSafeOAuthUrl(url)) throw new DaemonError("mcp_oauth_failed", { name: target.name, reason: "insecure_endpoint" }, `not https: ${url.origin}`);
    for (const p of [...this.pending.values()]) {
      if (p.base === base) this.finish(p, new DaemonError("mcp_oauth_cancelled", { name: target.name }));
    }
    for (const d of [...this.devices.values()]) if (d.base === base && !d.committing) this.endDevice(d, new DaemonError("mcp_oauth_cancelled", { name: target.name }));
    const id = randomUUID();
    p = {
      id,
      target,
      base,
      state,
      provider,
      hooks,
      timer: setTimeout(() => this.finish(p!, new DaemonError("mcp_oauth_timeout", { name: target.name })), this.timeoutMs),
    };
    this.pending.set(state, p);
    return { loginId: id, url: url.href };
  }

  /**
   * Cancels one login by its id (LINK-106): it ends with `mcp_oauth_cancelled`, and its page in the browser no
   * longer signs in (its `state` is unknown from now on; a code being exchanged is not stored). Other logins and
   * stored credentials stay. Returns whether a login was found (one that ended already is not).
   */
  /**
   * Logins still waiting (REL-241, `drain`): a browser login whose page was not answered yet, one whose code is being
   * exchanged, and a device flow being polled. A daemon replaced now would drop them.
   */
  loginsWaiting(): number {
    return this.pending.size + this.exchanging.size + this.devices.size;
  }

  cancel(loginId: string): boolean {
    const d = this.devices.get(loginId);
    if (d) {
      if (d.committing) return false;
      this.endDevice(d, new DaemonError("mcp_oauth_cancelled", { name: d.target.name }));
      return true;
    }
    for (const p of this.pending.values()) {
      if (p.id !== loginId) continue;
      this.finish(p, new DaemonError("mcp_oauth_cancelled", { name: p.target.name }));
      return true;
    }
    const p = this.exchanging.get(loginId);
    if (!p || p.committing) return false;
    p.cancelled = true;
    return true;
  }

  /**
   * The browser came back to the daemon. An unknown `state` changes nothing (`mcp_oauth_state_invalid`);
   * a known one ends its login whatever follows (a state is used once): the user's refusal
   * (`mcp_oauth_denied`), the authorization server's error, or the code exchanged for tokens.
   */
  async callback(query: URLSearchParams): Promise<{ ok: boolean; error?: UserError }> {
    const state = query.get("state");
    const p = state ? this.pending.get(state) : undefined;
    if (!p) return { ok: false, error: { code: "mcp_oauth_state_invalid" } };
    this.pending.delete(p.state);
    clearTimeout(p.timer);
    const name = p.target.name;
    const fail = (err: DaemonError) => {
      this.emit(p, err);
      return { ok: false, error: toUserError(err) };
    };
    const oauthError = query.get("error");
    if (oauthError) {
      if (oauthError === "access_denied") return fail(new DaemonError("mcp_oauth_denied", { name }));
      return fail(new DaemonError("mcp_oauth_failed", { name, reason: oauthError.slice(0, 64) }, query.get("error_description")?.slice(0, 500) ?? undefined));
    }
    const code = query.get("code");
    if (!code) return fail(new DaemonError("mcp_oauth_failed", { name, reason: "invalid_request" }, "no code in the callback"));
    this.exchanging.set(p.id, p);
    try {
      await p.hooks.check();
      if (p.cancelled) throw new DaemonError("mcp_oauth_cancelled", { name });
      await auth(p.provider, { serverUrl: p.target.url, authorizationCode: code, fetchFn: this.fetchFor() });
    } catch (err) {
      // A cancel the client was told was accepted ends the login so, whatever the exchange did.
      return fail(p.cancelled ? new DaemonError("mcp_oauth_cancelled", { name }) : this.error(p.target, err));
    } finally {
      this.exchanging.delete(p.id);
    }
    this.emit(p);
    // The server starts again in the background: the browser's page does not wait for it (its state
    // reaches clients as `mcpStatus`).
    void p.hooks.onSignedIn().catch((err) => this.log(`[mcp ${name}] start after the login failed: ${(err as Error).message}`));
    return { ok: true };
  }

  /**
   * Signs out: a login in flight is cancelled, the tokens are revoked at the authorization server when it
   * has a revocation endpoint (best effort, a few seconds at most), then the tokens and the registration
   * are deleted from the key store.
   */
  async logout(target: OAuthTarget): Promise<void> {
    const base = credentialsBase(target);
    // Writes of exchanges and refreshes under way are refused from now on.
    this.bump(base);
    for (const p of [...this.pending.values()]) {
      if (p.base === base) this.finish(p, new DaemonError("mcp_oauth_cancelled", { name: target.name }));
    }
    for (const d of [...this.devices.values()]) {
      if (d.base === base && !d.committing) this.endDevice(d, new DaemonError("mcp_oauth_cancelled", { name: target.name }));
    }
    this.deviceRefreshedAt.delete(base);
    const stored = await this.store.tokens(base);
    const client = await this.store.client(base);
    // The local credentials go first: the server's revocation is best effort and may take its time.
    await this.serial(base, () => this.store.clear(base));
    if (stored && client) await this.revoke(stored.tokens, client).catch((err) => this.log(`[mcp ${target.name}] token revocation failed: ${(err as Error).message}`));
  }

  /** Forgets the credentials of a target (its entry was removed or got another URL). */
  async forget(target: OAuthTarget): Promise<void> {
    await this.logout(target).catch((err) => this.log(`[mcp ${target.name}] cannot delete its OAuth credentials: ${(err as Error).message}`));
  }

  /**
   * The provider of a start of `target`, when it has tokens (else none: a 401 is `needs_auth` at once).
   * A token at its end (or nearly) is refreshed first; a refresh the server refuses is `mcp_unauthorized`.
   */
  async providerFor(target: OAuthTarget): Promise<GremlinOAuthProvider | undefined> {
    const base = credentialsBase(target);
    const stored = await this.store.tokens(base);
    // A device flow grant goes as a plain bearer token (`bearerFor`): the SDK never refreshes it.
    if (!stored || stored.device) return undefined;
    const client = await this.store.client(base);
    const uris = (client as { redirect_uris?: unknown } | undefined)?.redirect_uris;
    const redirectUrl = (Array.isArray(uris) && typeof uris[0] === "string" ? uris[0] : null) ?? this.redirect ?? `http://127.0.0.1${OAUTH_CALLBACK_PATH}`;
    const provider = this.provider(base, target.name, redirectUrl, stored.discovery ? { discovery: stored.discovery } : {});
    if (stored.expiresAt !== undefined && stored.tokens.refresh_token && stored.expiresAt - this.now() <= this.marginMs) {
      let run = this.refreshing.get(base);
      if (!run) {
        run = this.refresh(target, provider).finally(() => this.refreshing.delete(base));
        this.refreshing.set(base, run);
      }
      await run;
    }
    return provider;
  }

  private async refresh(target: OAuthTarget, provider: GremlinOAuthProvider): Promise<void> {
    const base = credentialsBase(target);
    const before = (await this.store.tokens(base))?.tokens.refresh_token;
    let result: string;
    try {
      result = await auth(provider, {
        serverUrl: target.url,
        ...(stored0ResourceMetadata(provider) ? { resourceMetadataUrl: stored0ResourceMetadata(provider) } : {}),
        fetchFn: this.fetchFor(),
      });
    } catch (err) {
      if (isAuthRejection(err)) throw new DaemonError("mcp_unauthorized", { name: target.name });
      // The authorization server is down for a moment: the old token is tried (the server may still take it).
      this.log(`[mcp ${target.name}] token refresh failed: ${(err as Error).message}`);
      return;
    }
    if (result === "AUTHORIZED") return;
    // The SDK gives up on a refresh the server failed (5xx) by asking for the browser: when the grant is
    // still stored as it was, it was a passing failure and the old token is tried.
    const after = (await this.store.tokens(base))?.tokens.refresh_token;
    if (after !== undefined && after === before) {
      this.log(`[mcp ${target.name}] token refresh failed for now; the current token is tried`);
      return;
    }
    throw new DaemonError("mcp_unauthorized", { name: target.name });
  }

  /**
   * RFC 7009 revocation at the authorization server the grant came from (its stored issuer, never one
   * the MCP server names now), through the endpoint its own metadata (RFC 8414 or OpenID) gives; the
   * request follows no redirect.
   */
  private async revoke(tokens: OAuthTokens, client: OAuthClientInformationMixed): Promise<void> {
    const issuer = tokens.issuer;
    if (!issuer) return;
    const fetchFn = boundedFetch(3000);
    let endpoint: string | undefined;
    for (const { url } of buildDiscoveryUrls(issuer)) {
      const res = await fetchFn(url, { redirect: "error", headers: { accept: "application/json" } }).catch(() => null);
      if (!res?.ok) {
        await res?.body?.cancel().catch(() => {});
        continue;
      }
      const meta = (await res.json().catch(() => null)) as { revocation_endpoint?: unknown } | null;
      if (typeof meta?.revocation_endpoint === "string") endpoint = meta.revocation_endpoint;
      break;
    }
    if (!endpoint) return;
    const at = new URL(endpoint);
    const loopback = /^(127\.0\.0\.1|localhost|\[::1\])$/.test(at.hostname);
    if (at.protocol !== "https:" && !(at.protocol === "http:" && loopback)) return;
    const pairs: Array<[string, string]> = [];
    if (tokens.refresh_token) pairs.push([tokens.refresh_token, "refresh_token"]);
    pairs.push([tokens.access_token, "access_token"]);
    for (const [token, hint] of pairs) {
      const body = new URLSearchParams({ token, token_type_hint: hint, client_id: client.client_id });
      const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded" };
      if (client.client_secret) headers.authorization = `Basic ${Buffer.from(`${encodeURIComponent(client.client_id)}:${encodeURIComponent(client.client_secret)}`).toString("base64")}`;
      const res = await fetchFn(endpoint, { method: "POST", headers, body, redirect: "error" });
      await res.body?.cancel().catch(() => {});
    }
  }

  /** Ends a pending login with an error (cancelled, timed out). */
  private finish(p: Pending, err: DaemonError): void {
    if (this.pending.get(p.state) !== p) return;
    this.pending.delete(p.state);
    clearTimeout(p.timer);
    this.emit(p, err);
  }

  private emit(p: Pending, err?: DaemonError): void {
    const r: McpLoginResult = { loginId: p.id, name: p.target.name, scope: p.target.scope, project: p.target.project, ok: !err };
    if (err) r.error = toUserError(err);
    for (const l of this.listeners) l(r);
  }

  private error(target: OAuthTarget, err: unknown): DaemonError {
    const name = target.name;
    if (err instanceof DaemonError) return err.code === "mcp_oauth_failed" && !err.params?.name ? new DaemonError(err.code, { ...err.params, name }, err.detail) : err;
    if (isUnreachable(err)) return new DaemonError("mcp_oauth_unreachable", { name }, (err as Error).message);
    // The authorization server's error code only: the SDK puts the raw text of an answer it could not
    // parse into the message (it may hold a token), so no message goes to clients.
    if (err instanceof OAuthError) return new DaemonError("mcp_oauth_failed", { name, reason: err.errorCode });
    // The authorization server has no registration endpoint (RFC 7591) and the daemon has no client id of
    // its own there (GitHub, LINK-104): this app cannot sign in by OAuth.
    if (err instanceof Error && /does not support dynamic client registration/i.test(err.message)) return new DaemonError("mcp_oauth_failed", { name, reason: "no_dynamic_registration" });
    this.log(`[mcp ${name}] OAuth failed: ${err instanceof Error ? err.name : typeof err}`);
    return new DaemonError("mcp_oauth_failed", { name });
  }

  /** Cancels the logins in flight (the daemon stops). */
  close(): void {
    this.closed = true;
    for (const p of [...this.pending.values()]) this.finish(p, new DaemonError("mcp_oauth_cancelled", { name: p.target.name }));
    // A grant being stored is not cancelled (it would be stored all the same): its own end goes out.
    for (const d of [...this.devices.values()]) if (!d.committing) this.endDevice(d, new DaemonError("mcp_oauth_cancelled", { name: d.target.name }));
  }

  // ---- device flow (LINK-107) ----

  /**
   * Starts a device login (RFC 8628, as GitHub documents it): asks for a device and a user code, and polls the
   * token endpoint in the background at the interval given (longer after `slow_down`) until the user signs in,
   * refuses (`mcp_oauth_denied`), the code ends (`mcp_oauth_timeout`) or `cancel(loginId)`. The grant (access and
   * refresh token) is stored as a login's; its end comes as `mcpLoginResult`. Another login of the same
   * credentials in flight is cancelled. Errors of the start: `mcp_oauth_unreachable`, `mcp_oauth_failed`.
   */
  async startDevice(target: OAuthTarget, flow: DeviceFlowSpec, hooks: LoginHooks): Promise<DeviceLoginStart> {
    const name = target.name;
    const base = credentialsBase(target);
    // A logout or the daemon's stop while the code is asked for makes the answer stale.
    const epoch = this.epochs.get(base) ?? 0;
    if (this.closed) throw new DaemonError("mcp_oauth_cancelled", { name });
    let body: Record<string, unknown>;
    try {
      const res = await boundedFetch()(flow.codeUrl, {
        method: "POST",
        redirect: "error",
        headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ client_id: flow.clientId, scope: flow.scopes.join(" ") }),
      });
      body = await jsonOf(res);
      if (!res.ok && typeof body.error !== "string") throw new DaemonError("mcp_oauth_failed", { name, reason: `http_${res.status}` });
    } catch (err) {
      throw this.error(target, err);
    }
    if (this.closed || (this.epochs.get(base) ?? 0) !== epoch) throw new DaemonError("mcp_oauth_cancelled", { name });
    if (typeof body.error === "string") throw new DaemonError("mcp_oauth_failed", { name, reason: oauthCode(body.error) });
    const { device_code: deviceCode, user_code: userCode, verification_uri: verificationUri } = body;
    const expiresIn = Number(body.expires_in);
    if (typeof deviceCode !== "string" || !deviceCode || typeof userCode !== "string" || !/^[\w-]{1,64}$/.test(userCode) || typeof verificationUri !== "string" || !Number.isFinite(expiresIn) || expiresIn <= 0) {
      throw new DaemonError("mcp_oauth_failed", { name, reason: "invalid_device_code" });
    }
    // The user opens this page in a browser: https only.
    let page: URL;
    try {
      page = new URL(verificationUri);
    } catch {
      throw new DaemonError("mcp_oauth_failed", { name, reason: "invalid_device_code" });
    }
    if (page.protocol !== "https:") throw new DaemonError("mcp_oauth_failed", { name, reason: "insecure_endpoint" }, `not https: ${page.origin}`);
    // A newer login of the same credentials replaces the old one.
    for (const p of [...this.pending.values()]) if (p.base === base) this.finish(p, new DaemonError("mcp_oauth_cancelled", { name }));
    for (const d of [...this.devices.values()]) if (d.base === base && !d.committing) this.endDevice(d, new DaemonError("mcp_oauth_cancelled", { name }));
    const interval = Math.max(DEVICE_POLL_FLOOR_S, Number.isFinite(Number(body.interval)) ? Number(body.interval) : 5);
    const expiresAt = this.now() + expiresIn * this.deviceSecondMs;
    const d: DevicePending = { id: randomUUID(), target, base, flow, hooks, abort: new AbortController(), epoch };
    this.devices.set(d.id, d);
    void this.pollDevice(d, deviceCode, interval, expiresAt);
    return { loginId: d.id, userCode, verificationUri: page.href, expiresAt };
  }

  /** Polls until the device login ends one way or another; every way out ends it (`endDevice`). */
  private async pollDevice(d: DevicePending, deviceCode: string, interval: number, expiresAt: number): Promise<void> {
    const name = d.target.name;
    const signal = d.abort.signal;
    let wait = interval;
    try {
      for (;;) {
        await sleep(wait * this.deviceSecondMs, signal);
        if (d.done) return;
        if (this.now() >= expiresAt) return this.endDevice(d, new DaemonError("mcp_oauth_timeout", { name }));
        let body: Record<string, unknown>;
        try {
          const res = await boundedFetch(OAUTH_REQUEST_TIMEOUT_MS)(d.flow.tokenUrl, {
            method: "POST",
            redirect: "error",
            signal,
            headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({ client_id: d.flow.clientId, device_code: deviceCode, grant_type: "urn:ietf:params:oauth:grant-type:device_code" }),
          });
          body = await jsonOf(res);
          // A failure of the server for a moment (5xx, 429, or an answer that is not JSON): asked again at the next turn.
          if (transient(res.status) || (!res.ok && typeof body.error !== "string")) continue;
        } catch (err) {
          if (d.done) return;
          if (err instanceof DaemonError) return this.endDevice(d, err);
          // The network for a moment: asked again (the code's end stops it).
          this.log(`[mcp ${name}] device login poll failed: ${(err as Error).name}`);
          continue;
        }
        if (d.done) return;
        const error = typeof body.error === "string" ? body.error : undefined;
        if (error === "authorization_pending") continue;
        if (error === "slow_down") {
          // GitHub: 5 seconds more than the last interval, and the new one in `interval`.
          const given = Number(body.interval);
          wait = Math.max(wait + 5, Number.isFinite(given) ? given : 0);
          continue;
        }
        if (error === "access_denied") return this.endDevice(d, new DaemonError("mcp_oauth_denied", { name }));
        if (error === "expired_token" || error === "token_expired") return this.endDevice(d, new DaemonError("mcp_oauth_timeout", { name }));
        if (error !== undefined) return this.endDevice(d, new DaemonError("mcp_oauth_failed", { name, reason: oauthCode(error) }));
        const tokens = tokensOf(body);
        if (!tokens) return this.endDevice(d, new DaemonError("mcp_oauth_failed", { name, reason: "invalid_token_response" }));
        return await this.commitDevice(d, tokens);
      }
    } catch (err) {
      if (d.done) return;
      this.endDevice(d, err instanceof DaemonError ? err : this.error(d.target, err));
    }
  }

  /** Stores a device login's grant (replacing the credentials' old one) and starts the server again. */
  private async commitDevice(d: DevicePending, tokens: OAuthTokens): Promise<void> {
    const name = d.target.name;
    await d.hooks.check();
    if (d.done) return;
    // From here a cancel answers that it came too late.
    d.committing = true;
    await this.serial(d.base, async () => {
      if ((this.epochs.get(d.base) ?? 0) !== d.epoch) throw new DaemonError("mcp_oauth_cancelled", { name });
      this.store.checkGrant(name, tokens);
      // Older providers and refreshes of the previous grant may no longer write.
      this.bump(d.base);
      this.deviceRefreshedAt.delete(d.base);
      await this.store.saveTokens(d.base, name, tokens, true, undefined, { client_id: d.flow.clientId }, { clientId: d.flow.clientId, tokenUrl: d.flow.tokenUrl });
    });
    this.endDevice(d);
    void d.hooks.onSignedIn().catch((err) => this.log(`[mcp ${name}] start after the login failed: ${(err as Error).message}`));
  }

  /** Ends a device login once (an error: it failed, was cancelled or timed out). */
  private endDevice(d: DevicePending, err?: DaemonError): void {
    if (d.done) return;
    d.done = true;
    this.devices.delete(d.id);
    d.abort.abort();
    const r: McpLoginResult = { loginId: d.id, name: d.target.name, scope: d.target.scope, project: d.target.project, ok: !err };
    if (err) r.error = toUserError(err);
    for (const l of this.listeners) l(r);
  }

  /**
   * The bearer token of `target` when its stored grant is a device flow's (else none: the SDK's provider, see
   * `providerFor`). Refreshes before the token ends (`refreshMarginMs`) and once after a 401; a refresh the
   * token endpoint refuses deletes the tokens (the server then wants a login: `needs_auth`).
   */
  async bearerFor(target: OAuthTarget): Promise<BearerAuth | undefined> {
    const base = credentialsBase(target);
    const first = await this.store.tokens(base);
    if (!first?.device) return undefined;
    const seen = new Set<string>();
    const note = (t: OAuthTokens) => {
      for (const v of [t.access_token, t.refresh_token]) if (v && v.length >= 4) seen.add(v);
    };
    note(first.tokens);
    const current = async () => {
      const s = await this.store.tokens(base);
      if (!s?.device) throw new DaemonError("mcp_unauthorized", { name: target.name });
      note(s.tokens);
      return s;
    };
    return {
      seen,
      token: async () => {
        let s = await current();
        if (s.expiresAt !== undefined && s.tokens.refresh_token && s.expiresAt - this.now() <= this.marginMs) {
          // A passing failure of the token endpoint: the current token is tried (the server may still take it).
          await this.refreshDevice(target, s.tokens.refresh_token, s.device!).catch((err) => {
            if (!(err instanceof DaemonError && err.code === "mcp_oauth_unreachable")) throw err;
          });
          s = await current();
        }
        return s.tokens.access_token;
      },
      refreshAfter: async (used) => {
        const s = await this.store.tokens(base);
        if (!s?.device) return false;
        note(s.tokens);
        // Another request refreshed meanwhile: try its token.
        if (s.tokens.access_token !== used) return true;
        // A refresh under way (another 401, or one before the token ends): its token is tried.
        const running = this.refreshing.get(base);
        if (running) {
          // Its passing failure is this request's too (not a login); a refusal leaves no token, as checked below.
          await running.catch((err) => {
            if (err instanceof DaemonError && err.code === "mcp_oauth_unreachable") throw err;
          });
          const joined = await this.store.tokens(base);
          if (joined) note(joined.tokens);
          return joined !== undefined && joined.tokens.access_token !== used;
        }
        const rt = s.tokens.refresh_token;
        const last = this.deviceRefreshedAt.get(base);
        if (!rt || (last !== undefined && this.now() - last < DEVICE_REFRESH_QUIET_MS)) return false;
        this.deviceRefreshedAt.set(base, this.now());
        // A passing failure of the token endpoint fails this request (not a login) and does not count as a refresh.
        await this.refreshDevice(target, rt, s.device).catch((err) => {
          if (err instanceof DaemonError && err.code === "mcp_oauth_unreachable") this.deviceRefreshedAt.delete(base);
          throw err;
        });
        const after = await this.store.tokens(base);
        if (after) note(after.tokens);
        return after !== undefined && after.tokens.access_token !== used;
      },
    };
  }

  /** One refresh of a device grant's refresh token at a time (GitHub rotates them: a second use is refused). */
  private refreshDevice(target: OAuthTarget, refreshToken: string, grant: DeviceGrant): Promise<void> {
    const base = credentialsBase(target);
    let run = this.refreshing.get(base);
    if (!run) {
      run = this.doRefreshDevice(target, base, refreshToken, grant).finally(() => this.refreshing.delete(base));
      this.refreshing.set(base, run);
    }
    return run;
  }

  private async doRefreshDevice(target: OAuthTarget, base: string, refreshToken: string, grant: DeviceGrant): Promise<void> {
    const name = target.name;
    const epoch = this.epochs.get(base) ?? 0;
    let body: Record<string, unknown>;
    let ok = false;
    let status = 0;
    try {
      // The client secret is not needed for a token of the device flow (GitHub's documentation, "Refreshing an
      // access token with a refresh token").
      const res = await boundedFetch()(grant.tokenUrl, {
        method: "POST",
        redirect: "error",
        headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ client_id: grant.clientId, grant_type: "refresh_token", refresh_token: refreshToken }),
      });
      ok = res.ok;
      status = res.status;
      body = await jsonOf(res);
    } catch (err) {
      // The authorization server is down for a moment: the grant stays (`mcp_oauth_unreachable`, not a login).
      this.log(`[mcp ${name}] token refresh failed: ${err instanceof DaemonError ? err.code : (err as Error).name}`);
      throw new DaemonError("mcp_oauth_unreachable", { name });
    }
    // A passing failure (5xx, 429) keeps the grant whatever its body says; so does an answer that is neither a
    // grant nor a refusal (a body cut off, not JSON). Only an explicit OAuth error deletes the tokens.
    const refusal = !transient(status) && typeof body.error === "string" ? body.error : undefined;
    const tokens = refusal === undefined && ok ? tokensOf(body) : undefined;
    if (!tokens) {
      if (refusal === undefined) {
        this.log(`[mcp ${name}] token refresh failed for now (${status}); the grant stays`);
        throw new DaemonError("mcp_oauth_unreachable", { name });
      }
      // Refused (`bad_refresh_token`: expired, used, or the app's grant revoked): a login is needed.
      this.log(`[mcp ${name}] token refresh refused: ${oauthCode(refusal)}`);
      await this.serial(base, async () => {
        if ((this.epochs.get(base) ?? 0) !== epoch) return;
        const stored = await this.store.tokens(base);
        if (stored?.tokens.refresh_token === refreshToken) await this.store.clearTokens(base);
      });
      throw new DaemonError("mcp_unauthorized", { name });
    }
    await this.serial(base, async () => {
      // Signed out or signed in again meanwhile: this answer is stale.
      if ((this.epochs.get(base) ?? 0) !== epoch) throw new DaemonError("mcp_unauthorized", { name });
      const stored = await this.store.tokens(base);
      if (stored?.tokens.refresh_token !== refreshToken) return;
      await this.store.saveTokens(base, name, tokens, false);
    });
  }
}

/** The resource metadata URL a background provider starts from (the login's), for `auth()`. */
function stored0ResourceMetadata(p: GremlinOAuthProvider): URL | undefined {
  const u = p.discoveryState()?.resourceMetadataUrl;
  return u ? new URL(u) : undefined;
}

/** The JSON object of an answer (`{}` when it is not one). */
async function jsonOf(res: Response): Promise<Record<string, unknown>> {
  const text = await res.text().catch(() => "");
  try {
    const v = JSON.parse(text) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** An OAuth error code as a reason param: short, plain (never a server's free text). */
function oauthCode(code: string): string {
  return /^[\w.:-]{1,64}$/.test(code) ? code : "invalid_error";
}

/** A token answer's tokens, or `undefined` when it has no access token. */
function tokensOf(body: Record<string, unknown>): OAuthTokens | undefined {
  if (typeof body.access_token !== "string" || !body.access_token) return undefined;
  const t: OAuthTokens = { access_token: body.access_token, token_type: typeof body.token_type === "string" ? body.token_type : "bearer" };
  if (typeof body.refresh_token === "string" && body.refresh_token) t.refresh_token = body.refresh_token;
  if (typeof body.scope === "string") t.scope = body.scope;
  const exp = Number(body.expires_in);
  if (body.expires_in !== undefined && Number.isFinite(exp) && exp > 0) t.expires_in = exp;
  return t;
}

/** Waits `ms`; an abort ends the wait at once (it resolves: the caller looks at what ended it). */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done);
  });
}

/** A token endpoint's passing failure (5xx, 429): whatever its body says, nothing is decided by it. */
function transient(status: number): boolean {
  return status >= 500 || status === 429;
}
