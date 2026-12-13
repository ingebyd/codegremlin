// @vitest-environment node
// Starting and attaching to the daemon. One test runs the real daemon (bun, temporary GREMLIN_HOME, no
// LLM needed to start); the others use a tiny fake that behaves like it.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { once } from "node:events";
import { createServer as createHttpServer } from "node:http";
import { createServer as createNetServer, type AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { DaemonStatus } from "../shared/api";
import { DAEMON_EXECUTABLE, DaemonController, daemonInfoPath, daemonLaunch, freePort, processAlive, type DaemonOptions } from "./daemon";

const repoRoot = resolve(import.meta.dirname, "../../../..");
const daemonEntry = join(repoRoot, "packages/daemon/src/index.ts");
const hasBun = spawnSync("bun", ["--version"]).status === 0;
/** The daemon compiled for this machine by `pnpm --filter @code-gremlin/daemon compile` (or `pnpm package`). */
const compiledDaemon = join(repoRoot, "packages/daemon/dist", process.arch, DAEMON_EXECUTABLE);

let home: string;
let controllers: DaemonController[];

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "agent-home-"));
  controllers = [];
});
afterEach(async () => {
  await Promise.all(controllers.map((c) => c.stop()));
  await rm(home, { recursive: true, force: true });
});

function controller(opts: Partial<DaemonOptions> = {}) {
  const launch = opts.executable === undefined ? { entry: daemonEntry } : {};
  const c = new DaemonController({ ...launch, allowedOrigins: ["http://localhost:5173"], env: { ...process.env, GREMLIN_HOME: home }, ...opts } as DaemonOptions);
  controllers.push(c);
  return c;
}

/** A fake daemon for node: writes daemon.json with its pid, records its environment, waits for SIGTERM. */
async function fakeDaemon(behaviour: "ok" | "exit" | "silent"): Promise<string> {
  const file = join(home, `fake-${behaviour}.mjs`);
  await writeFile(
    file,
    `import { writeFileSync, unlinkSync } from "node:fs";
const home = process.env.GREMLIN_HOME;
writeFileSync(home + "/env.json", JSON.stringify({ pid: process.pid, token: process.env.GREMLIN_TOKEN, port: process.env.GREMLIN_PORT, origins: process.env.GREMLIN_ALLOWED_ORIGINS }));
if (${JSON.stringify(behaviour)} === "exit") process.exit(3);
if (${JSON.stringify(behaviour)} === "ok") writeFileSync(home + "/daemon.json", JSON.stringify({ port: Number(process.env.GREMLIN_PORT), pid: process.pid, token: process.env.GREMLIN_TOKEN, startedAt: Date.now() }));
process.on("SIGTERM", () => { try { unlinkSync(home + "/daemon.json"); } catch {} process.exit(0); });
setInterval(() => {}, 1000);
`,
  );
  return file;
}

