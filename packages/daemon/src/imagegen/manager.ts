// Image servers of the daemon (IMG-201): which installs are here, which servers answer, starting an install with a
// readiness wait and stopping only what the daemon started (also when it exits).
// - ComfyUI Desktop and Draw Things are apps: opened in the background, quit when the daemon opened them.
// - A git ComfyUI runs `main.py` with the Python of its own environment on a free port, as a process group the dev
//   server manager owns (readiness on its port, its listener checked, a watchdog for a daemon that dies).
import { randomUUID } from "node:crypto";
import { createServer } from "node:net";
import { DevServerError, DevServerManager, listensInGroup, Watchdog } from "../dev-servers.ts";
import { appProcesses, LAUNCH_ARG, listenerProcess, openApp, processArgs, quitApp, quitAppSync, sameProcess, type AppProcess } from "./apps.ts";
import { findInstalls, type ImageInstall } from "./installs.ts";
import { childServer, childServerPort, childServerSync, rootOf, type ChildServer, COMFYUI_DEFAULT_PORT, COMFYUI_DESKTOP_DEFAULT_PORT, comfyuiDesktopPort, DRAW_THINGS_DEFAULT_PORT, identifyServer, IMAGE_PORTS, type ImageServerKind, type ServerIdentity } from "./probe.ts";

/** How long a start waits for the server to answer. ComfyUI loads its custom nodes first. */
export const DEFAULT_IMAGE_READY_TIMEOUT_MS = 180_000;
/** The dev server manager's session of the git ComfyUI processes. */
const SESSION = "imagegen";

/** A server that answers now. */
export interface FoundImageServer {
  kind: ImageServerKind;
  /** `http://127.0.0.1:<port>`. */
  url: string;
  port: number;
  version?: string;
  /** The install the daemon started it from; absent: started by someone else. */
  ownedBy?: string;
}

export type ImageInstallStatus = "stopped" | "starting" | "running";

/** An install with its state. */
export interface ImageInstallState extends ImageInstall {
  status: ImageInstallStatus;
  /** Where its server answers (running, or starting at a known address). */
  url?: string;
  /** The daemon started it: `stop` may stop it. */
  owned: boolean;
}

export interface ImageServersSnapshot {
  installs: ImageInstallState[];
  servers: FoundImageServer[];
}

export interface ImageServersOptions {
  /** The folder of a git ComfyUI from the settings. */
  comfyuiPath?: () => string | null;
  /** Default: the user's home. */
  home?: string;
  /** Default `/Applications`, `~/Applications`. */
  appDirs?: string[];
  /** Default `127.0.0.1`. */
  host?: string;
  /** Ports looked at for servers started by someone else. Default `IMAGE_PORTS` plus ComfyUI Desktop's port. */
  ports?: number[];
  /** Default `DEFAULT_IMAGE_READY_TIMEOUT_MS`. */
  readyTimeoutMs?: number;
  /** How often readiness is asked. Default 500 ms. */
  probeIntervalMs?: number;
  /** Per request. Default 1500 ms. */
  probeTimeoutMs?: number;
  /** How long a quit app has before it is killed. Default 10 s. */
  quitGraceMs?: number;
  /** How long an opened app has to show its process. Default 15 s. */
  appLaunchTimeoutMs?: number;
  /** The port set in ComfyUI Desktop's settings (tests). Default: read from them (`comfyuiDesktopPort`). */
  desktopSettingsPort?: () => number | undefined;
  /** The process listening on a port (tests). Default: `lsof` and `ps` (`listenerProcess`). */
  listenerProcess?: (port: number) => Promise<AppProcess | null>;
  /** The port of the ComfyUI server an app process started (tests). Default: its child's `--port` (`childServerPort`). */
  childServerPort?: (pid: number) => Promise<number | undefined>;
  /** Draw Things' HTTP API port. Default 7860. */
  drawThingsPort?: number;
  /** The first port a git ComfyUI is offered. Default 8188 (ComfyUI's own default). */
  gitPort?: number;
  /** Opening an app with arguments for a new launch (tests replace it). Default `open -g -a <app> --args ...`. */
  openApp?: (app: string, args: string[]) => Promise<void>;
  /** The command line of a process (tests). Default `ps` (`processArgs`). */
  processArgs?: (pid: number) => Promise<string | null>;
  /** The ComfyUI server process an app started, before it listens (tests). Default: its `main.py` child (`childServer`). */
  childServer?: (pid: number) => Promise<ChildServer | undefined>;
  /** `childServer` for a daemon that is exiting (tests). Default `childServerSync`. */
  childServerSync?: (pid: number) => ChildServer | undefined;
  /** The main processes of an app (tests replace it). Default `ps`. */
  appProcesses?: (app: string) => Promise<AppProcess[] | null>;
  /** Process of a git ComfyUI: the dev server manager's options (tests make them short). */
  devServers?: { stopGraceMs?: number; probeIntervalMs?: number };
}

