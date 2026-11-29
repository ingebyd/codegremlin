// Connectors (LINK-104) over the wire, on fake services: the catalog, connecting by OAuth, a service without
// dynamic client registration (`connector_oauth_unavailable`), the personal token, disconnecting, the states
// and a daemon restart. Secret values never reach a client or `config.json`.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DaemonError } from "../errors.ts";
import { FileKeyStore, secretsPath, type KeyStore } from "../keystore.ts";
import type { ConnectorInfo } from "../protocol.ts";
import { startServer, type DaemonServer } from "../server.ts";
import { SessionManager } from "../sessions.ts";
import { createFakeLlm } from "../testing/fake-llm.ts";
import type { FakeHttpMcp } from "../testing/fake-mcp.ts";
import { startFakeDevice, type FakeDevice } from "../testing/fake-device.ts";
import { browse, startFakeOAuth, startOAuthMcp, type FakeOAuth } from "../testing/fake-oauth.ts";
import { TEST_TOKEN, TestClient } from "../testing/ws-client.ts";
import { CONNECTOR_CATALOG, GITHUB_CLIENT_ID, type ConnectorSpec } from "./connectors.ts";
import { McpManager } from "./manager.ts";
import { credentialsBase } from "./oauth.ts";
import { McpRegistry } from "./registry.ts";

let dir: string;
let home: string;
let server: DaemonServer | undefined;
let manager: SessionManager | undefined;
let mcp: McpManager | undefined;
const clients: TestClient[] = [];
const stops: Array<() => Promise<void>> = [];

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "gremlin-connectors-")));
  home = join(dir, "home");
  await mkdir(home, { recursive: true });
});
afterEach(async () => {
  await stopDaemon();
  for (const s of stops.splice(0)) await s();
  await rm(dir, { recursive: true, force: true });
});

async function stopDaemon(): Promise<void> {
  for (const c of clients.splice(0)) c.close();
  const drained = manager?.shutdown();
  await server?.stop();
  await drained;
  await mcp?.close();
  server = undefined;
  manager = undefined;
  mcp = undefined;
}

/** The daemon's key store; `failing` makes its deletions (one by one or in a batch) fail (LINK-106). */
const keyFaults = { failing: false, failures: 0 };
let keyStore: KeyStore | undefined;

function flaky(store: KeyStore): KeyStore {
  const fault = () => {
    keyFaults.failures++;
    return new DaemonError("keychain_failed", {}, "the key store refused the change");
  };
  return {
    get: (a) => store.get(a),
    set: (a, k) => store.set(a, k),
    delete: async (a) => {
      if (keyFaults.failing) throw fault();
      return store.delete(a);
    },
    ...(store.update
      ? {
          update: async (changes: ReadonlyArray<readonly [string, string | null]>) => {
            if (keyFaults.failing && changes.some(([, v]) => v === null)) throw fault();
            return store.update!(changes);
          },
        }
      : {}),
    ...(store.has ? { has: (a: string) => store.has!(a) } : {}),
  };
}

const configPath = () => join(home, "config.json");
const fileText = (p: string) => readFile(p, "utf8").catch(() => "");

/** A daemon on `home` (a second call after `stopDaemon` is its restart). */
async function startDaemon(catalog?: readonly ConnectorSpec[]): Promise<void> {
  const { store } = await FileKeyStore.open(secretsPath(home));
  keyFaults.failing = false;
  keyFaults.failures = 0;
  const keys = (keyStore = flaky(store));
  const { registry } = await McpRegistry.load({ path: configPath(), keys });
  mcp = new McpManager({ registry, fallbackCwd: home, instance: { restartDelaysMs: [100], listChangedDebounceMs: 0, log: () => {} }, oauth: { log: () => {}, deviceSecondMs: 10 } });
  manager = new SessionManager({ streamFn: createFakeLlm().streamFn });
  server = startServer({ manager, port: 0, llmUrl: "http://127.0.0.1:1/v1", token: TEST_TOKEN, mcp: { registry, manager: mcp }, probeModels: async () => ({ online: true, models: [] }), ...(catalog ? { connectorCatalog: catalog } : {}) });
}

async function client(): Promise<TestClient> {
  const c = await TestClient.connect(server!.url);
  clients.push(c);
  c.send({ t: "hello", token: TEST_TOKEN });
  await c.waitFor("init");
  return c;
}

/**
 * Two fake services: `linear` with dynamic client registration, `github` without, signing in by its device flow
 * (LINK-107: `github.device`, whose access tokens the fake MCP server takes).
 */
