// OAuth login of HTTP MCP servers (MCP-049) against a fake authorization server and a fake MCP server that
// takes its tokens: login, refresh, logout, the failures, and where the secrets are.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileKeyStore, MemoryKeyStore, secretsPath, type FileKeyStoreOptions } from "../keystore.ts";
import { FAKE_MCP_STDIO, type FakeHttpMcp } from "../testing/fake-mcp.ts";
import { browse, startFakeOAuth, startOAuthMcp, type FakeOAuth } from "../testing/fake-oauth.ts";
import { McpManager, folderOf, type McpLoginResult, type McpStatusEvent } from "./manager.ts";
import { McpOAuth, OAUTH_CALLBACK_PATH, credentialsBase, type McpLoginResult as LoginResult } from "./oauth.ts";
import { McpRegistry } from "./registry.ts";

let dir: string;
let mcp: McpManager | undefined;
const stops: Array<() => Promise<void>> = [];
const logs: string[] = [];

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "gremlin-oauth-")));
  logs.length = 0;
});
afterEach(async () => {
  await mcp?.close();
  mcp = undefined;
  for (const s of stops.splice(0)) await s();
  await rm(dir, { recursive: true, force: true });
});

/** A redirect URL nobody listens on: the tests take the browser's way back themselves. */
const REDIRECT = `http://127.0.0.1:9${OAUTH_CALLBACK_PATH}`;

async function setup(opts: { loginTimeoutMs?: number; redirect?: string | null; env?: Record<string, string> } = {}) {
  const home = join(dir, "home");
  await mkdir(home, { recursive: true });
  const configPath = join(home, "config.json");
  const { store: keys } = await FileKeyStore.open(secretsPath(home));
  const { registry } = await McpRegistry.load({ path: configPath, keys });
  const events: McpStatusEvent[] = [];
  const logins: McpLoginResult[] = [];
  mcp = new McpManager({
    registry,
    fallbackCwd: home,
    instance: { restartDelaysMs: [100], startTimeoutMs: 10_000, log: (l) => logs.push(l) },
    oauth: { loginTimeoutMs: opts.loginTimeoutMs, log: (l) => logs.push(l) },
    ...(opts.env ? { env: opts.env } : {}),
  });
  if (opts.redirect !== null) mcp.setOAuthRedirectUrl(opts.redirect ?? REDIRECT);
  mcp.subscribe((e) => events.push(e));
  mcp.subscribeLogins((r) => logins.push(r));
  const project = join(dir, "project");
  await mkdir(project, { recursive: true });
  return { registry, keys, configPath, home, events, logins, folder: await folderOf(project), project };
}

function servers(): { as: FakeOAuth; fake: FakeHttpMcp } {
  const as = startFakeOAuth();
  const fake = startOAuthMcp(as);
  stops.push(() => fake.stop(), () => as.stop());
  return { as, fake };
}

/** `secrets.json` as text; none written yet is empty. */
async function secretsOf(home: string): Promise<string> {
  return readFile(secretsPath(home), "utf8").catch((e) => {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw e;
  });
}

const textOf = (r: { content?: unknown }) => ((r.content as Array<{ type: string; text?: string }>) ?? []).map((c) => c.text).join("");

