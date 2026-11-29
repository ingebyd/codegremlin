// `mcp.*` commands and `mcpStatus` / `mcpServers` events over the wire (MCP-047), wired as `index.ts` wires them.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitOk } from "../git.ts";
import { FileKeyStore, secretsPath } from "../keystore.ts";
import { startServer, type DaemonServer } from "../server.ts";
import { SessionManager } from "../sessions.ts";
import { createFakeLlm } from "../testing/fake-llm.ts";
import { runCli } from "../cli.ts";
import { FAKE_MCP_STDIO } from "../testing/fake-mcp.ts";
import { browse, startFakeOAuth, startOAuthMcp } from "../testing/fake-oauth.ts";
import { TEST_TOKEN, TestClient } from "../testing/ws-client.ts";
import { McpManager } from "./manager.ts";
import { McpRegistry } from "./registry.ts";

let dir: string;
let server: DaemonServer | undefined;
let manager: SessionManager | undefined;
let mcp: McpManager | undefined;
const clients: TestClient[] = [];
const stops: Array<() => Promise<void>> = [];

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "gremlin-mcp-ws-")));
});
afterEach(async () => {
  for (const c of clients.splice(0)) c.close();
  const drained = manager?.shutdown();
  await server?.stop();
  await drained;
  await mcp?.close();
  for (const s of stops.splice(0)) await s();
  server = undefined;
  manager = undefined;
  mcp = undefined;
  await rm(dir, { recursive: true, force: true });
});

async function start() {
  const home = join(dir, "home");
  await mkdir(home, { recursive: true });
  const configPath = join(home, "config.json");
  const { store: keys } = await FileKeyStore.open(secretsPath(home));
  const { registry } = await McpRegistry.load({ path: configPath, keys });
  mcp = new McpManager({ registry, fallbackCwd: home, instance: { restartDelaysMs: [100], listChangedDebounceMs: 0, log: () => {} } });
  manager = new SessionManager({ streamFn: createFakeLlm().streamFn });
  server = startServer({ manager, port: 0, llmUrl: "http://127.0.0.1:1/v1", token: TEST_TOKEN, mcp: { registry, manager: mcp }, probeModels: async () => ({ online: true, models: [] }) });
  const project = join(dir, "project");
  await mkdir(project);
  return { home, configPath, project };
}

async function client(): Promise<TestClient> {
  const c = await TestClient.connect(server!.url);
  clients.push(c);
  c.send({ t: "hello", token: TEST_TOKEN });
  await c.waitFor("init");
  return c;
}