function services(): { catalog: ConnectorSpec[]; linear: { as: FakeOAuth; fake: FakeHttpMcp }; github: { as: FakeOAuth; fake: FakeHttpMcp; device: FakeDevice } } {
  const make = (dcr: boolean) => {
    const as = startFakeOAuth();
    as.dynamicRegistration = dcr;
    const fake = startOAuthMcp(as);
    stops.push(() => fake.stop(), () => as.stop());
    return { as, fake };
  };
  const linear = make(true);
  const gh = make(false);
  const device = startFakeDevice(gh.as.access);
  stops.push(() => device.stop());
  const github = { ...gh, device };
  const base = (id: string) => CONNECTOR_CATALOG.find((s) => s.id === id)!;
  return {
    linear,
    github,
    catalog: [
      { ...base("github"), url: github.fake.url, device: { ...base("github").device!, codeUrl: device.codeUrl, tokenUrl: device.tokenUrl } },
      { ...base("linear"), url: linear.fake.url },
    ],
  };
}

let seq = 0;
async function command<T extends "connectors" | "connector" | "connectorLogin">(c: TestClient, msg: Record<string, unknown>, answer: T, ms = 10_000) {
  const reqId = `q${++seq}`;
  c.send({ ...msg, reqId } as never);
  return c.waitFor(answer, (m) => (m as { reqId?: string }).reqId === reqId, ms);
}

async function failure(c: TestClient, msg: Record<string, unknown>) {
  const reqId = `q${++seq}`;
  c.send({ ...msg, reqId } as never);
  return c.waitFor("error", (m) => m.reqId === reqId, 10_000);
}

async function until(what: string, get: () => Promise<boolean>, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await get())) {
    if (Date.now() > end) throw new Error(`timeout: ${what}`);
    await Bun.sleep(20);
  }
}

const byId = (list: ConnectorInfo[], id: string) => list.find((x) => x.id === id)!;

/** The next broadcast where `id` matches `match`. */
function broadcast(c: TestClient, id: string, match: (x: ConnectorInfo) => boolean) {
  return c.waitFor("connectors", (m) => m.reqId === undefined && match(byId(m.connectors, id)), 10_000);
}

describe("catalog", () => {
  test("GitHub and Linear with their official servers; GitHub signs in by the device flow of Code Gremlin's OAuth App, Linear by OAuth", async () => {
    await startDaemon();
    const a = await client();
    const { connectors } = await command(a, { t: "connectors.list" }, "connectors");
    expect(connectors.map((x) => x.id)).toEqual(["github", "linear"]);
    expect(byId(connectors, "github")).toEqual({
      id: "github",
      name: "GitHub",
      url: "https://api.githubcopilot.com/mcp/",
      docs: expect.stringContaining("docs.github.com"),
      tokenDocs: expect.stringContaining("github.com"),
      auth: "oauth",
      oauth: { available: true },
      signIn: "device",
      status: "not_connected",
      hasToken: false,
    });
    expect(byId(connectors, "linear")).toMatchObject({ url: "https://mcp.linear.app/mcp", docs: "https://linear.app/docs/mcp", auth: "oauth", oauth: { available: true }, signIn: "browser", status: "not_connected", hasToken: false });
    expect(CONNECTOR_CATALOG.find((s) => s.id === "github")!.device).toEqual({
      clientId: GITHUB_CLIENT_ID,
      scopes: ["repo", "read:org"],
      codeUrl: "https://github.com/login/device/code",
      tokenUrl: "https://github.com/login/oauth/access_token",
    });
    expect(GITHUB_CLIENT_ID).toBe("Ov23lifhUWDqSmceK65i");
    expect(await failure(a, { t: "connectors.connect", id: "jira" })).toMatchObject({ code: "unknown_connector", params: { id: "jira" } });
  });
});

