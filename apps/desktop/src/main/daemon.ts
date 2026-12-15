// Starts the daemon for the app or attaches to a running one (docs/prd/gui.md, Decisions):
// a live `GREMLIN_HOME/daemon.json` means a daemon is already up, and the app uses its port and token;
// otherwise the app starts the daemon (in dev `bun packages/daemon/src/index.ts`, in the packaged app
// the compiled daemon from its resources, see `daemonLaunch`) with GREMLIN_TOKEN, GREMLIN_PORT and
// GREMLIN_ALLOWED_ORIGINS, waits for the daemon to publish daemon.json, and stops it on quit. A start holds the start
// lock of GREMLIN_HOME, which the CLI takes too and the daemon keeps while it runs (CLI-234): a daemon a CLI is
// starting, or one still stopping, is waited for, not doubled.
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { request } from "node:http";
import { connect, createServer } from "node:net";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { hostPlatform, migrateBeforeLock, startLockHolder, takeStartLock, type DaemonTarget, type StartLock } from "@code-gremlin/client/node";
import type { DaemonConnection, DaemonErrorCode, DaemonStatus } from "../shared/api";
import { drainDaemon, foreignClients, gitDescendants, type DrainResult } from "./daemonDrain";
import { desktopPlatform } from "./platform";

/** The record a running daemon keeps in `GREMLIN_HOME/daemon.json` (packages/daemon/src/daemon-info.ts). */
export interface DaemonInfo {
  port: number;
  pid: number;
  token: string;
  startedAt: number;
  /** The app version of the daemon (CLI-234); absent from daemons before it. */
  version?: string;
}

export function gremlinHome(env: NodeJS.ProcessEnv): string {
  return env.GREMLIN_HOME ? env.GREMLIN_HOME : join(homedir(), ".code-gremlin");
}

export function daemonInfoPath(env: NodeJS.ProcessEnv): string {
  return join(gremlinHome(env), "daemon.json");
}

export class InvalidDaemonInfo extends Error {}

/** Same checks as the daemon's readDaemonInfo: `null` when there is no file. */
export async function readDaemonInfo(path: string): Promise<DaemonInfo | null> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  let d: Partial<DaemonInfo> | null;
  try {
    d = JSON.parse(text) as Partial<DaemonInfo> | null;
  } catch {
    throw new InvalidDaemonInfo(path);
  }
  if (
    !d ||
    typeof d !== "object" ||
    !Number.isInteger(d.port) ||
    d.port! < 1 ||
    d.port! > 65535 ||
    !Number.isInteger(d.pid) ||
    d.pid! < 1 ||
    typeof d.token !== "string" ||
    !d.token ||
    typeof d.startedAt !== "number"
  ) {
    throw new InvalidDaemonInfo(path);
  }
  return { port: d.port!, pid: d.pid!, token: d.token, startedAt: d.startedAt, ...(typeof d.version === "string" && d.version ? { version: d.version } : {}) };
}

