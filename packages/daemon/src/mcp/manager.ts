// MCP servers of the daemon (MCP-047): the global list, the projects' `.mcp.json` with approvals, one
// running instance per server and folder, statuses for clients, and the API later tasks build on
// (`sessionTools` and `callTool` for the model in MCP-048 and Code Mode in MCP-050).
import { programEnv } from "../platform/command-env.ts";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { DaemonError, toUserError } from "../errors.ts";
import { findRepo, isDirectory, repoTopLevel } from "../git.ts";
import { platform } from "../platform/index.ts";
import type { McpScope, McpServerInfo, McpServerState, McpToolInfo, UserError } from "../protocol.ts";
import { PROJECT_FILE, availableIn, entryKey, entryVariables, expandEntry, parseProjectFile, type McpServerConfig, type ProjectEntry } from "./config.ts";
import { McpInstance, type CallToolResult, type InstanceOptions, type ResolvedServer } from "./instance.ts";
import { McpOAuth, type DeviceFlowSpec, type DeviceLoginStart, type LoginHooks, type McpLoginResult, type McpOAuthOptions, type OAuthTarget } from "./oauth.ts";
import type { McpRegistry } from "./registry.ts";

const { paths } = platform;
const realpath = paths.real;

export type { CallToolResult, McpLoginResult };

/**
 * Where MCP servers run for a session or a command: `root`, the folder it works in (a worktree, or the
 * repository's top folder, or the picked folder outside git), which has the `.mcp.json` and is the
 * process's cwd; `project`, the repository's main folder (all its worktrees share it), which approvals
 * are stored under.
 */
export interface McpFolder {
  project: string;
  root: string;
  /**
   * Where the `.mcp.json` is read when not in `root` (MCP-048): a chip reads its parent's, so it has the
   * same servers, while they run in its own worktree (`root`).
   */
  configRoot?: string;
  /**
   * Global servers only, no `.mcp.json` read (POLISH-078: a session without a folder has no project servers,
   * even when one is written into its folder). They still run in `root`.
   */
  globalOnly?: true;
  /**
   * `root` is the home folder, not a session's own folder (POLISH-113, a chat session): global servers only, and no
   * own-folder check before a stdio start.
   */
  home?: true;
}

/** A server change for clients (`mcpStatus`). */
export interface McpStatusEvent {
  name: string;
  scope: McpScope;
  root: string | null;
  state: McpServerState;
}

/** One server's tools for a session; a server that could not start has `error` and no tools. */
export interface McpSessionServerTools {
  name: string;
  scope: McpScope;
  tools: McpToolInfo[];
  error?: UserError;
  /** A global server marked `direct` (MCP-183): its tools reach the model as its own tools, never through Code Mode. */
  direct?: boolean;
  /** The entry the tools come from: `callTool` with `expect` refuses a call once the server is another. */
  revision?: string;
}

/** What a call was decided for (MCP-048): the server as listed for the turn. */
export interface McpCallExpectation {
  scope: McpScope;
  revision?: string;
  /** Авто let it through as read-only: refused if the tool is no longer marked so. */
  readOnly?: boolean;
}

/** A server a folder's sessions can use: global, or a project one (which hides a global one of its name). */
interface Effective {
  name: string;
  scope: McpScope;
  config: McpServerConfig;
  /** Project servers: approved with the entry as it is now. */
  approved: boolean;
  hash?: string;
  error?: DaemonError;
  shadowsGlobal?: boolean;
}

interface Running {
  instance: McpInstance;
  /** The entry the instance was started for: another one needs a new instance. */
  configKey: string;
  configKind: McpServerConfig["type"];
  scope: McpScope;
  /** The project it was started for (a global one: null without a folder or for one of global servers only). */
  project: string | null;
  /** Last use by a session or command (ms): an idle stdio instance stops (`idleMs`). */
  usedAt: number;
  /** Where its entry was read (`McpFolder.configRoot`, else its root): a listing of another source leaves it. */
  configRoot: string | null;
}

/** A stdio instance nobody used for this long stops (MCP-048), unless a session works in its folder. */
export const DEFAULT_IDLE_MS = 10 * 60 * 1000;
/** A project's `.mcp.json` larger than this is refused (`mcp_project_config_invalid`). */
export const MAX_PROJECT_FILE_BYTES = 1024 * 1024;

export interface McpManagerOptions {
  registry: McpRegistry;
  instance?: InstanceOptions;
  /** cwd of a global stdio server asked without a folder (`mcp.tools` from the settings). Default: the home folder. */
  fallbackCwd?: string;
  /** Environment for `${VAR}` in `.mcp.json` entries. Default: the daemon's (`process.env`); never the daemon's own variables (its token). */
  env?: Record<string, string | undefined>;
  /** A stdio instance unused for this long stops, unless `folderBusy` says a session works there. Default 10 minutes; 0: never. */
  idleMs?: number;
  /** Whether a session is working (queued, running, waiting) in a folder (a root): its servers stay. */
  folderBusy?: (root: string | null) => boolean;
  /** Clock for the idle check (tests). Default `Date.now`. */
  now?: () => number;
  /** OAuth logins (MCP-049): timeouts and the log. The key store is the registry's. */
  oauth?: Omit<McpOAuthOptions, "keys">;
}

