import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DaemonInfo } from "./daemon-info.ts";
import { PROTOCOL_VERSION, type ServerMessage } from "./protocol.ts";
import { roleInfos } from "./roles.ts";
import { onWindows } from "./testing/shell.ts";

const homes: string[] = [];
const procs: Bun.Subprocess[] = [];

afterEach(async () => {
  for (const p of procs.splice(0)) {
    p.kill("SIGKILL");
    await p.exited;
  }
  for (const h of homes.splice(0)) await rm(h, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
});

/** Starts `bun src/index.ts` with a temp GREMLIN_HOME and waits until it listens. */
async function startDaemon(env: Record<string, string> = {}, prepare?: (home: string) => Promise<void>) {
  const home = await mkdtemp(join(tmpdir(), "gremlin-home-"));
  homes.push(home);
  await prepare?.(home);
  const childEnv: Record<string, string | undefined> = { ...process.env };
  delete childEnv.GREMLIN_TOKEN;
  delete childEnv.GREMLIN_ALLOWED_ORIGINS;
  const proc = Bun.spawn([process.execPath, `${import.meta.dir}/index.ts`], {
    // Port 0 picks a free port; the LLM URL points at a closed port, so the model list is empty.
    env: { ...childEnv, GREMLIN_PORT: "0", GREMLIN_LLM_URL: "http://127.0.0.1:1/v1", GREMLIN_HOME: home, ...env },
    stdout: "pipe",
    stderr: "inherit",
  });
  procs.push(proc);
  const reader = proc.stdout.getReader();
  let out = "";
  let url: string | undefined;
  while (!url) {
    const { value, done } = await reader.read();
    if (done) throw new Error(`daemon exited early: ${out}`);
    out += new TextDecoder().decode(value);
    url = out.match(/listening on (ws:\/\/127\.0\.0\.1:\d+)/)?.[1];
  }
  reader.releaseLock();
  return { proc, home, url, infoPath: join(home, "daemon.json") };
}

/**
 * Sends one frame after connecting. `until: "close"` collects messages until the server closes the
 * socket; `until: "message"` returns after the first message, noting whether the socket closed with it.
 */
async function exchange(url: string, frame: unknown, until: "close" | "message"): Promise<{ messages: ServerMessage[]; closed: boolean }> {
  const ws = new WebSocket(url);
  const messages: ServerMessage[] = [];
  let closed = false;
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => ws.send(JSON.stringify(frame)));
    ws.addEventListener("message", (ev) => {
      messages.push(JSON.parse(String(ev.data)));
      if (until === "message") resolve();
    });
    ws.addEventListener("close", () => {
      closed = true;
      resolve();
    });
    ws.addEventListener("error", () => reject(new Error("ws error")));
  });
  const result = { messages, closed };
  ws.close();
  return result;
}

const INIT = {
  t: "init",
  // POLISH-065: the version clients compare with their own.
  protocolVersion: PROTOCOL_VERSION,
  sessions: [],
  models: [],
  defaultModel: null,
  llmUrl: "http://127.0.0.1:1/v1",
  llmOnline: false,
  // GREMLIN_LLM_URL and no config.json: the implicit `local` (Decisions of M4).
  connections: [
    {
      id: "local",
      type: "openai-compatible",
      displayName: "127.0.0.1:1",
      url: "http://127.0.0.1:1/v1",
      format: "chat",
      formats: ["chat", "responses", "messages"],
      kind: "local",
      // The implicit `local` is local whatever its host (POLISH-066 shows it as set).
      ownKind: "local",
      limit: 2,
      hasKey: false,
    },
  ],
  defaultConnectionId: "local",
  // A fresh GREMLIN_HOME: the built-in rules, new sessions in Auto.
  permissionRules: expect.objectContaining({ defaultMode: "auto", projects: [] }),
  profiles: [],
  // No `compaction` in config.json: the defaults (M6).
  compactionSettings: { threshold: 80, method: "summary" },
  openRouterKey: false,
  memorySettings: { embeddings: null },
  modelLoads: [],
  webSettings: { enabled: true, searxngUrl: null },
  // No `toolGroups` in config.json: no groups from the start (TOOL-173).
  toolGroupsSettings: { startGroups: [] },
  imageGenSettings: { comfyuiPath: null },
      roles: roleInfos(),
};

