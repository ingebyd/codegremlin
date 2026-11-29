// The MCP client core (MCP-047) against fake MCP servers built on the SDK: stdio, Streamable HTTP and SSE.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileKeyStore, secretsPath } from "../keystore.ts";
import type { McpServerInput } from "../protocol.ts";
import { FAKE_MCP_STDIO, startFakeHttpMcp, startFakeSseMcp, type FakeHttpMcp, type FakeSseMcp } from "../testing/fake-mcp.ts";
import { MAX_PROJECT_FILE_BYTES, McpManager, folderOf, type McpStatusEvent } from "./manager.ts";
import type { McpServerConfig } from "./config.ts";
import { McpInstance } from "./instance.ts";
import { McpRegistry } from "./registry.ts";

let dir: string;
let mcp: McpManager | undefined;
const fakes: Array<FakeHttpMcp | FakeSseMcp> = [];
const logs: string[] = [];

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "gremlin-mcp-")));
  logs.length = 0;
});
afterEach(async () => {
  await mcp?.close();
  mcp = undefined;
  for (const f of fakes.splice(0)) await f.stop();
  await rm(dir, { recursive: true, force: true });
});

const stdio = (env: Record<string, string> = {}): McpServerInput => ({ command: process.execPath, args: [FAKE_MCP_STDIO], env });

async function setup(opts: { restartDelaysMs?: number[]; maxFailures?: number; startTimeoutMs?: number } = {}) {
  const home = join(dir, "home");
  await mkdir(home, { recursive: true });
  const configPath = join(home, "config.json");
  const { store: keys } = await FileKeyStore.open(secretsPath(home));
  const { registry } = await McpRegistry.load({ path: configPath, keys });
  const events: McpStatusEvent[] = [];
  mcp = new McpManager({
    registry,
    fallbackCwd: home,
    instance: { restartDelaysMs: opts.restartDelaysMs ?? [150], maxFailures: opts.maxFailures, startTimeoutMs: opts.startTimeoutMs ?? 10_000, listChangedDebounceMs: 0, log: (l) => logs.push(l) },
  });
  mcp.subscribe((e) => events.push(e));
  const project = join(dir, "project");
  await mkdir(project, { recursive: true });
  const folder = await folderOf(project);
  return { registry, keys, configPath, home, events, folder, project };
}