/** A folder's project: the repository's main folder, else the folder. Its root: the git top folder, else the folder. */
export async function folderOf(cwd: string): Promise<McpFolder> {
  if (typeof cwd !== "string" || !cwd || !(await isDirectory(cwd))) throw new DaemonError("cwd_not_found", { path: String(cwd) });
  // One folder, one key: a symlinked path and the real one share approvals and processes.
  const real = await realpath(cwd).catch(() => cwd);
  const root = (await repoTopLevel(real).catch(() => null)) ?? real;
  const project = (await findRepo([root]).catch(() => null)) ?? root;
  return { project, root };
}

/**
 * The own folder of a session without a folder (POLISH-084): it and the folder holding it (`scratch`) are real
 * folders, not links, checked without following them. `cwd_not_found` when it is gone, else `scratch_failed`.
 */
export async function assertOwnFolder(path: string): Promise<void> {
  const stats = await Promise.all([lstat(dirname(path)), lstat(path)]).catch((err) => {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") throw new DaemonError("cwd_not_found", { path });
    throw new DaemonError("scratch_failed", { path }, err instanceof Error ? err.message : String(err));
  });
  if (stats.some((st) => st.isSymbolicLink() || !st.isDirectory())) throw new DaemonError("scratch_failed", { path }, "not a folder of its own");
}

/**
 * A folder whose `.mcp.json` is read from `config`'s folder (MCP-048 for chips, MCP-055 for commands): only
 * when `config` is another folder of the same project; otherwise the folder reads its own.
 */
/**
 * The root an instance of `folder` runs under: none for a chat (POLISH-113, `home`), so a chat shares the global
 * servers the settings start without a folder (in the fallback folder), and the settings show that same instance.
 */
function instanceRoot(folder: McpFolder | null): string | null {
  return folder && !folder.home ? folder.root : null;
}

/**
 * The project a folder's sessions count as for a global server limited to projects (MCP-181): none for a folder of
 * global servers only (a chat, a session without a folder), else its project (a worktree's and a chip's: the
 * repository's main folder).
 */
export function accessProject(folder: McpFolder): string | null {
  return folder.globalOnly ? null : folder.project;
}

export function withConfigFolder(folder: McpFolder, config: McpFolder | null): McpFolder {
  return config && config.project === folder.project && config.root !== folder.root ? { ...folder, configRoot: config.root } : folder;
}

/**
 * The folder of an MCP command (MCP-055): `cwd`'s (it must exist: `cwd_not_found`), reading the `.mcp.json`
 * of `configCwd`'s folder exactly as a chip's session does. No `cwd`: no folder.
 */
export async function commandFolder(at: { cwd?: string; configCwd?: string }): Promise<McpFolder | null> {
  if (at.cwd === undefined) return null;
  const folder = await folderOf(at.cwd);
  // A config folder gone (the parent's worktree deleted): the folder reads its own, as a chip's session does.
  return at.configCwd === undefined ? folder : withConfigFolder(folder, await folderOf(at.configCwd).catch(() => null));
}

export class McpManager {
  private readonly running = new Map<string, Running>();
  private readonly listeners = new Set<(e: McpStatusEvent) => void>();
  /** `needs_approval` already told for this root, server and entry hash. */
  private readonly toldApproval = new Set<string>();
  private readonly registry: McpRegistry;
  private readonly unsubscribe: () => void;
  private closed = false;
  /** Stops in flight (an edit, a revoke): `close()` waits for them. */
  private readonly stopping = new Set<Promise<void>>();
  private idleTimer: ReturnType<typeof setInterval> | null = null;
  /** OAuth logins and tokens of HTTP servers (MCP-049). */
  readonly oauth: McpOAuth;
  /** A check of a global entry before its secrets are read (LINK-104: a connector runs at its catalog URL only). */
  private entryCheck: ((name: string, config: McpServerConfig) => void) | null = null;
  /** The URL of each global HTTP server as last seen: its credentials go when it changes or the server goes. */
  private readonly globalUrls = new Map<string, string>();

  constructor(private readonly opts: McpManagerOptions) {
    this.registry = opts.registry;
    this.oauth = new McpOAuth({ ...opts.oauth, keys: this.registry.keyStore });
    for (const name of this.registry.names()) this.noteUrl(name);
    this.unsubscribe = this.registry.subscribe((change) => {
      if (change.kind === "server" && change.access) {
        // Only its projects changed (MCP-181): what runs for a folder no longer allowed stops; the rest stays
        // (a folder-less instance serves only those allowed: sessions are checked each turn).
        const c = this.registry.get(change.name);
        void this.stopWhere((r, key) => r.scope === "global" && nameOfKey(key) === change.name && r.instance.spec.root !== null && (!c || !availableIn(c, r.project)));
      } else if (change.kind === "server") {
        void this.stopWhere((r, key) => r.scope === "global" && nameOfKey(key) === change.name);
        this.noteUrl(change.name);
      } else if (change.kind === "approval" && !this.registry.hasApproval(change.project, change.name)) {
        void this.stopWhere((r, key) => r.scope === "project" && r.project === change.project && nameOfKey(key) === change.name);
      }
    });
    const idle = opts.idleMs ?? DEFAULT_IDLE_MS;
    if (idle > 0) {
      this.idleTimer = setInterval(() => void this.stopIdle(), Math.max(1000, Math.min(60_000, Math.floor(idle / 2))));
      this.idleTimer.unref?.();
    }
  }

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  /**
   * Stops the stdio instances nobody used for `idleMs` whose folder no session works in (their next use
   * starts them again). HTTP servers stay: they hold no process here. Returns how many stopped.
   */
  async stopIdle(): Promise<number> {
    const idle = this.opts.idleMs ?? DEFAULT_IDLE_MS;
    if (idle <= 0 || this.closed) return 0;
    const now = this.now();
    let count = 0;
    await this.stopWhere((r) => {
      const root = r.instance.spec.root;
      const stop = r.configKind === "stdio" && r.instance.state.status !== "starting" && now - r.usedAt >= idle && !this.opts.folderBusy?.(root);
      if (stop) count++;
      return stop;
    });
    return count;
  }