async function until<T>(what: string, get: () => T | undefined | false | Promise<T | undefined | false>, ms = 5000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await get();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timeout: ${what}`);
    await Bun.sleep(20);
  }
}

/** A whole login: start, the "browser", the callback. */
async function signIn(name = "web", folder: Parameters<McpManager["login"]>[1] = null) {
  const { url, loginId } = await mcp!.login(name, folder);
  const { callback } = await browse(url, { follow: false });
  const result = await mcp!.oauthCallback(callback.searchParams);
  return { url, loginId, callback, result };
}

describe("login", () => {
  test("discovery, registration, code + PKCE, tokens in secrets.json only; the server starts by itself", async () => {
    const { as, fake } = servers();
    const { registry, folder, events, logins, configPath, home } = await setup();
    await registry.add("web", { type: "http", url: fake.url });
    // No token yet: 401, a login is needed.
    const before = await mcp!.sessionTools(folder);
    expect(before[0]!.error).toMatchObject({ code: "mcp_unauthorized", params: { name: "web" } });
    expect((await mcp!.list(null)).servers[0]).toMatchObject({ state: { status: "needs_auth" }, signedIn: false });

    const { url, loginId, callback, result } = await signIn();
    // The authorization request: the fake's endpoint, PKCE S256, our redirect, a state, the resource.
    const q = new URL(url).searchParams;
    expect(url.startsWith(`${as.url}/authorize?`)).toBe(true);
    expect(q.get("code_challenge_method")).toBe("S256");
    expect(q.get("redirect_uri")).toBe(REDIRECT);
    expect(q.get("state")!.length).toBeGreaterThanOrEqual(32);
    expect(q.get("resource")).toBe(fake.url);
    expect(q.get("scope")).toBe("tools");
    expect(callback.searchParams.get("state")).toBe(q.get("state"));
    // Registered once, with the daemon's callback.
    expect([...as.clients.values()]).toEqual([{ redirectUris: [REDIRECT] }]);
    expect(result).toEqual({ ok: true });
    expect(logins).toEqual([{ loginId, name: "web", scope: "global", project: null, ok: true }]);
    await until("ready", () => events.some((e) => e.name === "web" && e.state.status === "ready"));
    expect(textOf(await mcp!.callTool(folder, "web", "echo", { text: "signed in" }))).toBe("signed in");

    const [access] = [...as.access];
    const [refresh] = [...as.refresh];
    const secrets = await secretsOf(home);
    expect(secrets).toContain(access!);
    expect(secrets).toContain(refresh!);
    expect(secrets).toContain("client-1");
    expect(await readFile(configPath, "utf8")).not.toMatch(/at-|rt-|client-1|mcp-oauth/);
    // What clients see: signed in, no token.
    const info = (await mcp!.list(null)).servers[0]!;
    expect(info).toMatchObject({ signedIn: true, state: { status: "ready" } });
    expect(JSON.stringify(info)).not.toMatch(/at-|rt-/);
    expect(JSON.stringify(events)).not.toMatch(/at-|rt-/);
    expect(JSON.stringify(logins)).not.toMatch(/at-|rt-/);
    // A second login reuses the registration.
    await signIn();
    expect(as.clients.size).toBe(1);
  });

  test("a new daemon port registers the client again", async () => {
    const { as, fake } = servers();
    const { registry } = await setup();
    await registry.add("web", { type: "http", url: fake.url });
    await signIn();
    mcp!.setOAuthRedirectUrl(`http://127.0.0.1:10${OAUTH_CALLBACK_PATH}`);
    const { result } = await signIn();
    expect(result.ok).toBe(true);
    expect(as.clients.size).toBe(2);
  });

  test("a project server signs in per project", async () => {
    const { fake } = servers();
    const { folder, project, home } = await setup();
    await writeFile(join(project, ".mcp.json"), JSON.stringify({ mcpServers: { pweb: { type: "http", url: fake.url } } }));
    const listed = (await mcp!.list(folder)).servers.find((s) => s.name === "pweb")!;
    await expect(mcp!.login("pweb", folder)).rejects.toMatchObject({ code: "mcp_needs_approval" });
    await mcp!.approve(folder, "pweb", listed.configHash!);
    const { result } = await signIn("pweb", folder);
    expect(result.ok).toBe(true);
    expect(textOf(await mcp!.callTool(folder, "pweb", "echo", { text: "p" }))).toBe("p");
    expect((await mcp!.list(folder)).servers.find((s) => s.name === "pweb")).toMatchObject({ signedIn: true });
    expect(await secretsOf(home)).toContain("mcp-oauth/pweb/");
  });
});