/** Major, minor and patch of a version such as "0.10.3" (a pre-release suffix is ignored), or null. */
function versionParts(v: string): [number, number, number] | null {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(v);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/**
 * Whether a daemon of version `daemon` belongs to an older app than `app` (CLI-234). A daemon with no version is
 * from before CLI-234, so older; a version that cannot be read (or an app version that cannot) is never older.
 */
export function isOlderVersion(daemon: string | undefined, app: string): boolean {
  const a = versionParts(app);
  if (!a) return false;
  if (daemon === undefined) return true;
  const d = versionParts(daemon);
  if (!d) return false;
  for (let i = 0; i < 3; i++) if (d[i] !== a[i]) return d[i]! < a[i]!;
  return false;
}

/** Whether a process with this pid exists (`EPERM`: it does, owned by someone else). */
export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Whether something accepts TCP connections on 127.0.0.1:port within the timeout. */
export function portOpen(port: number, timeoutMs = 1000): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: "127.0.0.1", port });
    const done = (open: boolean) => {
      socket.destroy();
      resolve(open);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

/**
 * A record is live when its process exists and its port accepts connections: after an unclean exit
 * the OS may give the pid to another process, and then nothing listens on the recorded port.
 */
async function isLive(info: DaemonInfo): Promise<boolean> {
  return processAlive(info.pid) && (await portOpen(info.port));
}

/**
 * Whether the daemon on this port accepts a WebSocket from `origin`: a handshake with that Origin
 * header gets 101 ("accepted"), a refused origin an HTTP response such as 403 ("rejected"); no
 * answer in time or a connection error is "unreachable", which is not a refusal.
 */
export function acceptsOrigin(port: number, origin: string, timeoutMs = 2000): Promise<"accepted" | "rejected" | "unreachable"> {
  return new Promise((resolve) => {
    const req = request({
      host: "127.0.0.1",
      port,
      // Straight to 127.0.0.1: never through an HTTP proxy from the environment.
      agent: false,
      path: "/",
      timeout: timeoutMs,
      headers: {
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": randomBytes(16).toString("base64"),
        Origin: origin,
      },
    });
    req.once("upgrade", (_res, socket) => {
      socket.destroy();
      resolve("accepted");
    });
    req.once("response", (res) => {
      res.resume();
      resolve("rejected");
    });
    req.once("timeout", () => req.destroy());
    req.once("error", () => resolve("unreachable"));
    req.end();
  });
}

/** A free TCP port on 127.0.0.1: `port` when it can be bound, otherwise one the OS picks. */
export function freePort(port = 0): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once("error", (err) => (port ? resolve(freePort()) : reject(err)));
    srv.listen(port, "127.0.0.1", () => {
      const addr = srv.address();
      srv.close(() => (addr && typeof addr === "object" ? resolve(addr.port) : reject(new Error("no port"))));
    });
  });
}

/** Name of the compiled daemon in the packaged app's resources (`Contents/Resources/daemon/`). */
export const DAEMON_EXECUTABLE = desktopPlatform.daemonExecutable;

/** How the app starts its daemon: the sources with bun, or a compiled executable. */
export type DaemonLaunch = { entry: string; executable?: undefined } | { executable: string; entry?: undefined };

/**
 * The packaged app runs the daemon compiled into one executable (`packages/daemon/scripts/compile.ts`)
 * from its resources: no repository, Bun or Node on the machine. In dev the app runs from apps/desktop,
 * and the daemon sources are two levels up.
 */
export function daemonLaunch(app: { isPackaged: boolean; appPath: string; resourcesPath: string }): DaemonLaunch {
  return app.isPackaged
    ? { executable: join(app.resourcesPath, "daemon", DAEMON_EXECUTABLE) }
    : { entry: join(app.appPath, "../../packages/daemon/src/index.ts") };
}

/** The command that runs the daemon's entry (bin.ts) with arguments of its own. */
export function daemonCommand(launch: DaemonLaunch, bun = process.env.GREMLIN_BUN ?? "bun"): [string, ...string[]] {
  return launch.executable !== undefined ? [launch.executable] : [bun, join(dirname(launch.entry), "bin.ts")];
}