  /**
   * Stops every instance that runs in `path` or a folder inside it (a removed worktree). The folder may
   * be gone already: its real path is found through its parent.
   */
  async stopFolder(path: string): Promise<void> {
    const real = await realpath(path).catch(async () => join(await realpath(dirname(path)).catch(() => dirname(path)), basename(path)));
    const under = (root: string | null) => root !== null && [path, real].some((p) => paths.inside(root, p));
    await this.stopWhere((r) => under(r.instance.spec.root));
  }

  /** A global server changed: tokens obtained for another URL (or a removed server) are deleted. */
  private noteUrl(name: string): void {
    const c = this.registry.get(name);
    const url = c && c.type !== "stdio" ? c.url : undefined;
    const old = this.globalUrls.get(name);
    if (old !== undefined && old !== url) void this.oauth.forget({ name, scope: "global", project: null, url: old });
    if (url === undefined) this.globalUrls.delete(name);
    else this.globalUrls.set(name, url);
  }

  /** Whose OAuth credentials an entry uses (http / sse only). */
  private targetOf(e: { name: string; scope: McpScope; config: McpServerConfig }, folder: McpFolder | null): OAuthTarget | null {
    const url = this.urlOf(e);
    if (e.config.type === "stdio" || !url) return null;
    return { name: e.name, scope: e.scope, project: e.scope === "project" ? folder!.project : null, url };
  }

  /** The URL an entry connects to: a project entry's with its `${VAR}` filled in (the credentials are the URL's). */
  private urlOf(e: { name: string; scope: McpScope; config: McpServerConfig }): string | undefined {
    if (e.scope !== "project" || !e.config.url) return e.config.url;
    try {
      return expandEntry(e.name, e.config, programEnv(this.opts.env)).config.url;
    } catch {
      return e.config.url;
    }
  }

  /** Sets the check every start of a global entry passes first (it throws to refuse the start). */
  setEntryCheck(check: ((name: string, config: McpServerConfig) => void) | null): void {
    this.entryCheck = check;
  }

  /** Ends of logins (`mcpLoginResult`). */
  subscribeLogins(listener: (r: McpLoginResult) => void): () => void {
    return this.oauth.subscribe(listener);
  }

  /** The daemon's OAuth callback URL, once its HTTP server listens. */
  setOAuthRedirectUrl(url: string | null): void {
    this.oauth.setRedirectUrl(url);
  }

