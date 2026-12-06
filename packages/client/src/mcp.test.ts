// DaemonClient's MCP commands and state (MCP-047), against a real daemon and the stdio fake MCP server.
import { afterEach, describe, expect, test } from "bun:test";
import { readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { MemoryKeyStore } from "@code-gremlin/daemon/src/keystore.ts";
import { CONNECTOR_CATALOG, type ConnectorSpec } from "@code-gremlin/daemon/src/mcp/connectors.ts";
import { McpManager } from "@code-gremlin/daemon/src/mcp/manager.ts";
import { McpRegistry } from "@code-gremlin/daemon/src/mcp/registry.ts";
import { FAKE_MCP_STDIO } from "@code-gremlin/daemon/src/testing/fake-mcp.ts";
import { startFakeDevice } from "@code-gremlin/daemon/src/testing/fake-device.ts";
import { browse, startFakeOAuth, startOAuthMcp } from "@code-gremlin/daemon/src/testing/fake-oauth.ts";
import { DaemonClient, mcpStatusKey } from "./client.ts";
import { TEST_TOKEN, makeHome, startDaemon, waitFor, type TestDaemon, type TestHome } from "./testing/daemon.ts";

let home: TestHome | undefined;
let d: TestDaemon | undefined;
let mcp: McpManager | undefined;
const clients: DaemonClient[] = [];
const stops: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const c of clients.splice(0)) c.stop();
  await d?.stop();
  await mcp?.close();
  for (const s of stops.splice(0)) await s();
  await home?.dispose();
  d = home = mcp = undefined;
});

async function connect(catalog?: readonly ConnectorSpec[]) {
  home = await makeHome();
  const keys = new MemoryKeyStore();
  const { registry } = await McpRegistry.load({ path: join(home.home, "config.json"), keys });
  mcp = new McpManager({ registry, fallbackCwd: home.home, instance: { log: () => {} } });
  d = await startDaemon(home, 0, undefined, { mcp: { registry, manager: mcp }, ...(catalog ? { connectorCatalog: catalog } : {}) });
  const c = new DaemonClient({ port: d.port, token: TEST_TOKEN, backoff: { initialMs: 20, maxMs: 200 } });
  clients.push(c);
  c.start();
  await waitFor(c, (s) => s.connection.status === "connected" && s.mcp.loaded, "connected with MCP");
  return { c, keys };
}