/** A refusal or failure the caller shows as is. */
export class ImageServerError extends Error {}

interface OwnApp {
  install: ImageInstall;
  proc: AppProcess;
  /** The port its server was last seen on (ComfyUI Desktop may move off a busy one). */
  port: number;
  /**
   * The server process the app started (ComfyUI Desktop's Python, maybe in a group of its own), seen from its spawn on
   * (REL-205: a stop while it loads its models stops it too): stopped too when it outlives the app (codex round 2).
   */
  server?: AppProcess;
}

interface OwnGit {
  install: ImageInstall;
  devId: string;
  port: number;
  /** Its command: starting it again waits through the dev server manager, which then marks it running. */
  command: string;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** A free TCP port on 127.0.0.1: `preferred` when free, else one the system gives. */
export async function freePort(preferred?: number, host = "127.0.0.1"): Promise<number> {
  const tryPort = (port: number) =>
    new Promise<number | null>((resolve) => {
      const srv = createServer();
      srv.once("error", () => resolve(null));
      srv.listen(port, host, () => {
        const addr = srv.address();
        const got = addr && typeof addr === "object" ? addr.port : null;
        srv.close(() => resolve(got));
      });
    });
  if (preferred !== undefined) {
    const p = await tryPort(preferred);
    if (p !== null) return p;
  }
  const any = await tryPort(0);
  if (any === null) throw new ImageServerError("no free port");
  return any;
}

/** A path for a shell command, quoted. */
const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

export class ImageServers {
  private readonly devServers: DevServerManager;
  private readonly watchdog = new Watchdog();
  private readonly apps = new Map<string, OwnApp>();
  private readonly gits = new Map<string, OwnGit>();
  /**
   * Starts in progress, by server kind: a second start of any install of that kind waits for the first and gets its
   * server (one ComfyUI at a time), so two starts never run two servers.
   */
  private readonly starting = new Map<string, Promise<FoundImageServer>>();
  /** The installs being started now (`snapshot` says `starting`). */
  private readonly startingIds = new Set<string>();
  /** Git ComfyUI commands being started, to the install: the process is the daemon's from its spawn on. */
  private readonly pendingGit = new Map<string, { install: ImageInstall; port: number }>();
  private closed = false;

  /** Told when a start begins or ends and when a stop ends, whoever asked (the agent's tools, the settings). */
  private readonly listeners = new Set<() => void>();
  /** The folder of a git ComfyUI from the settings (`setComfyuiPath`). */
  private comfyuiPath: (() => string | null) | undefined;

  constructor(private readonly opts: ImageServersOptions = {}) {
    this.comfyuiPath = opts.comfyuiPath;
    this.devServers = new DevServerManager({
      readyTimeoutMs: this.readyTimeout,
      launchTag: "img",
      ...opts.devServers,
      // A git ComfyUI's process belongs to its install as soon as it is spawned, not once it answered: `stop` and the
      // snapshot see it while it loads (codex round 1).
      onChange: (_session, list) => {
        for (const d of list) {
          const pending = this.pendingGit.get(d.command);
          if (pending && d.status !== "exited" && this.gits.get(pending.install.id)?.devId !== d.id) {
            this.gits.set(pending.install.id, { install: pending.install, devId: d.id, port: pending.port, command: d.command });
            // Its own now: the settings can offer «Остановить» while it loads (codex round 2, IMG-203).
            this.changed();
          }
        }
      },
    });
  }

  private get host(): string {
    return this.opts.host ?? "127.0.0.1";
  }

  private get readyTimeout(): number {
    return this.opts.readyTimeoutMs ?? DEFAULT_IMAGE_READY_TIMEOUT_MS;
  }

  private urlOf(port: number): string {
    return rootOf(this.host, port);
  }