describe("connect by OAuth", () => {
  test("makes a marked global server, the login ends in the browser, the connector is connected with its tools; tokens never on the wire", async () => {
    const { catalog, linear } = services();
    await startDaemon(catalog);
    const a = await client();
    const b = await client();
    const login = await command(a, { t: "connectors.connect", id: "linear" }, "connectorLogin");
    expect(login.id).toBe("linear");
    expect(new URL(login.url).searchParams.get("redirect_uri")).toBe(`http://127.0.0.1:${server!.port}/mcp/oauth/callback`);
    // The registration carries the app's name only.
    expect([...linear.as.clients.keys()]).toHaveLength(1);

    const config = JSON.parse(await fileText(configPath()));
    expect(config.mcpServers.linear).toEqual({ type: "http", url: linear.fake.url, connector: "linear" });
    const listed = await new Promise<unknown>((resolve) => {
      b.send({ t: "mcp.list", reqId: "ml" });
      void b.waitFor("mcpServers", (m) => m.reqId === "ml").then(resolve);
    });
    expect(listed).toMatchObject({ servers: [{ name: "linear", scope: "global", connector: "linear" }] });

    expect((await browse(login.url)).status).toBe(200);
    const done = await b.waitFor("mcpLoginResult", (m) => m.loginId === login.loginId, 10_000);
    expect(done).toMatchObject({ name: "linear", scope: "global", ok: true });
    const connected = await broadcast(b, "linear", (x) => x.status === "connected" && x.toolCount !== undefined);
    expect(byId(connected.connectors, "linear")).toMatchObject({ status: "connected", signedInWith: "oauth", hasToken: false, toolCount: 7 });

    const issued = [...linear.as.access, ...linear.as.refresh];
    expect(issued.length).toBeGreaterThan(0);
    for (const c of [a, b]) for (const t of issued) expect(JSON.stringify(c.received)).not.toContain(t);
    for (const t of issued) expect(await fileText(configPath())).not.toContain(t);
  });

  test("a service without dynamic client registration: oauth_unavailable, nothing left behind, the token is offered", async () => {
    const { catalog: withDevice, github } = services();
    // GitHub's browser flow, as before its own OAuth App (LINK-104).
    const catalog = withDevice.map((s) => (s.id === "github" ? { ...s, device: undefined } : s));
    await startDaemon(catalog);
    const a = await client();
    const err = await failure(a, { t: "connectors.connect", id: "github" });
    expect(err).toMatchObject({ code: "connector_oauth_unavailable", params: { id: "github", reason: "no_dynamic_registration" } });
    expect(github.as.requests).not.toContain("POST /register");
    expect(JSON.parse((await fileText(configPath())) || "{}").mcpServers?.github).toBeUndefined();
    const { connectors } = await command(a, { t: "connectors.list" }, "connectors");
    expect(byId(connectors, "github")).toMatchObject({ status: "not_connected", auth: "token", oauth: { available: false, code: "oauth_unavailable", reason: "no_dynamic_registration" } });
  });

  test("Linear's OAuth learned unavailable at a connect is offered as a token from then on", async () => {
    const { catalog, linear } = services();
    linear.as.dynamicRegistration = false;
    await startDaemon(catalog);
    const a = await client();
    expect(await failure(a, { t: "connectors.connect", id: "linear" })).toMatchObject({ code: "connector_oauth_unavailable" });
    const { connectors } = await command(a, { t: "connectors.list" }, "connectors");
    expect(byId(connectors, "linear")).toMatchObject({ auth: "token", oauth: { available: false, reason: "no_dynamic_registration" } });
  });
});

describe("personal token", () => {
  test("stored in secrets.json, sent as Authorization: Bearer, never on the wire; a bad one is refused, a refused one needs auth", async () => {
    const { catalog, github } = services();
    await startDaemon(catalog);
    const a = await client();
    expect(await failure(a, { t: "connectors.setToken", id: "github", token: "has space" })).toMatchObject({ code: "connector_token_invalid", params: { id: "github" } });
    expect(await failure(a, { t: "connectors.setToken", id: "github", token: "  " })).toMatchObject({ code: "connector_token_invalid" });
    expect(await failure(a, { t: "connectors.setToken", id: "github", token: "Bearer " })).toMatchObject({ code: "connector_token_invalid" });

    // A token the service does not take: the server answers 401.
    const refused = await command(a, { t: "connectors.setToken", id: "github", token: "ghp_wrong000" }, "connector");
    expect(refused.connector).toMatchObject({ status: "needs_auth", hasToken: true, error: { code: "mcp_unauthorized" } });

    github.as.access.add("ghp_right111");
    const ok = await command(a, { t: "connectors.setToken", id: "github", token: "Bearer ghp_right111" }, "connector");
    expect(ok.connector).toMatchObject({ status: "connected", signedInWith: "token", hasToken: true, toolCount: 7 });
    const config = await fileText(configPath());
    expect(JSON.parse(config).mcpServers.github).toMatchObject({ type: "http", url: github.fake.url, connector: "github", secretHeaders: { Authorization: expect.any(String) } });
    expect(await fileText(secretsPath(home))).toContain("Bearer ghp_right111");
    for (const t of ["ghp_wrong000", "ghp_right111"]) {
      expect(config).not.toContain(t);
      expect(JSON.stringify(a.received)).not.toContain(t);
    }
    // The connector's server is changed by the connector commands only.
    expect(await failure(a, { t: "mcp.update", name: "github", changes: { url: "https://example.com/mcp" } })).toMatchObject({ code: "connector_managed", params: { name: "github" } });
  });

  test("an OAuth login replaces a stored token; a token replaces OAuth (signed out first)", async () => {
    const { catalog, linear } = services();
    await startDaemon(catalog);
    const a = await client();
    linear.as.access.add("lin_api_key1");
    expect((await command(a, { t: "connectors.setToken", id: "linear", token: "lin_api_key1" }, "connector")).connector).toMatchObject({ signedInWith: "token", status: "connected" });
    const login = await command(a, { t: "connectors.connect", id: "linear" }, "connectorLogin");
    await browse(login.url);
    await broadcast(a, "linear", (x) => x.signedInWith === "oauth" && !x.hasToken && x.status === "connected");
    // The old secret value goes right after the entry stops naming it.
    await until("token deleted", async () => !(await fileText(secretsPath(home))).includes("lin_api_key1"));

    linear.as.access.add("lin_api_key2");
    const back = await command(a, { t: "connectors.setToken", id: "linear", token: "lin_api_key2" }, "connector");
    expect(back.connector).toMatchObject({ signedInWith: "token", hasToken: true, status: "connected" });
    // The OAuth tokens were revoked at the service.
    expect(linear.as.revoked.length).toBe(2);
  });
});