describe("MCP in the client", () => {
  test("commands resolve; the global list and statuses follow; secrets stay in the daemon", async () => {
    const { c, keys } = await connect();
    expect(c.getState().mcp).toEqual({ loaded: true, servers: [], status: {}, settings: null, logins: {} });
    const added = await c.addMcpServer("fake", { command: process.execPath, args: [FAKE_MCP_STDIO], secretEnv: { TOKEN: "client-secret" } });
    expect(added).toMatchObject({ name: "fake", secretEnv: ["TOKEN"] });
    expect([...keys.keys.values()]).toEqual(["client-secret"]);
    await waitFor(c, (s) => s.mcp.servers.length === 1, "global list");

    const tools = await c.mcpTools("fake", home!.project);
    expect(tools.tools.map((t) => t.name)).toContain("echo");
    // The daemon keys a folder by its real path (`/var` is `/private/var` on macOS).
    const key = mcpStatusKey("fake", "global", await realpath(home!.project));
    await waitFor(c, (s) => s.mcp.status[key]?.state.status === "ready", "ready status");
    expect((await c.restartMcpServer("fake", home!.project)).state.status).toBe("ready");
    expect((await c.listMcpServers(home!.project)).servers[0]!.state.status).toBe("ready");
    await c.updateMcpServer("fake", { args: [FAKE_MCP_STDIO, "--x"] });
    await c.removeMcpServer("fake");
    await waitFor(c, (s) => s.mcp.servers.length === 0, "removed");
    expect(JSON.stringify(c.getState())).not.toContain("client-secret");
    await expect(c.removeMcpServer("fake")).rejects.toMatchObject({ command: "mcp.remove", error: { code: "unknown_mcp_server", params: { name: "fake" } } });
  });

  test("the servers as JSON (MCP-182): read, check, save; secrets stay placeholders", async () => {
    const { c, keys } = await connect();
    await c.addMcpServer("fake", { command: process.execPath, args: [FAKE_MCP_STDIO], secretEnv: { TOKEN: "client-json-secret" } });
    const doc = await c.mcpJson();
    expect(doc.connectors).toEqual([]);
    expect(doc.text).toContain('"TOKEN": "<secret:fake/TOKEN>"');
    expect(doc.text).not.toContain("client-json-secret");
    const bad = doc.text.replace('"mcpServers": {', '"mcpServers": {\n    "x": { "command": 1 },');
    await expect(c.saveMcpJson(bad, doc.version)).rejects.toMatchObject({ command: "mcp.saveJson", error: { code: "mcp_json_invalid", params: { line: 3, reason: "field", name: "x", field: "command" } } });
    const renamed = doc.text.replace('"fake":', '"renamed":');
    expect(await c.saveMcpJson(renamed, doc.version, true)).toEqual({ added: ["renamed"], changed: [], removed: ["fake"] });
    expect(await c.saveMcpJson(renamed, doc.version)).toEqual({ added: ["renamed"], changed: [], removed: ["fake"] });
    await waitFor(c, (s) => s.mcp.servers.length === 1 && s.mcp.servers[0]!.name === "renamed", "renamed in the list");
    expect([...keys.keys.values()]).toEqual(["client-json-secret"]);
    await expect(c.saveMcpJson(renamed, doc.version)).rejects.toMatchObject({ error: { code: "mcp_json_stale" } });
    expect(JSON.stringify(c.getState())).not.toContain("client-json-secret");
  });

  test("project servers: approve and revoke resolve with the folder's list", async () => {
    const { c } = await connect();
    await writeFile(join(home!.project, ".mcp.json"), JSON.stringify({ mcpServers: { p: { command: process.execPath, args: [FAKE_MCP_STDIO] } } }));
    const list = await c.listMcpServers(home!.project);
    const real = await realpath(home!.project);
    expect(list).toMatchObject({ project: real, root: real, servers: [{ name: "p", approved: false }] });
    await expect(c.approveMcpServer(home!.project, "p", "stale")).rejects.toMatchObject({ error: { code: "mcp_config_changed" } });
    expect((await c.approveMcpServer(home!.project, "p", list.servers[0]!.configHash!)).servers[0]!.approved).toBe(true);
    expect(JSON.parse(await readFile(join(home!.home, "config.json"), "utf8")).mcpApprovals).toBeDefined();
    // The global list in the state holds global servers only.
    expect(c.getState().mcp.servers).toEqual([]);
    expect((await c.revokeMcpServer(home!.project, "p")).servers[0]!.approved).toBe(false);
    c.stop();
    await expect(c.listMcpServers()).rejects.toMatchObject({ command: "mcp.list", error: { code: "not_connected" } });
  });

  test("tool settings: read, change (broadcast to other clients), wrong values refused", async () => {
    const { c } = await connect();
    const other = new DaemonClient({ port: d!.port, token: TEST_TOKEN, backoff: { initialMs: 20, maxMs: 200 } });
    clients.push(other);
    other.start();
    await waitFor(other, (s) => s.connection.status === "connected", "other connected");
    expect(await c.mcpSettings()).toEqual({ mode: "auto", threshold: 20 });
    expect(await c.mcpSettings({ mode: "direct", threshold: 5 })).toEqual({ mode: "direct", threshold: 5 });
    expect(c.getState().mcp.settings).toEqual({ mode: "direct", threshold: 5 });
    await waitFor(other, (s) => s.mcp.settings?.threshold === 5, "broadcast settings");
    expect(JSON.parse(await readFile(join(home!.home, "config.json"), "utf8")).mcpTools).toEqual({ mode: "direct", threshold: 5 });
    await expect(c.mcpSettings({ threshold: 0 })).rejects.toMatchObject({ command: "mcp.settings", error: { code: "mcp_settings_invalid", params: { field: "threshold" } } });
    await expect(c.mcpSettings({ mode: "x" as never })).rejects.toMatchObject({ error: { code: "mcp_settings_invalid", params: { field: "mode" } } });
  });

  test("OAuth login (MCP-049): the URL, the end in the state, logout; no token in the state", async () => {
    const as = startFakeOAuth();
    const fake = startOAuthMcp(as);
    stops.push(() => fake.stop(), () => as.stop());
    const { c, keys } = await connect();
    await c.addMcpServer("web", { type: "http", url: fake.url });
    const start = await c.loginMcpServer("web");
    expect(start).toMatchObject({ name: "web", scope: "global" });
    expect(c.getState().mcp.logins[start.loginId]).toEqual({ loginId: start.loginId, name: "web", scope: "global", project: null, status: "pending" });
    const page = await browse(start.url);
    expect(page.status).toBe(200);
    await waitFor(c, (s) => s.mcp.logins[start.loginId]?.status === "done", "login done");
    await waitFor(c, (s) => s.mcp.servers.some((x) => x.name === "web" && x.signedIn === true), "signed in");
    const tokens = [...as.access, ...as.refresh];
    expect([...keys.keys.values()].some((v) => tokens.includes(v))).toBe(true);
    expect((await c.logoutMcpServer("web")).signedIn).toBe(false);
    for (const t of tokens) expect(JSON.stringify(c.getState())).not.toContain(t);
    await expect(c.loginMcpServer("ghost")).rejects.toMatchObject({ command: "mcp.login", error: { code: "unknown_mcp_server" } });
  });

  test("connectors (LINK-104): list, connect by OAuth, token, disconnect; the state follows, no secret in it", async () => {
    const as = startFakeOAuth();
    const fake = startOAuthMcp(as);
    stops.push(() => fake.stop(), () => as.stop());
    const catalog = CONNECTOR_CATALOG.map((s) => ({ ...s, url: fake.url, oauth: { available: true as const } }));
    const { c } = await connect(catalog);
    const list = await c.listConnectors();
    expect(list.map((x) => [x.id, x.status])).toEqual([["github", "not_connected"], ["linear", "not_connected"]]);
    expect(c.getState().connectors).toEqual({ loaded: true, list });

    const start = await c.connectConnector("linear");
    expect(c.getState().mcp.logins[start.loginId]).toMatchObject({ name: "linear", status: "pending" });
    await browse(start.url);
    await waitFor(c, (s) => s.mcp.logins[start.loginId]?.status === "done", "login done");
    await waitFor(c, (s) => s.connectors.list.some((x) => x.id === "linear" && x.status === "connected" && x.signedInWith === "oauth"), "linear connected");

    as.access.add("ghp_client444");
    expect(await c.setConnectorToken("github", "ghp_client444")).toMatchObject({ status: "connected", signedInWith: "token", hasToken: true });
    await expect(c.setConnectorToken("github", "a b")).rejects.toMatchObject({ command: "connectors.setToken", error: { code: "connector_token_invalid" } });
    expect((await c.disconnectConnector("github")).status).toBe("not_connected");
    await waitFor(c, (s) => s.connectors.list.some((x) => x.id === "github" && x.status === "not_connected"), "github gone");
    expect(JSON.stringify(c.getState())).not.toContain("ghp_client444");
    for (const t of [...as.access, ...as.refresh]) expect(JSON.stringify(c.getState())).not.toContain(t);
  });

  test("connectors (LINK-107): GitHub's device flow gives the code, its page and end; the login ends by itself once approved", async () => {
    const as = startFakeOAuth();
    const fake = startOAuthMcp(as);
    const device = startFakeDevice(as.access);
    stops.push(() => fake.stop(), () => as.stop(), () => device.stop());
    device.script = ["approve"];
    const catalog = CONNECTOR_CATALOG.map((s) => (s.id === "github" ? { ...s, url: fake.url, device: { ...s.device!, codeUrl: device.codeUrl, tokenUrl: device.tokenUrl } } : s));
    const { c } = await connect(catalog);
    expect((await c.listConnectors()).find((x) => x.id === "github")).toMatchObject({ auth: "oauth", signIn: "device" });
    const start = await c.connectConnector("github");
    expect(start).toMatchObject({ id: "github", url: "https://github.com/login/device", device: { userCode: "WDJB-MJHT", verificationUri: "https://github.com/login/device" } });
    expect(start.device!.expiresAt).toBeGreaterThan(Date.now());
    expect(c.getState().mcp.logins[start.loginId]).toMatchObject({ name: "github", status: "pending" });
    await waitFor(c, (s) => s.mcp.logins[start.loginId]?.status === "done", "device login done");
    await waitFor(c, (s) => s.connectors.list.some((x) => x.id === "github" && x.status === "connected" && x.signedInWith === "oauth"), "github connected");
    for (const t of [...as.access, ...device.refresh]) expect(JSON.stringify(c.getState())).not.toContain(t);
  });
});