  /**
   * The port ComfyUI Desktop's server is on: the `--port` its running app gave its Python server (it moves off a busy
   * port, oMLX's 8000 for one), else the port of its settings, else 8000.
   */
  private async desktopPort(app?: string): Promise<number> {
    const procs = app ? ((await (this.opts.appProcesses ?? appProcesses)(app)) ?? []) : [];
    for (const p of procs) {
      const port = await (this.opts.childServerPort ?? childServerPort)(p.pid);
      if (port !== undefined) return port;
    }
    return (this.opts.desktopSettingsPort ?? (() => comfyuiDesktopPort(this.opts.home)))() ?? COMFYUI_DESKTOP_DEFAULT_PORT;
  }

  private drawThingsPort(): number {
    return this.opts.drawThingsPort ?? DRAW_THINGS_DEFAULT_PORT;
  }

  /** Calls `listener` when a start begins or ends and when a stop ends (IMG-203: the settings show it at once). */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private changed(): void {
    for (const l of this.listeners) {
      try {
        l();
      } catch (err) {
        console.error("image servers listener failed:", err);
      }
    }
  }

  /** Where the folder of a git ComfyUI comes from (IMG-203: the server's own settings store when none was given). */
  setComfyuiPath(path: () => string | null): void {
    this.comfyuiPath = path;
  }

  /** The installs found now. */
  installs(): ImageInstall[] {
    return findInstalls({ home: this.opts.home, appDirs: this.opts.appDirs, comfyuiPath: this.comfyuiPath?.() ?? null });
  }

  private identify(port: number): Promise<ServerIdentity> {
    return identifyServer(this.host, port, { timeoutMs: this.opts.probeTimeoutMs ?? 1500 });
  }

  /** The image servers that answer now on the known ports and on the ports of the daemon's own servers, in port order. */
  async servers(): Promise<FoundImageServer[]> {
    const desktop = this.installs().find((i) => i.kind === "comfyui-desktop");
    const ports = new Set<number>(this.opts.ports ?? IMAGE_PORTS);
    if (desktop) ports.add(await this.desktopPort(desktop.path));
    if (this.installs().some((i) => i.kind === "drawthings")) ports.add(this.drawThingsPort());
    for (const a of this.apps.values()) ports.add(a.port);
    for (const g of this.gits.values()) ports.add(g.port);
    const found = await Promise.all([...ports].sort((a, b) => a - b).map(async (port) => ({ port, id: await this.identify(port) })));
    const out: FoundImageServer[] = [];
    for (const { port, id } of found) {
      if (id.kind !== "comfyui" && id.kind !== "drawthings") continue;
      // The daemon's git ComfyUI that answered after its start ran out of time: it is running now (REL-205).
      for (const g of this.gits.values()) if (g.port === port && id.kind === "comfyui" && this.gitStarting(g)) await this.settleGit(g);
      let owner: OwnApp | OwnGit | undefined;
      for (const o of [...this.apps.values(), ...this.gits.values()]) {
        if (o.port === port && kindOf(o.install) === id.kind && (await this.ownsListener(o, port))) owner = o;
      }
      out.push({ kind: id.kind, url: this.urlOf(port), port, ...versionOf(id), ...(owner ? { ownedBy: owner.install.id } : {}) });
    }
    return out;
  }

  /** The installs with their state, and every server that answers. */
  async snapshot(): Promise<ImageServersSnapshot> {
    const [servers, installs] = [await this.servers(), this.installs()];
    // An install the daemon runs stays listed when it is no longer found (its folder left the settings): it can still be
    // stopped (codex round 2, IMG-203).
    for (const own of [...this.apps.values(), ...this.gits.values()]) {
      if (!installs.some((i) => i.id === own.install.id) && this.ownAlive(own)) installs.push(own.install);
    }
    const states: ImageInstallState[] = [];
    for (const inst of installs) {
      const own = this.apps.get(inst.id) ?? this.gits.get(inst.id);
      const owned = !!own && this.ownAlive(own);
      // An app's server started after its start's last look: the watchdog learns it too (codex round 1).
      if (own && owned && "proc" in own) await this.noteChild(own);
      const port = inst.kind === "comfyui-git" ? own?.port : await this.expectedPort(inst);
      const answering = port !== undefined ? servers.find((s) => s.port === port && kindOf(inst) === s.kind) : undefined;
      // The server on the port is this install's only when its listener is a process of it: a git ComfyUI the daemon
      // started, or the app's own (a git ComfyUI on Desktop's port is not Desktop, codex round 2).
      let running = false;
      if (answering && port !== undefined) {
        if (inst.kind === "comfyui-git") running = owned && (await this.ownsListener(own!, port));
        else {
          const procs = (await (this.opts.appProcesses ?? appProcesses)(inst.path)) ?? [];
          for (const p of procs) if ((await listensInGroup(p.pgid, port)) === true) running = true;
        }
      }
      const status: ImageInstallStatus = running ? "running" : this.startingIds.has(inst.id) ? "starting" : "stopped";
      states.push({ ...inst, status, owned, ...(running || (status === "starting" && port !== undefined) ? { url: this.urlOf(port!) } : {}) });
    }
    return { installs: states, servers };
  }