test("the daemon writes an owner-only daemon.json, checks the token and removes the file on stop", async () => {
  const { proc, url, infoPath } = await startDaemon();

  const info = JSON.parse(await readFile(infoPath, "utf8")) as DaemonInfo;
  expect((await stat(infoPath)).mode & 0o777).toBe(0o600);
  expect(info.pid).toBe(proc.pid);
  expect(`ws://127.0.0.1:${info.port}`).toBe(url);
  expect(info.token).toMatch(/^[0-9a-f]{64}$/);
  expect(typeof info.startedAt).toBe("number");

  for (const hello of [{ t: "hello" }, { t: "hello", token: "" }, { t: "hello", token: "wrong" }]) {
    expect(await exchange(url, hello, "close")).toEqual({ messages: [{ t: "error", code: "auth_failed" }], closed: true });
  }
  const ok = await exchange(url, { t: "hello", token: info.token }, "message");
  expect(ok).toEqual({ messages: [INIT as ServerMessage], closed: false });

  proc.kill("SIGTERM");
  expect(await proc.exited).toBe(0);
  expect(await Bun.file(infoPath).exists()).toBe(false);
});

test("GREMLIN_TOKEN replaces the random token", async () => {
  const { proc, url, infoPath } = await startDaemon({ GREMLIN_TOKEN: "known-token" });
  const info = JSON.parse(await readFile(infoPath, "utf8")) as DaemonInfo;
  expect(info.token).toBe("known-token");
  expect((await exchange(url, { t: "hello", token: "known-token" }, "message")).messages).toEqual([INIT as ServerMessage]);
  proc.kill("SIGTERM");
  expect(await proc.exited).toBe(0);
});

test("the CLI finds the daemon through daemon.json and says when it is not running", async () => {
  const { proc, home, url } = await startDaemon();
  const cli = (env: Record<string, string> = {}, args: string[] = []) => {
    const childEnv: Record<string, string | undefined> = { ...process.env };
    delete childEnv.GREMLIN_TOKEN;
    return Bun.spawn([process.execPath, `${import.meta.dir}/cli.ts`, "--list", ...args], {
      env: { ...childEnv, GREMLIN_HOME: home, ...env },
      stdout: "pipe",
      stderr: "pipe",
    });
  };

  const listed = cli();
  expect(await listed.exited).toBe(0);
  expect(await new Response(listed.stdout).text()).toBe("no sessions\n");

  // GREMLIN_TOKEN overrides the file: a wrong one is refused.
  const wrong = cli({ GREMLIN_TOKEN: "wrong" });
  expect(await wrong.exited).toBe(1);
  expect(await new Response(wrong.stdout).text()).toContain("error: auth_failed");

  proc.kill("SIGTERM");
  expect(await proc.exited).toBe(0);

  // With --url the CLI starts nothing (CLI-234: without it, a missing daemon is started, see cli-daemon.test.ts).
  const after = cli({}, ["--url", url]);
  expect(await after.exited).toBe(2);
  expect(await new Response(after.stderr).text()).toContain("error: daemon_not_running");
});

/** Status of a WebSocket upgrade request sent with these headers. */
async function upgradeStatus(url: string, headers: Record<string, string>): Promise<number> {
  const res = await fetch(url.replace("ws://", "http://"), {
    headers: {
      connection: "Upgrade",
      upgrade: "websocket",
      "sec-websocket-version": "13",
      "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
      ...headers,
    },
  });
  await res.body?.cancel();
  return res.status;
}

test("GREMLIN_ALLOWED_ORIGINS lets the listed browser origins in, and only them", async () => {
  const { proc, url } = await startDaemon({ GREMLIN_ALLOWED_ORIGINS: " http://localhost:5173 ,, app://desktop " });
  expect(await upgradeStatus(url, { origin: "http://localhost:5173" })).toBe(101);
  expect(await upgradeStatus(url, { origin: "app://desktop" })).toBe(101);
  expect(await upgradeStatus(url, { origin: "http://localhost:5174" })).toBe(403);
  expect(await upgradeStatus(url, { origin: "https://evil.example" })).toBe(403);
  expect(await upgradeStatus(url, {})).toBe(101);
  proc.kill("SIGTERM");
  expect(await proc.exited).toBe(0);
});

test("without GREMLIN_ALLOWED_ORIGINS every browser origin is refused", async () => {
  const envs: Record<string, string>[] = [{}, { GREMLIN_ALLOWED_ORIGINS: "" }, { GREMLIN_ALLOWED_ORIGINS: " , " }];
  for (const env of envs) {
    const { proc, url } = await startDaemon(env);
    expect(await upgradeStatus(url, { origin: "http://localhost:5173" })).toBe(403);
    expect(await upgradeStatus(url, {})).toBe(101);
    proc.kill("SIGTERM");
    expect(await proc.exited).toBe(0);
  }
});

