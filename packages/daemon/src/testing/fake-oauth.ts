// A fake OAuth 2.1 authorization server for MCP logins (MCP-049): RFC 8414 metadata, dynamic client
// registration (RFC 7591), authorization code with PKCE S256 (the "user" approves or refuses at once and
// the browser is sent back), refresh tokens (rotated) and revocation (RFC 7009). Plus an MCP server that
// takes its access tokens. Codes are single use and expire; every request is recorded.
import { createHash, randomBytes } from "node:crypto";
import { startFakeHttpMcp, type FakeHttpMcp, type FakeMcpHooks } from "./fake-mcp.ts";

interface Code {
  clientId: string;
  redirectUri: string;
  challenge: string;
  expiresAt: number;
  used: boolean;
  scope?: string;
}

export interface FakeOAuth {
  /** Issuer and base URL. */
  url: string;
  /** What the "user" answers at the authorization endpoint. */
  decision: "approve" | "deny";
  /** Lifetime of an authorization code. Default 60 s. */
  codeTtlMs: number;
  /** `expires_in` of new access tokens, in seconds. Default 3600. */
  expiresIn: number;
  /** Requests seen: method and path. */
  requests: string[];
  /** Registered clients by id (their redirect URIs). */
  clients: Map<string, { redirectUris: string[] }>;
  /** Access tokens the MCP server takes. */
  access: Set<string>;
  /** Refresh tokens the token endpoint takes. */
  refresh: Set<string>;
  /** Tokens revoked through the revocation endpoint. */
  revoked: string[];
  /** The last authorization request's query (state, code_challenge, resource, ...). */
  lastAuthorize: URLSearchParams | null;
  /** Codes issued, by value. */
  codes: Map<string, Code>;
  /** Whether token answers carry a refresh token. Default true. */
  issueRefresh: boolean;
  /** Status the token endpoint answers a refresh with instead of a grant (a passing failure). */
  refreshStatus: number | null;
  /** Values of an `x-api-key` header seen on any request (none should come: it is the MCP server's). */
  apiKeys: string[];
  /** `authorization_endpoint` advertised instead of `<url>/authorize` (a bad server). */
  authorizeEndpoint: string | null;
  /** Characters added to new access tokens (a token too long to store). Default 0. */
  accessPad: number;
  /** `scope` of token answers instead of the requested one. */
  tokenScope: string | null;
  /** Whether the metadata names a registration endpoint (RFC 7591); GitHub's has none (LINK-104). Default true. */
  dynamicRegistration: boolean;
  /** An exchange of a code waits for this first (a slow token endpoint, LINK-106). */
  exchangeGate: Promise<void> | null;
  /** Called when an exchange of a code arrives (before `exchangeGate`). */
  onExchange: (() => void) | null;
  stop(): Promise<void>;
}

const b64url = (buf: Buffer) => buf.toString("base64url");