describe("mcp.* over the wire", () => {
  test("add, list, tools, restart, update and remove; every client follows; secret values never on the wire", async () => {
    const { home, configPath, project } = await start();
    const a = await client();
    const b = await client();
    a.send({ t: "mcp.add", reqId: "add", name: "fake", server: { command: process.execPath, args: [FAKE_MCP_STDIO], env: { PLAIN: "1" }, secretEnv: { TOKEN: "very-secret" } } });
    const saved = await a.waitFor("mcpServerSaved", (m) => m.reqId === "add");
    expect(saved.server).toMatchObject({ name: "fake", scope: "global", transport: "stdio", env: { PLAIN: "1" }, secretEnv: ["TOKEN"], state: { status: "idle" } });
    await b.waitFor("mcpServers", (m) => m.reqId === undefined && m.servers.length === 1);

    a.send({ t: "mcp.list", reqId: "l", cwd: project });
    const list = await a.waitFor("mcpServers", (m) => m.reqId === "l");
    expect(list).toMatchObject({ project, root: project, servers: [{ name: "fake", state: { status: "idle" } }] });

    a.send({ t: "mcp.tools", reqId: "t", name: "fake", cwd: project });
    const tools = await a.waitFor("mcpTools", (m) => m.reqId === "t", 10_000);
    expect(tools).toMatchObject({ name: "fake", scope: "global", root: project });
    expect(tools.tools.find((t) => t.name === "echo")?.annotations).toEqual({ readOnlyHint: true, title: "Echo" });
    await b.waitFor("mcpStatus", (m) => m.name === "fake" && m.root === project && m.state.status === "ready");

    a.send({ t: "mcp.restart", reqId: "r", name: "fake", cwd: project });
    const restarted = await a.waitFor("mcpServer", (m) => m.reqId === "r", 10_000);
    expect(restarted).toMatchObject({ root: project, server: { name: "fake", state: { status: "ready", toolCount: 7 } } });

    a.send({ t: "mcp.update", reqId: "u", name: "fake", changes: { secretEnv: { TOKEN: "newer-secret" } } });
    await a.waitFor("mcpServerSaved", (m) => m.reqId === "u");
    await b.waitFor("mcpStatus", (m) => m.name === "fake" && m.root === project && m.state.status === "idle");

    a.send({ t: "mcp.add", reqId: "dup", name: "fake", server: { command: "x" } });
    expect(await a.waitFor("error", (m) => m.reqId === "dup")).toMatchObject({ code: "mcp_server_exists", params: { name: "fake" } });
    a.send({ t: "mcp.add", reqId: "bad", name: "y", server: { type: "http" } });
    expect(await a.waitFor("error", (m) => m.reqId === "bad")).toMatchObject({ code: "mcp_server_invalid", params: { field: "url" } });
    a.send({ t: "mcp.tools", reqId: "ghost", name: "ghost" });
    expect(await a.waitFor("error", (m) => m.reqId === "ghost")).toMatchObject({ code: "unknown_mcp_server", params: { name: "ghost" } });
    a.send({ t: "mcp.list", reqId: "nocwd", cwd: join(dir, "nope") });
    expect(await a.waitFor("error", (m) => m.reqId === "nocwd")).toMatchObject({ code: "cwd_not_found" });

    a.send({ t: "mcp.remove", reqId: "rm", name: "fake" });
    await a.waitFor("mcpServerRemoved", (m) => m.reqId === "rm");
    await b.waitFor("mcpServers", (m) => m.reqId === undefined && m.servers.length === 0);

    for (const c of [a, b]) expect(JSON.stringify(c.received)).not.toMatch(/very-secret|newer-secret/);
    expect(await readFile(configPath, "utf8")).not.toMatch(/very-secret|newer-secret/);
    expect(await readFile(secretsPath(home), "utf8")).not.toMatch(/very-secret|newer-secret/);
  });

  test("a project server: needs_approval, approve with the shown hash, revoke", async () => {
    const { project, configPath } = await start();
    await writeFile(join(project, ".mcp.json"), JSON.stringify({ mcpServers: { local: { command: process.execPath, args: [FAKE_MCP_STDIO], env: { KEY: "file-value" } } } }));
    const a = await client();
    a.send({ t: "mcp.list", reqId: "l", cwd: project });
    const listed = (await a.waitFor("mcpServers", (m) => m.reqId === "l")).servers[0]!;
    expect(listed).toMatchObject({ name: "local", scope: "project", approved: false, env: { KEY: "file-value" }, state: { status: "needs_approval" } });

    a.send({ t: "mcp.tools", reqId: "t0", name: "local", cwd: project });
    expect(await a.waitFor("error", (m) => m.reqId === "t0")).toMatchObject({ code: "mcp_needs_approval", params: { name: "local", project } });
    a.send({ t: "mcp.tools", reqId: "t1", name: "local" });
    expect(await a.waitFor("error", (m) => m.reqId === "t1")).toMatchObject({ code: "unknown_mcp_server" });

    a.send({ t: "mcp.approveProject", reqId: "stale", cwd: project, name: "local", configHash: "0000" });
    expect(await a.waitFor("error", (m) => m.reqId === "stale")).toMatchObject({ code: "mcp_config_changed", params: { name: "local", project } });
    a.send({ t: "mcp.approveProject", reqId: "ok", cwd: project, name: "local", configHash: listed.configHash! });
    const approved = await a.waitFor("mcpServers", (m) => m.reqId === "ok");
    expect(approved.servers[0]).toMatchObject({ approved: true, state: { status: "idle" } });
    expect(JSON.parse(await readFile(configPath, "utf8")).mcpApprovals[project]).toEqual({ local: [listed.configHash] });
    await a.waitFor("mcpStatus", (m) => m.name === "local" && m.scope === "project" && m.state.status === "idle");

    a.send({ t: "mcp.tools", reqId: "t2", name: "local", cwd: project });
    expect((await a.waitFor("mcpTools", (m) => m.reqId === "t2", 10_000)).scope).toBe("project");

    a.send({ t: "mcp.revokeProject", reqId: "rv", cwd: project, name: "local" });
    const revoked = await a.waitFor("mcpServers", (m) => m.reqId === "rv");
    expect(revoked.servers[0]).toMatchObject({ approved: false, state: { status: "needs_approval" } });
    expect(JSON.parse(await readFile(configPath, "utf8")).mcpApprovals).toBeUndefined();
  });

  test("bad commands", async () => {
    await start();
    const a = await client();
    a.send({ t: "mcp.add", reqId: "x", name: "a", server: "nope" });
    expect(await a.waitFor("error", (m) => m.reqId === "x")).toMatchObject({ code: "invalid_message" });
    a.send({ t: "mcp.approveProject", reqId: "y", name: "a" });
    expect(await a.waitFor("error", (m) => m.reqId === "y")).toMatchObject({ code: "invalid_message" });
    a.send({ t: "mcp.list" });
    expect(await a.waitFor("error", (m) => m.reqId === undefined)).toMatchObject({ code: "invalid_message" });
  });
});