test("the daemon refuses to start with a wildcard or null origin", async () => {
  for (const origins of ["null", "*", "http://localhost:5173,null"]) {
    const home = await mkdtemp(join(tmpdir(), "gremlin-home-"));
    homes.push(home);
    const proc = Bun.spawn([process.execPath, `${import.meta.dir}/index.ts`], {
      env: { ...process.env, GREMLIN_PORT: "0", GREMLIN_LLM_URL: "http://127.0.0.1:1/v1", GREMLIN_HOME: home, GREMLIN_ALLOWED_ORIGINS: origins },
      stdout: "pipe",
      stderr: "pipe",
    });
    procs.push(proc);
    expect(await proc.exited).not.toBe(0);
    expect(await new Response(proc.stderr).text()).toContain("GREMLIN_ALLOWED_ORIGINS");
    expect(await Bun.file(join(home, "daemon.json")).exists()).toBe(false);
  }
});

test("init and models carry the model server state from GREMLIN_LLM_URL", async () => {
  const { startFakeModelsServer } = await import("./testing/fake-models-server.ts");
  const fake = startFakeModelsServer([{ id: "flint", context_length: 8192, status: { value: "unloaded" } }]);
  try {
    const { proc, url, infoPath } = await startDaemon({ GREMLIN_LLM_URL: fake.url });
    const info = JSON.parse(await readFile(infoPath, "utf8")) as DaemonInfo;
    const ws = new WebSocket(url);
    const got: ServerMessage[] = [];
    ws.addEventListener("message", (ev) => got.push(JSON.parse(String(ev.data))));
    await new Promise((r) => ws.addEventListener("open", r, { once: true }));
    ws.send(JSON.stringify({ t: "hello", token: info.token }));
    while (!got.some((m) => m.t === "init")) await Bun.sleep(10);
    expect(got[0]).toMatchObject({
      t: "init",
      models: [{ id: "flint", contextWindow: 8192, loaded: false }],
      defaultModel: "flint",
      llmUrl: fake.url,
      llmOnline: true,
    });
    ws.send(JSON.stringify({ t: "refreshModels" }));
    while (!got.some((m) => m.t === "models")) await Bun.sleep(10);
    expect(got.find((m) => m.t === "models")).toMatchObject({ llmOnline: true, defaultModel: "flint" });
    ws.close();
    proc.kill("SIGTERM");
    expect(await proc.exited).toBe(0);
  } finally {
    await fake.stop();
  }
});

// Not on Windows: there is no old folder there, and Windows takes the home folder from USERPROFILE, not from HOME.
test.skipIf(onWindows)("without GREMLIN_HOME the old ~/.coding-agent moves to ~/.code-gremlin on start", async () => {
  // A temporary HOME stands in for the user's: the real home folder is never touched.
  const fakeHome = await mkdtemp(join(tmpdir(), "gremlin-user-"));
  homes.push(fakeHome);
  await mkdir(join(fakeHome, ".coding-agent", "sessions"), { recursive: true });
  await writeFile(join(fakeHome, ".coding-agent", "config.json"), "{}");
  const childEnv: Record<string, string | undefined> = { ...process.env };
  for (const name of ["GREMLIN_HOME", "GREMLIN_TOKEN", "GREMLIN_ALLOWED_ORIGINS"]) delete childEnv[name];
  const proc = Bun.spawn([process.execPath, `${import.meta.dir}/index.ts`], {
    env: { ...childEnv, HOME: fakeHome, USERPROFILE: fakeHome, GREMLIN_PORT: "0", GREMLIN_LLM_URL: "http://127.0.0.1:1/v1" },
    stdout: "pipe",
    stderr: "inherit",
  });
  procs.push(proc);
  const reader = proc.stdout.getReader();
  let out = "";
  while (!out.includes("listening on")) {
    const { value, done } = await reader.read();
    if (done) throw new Error(`daemon exited early: ${out}`);
    out += new TextDecoder().decode(value);
  }
  reader.releaseLock();
  const home = join(fakeHome, ".code-gremlin");
  expect(out).toContain(`moved the data folder ${join(fakeHome, ".coding-agent")} to ${home}`);
  expect(out).toContain(`from ${join(home, "sessions")}`);
  expect(await readFile(join(home, "config.json"), "utf8")).toBe("{}");
  expect((await stat(join(home, "daemon.json"))).isFile()).toBe(true);
  await expect(stat(join(fakeHome, ".coding-agent"))).rejects.toThrow(/ENOENT/);
  proc.kill("SIGTERM");
  expect(await proc.exited).toBe(0);
});