/** A status with the pid left out (a restarted daemon is a new process on the same port and token). */
const withoutPid = (x: DaemonStatus) => (x.state === "ready" ? { ...x, connection: { ...x.connection, pid: 0 } } : x);
describe("DaemonController", () => {
  test("starts a daemon with token, port and allowed origins, then stops it", async () => {
    const c = controller({ entry: await fakeDaemon("ok"), bun: process.execPath });
    const status = await c.start();
    expect(status.state).toBe("ready");
    if (status.state !== "ready") return;
    const env = JSON.parse(await readFile(join(home, "env.json"), "utf8"));
    expect(env.origins).toBe("http://localhost:5173");
    expect(env.token).toMatch(/^[0-9a-f]{64}$/);
    expect(status.connection).toEqual({ url: `ws://127.0.0.1:${env.port}`, port: Number(env.port), token: env.token, owned: true, pid: expect.any(Number) });
    expect(await c.start()).toBe(status);
    const info = JSON.parse(await readFile(daemonInfoPath({ GREMLIN_HOME: home }), "utf8"));
    await c.stop();
    expect(processAlive(info.pid)).toBe(false);
  });

  test("attaches to a live daemon from daemon.json and leaves it running", async () => {
    const server = createHttpServer()
      .on("upgrade", (req, socket) => {
        socket.end(req.headers.origin === "http://localhost:5173" ? "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n" : "HTTP/1.1 403 Forbidden\r\n\r\n");
      })
      .listen(0, "127.0.0.1");
    await once(server, "listening");
    const port = (server.address() as AddressInfo).port;
    try {
      await writeFile(join(home, "daemon.json"), JSON.stringify({ port, pid: process.pid, token: "live", startedAt: 1 }));
      const c = controller({ bun: "/nonexistent/bun" });
      expect(await c.start()).toEqual({ state: "ready", connection: { url: `ws://127.0.0.1:${port}`, port, token: "live", owned: false, pid: process.pid } });
      await c.stop();
      expect(processAlive(process.pid)).toBe(true);
      // The same daemon refuses another renderer origin: a code, not a dead address.
      const other = controller({ bun: "/nonexistent/bun", allowedOrigins: ["file://"] });
      expect(await other.start()).toEqual({ state: "failed", code: "origin_rejected", detail: "file://" });
      // A failure is not kept: the next call asks the daemon again.
      expect(await other.start()).toEqual({ state: "failed", code: "origin_rejected", detail: "file://" });
    } finally {
      server.close();
    }
  });

  test("restart: our daemon stops and a new one takes the same port and token", async () => {
    const c = controller({ entry: await fakeDaemon("ok"), bun: process.execPath });
    const first = await c.start();
    if (first.state !== "ready") throw new Error("not ready");
    const before = JSON.parse(await readFile(join(home, "env.json"), "utf8"));
    const again = await Promise.all([c.restart(), c.restart()]);
    expect(again[0]).toBe(again[1]);
    // The new daemon has its own pid; port and token are the same.
    expect(withoutPid(again[0]!)).toEqual(withoutPid(first));
    const after = JSON.parse(await readFile(join(home, "env.json"), "utf8"));
    expect(after.pid).not.toBe(before.pid);
    expect(processAlive(before.pid)).toBe(false);
    expect(await c.start()).toBe(again[0]);
  });

  test("restart onto a taken port: another port and a fresh token", async () => {
    const c = controller({ entry: await fakeDaemon("ok"), bun: process.execPath });
    const first = await c.start();
    if (first.state !== "ready") throw new Error("not ready");
    const before = JSON.parse(await readFile(join(home, "env.json"), "utf8"));
    process.kill(before.pid, "SIGTERM");
    while (processAlive(before.pid)) await new Promise((r) => setTimeout(r, 20));
    const squatter = createNetServer().listen(first.connection.port, "127.0.0.1");
    await once(squatter, "listening");
    try {
      const next = await c.restart();
      if (next.state !== "ready") throw new Error("not ready");
      expect(next.connection.port).not.toBe(first.connection.port);
      expect(next.connection.token).not.toBe(first.connection.token);
    } finally {
      squatter.close();
    }
  });

  test("restart after our daemon died on its own starts it again", async () => {
    const c = controller({ entry: await fakeDaemon("ok"), bun: process.execPath });
    const first = await c.start();
    const before = JSON.parse(await readFile(join(home, "env.json"), "utf8"));
    process.kill(before.pid, "SIGTERM");
    while (processAlive(before.pid)) await new Promise((r) => setTimeout(r, 20));
    expect(withoutPid(await c.restart())).toEqual(withoutPid(first));
  });

  test("restart leaves a daemon the app attached to alone", async () => {
    const server = createHttpServer()
      .on("upgrade", (_req, socket) => socket.end("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n"))
      .listen(0, "127.0.0.1");
    await once(server, "listening");
    const port = (server.address() as AddressInfo).port;
    try {
      await writeFile(join(home, "daemon.json"), JSON.stringify({ port, pid: process.pid, token: "live", startedAt: 1 }));
      const c = controller({ bun: "/nonexistent/bun" });
      const status = await c.start();
      expect(await c.restart()).toBe(status);
      expect(processAlive(process.pid)).toBe(true);
    } finally {
      server.close();
    }
  });

  test("rediscover: an attached daemon back with a new token is picked up; nothing is started", async () => {
    const server = createHttpServer()
      .on("upgrade", (_req, socket) => socket.end("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n"))
      .listen(0, "127.0.0.1");
    await once(server, "listening");
    const port = (server.address() as AddressInfo).port;
    try {
      await writeFile(join(home, "daemon.json"), JSON.stringify({ port, pid: process.pid, token: "old", startedAt: 1 }));
      const c = controller({ bun: "/nonexistent/bun" });
      const first = await c.start();
      expect(await c.rediscover()).toBe(first);
      await writeFile(join(home, "daemon.json"), JSON.stringify({ port, pid: process.pid, token: "new", startedAt: 2 }));
      const next = await c.rediscover();
      expect(next).toEqual({ state: "ready", connection: { url: `ws://127.0.0.1:${port}`, port, token: "new", owned: false, pid: process.pid } });
      expect(await c.start()).toBe(next);
      await rm(join(home, "daemon.json"));
      expect(await c.rediscover()).toBe(next);
    } finally {
      server.close();
    }
  });

  test("rediscover leaves the app's own daemon as it is", async () => {
    const c = controller({ entry: await fakeDaemon("ok"), bun: process.execPath });
    const first = await c.start();
    expect(await c.rediscover()).toBe(first);
  });

  test("quit during start: no daemon is left behind", async () => {
    const c = controller({ entry: await fakeDaemon("silent"), bun: process.execPath, startTimeoutMs: 10000 });
    const started = c.start();
    // Stop once the fake has started and written its pid (env.json), not after a fixed delay.
    const envFile = join(home, "env.json");
    for (let i = 0; i < 200; i++) {
      const text = await readFile(envFile, "utf8").catch(() => "");
      if (text.endsWith("}")) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    await c.stop();
    expect(await started).toMatchObject({ state: "failed", code: "stopped" });
    const env = JSON.parse(await readFile(join(home, "env.json"), "utf8"));
    expect(processAlive(env.pid)).toBe(false);
  });

  test("a live daemon that does not answer the Origin check is unreachable, not a refusal", async () => {
    // Accepts TCP but never answers the HTTP handshake.
    const server = createNetServer(() => {}).listen(0, "127.0.0.1");
    await once(server, "listening");
    const port = (server.address() as AddressInfo).port;
    try {
      await writeFile(join(home, "daemon.json"), JSON.stringify({ port, pid: process.pid, token: "t", startedAt: 1 }));
      const c = controller({ bun: "/nonexistent/bun" });
      expect(await c.start()).toEqual({ state: "failed", code: "daemon_unreachable", detail: String(port) });
    } finally {
      server.close();
    }
  }, 10000);

  test("quit before start spawns nothing", async () => {
    const c = controller({ entry: await fakeDaemon("ok"), bun: process.execPath });
    const stopping = c.stop();
    expect(await c.start()).toMatchObject({ state: "failed", code: "stopped" });
    await stopping;
    await expect(readFile(join(home, "env.json"), "utf8")).rejects.toThrow(/ENOENT/);
  });

  test("a live pid with nothing on the recorded port is stale (pid reused): starts a new daemon", async () => {
    const port = await freePort();
    await writeFile(join(home, "daemon.json"), JSON.stringify({ port, pid: process.pid, token: "old", startedAt: 1 }));
    const c = controller({ entry: await fakeDaemon("ok"), bun: process.execPath });
    const status = await c.start();
    expect(status.state === "ready" && status.connection.owned && status.connection.token !== "old").toBe(true);
  });

  test("a stale daemon.json (dead pid) starts a new daemon", async () => {
    await writeFile(join(home, "daemon.json"), JSON.stringify({ port: 4321, pid: 999999, token: "old", startedAt: 1 }));
    const c = controller({ entry: await fakeDaemon("ok"), bun: process.execPath });
    const status = await c.start();
    expect(status.state === "ready" && status.connection.owned && status.connection.token !== "old").toBe(true);
  });

  test("CLI-234: while a CLI holds the start lock the app waits and attaches to the daemon it starts", async () => {
    // A live process (this test) holds the lock, as a CLI that is starting the daemon would.
    await writeFile(join(home, "daemon-start.lock"), String(process.pid));
    const c = controller({ bun: "/nonexistent/bun", allowedOrigins: [], startTimeoutMs: 5000 });
    const started = c.start();
    await new Promise((r) => setTimeout(r, 300));
    // The CLI's daemon comes up: something listens, daemon.json names it.
    const server = createNetServer(() => {}).listen(0, "127.0.0.1");
    await once(server, "listening");
    const port = (server.address() as AddressInfo).port;
    try {
      await writeFile(join(home, "daemon.json"), JSON.stringify({ port, pid: process.pid, token: "cli-token", startedAt: 1 }));
      const status = await started;
      expect(status).toMatchObject({ state: "ready", connection: { port, token: "cli-token", owned: false } });
    } finally {
      server.close();
    }
  });

  test("CLI-234: the app's own start hands the lock to its daemon, which keeps it; once that daemon is gone it is stale", async () => {
    const entry = join(home, "fake-lock.mjs");
    // Records the lock as it is while the daemon starts, then publishes daemon.json.
    await writeFile(
      entry,
      `import { readFileSync, writeFileSync } from "node:fs";
const home = process.env.GREMLIN_HOME;
setTimeout(() => {
  writeFileSync(home + "/lock-seen.txt", readFileSync(home + "/daemon-start.lock", "utf8"));
  writeFileSync(home + "/daemon.json", JSON.stringify({ port: Number(process.env.GREMLIN_PORT), pid: process.pid, token: process.env.GREMLIN_TOKEN, startedAt: Date.now() }));
}, 200);
process.on("SIGTERM", () => process.exit(0));
setInterval(() => {}, 1000);
`,
    );
    const c = controller({ entry, bun: process.execPath });
    const status = await c.start();
    expect(status.state).toBe("ready");
    if (status.state !== "ready") return;
    expect(await readFile(join(home, "lock-seen.txt"), "utf8")).toBe(String(status.connection.pid));
    expect(await readFile(join(home, "daemon-start.lock"), "utf8")).toBe(String(status.connection.pid));
    await c.stop();
    // The fake left its lock behind (a crash): a new start is not held up by it.
    expect((await controller({ entry: await fakeDaemon("ok"), bun: process.execPath }).start()).state).toBe("ready");
  });

  test("CLI-234: a start lock whose holder is gone does not keep the app from starting", async () => {
    await writeFile(join(home, "daemon-start.lock"), "999999");
    const c = controller({ entry: await fakeDaemon("ok"), bun: process.execPath });
    expect((await c.start()).state).toBe("ready");
  });

  test("failures come back as codes", async () => {
    await writeFile(join(home, "daemon.json"), "{not json");
    expect(await controller().start()).toMatchObject({ state: "failed", code: "info_invalid" });
    await rm(join(home, "daemon.json"));
    expect(await controller({ bun: "/nonexistent/bun" }).start()).toMatchObject({ state: "failed", code: "spawn_failed" });
    expect(await controller({ entry: await fakeDaemon("exit"), bun: process.execPath }).start()).toMatchObject({
      state: "failed",
      code: "exited_early",
      detail: "3",
    });
    const silent = controller({ entry: await fakeDaemon("silent"), bun: process.execPath, startTimeoutMs: 500 });
    expect(await silent.start()).toMatchObject({ state: "failed", code: "start_timeout" });
  });

  test.skipIf(!hasBun)("runs the real daemon and stops it on quit", async () => {
    const c = controller();
    const status = await c.start();
    expect(status.state).toBe("ready");
    if (status.state !== "ready") return;
    const info = JSON.parse(await readFile(daemonInfoPath({ GREMLIN_HOME: home }), "utf8"));
    expect(info.token).toBe(status.connection.token);
    expect(processAlive(info.pid)).toBe(true);
    // The daemon answers on its port: a WebSocket hello with the token gets `init` or an origin refusal
    // (GREMLIN_ALLOWED_ORIGINS lands with GUI-011); either way the server is up.
    const res = await fetch(`http://127.0.0.1:${status.connection.port}/`).catch((e: unknown) => e);
    expect(res).toBeInstanceOf(Response);
    await c.stop();
    expect(processAlive(info.pid)).toBe(false);
    await expect(readFile(daemonInfoPath({ GREMLIN_HOME: home }), "utf8")).rejects.toThrow(/ENOENT/);
  });

  test("the packaged app runs the compiled daemon from its resources, dev runs the sources", () => {
    expect(daemonLaunch({ isPackaged: true, appPath: "/A.app/Contents/Resources/app.asar", resourcesPath: "/A.app/Contents/Resources" })).toEqual({
      executable: "/A.app/Contents/Resources/daemon/code-gremlin-daemon",
    });
    expect(daemonLaunch({ isPackaged: false, appPath: "/repo/apps/desktop", resourcesPath: "/electron/Resources" })).toEqual({
      entry: "/repo/packages/daemon/src/index.ts",
    });
  });

  test("starts an executable daemon as is, without bun", async () => {
    const script = await fakeDaemon("ok");
    const executable = join(home, "fake-daemon");
    await writeFile(executable, `#!${process.execPath}\n${await readFile(script, "utf8")}`);
    await chmod(executable, 0o755);
    const c = controller({ executable, bun: "/nonexistent/bun" });
    const status = await c.start();
    expect(status).toMatchObject({ state: "ready", connection: { owned: true } });
    const env = JSON.parse(await readFile(join(home, "env.json"), "utf8"));
    expect(status.state === "ready" && status.connection.pid).toBe(env.pid);
    await c.stop();
    expect(processAlive(env.pid)).toBe(false);
  });

  test.skipIf(!existsSync(compiledDaemon))("runs the compiled daemon and stops it on quit", async () => {
    const c = controller({ executable: compiledDaemon, allowedOrigins: ["file://"] });
    const status = await c.start();
    expect(status.state).toBe("ready");
    if (status.state !== "ready") return;
    expect(processAlive(status.connection.pid)).toBe(true);
    const res = await fetch(`http://127.0.0.1:${status.connection.port}/`).catch((e: unknown) => e);
    expect(res).toBeInstanceOf(Response);
    await c.stop();
    expect(processAlive(status.connection.pid)).toBe(false);
  });
});