export type DaemonOptions = DaemonLaunch & {
  /** Command that runs `entry`; `bun` by default (GREMLIN_BUN overrides). Not used with `executable`. */
  bun?: string;
  /** Origins the daemon accepts WebSocket connections from (the renderer's). */
  allowedOrigins: readonly string[];
  /** Environment of the app; GREMLIN_HOME in it is respected. */
  env?: NodeJS.ProcessEnv;
  /** How long to wait for daemon.json from the started daemon. */
  startTimeoutMs?: number;
  /** Daemon stdout and stderr lines. */
  log?(line: string): void;
  /**
   * The app's version (CLI-234): an attached daemon of an older one is `outdated`, and `upgrade()` replaces it.
   * Without it nothing is outdated.
   */
  appVersion?: string;
  /** How long `upgrade()` waits for the old daemon to exit after SIGTERM before it gives up (it never kills it). */
  upgradeStopTimeoutMs?: number;
  /**
   * Asks the old daemon to drain before `upgrade()` signals it (REL-240, daemonDrain.ts). Default `drainDaemon`; tests
   * pass their own.
   */
  drain?: (conn: { port: number; token: string }) => Promise<DrainResult>;
  /**
   * For a daemon without `drain`: how many processes other than this app hold a connection to its port (null: cannot
   * tell). Default `foreignClients` with `ownPids`.
   */
  foreignClients?: (port: number) => Promise<number | null>;
  /** The app's own processes (main, renderers, the network service): their connections to the daemon are the app's. */
  ownPids?: () => number[];
  /** For a daemon without `drain`: how many git processes run under it (null: cannot tell). Default `gitDescendants`. */
  gitUnder?: (pid: number) => Promise<number | null>;
  /** Asks a daemon to stop as a normal stop. Default: the system's way (`HostPlatform.stopDaemon`, SIGTERM on macOS). */
  stopDaemon?: (target: DaemonTarget) => Promise<boolean>;
  /** The pause between the two looks at a daemon without `drain`. Default 1000 ms. */
  legacyIdleGapMs?: number;
};

class DaemonFailure extends Error {
  constructor(
    readonly code: DaemonErrorCode,
    readonly detail?: string,
  ) {
    super(detail ? `${code}: ${detail}` : code);
  }
}

const POLL_MS = 100;
const STOP_TIMEOUT_MS = 5000;

/**
 * Owns the app's daemon. `start()` attaches or spawns once; `stop()` stops only a daemon this
 * instance spawned.
 */
export class DaemonController {
  private child: ChildProcess | null = null;
  /** The token `child` was started with: a request to stop it proves itself with it (`HostPlatform.stopDaemon`). */
  private childToken = "";
  private exited: Promise<void> | null = null;
  private status: Promise<DaemonStatus> | null = null;
  private stopping = false;
  /** Port and token of the daemon being restarted: the new one takes them, so clients reconnect as they are. */
  private reuse: { port: number; token: string } | null = null;
  private restarting: Promise<DaemonStatus> | null = null;
  /** The record of the daemon the app attached to, while that is the current daemon (CLI-234: its version). */
  private attachedInfo: DaemonInfo | null = null;

  constructor(private readonly opts: DaemonOptions) {}

  private get env(): NodeJS.ProcessEnv {
    return this.opts.env ?? process.env;
  }

  /**
   * Resolves once the daemon is usable or failed. A ready result is kept; after a failure the next
   * call tries again (the daemon may answer now), unless the app is quitting.
   */
  start(): Promise<DaemonStatus> {
    if (this.status) return this.status;
    const status = this.resolve().then(
      (connection): DaemonStatus => ({ state: "ready", connection }),
      (err: unknown): DaemonStatus => {
        if (!this.stopping && this.status === status) this.status = null;
        if (err instanceof DaemonFailure) return { state: "failed", code: err.code, detail: err.detail };
        return { state: "failed", code: "spawn_failed", detail: String(err) };
      },
    );
    this.status = status;
    return status;
  }

  private async resolve(): Promise<DaemonConnection> {
    const path = daemonInfoPath(this.env);
    const deadline = Date.now() + (this.opts.startTimeoutMs ?? 15000);
    let migrated = false;
    for (;;) {
      // A record whose process is gone (or whose port is dead) is stale: the daemon died without
      // cleaning up. Start a new one. Two app instances never race here: main holds the
      // single-instance lock (src/main/index.ts); the CLI takes the start lock below too (CLI-234).
      const info = await liveInfo(path);
      if (info) return this.attach(info);
      if (this.stopping) throw new DaemonFailure("stopped");
      // The old version's default folder moves first (GUI-018): the lock makes the new folder, and the daemon would
      // then leave the old data behind.
      if (!this.env.GREMLIN_HOME && !migrated) {
        const blocked = await migrateBeforeLock(gremlinHome(this.env));
        if (blocked) throw new DaemonFailure("spawn_failed", blocked);
        migrated = true;
      }
      const lock = await takeStartLock(gremlinHome(this.env));
      if (lock) {
        // The lock stays with the started daemon, which removes it when it stops; it goes back only if nothing started.
        let started = false;
        try {
          // A CLI may have finished its start between our read and the lock.
          const again = await liveInfo(path);
          if (again) return await this.attach(again);
          const connection = await this.spawn(path, (pid) => lock.setHolder(pid));
          started = true;
          return connection;
        } finally {
          if (!started) await lock.release();
        }
      }
      // A CLI is starting the daemon: its daemon.json comes soon, and the app attaches to it.
      if (Date.now() > deadline) throw new DaemonFailure("start_timeout", path);
      await new Promise((r) => setTimeout(r, POLL_MS));
    }
  }