test("config.json names the connection; a session whose server is down waits for it (SPEC 4.4)", async () => {
  const { url, infoPath, home } = await startDaemon({}, (home) =>
    writeFile(join(home, "config.json"), JSON.stringify({ connections: [{ id: "local", name: "Test server", maxConcurrent: 1 }] })),
  );
  const { token } = JSON.parse(await readFile(infoPath, "utf8")) as DaemonInfo;
  const project = join(home, "project");
  await mkdir(project);
  const ws = new WebSocket(url);
  const messages: ServerMessage[] = [];
  const waiting = new Promise<Extract<ServerMessage, { t: "session" }>>((resolve, reject) => {
    ws.addEventListener("open", () => {
      ws.send(JSON.stringify({ t: "hello", token }));
      ws.send(JSON.stringify({ t: "create", reqId: "r", cwd: project, prompt: "hi", model: "m", inPlace: true }));
    });
    ws.addEventListener("message", (ev) => {
      const m = JSON.parse(String(ev.data)) as ServerMessage;
      messages.push(m);
      if (m.t === "session" && m.session.queueReason?.code === "connection_offline") resolve(m);
      if (m.t === "session" && m.session.status === "error") reject(new Error(`session failed: ${JSON.stringify(m.session.error)}`));
    });
    ws.addEventListener("error", () => reject(new Error("ws error")));
  });
  const { session } = await waiting;
  ws.close();
  expect(session.status).toBe("queued");
  expect(session.queueReason).toEqual({
    code: "connection_offline",
    params: { connectionId: "local", connection: "Test server", url: "http://127.0.0.1:1/v1" },
  });
});

test("a command has no token of the daemon, and `gremlin` in it finds the daemon through daemon.json (WIN-247)", async () => {
  // A model that calls `bash` once.
  let result = "";
  const script = `printenv | grep -E '^GREMLIN_(TOKEN|PORT|ALLOWED_ORIGINS|IDLE_EXIT_MS)='; "${process.execPath}" "${join(import.meta.dir, "cli.ts")}" --list > list.txt 2>&1; echo "cli $?"`.replaceAll("\\", "/");
  const llm = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      if (new URL(req.url).pathname.endsWith("/models")) return Response.json({ object: "list", data: [{ id: "m", object: "model" }] });
      const { messages } = (await req.json()) as { messages: { role: string }[] };
      const part = (delta: object, finish: string | null = null) => `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
      const call = { role: "assistant", tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "bash", arguments: JSON.stringify({ command: script }) } }] };
      const answer = messages.find((m) => m.role === "tool");
      if (answer) result = JSON.stringify(answer);
      const asked = answer !== undefined;
      return new Response(`${asked ? part({ role: "assistant", content: "ok" }) + part({}, "stop") : part(call) + part({}, "tool_calls")}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
    },
  });
  try {
    const { url, infoPath, home } = await startDaemon({ GREMLIN_TOKEN: "known-token", GREMLIN_ALLOWED_ORIGINS: "file://", GREMLIN_IDLE_EXIT_MS: "600000", GREMLIN_LLM_URL: `http://127.0.0.1:${llm.port}/v1` });
    expect((JSON.parse(await readFile(infoPath, "utf8")) as DaemonInfo).token).toBe("known-token");
    const project = join(home, "project");
    await mkdir(project);
    const ws = new WebSocket(url);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => {
        ws.send(JSON.stringify({ t: "hello", token: "known-token" }));
        ws.send(JSON.stringify({ t: "create", reqId: "r", cwd: project, prompt: "hi", model: "m", inPlace: true, permissionMode: "bypass" }));
      });
      ws.addEventListener("message", (ev) => {
        const m = JSON.parse(String(ev.data)) as ServerMessage;
        if (m.t === "session" && m.session.status === "done") resolve();
        if (m.t === "session" && m.session.status === "error") reject(new Error(JSON.stringify(m.session.error)));
      });
      ws.addEventListener("error", () => reject(new Error("ws error")));
    });
    ws.close();
    // What the model was given back: the command printed none of the variables, and the CLI listed this session.
    expect(result).toContain("cli 0");
    expect(result).not.toContain("GREMLIN_");
    const list = await readFile(join(project, "list.txt"), "utf8");
    expect(list).toContain("hi");
    expect(list).not.toContain("no daemon is running");
  } finally {
    await llm.stop(true);
  }
}, 30_000);