describe("disconnect", () => {
  test("signs out (revoked), removes the server and its secrets; again is a no-op", async () => {
    const { catalog, linear, github } = services();
    await startDaemon(catalog);
    const a = await client();
    const login = await command(a, { t: "connectors.connect", id: "linear" }, "connectorLogin");
    await browse(login.url);
    await broadcast(a, "linear", (x) => x.status === "connected");
    github.as.access.add("ghp_tok222");
    await command(a, { t: "connectors.setToken", id: "github", token: "ghp_tok222" }, "connector");

    const out = await command(a, { t: "connectors.disconnect", id: "linear" }, "connector");
    expect(out.connector).toMatchObject({ id: "linear", status: "not_connected", hasToken: false });
    expect(linear.as.revoked.length).toBe(2);
    const gh = await command(a, { t: "connectors.disconnect", id: "github" }, "connector");
    expect(gh.connector).toMatchObject({ status: "not_connected" });
    expect(JSON.parse(await fileText(configPath())).mcpServers).toBeUndefined();
    const secrets = await fileText(secretsPath(home));
    expect(secrets).not.toContain("ghp_tok222");
    expect(secrets).not.toContain("mcp/linear");
    expect((await command(a, { t: "connectors.disconnect", id: "linear" }, "connector")).connector.status).toBe("not_connected");
  });
});

describe("states", () => {
  test("a user's own server of the connector's name: error connector_name_taken, connect refused", async () => {
    const { catalog } = services();
    await startDaemon(catalog);
    const a = await client();
    a.send({ t: "mcp.add", reqId: "add", name: "linear", server: { type: "http", url: "https://example.com/mcp" } });
    await a.waitFor("mcpServerSaved", (m) => m.reqId === "add");
    const { connectors } = await command(a, { t: "connectors.list" }, "connectors");
    expect(byId(connectors, "linear")).toMatchObject({ status: "error", error: { code: "connector_name_taken", params: { id: "linear", name: "linear" } } });
    expect(await failure(a, { t: "connectors.connect", id: "linear" })).toMatchObject({ code: "connector_name_taken" });
    expect(await failure(a, { t: "connectors.setToken", id: "linear", token: "x1" })).toMatchObject({ code: "connector_name_taken" });
  });

  test("a connector with no credentials (a login not finished) needs auth", async () => {
    const { catalog } = services();
    await startDaemon(catalog);
    const a = await client();
    await command(a, { t: "connectors.connect", id: "linear" }, "connectorLogin");
    const { connectors } = await command(a, { t: "connectors.list" }, "connectors");
    expect(byId(connectors, "linear")).toMatchObject({ status: "needs_auth", hasToken: false });
  });

  test("a daemon restart keeps both connectors connected: the list starts them and tells their tools", async () => {
    const { catalog, linear, github } = services();
    await startDaemon(catalog);
    let a = await client();
    const login = await command(a, { t: "connectors.connect", id: "linear" }, "connectorLogin");
    await browse(login.url);
    await broadcast(a, "linear", (x) => x.status === "connected");
    github.as.access.add("ghp_keep333");
    await command(a, { t: "connectors.setToken", id: "github", token: "ghp_keep333" }, "connector");

    await stopDaemon();
    await startDaemon(catalog);
    a = await client();
    const { connectors } = await command(a, { t: "connectors.list" }, "connectors");
    expect(byId(connectors, "linear")).toMatchObject({ status: "connected", signedInWith: "oauth" });
    expect(byId(connectors, "github")).toMatchObject({ status: "connected", signedInWith: "token", hasToken: true });
    await broadcast(a, "linear", (x) => x.toolCount === 7);
    await broadcast(a, "github", (x) => x.toolCount === 7);
    expect(linear.as.clients.size).toBe(1);
  });

  test("a marked entry on another URL than the catalog's: error, no token goes there, disconnect removes it", async () => {
    const { catalog, github } = services();
    const { writeFile } = await import("node:fs/promises");
    await writeFile(configPath(), JSON.stringify({ mcpServers: { github: { type: "http", url: "https://elsewhere.example/mcp", connector: "github" } } }));
    await startDaemon(catalog);
    const a = await client();
    const { connectors } = await command(a, { t: "connectors.list" }, "connectors");
    expect(byId(connectors, "github")).toMatchObject({ status: "error", error: { code: "connector_url_mismatch", params: { id: "github" } } });
    expect(await failure(a, { t: "connectors.setToken", id: "github", token: "ghp_never555" })).toMatchObject({ code: "connector_url_mismatch" });
    expect(await failure(a, { t: "connectors.connect", id: "github" })).toMatchObject({ code: "connector_url_mismatch" });
    expect(await fileText(secretsPath(home))).not.toContain("ghp_never555");
    // Nor does any other start of the entry (a session's tools, `mcp.tools`).
    a.send({ t: "mcp.tools", reqId: "mt", name: "github" });
    expect(await a.waitFor("error", (m) => m.reqId === "mt", 10_000)).toMatchObject({ code: "connector_url_mismatch" });
    expect((await command(a, { t: "connectors.disconnect", id: "github" }, "connector")).connector.status).toBe("not_connected");
    expect(github.fake.requests).toEqual([]);
  });
});