  private async attach(info: DaemonInfo): Promise<DaemonConnection> {
    // A daemon started elsewhere (`pnpm daemon`, an older dev server port) may not allow this
    // renderer; say so instead of handing out an address the renderer cannot use.
    const origin = this.opts.allowedOrigins[0];
    const answer = origin ? await acceptsOrigin(info.port, origin) : "accepted";
    if (answer === "rejected") throw new DaemonFailure("origin_rejected", origin);
    if (answer === "unreachable") throw new DaemonFailure("daemon_unreachable", String(info.port));
    this.attachedInfo = info;
    return connectionOf(info, false);
  }

  private async spawn(infoPath: string, onSpawned: (pid: number) => Promise<void>): Promise<DaemonConnection> {
    const reuse = this.reuse;
    this.reuse = null;
    const port = await freePort(reuse?.port);
    // Quit may have come while we were reading daemon.json or picking a port.
    if (this.stopping) throw new DaemonFailure("stopped");
    // The old token goes only with the old port: a daemon on another port gets a fresh one.
    const token = reuse && port === reuse.port ? reuse.token : randomBytes(32).toString("hex");
    const [file, args] =
      this.opts.executable !== undefined
        ? [this.opts.executable, []]
        : [this.opts.bun ?? this.env.GREMLIN_BUN ?? "bun", [this.opts.entry]];
    const child = spawn(file, args, {
      env: {
        ...this.env,
        GREMLIN_TOKEN: token,
        GREMLIN_PORT: String(port),
        GREMLIN_ALLOWED_ORIGINS: this.opts.allowedOrigins.join(","),
      },
      stdio: ["ignore", "pipe", "pipe"],
      // Windows: no console window of its own.
      windowsHide: true,
    });
    this.child = child;
    this.childToken = token;
    for (const stream of [child.stdout, child.stderr]) {
      stream?.setEncoding("utf8");
      stream?.on("data", (chunk: string) => {
        for (const line of chunk.split("\n")) if (line) this.opts.log?.(line);
      });
    }
    const failed: { reason: DaemonFailure | null } = { reason: null };
    this.exited = new Promise((resolve) => {
      child.once("error", (err) => {
        failed.reason = new DaemonFailure("spawn_failed", err.message);
        if (this.child === child) this.child = null;
        resolve();
      });
      child.once("exit", (code, signal) => {
        failed.reason ??= new DaemonFailure("exited_early", signal ?? String(code));
        if (this.child === child) this.child = null;
        resolve();
      });
    });

    // The start lock now names the daemon: if the app dies mid-start, no CLI starts a second one meanwhile.
    if (child.pid !== undefined) await onSpawned(child.pid);
    const deadline = Date.now() + (this.opts.startTimeoutMs ?? 15000);
    for (;;) {
      if (failed.reason) throw failed.reason;
      let info: DaemonInfo | null = null;
      try {
        info = await readDaemonInfo(infoPath);
      } catch {
        // Not written completely yet: the daemon writes a temp file and renames it, so retry.
      }
      // Our daemon is the spawned process itself (bun or the executable): it writes its own pid.
      if (info && info.pid === child.pid && info.token === token) {
        this.attachedInfo = null;
        return connectionOf(info, true);
      }
      if (this.stopping) {
        await this.kill();
        throw new DaemonFailure("stopped");
      }
      if (Date.now() > deadline) {
        await this.kill();
        throw new DaemonFailure("start_timeout", infoPath);
      }
      await new Promise((r) => setTimeout(r, POLL_MS));
    }
  }

