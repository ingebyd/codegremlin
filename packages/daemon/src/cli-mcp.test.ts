// `gremlin mcp` (CLI-260): parsing, and add / get / list / remove against a daemon wired as `index.ts` wires it.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseMcpArgs, runMcp } from "./cli-mcp.ts";
import { main, parseCli } from "./cli.ts";
import { FileKeyStore, secretsPath } from "./keystore.ts";
import { McpManager } from "./mcp/manager.ts";
import { McpRegistry } from "./mcp/registry.ts";
import { startServer, type DaemonServer } from "./server.ts";
import { SessionManager } from "./sessions.ts";
import { createFakeLlm } from "./testing/fake-llm.ts";
import { TEST_TOKEN, TestClient } from "./testing/ws-client.ts";

describe("parseMcpArgs", () => {
  test("add a stdio server as claude mcp add does", () => {
    expect(parseMcpArgs(["add", "--env", "A=1", "-e", "B=x=y", "game", "--", "/bin/node", "/p/play.mjs", "mcp", "--client", "gremlin"])).toEqual({
      command: { kind: "add", name: "game", server: { type: "stdio", command: "/bin/node", args: ["/p/play.mjs", "mcp", "--client", "gremlin"], env: { A: "1", B: "x=y" } } },
      url: undefined,
    });
    expect(parseMcpArgs(["add", "-e", "A=1", "--secret-env", "TOKEN=t", "game", "--", "node"]).command).toEqual({
      kind: "add",
      name: "game",
      server: { type: "stdio", command: "node", args: [], env: { A: "1" }, secretEnv: { TOKEN: "t" } },
    });
    expect(parseMcpArgs(["add", "--scope", "user", "game", "--", "node"]).command).toEqual({ kind: "add", name: "game", server: { type: "stdio", command: "node", args: [] } });
    expect(parseMcpArgs(["add", "game", "node", "x.js"]).command).toEqual({ kind: "add", name: "game", server: { type: "stdio", command: "node", args: ["x.js"] } });
  });

  test("add an HTTP server, get, list, remove", () => {
    // Every header value goes to the key store: no name rule tells a credential from a plain one.
    expect(parseMcpArgs(["add", "-t", "http", "-H", "Authorization: Bearer t", "-H", "X-JFrog-Art-Api: k", "web", "https://example.com/mcp"]).command).toEqual({
      kind: "add",
      name: "web",
      server: { type: "http", url: "https://example.com/mcp", secretHeaders: { Authorization: "Bearer t", "X-JFrog-Art-Api": "k" } },
    });
    expect(parseMcpArgs(["get", "web"]).command).toEqual({ kind: "get", name: "web" });
    expect(parseMcpArgs(["remove", "web", "--url", "ws://127.0.0.1:1"])).toEqual({ command: { kind: "remove", name: "web" }, url: "ws://127.0.0.1:1" });
    expect(parseMcpArgs(["list"]).command).toEqual({ kind: "list" });
  });

  test("--direct (MCP-183): stdio and HTTP, add only", () => {
    expect(parseMcpArgs(["add", "--direct", "game", "--", "node", "p.mjs"]).command).toEqual({ kind: "add", name: "game", server: { type: "stdio", command: "node", args: ["p.mjs"], direct: true } });
    expect(parseMcpArgs(["add", "-t", "http", "--direct", "web", "https://e.com/mcp"]).command).toEqual({ kind: "add", name: "web", server: { type: "http", url: "https://e.com/mcp", direct: true } });
    expect(() => parseMcpArgs(["get", "--direct", "game"])).toThrow("only with add");
  });

  test("bad input", () => {
    expect(() => parseMcpArgs([])).toThrow("an action");
    expect(() => parseMcpArgs(["drop", "x"])).toThrow('no mcp action "drop"');
    expect(() => parseMcpArgs(["get"])).toThrow("one server name");
    expect(() => parseMcpArgs(["add", "a__b", "--", "x"])).toThrow("bad server name");
    expect(() => parseMcpArgs(["add", "game"])).toThrow("a command is missing");
    expect(() => parseMcpArgs(["add", "game", "extra", "--", "x"])).toThrow("after --");
    expect(() => parseMcpArgs(["add", "--env", "nope", "game", "--", "x"])).toThrow("KEY=VALUE");
    // A bad pair is named by its place, never echoed: it may hold a credential.
    expect(() => parseMcpArgs(["add", "-t", "http", "-H", "X-Ok: 1", "-H", "Authorization Bearer hunter2", "w", "https://e.com"])).toThrow("value 2 is not");
    expect(() => parseMcpArgs(["add", "-t", "http", "-H", "Authorization Bearer hunter2", "w", "https://e.com"])).not.toThrow(/hunter2/);
    expect(() => parseMcpArgs(["add", "--env", "PASSWORD hunter2", "game", "--", "x"])).not.toThrow(/hunter2/);
    // One name, whatever its case: the server would get only one of them.
    expect(() => parseMcpArgs(["add", "-t", "http", "-H", "X-Tenant: old", "-H", "x-tenant: new", "w", "https://e.com"])).toThrow("x-tenant is given twice");
    expect(() => parseMcpArgs(["add", "-e", "A=1", "-e", "A=2", "game", "--", "x"])).toThrow("A is given twice");
    expect(() => parseMcpArgs(["add", "-e", "A=1", "--secret-env", "A=2", "game", "--", "x"])).toThrow("A is given twice");
    expect(() => parseMcpArgs(["add", "-e", "__proto__=x", "game", "--", "x"])).toThrow("__proto__");
    expect(() => parseMcpArgs(["add", "-t", "http", "-H", "__proto__: x", "w", "https://e.com"])).toThrow("__proto__");
    expect(() => parseMcpArgs(["add", "-t", "http", "--secret-env", "A=1", "w", "https://e.com"])).toThrow("only with a stdio server");
    // A secret the key store would trim is refused by name, never echoed.
    expect(() => parseMcpArgs(["add", "--secret-env", "PASSWORD= hunter2 ", "game", "--", "x"])).toThrow("PASSWORD: a secret value");
    expect(() => parseMcpArgs(["add", "--secret-env", "PASSWORD= hunter2 ", "game", "--", "x"])).not.toThrow(/hunter2/);
    expect(() => parseMcpArgs(["add", "-t", "http", "-H", "Authorization:", "w", "https://e.com"])).toThrow("Authorization: a secret value");
  });

  test("mcp after an option is a misplaced command, not a task; after -- it is the task's", () => {
    expect(() => parseCli(["--json", "mcp", "list"], "/tmp")).toThrow('"mcp" is a command');
    expect(parseCli(["--json", "--", "mcp", "list"], "/tmp").command).toMatchObject({ kind: "create", task: "mcp list" });
    expect(() => parseMcpArgs(["add", "--scope", "project", "game", "--", "x"])).toThrow("--scope user");
    expect(() => parseMcpArgs(["add", "-t", "ws", "game", "u"])).toThrow("stdio, http or sse");
    expect(() => parseMcpArgs(["get", "--env", "A=1", "x"])).toThrow("only with add");
    expect(() => parseMcpArgs(["list", "--url", "http://x"])).toThrow("ws://");
  });
});