  /** The port an app's server answers on (an app runs one server); a git ComfyUI has none until the daemon starts it. */
  private async expectedPort(inst: ImageInstall): Promise<number | undefined> {
    if (inst.kind === "comfyui-desktop") return await this.desktopPort(inst.path);
    if (inst.kind === "drawthings") return this.drawThingsPort();
    return undefined;
  }

  /**
   * Starts install `id` and waits until its server answers. A server of the same kind that answers already is returned
   * as it is (`ownedBy` absent when the daemon did not start it): one ComfyUI or Draw Things at a time is enough.
   */
  start(id: string, signal?: AbortSignal): Promise<FoundImageServer> {
    if (this.closed) return Promise.reject(new ImageServerError("the daemon is stopping; no new image servers"));
    const inst = this.installs().find((i) => i.id === id);
    if (!inst) return Promise.reject(new ImageServerError(`no such image server install: ${id}`));
    const kind = kindOf(inst);
    const pending = this.starting.get(kind);
    if (pending) return withSignal(pending, signal);
    this.startingIds.add(inst.id);
    // The start is shared by every caller: each one's abort ends only its own wait (codex round 2).
    const op = this.doStart(inst).finally(() => {
      this.startingIds.delete(inst.id);
      if (this.starting.get(kind) === op) this.starting.delete(kind);
      this.changed();
    });
    this.starting.set(kind, op);
    this.changed();
    return withSignal(op, signal);
  }

  private async doStart(inst: ImageInstall, signal?: AbortSignal): Promise<FoundImageServer> {
    if (this.closed) throw new ImageServerError("the daemon is stopping; no new image servers");
    const kind = kindOf(inst);
    // A git ComfyUI the daemon started that answered only after its start ran out of time is running and the daemon's
    // here (`servers` finishes its start, REL-205); one that still loads is waited for again in `startGit`.
    const running = (await this.servers()).find((s) => s.kind === kind);
    if (running) return running;
    // A server of this kind the daemon started that still loads (an earlier start ran out of time): no second one.
    const loading = [...this.apps.values(), ...this.gits.values()].find((o) => kindOf(o.install) === kind && o.install.id !== inst.id && this.ownAlive(o));
    if (loading) throw new ImageServerError(`${appName(loading.install)} (${loading.install.id}) is still starting; wait for it or stop it first`);
    if (signal?.aborted) throw new ImageServerError("aborted");
    if (this.closed) throw new ImageServerError("the daemon is stopping; no new image servers");
    return inst.kind === "comfyui-git" ? await this.startGit(inst, signal) : await this.startApp(inst, signal);
  }