  /**
   * «Перезапустить демон» (DESIGN-SPEC 9.3, GUI-015): stops the daemon this app started (or finds it
   * gone) and starts a new one on the same port with the same token when the port is free, so the
   * renderer's client reconnects without a new address. A daemon the app attached to is not the
   * app's to restart: its status is returned as it is. Calls during a restart share it.
   */
  /** The status for a window that asks now: the result of a restart under way, else `start()`. */
  current(): Promise<DaemonStatus> {
    return this.restarting ?? this.start();
  }

  restart(): Promise<DaemonStatus> {
    if (this.stopping) return Promise.resolve({ state: "failed", code: "stopped" });
    this.restarting ??= this.doRestart().finally(() => (this.restarting = null));
    return this.restarting;
  }

  private async doRestart(): Promise<DaemonStatus> {
    const current = this.status ? await this.status : null;
    if (current?.state === "ready" && !current.connection.owned) return current;
    await this.kill();
    if (this.stopping) return { state: "failed", code: "stopped" };
    if (current?.state === "ready") this.reuse = { port: current.connection.port, token: current.connection.token };
    this.status = null;
    try {
      return await this.start();
    } finally {
      this.reuse = null;
    }
  }

  /**
   * The daemon the app attached to belongs to an older app version (CLI-234, docs/prd/cli.md Decisions): a daemon a
   * CLI of the older app started. Main replaces it with `upgrade()` once it is idle. Never true for the app's own.
   */
  get outdated(): boolean {
    const info = this.attachedInfo;
    return !!info && !!this.opts.appVersion && !this.stopping && isOlderVersion(info.version, this.opts.appVersion);
  }

  /**
   * Replaces an outdated attached daemon (CLI-234): SIGTERM (a request on Windows), which the daemon handles as a normal stop (it saves its
   * sessions and frees daemon.json and the start lock), then a daemon of this app on the same port with the same token
   * when the port is free, so clients reconnect as they are. The new daemon is the app's own from then on. The caller
   * checks that nothing runs; `stillIdle` is asked once more right before the signal (the daemon is an older one, so
   * it has no command to check and stop in one step). A daemon that does not exit in time is left alone and stays the current one. Calls
   * during a restart share it.
   */
  upgrade(stillIdle: () => boolean = () => true): Promise<DaemonStatus> {
    if (this.stopping) return Promise.resolve({ state: "failed", code: "stopped" });
    this.restarting ??= this.doUpgrade(stillIdle).finally(() => (this.restarting = null));
    return this.restarting;
  }