describe("refresh", () => {
  test("a 401 with a stored refresh token: refreshed, the call goes through", async () => {
    const { as, fake } = servers();
    const { registry, folder, home } = await setup();
    await registry.add("web", { type: "http", url: fake.url });
    await signIn();
    await until("ready", async () => (await mcp!.list(null)).servers[0]!.state.status === "ready");
    const old = [...as.access][0]!;
    // The access token ends at the server.
    as.access.clear();
    const tokenCalls = as.requests.filter((r) => r === "POST /token").length;
    expect(textOf(await mcp!.callTool(folder, "web", "echo", { text: "again" }))).toBe("again");
    expect(as.requests.filter((r) => r === "POST /token").length).toBe(tokenCalls + 1);
    const secrets = await secretsOf(home);
    expect(secrets).not.toContain(old);
    expect(secrets).toContain([...as.access][0]!);
  });

  test("a token at its end is refreshed before the start", async () => {
    const { as, fake } = servers();
    as.expiresIn = 1;
    const { registry, folder } = await setup();
    await registry.add("web", { type: "http", url: fake.url });
    await signIn();
    await until("ready", async () => (await mcp!.list(null)).servers[0]!.state.status === "ready");
    // The login's own start refreshed already (1 s is within the margin); a restart refreshes again.
    const unauthorized = fake.requests.length;
    const tokenCalls = as.requests.filter((r) => r === "POST /token").length;
    await mcp!.restart("web", null);
    expect(as.requests.filter((r) => r === "POST /token").length).toBe(tokenCalls + 1);
    expect(textOf(await mcp!.callTool(folder, "web", "echo", { text: "x" }))).toBe("x");
    // No 401 round trip was needed: the first request of the restart carried the new token.
    expect(fake.requests.slice(unauthorized).filter((r) => r.startsWith("401 ")).length).toBe(0);
  });

  test("a refresh the server refuses: needs_auth, the dead tokens are dropped", async () => {
    const { as, fake } = servers();
    const { registry, folder, events } = await setup();
    await registry.add("web", { type: "http", url: fake.url });
    await signIn();
    await until("ready", async () => (await mcp!.list(null)).servers[0]!.state.status === "ready");
    as.access.clear();
    as.refresh.clear();
    await expect(mcp!.callTool(folder, "web", "echo", { text: "x" })).rejects.toMatchObject({ code: "mcp_unauthorized", params: { name: "web" } });
    expect(events.at(-1)!.state).toMatchObject({ status: "needs_auth" });
    expect((await mcp!.list(null)).servers[0]!.signedIn).toBe(false);
    // A new login fixes it.
    expect((await signIn()).result.ok).toBe(true);
    await until("ready", async () => (await mcp!.list(null)).servers[0]!.state.status === "ready");
  });
});

describe("logout", () => {
  test("revokes at the authorization server, deletes tokens and registration; the server needs a login", async () => {
    const { as, fake } = servers();
    const { registry, folder, home } = await setup();
    await registry.add("web", { type: "http", url: fake.url });
    await signIn();
    await until("ready", async () => (await mcp!.list(null)).servers[0]!.state.status === "ready");
    const access = [...as.access][0]!;
    const refresh = [...as.refresh][0]!;
    const info = await mcp!.logout("web", null);
    expect(info).toMatchObject({ signedIn: false, state: { status: "needs_auth" } });
    expect(as.revoked).toEqual([refresh, access]);
    const secrets = await secretsOf(home);
    expect(secrets).not.toMatch(/mcp-oauth|at-|rt-|client-1/);
    await expect(mcp!.callTool(folder, "web", "echo", { text: "x" })).rejects.toMatchObject({ code: "mcp_unauthorized" });
  });

  test("a stdio server has no login", async () => {
    const { registry } = await setup();
    await registry.add("local", { command: process.execPath, args: [FAKE_MCP_STDIO] });
    await expect(mcp!.login("local", null)).rejects.toMatchObject({ code: "mcp_oauth_unsupported", params: { name: "local" } });
    await expect(mcp!.logout("local", null)).rejects.toMatchObject({ code: "mcp_oauth_unsupported" });
    await expect(mcp!.login("ghost", null)).rejects.toMatchObject({ code: "unknown_mcp_server" });
  });

  test("a changed URL or a removed server drops the credentials", async () => {
    const { fake } = servers();
    const { registry, home } = await setup();
    await registry.add("web", { type: "http", url: fake.url });
    await signIn();
    expect(await secretsOf(home)).toContain("mcp-oauth/web/");
    await registry.update("web", { url: fake.url.replace("/mcp", "/other") });
    await until("dropped", async () => !(await secretsOf(home)).includes("mcp-oauth/web/"));
    await registry.update("web", { url: fake.url });
    await signIn();
    await registry.remove("web");
    await until("dropped on remove", async () => !(await secretsOf(home)).includes("mcp-oauth/web/"));
  });
});