describe("gremlin mcp against the daemon", () => {
  let dir: string;
  let server: DaemonServer;
  let manager: SessionManager;
  let mcp: McpManager;
  let configPath: string;
  let output: string;
  let errors: string;
  const out = (s: string) => void (output += s);
  const err = (s: string) => void (errors += s);

  beforeEach(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), "gremlin-cli-mcp-")));
    const home = join(dir, "home");
    await mkdir(home, { recursive: true });
    configPath = join(home, "config.json");
    const { store: keys } = await FileKeyStore.open(secretsPath(home));
    const { registry } = await McpRegistry.load({ path: configPath, keys });
    mcp = new McpManager({ registry, fallbackCwd: home, instance: { restartDelaysMs: [100], listChangedDebounceMs: 0, log: () => {} } });
    manager = new SessionManager({ streamFn: createFakeLlm().streamFn });
    server = startServer({ manager, port: 0, llmUrl: "http://127.0.0.1:1/v1", token: TEST_TOKEN, mcp: { registry, manager: mcp }, probeModels: async () => ({ online: true, models: [] }) });
    output = "";
    errors = "";
  });

  afterEach(async () => {
    const drained = manager.shutdown();
    await server.stop();
    await drained;
    await mcp.close();
    await rm(dir, { recursive: true, force: true });
  });

  const run = (command: Parameters<typeof runMcp>[0]) => runMcp(command, server.url, TEST_TOKEN, out, err);

  test("add, get, list and remove; the app sees the change at once; get of a missing server exits 1", async () => {
    const app = await TestClient.connect(server.url);
    app.send({ t: "hello", token: TEST_TOKEN });
    await app.waitFor("init");
    try {
      expect(await run({ kind: "get", name: "game" })).toBe(1);
      expect(errors).toContain('no MCP server "game"');

      const { command } = parseMcpArgs(["add", "game", "--", "/bin/node", "/p/play.mjs", "mcp", "--client", "gremlin", "--origin", "https://example.com"]);
      expect(await run(command)).toBe(0);
      expect(output).toBe("added MCP server game\n");
      await app.waitFor("mcpServers", (m) => m.reqId === undefined && m.servers.some((s) => s.name === "game"));
      const saved = JSON.parse(await readFile(configPath, "utf8"));
      expect(saved.mcpServers.game).toEqual({ command: "/bin/node", args: ["/p/play.mjs", "mcp", "--client", "gremlin", "--origin", "https://example.com"] });

      output = "";
      expect(await run({ kind: "get", name: "game" })).toBe(0);
      expect(output).toBe('game:\n  scope: global\n  type: stdio\n  command: /bin/node\n  args: ["/p/play.mjs","mcp","--client","gremlin","--origin","https://example.com"]\n');

      output = "";
      expect(await run(command)).toBe(1);
      expect(errors).toContain("mcp_server_exists");

      // Secret values reach the key store only: not config.json, not get.
      output = "";
      expect(await run(parseMcpArgs(["add", "--secret-env", "TOKEN=env-secret", "tool", "--", "/bin/node", "t.js"]).command)).toBe(0);
      expect(await readFile(configPath, "utf8")).not.toContain("env-secret");
      output = "";
      expect(await run({ kind: "get", name: "tool" })).toBe(0);
      expect(output).toBe('tool:\n  scope: global\n  type: stdio\n  command: /bin/node\n  args: ["t.js"]\n  env: TOKEN=(secret)\n');
      expect(await run({ kind: "remove", name: "tool" })).toBe(0);
      output = "";
      expect(await run(parseMcpArgs(["add", "-t", "http", "-H", "Authorization: Bearer very-secret", "web", "https://example.com/mcp"]).command)).toBe(0);
      expect(await readFile(configPath, "utf8")).not.toContain("very-secret");
      output = "";
      expect(await run({ kind: "get", name: "web" })).toBe(0);
      expect(output).toBe("web:\n  scope: global\n  type: http\n  url: https://example.com/mcp\n  header: Authorization: (secret)\n");
      expect(await run({ kind: "remove", name: "web" })).toBe(0);

      // --direct (MCP-183): stored in config.json, shown by get.
      output = "";
      expect(await run(parseMcpArgs(["add", "--direct", "duel", "--", "/bin/node", "d.js"]).command)).toBe(0);
      expect(JSON.parse(await readFile(configPath, "utf8")).mcpServers.duel).toEqual({ command: "/bin/node", args: ["d.js"], direct: true });
      output = "";
      expect(await run({ kind: "get", name: "duel" })).toBe(0);
      expect(output).toBe('duel:\n  scope: global\n  type: stdio\n  command: /bin/node\n  args: ["d.js"]\n  direct: true\n');
      expect(await run({ kind: "remove", name: "duel" })).toBe(0);

      output = "";
      expect(await run({ kind: "list" })).toBe(0);
      expect(output).toBe('game  stdio  ["/bin/node","/p/play.mjs","mcp","--client","gremlin","--origin","https://example.com"]\n');

      output = "";
      expect(await run({ kind: "remove", name: "game" })).toBe(0);
      expect(output).toBe("removed MCP server game\n");
      await app.waitFor("mcpServers", (m) => m.reqId === undefined && m.servers.length === 0);
      errors = "";
      expect(await run({ kind: "remove", name: "game" })).toBe(1);
      expect(errors).toContain('no MCP server "game"');
    } finally {
      app.close();
    }
  });

  test("main: help, a usage error and a wrong token", async () => {
    const opts = { baseDir: dir, out, err, env: { GREMLIN_TOKEN: "wrong" } };
    expect(await main(["mcp", "--help"], opts)).toBe(0);
    expect(output).toContain("gremlin mcp add");
    expect(await main(["mcp", "add", "game"], opts)).toBe(2);
    expect(errors).toContain("a command is missing");
    expect(errors).toContain("gremlin mcp --help");
    // -h after -- is the server's own: no help, a run (here: refused by the wrong token).
    output = "";
    expect(await main(["mcp", "add", "local", "--url", server.url.replace("http", "ws"), "--", "srv", "-h", "localhost"], opts)).toBe(1);
    expect(output).not.toContain("Usage:");
    // Another address with no token: the caller's mistake, exit 2. Our own daemon record, not the user's.
    const home = join(dir, "gremlin-home");
    await mkdir(home, { recursive: true });
    await writeFile(join(home, "daemon.json"), JSON.stringify({ port: 1, pid: process.pid, token: "t", startedAt: Date.now() }));
    errors = "";
    expect(await main(["mcp", "list", "--url", "ws://127.0.0.1:9"], { ...opts, env: { GREMLIN_HOME: home } })).toBe(2);
    expect(errors).toContain("token_required");
    errors = "";
    expect(await main(["mcp", "list", "--url", server.url.replace("http", "ws")], opts)).toBe(1);
    expect(errors).toContain("error:");
  });
});