  private async startApp(inst: ImageInstall, signal?: AbortSignal): Promise<FoundImageServer> {
    const listProcs = this.opts.appProcesses ?? appProcesses;
    const before = await listProcs(inst.path);
    if (before === null) throw new ImageServerError("cannot list processes (ps failed)");
    let own = this.apps.get(inst.id);
    if (own && !sameProcess(own.proc)) {
      this.forgetApp(inst.id);
      own = undefined;
    }
    if (before.length === 0) {
      if (this.closed) throw new ImageServerError("the daemon is stopping; no new image servers");
      // `open` does not say which process it started, and an app the user opened meanwhile is only brought up. The
      // daemon's is the one with this launch's own argument, which `open --args` gives only to an app it launches; an
      // app without it is the user's and is never stopped (REL-205; by the start second it could be the user's).
      const token = `${LAUNCH_ARG}=${randomUUID()}`;
      await (this.opts.openApp ?? openApp)(inst.path, [token]).catch((err: unknown) => {
        throw new ImageServerError(err instanceof Error ? err.message : String(err));
      });
      const deadline = Date.now() + (this.opts.appLaunchTimeoutMs ?? 15_000);
      for (;;) {
        const now = (await listProcs(inst.path)) ?? [];
        // A command line `ps` could not read (the process still there) is asked again, not taken for the user's.
        let unread = false;
        if (now.length > 0) {
          for (const proc of now) {
            const args = await (this.opts.processArgs ?? processArgs)(proc.pid);
            if (args === null && sameProcess(proc)) unread = true;
            if (args === null || !args.split(/\s+/).includes(token) || !sameProcess(proc)) continue;
            own = { install: inst, proc, port: (await this.expectedPort(inst)) ?? 0 };
            this.apps.set(inst.id, own);
            if (proc.pgid === proc.pid) this.watchdog.add(proc.pid, proc.start);
            this.changed();
            // The daemon began stopping while the app opened: `shutdown` waits for this start and quits it.
            if (this.closed) throw new ImageServerError("the daemon is stopping");
            break;
          }
          // Not proven ours when `ps` kept failing until the deadline: the user's then.
          if (own || !unread || Date.now() >= deadline) break;
        }
        if (Date.now() >= deadline) throw new ImageServerError(`${appName(inst)} did not start`);
        await sleep(200);
      }
    }
    // An app that ran already (its server off, or still starting) is waited for too, but stays the user's.
    const mine = own;
    return await this.waitReady(
      inst,
      async () => {
        // Its server process is the daemon's from its spawn on, before it answers (REL-205).
        if (mine) await this.noteChild(mine);
        const port = (await this.expectedPort(inst))!;
        if (mine) mine.port = port;
        return port;
      },
      signal,
      () => (mine ? sameProcess(mine.proc) : true),
    );
  }

  private async startGit(inst: ImageInstall, signal?: AbortSignal): Promise<FoundImageServer> {
    if (!inst.python) {
      throw new ImageServerError(`ComfyUI in ${inst.path} has no Python environment of its own (venv or .venv); create it and install its requirements first`);
    }
    const old = this.gits.get(inst.id);
    if (old) {
      const entry = this.devServers.list(SESSION).find((d) => d.id === old.devId);
      if (entry && entry.status !== "exited") {
        try {
          // The dev server manager waits for its own entry and marks it running (its listener checked); one stopped
          // meanwhile is not started again (codex round 1, REL-205).
          await this.devServers.waitFor(SESSION, old.devId, signal);
        } catch (err) {
          throw new ImageServerError(err instanceof DevServerError ? `ComfyUI: ${err.message.replace(/dev_server /g, "")}` : String(err));
        }
        return await this.waitReady(inst, async () => old.port, signal, () => this.gitAlive(old));
      }
      this.gits.delete(inst.id);
    }
    const port = await freePort(this.opts.gitPort ?? COMFYUI_DEFAULT_PORT, this.host);
    const command = `exec ${shq(inst.python)} main.py --listen ${this.host} --port ${port} --disable-auto-launch`;
    let devId: string;
    this.pendingGit.set(command, { install: inst, port });
    try {
      const { server } = await this.devServers.start(SESSION, { command, cwd: inst.path, port }, signal);
      devId = server.id;
    } catch (err) {
      // Still running when it did not answer in time: it stays the daemon's (`onChange` recorded it), `stop` stops it.
      const own = this.gits.get(inst.id);
      if (own && !this.gitAlive(own)) this.gits.delete(inst.id);
      throw new ImageServerError(err instanceof DevServerError ? `ComfyUI: ${err.message.replace(/dev_server /g, "")}` : String(err));
    } finally {
      this.pendingGit.delete(command);
    }
    const own: OwnGit = { install: inst, devId, port, command };
    this.gits.set(inst.id, own);
    return await this.waitReady(inst, async () => port, signal, () => this.gitAlive(own));
  }

  /** A server the daemon started still runs: its app process is the one it opened, its git process has not exited. */
  private ownAlive(own: OwnApp | OwnGit): boolean {
    return "proc" in own ? sameProcess(own.proc) : this.gitAlive(own);
  }