  subscribe(listener: (e: McpStatusEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(e: McpStatusEvent): void {
    for (const l of this.listeners) l(e);
  }

  // ---- the servers of a folder ----

  /** The `.mcp.json` entries of a folder: none without the file. Throws `mcp_project_config_invalid`. */
  async projectEntries(root: string): Promise<ProjectEntry[]> {
    const path = join(root, PROJECT_FILE);
    let text: string;
    try {
      // Read before any approval, from a repository: no blocking on a pipe or a device, and a bounded size.
      const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
      try {
        const st = await file.stat();
        if (!st.isFile()) throw new Error("not a regular file");
        if (st.size > MAX_PROJECT_FILE_BYTES) throw new Error(`larger than ${MAX_PROJECT_FILE_BYTES} bytes`);
        const buf = Buffer.alloc(MAX_PROJECT_FILE_BYTES + 1);
        const { bytesRead } = await file.read(buf, 0, buf.length, 0);
        if (bytesRead > MAX_PROJECT_FILE_BYTES) throw new Error(`larger than ${MAX_PROJECT_FILE_BYTES} bytes`);
        text = buf.subarray(0, bytesRead).toString("utf8");
      } finally {
        await file.close();
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT" || (err as NodeJS.ErrnoException).code === "ENOTDIR") return [];
      throw new DaemonError("mcp_project_config_invalid", { path }, (err as Error).message);
    }
    return parseProjectFile(text, path);
  }

  /**
   * Every server of a folder with its approval. An approval whose entry changed since is withdrawn here
   * (the user approves the new entry). `projectError`: the `.mcp.json` could not be read (global ones only).
   */
  private async effective(folder: McpFolder | null): Promise<{ list: Effective[]; projectError?: UserError }> {
    const list: Effective[] = [];
    let entries: ProjectEntry[] = [];
    let projectError: UserError | undefined;
    if (folder && !folder.globalOnly) {
      try {
        entries = await this.projectEntries(folder.configRoot ?? folder.root);
      } catch (err) {
        projectError = toUserError(err);
      }
    }
    const projectNames = new Set(entries.map((e) => e.name));
    // A global server limited to projects (MCP-181) is a folder's only in those projects; without a folder (the
    // settings) every one is.
    const access = folder ? accessProject(folder) : null;
    for (const name of this.registry.names()) {
      if (projectNames.has(name)) continue;
      const config = this.registry.get(name)!;
      if (folder && !availableIn(config, access)) continue;
      list.push({ name, scope: "global", config, approved: true });
    }
    for (const e of entries) {
      list.push({
        name: e.name,
        scope: "project",
        config: e.config ?? { type: "stdio" },
        // Approved with exactly this entry: a changed entry needs a new approval (other versions stay
        // approved, e.g. in another worktree of the repository).
        approved: !e.error && this.registry.isApproved(folder!.project, e.name, e.hash),
        hash: e.hash,
        ...(e.error ? { error: e.error } : {}),
        ...(this.registry.get(e.name) ? { shadowsGlobal: true } : {}),
      });
    }
    // A project server of this folder that is gone from the file, or no longer approved as it is now, stops.
    // Not on a lookup of global servers only (a session without a folder, POLISH-084): it read no file, so
    // the project servers another session runs in the same folder stay.
    if (folder && !folder.globalOnly && !projectError) {
      const usable = new Map(list.filter((e) => e.scope === "project" && e.approved).map((e) => [e.name, configKey(e.config)]));
      const source = folder.configRoot ?? folder.root;
      void this.stopWhere((r, key) => r.scope === "project" && r.instance.spec.root === folder.root && r.configRoot === source && usable.get(nameOfKey(key)) !== r.configKey);
    }
    return { list, ...(projectError ? { projectError } : {}) };
  }

  /** The instance key: a stdio server runs once per folder, a global HTTP server once. */
  private keyOf(e: { name: string; scope: McpScope; config: McpServerConfig }, root: string | null): string {
    const where = e.scope === "global" && e.config.type !== "stdio" ? "" : (root ?? "");
    return `${e.scope}\0${where}\0${e.name}`;
  }

  private rootOfKey(e: { scope: McpScope; config: McpServerConfig }, root: string | null): string | null {
    return e.scope === "global" && e.config.type !== "stdio" ? null : root;
  }

  /** The state of a server for a folder, as clients see it. */
  private stateOf(e: Effective, folder: McpFolder | null): McpServerState {
    if (e.error) return { status: "error", error: toUserError(e.error) };
    if (!e.approved) return { status: "needs_approval", error: { code: "mcp_needs_approval", params: { name: e.name, project: folder!.project } } };
    const r = this.running.get(this.keyOf(e, instanceRoot(folder)));
    // A project entry's instance counts only for the file it was read from (MCP-055), as `instanceOf` reuses it.
    const sameSource = e.scope !== "project" || r?.configRoot === (folder ? (folder.configRoot ?? folder.root) : null);
    return r && r.configKey === configKey(e.config) && sameSource ? r.instance.state : { status: "idle" };
  }

  private info(e: Effective, folder: McpFolder | null): McpServerInfo {
    const c = e.config;
    const out: McpServerInfo = { name: e.name, scope: e.scope, transport: c.type, state: this.stateOf(e, folder) };
    if (c.type === "stdio") {
      if (c.command !== undefined) out.command = c.command;
      out.args = c.args ?? [];
      if (e.scope === "global") {
        out.env = { ...c.env };
        out.secretEnv = Object.keys(c.secretEnv ?? {}).filter((k) => this.registry.hasSecret(c.secretEnv![k]!) !== false);
      } else {
        // A project's variables change what runs (`NODE_OPTIONS`, `PATH`...): the user sees them before approving.
        out.env = { ...c.env };
      }
    } else {
      if (c.url !== undefined) out.url = c.url;
      if (e.scope === "global") {
        out.headers = { ...c.headers };
        out.secretHeaders = Object.keys(c.secretHeaders ?? {}).filter((k) => this.registry.hasSecret(c.secretHeaders![k]!) !== false);
      } else out.headerKeys = Object.keys(c.headers ?? {});
    }
    if (e.scope === "project") {
      const vars = entryVariables(c);
      if (vars.length) out.variables = vars;
    }
    if (c.timeoutMs !== undefined) out.timeoutMs = c.timeoutMs;
    if (e.scope === "global" && c.connector !== undefined) out.connector = c.connector;
    if (e.scope === "global" && c.projects !== undefined) out.projects = [...c.projects];
    if (e.scope === "global" && c.direct) out.direct = true;
    const target = this.targetOf(e, folder);
    if (target) {
      const signedIn = this.oauth.signedIn(target);
      if (signedIn !== undefined) out.signedIn = signedIn;
    }
    if (e.scope === "project") {
      out.approved = e.approved;
      out.configHash = e.hash!;
      if (e.shadowsGlobal) out.shadowsGlobal = true;
    }
    return out;
  }

  /** The servers for `mcp.list`: global ones, and with a folder its project's. */
  async list(folder: McpFolder | null): Promise<{ servers: McpServerInfo[]; projectError?: UserError }> {
    const { list, projectError } = await this.effective(folder);
    const servers: McpServerInfo[] = [];
    if (folder) {
      // Global servers in the settings' order; one not for this folder's project (MCP-181) as it is without a folder.
      const listed = new Map(list.filter((e) => e.scope === "global").map((e) => [e.name, e]));
      const hidden = new Set(list.filter((e) => e.scope === "project" && e.shadowsGlobal).map((e) => e.name));
      for (const name of this.registry.names()) {
        const e = listed.get(name);
        if (e) servers.push(this.info(e, folder));
        else if (!hidden.has(name)) servers.push(this.info({ name, scope: "global", config: this.registry.get(name)!, approved: true }, null));
      }
      for (const e of list) if (e.scope === "project") servers.push(this.info(e, folder));
    } else servers.push(...list.map((e) => this.info(e, null)));
    // The global ones a project server hides are still listed (the settings show them).
    if (folder) {
      for (const e of list) {
        if (e.scope === "project" && e.shadowsGlobal) {
          const config = this.registry.get(e.name)!;
          // One not for this folder's project (MCP-181): its folder-less state, as above (codex round 2).
          servers.push(this.info({ name: e.name, scope: "global", config, approved: true }, availableIn(config, accessProject(folder)) ? folder : null));
        }
      }
    }
    if (folder) {
      // What a session in this folder gets (MCP-184): the composer's MCP list shows only these.
      const used = new Set(list.filter((e) => e.scope === "global" || (e.approved && !e.error)).map((e) => `${e.scope}:${e.name}`));
      for (const s of servers) if (used.has(`${s.scope}:${s.name}`)) s.inSession = true;
    }
    return { servers, ...(projectError ? { projectError } : {}) };
  }

  /** One server of a folder (the project's of that name first), for commands. */
  private async find(name: string, folder: McpFolder | null, scope?: McpScope): Promise<Effective> {
    const { list } = await this.effective(folder);
    const e = list.find((x) => x.name === name && (scope === undefined || x.scope === scope));
    if (e) return e;
    if (scope !== "project") {
      const g = this.registry.get(name);
      // Not one limited to other projects (MCP-181): a session there does not get it.
      if (g && (!folder || availableIn(g, accessProject(folder)))) return { name, scope: "global", config: g, approved: true };
    }
    throw new DaemonError("unknown_mcp_server", { name });
  }

  /**
   * A server for a command of the settings (`find`), with the folder it is run for: a global server limited to
   * projects the folder is not one of (MCP-181) is the folder-less one, so it never runs there.
   */
  private async command(name: string, folder: McpFolder | null, scope?: McpScope): Promise<{ e: Effective; folder: McpFolder | null }> {
    const e = await this.find(name, folder, scope).catch((err) => {
      const g = scope !== "project" ? this.registry.get(name) : undefined;
      if (folder && g && !availableIn(g, accessProject(folder))) return null;
      throw err;
    });
    if (e) return { e, folder };
    return { e: await this.find(name, null, scope), folder: null };
  }

  async serverInfo(name: string, folder: McpFolder | null): Promise<McpServerInfo> {
    const c = await this.command(name, folder);
    return this.info(c.e, c.folder);
  }

  /** The running instance of a server for a folder, made when there is none (or the entry changed). */
  private instanceOf(e: Effective, folder: McpFolder | null): McpInstance {
    if (this.closed) throw new DaemonError("shutting_down");
    if (e.error) throw e.error;
    if (!e.approved) throw new DaemonError("mcp_needs_approval", { name: e.name, project: folder!.project });
    const root = this.rootOfKey(e, instanceRoot(folder));
    const key = this.keyOf(e, root);
    const ck = configKey(e.config);
    const old = this.running.get(key);
    const source = folder ? (folder.configRoot ?? folder.root) : null;
    // A project entry is also checked where it was read: a start reads that file again (MCP-055).
    if (old && old.configKey === ck && (e.scope !== "project" || old.configRoot === source)) {
      old.usedAt = this.now();
      return old.instance;
    }
    if (old) void old.instance.close();
    const name = e.name;
    const scope = e.scope;
    const config = e.config;
    const instance = new McpInstance(
      {
        name,
        scope,
        root,
        fallbackCwd: this.opts.fallbackCwd ?? homedir(),
        resolve: () => this.resolve(name, scope, config, ck, folder),
      },
      (state) => {
        if (this.running.get(key)?.instance === instance) this.emit({ name, scope, root, state });
      },
      this.opts.instance,
    );
    this.running.set(key, { instance, configKey: ck, configKind: config.type, scope, project: scope === "project" ? folder!.project : root !== null && folder ? accessProject(folder) : null, usedAt: this.now(), configRoot: source });
    return instance;
  }

  /**
   * The entry with its secret values in place, read at each start. The entry is checked again first: a
   * start after a pause (a crash) must not run an entry that was removed, changed or is no longer approved.
   */
  private async resolve(name: string, scope: McpScope, config: McpServerConfig, ck: string, folder: McpFolder | null): Promise<ResolvedServer> {
    if (scope === "global") {
      const current = this.registry.get(name);
      if (!current) throw new DaemonError("unknown_mcp_server", { name });
      if (configKey(current) !== ck) throw new DaemonError("mcp_server_exited", { name }, "the entry changed");
      // No longer for this folder's project (MCP-181): not started there again. Only an instance of a folder: a shared
      // one (HTTP, or one without a folder) serves whoever may use it, each checked when it asks (codex round 1).
      if (folder && this.rootOfKey({ scope, config: current }, instanceRoot(folder)) !== null && !availableIn(current, accessProject(folder))) {
        throw new DaemonError("unknown_mcp_server", { name });
      }
      this.entryCheck?.(name, current);
    } else {
      if (folder?.globalOnly) throw new DaemonError("unknown_mcp_server", { name });
      const entry = (await this.projectEntries(folder!.configRoot ?? folder!.root)).find((e) => e.name === name);
      if (!entry || entry.error || configKey(entry.config!) !== ck) throw new DaemonError("unknown_mcp_server", { name });
      if (!this.registry.isApproved(folder!.project, name, entry.hash)) throw new DaemonError("mcp_needs_approval", { name, project: folder!.project });
    }
    // `${VAR}` of a project entry, from the daemon's environment at each start (MCP-048).
    const rawConfig = config;
    let expanded: string[] = [];
    if (scope === "project") {
      const e = expandEntry(name, config, programEnv(this.opts.env));
      config = e.config;
      expanded = e.values;
    }
    const secrets = scope === "global" ? await this.registry.secretsOf(config) : { env: {}, headers: {} };
    // Values the client never sees are masked in logs and error details: secret ones, and a project
    // server's headers (which may hold tokens).
    const secretValues: Record<string, string> = {};
    for (const [k, v] of Object.entries(secrets.env)) secretValues[`env.${k}`] = v;
    for (const [k, v] of Object.entries(secrets.headers)) secretValues[`headers.${k}`] = v;
    if (scope === "project") for (const [k, v] of Object.entries(config.headers ?? {})) secretValues[`headers.${k}`] = v;
    // `Bearer <token>`: a server may quote the token alone, so it is masked too.
    for (const [k, v] of Object.entries(secretValues)) {
      const credential = k.startsWith("headers.") ? /^[A-Za-z][\w.-]*\s+(\S.*)$/.exec(v)?.[1] : undefined;
      if (credential) secretValues[`${k}.credential`] = credential;
    }
    // Values taken from the environment may be tokens (`${GITHUB_TOKEN}`).
    // A short one hides the details of the server's errors altogether (it cannot be masked safely).
    expanded.forEach((v, i) => (secretValues[`var.${i}`] = v));
    const out: ResolvedServer = { config, env: { ...config.env, ...secrets.env }, headers: { ...config.headers, ...secrets.headers }, secretValues };
    // Signed in by OAuth: the provider adds the token (refreshed first when it is at its end).
    const target = this.targetOf({ name, scope, config: rawConfig }, folder);
    const provider = target ? await this.oauth.providerFor(target) : undefined;
    if (provider) {
      out.authProvider = provider;
      out.liveSecrets = () => provider.seen;
      out.oauthFetch = this.oauth.fetchFor();
    } else if (target) {
      // A device flow grant (LINK-107): the daemon adds and refreshes its bearer token.
      const bearer = await this.oauth.bearerFor(target);
      if (bearer) {
        out.bearer = bearer;
        out.liveSecrets = () => bearer.seen;
      }
    }
    // A process started in the folder of a session without a folder: the folder checked again at each start, a
    // restart after a crash included, last before the start (after the secrets are read). Only a stdio server
    // runs there: a shared HTTP one does not depend on the session that started it (POLISH-084, codex rounds 1-2).
    if (folder?.globalOnly && !folder.home && config.type === "stdio") await assertOwnFolder(folder.root);
    return out;
  }

  /** Stops (and forgets) the instances that match; each tells clients it is `idle` now. */
  private async stopWhere(match: (r: Running, key: string) => boolean): Promise<void> {
    const stops: Promise<void>[] = [];
    for (const [key, r] of [...this.running]) {
      if (!match(r, key)) continue;
      this.running.delete(key);
      stops.push(r.instance.close());
      const { name, scope, root } = r.instance.spec;
      this.emit({ name, scope, root, state: { status: "idle" } });
    }
    const all = Promise.all(stops).then(() => {});
    // `close()` waits for these too: the daemon does not exit before the processes end.
    this.stopping.add(all);
    void all.finally(() => this.stopping.delete(all));
    await all;
  }

  // ---- commands ----

  /** The tools of one server (started if needed). */
  async tools(name: string, at: McpFolder | null): Promise<{ scope: McpScope; root: string | null; tools: McpToolInfo[] }> {
    const { e, folder } = await this.command(name, at);
    const instance = this.instanceOf(e, folder);
    await instance.ready();
    return { scope: e.scope, root: instance.spec.root, tools: instance.tools };
  }

  /**
   * Stops and starts a server now. With a folder: its instance there. Without: every running instance of
   * the global server, or its folder-less one when none runs. Resolves with the server's info after.
   */
  async restart(name: string, at: McpFolder | null): Promise<McpServerInfo> {
    const { e, folder } = await this.command(name, at);
    // Every instance only when asked without a folder: one asked for a folder not of its projects (MCP-181) is the
    // folder-less instance alone, never another project's (codex round 1).
    if (!at && e.scope === "global") {
      const keys = [...this.running].filter(([key, r]) => r.scope === "global" && nameOfKey(key) === name && r.configKey === configKey(e.config));
      if (keys.length > 0) {
        // A restart is a use: the idle sweep leaves the new process alone.
        for (const [, r] of keys) r.usedAt = this.now();
        await Promise.all(keys.map(([, r]) => r.instance.restart()));
        // The state of the restarted instances (each also went out as `mcpStatus`): the worst one.
        const info = this.info(e, null);
        info.state = worst(keys.map(([, r]) => r.instance.state));
        return info;
      }
    }
    await this.instanceOf(e, folder).restart();
    return this.info(e, folder);
  }

  /**
   * Starts an OAuth login of an HTTP server (a project one when `folder` has it): the URL for the browser.
   * Once the browser comes back with a code and the tokens are stored, the server's instance for `folder`
   * starts again. Errors: `unknown_mcp_server`, `mcp_needs_approval`, `mcp_server_invalid`,
   * `mcp_oauth_unsupported`, `mcp_oauth_unreachable`, `mcp_oauth_failed`.
   */
  async login(name: string, at: McpFolder | null): Promise<{ loginId: string; url: string; scope: McpScope }> {
    const { e, target, hooks } = await this.loginOf(name, at);
    const { loginId, url } = await this.oauth.start(target, hooks);
    return { loginId, url, scope: e.scope };
  }

  /**
   * Starts a device flow login of an HTTP server with an app's client id (LINK-107, a connector's): the code the
   * user enters on the service's page. Once signed in, the server starts again as after `login`. Errors as `login`.
   */
  async deviceLogin(name: string, folder: McpFolder | null, flow: DeviceFlowSpec): Promise<DeviceLoginStart & { scope: McpScope }> {
    const { e, target, hooks } = await this.loginOf(name, folder);
    return { ...(await this.oauth.startDevice(target, flow, hooks)), scope: e.scope };
  }

  /** What a login of a server needs: its entry checked, its OAuth target, the hooks around the grant. */
  private async loginOf(name: string, at: McpFolder | null): Promise<{ e: Effective; target: OAuthTarget; hooks: LoginHooks }> {
    if (this.closed) throw new DaemonError("shutting_down");
    const { e, folder } = await this.command(name, at);
    if (e.error) throw e.error;
    if (!e.approved) throw new DaemonError("mcp_needs_approval", { name, project: folder!.project });
    const target = this.targetOf(e, folder);
    if (!target) throw new DaemonError("mcp_oauth_unsupported", { name });
    if (e.scope === "global") this.entryCheck?.(name, e.config);
    const ck = configKey(e.config);
    /** The entry as it is now: still this server, approved, with the same entry (a project one: the approved version). */
    const current = async (): Promise<Effective> => {
      const now = await this.find(name, folder, e.scope).catch(() => null);
      if (!now) throw new DaemonError("unknown_mcp_server", { name });
      if (now.error) throw now.error;
      if (!now.approved) throw new DaemonError("mcp_needs_approval", { name, project: folder!.project });
      if (configKey(now.config) !== ck) throw new DaemonError("mcp_config_changed", { name, ...(folder ? { project: folder.project } : {}) });
      return now;
    };
    return {
      e,
      target,
      hooks: {
        check: async () => void (await current()),
        onSignedIn: async () => {
          const now = await current();
          // Every instance on these credentials (a project server runs per worktree), and this folder's.
          const mine = this.instanceOf(now, folder);
          const others = this.runningOn(now, target).filter((i) => i !== mine);
          await Promise.all([mine.restart(), ...others.map((i) => i.restart())]);
        },
      },
    };
  }

  /** OAuth logins still waiting (REL-241, see `McpOAuth.loginsWaiting`): `drain` counts them as work. */
  loginsWaiting(): number {
    return this.oauth.loginsWaiting();
  }

  /** Cancels one login by its id (LINK-106, see `McpOAuth.cancel`): whether one was under way. */
  cancelLogin(loginId: string): boolean {
    return this.oauth.cancel(loginId);
  }

  /**
   * Signs out of an HTTP server: tokens revoked (when the authorization server can) and deleted with the
   * registration; a running instance starts again (a server that wants a login shows `needs_auth`).
   */
  async logout(name: string, at: McpFolder | null): Promise<McpServerInfo> {
    const { e, folder } = await this.command(name, at);
    const target = this.targetOf(e, folder);
    if (!target) throw new DaemonError("mcp_oauth_unsupported", { name });
    await this.oauth.logout(target);
    await Promise.all(this.runningOn(e, target).map((i) => i.restart()));
    return this.info(e, folder);
  }

  /** The running instances that use a target's OAuth credentials (same server, scope, project and URL; other fields may differ). */
  private runningOn(e: Effective, target: OAuthTarget): McpInstance[] {
    return [...this.running]
      .filter(([key, r]) => r.scope === e.scope && nameOfKey(key) === e.name && (e.scope === "global" || r.project === target.project) && this.urlOf({ name: e.name, scope: e.scope, config: JSON.parse(r.configKey) as McpServerConfig }) === target.url)
      .map(([, r]) => {
        // A restart after a login or a logout is a use (the idle sweep leaves it alone).
        r.usedAt = this.now();
        return r.instance;
      });
  }

  /** The browser came back to the daemon's callback page (see `McpOAuth.callback`). */
  oauthCallback(query: URLSearchParams): ReturnType<McpOAuth["callback"]> {
    return this.oauth.callback(query);
  }

  /** Approves a project server as the client showed it (`hash`): `mcp_config_changed` if `.mcp.json` changed since. */
  async approve(folder: McpFolder, name: string, hash: string): Promise<void> {
    const e = await this.find(name, folder, "project");
    if (hash !== e.hash) throw new DaemonError("mcp_config_changed", { name, project: folder.project });
    // An entry the daemon cannot use is not approved: the user fixes `.mcp.json` first.
    if (e.error) throw e.error;
    await this.registry.approve(folder.project, name, e.hash!);
    this.toldApproval.delete(`${folder.root}\0${name}\0${e.hash}`);
    this.emit({ name, scope: "project", root: folder.root, state: this.stateOf({ ...e, approved: true }, folder) });
  }

  /** Withdraws a project server's approval; its instances in the project stop. */
  async revoke(folder: McpFolder, name: string): Promise<void> {
    // Also for an entry gone from the file meanwhile, as long as it has an approval.
    const e = await this.find(name, folder, "project").catch((err) => {
      if (this.registry.hasApproval(folder.project, name)) return null;
      throw err;
    });
    await this.registry.revoke(folder.project, name);
    if (e) this.emit({ name, scope: "project", root: folder.root, state: this.stateOf({ ...e, approved: false }, folder) });
  }

  // ---- API for sessions (MCP-048, MCP-050) ----

  /**
   * The servers a session in `folder` uses, without starting them: every global one plus the approved
   * project ones (a project server hides the global one of its name). Unapproved and broken project
   * entries are left out; clients learn of them by `mcpStatus` (`needs_approval`, `error`), once per entry.
   */
  async sessionServers(folder: McpFolder): Promise<Array<{ name: string; scope: McpScope }>> {
    return (await this.sessionEntries(folder)).map(({ name, scope }) => ({ name, scope }));
  }

  private async sessionEntries(folder: McpFolder): Promise<Effective[]> {
    const { list, projectError } = await this.effective(folder);
    if (projectError) console.warn(`[mcp] ${folder.root}: ${projectError.code}${projectError.detail ? `: ${projectError.detail}` : ""}`);
    const out: Effective[] = [];
    for (const e of list) {
      if (e.scope === "project" && (!e.approved || e.error)) {
        const told = `${folder.root}\0${e.name}\0${e.hash}`;
        if (!this.toldApproval.has(told)) {
          this.toldApproval.add(told);
          this.emit({ name: e.name, scope: "project", root: folder.root, state: this.stateOf(e, folder) });
        }
        continue;
      }
      out.push(e);
    }
    return out;
  }

  /**
   * The tools of every server of a session (`sessionServers`), starting the ones not running. Servers
   * start side by side; one that fails is listed with its `error` and no tools (the others still count).
   * Call it before each turn: a new server, a changed entry or `list_changed` shows from then on.
   */
  async sessionTools(folder: McpFolder, off?: ReadonlySet<string>): Promise<McpSessionServerTools[]> {
    // `off` (MCP-184): `<scope>:<name>` keys of the servers the session turned off; they are left out and not started.
    const entries = (await this.sessionEntries(folder)).filter((e) => !off?.has(`${e.scope}:${e.name}`));
    return Promise.all(
      entries.map(async (e): Promise<McpSessionServerTools> => {
        const { name, scope } = e;
        try {
          const instance = this.instanceOf(e, folder);
          await instance.ready();
          return { name, scope, tools: instance.tools, revision: revisionOf(e.config), ...(scope === "global" && e.config.direct ? { direct: true } : {}) };
        } catch (err) {
          return { name, scope, tools: [], error: toUserError(err) };
        }
      }),
    );
  }

  /**
   * Calls tool `tool` of server `server` for a session in `folder` (the server a session there sees under
   * that name; started if needed). `timeoutMs` overrides the entry's. `signal` cancels: `aborted`. Errors:
   * `unknown_mcp_server`, `mcp_needs_approval`, `mcp_timeout`, `mcp_server_exited`, `mcp_unavailable`,
   * `mcp_unauthorized`, `mcp_request_failed`, the start's. A tool's own failure is a result with `isError`.
   */
  async callTool(
    folder: McpFolder,
    server: string,
    tool: string,
    args: Record<string, unknown> | undefined,
    opts: { signal?: AbortSignal; timeoutMs?: number; expect?: McpCallExpectation } = {},
  ): Promise<CallToolResult> {
    const e = await this.find(server, folder);
    const x = opts.expect;
    // The call was allowed for the server as listed for the turn: another one (a project server that now
    // hides the global one, a changed entry) is not called (`mcp_server_changed`).
    if (x && (x.scope !== e.scope || (x.revision !== undefined && x.revision !== revisionOf(e.config)))) {
      throw new DaemonError("mcp_server_changed", { name: server, tool });
    }
    const instance = this.instanceOf(e, folder);
    if (x?.readOnly) {
      // A stop ends this wait too (the server may be starting).
      await abortable(instance.ready(), opts.signal);
      if (instance.tools.find((t) => t.name === tool)?.annotations?.readOnlyHint !== true) throw new DaemonError("mcp_server_changed", { name: server, tool });
    }
    return instance.callTool(tool, args, { ...(opts.signal ? { signal: opts.signal } : {}), ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}) });
  }

  /** The server a session in `folder` gets under `name` now: its scope and entry revision (null: none). */
  async serverRevision(folder: McpFolder, name: string): Promise<{ scope: McpScope; revision: string } | null> {
    const e = (await this.sessionEntries(folder)).find((x) => x.name === name);
    return e ? { scope: e.scope, revision: revisionOf(e.config) } : null;
  }

  /** Stops every server (the daemon stops). */
  async close(): Promise<void> {
    this.closed = true;
    if (this.idleTimer) clearInterval(this.idleTimer);
    this.unsubscribe();
    this.oauth.close();
    const all = [...this.running.values()];
    this.running.clear();
    await Promise.all([...all.map((r) => r.instance.close()), ...this.stopping]);
  }
}

function nameOfKey(key: string): string {
  return key.slice(key.lastIndexOf("\0") + 1);
}

/** What an instance runs (`entryKey`: `projects` and `direct` left out, MCP-181, MCP-183). */
function configKey(c: McpServerConfig): string {
  return entryKey(c);
}

/** `p`, or `aborted` as soon as `signal` fires. */
function abortable<T>(p: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return p;
  if (signal.aborted) return Promise.reject(new DaemonError("aborted"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new DaemonError("aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

/** A short id of an entry, for `McpSessionServerTools.revision`. */
function revisionOf(c: McpServerConfig): string {
  return createHash("sha256").update(configKey(c)).digest("hex").slice(0, 16);
}

const SEVERITY: Record<McpServerState["status"], number> = { ready: 0, idle: 1, starting: 2, needs_approval: 3, needs_auth: 4, error: 5 };

/** The state that needs attention most among several instances of one server. */
function worst(states: McpServerState[]): McpServerState {
  return states.reduce((a, b) => (SEVERITY[b.status] > SEVERITY[a.status] ? b : a));
}