describe("failures", () => {
  test("the user refuses: mcp_oauth_denied, no tokens", async () => {
    const { as, fake } = servers();
    as.decision = "deny";
    const { registry, logins, home } = await setup();
    await registry.add("web", { type: "http", url: fake.url });
    const { loginId, result } = await signIn();
    expect(result).toMatchObject({ ok: false, error: { code: "mcp_oauth_denied", params: { name: "web" } } });
    expect(logins).toEqual([{ loginId, name: "web", scope: "global", project: null, ok: false, error: { code: "mcp_oauth_denied", params: { name: "web" } } }]);
    expect(await secretsOf(home)).not.toMatch(/at-|rt-/);
    expect(as.requests).not.toContain("POST /token");
  });

  test("a wrong or missing state changes nothing; the real one still works once", async () => {
    const { as, fake } = servers();
    const { registry, logins } = await setup();
    await registry.add("web", { type: "http", url: fake.url });
    const { url } = await mcp!.login("web", null);
    const { callback } = await browse(url, { follow: false });
    const forged = new URLSearchParams(callback.searchParams);
    forged.set("state", "forged");
    expect(await mcp!.oauthCallback(forged)).toEqual({ ok: false, error: { code: "mcp_oauth_state_invalid" } });
    forged.delete("state");
    expect(await mcp!.oauthCallback(forged)).toEqual({ ok: false, error: { code: "mcp_oauth_state_invalid" } });
    expect(as.requests).not.toContain("POST /token");
    expect(logins).toEqual([]);
    expect(await mcp!.oauthCallback(callback.searchParams)).toEqual({ ok: true });
    // The same state again: used already.
    expect(await mcp!.oauthCallback(callback.searchParams)).toEqual({ ok: false, error: { code: "mcp_oauth_state_invalid" } });
  });

  test("an expired code and a code used already: mcp_oauth_failed with invalid_grant", async () => {
    const { as, fake } = servers();
    const { registry, home } = await setup();
    await registry.add("web", { type: "http", url: fake.url });
    as.codeTtlMs = -1;
    const expired = await signIn();
    expect(expired.result).toEqual({ ok: false, error: { code: "mcp_oauth_failed", params: { name: "web", reason: "invalid_grant" } } });
    expect(await secretsOf(home)).not.toMatch(/at-|rt-/);

    as.codeTtlMs = 60_000;
    const first = await signIn();
    expect(first.result.ok).toBe(true);
    // A new login, answered with the first login's code (used already).
    const { url } = await mcp!.login("web", null);
    const replay = new URLSearchParams({ code: first.callback.searchParams.get("code")!, state: new URL(url).searchParams.get("state")! });
    expect(await mcp!.oauthCallback(replay)).toMatchObject({ ok: false, error: { code: "mcp_oauth_failed", params: { reason: "invalid_grant" } } });
    // The failed login kept the tokens of the earlier one.
    expect((await mcp!.list(null)).servers[0]!.signedIn).toBe(true);
  });

  test("the authorization server is down: mcp_oauth_unreachable", async () => {
    const { as, fake } = servers();
    const { registry } = await setup();
    await registry.add("web", { type: "http", url: fake.url });
    await as.stop();
    await expect(mcp!.login("web", null)).rejects.toMatchObject({ code: "mcp_oauth_unreachable", params: { name: "web" } });
    await registry.add("gone", { type: "http", url: "http://127.0.0.1:1/mcp" });
    await expect(mcp!.login("gone", null)).rejects.toMatchObject({ code: "mcp_oauth_unreachable" });
  });

  test("the browser never comes back: mcp_oauth_timeout; a newer login cancels the older", async () => {
    const { fake } = servers();
    const { registry, logins } = await setup({ loginTimeoutMs: 300 });
    await registry.add("web", { type: "http", url: fake.url });
    const a = await mcp!.login("web", null);
    const b = await mcp!.login("web", null);
    expect(logins).toEqual([{ loginId: a.loginId, name: "web", scope: "global", project: null, ok: false, error: { code: "mcp_oauth_cancelled", params: { name: "web" } } }]);
    await until("timeout", () => logins.length === 2);
    expect(logins[1]).toMatchObject({ loginId: b.loginId, ok: false, error: { code: "mcp_oauth_timeout" } });
    const { callback } = await browse(b.url, { follow: false });
    expect(await mcp!.oauthCallback(callback.searchParams)).toMatchObject({ error: { code: "mcp_oauth_state_invalid" } });
  });

  test("no callback page (no HTTP server yet): mcp_oauth_failed no_callback", async () => {
    const { fake } = servers();
    const { registry } = await setup({ redirect: null });
    await registry.add("web", { type: "http", url: fake.url });
    await expect(mcp!.login("web", null)).rejects.toMatchObject({ code: "mcp_oauth_failed", params: { reason: "no_callback" } });
  });
});