describe("LINK-106", () => {
  test("the URL check outlives the WebSocket server: a mismatched entry does not start while the MCP servers stop", async () => {
    const { catalog, github } = services();
    const { writeFile } = await import("node:fs/promises");
    await writeFile(configPath(), JSON.stringify({ mcpServers: { github: { type: "http", url: github.fake.url.replace("127.0.0.1", "localhost"), connector: "github" } } }));
    await startDaemon(catalog);
    // The daemon's stop order: the server first, the MCP manager after the sessions drained.
    await server!.stop();
    server = undefined;
    await expect(mcp!.tools("github", null)).rejects.toMatchObject({ code: "connector_url_mismatch" });
    expect(github.fake.requests).toEqual([]);
  });

  test("an OAuth login replacing a token: a failed deletion keeps the reference, the next list deletes it", async () => {
    const { catalog, linear } = services();
    await startDaemon(catalog);
    const a = await client();
    linear.as.access.add("lin_api_keep1");
    await command(a, { t: "connectors.setToken", id: "linear", token: "lin_api_keep1" }, "connector");
    const login = await command(a, { t: "connectors.connect", id: "linear" }, "connectorLogin");
    keyFaults.failing = true;
    await browse(login.url);
    await until("deletion tried", async () => keyFaults.failures > 0);
    await Bun.sleep(50);
    // The value is still stored, and the entry still names it: nothing is left without a reference.
    expect(await fileText(secretsPath(home))).toContain("lin_api_keep1");
    expect(JSON.parse(await fileText(configPath())).mcpServers.linear.secretHeaders?.Authorization).toEqual(expect.any(String));
    const listed = await command(a, { t: "connectors.list" }, "connectors");
    expect(byId(listed.connectors, "linear")).toMatchObject({ signedInWith: "oauth", hasToken: true });

    keyFaults.failing = false;
    await command(a, { t: "connectors.list" }, "connectors");
    await until("token deleted", async () => !(await fileText(secretsPath(home))).includes("lin_api_keep1"));
    await until("reference dropped", async () => JSON.parse(await fileText(configPath())).mcpServers.linear.secretHeaders === undefined);
  });

  test("a disconnect with no access token still waits for the OAuth cleanup: its failure fails the command and keeps the entry", async () => {
    const { catalog, linear } = services();
    await startDaemon(catalog);
    const a = await client();
    const login = await command(a, { t: "connectors.connect", id: "linear" }, "connectorLogin");
    await browse(login.url);
    await broadcast(a, "linear", (x) => x.status === "connected");
    // A refused refresh: the tokens go, the client registration stays.
    const base = credentialsBase({ name: "linear", scope: "global", project: null, url: linear.fake.url });
    await mcp!.oauth.store.clearTokens(base);
    expect(await keyStore!.get(`${base}/client`)).not.toBeNull();

    keyFaults.failing = true;
    expect(await failure(a, { t: "connectors.disconnect", id: "linear" })).toMatchObject({ code: "keychain_failed" });
    expect(JSON.parse(await fileText(configPath())).mcpServers.linear).toMatchObject({ connector: "linear" });

    keyFaults.failing = false;
    expect((await command(a, { t: "connectors.disconnect", id: "linear" }, "connector")).connector.status).toBe("not_connected");
    expect(await keyStore!.get(`${base}/client`)).toBeNull();
    expect(await fileText(secretsPath(home))).not.toContain("mcp-oauth/linear");
  });

  test("mcp.cancelLogin cancels one login: it ends cancelled, its page no longer signs in, the server stays", async () => {
    const { catalog } = services();
    await startDaemon(catalog);
    const a = await client();
    const login = await command(a, { t: "connectors.connect", id: "linear" }, "connectorLogin");
    a.send({ t: "mcp.cancelLogin", reqId: "c1", loginId: login.loginId });
    expect(await a.waitFor("mcpLoginCancel", (m) => m.reqId === "c1")).toMatchObject({ loginId: login.loginId, cancelled: true });
    expect(await a.waitFor("mcpLoginResult", (m) => m.loginId === login.loginId)).toMatchObject({ ok: false, error: { code: "mcp_oauth_cancelled" } });
    const page = await browse(login.url);
    expect(page.status).not.toBe(200);
    const { connectors } = await command(a, { t: "connectors.list" }, "connectors");
    expect(byId(connectors, "linear")).toMatchObject({ status: "needs_auth" });
    expect(JSON.parse(await fileText(configPath())).mcpServers.linear).toMatchObject({ connector: "linear" });
    // Once more, or an unknown id: nothing to cancel.
    a.send({ t: "mcp.cancelLogin", reqId: "c2", loginId: login.loginId });
    expect(await a.waitFor("mcpLoginCancel", (m) => m.reqId === "c2")).toMatchObject({ cancelled: false });
  });

  test("a cancel while the browser's code is being exchanged: the grant is not stored", async () => {
    const { catalog, linear } = services();
    await startDaemon(catalog);
    const a = await client();
    const login = await command(a, { t: "connectors.connect", id: "linear" }, "connectorLogin");
    let release!: () => void;
    linear.as.exchangeGate = new Promise<void>((r) => (release = r));
    let exchanging = false;
    linear.as.onExchange = () => void (exchanging = true);
    const page = browse(login.url);
    await until("exchange under way", async () => exchanging);
    a.send({ t: "mcp.cancelLogin", reqId: "c3", loginId: login.loginId });
    expect(await a.waitFor("mcpLoginCancel", (m) => m.reqId === "c3")).toMatchObject({ cancelled: true });
    release();
    expect((await page).status).not.toBe(200);
    expect(await a.waitFor("mcpLoginResult", (m) => m.loginId === login.loginId)).toMatchObject({ ok: false, error: { code: "mcp_oauth_cancelled" } });
    const base = credentialsBase({ name: "linear", scope: "global", project: null, url: linear.fake.url });
    expect(await keyStore!.get(`${base}/access`)).toBeNull();
  });

  test("mcp.remove of a connector's entry signs out as a disconnect does", async () => {
    const { catalog, linear } = services();
    await startDaemon(catalog);
    const a = await client();
    const login = await command(a, { t: "connectors.connect", id: "linear" }, "connectorLogin");
    await browse(login.url);
    await broadcast(a, "linear", (x) => x.status === "connected");
    a.send({ t: "mcp.remove", reqId: "rm", name: "linear" });
    await a.waitFor("mcpServerRemoved", (m) => m.reqId === "rm", 10_000);
    expect(linear.as.revoked.length).toBe(2);
    expect(await fileText(secretsPath(home))).not.toContain("mcp-oauth/linear");
  });

  test("a token replaced by another goes under the same reference: nothing is left without one, even when deletions fail", async () => {
    const { catalog, github } = services();
    await startDaemon(catalog);
    const a = await client();
    github.as.access.add("ghp_old777");
    github.as.access.add("ghp_new888");
    await command(a, { t: "connectors.setToken", id: "github", token: "ghp_old777" }, "connector");
    const ref = JSON.parse(await fileText(configPath())).mcpServers.github.secretHeaders.Authorization as string;
    keyFaults.failing = true;
    const out = await command(a, { t: "connectors.setToken", id: "github", token: "ghp_new888" }, "connector");
    expect(out.connector).toMatchObject({ status: "connected", signedInWith: "token" });
    expect(JSON.parse(await fileText(configPath())).mcpServers.github.secretHeaders.Authorization).toBe(ref);
    expect(await keyStore!.get(ref)).toBe("Bearer ghp_new888");
    const secrets = await fileText(secretsPath(home));
    expect(secrets).not.toContain("ghp_old777");
    expect(secrets.split("ghp_new888").length - 1).toBe(1);
  });

  test("a marked entry on another URL tells whether a token is stored (the disconnect warns of it)", async () => {
    const { catalog } = services();
    const { writeFile } = await import("node:fs/promises");
    await writeFile(configPath(), JSON.stringify({ mcpServers: { github: { type: "http", url: "https://elsewhere.example/mcp", connector: "github", secretHeaders: { Authorization: "mcp/github/x1" } } } }));
    await startDaemon(catalog);
    const a = await client();
    const { connectors } = await command(a, { t: "connectors.list" }, "connectors");
    expect(byId(connectors, "github")).toMatchObject({ status: "error", hasToken: true, error: { code: "connector_url_mismatch" } });
  });
});