export function startFakeOAuth(): FakeOAuth {
  let n = 0;
  const state: FakeOAuth = {
    url: "",
    decision: "approve",
    codeTtlMs: 60_000,
    expiresIn: 3600,
    requests: [],
    clients: new Map(),
    access: new Set(),
    refresh: new Set(),
    revoked: [],
    lastAuthorize: null,
    codes: new Map(),
    issueRefresh: true,
    refreshStatus: null,
    apiKeys: [],
    authorizeEndpoint: null,
    accessPad: 0,
    tokenScope: null,
    dynamicRegistration: true,
    exchangeGate: null,
    onExchange: null,
    stop: async () => {},
  };
  const oauthError = (error: string, status = 400) => Response.json({ error, error_description: `fake: ${error}` }, { status });
  const issue = (asked?: string) => {
    const scope = state.tokenScope ?? asked;
    const access = `at-${++n}-${b64url(randomBytes(6))}${"x".repeat(state.accessPad)}`;
    const refresh = `rt-${n}-${b64url(randomBytes(6))}`;
    state.access.add(access);
    if (!state.issueRefresh) return Response.json({ access_token: access, token_type: "Bearer", expires_in: state.expiresIn, ...(scope ? { scope } : {}) });
    state.refresh.add(refresh);
    return Response.json({ access_token: access, token_type: "Bearer", expires_in: state.expiresIn, refresh_token: refresh, ...(scope ? { scope } : {}) });
  };
  const http = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      state.requests.push(`${req.method} ${url.pathname}`);
      const apiKey = req.headers.get("x-api-key");
      if (apiKey) state.apiKeys.push(apiKey);
      const base = state.url;
      if (url.pathname === "/.well-known/oauth-authorization-server") {
        return Response.json({
          issuer: base,
          authorization_endpoint: state.authorizeEndpoint ?? `${base}/authorize`,
          token_endpoint: `${base}/token`,
          ...(state.dynamicRegistration ? { registration_endpoint: `${base}/register` } : {}),
          revocation_endpoint: `${base}/revoke`,
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token"],
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["none"],
          scopes_supported: ["tools"],
        });
      }
      if (url.pathname === "/register" && req.method === "POST" && state.dynamicRegistration) {
        const body = (await req.json()) as { redirect_uris?: string[] };
        if (!Array.isArray(body.redirect_uris) || body.redirect_uris.length === 0) return oauthError("invalid_redirect_uri");
        const id = `client-${state.clients.size + 1}`;
        state.clients.set(id, { redirectUris: body.redirect_uris });
        return Response.json({ ...body, client_id: id, client_id_issued_at: Math.floor(Date.now() / 1000) }, { status: 201 });
      }
      if (url.pathname === "/authorize" && req.method === "GET") {
        const q = url.searchParams;
        state.lastAuthorize = q;
        const client = state.clients.get(q.get("client_id") ?? "");
        const redirectUri = q.get("redirect_uri") ?? "";
        // An unknown client or redirect URI is never sent back (RFC 6749 4.1.2.1).
        if (!client || !client.redirectUris.includes(redirectUri)) return new Response("bad client or redirect_uri", { status: 400 });
        const back = new URL(redirectUri);
        const s = q.get("state");
        if (s !== null) back.searchParams.set("state", s);
        if (q.get("response_type") !== "code" || q.get("code_challenge_method") !== "S256" || !q.get("code_challenge")) {
          back.searchParams.set("error", "invalid_request");
        } else if (state.decision === "deny") {
          back.searchParams.set("error", "access_denied");
        } else {
          const code = `code-${b64url(randomBytes(9))}`;
          state.codes.set(code, {
            clientId: q.get("client_id")!,
            redirectUri,
            challenge: q.get("code_challenge")!,
            expiresAt: Date.now() + state.codeTtlMs,
            used: false,
            ...(q.get("scope") ? { scope: q.get("scope")! } : {}),
          });
          back.searchParams.set("code", code);
        }
        return new Response(null, { status: 302, headers: { location: back.href } });
      }
      if (url.pathname === "/token" && req.method === "POST") {
        const f = new URLSearchParams(await req.text());
        const grant = f.get("grant_type");
        if (!state.clients.has(f.get("client_id") ?? "")) return oauthError("invalid_client", 401);
        if (grant === "authorization_code") {
          state.onExchange?.();
          if (state.exchangeGate) await state.exchangeGate;
          const c = state.codes.get(f.get("code") ?? "");
          if (!c || c.clientId !== f.get("client_id")) return oauthError("invalid_grant");
          if (c.used) return oauthError("invalid_grant");
          c.used = true;
          if (Date.now() > c.expiresAt) return oauthError("invalid_grant");
          if (c.redirectUri !== f.get("redirect_uri")) return oauthError("invalid_grant");
          const challenge = b64url(createHash("sha256").update(f.get("code_verifier") ?? "").digest());
          if (challenge !== c.challenge) return oauthError("invalid_grant");
          return issue(c.scope);
        }
        if (grant === "refresh_token") {
          if (state.refreshStatus !== null) return oauthError("server_error", state.refreshStatus);
          const rt = f.get("refresh_token") ?? "";
          if (!state.refresh.has(rt)) return oauthError("invalid_grant");
          state.refresh.delete(rt);
          return issue();
        }
        return oauthError("unsupported_grant_type");
      }
      if (url.pathname === "/revoke" && req.method === "POST") {
        const f = new URLSearchParams(await req.text());
        const t = f.get("token") ?? "";
        state.revoked.push(t);
        state.access.delete(t);
        state.refresh.delete(t);
        return new Response(null, { status: 200 });
      }
      return new Response("not found", { status: 404 });
    },
  });
  state.url = `http://127.0.0.1:${http.port}`;
  state.stop = async () => {
    await http.stop(true);
  };
  return state;
}

/**
 * An MCP server (Streamable HTTP) that takes the access tokens of `as`. `authorizationServers`: the list
 * its metadata names (the test may change it later); `metadataPath`: where that metadata is (named in the
 * 401's `WWW-Authenticate`).
 */
export function startOAuthMcp(as: FakeOAuth, hooks: FakeMcpHooks = {}, opts: { authorizationServers?: string[]; metadataPath?: string } = {}): FakeHttpMcp {
  return startFakeHttpMcp(hooks, {
    oauth: {
      authorizationServers: opts.authorizationServers ?? [as.url],
      ...(opts.metadataPath ? { metadataPath: opts.metadataPath } : {}),
      accepts: (h) => {
        const m = /^Bearer (.+)$/.exec(h ?? "");
        return !!m && as.access.has(m[1]!);
      },
    },
  });
}

/**
 * The user's browser: opens the authorization URL and follows the redirect back (to the daemon, or
 * returns the callback URL when `follow` is false). No cookies, no script.
 */
export async function browse(authorizationUrl: string, opts: { follow?: boolean } = {}): Promise<{ callback: URL; status?: number; body?: string }> {
  const res = await fetch(authorizationUrl, { redirect: "manual" });
  const location = res.headers.get("location");
  if (res.status !== 302 || !location) throw new Error(`authorize answered ${res.status}: ${await res.text()}`);
  const callback = new URL(location);
  if (opts.follow === false) return { callback };
  const back = await fetch(callback, { redirect: "manual" });
  return { callback, status: back.status, body: await back.text() };
}
