// @vitest-environment node
// CLI-234 (docs/prd/cli.md Decisions): the app replaces an attached daemon of an older app version, idle at once, busy
// once it is idle. The controller part runs real processes (a fake old daemon, the fake new one); the policy part
// (`DaemonUpgrade`) runs on fakes.
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync, writeFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { SessionMeta } from "@code-gremlin/client";
import type { DaemonStatus, DaemonUpgradePhase } from "../shared/api";
import { DaemonController, freePort, isOlderVersion, processAlive, readDaemonInfo, type DaemonOptions } from "./daemon";
import { DaemonUpgrade, UPGRADE_RETRY_MS, daemonBusy } from "./daemonUpgrade";
import { takeStartLock } from "@code-gremlin/client/node";

let home: string;
let controllers: DaemonController[];
let children: ChildProcess[];

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "agent-upgrade-"));
  controllers = [];
  children = [];
});
afterEach(async () => {
  await Promise.all(controllers.map((c) => c.stop()));
  for (const child of children) if (child.exitCode === null) child.kill("SIGKILL");
  await rm(home, { recursive: true, force: true });
});

function controller(opts: Partial<DaemonOptions>) {
  // The fake old daemons have no `drain` (REL-240) and no other client: the controller may signal them unless a test says otherwise.
  const c = new DaemonController({ allowedOrigins: ["http://localhost:5173"], env: { ...process.env, GREMLIN_HOME: home }, drain: async () => ({ kind: "unsupported" }), foreignClients: async () => 0, gitUnder: async () => 0, legacyIdleGapMs: 10, ...opts } as DaemonOptions);
  controllers.push(c);
  return c;
}

/** The new daemon: writes daemon.json with this app's version on the port and token it is given. */
async function newDaemon(): Promise<string> {
  const file = join(home, "new-daemon.mjs");
  await writeFile(
    file,
    `import { writeFileSync, unlinkSync } from "node:fs";
import { createServer } from "node:http";
const home = process.env.GREMLIN_HOME;
const server = createServer().on("upgrade", (req, socket) => socket.end("HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\n\\r\\n"));
server.listen(Number(process.env.GREMLIN_PORT), "127.0.0.1", () => {
  writeFileSync(home + "/daemon.json", JSON.stringify({ port: Number(process.env.GREMLIN_PORT), pid: process.pid, token: process.env.GREMLIN_TOKEN, startedAt: Date.now(), version: "0.11.0" }));
});
process.on("SIGTERM", () => { try { unlinkSync(home + "/daemon.json"); } catch {} process.exit(0); });
`,
  );
  return file;
}

/**
 * An old daemon started elsewhere (by an older CLI): listens, writes daemon.json with `version` (none: from before
 * CLI-234). `stubborn`: ignores SIGTERM. `saveMs`: on SIGTERM it frees daemon.json and its port at once, then still
 * saves that long before it exits.
 */
async function oldDaemon(version: string | undefined, stubborn = false, saveMs = 0): Promise<{ pid: number; port: number; token: string }> {
  const port = await freePort();
  const file = join(home, "old-daemon.mjs");
  await writeFile(
    file,
    `import { writeFileSync, unlinkSync } from "node:fs";
import { createServer } from "node:http";
const home = process.env.GREMLIN_HOME;
const server = createServer().on("upgrade", (req, socket) => socket.end("HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\n\\r\\n"));
server.listen(${port}, "127.0.0.1", () => {
  writeFileSync(home + "/daemon.json", JSON.stringify({ port: ${port}, pid: process.pid, token: "old-token", startedAt: 1${version === undefined ? "" : `, version: ${JSON.stringify(version)}`} }));
});
process.on("SIGTERM", () => { if (${stubborn}) return; try { unlinkSync(home + "/daemon.json"); } catch {} server.close(); setTimeout(() => process.exit(0), ${saveMs}); });
`,
  );
  const child = spawn(process.execPath, [file], { env: { ...process.env, GREMLIN_HOME: home }, stdio: "ignore" });
  children.push(child);
  for (let i = 0; i < 100 && !existsSync(join(home, "daemon.json")); i++) await new Promise((r) => setTimeout(r, 50));
  return { pid: child.pid!, port, token: "old-token" };
}