test("a daemon that never answers: exit 5 after the timeout, and a change is told as unknown", async () => {
  const silent = Bun.serve({ port: 0, fetch: (req, srv) => (srv.upgrade(req) ? undefined : new Response("no")), websocket: { message() {} } });
  try {
    let errors = "";
    const code = await runMcp({ kind: "remove", name: "x" }, `ws://127.0.0.1:${silent.port}`, "t", () => {}, (s) => void (errors += s), () => {}, 200);
    expect(code).toBe(5);
    expect(errors).toContain("did not answer");
    expect(errors).not.toContain("may or may not");
  } finally {
    silent.stop(true);
  }
});

test("--direct to a daemon before protocol 62: refused before any change, the server is not added without it (MCP-183)", async () => {
  const sent: string[] = [];
  const old = Bun.serve({
    port: 0,
    fetch: (req, srv) => (srv.upgrade(req) ? undefined : new Response("no")),
    websocket: {
      message(ws, data) {
        sent.push(String(data));
        if (JSON.parse(String(data)).t === "hello") ws.send(JSON.stringify({ t: "init", protocolVersion: 61 }));
      },
    },
  });
  try {
    let errors = "";
    const { command } = parseMcpArgs(["add", "--direct", "game", "--", "node"]);
    const code = await runMcp(command, `ws://127.0.0.1:${old.port}`, "t", () => {}, (s) => void (errors += s), () => {}, 2000);
    expect(code).toBe(1);
    expect(errors).toContain("too old for --direct");
    expect(sent.map((s) => JSON.parse(s).t)).toEqual(["hello"]);
  } finally {
    old.stop(true);
  }
});