describe("OAuth login over the wire (MCP-049)", () => {
  test("mcp.login gives the URL, the browser comes back to the daemon, every client learns the end; tokens never on the wire", async () => {
    const as = startFakeOAuth();
    const fake = startOAuthMcp(as);
    stops.push(() => fake.stop(), () => as.stop());
    const { home, configPath } = await start();
    const a = await client();
    const b = await client();
    a.send({ t: "mcp.add", reqId: "add", name: "web", server: { type: "http", url: fake.url } });
    await a.waitFor("mcpServerSaved", (m) => m.reqId === "add");

    a.send({ t: "mcp.login", reqId: "in", name: "web" });
    const login = await a.waitFor("mcpLogin", (m) => m.reqId === "in", 10_000);
    expect(login).toMatchObject({ name: "web", scope: "global" });
    // The redirect is the daemon's own port on 127.0.0.1.
    expect(new URL(login.url).searchParams.get("redirect_uri")).toBe(`http://127.0.0.1:${server!.port}/mcp/oauth/callback`);
    // Only the asking client gets the URL.
    expect(b.received.some((m) => m.t === "mcpLogin")).toBe(false);

    // A forged state: refused page, nothing ends.
    const forged = new URL(`http://127.0.0.1:${server!.port}/mcp/oauth/callback?code=x&state=nope`);
    const bad = await fetch(forged);
    expect(bad.status).toBe(400);
    expect(await bad.text()).toContain("mcp_oauth_state_invalid");
    // Another host (DNS rebinding) is refused before anything.
    const rebound = await fetch(forged, { headers: { host: "evil.example:80" } });
    expect(rebound.status).toBe(403);

    const page = await browse(login.url);
    expect(page.status).toBe(200);
    expect(page.body).toContain("Signed in");
    const done = await b.waitFor("mcpLoginResult", (m) => m.loginId === login.loginId, 10_000);
    expect(done).toEqual({ t: "mcpLoginResult", loginId: login.loginId, name: "web", scope: "global", project: null, ok: true });
    await b.waitFor("mcpStatus", (m) => m.name === "web" && m.state.status === "ready", 10_000);
    await b.waitFor("mcpServers", (m) => m.reqId === undefined && m.servers.some((x) => x.name === "web" && x.signedIn === true));

    a.send({ t: "mcp.tools", reqId: "t", name: "web" });
    expect((await a.waitFor("mcpTools", (m) => m.reqId === "t", 10_000)).tools.map((t) => t.name)).toContain("echo");

    a.send({ t: "mcp.logout", reqId: "out", name: "web" });
    const out = await a.waitFor("mcpServer", (m) => m.reqId === "out", 10_000);
    expect(out.server).toMatchObject({ name: "web", signedIn: false, state: { status: "needs_auth" } });
    expect(as.revoked.length).toBe(2);

    a.send({ t: "mcp.login", reqId: "stdio", name: "nope" });
    expect(await a.waitFor("error", (m) => m.reqId === "stdio")).toMatchObject({ code: "unknown_mcp_server" });

    const issued = [...as.revoked];
    for (const c of [a, b]) for (const t of issued) expect(JSON.stringify(c.received)).not.toContain(t);
    for (const t of issued) expect(await readFile(configPath, "utf8")).not.toContain(t);
    expect(await readFile(secretsPath(home), "utf8")).not.toContain("mcp-oauth");
  });

  test("the CLI's --mcp-login prints the URL and waits for the browser; --mcp-logout", async () => {
    const as = startFakeOAuth();
    const fake = startOAuthMcp(as);
    stops.push(() => fake.stop(), () => as.stop());
    await start();
    const a = await client();
    a.send({ t: "mcp.add", reqId: "add", name: "web", server: { type: "http", url: fake.url } });
    await a.waitFor("mcpServerSaved", (m) => m.reqId === "add");
    let printed = "";
    let opened: Promise<unknown> | null = null;
    const out = (s: string) => {
      printed += s;
      const m = /^(http:\/\/\S+\/authorize\?\S+)$/m.exec(printed);
      if (m && !opened) opened = browse(m[1]!);
    };
    expect(await runCli({ kind: "mcpLogin", name: "web" }, { url: server!.url, token: TEST_TOKEN, out })).toBe(0);
    await opened;
    expect(printed).toContain("open this URL in a browser to sign in to web:");
    expect(printed).toContain("signed in to web");
    expect(printed).not.toMatch(/at-\d|rt-\d/);

    // Refused in the browser: exit 1 with the code.
    as.decision = "deny";
    printed = "";
    opened = null;
    let errors = "";
    expect(await runCli({ kind: "mcpLogin", name: "web" }, { url: server!.url, token: TEST_TOKEN, out, err: (s) => void (errors += s) })).toBe(1);
    expect(errors).toContain("mcp_oauth_denied");

    printed = "";
    expect(await runCli({ kind: "mcpLogout", name: "web" }, { url: server!.url, token: TEST_TOKEN, out })).toBe(0);
    expect(printed).toContain("signed out of web");
    errors = "";
    expect(await runCli({ kind: "mcpLogin", name: "ghost" }, { url: server!.url, token: TEST_TOKEN, out, err: (s) => void (errors += s) })).toBe(1);
    expect(errors).toContain("unknown_mcp_server");
  });
});

