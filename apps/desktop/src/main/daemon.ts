// Starts the daemon for the app or attaches to a running one (docs/prd/gui.md, Decisions):
// a live `GREMLIN_HOME/daemon.json` means a daemon is already up, and the app uses its port and token;
// otherwise the app starts the daemon (in dev `bun packages/daemon/src/index.ts`, in the packaged app
// the compiled daemon from its resources, see `daemonLaunch`) with GREMLIN_TOKEN, GREMLIN_PORT and
// GREMLIN_ALLOWED_ORIGINS, waits for the daemon to publish daemon.json, and stops it on quit.
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { request } from "node:http";
import { connect, createServer } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import type { DaemonConnection, DaemonErrorCode, DaemonStatus } from "../shared/api";

/** The record a running daemon keeps in `GREMLIN_HOME/daemon.json` (packages/daemon/src/daemon-info.ts). */
export interface DaemonInfo {
  port: number;
  pid: number;
  token: string;
  startedAt: number;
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
  return { port: d.port!, pid: d.pid!, token: d.token, startedAt: d.startedAt };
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
export const DAEMON_EXECUTABLE = "code-gremlin-daemon";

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
  private exited: Promise<void> | null = null;
  private status: Promise<DaemonStatus> | null = null;
  private stopping = false;
  /** Port and token of the daemon being restarted: the new one takes them, so clients reconnect as they are. */
  private reuse: { port: number; token: string } | null = null;
  private restarting: Promise<DaemonStatus> | null = null;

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
    let info: DaemonInfo | null;
    try {
      info = await readDaemonInfo(path);
    } catch (err) {
      if (err instanceof InvalidDaemonInfo) throw new DaemonFailure("info_invalid", path);
      throw err;
    }
    // A record whose process is gone (or whose port is dead) is stale: the daemon died without
    // cleaning up. Start a new one. Two app instances never race here: main holds the
    // single-instance lock (src/main/index.ts).
    if (info && (await isLive(info))) {
      // A daemon started elsewhere (`pnpm daemon`, an older dev server port) may not allow this
      // renderer; say so instead of handing out an address the renderer cannot use.
      const origin = this.opts.allowedOrigins[0];
      const answer = origin ? await acceptsOrigin(info.port, origin) : "accepted";
      if (answer === "rejected") throw new DaemonFailure("origin_rejected", origin);
      if (answer === "unreachable") throw new DaemonFailure("daemon_unreachable", String(info.port));
      return connectionOf(info, false);
    }
    return this.spawn(path);
  }

  private async spawn(infoPath: string): Promise<DaemonConnection> {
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
    });
    this.child = child;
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
      if (info && info.pid === child.pid && info.token === token) return connectionOf(info, true);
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
    if (!info || (info.port === current.connection.port && info.token === current.connection.token) || !(await isLive(info))) return current;
    const origin = this.opts.allowedOrigins[0];
    if (origin && (await acceptsOrigin(info.port, origin)) !== "accepted") return current;
    const next: DaemonStatus = { state: "ready", connection: connectionOf(info, false) };
    this.status = Promise.resolve(next);
    return next;
  }

  /**
   * Stops the daemon if this controller started it: SIGTERM, then SIGKILL after 5 s. A start still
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
    child.kill("SIGTERM");
    const timer = setTimeout(() => child.kill("SIGKILL"), STOP_TIMEOUT_MS);
    await exited;
    clearTimeout(timer);
  }
}

function connectionOf(info: DaemonInfo, owned: boolean): DaemonConnection {
  return { url: `ws://127.0.0.1:${info.port}`, port: info.port, token: info.token, owned, pid: info.pid };
}