  /**
   * What listens on `port` is the daemon's server `own`: for a git ComfyUI its process group; for an app, a process of
   * the app's group (its Python server is its child). An app whose server died while another program took the port is
   * not the owner of that program (codex round 1).
   */
  private async ownsListener(own: OwnApp | OwnGit, port: number): Promise<boolean> {
    if (!this.ownAlive(own)) return false;
    if (!("proc" in own)) return await this.devServers.ownsPort(SESSION, own.devId);
    return (await listensInGroup(own.proc.pgid, port)) === true;
  }

  /** Records the process listening on `port` for the app the daemon opened (its server), with the watchdog. */
  private async noteServer(own: OwnApp, port: number): Promise<void> {
    if (own.server && sameProcess(own.server)) return;
    const proc = await (this.opts.listenerProcess ?? listenerProcess)(port);
    if (proc) this.setServer(own, proc);
  }

  /**
   * Records the server process the app the daemon opened started (ComfyUI Desktop's `main.py`), while it still loads and
   * does not listen: `stop`, `killAllSync` and the watchdog stop it too (REL-205).
   */
  private async noteChild(own: OwnApp): Promise<void> {
    if (own.server && sameProcess(own.server)) return;
    // Its pid may belong to another program now (the app quit): never a child of that one (codex round 2).
    if (!sameProcess(own.proc)) return;
    const child = await (this.opts.childServer ?? childServer)(own.proc.pid);
    if (child && this.apps.get(own.install.id) === own && sameProcess(own.proc)) this.setServer(own, { pid: child.pid, pgid: child.pgid, start: child.start });
  }

  private setServer(own: OwnApp, proc: AppProcess): void {
    if (proc.pid === own.proc.pid) return;
    const old = own.server;
    if (old && old.pid !== proc.pid && old.pgid === old.pid && old.pgid !== own.proc.pgid) this.watchdog.remove(old.pid);
    own.server = proc;
    if (proc.pgid === proc.pid && proc.pgid !== own.proc.pgid) this.watchdog.add(proc.pid, proc.start);
  }

  private gitAlive(own: OwnGit): boolean {
    const d = this.devServers.list(SESSION).find((x) => x.id === own.devId);
    return !!d && d.status !== "exited";
  }

  /** The daemon's git ComfyUI runs but its start has not seen it answer (it still loads, or answered too late). */
  private gitStarting(own: OwnGit): boolean {
    return this.devServers.list(SESSION).find((x) => x.id === own.devId)?.status === "starting";
  }

  /**
   * Lets the dev server manager see the daemon's git ComfyUI that answers now, so it is running (a short wait on its own
   * entry: one stopped meanwhile is never started again, codex round 1).
   */
  private async settleGit(own: OwnGit): Promise<void> {
    const limit = AbortSignal.timeout(this.opts.probeTimeoutMs ?? 1500);
    await this.devServers.waitFor(SESSION, own.devId, limit).catch(() => {});
  }

  /**
   * Waits until the server of `inst` answers at its port (`portNow`, asked again each round) as what it is; `alive` false:
   * its process went away.
   */
  private async waitReady(inst: ImageInstall, portNow: () => Promise<number>, signal: AbortSignal | undefined, alive: () => boolean): Promise<FoundImageServer> {
    const kind = kindOf(inst);
    const deadline = Date.now() + this.readyTimeout;
    let other = false;
    for (;;) {
      if (signal?.aborted) throw new ImageServerError("aborted");
      const port = await portNow();
      const id = await this.identify(port);
      if (id.kind === kind) {
        const own = this.apps.get(inst.id) ?? this.gits.get(inst.id);
        const owned = !!own && (await this.ownsListener(own, port));
        if (owned && own && "proc" in own) await this.noteServer(own, port);
        return { kind, url: this.urlOf(port), port, ...versionOf(id), ...(owned ? { ownedBy: inst.id } : {}) };
      }
      other = id.kind === "other";
      if (!alive()) throw new ImageServerError(`${appName(inst)} exited before its server answered`);
      if (this.closed) throw new ImageServerError("the daemon is stopping");
      if (Date.now() >= deadline) {
        const secs = Math.round(this.readyTimeout / 1000);
        const desktopHint = inst.kind === "comfyui-desktop" ? " If Comfy Desktop does not start ComfyUI by itself (auto start off), start it in its window" : "";
        const why = other
          ? `another program answers at ${this.urlOf(port)}`
          : inst.kind === "drawthings"
            ? `its HTTP API did not answer at ${this.urlOf(port)} within ${secs} s. Turn it on in Draw Things: Settings, API Server, protocol HTTP, port ${port}`
            : `its server did not answer at ${this.urlOf(port)} within ${secs} s.${desktopHint}`;
        throw new ImageServerError(`${appName(inst)}: ${why}. It is still running${this.apps.has(inst.id) || this.gits.has(inst.id) ? "; stop it or start it again to wait more" : ""}.`);
      }
      await sleep(this.opts.probeIntervalMs ?? 500);
    }
  }