  private async doUpgrade(stillIdle: () => boolean): Promise<DaemonStatus> {
    const current = this.status ? await this.status : null;
    const info = this.attachedInfo;
    if (!current || current.state !== "ready" || current.connection.owned || !info || !this.outdated) return current ?? this.start();
    // The record must still name this daemon, live: a pid seen minutes ago may belong to another process by now.
    let live: DaemonInfo | null;
    try {
      live = await liveInfo(daemonInfoPath(this.env));
    } catch {
      return current;
    }
    if (live && (live.pid !== info.pid || live.token !== info.token)) return current;
    if (live) {
      // Work may have started while the record was read and the port probed.
      if (!stillIdle()) return current;
      /**
       * A daemon from before CLI-234 holds no start lock (REL-241): the app takes it for it before the signal, in that
       * daemon's name (`oldDaemonLock`), so a `gremlin` started while the old one still saves waits instead of starting a
       * second daemon. The lock names the old daemon while it lives, also if the app quits before it exits, and is stale
       * (free) once it is gone. A newer daemon holds the lock itself and frees it after its last save. All of it before
       * the idle checks (REL-242), so the last of them comes right before the signal.
       */
      const locked = await this.oldDaemonLock(info);
      if (!locked) return current;
      let lock: StartLock | null = locked.lock;
      let drained: { release(): void } | null = null;
      try {
        if (!stillIdle()) return current;
        // The session list does not show a request still in work (a create making its worktree): the daemon itself
        // confirms it is idle and stops taking work (REL-240), or, older, the safe moment is waited for.
        drained = await this.confirmIdle(info);
        if (!drained) return current;
        if (!stillIdle()) return current;
        if (!(await (this.opts.stopDaemon ?? hostPlatform.stopDaemon)({ pid: info.pid, token: info.token }))) {
          // Not ours to signal, or on Windows started by an administrator's terminal: its pipe is closed to this app.
          this.opts.log?.(`older daemon ${info.pid} could not be asked to stop: keeping it`);
          return current;
        }
        const deadline = Date.now() + (this.opts.upgradeStopTimeoutMs ?? 30_000);
        while (processAlive(info.pid)) {
          if (this.stopping) return { state: "failed", code: "stopped" };
          if (Date.now() > deadline) {
            this.opts.log?.(`older daemon ${info.pid} did not stop in time: keeping it`);
            // Its shutdown is under way (it gave up daemon.json) but its last save takes longer (codex round 1): the lock,
            // which names it, stays until the process is gone, so no `gremlin` starts a second daemon over the same data.
            if (lock && !(await liveInfo(daemonInfoPath(this.env)).catch(() => null))) lock = null;
            return current;
          }
          await new Promise((r) => setTimeout(r, POLL_MS));
        }
        // Gone, and the lock that names it is stale: whoever takes it first starts the next daemon (REL-242). The start
        // below asks for it like any launcher and attaches to a waiting `gremlin`'s daemon when that one won. Not given
        // back here: it may be another launcher's already.
        lock = null;
      } finally {
        // Gone: nothing to release. Kept (it did not stop): it takes work again.
        drained?.release();
        // The old daemon stays (not idle, refused): given back. Quitting while the old daemon still saves (codex round 2): kept, it
        // names that daemon.
        if (lock && !(this.stopping && processAlive(info.pid))) await lock.release();
      }
    }
    if (this.stopping) return { state: "failed", code: "stopped" };
    this.attachedInfo = null;
    this.reuse = { port: info.port, token: info.token };
    this.status = null;
    try {
      return await this.start();
    } finally {
      this.reuse = null;
    }
  }

  /**
   * The start lock before an old daemon is stopped (REL-241): `lock`, taken now and named after the daemon `info`, or null
   * when that daemon holds it itself. Null in place of both (REL-242): the lock could not be taken or read, or another
   * process has it; the old daemon is kept and the replacement tried again later.
   */
  private async oldDaemonLock(info: DaemonInfo): Promise<{ lock: StartLock | null } | null> {
    const home = gremlinHome(this.env);
    let lock: StartLock | null = null;
    let why: string;
    try {
      lock = await takeStartLock(home);
      if (lock) await lock.setHolder(info.pid);
      const holder = await startLockHolder(home);
      if (holder === info.pid) return { lock };
      why = `the start lock is held by ${holder}`;
    } catch (err) {
      why = `the start lock failed: ${err instanceof Error ? err.message : String(err)}`;
    }
    await lock?.release();
    this.opts.log?.(`older daemon ${info.pid}: ${why}: restart later`);
    return null;
  }