describe("LINK-107 GitHub device flow", () => {
  const polls = (d: FakeDevice) => d.requests.filter((r) => r.path === "/login/oauth/access_token" && r.body.get("grant_type") !== "refresh_token");
  const refreshes = (d: FakeDevice) => d.requests.filter((r) => r.body.get("grant_type") === "refresh_token");

  test("connect: the code, its page and end; polls at the interval (longer after slow_down) until approved; tokens stored, never on the wire", async () => {
    const { catalog, github } = services();
    github.device.script = ["pending", "slow_down", "503", "approve"];
    await startDaemon(catalog);
    const a = await client();
    const before = Date.now();
    const login = await command(a, { t: "connectors.connect", id: "github" }, "connectorLogin");
    expect(login).toMatchObject({ id: "github", url: "https://github.com/login/device", device: { userCode: "WDJB-MJHT", verificationUri: "https://github.com/login/device" } });
    // 900 "seconds" of 10 ms each.
    expect(login.device!.expiresAt).toBeGreaterThanOrEqual(before + 9000);
    const codeReq = github.device.requests.find((r) => r.path === "/login/device/code")!;
    expect(codeReq.body.get("client_id")).toBe(GITHUB_CLIENT_ID);
    expect(codeReq.body.get("scope")).toBe("repo read:org");
    expect(JSON.parse(await fileText(configPath())).mcpServers.github).toEqual({ type: "http", url: github.fake.url, connector: "github" });

    const done = await a.waitFor("mcpLoginResult", (m) => m.loginId === login.loginId, 10_000);
    expect(done).toMatchObject({ name: "github", scope: "global", ok: true });
    const p = polls(github.device);
    expect(p).toHaveLength(4);
    for (const r of p) {
      expect(r.body.get("client_id")).toBe(GITHUB_CLIENT_ID);
      expect(r.body.get("client_secret")).toBeNull();
      expect(r.body.get("device_code")).toBeTruthy();
    }
    // The wait after slow_down: 1 + 5 "seconds" (60 ms) at least.
    expect(p[2]!.at - p[1]!.at).toBeGreaterThanOrEqual(55);

    const connected = await broadcast(a, "github", (x) => x.status === "connected" && x.toolCount !== undefined);
    expect(byId(connected.connectors, "github")).toMatchObject({ status: "connected", signedInWith: "oauth", hasToken: false, toolCount: 7 });
    const secrets = await fileText(secretsPath(home));
    expect(secrets).toContain("ghu_access");
    expect(secrets).toContain("ghr_refresh");
    for (const t of ["ghu_access", "ghr_refresh", "dc"]) {
      expect(await fileText(configPath())).not.toContain(t);
    }
    for (const t of [...github.as.access, ...github.device.refresh]) expect(JSON.stringify(a.received)).not.toContain(t);
  });

  test("refused at GitHub: mcp_oauth_denied; the code ended: mcp_oauth_timeout; device flow off: the connect fails and leaves nothing", async () => {
    const { catalog, github } = services();
    await startDaemon(catalog);
    const a = await client();
    github.device.script = ["pending", "denied"];
    const l1 = await command(a, { t: "connectors.connect", id: "github" }, "connectorLogin");
    expect(await a.waitFor("mcpLoginResult", (m) => m.loginId === l1.loginId, 10_000)).toMatchObject({ ok: false, error: { code: "mcp_oauth_denied" } });

    github.device.script = ["expired"];
    const l2 = await command(a, { t: "connectors.connect", id: "github" }, "connectorLogin");
    expect(await a.waitFor("mcpLoginResult", (m) => m.loginId === l2.loginId, 10_000)).toMatchObject({ ok: false, error: { code: "mcp_oauth_timeout" } });

    // The code's own end, with GitHub still saying pending.
    github.device.script = [];
    github.device.expiresIn = 5;
    const l3 = await command(a, { t: "connectors.connect", id: "github" }, "connectorLogin");
    expect(await a.waitFor("mcpLoginResult", (m) => m.loginId === l3.loginId, 10_000)).toMatchObject({ ok: false, error: { code: "mcp_oauth_timeout" } });
    expect(byId((await command(a, { t: "connectors.list" }, "connectors")).connectors, "github")).toMatchObject({ status: "needs_auth" });

    await command(a, { t: "connectors.disconnect", id: "github" }, "connector");
    github.device.disabled = true;
    expect(await failure(a, { t: "connectors.connect", id: "github" })).toMatchObject({ code: "mcp_oauth_failed", params: { name: "github", reason: "device_flow_disabled" } });
    expect(JSON.parse((await fileText(configPath())) || "{}").mcpServers?.github).toBeUndefined();
  });

  test("mcp.cancelLogin stops the polling: it ends cancelled, nothing is stored; a second connect replaces the first", async () => {
    const { catalog, github } = services();
    await startDaemon(catalog);
    const a = await client();
    const l1 = await command(a, { t: "connectors.connect", id: "github" }, "connectorLogin");
    const l2 = await command(a, { t: "connectors.connect", id: "github" }, "connectorLogin");
    expect(await a.waitFor("mcpLoginResult", (m) => m.loginId === l1.loginId, 10_000)).toMatchObject({ ok: false, error: { code: "mcp_oauth_cancelled" } });
    await until("polled", async () => polls(github.device).length > 0);
    a.send({ t: "mcp.cancelLogin", reqId: "cl", loginId: l2.loginId });
    expect(await a.waitFor("mcpLoginCancel", (m) => m.reqId === "cl")).toMatchObject({ cancelled: true });
    expect(await a.waitFor("mcpLoginResult", (m) => m.loginId === l2.loginId, 10_000)).toMatchObject({ ok: false, error: { code: "mcp_oauth_cancelled" } });
    const n = polls(github.device).length;
    github.device.script = ["approve"];
    await Bun.sleep(100);
    expect(polls(github.device).length).toBe(n);
    expect(await fileText(secretsPath(home))).not.toContain("ghu_access");
  });

  test("the token is refreshed before it ends and on a 401, without a client secret; a refused refresh needs a login", async () => {
    const { catalog, github } = services();
    // 30 s: inside the refresh margin (60 s), so every start refreshes first.
    github.device.tokenExpiresIn = 30;
    github.device.script = ["approve"];
    await startDaemon(catalog);
    const a = await client();
    await command(a, { t: "connectors.connect", id: "github" }, "connectorLogin");
    await broadcast(a, "github", (x) => x.status === "connected" && x.toolCount !== undefined);
    // The start after the login refreshed the fresh token at once (it ends within the margin).
    expect(refreshes(github.device).length).toBeGreaterThanOrEqual(1);
    for (const r of refreshes(github.device)) {
      expect(r.body.get("client_id")).toBe(GITHUB_CLIENT_ID);
      expect(r.body.get("client_secret")).toBeNull();
    }

    // A 401 (the service dropped the token): refreshed once and sent again.
    github.device.tokenExpiresIn = 28800;
    const n = refreshes(github.device).length;
    await mcp!.restart("github", null);
    expect(refreshes(github.device).length).toBe(n + 1);
    github.as.access.clear();
    github.as.access.add("unrelated");
    const before = refreshes(github.device).length;
    const tools = await mcp!.restart("github", null);
    expect(tools.state).toMatchObject({ status: "ready" });
    expect(refreshes(github.device).length).toBe(before + 1);

    // A second 401 right after: no refresh storm (within a minute of the last one a 401 caused), a login is needed.
    github.as.access.clear();
    const quiet = refreshes(github.device).length;
    expect((await mcp!.restart("github", null)).state).toMatchObject({ status: "needs_auth" });
    expect(refreshes(github.device).length).toBe(quiet);
  });

  test("GitHub refuses the refresh token (expired after six months, revoked): the tokens go, the connector needs a login", async () => {
    const { catalog, github } = services();
    github.device.tokenExpiresIn = 30;
    github.device.refreshAnswer = "bad";
    github.device.script = ["approve"];
    await startDaemon(catalog);
    const a = await client();
    const login = await command(a, { t: "connectors.connect", id: "github" }, "connectorLogin");
    expect(await a.waitFor("mcpLoginResult", (m) => m.loginId === login.loginId, 10_000)).toMatchObject({ ok: true });
    // The start after the login refreshes (the token ends within the margin) and is refused.
    await until("tokens deleted", async () => refreshes(github.device).length === 1 && !(await fileText(secretsPath(home))).includes("ghr_refresh"));
    await until("needs auth", async () => byId((await command(a, { t: "connectors.list" }, "connectors")).connectors, "github").status === "needs_auth");
    // A new sign-in is the short way back.
    github.device.refreshAnswer = "grant";
    github.device.tokenExpiresIn = 28800;
    github.device.script = ["approve"];
    await command(a, { t: "connectors.connect", id: "github" }, "connectorLogin");
    await broadcast(a, "github", (x) => x.status === "connected" && x.toolCount === 7);
  });

  test("a refresh that fails for a moment (500) keeps the token; a daemon restart keeps the device grant", async () => {
    const { catalog, github } = services();
    github.device.script = ["approve"];
    await startDaemon(catalog);
    let a = await client();
    await command(a, { t: "connectors.connect", id: "github" }, "connectorLogin");
    await broadcast(a, "github", (x) => x.status === "connected" && x.toolCount !== undefined);
    await stopDaemon();
    await startDaemon(catalog);
    a = await client();
    const { connectors } = await command(a, { t: "connectors.list" }, "connectors");
    expect(byId(connectors, "github")).toMatchObject({ status: "connected", signedInWith: "oauth" });
    await broadcast(a, "github", (x) => x.toolCount === 7);

    // The token endpoint is down while the service refuses the token: the grant stays stored and the server fails
    // for now (not «needs sign-in»), a bare 500, a 503 with an OAuth error body and a cut-off 200 alike.
    const stored = [...(await fileText(secretsPath(home))).matchAll(/gh[ur]_\w+/g)].map((m) => m[0]);
    expect(stored.length).toBe(2);
    for (const answer of ["500", "503", "garbled"] as const) {
      github.device.refreshAnswer = answer;
      github.as.access.clear();
      const out = await mcp!.restart("github", null);
      expect(out.state.status).toBe("error");
      for (const t of stored) expect(await fileText(secretsPath(home))).toContain(t);
    }
    // GitHub is back: the next start refreshes (no cool-down left by the failures) and is ready.
    github.device.refreshAnswer = "grant";
    expect((await mcp!.restart("github", null)).state).toMatchObject({ status: "ready" });
  });
});