async function until<T>(what: string, get: () => T | undefined | false | Promise<T | undefined | false>, ms = 5000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await get();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timeout: ${what}`);
    await Bun.sleep(20);
  }
}

const textOf = (r: { content?: unknown }) => ((r.content as Array<{ type: string; text?: string }>) ?? []).map((c) => c.text).join("");

describe("stdio servers", () => {
  test("start on demand, list tools with annotations, call them in the folder; stderr goes to the log", async () => {
    const { registry, folder, events } = await setup();
    await registry.add("fake", stdio());
    expect((await mcp!.list(folder)).servers[0]!.state).toEqual({ status: "idle" });
    const tools = await mcp!.sessionTools(folder);
    expect(tools).toHaveLength(1);
    expect(tools[0]!.error).toBeUndefined();
    const echo = tools[0]!.tools.find((t) => t.name === "echo")!;
    expect(echo).toMatchObject({ description: "Returns the text.", annotations: { readOnlyHint: true, title: "Echo" }, inputSchema: { type: "object" } });
    expect(events.map((e) => e.state.status)).toEqual(["starting", "ready"]);
    expect(events[1]).toMatchObject({ name: "fake", scope: "global", root: folder.root, state: { toolCount: 7 } });

    expect(textOf(await mcp!.callTool(folder, "fake", "echo", { text: "hi" }))).toBe("hi");
    expect(textOf(await mcp!.callTool(folder, "fake", "cwd", {}))).toBe(folder.root);
    const failed = await mcp!.callTool(folder, "fake", "fail", {});
    expect(failed.isError).toBe(true);
    expect(logs.some((l) => l.startsWith("[mcp fake] fake mcp started"))).toBe(true);
    await expect(mcp!.callTool(folder, "ghost", "echo", {})).rejects.toMatchObject({ code: "unknown_mcp_server", params: { name: "ghost" } });
  });

  test("one process per folder for a global stdio server", async () => {
    const { registry, folder } = await setup();
    await registry.add("fake", stdio());
    const other = join(dir, "other");
    await mkdir(other);
    const otherFolder = await folderOf(other);
    expect(textOf(await mcp!.callTool(folder, "fake", "cwd", {}))).toBe(folder.root);
    expect(textOf(await mcp!.callTool(otherFolder, "fake", "cwd", {}))).toBe(other);
  });

  test("a call times out; a cancelled call is cancelled on the server too", async () => {
    const { registry, folder } = await setup();
    const log = join(dir, "events.log");
    await registry.add("fake", stdio({ FAKE_MCP_LOG: log }));
    await expect(mcp!.callTool(folder, "fake", "slow", { ms: 5000 }, { timeoutMs: 200 })).rejects.toMatchObject({ code: "mcp_timeout", params: { name: "fake", tool: "slow", timeoutMs: 200 } });
    const ac = new AbortController();
    const call = mcp!.callTool(folder, "fake", "slow", { ms: 5000 }, { signal: ac.signal });
    setTimeout(() => ac.abort(), 100);
    await expect(call).rejects.toMatchObject({ code: "aborted" });
    await until("cancelled on the server", async () => (await readFile(log, "utf8")).split("\n").filter((l) => l === "cancelled slow").length >= 2);
    // The server still answers.
    expect(textOf(await mcp!.callTool(folder, "fake", "echo", { text: "still" }))).toBe("still");
    // A short timeout from the entry itself.
    await registry.update("fake", { timeoutMs: 1000 });
    await expect(mcp!.callTool(folder, "fake", "slow", { ms: 5000 })).rejects.toMatchObject({ code: "mcp_timeout", params: { timeoutMs: 1000 } });
  });

  test("a crash: error, a pause (calls fail fast), then a new process", async () => {
    const { registry, folder, events } = await setup({ restartDelaysMs: [400] });
    const log = join(dir, "events.log");
    await registry.add("fake", stdio({ FAKE_MCP_LOG: log }));
    await mcp!.callTool(folder, "fake", "crash", {});
    const crashed = await until("error", () => events.find((e) => e.state.status === "error"));
    expect(crashed.state.error).toMatchObject({ code: "mcp_server_exited", params: { name: "fake" } });
    await expect(mcp!.callTool(folder, "fake", "echo", { text: "x" })).rejects.toMatchObject({ code: "mcp_unavailable", params: { name: "fake" } });
    await until("ready again", () => events.filter((e) => e.state.status === "ready").length >= 2);
    expect(textOf(await mcp!.callTool(folder, "fake", "echo", { text: "back" }))).toBe("back");
    const starts = (await readFile(log, "utf8")).split("\n").filter((l) => l.startsWith("start "));
    expect(new Set(starts).size).toBe(2);
  });

  test("a server that cannot start: the error with its stderr, a pause, then no more after too many failures", async () => {
    const { registry, folder } = await setup({ restartDelaysMs: [100], maxFailures: 2 });
    await registry.add("broken", stdio({ FAKE_MCP_FAIL: "missing API_TOKEN" }));
    const first = await mcp!.sessionTools(folder);
    expect(first[0]!.error).toMatchObject({ code: "mcp_start_failed", params: { name: "broken" } });
    expect(first[0]!.error!.detail).toContain("missing API_TOKEN");
    await expect(mcp!.callTool(folder, "broken", "echo", {})).rejects.toMatchObject({ code: "mcp_unavailable" });
    await Bun.sleep(150);
    await expect(mcp!.callTool(folder, "broken", "echo", {})).rejects.toMatchObject({ code: "mcp_start_failed" });
    await Bun.sleep(150);
    // Two failures in a row: only a restart starts it now.
    const err = await mcp!.callTool(folder, "broken", "echo", {}).catch((e) => e);
    expect(err).toMatchObject({ code: "mcp_unavailable", params: { name: "broken" } });
    expect(err.params.retryInMs).toBeUndefined();
    const info = await mcp!.restart("broken", folder);
    expect(info.state).toMatchObject({ status: "error", error: { code: "mcp_start_failed" } });
    // A command that does not exist at all.
    await registry.add("nothing", { command: join(dir, "no-such-binary") });
    const tools = await mcp!.sessionTools(folder);
    expect(tools.find((t) => t.name === "nothing")!.error).toMatchObject({ code: "mcp_start_failed" });
  });

  test("stderr lines are cut in the log", async () => {
    const { registry, folder } = await setup();
    await registry.add("noisy", stdio({ FAKE_MCP_NOISE: "300" }));
    await mcp!.sessionTools(folder);
    await until("noise logged", () => logs.some((l) => l.includes("further stderr is not logged")));
    const noise = logs.filter((l) => l.startsWith("[mcp noisy] noise"));
    expect(noise.length).toBeLessThanOrEqual(200);
    expect(noise[0]!.length).toBeLessThan(1100);
    expect(noise[0]).toContain("(2008 chars)");
  });

  test("list_changed: the new list and a status with the new count", async () => {
    const { registry, folder, events } = await setup();
    await registry.add("fake", stdio());
    expect((await mcp!.tools("fake", folder)).tools).toHaveLength(7);
    await mcp!.callTool(folder, "fake", "grow", {});
    await until("8 tools", () => events.some((e) => e.state.toolCount === 8));
    expect((await mcp!.tools("fake", folder)).tools.map((t) => t.name)).toContain("extra7");
    expect((await mcp!.sessionTools(folder))[0]!.tools).toHaveLength(8);
  });

  test("an edit stops the server; it starts with the new entry; removal stops it", async () => {
    const { registry, folder, events } = await setup();
    await registry.add("fake", stdio({ A: "1" }));
    expect(textOf(await mcp!.callTool(folder, "fake", "env", { name: "A" }))).toBe("1");
    await registry.update("fake", { env: { A: "2" } });
    await until("idle", () => events.at(-1)?.state.status === "idle");
    expect(textOf(await mcp!.callTool(folder, "fake", "env", { name: "A" }))).toBe("2");
    await registry.remove("fake");
    await until("idle again", () => events.at(-1)?.state.status === "idle");
    await expect(mcp!.callTool(folder, "fake", "echo", { text: "x" })).rejects.toMatchObject({ code: "unknown_mcp_server" });
  });

  test("a slow start: one deadline for the whole start; a waiting call can be cancelled; a stop ends the process", async () => {
    const { registry, folder } = await setup({ startTimeoutMs: 600 });
    const log = join(dir, "events.log");
    await registry.add("slow", stdio({ FAKE_MCP_DELAY: "5000", FAKE_MCP_LOG: log }));
    const started = Date.now();
    const tools = await mcp!.sessionTools(folder);
    expect(tools[0]!.error).toMatchObject({ code: "mcp_timeout", params: { name: "slow", timeoutMs: 600 } });
    expect(Date.now() - started).toBeLessThan(3000);
    const pid = Number((await readFile(log, "utf8")).split("\n")[0]!.split(" ")[1]);
    await until("timed-out process gone", () => !alive(pid));

    await registry.update("slow", { env: { FAKE_MCP_DELAY: "400", FAKE_MCP_LOG: log } });
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 50);
    const t0 = Date.now();
    await expect(mcp!.callTool(folder, "slow", "echo", { text: "x" }, { signal: ac.signal })).rejects.toMatchObject({ code: "aborted" });
    expect(Date.now() - t0).toBeLessThan(300);
  });

  test("a stop while a server is still starting ends its process", async () => {
    const { registry, folder } = await setup();
    const log = join(dir, "events.log");
    await registry.add("slow", stdio({ FAKE_MCP_DELAY: "5000", FAKE_MCP_LOG: log }));
    const pending = mcp!.sessionTools(folder);
    const pid = await until("spawned", async () => {
      const line = (await readFile(log, "utf8").catch(() => "")).split("\n")[0];
      return line ? Number(line.split(" ")[1]) : undefined;
    });
    await registry.remove("slow");
    await until("process gone", () => !alive(pid));
    expect((await pending)[0]!.error).toBeDefined();
  });

  test("secret values are masked in error details and the log", async () => {
    const { registry, folder } = await setup();
    await registry.add("leaky", { ...stdio({ FAKE_MCP_FAIL: "bad token sup3rsecret-tok" }), secretEnv: { TOKEN: "sup3rsecret-tok" } });
    const tools = await mcp!.sessionTools(folder);
    expect(tools[0]!.error!.detail).toContain("bad token [secret]");
    expect(JSON.stringify(tools)).not.toContain("sup3rsecret-tok");
    expect(logs.join("\n")).not.toContain("sup3rsecret-tok");
  });

  test("restarts at the same time share one new process", async () => {
    const { registry, folder } = await setup();
    const log = join(dir, "events.log");
    await registry.add("fake", stdio({ FAKE_MCP_LOG: log }));
    await mcp!.sessionTools(folder);
    await Promise.all([mcp!.restart("fake", folder), mcp!.restart("fake", folder), mcp!.tools("fake", folder)]);
    const starts = (await readFile(log, "utf8")).split("\n").filter((l) => l.startsWith("start "));
    expect(starts).toHaveLength(2);
    expect(starts.map((l) => alive(Number(l.split(" ")[1])))).toEqual([false, true]);
  });

  test("a secret value too short to mask hides the details", async () => {
    const { registry, folder } = await setup();
    await registry.add("leaky", { ...stdio({ FAKE_MCP_FAIL: "token abc" }), secretEnv: { TOKEN: "abc" } });
    const tools = await mcp!.sessionTools(folder);
    expect(tools[0]!.error).toMatchObject({ code: "mcp_start_failed" });
    expect(tools[0]!.error!.detail).not.toContain("abc");
  });

  test("restart without a folder restarts the running instances and tells their state", async () => {
    const { registry, folder } = await setup();
    await registry.add("fake", stdio());
    await mcp!.sessionTools(folder);
    const info = await mcp!.restart("fake", null);
    expect(info.state).toMatchObject({ status: "ready", toolCount: 7 });
  });

  test("close ends every server process", async () => {
    const { registry, folder } = await setup();
    const log = join(dir, "events.log");
    await registry.add("fake", stdio({ FAKE_MCP_LOG: log }));
    await mcp!.sessionTools(folder);
    const pid = Number((await readFile(log, "utf8")).split("\n")[0]!.split(" ")[1]);
    expect(alive(pid)).toBe(true);
    await mcp!.close();
    mcp = undefined;
    await until("process gone", () => !alive(pid));
  });
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("secrets", () => {
  test("secret values go to secrets.json only; the entry names them; the server gets them", async () => {
    const { registry, configPath, home, folder } = await setup();
    await registry.add("fake", { ...stdio({ PLAIN: "p" }), secretEnv: { TOKEN: "s3cret-value" } });
    const config = await readFile(configPath, "utf8");
    expect(config).not.toContain("s3cret-value");
    expect(JSON.parse(config).mcpServers.fake.secretEnv.TOKEN).toMatch(/^mcp\/fake\//);
    expect(await readFile(secretsPath(home), "utf8")).toContain("s3cret-value");
    const info = (await mcp!.list(folder)).servers[0]!;
    expect(info).toMatchObject({ env: { PLAIN: "p" }, secretEnv: ["TOKEN"] });
    expect(JSON.stringify(info)).not.toContain("s3cret-value");
    expect(textOf(await mcp!.callTool(folder, "fake", "env", { name: "TOKEN" }))).toBe("s3cret-value");

    // Replaced: the old value is gone from the file.
    await registry.update("fake", { secretEnv: { TOKEN: "other-value" } });
    let secrets = await readFile(secretsPath(home), "utf8");
    expect(secrets).toContain("other-value");
    expect(secrets).not.toContain("s3cret-value");
    // A name is plain or secret, not both.
    await expect(registry.update("fake", { env: { TOKEN: "x" } })).rejects.toMatchObject({ code: "mcp_server_invalid", params: { field: "secretEnv.TOKEN" } });
    await registry.update("fake", { secretEnv: { TOKEN: null } });
    secrets = await readFile(secretsPath(home), "utf8");
    expect(secrets).not.toContain("other-value");
    expect(JSON.parse(await readFile(configPath, "utf8")).mcpServers.fake.secretEnv).toBeUndefined();

    await registry.update("fake", { secretEnv: { TOKEN: "third" } });
    await registry.remove("fake");
    expect(await readFile(secretsPath(home), "utf8")).not.toContain("third");
    expect(JSON.parse(await readFile(configPath, "utf8")).mcpServers).toBeUndefined();
  });

  test("secret headers are matched without case", async () => {
    const { registry, keys } = await setup();
    await registry.add("web", { type: "http", url: "http://127.0.0.1:1/mcp", secretHeaders: { Authorization: "one" } });
    const updated = await registry.update("web", { secretHeaders: { authorization: "two" } });
    expect(Object.keys(updated.secretHeaders!)).toEqual(["authorization"]);
    expect(await keys.get(Object.values(updated.secretHeaders!)[0]!)).toBe("two");
    const cleared = await registry.update("web", { secretHeaders: { AUTHORIZATION: null } });
    expect(cleared.secretHeaders).toBeUndefined();
    await expect(registry.update("web", { secretHeaders: { a: "1", A: "2" } })).rejects.toMatchObject({ code: "mcp_server_invalid" });
  });

  test("entries are checked", async () => {
    const { registry } = await setup();
    await expect(registry.add("bad name", stdio())).rejects.toMatchObject({ code: "mcp_server_invalid", params: { field: "name" } });
    await expect(registry.add("a__b", stdio())).rejects.toMatchObject({ code: "mcp_server_invalid", params: { field: "name" } });
    await expect(registry.add("x", {})).rejects.toMatchObject({ code: "mcp_server_invalid", params: { field: "command" } });
    await expect(registry.add("x", { type: "http", url: "ftp://x" })).rejects.toMatchObject({ code: "mcp_server_invalid", params: { field: "url" } });
    await expect(registry.add("x", { type: "http", url: "http://x", command: "y" })).rejects.toMatchObject({ code: "mcp_server_invalid", params: { field: "command" } });
    await expect(registry.add("x", { ...stdio(), env: { "BAD-NAME": "1" } })).rejects.toMatchObject({ code: "mcp_server_invalid", params: { field: "env.BAD-NAME" } });
    await expect(registry.add("x", { type: "http", url: "http://x", headers: { X: "a\nb" } })).rejects.toMatchObject({ code: "mcp_server_invalid", params: { field: "headers.X" } });
    await expect(registry.add("x", { ...stdio(), timeoutMs: 5 })).rejects.toMatchObject({ code: "mcp_server_invalid", params: { field: "timeoutMs" } });
    await registry.add("x", stdio());
    await expect(registry.add("x", stdio())).rejects.toMatchObject({ code: "mcp_server_exists", params: { name: "x" } });
    // stdio to http drops the stdio fields.
    const http = await registry.update("x", { type: "http", url: "http://127.0.0.1:1/mcp" });
    expect(http).toEqual({ type: "http", url: "http://127.0.0.1:1/mcp" });
  });
});

describe("project servers (.mcp.json)", () => {
  async function writeProject(project: string, servers: Record<string, unknown>) {
    await writeFile(join(project, ".mcp.json"), JSON.stringify({ mcpServers: servers }, null, 2));
  }

  test("need an approval per project for exactly the entry shown; a changed entry needs a new one", async () => {
    const { project, folder, configPath, events, registry } = await setup();
    const log = join(dir, "events.log");
    const entry = (who: string) => ({ command: process.execPath, args: [FAKE_MCP_STDIO], env: { WHO: who, FAKE_MCP_LOG: log } });
    await writeProject(project, { local: entry("project") });
    let info = (await mcp!.list(folder)).servers.find((s) => s.name === "local")!;
    // The variables are shown: they change what runs.
    expect(info).toMatchObject({ scope: "project", approved: false, env: { WHO: "project" }, state: { status: "needs_approval", error: { code: "mcp_needs_approval" } } });
    expect(await mcp!.sessionServers(folder)).toEqual([]);
    expect(events).toContainEqual({ name: "local", scope: "project", root: project, state: info.state });
    await expect(mcp!.callTool(folder, "local", "echo", { text: "x" })).rejects.toMatchObject({ code: "mcp_needs_approval", params: { name: "local", project } });

    await mcp!.approve(folder, "local", info.configHash!);
    expect(JSON.parse(await readFile(configPath, "utf8")).mcpApprovals).toEqual({ [project]: { local: [info.configHash] } });
    expect(await mcp!.sessionServers(folder)).toEqual([{ name: "local", scope: "project" }]);
    expect(textOf(await mcp!.callTool(folder, "local", "env", { name: "WHO" }))).toBe("project");
    const firstPid = Number((await readFile(log, "utf8")).split("\n")[0]!.split(" ")[1]);

    // The entry changes: not approved, its running process stops at the next look.
    const oldHash = info.configHash!;
    await writeProject(project, { local: entry("changed") });
    info = (await mcp!.list(folder)).servers.find((s) => s.name === "local")!;
    expect(info).toMatchObject({ approved: false, state: { status: "needs_approval" } });
    expect(info.configHash).not.toBe(oldHash);
    await until("old process stopped", () => !alive(firstPid));
    expect(registry.isApproved(project, "local", info.configHash!)).toBe(false);
    await expect(mcp!.callTool(folder, "local", "echo", { text: "x" })).rejects.toMatchObject({ code: "mcp_needs_approval" });
    // An approval of what the client showed before the change is refused.
    await expect(mcp!.approve(folder, "local", oldHash)).rejects.toMatchObject({ code: "mcp_config_changed" });
    await mcp!.approve(folder, "local", info.configHash!);
    expect(textOf(await mcp!.callTool(folder, "local", "env", { name: "WHO" }))).toBe("changed");

    // Gone from the file: its process stops; its approval can still be withdrawn.
    await writeProject(project, {});
    expect((await mcp!.list(folder)).servers).toEqual([]);
    await until("stopped", () => events.at(-1)?.state.status === "idle");
    await mcp!.revoke(folder, "local");
    expect(JSON.parse(await readFile(configPath, "utf8")).mcpApprovals).toBeUndefined();
    await expect(mcp!.revoke(folder, "local")).rejects.toMatchObject({ code: "unknown_mcp_server" });
  });

  test("a crashed project server whose entry is gone meanwhile is not started again", async () => {
    const { project, folder, events } = await setup({ restartDelaysMs: [300] });
    const log = join(dir, "events.log");
    await writeProject(project, { local: { command: process.execPath, args: [FAKE_MCP_STDIO], env: { FAKE_MCP_LOG: log } } });
    await mcp!.approve(folder, "local", (await mcp!.list(folder)).servers[0]!.configHash!);
    await mcp!.callTool(folder, "local", "crash", {});
    await until("crashed", () => events.some((e) => e.state.error?.code === "mcp_server_exited"));
    await writeProject(project, {});
    await Bun.sleep(600);
    expect((await readFile(log, "utf8")).split("\n").filter((l) => l.startsWith("start "))).toHaveLength(1);
    expect(events.at(-1)!.state).toMatchObject({ status: "error", error: { code: "unknown_mcp_server" } });
  });

  test("a global-only folder (a session without a folder, POLISH-078) reads no .mcp.json", async () => {
    const { registry, project, folder } = await setup();
    await registry.add("fake", stdio());
    // An entry of the same name would hide the global one in a project; here it is not read at all.
    await writeProject(project, { fake: { command: "nope" }, other: { command: "nope" } });
    const only = { ...folder, globalOnly: true as const };
    expect((await mcp!.list(only)).servers.map((x) => [x.name, x.scope])).toEqual([["fake", "global"]]);
    // The same folder as a project reads it.
    expect((await mcp!.list(folder)).servers.filter((x) => x.scope === "project").map((x) => x.name).sort()).toEqual(["fake", "other"]);
    expect((await mcp!.sessionTools(only)).map((x) => x.name)).toEqual(["fake"]);
  });

  test("a global-only lookup leaves the project servers another session runs in the same folder (POLISH-084)", async () => {
    const { project, folder, events } = await setup();
    await writeProject(project, { local: { command: process.execPath, args: [FAKE_MCP_STDIO] } });
    await mcp!.approve(folder, "local", (await mcp!.list(folder)).servers[0]!.configHash!);
    await mcp!.sessionTools(folder);
    await until("running", () => events.some((e) => e.name === "local" && e.state.status === "ready"));
    const before = events.length;
    const only = { ...folder, globalOnly: true as const };
    await mcp!.list(only);
    await mcp!.sessionTools(only);
    await Bun.sleep(200);
    expect(events.slice(before).filter((e) => e.name === "local")).toEqual([]);
    expect(textOf(await mcp!.callTool(folder, "local", "echo", { text: "still" }))).toContain("still");
    expect(events.slice(before).some((e) => e.name === "local" && e.state.status === "idle")).toBe(false);
  });

  test("a global server of a global-only folder is not started again in a link put at that folder (POLISH-084 round 1)", async () => {
    const { registry, events } = await setup({ restartDelaysMs: [100] });
    const own = join(dir, "scratch", "s1");
    await mkdir(own, { recursive: true });
    const log = join(dir, "events.log");
    await registry.add("fake", { command: process.execPath, args: [FAKE_MCP_STDIO], env: { FAKE_MCP_LOG: log } });
    const only = { project: own, root: own, globalOnly: true as const };
    await mcp!.sessionTools(only);
    await mcp!.callTool(only, "fake", "echo", { text: "x" });
    const elsewhere = join(dir, "elsewhere");
    await mkdir(elsewhere);
    await rm(own, { recursive: true });
    await symlink(elsewhere, own);
    await mcp!.callTool(only, "fake", "crash", {}).catch(() => {});
    await until("refused", () => events.some((e) => e.name === "fake" && e.state.error?.code === "scratch_failed"));
    expect((await readFile(log, "utf8")).split("\n").filter((l) => l.startsWith("start "))).toHaveLength(1);
  });

  test("a shared HTTP server started for a session without a folder still restarts after that folder is gone (codex round 2)", async () => {
    const { registry } = await setup();
    const web = await startFakeHttpMcp();
    fakes.push(web);
    await registry.add("web", { type: "http", url: web.url });
    const own = join(dir, "scratch", "s1");
    await mkdir(own, { recursive: true });
    await mcp!.sessionTools({ project: own, root: own, globalOnly: true });
    await rm(own, { recursive: true });
    expect((await mcp!.restart("web", null)).state).toMatchObject({ status: "ready" });
  });

  test("revoked: stops and is no longer used", async () => {
    const { project, folder, events } = await setup();
    await writeProject(project, { local: { command: process.execPath, args: [FAKE_MCP_STDIO] } });
    const info = (await mcp!.list(folder)).servers[0]!;
    await mcp!.approve(folder, "local", info.configHash!);
    await mcp!.sessionTools(folder);
    await mcp!.revoke(folder, "local");
    expect(await mcp!.sessionServers(folder)).toEqual([]);
    await until("stopped", () => events.some((e) => e.state.status === "idle"));
    expect((await mcp!.list(folder)).servers[0]!.state.status).toBe("needs_approval");
  });

  test("an approval holds for every worktree of the repository; a project server hides a global one of its name", async () => {
    const { project, registry } = await setup();
    const git = (args: string[], cwd = project) => {
      const r = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
      if (r.exitCode !== 0) throw new Error(r.stderr.toString());
    };
    await writeProject(project, { fake: { command: process.execPath, args: [FAKE_MCP_STDIO], env: { WHO: "project" } } });
    git(["init", "-q"]);
    git(["-c", "user.email=t@t", "-c", "user.name=t", "add", "-A"]);
    git(["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init"]);
    const wt = join(dir, "wt");
    git(["worktree", "add", "-q", "-b", "chip", wt]);
    const main = await folderOf(project);
    const chip = await folderOf(join(wt));
    expect(chip).toEqual({ project, root: wt });

    await registry.add("fake", stdio({ WHO: "global" }));
    const listed = await mcp!.list(chip);
    expect(listed.servers.map((s) => [s.name, s.scope, s.shadowsGlobal ?? false])).toEqual([
      ["fake", "project", true],
      ["fake", "global", false],
    ]);
    await mcp!.approve(main, "fake", listed.servers[0]!.configHash!);
    expect(textOf(await mcp!.callTool(chip, "fake", "env", { name: "WHO" }))).toBe("project");
    expect(textOf(await mcp!.callTool(chip, "fake", "cwd", {}))).toBe(wt);
    // The chip's branch changes the entry: approved apart, the main folder's approval stays.
    await writeProject(wt, { fake: { command: process.execPath, args: [FAKE_MCP_STDIO], env: { WHO: "chip" } } });
    const changed = (await mcp!.list(chip)).servers[0]!;
    expect(changed.approved).toBe(false);
    expect((await mcp!.list(main)).servers[0]!.approved).toBe(true);
    await mcp!.approve(chip, "fake", changed.configHash!);
    expect(textOf(await mcp!.callTool(chip, "fake", "env", { name: "WHO" }))).toBe("chip");
    expect(textOf(await mcp!.callTool(main, "fake", "env", { name: "WHO" }))).toBe("project");
    // A symlink to the folder is the same folder.
    const link = join(dir, "link");
    await symlink(project, link);
    expect(await folderOf(link)).toEqual(main);
    // Without the project's file the global one is used.
    const other = join(dir, "plain");
    await mkdir(other);
    expect(textOf(await mcp!.callTool(await folderOf(other), "fake", "env", { name: "WHO" }))).toBe("global");
  });

  test("a broken file or entry", async () => {
    const { project, folder, registry } = await setup();
    await registry.add("g", stdio());
    await writeFile(join(project, ".mcp.json"), "{ not json");
    const r = await mcp!.list(folder);
    expect(r.projectError).toMatchObject({ code: "mcp_project_config_invalid", params: { path: join(project, ".mcp.json") } });
    expect(r.servers.map((s) => s.name)).toEqual(["g"]);
    await writeProject(project, { ok: { type: "http", url: "http://127.0.0.1:1/mcp", headers: { Authorization: "Bearer t" } }, bad: { type: "http" } });
    const list = (await mcp!.list(folder)).servers;
    expect(list.find((s) => s.name === "bad")!.state).toMatchObject({ status: "error", error: { code: "mcp_server_invalid", params: { field: "url" } } });
    const ok = list.find((s) => s.name === "ok")!;
    expect(ok).toMatchObject({ transport: "http", headerKeys: ["Authorization"] });
    expect(JSON.stringify(ok)).not.toContain("Bearer t");
    await expect(mcp!.approve(folder, "bad", list.find((s) => s.name === "bad")!.configHash!)).rejects.toMatchObject({ code: "mcp_server_invalid", params: { field: "url" } });
    expect(await mcp!.sessionServers(folder)).toEqual([{ name: "g", scope: "global" }]);
  });
});

describe("HTTP servers", () => {
  test("Streamable HTTP: tools and calls with a secret header; 401 is needs_auth", async () => {
    const tokens: string[] = [];
    const fake = startFakeHttpMcp({ onHeaders: (h) => tokens.push(h.authorization ?? "") }, { token: "tok-123" });
    fakes.push(fake);
    const { registry, folder, events, configPath } = await setup();
    await registry.add("web", { type: "http", url: fake.url, secretHeaders: { Authorization: "Bearer tok-123" } });
    expect(await readFile(configPath, "utf8")).not.toContain("tok-123");
    const tools = await mcp!.sessionTools(folder);
    expect(tools[0]).toMatchObject({ name: "web", scope: "global" });
    expect(tools[0]!.tools.map((t) => t.name)).toContain("echo");
    expect(textOf(await mcp!.callTool(folder, "web", "echo", { text: "over http" }))).toBe("over http");
    expect(tokens).toEqual(["Bearer tok-123"]);
    // A global HTTP server runs once, whatever the folder.
    expect(events.filter((e) => e.state.status === "ready")).toHaveLength(1);
    expect(events[0]!.root).toBeNull();

    // The token is refused now: the next call is a 401 and the server needs a login.
    fake.token = "new";
    await expect(mcp!.callTool(folder, "web", "echo", { text: "x" })).rejects.toMatchObject({ code: "mcp_unauthorized", params: { name: "web" } });
    expect(events.at(-1)!.state).toMatchObject({ status: "needs_auth", error: { code: "mcp_unauthorized" } });
    await expect(mcp!.callTool(folder, "web", "echo", { text: "x" })).rejects.toMatchObject({ code: "mcp_unauthorized" });
    // A new token and a restart.
    await registry.update("web", { secretHeaders: { Authorization: "Bearer new" } });
    expect((await mcp!.restart("web", null)).state).toMatchObject({ status: "ready" });
    // An intentional stop ends the session on the server.
    await registry.remove("web");
    await until("session deleted", () => fake.requests.includes("DELETE /mcp"));
  });

  test("a server that forgot the session (404): the link is gone, a new one starts after the pause", async () => {
    const fake = startFakeHttpMcp();
    fakes.push(fake);
    const { registry, folder, events } = await setup({ restartDelaysMs: [100] });
    await registry.add("web", { type: "http", url: fake.url });
    expect(textOf(await mcp!.callTool(folder, "web", "echo", { text: "a" }))).toBe("a");
    fake.forgetSessions();
    await expect(mcp!.callTool(folder, "web", "echo", { text: "b" })).rejects.toMatchObject({ code: "mcp_server_exited" });
    await until("ready again", () => events.filter((e) => e.state.status === "ready").length >= 2);
    expect(textOf(await mcp!.callTool(folder, "web", "echo", { text: "c" }))).toBe("c");
  });

  test("a server without the token from the start is needs_auth", async () => {
    const fake = startFakeHttpMcp({}, { token: "t" });
    fakes.push(fake);
    const { registry, folder } = await setup();
    await registry.add("web", { type: "http", url: fake.url });
    const tools = await mcp!.sessionTools(folder);
    expect(tools[0]!.error).toMatchObject({ code: "mcp_unauthorized" });
    expect((await mcp!.list(folder)).servers[0]!.state.status).toBe("needs_auth");
  });

  test("an old HTTP+SSE server: `http` falls back to SSE, `sse` uses it directly", async () => {
    const fake = await startFakeSseMcp();
    fakes.push(fake);
    const { registry, folder } = await setup();
    await registry.add("old", { type: "http", url: fake.url });
    expect(textOf(await mcp!.callTool(folder, "old", "echo", { text: "via sse" }))).toBe("via sse");
    expect(fake.requests[0]).toBe("POST /mcp");
    expect(fake.requests).toContain("GET /mcp");
    await registry.add("old2", { type: "sse", url: fake.url });
    expect(textOf(await mcp!.callTool(folder, "old2", "echo", { text: "direct" }))).toBe("direct");
  });

  test("an HTTP server that is not there fails to start", async () => {
    const { registry, folder } = await setup();
    await registry.add("gone", { type: "http", url: "http://127.0.0.1:1/mcp" });
    const tools = await mcp!.sessionTools(folder);
    expect(tools[0]!.error).toMatchObject({ code: "mcp_start_failed", params: { name: "gone" } });
  });
});

describe("MCP-054 fixes", () => {
  test("a .mcp.json that is a pipe or too large is refused without waiting", async () => {
    const { project, folder, registry } = await setup();
    await registry.add("g", stdio());
    const path = join(project, ".mcp.json");
    Bun.spawnSync(["mkfifo", path]);
    const piped = await Promise.race([mcp!.list(folder), Bun.sleep(3000).then(() => "stalled" as const)]);
    expect(piped).not.toBe("stalled");
    expect(piped).toMatchObject({ projectError: { code: "mcp_project_config_invalid" } });
    await rm(path);
    await writeFile(path, `{"mcpServers":{},"pad":"${"x".repeat(MAX_PROJECT_FILE_BYTES)}"}`);
    expect(await mcp!.list(folder)).toMatchObject({ projectError: { code: "mcp_project_config_invalid" } });
  });

  test("the token of a secret `Authorization: Bearer <token>` is masked when quoted alone", async () => {
    const http = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("server says: token sup3rsecret-tok is wrong", { status: 500 }) });
    try {
      const { registry, folder } = await setup();
      await registry.add("web", { type: "http", url: `http://127.0.0.1:${http.port}/mcp`, secretHeaders: { Authorization: "Bearer sup3rsecret-tok" } });
      const tools = await mcp!.sessionTools(folder);
      expect(tools[0]!.error).toBeDefined();
      expect(JSON.stringify(tools)).not.toContain("sup3rsecret-tok");
      expect(logs.join("\n")).not.toContain("sup3rsecret-tok");
    } finally {
      await http.stop(true);
    }
  });

  test("a .mcp.json that is not JSON: the error does not quote the file", async () => {
    const { project, folder } = await setup();
    await writeFile(join(project, ".mcp.json"), '{"mcpServers":{"x":{"type":"http","url":"http://127.0.0.1:1/mcp","headers":{"Authorization": tok3nWithoutQuotes}}}}');
    const r = await mcp!.list(folder);
    expect(r.projectError).toMatchObject({ code: "mcp_project_config_invalid" });
    expect(JSON.stringify(r)).not.toContain("tok3nWithoutQuotes");
    await mcp!.sessionTools(folder);
    expect(logs.join("\n")).not.toContain("tok3nWithoutQuotes");
  });

  test("a server without the tools capability is ready with no tools", async () => {
    const fake = startFakeHttpMcp({ noTools: true });
    fakes.push(fake);
    const { registry, folder } = await setup();
    await registry.add("docs", { type: "http", url: fake.url });
    const tools = await mcp!.sessionTools(folder);
    expect(tools[0]!.error).toBeUndefined();
    expect(tools[0]!.tools).toEqual([]);
    expect((await mcp!.list(null)).servers[0]!.state).toMatchObject({ status: "ready", toolCount: 0 });
  });

  test("tools of every page keep their output schema checked", async () => {
    const fake = startFakeHttpMcp({ rich: true, pageSize: 2, badStructured: true });
    fakes.push(fake);
    const { registry, folder } = await setup();
    await registry.add("paged", { type: "http", url: fake.url });
    const tools = await mcp!.sessionTools(folder);
    expect(tools[0]!.tools).toHaveLength(12);
    // `structured` is on an early page: its answer breaks its output schema.
    await expect(mcp!.callTool(folder, "paged", "structured", {})).rejects.toBeDefined();
  });

  test("a start that timed out while its settings were read creates no link afterwards", async () => {
    const log = join(dir, "late.log");
    const states: string[] = [];
    const instance = new McpInstance(
      {
        name: "late",
        scope: "global",
        root: null,
        fallbackCwd: dir,
        resolve: async () => {
          await Bun.sleep(400);
          const config = { type: "stdio", command: process.execPath, args: [FAKE_MCP_STDIO], env: { FAKE_MCP_LOG: log } } as McpServerConfig;
          return { config, env: config.env ?? {}, headers: {}, secretValues: {} };
        },
      },
      (st) => states.push(st.status),
      { startTimeoutMs: 100, restartDelaysMs: [60_000], log: () => {} },
    );
    try {
      await expect(instance.ready()).rejects.toBeDefined();
      await Bun.sleep(1500);
      expect(await readFile(log, "utf8").catch(() => "")).toBe("");
    } finally {
      await instance.close();
    }
  });

  test("POLISH-067: a demand whose start a restart abandons (the restart after a login) gets the restarted server", async () => {
    const gate = Promise.withResolvers<void>();
    let resolves = 0;
    const instance = new McpInstance(
      {
        name: "raced",
        scope: "global",
        root: null,
        fallbackCwd: dir,
        resolve: async () => {
          // The first start is still reading its settings when the restart comes.
          if (++resolves === 1) await gate.promise;
          const config = { type: "stdio", command: process.execPath, args: [FAKE_MCP_STDIO] } as McpServerConfig;
          return { config, env: {}, headers: {}, secretValues: {} };
        },
      },
      () => {},
      { startTimeoutMs: 10_000, restartDelaysMs: [60_000], log: () => {} },
    );
    try {
      const demand = instance.ready();
      await Bun.sleep(10);
      const restarted = instance.restart();
      gate.resolve();
      await restarted;
      await demand;
      expect(instance.state.status).toBe("ready");
      expect(resolves).toBe(2);
    } finally {
      await instance.close();
    }
  });

  test("POLISH-067: the abandoned start ends only after the restart is ready: the demand still gets the restarted server", async () => {
    const gate = Promise.withResolvers<void>();
    let resolves = 0;
    const instance = new McpInstance(
      {
        name: "late",
        scope: "global",
        root: null,
        fallbackCwd: dir,
        resolve: async () => {
          if (++resolves === 1) await gate.promise;
          const config = { type: "stdio", command: process.execPath, args: [FAKE_MCP_STDIO] } as McpServerConfig;
          return { config, env: {}, headers: {}, secretValues: {} };
        },
      },
      () => {},
      { startTimeoutMs: 10_000, restartDelaysMs: [60_000], log: () => {} },
    );
    try {
      const demand = instance.ready();
      await Bun.sleep(10);
      await instance.restart();
      expect(instance.state.status).toBe("ready");
      gate.resolve();
      await demand;
      expect(instance.state.status).toBe("ready");
    } finally {
      await instance.close();
    }
  });

  test("POLISH-067: a demand whose start a close abandons still fails", async () => {
    const gate = Promise.withResolvers<void>();
    const instance = new McpInstance(
      {
        name: "closing",
        scope: "global",
        root: null,
        fallbackCwd: dir,
        resolve: async () => {
          await gate.promise;
          const config = { type: "stdio", command: process.execPath, args: [FAKE_MCP_STDIO] } as McpServerConfig;
          return { config, env: {}, headers: {}, secretValues: {} };
        },
      },
      () => {},
      { startTimeoutMs: 10_000, restartDelaysMs: [60_000], log: () => {} },
    );
    const demand = instance.ready();
    await Bun.sleep(10);
    await instance.close();
    gate.resolve();
    await expect(demand).rejects.toMatchObject({ code: "mcp_server_exited" });
  });
});