describe("CLI-234: one daemon per data folder", () => {
  test("the daemon holds the lock while it runs and removes it at the end of its shutdown", async () => {
    const { proc, home } = await startDaemon();
    expect(await readFile(join(home, "daemon-start.lock"), "utf8")).toBe(String(proc.pid));
    proc.kill("SIGTERM");
    expect(await proc.exited).toBe(0);
    expect(await Bun.file(join(home, "daemon-start.lock")).exists()).toBe(false);
  });

  test("a second daemon for the same folder refuses to start, and leaves the first one's files alone", async () => {
    const { proc, home, infoPath } = await startDaemon();
    const before = await readFile(infoPath, "utf8");
    const childEnv: Record<string, string | undefined> = { ...process.env };
    delete childEnv.GREMLIN_TOKEN;
    const second = Bun.spawn([process.execPath, `${import.meta.dir}/index.ts`], {
      env: { ...childEnv, GREMLIN_PORT: "0", GREMLIN_LLM_URL: "http://127.0.0.1:1/v1", GREMLIN_HOME: home },
      stdout: "ignore",
      stderr: "pipe",
    });
    procs.push(second);
    expect(await second.exited).toBe(1);
    expect(await new Response(second.stderr).text()).toContain(`another daemon (pid ${proc.pid}) already runs`);
    expect(await readFile(infoPath, "utf8")).toBe(before);
    expect(await readFile(join(home, "daemon-start.lock"), "utf8")).toBe(String(proc.pid));
  });

  test("a lock held by another live process (a launcher starting a daemon, one still stopping) is a refusal", async () => {
    const holder = Bun.spawn(["sleep", "10"]);
    procs.push(holder);
    const home = await mkdtemp(join(tmpdir(), "gremlin-home-"));
    homes.push(home);
    await writeFile(join(home, "daemon-start.lock"), String(holder.pid));
    const childEnv: Record<string, string | undefined> = { ...process.env };
    delete childEnv.GREMLIN_TOKEN;
    const daemon = Bun.spawn([process.execPath, `${import.meta.dir}/index.ts`], {
      env: { ...childEnv, GREMLIN_PORT: "0", GREMLIN_LLM_URL: "http://127.0.0.1:1/v1", GREMLIN_HOME: home },
      stdout: "ignore",
      stderr: "pipe",
    });
    procs.push(daemon);
    expect(await daemon.exited).toBe(1);
    expect(await new Response(daemon.stderr).text()).toContain(`another daemon (pid ${holder.pid}) is starting or stopping`);
    expect(await Bun.file(join(home, "daemon.json")).exists()).toBe(false);
  });
});

describe("CLI-234: idle exit", () => {
  test("with GREMLIN_IDLE_EXIT_MS the daemon stops after that long with no client, cleaning up as on SIGTERM", async () => {
    const { proc, home, infoPath } = await startDaemon({ GREMLIN_IDLE_EXIT_MS: "400" });
    expect(await proc.exited).toBe(0);
    expect(await Bun.file(infoPath).exists()).toBe(false);
    expect(await Bun.file(join(home, "daemon-start.lock")).exists()).toBe(false);
  });

  test("a connected client keeps it running", async () => {
    const { proc, url, infoPath } = await startDaemon({ GREMLIN_IDLE_EXIT_MS: "1000" });
    const { token } = JSON.parse(await readFile(infoPath, "utf8")) as DaemonInfo;
    const ws = new WebSocket(url);
    await new Promise((r) => ws.addEventListener("open", r, { once: true }));
    ws.send(JSON.stringify({ t: "hello", token }));
    await new Promise((r) => ws.addEventListener("message", r, { once: true }));
    const exited = await Promise.race([proc.exited.then(() => true), Bun.sleep(2000).then(() => false)]);
    expect(exited).toBe(false);
    ws.close();
    expect(await proc.exited).toBe(0);
  });

  test("without it the daemon keeps running", async () => {
    const { proc } = await startDaemon();
    expect(await Promise.race([proc.exited.then(() => true), Bun.sleep(800).then(() => false)])).toBe(false);
  });
});