test("versions: an older daemon or one without a version is older; the same, a newer or an unreadable one is not", () => {
  expect(isOlderVersion("0.10.3", "0.11.0")).toBe(true);
  expect(isOlderVersion("0.9.12", "0.10.0")).toBe(true);
  expect(isOlderVersion(undefined, "0.11.0")).toBe(true);
  expect(isOlderVersion("0.11.0", "0.11.0")).toBe(false);
  expect(isOlderVersion("0.12.0", "0.11.0")).toBe(false);
  expect(isOlderVersion("unknown", "0.11.0")).toBe(false);
  expect(isOlderVersion("0.10.0", "unknown")).toBe(false);
});

describe("DaemonController.upgrade", () => {
  test("REL-241: a daemon from before CLI-234 (no lock): the app holds the lock while it still saves, then hands it to its own", async () => {
    const old = await oldDaemon(undefined, false, 800);
    const c = controller({ appVersion: "0.11.1", entry: await newDaemon(), bun: process.execPath });
    await c.start();
    expect(c.outdated).toBe(true);
    const upgrading = c.upgrade();
    // The old daemon dropped daemon.json and its port and still saves: a parallel `gremlin` finds no daemon and tries the lock.
    for (let i = 0; i < 200 && existsSync(join(home, "daemon.json")); i++) await new Promise((r) => setTimeout(r, 10));
    expect(existsSync(join(home, "daemon.json"))).toBe(false);
    expect(processAlive(old.pid)).toBe(true);
    expect(await takeStartLock(home, 1)).toBeNull();
    const status = await upgrading;
    expect(status).toMatchObject({ state: "ready", connection: { owned: true, port: old.port } });
    expect(processAlive(old.pid)).toBe(false);
    // The new daemon holds it now.
    const pid = status.state === "ready" ? status.connection.pid : 0;
    expect((await readFile(join(home, "daemon-start.lock"), "utf8")).trim()).toBe(String(pid));
  });

  test("REL-241: an old daemon that does not stop in time is kept and the lock the app took goes back", async () => {
    await oldDaemon(undefined, true);
    const c = controller({ appVersion: "0.11.1", entry: await newDaemon(), bun: process.execPath, upgradeStopTimeoutMs: 300 });
    const before = await c.start();
    expect(await c.upgrade()).toEqual(before);
    expect(existsSync(join(home, "daemon-start.lock"))).toBe(false);
  });

  test("REL-241 (codex round 1): an old daemon whose last save outlasts the stop timeout keeps the lock held until it exits", async () => {
    const old = await oldDaemon(undefined, false, 1200);
    const c = controller({ appVersion: "0.11.1", entry: await newDaemon(), bun: process.execPath, upgradeStopTimeoutMs: 300 });
    const before = await c.start();
    expect(await c.upgrade()).toEqual(before);
    // The app stopped waiting; the old daemon still saves: no `gremlin` may take the lock yet.
    expect(processAlive(old.pid)).toBe(true);
    expect(await takeStartLock(home, 1)).toBeNull();
    for (let i = 0; i < 300 && processAlive(old.pid); i++) await new Promise((r) => setTimeout(r, 10));
    expect(processAlive(old.pid)).toBe(false);
    // Gone: the lock named it (codex round 2), so it is stale and free now.
    const lock = await takeStartLock(home);
    expect(lock).not.toBeNull();
    await lock!.release();
  });

  test("REL-241 (codex round 2): the app quitting while the old daemon still saves leaves the lock held by that daemon", async () => {
    const old = await oldDaemon(undefined, false, 1500);
    const c = controller({ appVersion: "0.11.1", entry: await newDaemon(), bun: process.execPath });
    await c.start();
    const upgrading = c.upgrade();
    for (let i = 0; i < 200 && existsSync(join(home, "daemon.json")); i++) await new Promise((r) => setTimeout(r, 10));
    expect(processAlive(old.pid)).toBe(true);
    void c.stop();
    expect(await upgrading).toMatchObject({ state: "failed", code: "stopped" });
    expect((await readFile(join(home, "daemon-start.lock"), "utf8")).trim()).toBe(String(old.pid));
    expect(await takeStartLock(home, 1)).toBeNull();
    for (let i = 0; i < 300 && processAlive(old.pid); i++) await new Promise((r) => setTimeout(r, 10));
    const lock = await takeStartLock(home);
    expect(lock).not.toBeNull();
    await lock!.release();
  });

  test("REL-241 (codex round 1): the lock is taken before the legacy idle checks, so they come right before the signal", async () => {
    await oldDaemon(undefined);
    let lockedAtCheck: boolean[] = [];
    const c = controller({
      appVersion: "0.11.1",
      entry: await newDaemon(),
      bun: process.execPath,
      foreignClients: async () => (lockedAtCheck.push(existsSync(join(home, "daemon-start.lock"))), 0),
    });
    await c.start();
    lockedAtCheck = [];
    expect(await c.upgrade()).toMatchObject({ state: "ready", connection: { owned: true } });
    expect(lockedAtCheck.length).toBeGreaterThan(0);
    expect(lockedAtCheck.every(Boolean)).toBe(true);
  });

  test("REL-242: a `gremlin` that takes the freed lock first starts the daemon; the app attaches to it and starts none", async () => {
    const old = await oldDaemon(undefined);
    const entry = await newDaemon();
    const cliPort = await freePort();
    let cli: ChildProcess | null = null;
    const c = controller({
      appVersion: "0.11.0",
      entry,
      bun: process.execPath,
      // Runs between the old daemon's exit and the app's start: the waiting CLI is faster.
      drain: async () => ({
        kind: "drained",
        release: () => {
          expect(processAlive(old.pid)).toBe(false);
          cli = spawn(process.execPath, [entry], { env: { ...process.env, GREMLIN_HOME: home, GREMLIN_PORT: String(cliPort), GREMLIN_TOKEN: "cli-token" }, stdio: "ignore" });
          children.push(cli);
          writeFileSync(join(home, "daemon-start.lock"), String(cli.pid));
        },
      }),
    });
    await c.start();
    const status = await c.upgrade();
    expect(status).toMatchObject({ state: "ready", connection: { owned: false, port: cliPort, token: "cli-token", pid: cli!.pid } });
    expect((await readFile(join(home, "daemon-start.lock"), "utf8")).trim()).toBe(String(cli!.pid));
  });

  test("REL-242: the lock names the old daemon before the idle checks: nothing but the signal follows the last one", async () => {
    const old = await oldDaemon(undefined);
    const holders: string[] = [];
    const c = controller({
      appVersion: "0.11.0",
      entry: await newDaemon(),
      bun: process.execPath,
      foreignClients: async () => (holders.push(await readFile(join(home, "daemon-start.lock"), "utf8")), 0),
    });
    await c.start();
    expect(await c.upgrade()).toMatchObject({ state: "ready", connection: { owned: true } });
    expect(holders).toEqual([String(old.pid), String(old.pid)]);
    // Refused by a check: the lock does not stay behind.
    await c.stop();
    await rm(join(home, "daemon-start.lock"), { force: true });
    const again = await oldDaemon(undefined);
    const d = controller({ appVersion: "0.11.0", entry: await newDaemon(), bun: process.execPath, foreignClients: async () => 1 });
    await d.start();
    expect(d.outdated).toBe(true);
    await d.upgrade();
    expect(processAlive(again.pid)).toBe(true);
    expect(existsSync(join(home, "daemon-start.lock"))).toBe(false);
  });

  test("REL-242: the lock cannot be taken or read, or another launcher has it: the old daemon is kept, a later try replaces it", async () => {
    const old = await oldDaemon(undefined);
    const c = controller({ appVersion: "0.11.0", entry: await newDaemon(), bun: process.execPath });
    const before = await c.start();
    const lock = join(home, "daemon-start.lock");
    const kept = async () => {
      expect(await c.upgrade()).toEqual(before);
      expect(processAlive(old.pid)).toBe(true);
    };
    // The folder cannot be written.
    await chmod(home, 0o500);
    try {
      await kept();
    } finally {
      await chmod(home, 0o700);
    }
    // The lock cannot be read.
    await mkdir(lock);
    await kept();
    await rm(lock, { recursive: true });
    // This test's process stands for a launcher that holds it.
    await writeFile(lock, String(process.pid));
    await kept();
    await rm(lock);
    expect(await c.upgrade()).toMatchObject({ state: "ready", connection: { owned: true } });
    expect(processAlive(old.pid)).toBe(false);
  });

  test("an attached daemon of an older version stops and the app's own takes its port and token", async () => {
    const old = await oldDaemon("0.10.3");
    const c = controller({ appVersion: "0.11.0", entry: await newDaemon(), bun: process.execPath });
    expect(await c.start()).toMatchObject({ state: "ready", connection: { owned: false, pid: old.pid } });
    expect(c.outdated).toBe(true);
    const status = await c.upgrade();
    expect(status).toMatchObject({ state: "ready", connection: { owned: true, port: old.port, token: old.token } });
    expect(processAlive(old.pid)).toBe(false);
    expect(c.outdated).toBe(false);
    expect((await readDaemonInfo(join(home, "daemon.json")))?.version).toBe("0.11.0");
    // The new daemon is the app's own: it goes on quit.
    const pid = status.state === "ready" ? status.connection.pid : 0;
    await c.stop();
    expect(processAlive(pid)).toBe(false);
  });

  test("a daemon from before CLI-234 (no version) is older too; one of the same version is left alone", async () => {
    await oldDaemon(undefined);
    const c = controller({ appVersion: "0.11.0", bun: "/nonexistent/bun" });
    await c.start();
    expect(c.outdated).toBe(true);
    await rm(join(home, "daemon.json"));
    for (const child of children) child.kill("SIGKILL");
    await once(children[0]!, "exit");

    const same = await oldDaemon("0.11.0");
    const d = controller({ appVersion: "0.11.0", bun: "/nonexistent/bun" });
    const status = await d.start();
    expect(d.outdated).toBe(false);
    // Nothing to replace: the status stays and the daemon runs on.
    expect(await d.upgrade()).toEqual(status);
    expect(processAlive(same.pid)).toBe(true);
    // Without the app's version nothing is outdated.
    const e = controller({ bun: "/nonexistent/bun" });
    await e.start();
    expect(e.outdated).toBe(false);
  });

  test("an old daemon that does not stop in time is kept, never killed", async () => {
    const old = await oldDaemon("0.10.3", true);
    const c = controller({ appVersion: "0.11.0", entry: await newDaemon(), bun: process.execPath, upgradeStopTimeoutMs: 400 });
    const before = await c.start();
    expect(await c.upgrade()).toEqual(before);
    expect(processAlive(old.pid)).toBe(true);
    expect(c.outdated).toBe(true);
  });

  test("work that started while the record was checked: nothing is signalled", async () => {
    const old = await oldDaemon("0.10.3");
    const c = controller({ appVersion: "0.11.0", entry: await newDaemon(), bun: process.execPath });
    const before = await c.start();
    expect(await c.upgrade(() => false)).toEqual(before);
    expect(processAlive(old.pid)).toBe(true);
    expect(c.outdated).toBe(true);
  });

  test("rediscover: the same address with another process takes the new record (its version)", async () => {
    const old = await oldDaemon("0.10.3");
    const c = controller({ appVersion: "0.11.0", bun: "/nonexistent/bun" });
    await c.start();
    expect(c.outdated).toBe(true);
    // Restarted on the same port and token by something else, now of this app's version.
    children[0]!.kill("SIGKILL");
    await once(children[0]!, "exit");
    const next = spawn(process.execPath, [await newDaemon()], { env: { ...process.env, GREMLIN_HOME: home, GREMLIN_PORT: String(old.port), GREMLIN_TOKEN: old.token }, stdio: "ignore" });
    children.push(next);
    for (let i = 0; i < 100; i++) {
      const info = await readDaemonInfo(join(home, "daemon.json")).catch(() => null);
      if (info?.pid === next.pid) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(await c.rediscover()).toMatchObject({ state: "ready", connection: { port: old.port, token: old.token, pid: next.pid, owned: false } });
    expect(c.outdated).toBe(false);
  });

  test("a daemon.json that names another daemon by now: nothing is signalled", async () => {
    const old = await oldDaemon("0.10.3");
    const c = controller({ appVersion: "0.11.0", entry: await newDaemon(), bun: process.execPath });
    const before = await c.start();
    const info = JSON.parse(await readFile(join(home, "daemon.json"), "utf8"));
    await writeFile(join(home, "daemon.json"), JSON.stringify({ ...info, token: "someone-else" }));
    expect(await c.upgrade()).toEqual(before);
    expect(processAlive(old.pid)).toBe(true);
  });

  // REL-240: the session list does not show a create in work; the daemon confirms it is idle, or the safe moment waits.
  test("drained: the old daemon is signalled while drained, and the drain is released after it exited", async () => {
    const old = await oldDaemon("0.10.3");
    const events: string[] = [];
    const c = controller({
      appVersion: "0.11.0",
      entry: await newDaemon(),
      bun: process.execPath,
      drain: async () => {
        events.push("drain");
        return { kind: "drained", release: () => events.push(`release alive=${processAlive(old.pid)}`) };
      },
      foreignClients: async () => {
        events.push("lsof");
        return 0;
      },
    });
    await c.start();
    expect(await c.upgrade()).toMatchObject({ state: "ready", connection: { owned: true, port: old.port } });
    expect(events).toEqual(["drain", "release alive=false"]);
  });

  test("busy or no answer from drain: nothing is signalled", async () => {
    const old = await oldDaemon("0.10.3");
    for (const result of [{ kind: "busy" as const }, { kind: "failed" as const, reason: "timeout" }]) {
      const c = controller({ appVersion: "0.11.0", entry: await newDaemon(), bun: process.execPath, drain: async () => result });
      const before = await c.start();
      expect(await c.upgrade()).toEqual(before);
      expect(processAlive(old.pid)).toBe(true);
      expect(c.outdated).toBe(true);
    }
  });

  test("a drained daemon that did not stop takes work again: the drain is released", async () => {
    const old = await oldDaemon("0.10.3", true);
    let released = 0;
    const c = controller({ appVersion: "0.11.0", entry: await newDaemon(), bun: process.execPath, upgradeStopTimeoutMs: 300, drain: async () => ({ kind: "drained", release: () => released++ }) });
    const before = await c.start();
    expect(await c.upgrade()).toEqual(before);
    expect(processAlive(old.pid)).toBe(true);
    expect(released).toBe(1);
  });

  test("a daemon without drain: each look checks git first and the clients last, right before the signal", async () => {
    await oldDaemon("0.10.3");
    const order: string[] = [];
    const c = controller({
      appVersion: "0.11.0",
      entry: await newDaemon(),
      bun: process.execPath,
      gitUnder: async () => (order.push("git"), 0),
      foreignClients: async () => (order.push("clients"), 0),
    });
    await c.start();
    expect(await c.upgrade()).toMatchObject({ state: "ready", connection: { owned: true } });
    expect(order).toEqual(["git", "clients", "git", "clients"]);
  });

  test("a daemon without drain running git (a create whose CLI left), now or at the second look: kept", async () => {
    const old = await oldDaemon("0.10.3");
    for (const answers of [[1], [0, 1], [null]]) {
      const queue = [...answers];
      const pids: number[] = [];
      const c = controller({
        appVersion: "0.11.0",
        entry: await newDaemon(),
        bun: process.execPath,
        gitUnder: async (pid) => {
          pids.push(pid);
          return queue.length > 0 ? queue.shift()! : 0;
        },
      });
      const before = await c.start();
      expect(await c.upgrade()).toEqual(before);
      expect(processAlive(old.pid)).toBe(true);
      expect(pids.every((p) => p === old.pid)).toBe(true);
    }
  });

  test("a daemon without drain: replaced only when no other process is connected to it", async () => {
    const old = await oldDaemon("0.10.3");
    for (const others of [1, null]) {
      const c = controller({ appVersion: "0.11.0", entry: await newDaemon(), bun: process.execPath, foreignClients: async () => others });
      const before = await c.start();
      expect(await c.upgrade()).toEqual(before);
      expect(processAlive(old.pid)).toBe(true);
    }
    const ports: number[] = [];
    const c = controller({
      appVersion: "0.11.0",
      entry: await newDaemon(),
      bun: process.execPath,
      foreignClients: async (port) => {
        ports.push(port);
        return 0;
      },
    });
    await c.start();
    expect(await c.upgrade()).toMatchObject({ state: "ready", connection: { owned: true } });
    // Two looks a moment apart (codex round 1).
    expect(ports).toEqual([old.port, old.port]);
    expect(processAlive(old.pid)).toBe(false);
  });
});

describe("DaemonUpgrade", () => {
  const session = (status: SessionMeta["status"], extra: Partial<SessionMeta> = {}) => ({ id: `s-${status}`, status, ...extra }) as SessionMeta;
  const ready: DaemonStatus = { state: "ready", connection: { url: "ws://127.0.0.1:1", port: 1, token: "t", owned: true, pid: 2 } };

  function setup(opts: { outdated?: boolean; result?: () => Promise<DaemonStatus>; onUpgrade?: (stillIdle: () => boolean) => void } = {}) {
    let outdated = opts.outdated ?? true;
    let now = 0;
    const phases: { phase: DaemonUpgradePhase; status?: DaemonStatus }[] = [];
    const later: { fn: () => void; ms: number }[] = [];
    let upgrades = 0;
    const u = new DaemonUpgrade({
      outdated: () => outdated,
      upgrade: async (stillIdle) => {
        upgrades++;
        opts.onUpgrade?.(stillIdle);
        const status = opts.result ? await opts.result() : ready;
        if (status.state === "ready" && status.connection.owned) outdated = false;
        return status;
      },
      onPhase: (phase, status) => phases.push(status ? { phase, status } : { phase }),
      now: () => now,
      later: (fn, ms) => later.push({ fn, ms }),
    });
    return {
      u,
      phases,
      later,
      upgrades: () => upgrades,
      setOutdated: (v: boolean) => (outdated = v),
      advance: (ms: number) => (now += ms),
    };
  }

  test("busy: running, queued or waiting turns and chips, and compactions; done, error and stopped are not", () => {
    expect(daemonBusy([session("running")])).toBe(true);
    expect(daemonBusy([session("queued")])).toBe(true);
    expect(daemonBusy([session("waiting")])).toBe(true);
    expect(daemonBusy([session("done", { compacting: true } as unknown as Partial<SessionMeta>)])).toBe(true);
    expect(daemonBusy([session("done", { subagents: [{ status: "running" }] } as unknown as Partial<SessionMeta>)])).toBe(true);
    expect(daemonBusy([session("done"), session("error"), session("stopped")])).toBe(false);
  });

  test("idle older daemon: restarted at once, the windows get the new status", async () => {
    const t = setup();
    t.u.sessions([session("done")]);
    expect(t.u.current()).toBe("restarting");
    await new Promise((r) => setTimeout(r, 0));
    expect(t.upgrades()).toBe(1);
    expect(t.phases).toEqual([{ phase: "restarting" }, { phase: null, status: ready }]);
    expect(t.u.current()).toBeNull();
    // Later updates from the new daemon change nothing.
    t.u.sessions([session("done")]);
    expect(t.upgrades()).toBe(1);
  });

  test("busy older daemon: waits, then restarts as soon as its work is done", async () => {
    const t = setup();
    t.u.sessions([session("running")]);
    t.u.sessions([session("done", { subagents: [{ status: "queued" }] } as unknown as Partial<SessionMeta>)]);
    expect(t.upgrades()).toBe(0);
    expect(t.u.current()).toBe("waiting");
    t.u.sessions([session("done")]);
    await new Promise((r) => setTimeout(r, 0));
    expect(t.upgrades()).toBe(1);
    expect(t.phases.map((p) => p.phase)).toEqual(["waiting", "restarting", null]);
  });

  test("the restart asks the latest session list right before the signal", async () => {
    let check: (() => boolean) | null = null;
    const t = setup({ onUpgrade: (stillIdle) => (check = stillIdle) });
    t.u.sessions([session("done")]);
    expect(check!()).toBe(true);
    // A CLI prompt starts while the record is read: the update comes, the check sees it.
    t.u.sessions([session("running")]);
    expect(check!()).toBe(false);
  });

  test("a daemon of this version: no phase, no restart", () => {
    const t = setup({ outdated: false });
    t.u.sessions([session("done")]);
    expect(t.upgrades()).toBe(0);
    expect(t.phases).toEqual([]);
  });

  test("a restart that kept the old daemon: waits a minute, then tries again by itself", async () => {
    const stillOld: DaemonStatus = { state: "ready", connection: { ...(ready as Extract<DaemonStatus, { state: "ready" }>).connection, owned: false } };
    const t = setup({ result: async () => stillOld });
    t.u.sessions([session("done")]);
    await new Promise((r) => setTimeout(r, 0));
    expect(t.u.current()).toBe("waiting");
    // Updates within the pause do not try again.
    t.u.sessions([session("done")]);
    expect(t.upgrades()).toBe(1);
    expect(t.later).toHaveLength(1);
    expect(t.later[0]!.ms).toBe(UPGRADE_RETRY_MS);
    t.advance(UPGRADE_RETRY_MS);
    t.later[0]!.fn();
    expect(t.upgrades()).toBe(2);
  });
});