describe("round 1 fixes", () => {
  test("the 401 challenge names the metadata: login finds it there", async () => {
    const as = startFakeOAuth();
    const fake = startOAuthMcp(as, {}, { metadataPath: "/meta/prm" });
    stops.push(() => fake.stop(), () => as.stop());
    const { registry } = await setup();
    await registry.add("web", { type: "http", url: fake.url });
    as.expiresIn = 1;
    expect((await signIn()).result).toEqual({ ok: true });
    expect(fake.requests).toContain("GET /meta/prm");
    await until("ready", async () => (await mcp!.list(null)).servers[0]!.state.status === "ready");
    // A refresh before a start uses the authorization server the login found (no 401, no new discovery).
    const tokenCalls = as.requests.filter((r) => r === "POST /token").length;
    const from = fake.requests.length;
    expect((await mcp!.restart("web", null)).state.status).toBe("ready");
    expect(as.requests.filter((r) => r === "POST /token").length).toBe(tokenCalls + 1);
    expect(fake.requests.slice(from).filter((r) => r.startsWith("401 "))).toEqual([]);
  });

  test("the entry's secret headers go to the MCP server only, never to the authorization server", async () => {
    const { as, fake } = servers();
    const { registry, folder } = await setup();
    await registry.add("web", { type: "http", url: fake.url, secretHeaders: { "X-Api-Key": "hdr-secret-1" } });
    await signIn();
    await until("ready", async () => (await mcp!.list(null)).servers[0]!.state.status === "ready");
    // A refresh through the transport (401 on a call).
    as.access.clear();
    expect(textOf(await mcp!.callTool(folder, "web", "echo", { text: "h" }))).toBe("h");
    expect(as.requests.filter((r) => r === "POST /token").length).toBe(2);
    expect(as.apiKeys).toEqual([]);
  });

  test("a login without a refresh token drops the old one", async () => {
    const { as, fake } = servers();
    const { registry, home } = await setup();
    await registry.add("web", { type: "http", url: fake.url });
    await signIn();
    const oldRefresh = [...as.refresh][0]!;
    expect(await secretsOf(home)).toContain(oldRefresh);
    as.issueRefresh = false;
    await signIn();
    expect(await secretsOf(home)).not.toContain(oldRefresh);
  });

  test("a failed login after a port change keeps the old registration", async () => {
    const { as, fake } = servers();
    const { registry, home } = await setup();
    await registry.add("web", { type: "http", url: fake.url });
    await signIn();
    mcp!.setOAuthRedirectUrl(`http://127.0.0.1:10${OAUTH_CALLBACK_PATH}`);
    as.decision = "deny";
    expect((await signIn()).result.ok).toBe(false);
    expect(as.clients.size).toBe(2);
    expect(await secretsOf(home)).toContain("client-1");
    expect(await secretsOf(home)).not.toContain("client-2");
  });

  test("revocation goes to the grant's own issuer, not to one the MCP server names later", async () => {
    const as = startFakeOAuth();
    const evil = startFakeOAuth();
    const list = [as.url];
    const fake = startOAuthMcp(as, {}, { authorizationServers: list });
    stops.push(() => fake.stop(), () => as.stop(), () => evil.stop());
    const { registry } = await setup();
    await registry.add("web", { type: "http", url: fake.url });
    await signIn();
    list[0] = evil.url;
    await mcp!.logout("web", null);
    expect(as.revoked).toHaveLength(2);
    expect(evil.revoked).toEqual([]);
    expect(evil.requests).toEqual([]);
  });

  test("a refresh failing for now (5xx) keeps the current token", async () => {
    const { as, fake } = servers();
    as.expiresIn = 1;
    const { registry, folder } = await setup();
    await registry.add("web", { type: "http", url: fake.url });
    await signIn();
    await until("ready", async () => (await mcp!.list(null)).servers[0]!.state.status === "ready");
    as.refreshStatus = 503;
    const restarted = await mcp!.restart("web", null);
    expect(restarted.state.status).toBe("ready");
    expect(textOf(await mcp!.callTool(folder, "web", "echo", { text: "still" }))).toBe("still");
    expect(restarted.signedIn).toBe(true);
  });

  test("a project approval withdrawn while the browser is open: nothing stored", async () => {
    const { fake } = servers();
    const { folder, project, home, logins } = await setup();
    await writeFile(join(project, ".mcp.json"), JSON.stringify({ mcpServers: { pweb: { type: "http", url: fake.url } } }));
    const listed = (await mcp!.list(folder)).servers.find((s) => s.name === "pweb")!;
    await mcp!.approve(folder, "pweb", listed.configHash!);
    const { url } = await mcp!.login("pweb", folder);
    const { callback } = await browse(url, { follow: false });
    await mcp!.revoke(folder, "pweb");
    expect(await mcp!.oauthCallback(callback.searchParams)).toMatchObject({ ok: false, error: { code: "mcp_needs_approval" } });
    expect(logins.at(-1)).toMatchObject({ ok: false, error: { code: "mcp_needs_approval" } });
    expect(await secretsOf(home)).not.toMatch(/at-|rt-/);
  });

  test("a logout during the code exchange: the exchange's tokens are not kept", async () => {
    const as = startFakeOAuth();
    const fake = startOAuthMcp(as);
    stops.push(() => fake.stop(), () => as.stop());
    const keys = new MemoryKeyStore();
    const oauth = new McpOAuth({ keys, log: () => {} });
    oauth.setRedirectUrl(REDIRECT);
    const results: LoginResult[] = [];
    oauth.subscribe((r) => results.push(r));
    const target = { name: "web", scope: "global" as const, project: null, url: fake.url };
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { url } = await oauth.start(target, { check: () => gate, onSignedIn: async () => {} });
    const { callback } = await browse(url, { follow: false });
    const done = oauth.callback(callback.searchParams);
    await oauth.logout(target);
    release();
    expect(await done).toMatchObject({ ok: false, error: { code: "mcp_oauth_cancelled" } });
    expect([...keys.keys.keys()]).toEqual([]);
    expect(oauth.signedIn(target)).toBe(false);
  });

  test("plain http to a remote authorization server is refused before anything is sent", async () => {
    const as = startFakeOAuth();
    const fake = startOAuthMcp(as, {}, { authorizationServers: ["http://192.0.2.1:9"] });
    stops.push(() => fake.stop(), () => as.stop());
    const { registry } = await setup();
    await registry.add("web", { type: "http", url: fake.url });
    await expect(mcp!.login("web", null)).rejects.toMatchObject({ code: "mcp_oauth_failed", params: { name: "web", reason: "insecure_endpoint" } });
  });

  test("two 401s at once spend the refresh token once", async () => {
    const { as, fake } = servers();
    const { registry, folder } = await setup();
    await registry.add("web", { type: "http", url: fake.url });
    await signIn();
    await until("ready", async () => (await mcp!.list(null)).servers[0]!.state.status === "ready");
    as.access.clear();
    const tokenCalls = as.requests.filter((r) => r === "POST /token").length;
    const [a, b] = await Promise.all([mcp!.callTool(folder, "web", "echo", { text: "a" }), mcp!.callTool(folder, "web", "echo", { text: "b" })]);
    expect([textOf(a), textOf(b)]).toEqual(["a", "b"]);
    expect(as.requests.filter((r) => r === "POST /token").length).toBe(tokenCalls + 1);
    expect((await mcp!.list(null)).servers[0]).toMatchObject({ signedIn: true, state: { status: "ready" } });
  });

  test("a project server with ${VAR} in its URL signs in for the URL it connects to", async () => {
    const { as, fake } = servers();
    const port = new URL(fake.url).port;
    const { folder, project } = await setup({ env: { FAKE_PORT: port } });
    await writeFile(join(project, ".mcp.json"), JSON.stringify({ mcpServers: { pvar: { type: "http", url: "http://127.0.0.1:${FAKE_PORT}/mcp" } } }));
    const listed = (await mcp!.list(folder)).servers.find((s) => s.name === "pvar")!;
    await mcp!.approve(folder, "pvar", listed.configHash!);
    const { url, result } = await signIn("pvar", folder);
    expect(new URL(url).searchParams.get("resource")).toBe(fake.url);
    expect(result.ok).toBe(true);
    expect(textOf(await mcp!.callTool(folder, "pvar", "echo", { text: "v" }))).toBe("v");
    expect((await mcp!.list(folder)).servers.find((s) => s.name === "pvar")).toMatchObject({ signedIn: true });
    // Logout restarts the running instance: it needs a login again.
    expect((await mcp!.logout("pvar", folder)).signedIn).toBe(false);
    expect(as.revoked).toHaveLength(2);
    await expect(mcp!.callTool(folder, "pvar", "echo", { text: "x" })).rejects.toMatchObject({ code: "mcp_unauthorized" });
  });
});