  /** Stops install `id` when the daemon started it; refuses one it did not start. */
  async stop(id: string): Promise<void> {
    const app = this.apps.get(id);
    if (app) {
      // Its server may have started after the start's last look (the user turned it on later): looked for once more.
      await this.noteChild(app).catch(() => {});
      // The watchdog keeps it until it is gone: a daemon killed while the app quits still stops it (codex round 1).
      this.apps.delete(id);
      try {
        await quitApp(app.proc, this.opts.quitGraceMs ?? 10_000);
        // Its server in a group of its own may outlive it.
        if (app.server) await quitApp(app.server, this.opts.quitGraceMs ?? 10_000);
      } finally {
        if (app.proc.pgid === app.proc.pid) this.watchdog.remove(app.proc.pid);
        if (app.server && app.server.pgid === app.server.pid && app.server.pgid !== app.proc.pgid) this.watchdog.remove(app.server.pid);
        this.changed();
      }
      return;
    }
    const git = this.gits.get(id);
    if (git) {
      this.gits.delete(id);
      await this.devServers.stop(SESSION, git.devId).catch(() => {});
      this.changed();
      return;
    }
    throw new ImageServerError(`${id} was not started by Code Gremlin; it is left running`);
  }

  private forgetApp(id: string): void {
    const app = this.apps.get(id);
    if (!app) return;
    this.apps.delete(id);
    if (app.proc.pgid === app.proc.pid) this.watchdog.remove(app.proc.pid);
  }

  /** Stops everything the daemon started (the daemon stops). */
  async shutdown(): Promise<void> {
    this.closed = true;
    // Starts in progress end soon (they check `closed`); an app they opened is registered by then and quit below.
    // The git processes stop at once; a git start waiting for its server then ends too.
    const devStopped = this.devServers.shutdown();
    await Promise.allSettled([...this.starting.values()]);
    const apps = [...this.apps.keys()];
    await Promise.all([...apps.map((id) => this.stop(id).catch(() => {})), devStopped]);
    this.gits.clear();
    this.watchdog.close();
  }

  /** Stops everything the daemon started at once, synchronously: the daemon's process is exiting and cannot wait. */
  killAllSync(): void {
    this.closed = true;
    for (const app of this.apps.values()) {
      // A server started after the start's last look (codex round 1).
      if ((!app.server || !sameProcess(app.server)) && sameProcess(app.proc)) {
        const child = (this.opts.childServerSync ?? childServerSync)(app.proc.pid);
        if (child && sameProcess(app.proc)) this.setServer(app, { pid: child.pid, pgid: child.pgid, start: child.start });
      }
      quitAppSync(app.proc);
      if (app.server) quitAppSync(app.server);
    }
    this.devServers.killAllSync();
    // Apps still listed get the watchdog's SIGTERM and, 2 s later, its SIGKILL when they did not quit.
    this.watchdog.close();
    this.apps.clear();
    this.gits.clear();
  }
}

/** `op` for one caller: its own abort rejects only its wait, the shared start goes on. */
function withSignal<T>(op: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return op;
  if (signal.aborted) return Promise.reject(new ImageServerError("aborted"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new ImageServerError("aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    op.then(
      (v) => {
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (e: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(e);
      },
    );
  });
}

/** The version a ComfyUI says (`comfyui_version`), as a spread. */
function versionOf(id: ServerIdentity): { version?: string } {
  return id.kind === "comfyui" && id.version ? { version: id.version } : {};
}

export function kindOf(inst: ImageInstall): ImageServerKind {
  return inst.kind === "drawthings" ? "drawthings" : "comfyui";
}

function appName(inst: ImageInstall): string {
  return inst.kind === "drawthings" ? "Draw Things" : inst.kind === "comfyui-desktop" ? "ComfyUI Desktop" : "ComfyUI";
}