  /**
   * Whether the old daemon may be signalled now (REL-240, daemonDrain.ts): it drained (it confirmed nothing is in work and
   * takes no more until `release`), or it has no drain, no process but this app is connected to it and no git runs under
   * it (two looks a moment apart).
   * Null: not now.
   */
  private async confirmIdle(info: DaemonInfo): Promise<{ release(): void } | null> {
    const result = await (this.opts.drain ?? drainDaemon)({ port: info.port, token: info.token });
    if (result.kind === "drained") return result;
    if (result.kind !== "unsupported") {
      this.opts.log?.(`older daemon ${info.pid} is not idle (${result.kind === "busy" ? "work in progress" : result.reason}): restart later`);
      return null;
    }
    // No drain: the safe moment (daemonDrain.ts), seen twice a moment apart.
    const clients = this.opts.foreignClients ?? ((port: number) => foreignClients(port, [process.pid, ...(this.opts.ownPids?.() ?? [])]));
    const gitUnder = this.opts.gitUnder ?? gitDescendants;
    for (let look = 0; look < 2; look++) {
      if (look > 0) await new Promise((r) => setTimeout(r, this.opts.legacyIdleGapMs ?? 1000));
      // git first, the clients last (codex round 2): a CLI that connects while git is looked at is still seen, and the
      // signal follows the last look with no other wait than the session list's check.
      const git = await gitUnder(info.pid);
      if (git !== 0) {
        this.opts.log?.(`older daemon ${info.pid} ${git === null ? "may be running git" : "is running git"}: restart later`);
        return null;
      }
      const others = await clients(info.port);
      if (others !== 0) {
        this.opts.log?.(`older daemon ${info.pid} has ${others === null ? "an unknown number of" : others} other client(s): restart later`);
        return null;
      }
    }
    return { release: () => {} };
  }

  /**
   * «Повторить» with a daemon the app attached to (GUI-015): that daemon may have come back with
   * another port or token (restarted outside the app), so its daemon.json is read again. A live one
   * that accepts the renderer becomes the address; otherwise (or for the app's own daemon) the
   * current status stays. Never starts a daemon.
   */
  async rediscover(): Promise<DaemonStatus> {
    const current = this.status ? await this.status : null;
    if (!current || current.state !== "ready" || current.connection.owned || this.stopping) return current ?? this.start();
    let info: DaemonInfo | null;
    try {
      info = await readDaemonInfo(daemonInfoPath(this.env));
    } catch {
      return current;
    }
    if (!info || !(await isLive(info))) return current;
    if (info.port === current.connection.port && info.token === current.connection.token) {
      // The same address, maybe another process (restarted on the same port and token): the client keeps its
      // connection, but the record (pid, version: CLI-234) is the new one's.
      if (info.pid === current.connection.pid) return current;
      this.attachedInfo = info;
      const same: DaemonStatus = { state: "ready", connection: connectionOf(info, false) };
      this.status = Promise.resolve(same);
      return same;
    }
    const origin = this.opts.allowedOrigins[0];
    if (origin && (await acceptsOrigin(info.port, origin)) !== "accepted") return current;
    const next: DaemonStatus = { state: "ready", connection: connectionOf(info, false) };
    this.attachedInfo = info;
    this.status = Promise.resolve(next);
    return next;
  }

  /**
   * Stops the daemon if this controller started it: SIGTERM (a request on Windows), then SIGKILL after 5 s. A start still
   * in progress is cancelled before it spawns, or waited for and then stopped.
   */
  async stop(): Promise<void> {
    this.stopping = true;
    await this.status;
    await this.kill();
  }

  private async kill(): Promise<void> {
    const child = this.child;
    const exited = this.exited;
    if (!child || !exited) return;
    // Not asked (no pid, or it does not take requests yet: it has nothing to save then): killed at once.
    const asked = child.pid !== undefined && (await (this.opts.stopDaemon ?? hostPlatform.stopDaemon)({ pid: child.pid, token: this.childToken, child }));
    if (!asked) child.kill("SIGKILL");
    const timer = setTimeout(() => child.kill("SIGKILL"), STOP_TIMEOUT_MS);
    await exited;
    clearTimeout(timer);
  }
}

/** The live record in daemon.json, or null (none, or stale). Throws `info_invalid` for a file that is not a record. */
async function liveInfo(path: string): Promise<DaemonInfo | null> {
  let info: DaemonInfo | null;
  try {
    info = await readDaemonInfo(path);
  } catch (err) {
    if (err instanceof InvalidDaemonInfo) throw new DaemonFailure("info_invalid", path);
    throw err;
  }
  return info && (await isLive(info)) ? info : null;
}

function connectionOf(info: DaemonInfo, owned: boolean): DaemonConnection {
  return { url: `ws://127.0.0.1:${info.port}`, port: info.port, token: info.token, owned, pid: info.pid };
}