describe("a chip's folders (MCP-055)", () => {
  /** The project as a git repository with a worktree `wt` (Git without the developer's config). */
  async function repoWithWorktree(project: string): Promise<string> {
    const env: Record<string, string> = {
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.invalid",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.invalid",
    };
    const saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
    Object.assign(process.env, env);
    stops.push(async () => {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    });
    await gitOk(project, ["init", "-q", "-b", "main"]);
    await writeFile(join(project, "a.txt"), "a\n");
    await gitOk(project, ["add", "-A"]);
    await gitOk(project, ["commit", "-q", "-m", "init"]);
    const wt = join(dir, "wt");
    await gitOk(project, ["worktree", "add", "-q", "-b", "chip", wt]);
    return wt;
  }

  test("configCwd: the parent's .mcp.json (even uncommitted), the servers in the chip's worktree; list, approve, tools, restart agree", async () => {
    const { project } = await start();
    const wt = await repoWithWorktree(project);
    // The parent's entry, not committed: the chip's worktree has no .mcp.json.
    await writeFile(join(project, ".mcp.json"), JSON.stringify({ mcpServers: { local: { command: process.execPath, args: [FAKE_MCP_STDIO] } } }));
    const a = await client();

    a.send({ t: "mcp.list", reqId: "own", cwd: wt });
    const own = await a.waitFor("mcpServers", (m) => m.reqId === "own");
    expect(own).toMatchObject({ project, root: wt, servers: [] });
    expect(own.configRoot).toBeUndefined();

    a.send({ t: "mcp.list", reqId: "chip", cwd: wt, configCwd: project });
    const chip = await a.waitFor("mcpServers", (m) => m.reqId === "chip");
    expect(chip).toMatchObject({ project, root: wt, configRoot: project, servers: [{ name: "local", scope: "project", approved: false, state: { status: "needs_approval" } }] });

    a.send({ t: "mcp.approveProject", reqId: "ok", cwd: wt, configCwd: project, name: "local", configHash: chip.servers[0]!.configHash! });
    const approved = await a.waitFor("mcpServers", (m) => m.reqId === "ok");
    expect(approved).toMatchObject({ root: wt, configRoot: project, servers: [{ name: "local", approved: true }] });

    a.send({ t: "mcp.tools", reqId: "t", name: "local", cwd: wt, configCwd: project });
    expect(await a.waitFor("mcpTools", (m) => m.reqId === "t", 10_000)).toMatchObject({ name: "local", scope: "project", root: wt });
    // The instance runs in the chip's worktree: its status is keyed by that folder.
    await a.waitFor("mcpStatus", (m) => m.name === "local" && m.root === wt && m.state.status === "ready");
    a.send({ t: "mcp.restart", reqId: "r", name: "local", cwd: wt, configCwd: project });
    expect(await a.waitFor("mcpServer", (m) => m.reqId === "r", 10_000)).toMatchObject({ root: wt, server: { name: "local", state: { status: "ready" } } });
    // Without configCwd the chip's own folder has no such server.
    a.send({ t: "mcp.tools", reqId: "t2", name: "local", cwd: wt });
    expect(await a.waitFor("error", (m) => m.reqId === "t2")).toMatchObject({ code: "unknown_mcp_server" });

    // Another project's folder is not a config folder (as for a session): ignored.
    const other = join(dir, "other");
    await mkdir(other);
    a.send({ t: "mcp.list", reqId: "other", cwd: wt, configCwd: other });
    const ignored = await a.waitFor("mcpServers", (m) => m.reqId === "other");
    expect(ignored).toMatchObject({ root: wt, servers: [] });
    expect(ignored.configRoot).toBeUndefined();
    // A parent folder gone (its worktree deleted): the chip's own, as its session falls back.
    a.send({ t: "mcp.list", reqId: "gone", cwd: wt, configCwd: join(dir, "nope") });
    const gone = await a.waitFor("mcpServers", (m) => m.reqId === "gone");
    expect(gone).toMatchObject({ root: wt, servers: [] });
    expect(gone.configRoot).toBeUndefined();
    a.send({ t: "mcp.list", reqId: "nocwd", cwd: join(dir, "nope"), configCwd: project });
    expect(await a.waitFor("error", (m) => m.reqId === "nocwd")).toMatchObject({ code: "cwd_not_found" });
    a.send({ t: "mcp.list", reqId: "alone", configCwd: project });
    expect(await a.waitFor("error", (m) => m.reqId === "alone")).toMatchObject({ code: "invalid_message" });
  });

  test("an instance started from the worktree's own entry is not reused for the parent's (a restart reads the parent's file)", async () => {
    const { project } = await start();
    const wt = await repoWithWorktree(project);
    const entry = JSON.stringify({ mcpServers: { local: { command: process.execPath, args: [FAKE_MCP_STDIO] } } });
    await writeFile(join(project, ".mcp.json"), entry);
    await writeFile(join(wt, ".mcp.json"), entry);
    const a = await client();
    a.send({ t: "mcp.list", reqId: "l", cwd: wt });
    const list = await a.waitFor("mcpServers", (m) => m.reqId === "l");
    a.send({ t: "mcp.approveProject", reqId: "ok", cwd: wt, name: "local", configHash: list.servers[0]!.configHash! });
    await a.waitFor("mcpServers", (m) => m.reqId === "ok");
    a.send({ t: "mcp.tools", reqId: "t", name: "local", cwd: wt });
    await a.waitFor("mcpTools", (m) => m.reqId === "t", 10_000);
    // Listed for the parent's file, the instance of the worktree's own file is not this server's state.
    a.send({ t: "mcp.list", reqId: "l2", cwd: wt, configCwd: project });
    expect(await a.waitFor("mcpServers", (m) => m.reqId === "l2")).toMatchObject({ servers: [{ name: "local", state: { status: "idle" } }] });
    // The worktree's copy goes; the parent's identical entry is still there and approved.
    await rm(join(wt, ".mcp.json"));
    a.send({ t: "mcp.restart", reqId: "r", name: "local", cwd: wt, configCwd: project });
    expect(await a.waitFor("mcpServer", (m) => m.reqId === "r", 10_000)).toMatchObject({ root: wt, server: { name: "local", state: { status: "ready" } } });
  });
});