describe("MCP-054 fixes", () => {
  test("an authorization page on plain http to a remote host is refused, no login waits", async () => {
    const { as, fake } = servers();
    as.authorizeEndpoint = "http://192.0.2.1:9/authorize";
    const { registry } = await setup();
    await registry.add("web", { type: "http", url: fake.url });
    await expect(mcp!.login("web", null)).rejects.toMatchObject({ code: "mcp_oauth_failed", params: { name: "web", reason: "insecure_endpoint" } });
    expect(as.requests).not.toContain("GET /authorize");
  });

  test("a new login whose token cannot be stored keeps the old registration and grant", async () => {
    const { as, fake } = servers();
    const { registry, folder, home } = await setup();
    await registry.add("web", { type: "http", url: fake.url });
    expect((await signIn()).result.ok).toBe(true);
    const before = await secretsOf(home);
    // The daemon's port changed: the login registers again; its token is too long for the store.
    mcp!.setOAuthRedirectUrl(`http://127.0.0.1:10${OAUTH_CALLBACK_PATH}`);
    as.accessPad = 5000;
    const { result } = await signIn();
    expect(result).toMatchObject({ ok: false, error: { code: "mcp_oauth_failed", params: { reason: "token_not_storable" } } });
    expect(as.clients.size).toBe(2);
    expect(await secretsOf(home)).toBe(before);
    expect(textOf(await mcp!.callTool(folder, "web", "echo", { text: "still" }))).toBe("still");
  });

  test("a new login whose scope makes the grant too long keeps the old grant", async () => {
    const { as, fake } = servers();
    const { registry, folder, home } = await setup();
    await registry.add("web", { type: "http", url: fake.url });
    expect((await signIn()).result.ok).toBe(true);
    const before = await secretsOf(home);
    mcp!.setOAuthRedirectUrl(`http://127.0.0.1:10${OAUTH_CALLBACK_PATH}`);
    as.tokenScope = "s".repeat(5000);
    const { result } = await signIn();
    expect(result).toMatchObject({ ok: false, error: { code: "mcp_oauth_failed", params: { reason: "token_not_storable" } } });
    expect(await secretsOf(home)).toBe(before);
    expect(textOf(await mcp!.callTool(folder, "web", "echo", { text: "still" }))).toBe("still");
  });

  test("a refused refresh is not handed to the next request; a grant is", async () => {
    let n = 0;
    const http = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => (++n === 1 ? new Response("busy", { status: 503 }) : Response.json({ access_token: `at-${n}`, token_type: "Bearer" })) });
    try {
      const f = new McpOAuth({ keys: new MemoryKeyStore(), log: () => {} }).fetchFor();
      const ask = () => f(`http://127.0.0.1:${http.port}/token`, { method: "POST", body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: "rt" }) });
      expect((await ask()).status).toBe(503);
      expect(await (await ask()).json()).toMatchObject({ access_token: "at-2" });
      expect(await (await ask()).json()).toMatchObject({ access_token: "at-2" });
      expect(n).toBe(2);
    } finally {
      await http.stop(true);
    }
  });

  test("logout deletes the local credentials before the server's revocation answers", async () => {
    const { as, fake } = servers();
    const { registry, home } = await setup();
    await registry.add("web", { type: "http", url: fake.url });
    expect((await signIn()).result.ok).toBe(true);
    expect(await secretsOf(home)).toContain("mcp-oauth/");
    const slow = Promise.withResolvers<void>();
    const original = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).endsWith("/revoke")) await slow.promise;
      return original(url as string, init);
    }) as typeof fetch;
    try {
      const out = mcp!.logout("web", null);
      await until("local keys gone", async () => !(await secretsOf(home)).includes("mcp-oauth/web"));
      slow.resolve();
      await out;
    } finally {
      globalThis.fetch = original;
    }
    expect(as.revoked.length).toBeGreaterThan(0);
  });
});

describe("POLISH-067: the credentials are written whole", () => {
  /** A store whose writes can be cut midway (half the text, then a failure), counting the writes. */
  async function cuttable(home: string) {
    const ctl = { cut: false, writes: 0 };
    const writeText: FileKeyStoreOptions["writeText"] = async (file, text) => {
      ctl.writes++;
      if (!ctl.cut) return void (await file.writeFile(text, "utf8"));
      await file.write(text.slice(0, Math.floor(text.length / 2)));
      throw new Error("disk full");
    };
    const { store } = await FileKeyStore.open(secretsPath(home), { writeText });
    return { store, ctl };
  }

  test("a login's registration and grant are one write; a sign-out is one write", async () => {
    const { fake } = servers();
    const home = join(dir, "home");
    const { store, ctl } = await cuttable(home);
    const oauth = new McpOAuth({ keys: store, log: () => {} });
    oauth.setRedirectUrl(REDIRECT);
    const target = { name: "web", scope: "global" as const, project: null, url: fake.url };
    const { url } = await oauth.start(target, { check: async () => {}, onSignedIn: async () => {} });
    expect(ctl.writes).toBe(0);
    const { callback } = await browse(url, { follow: false });
    expect(await oauth.callback(callback.searchParams)).toEqual({ ok: true });
    expect(ctl.writes).toBe(1);
    const base = credentialsBase(target);
    expect(Object.keys(JSON.parse(await readFile(secretsPath(home), "utf8")).keys).sort()).toEqual([`${base}/access`, `${base}/client`, `${base}/refresh`, `${base}/token`]);
    await oauth.logout(target);
    expect(ctl.writes).toBe(2);
    expect(JSON.parse(await readFile(secretsPath(home), "utf8")).keys).toEqual({});
  });

  test("a new login whose write is cut midway: the old registration and grant stay whole and usable", async () => {
    const { as, fake } = servers();
    const home = join(dir, "home");
    const { store, ctl } = await cuttable(home);
    const oauth = new McpOAuth({ keys: store, log: () => {} });
    oauth.setRedirectUrl(REDIRECT);
    const target = { name: "web", scope: "global" as const, project: null, url: fake.url };
    const login = async () => {
      const { url } = await oauth.start(target, { check: async () => {}, onSignedIn: async () => {} });
      const { callback } = await browse(url, { follow: false });
      return oauth.callback(callback.searchParams);
    };
    expect(await login()).toEqual({ ok: true });
    const before = await readFile(secretsPath(home), "utf8");
    const [oldAccess] = [...as.access];
    const [oldRefresh] = [...as.refresh];
    // A new port: the login registers again (client-2), then its grant's write is cut.
    oauth.setRedirectUrl(`http://127.0.0.1:10${OAUTH_CALLBACK_PATH}`);
    ctl.cut = true;
    expect(await login()).toMatchObject({ ok: false, error: { code: "keychain_failed" } });
    expect(as.clients.size).toBe(2);
    expect(await readFile(secretsPath(home), "utf8")).toBe(before);
    expect((await readdir(home)).filter((f) => f !== "secrets.json")).toEqual([]);
    // A daemon started again reads the old grant whole: no new login is needed.
    const again = new McpOAuth({ keys: (await FileKeyStore.open(secretsPath(home))).store, log: () => {} });
    const base = credentialsBase(target);
    const stored = await again.store.tokens(base);
    expect(stored?.tokens).toMatchObject({ access_token: oldAccess, refresh_token: oldRefresh, token_type: "Bearer" });
    expect((await again.store.client(base))?.client_id).toBe("client-1");
    expect(again.signedIn(target)).toBe(true);
  });
});

