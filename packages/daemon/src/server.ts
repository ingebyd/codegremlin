import { selectCompactionMethod } from "./compaction/jev.ts";
import { OpenRouter } from "./compaction/openrouter.ts";
import { CompactionSettingsStore } from "./compaction/settings.ts";
import { canEmbed, settingsEmbedder } from "./memory/embeddings.ts";
import { MemorySettingsStore } from "./memory/settings.ts";
import { normalizeSearxngUrl, WebSettingsStore } from "./web/settings.ts";
import { ToolGroupsSettingsStore } from "./tool-groups-settings.ts";
import { ImageGenSettingsError, ImageGenSettingsStore } from "./imagegen/settings.ts";
import { comfyuiModelList } from "./imagegen/split.ts";
import { roleInfos } from "./roles.ts";
import { searxngSearch } from "./web/search.ts";
import { resolve } from "node:path";
import { MEMORY_FILES, MEMORY_LIMITS, normalizeMemory, type MemoryFile, type MemoryStore } from "./memory/store.ts";
import type { ServerWebSocket } from "bun";
import { getModels } from "@mariozechner/pi-ai";
import { ConnectionRegistry } from "./connection-registry.ts";
import { testConnection, type TestOptions } from "./connection-test.ts";
import { isOnThisMac, kindOf, typeOf, urlOf, type ConnectionConfig } from "./connections.ts";
import { tokenMatches } from "./daemon-info.ts";
import { DaemonError, toUserError } from "./errors.ts";
import { httpStatus, withConnections, type DiscoveryResult, type PortAnswer } from "./discovery.ts";
import { ModelAutoloader, type AutoloadOptions } from "./model-autoload.ts";
import { sameModel } from "./model-change.ts";
import { ModelMonitor } from "./model-monitor.ts";
import { lmStudioList, loadModel, serverRoot, unloadModel, type LoadOptions } from "./model-scan.ts";
import { connectionModel, type ModelsProbe } from "./models.ts";
import { ProfileRegistry, checkModelId, profileDefaults } from "./profiles.ts";
import { McpManager, commandFolder as projectCommandFolder, type McpFolder } from "./mcp/manager.ts";
import { OAUTH_CALLBACK_PATH } from "./mcp/oauth.ts";
import { sessionFolder } from "./mcp/tools.ts";
import { McpRegistry } from "./mcp/registry.ts";
import { Connectors, type ConnectorSpec } from "./mcp/connectors.ts";
import { DRAIN_LEASE_MS, PROTOCOL_VERSION, type ClientMessage, type ConnectionInput, type LanScan, type McpServerInput, type MemoryFileState, type ModelInfo, type ModelProfile, type ModelProfileDefaults, type ModelProfileInput, type PromptImage, type ServerMessage } from "./protocol.ts";
import type { SessionManager } from "./sessions.ts";
import { workUnderWay } from "./idle-exit.ts";

export interface DaemonServerOptions {
  manager: SessionManager;
  /** 0 picks a free port (tests). */
  port: number;
  hostname?: string;
  /**
   * One look at the default connection's model server: for `init`, `create` without a model,
   * `refreshModels` and polling. Used when `probeConnection` is absent.
   */
  probeModels?: () => Promise<ModelsProbe>;
  /** One look at a connection's model server (any non-cloud connection, by its settings): the model scan. */
  probeConnection?: (c: ConnectionConfig) => Promise<ModelsProbe>;
  /**
   * Looks for model servers on `127.0.0.1` (`discoverServers`): once at start and on `discovery.scan`.
   * Absent: no search (tests), `discovery.scan` answers an empty result.
   */
  discover?: () => Promise<DiscoveryResult>;
  /**
   * The known ports that answer now (`answeringPorts`, CONN-134): the cheap look repeated while a client is
   * connected and on `servers.recheck`; `discover` runs again only when the set changes. Absent: no
   * re-check of the search (tests of other things).
   */
  discoverPing?: () => Promise<PortAnswer[]>;
  /**
   * Looks for model servers on the local network (`scanLan`, CONN-252): only on `discovery.lan`, never by itself.
   * Absent: `discovery.lan` ends at once with nothing (tests).
   */
  scanLan?: (opts: { signal: AbortSignal; onProgress: (scan: LanScan) => void }) => Promise<LanScan>;
  /** How often `discoverPing` runs while a client is connected (CONN-134). Default 12 s. */
  serverRecheckMs?: number;
  /** For `models.load` / `models.unload` (tests shorten the timeout). */
  loadOptions?: LoadOptions;
  /** Loads on a pick (CONN-120; tests shorten the timeout and the poll of a llama.app load). Default: `loadOptions`. */
  autoloadOptions?: AutoloadOptions;
  /**
   * The daemon's connections. Default: one implicit `local` of `llmUrl`, in memory only. The server
   * keeps the session manager's connection list in step with it.
   */
  connections?: ConnectionRegistry;
  /** Model profiles (SPEC 4.3). Default: none, kept in memory only. */
  profiles?: ProfileRegistry;
  /**
   * What a model uses where its profile sets nothing (`SessionModelHooks.profileDefaults`, which knows the
   * context sizes the servers reported). Default: from the connection's settings alone.
   */
  profileDefaults?: (connectionId: string, modelId: string) => ModelProfileDefaults;
  /**
   * MCP servers (MCP-047). Default: an in-memory registry without a key store and its own manager, stopped
   * with the server. Passed in: the caller stops the manager (after `stop()`).
   */
  mcp?: { registry: McpRegistry; manager: McpManager };
  /** The connector catalog (LINK-104). Default: GitHub and Linear (tests point it at fake servers). */
  connectorCatalog?: readonly ConnectorSpec[];
  /**
   * Compaction settings (M6), the same store the session manager reads its threshold from. Default: in
   * memory only, with the defaults.
   */
  compaction?: CompactionSettingsStore;
  /**
   * The OpenRouter key of `jev` compactions (COMPACT-058), the same one the session manager's `jev` method
   * uses. Default: in memory only, without a key. Without `compaction`, the server wires the manager's
   * method choice to its own store and this.
   */
  openRouter?: OpenRouter;
  /**
   * Memory settings (MEM-129): the embedding model of the manager's chat index. Default: in memory only, none set;
   * the server then wires the index's embedder to it and to `connections`.
   */
  memorySettings?: MemorySettingsStore;
  /**
   * Web settings (WEB-135). Default: in memory only, off until an address is set. Without them, the server wires the
   * manager's web tools to its own store.
   */
  webSettings?: WebSettingsStore;
  /**
   * Tool group settings (TOOL-173). Default: in memory only, no groups from the start. Without them, the server wires
   * the manager's start groups to its own store.
   */
  toolGroupsSettings?: ToolGroupsSettingsStore;
  /**
   * Image generation settings (IMG-203). Default: in memory only. Without them, the server wires the manager's image
   * servers to its own store.
   */
  imageGenSettings?: ImageGenSettingsStore;
  /** How long `web.test` waits for SearXNG; default 15 s. For tests. */
  webTestTimeoutMs?: number;
  /** For `connections.test` (tests shorten the timeout). */
  testOptions?: TestOptions;
  /** How often the model server is polled while a client is connected. Default 5 s. */
  modelPollMs?: number;
  /** URL of the implicit `local` connection when `connections` is absent. */
  llmUrl: string;
  /** Secret every client must send in `hello`. */
  token: string;
  /** Model used when `create` names none. Default: `defaultModelOf`. */
  defaultModel?: (models: ModelInfo[]) => string | null;
  /**
   * Browser origins allowed to connect. Native clients (CLI, Electron main) send no `Origin`
   * and are always allowed; any browser page is refused unless listed here. Default: none.
   */
  allowedOrigins?: string[];
}

export interface DaemonServer {
  port: number;
  url: string;
  /** Clients connected now (CLI-234: a CLI-started daemon stops after a while with none). */
  clients(): number;
  /** When a client last connected or left (epoch ms): a client between two idle checks counts too. */
  lastClientAt(): number;
  /** Requests in work now (REL-240): messages not yet handled and commands still running outside their socket's queue. */
  inFlight(): number;
  stop(): Promise<void>;
}

/**
 * Parses `GREMLIN_ALLOWED_ORIGINS`: browser origins (exactly as the `Origin` header carries them)
 * separated by commas, e.g. `http://localhost:5173,app://desktop`. Blanks are skipped; unset or
 * empty gives none. `null` (the origin of sandboxed frames and `file:` pages) and `*` are refused:
 * they would let any page in.
 */
export function parseAllowedOrigins(raw: string | undefined): string[] {
  const origins: string[] = [];
  for (const part of (raw ?? "").split(",")) {
    const origin = part.trim();
    if (!origin) continue;
    if (origin === "null" || origin === "*" || /\s/.test(origin)) {
      throw new Error(`GREMLIN_ALLOWED_ORIGINS: "${origin}" is not an allowed origin`);
    }
    origins.push(origin);
  }
  return origins;
}

/** WebSocket close code after `auth_failed` (policy violation). */
export const CLOSE_AUTH_FAILED = 1008;

/** Clients join this topic after `hello` and get every session event from then on. */
const TOPIC = "events";

/** Loopback host names only: a page that rebinds its DNS to 127.0.0.1 still sends its own Host. */
const LOOPBACK_HOST = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i;

interface WsData {
  /** `hello` handled: `init` sent and subscribed to events. */
  ready: boolean;
  /** Auth failed and the socket is closing: later frames are ignored. */
  closed: boolean;
  /** Counted in `readyCount`. */
  counted: boolean;
  /** Messages of one socket are handled one at a time, in arrival order. */
  chain: Promise<void>;
}

/**
 * WebSocket server for GUI clients (SPEC 10). Localhost only. Each socket must send `hello` with the
 * daemon token first: it gets `init` and then all session events. Until then the socket gets no events
 * and its commands are refused; a missing or wrong token gets `auth_failed` and the socket is closed.
 * Replies to one client (`created`, `snapshot`, `error`) go to that client only. Errors are codes plus params (SPEC 8.1).
 */
export function startServer(opts: DaemonServerOptions): DaemonServer {
  const { manager } = opts;
  const pickDefault = opts.defaultModel ?? defaultModelOf;
  const allowedOrigins = new Set(opts.allowedOrigins ?? []);
  /**
   * Open sockets, tracked here because Bun (1.3.11) never counts a socket the server closed itself
   * as gone: after an `auth_failed` close, `server.stop()` would wait forever. See `stop()`.
   */
  const sockets = new Set<ServerWebSocket<WsData>>();
  let clientAt = Date.now();
  /**
   * Requests in work (REL-240): every message from its arrival (queued behind its socket's earlier ones too) until it is
   * handled, and every command that goes on outside the socket's queue (`detach`, model changes). `drain` reads it.
   */
  let inFlight = 0;
  const tracked = <T>(p: Promise<T>): Promise<T> => {
    inFlight++;
    return p.finally(() => inFlight--);
  };
  /** The socket whose `drain` was confirmed (REL-240): until it closes, or the lease ends, no request is taken. */
  let drainedBy: ServerWebSocket<WsData> | null = null;
  let drainTimer: ReturnType<typeof setTimeout> | undefined;
  const undrain = (): void => {
    clearTimeout(drainTimer);
    drainedBy = null;
  };
  let onAllClosed: (() => void) | null = null;
  /** Sockets past `hello`: the model server is polled only while there is one. */
  let readyCount = 0;

  const registry = opts.connections ?? ConnectionRegistry.inMemory({ llmUrl: opts.llmUrl });
  manager.setConnections(registry.all());
  const ownProfiles = opts.profiles === undefined;
  const profiles = opts.profiles ?? ProfileRegistry.inMemory(registry);
  const defaultsOf =
    opts.profileDefaults ??
    ((connectionId: string, modelId: string) => {
      const c = registry.get(connectionId);
      if (!c) throw new DaemonError("unknown_connection", { id: connectionId });
      return profileDefaults(c, modelId);
    });

  const ownMcp = opts.mcp === undefined;
  const mcpRegistry = opts.mcp?.registry ?? McpRegistry.inMemory();
  const mcp = opts.mcp?.manager ?? new McpManager({ registry: mcpRegistry });
  // Connectors (LINK-104): catalog MCP servers made and signed in by the connector commands.
  const connectors = new Connectors({ registry: mcpRegistry, manager: mcp, onChange: () => publishConnectors(), ...(opts.connectorCatalog ? { catalog: opts.connectorCatalog } : {}) });
  // A store of its own is the manager's too: a changed threshold must take effect.
  const compaction = opts.compaction ?? new CompactionSettingsStore();
  const openRouter = opts.openRouter ?? new OpenRouter();
  if (!opts.compaction) {
    manager.setCompactionThreshold(() => compaction.settings().threshold);
    manager.setCompactionMethod(selectCompactionMethod(() => compaction.settings().method, openRouter));
  }
  const memorySettings =
    opts.memorySettings ??
    new MemorySettingsStore(undefined, (id) => {
      const c = registry.get(id);
      return c !== undefined && canEmbed(c);
    });
  if (!opts.memorySettings) manager.chatIndex?.setEmbedder(settingsEmbedder(() => memorySettings.settings(), registry));
  const webSettings = opts.webSettings ?? new WebSettingsStore();
  if (!opts.webSettings) manager.setWebSettings(() => webSettings.settings());
  const webMessage = (reqId?: string): ServerMessage => ({ t: "webSettings", ...(reqId !== undefined ? { reqId } : {}), settings: webSettings.settings() });
  const toolGroupsSettings = opts.toolGroupsSettings ?? new ToolGroupsSettingsStore();
  if (!opts.toolGroupsSettings) manager.setStartGroups(() => toolGroupsSettings.settings().startGroups);
  const toolGroupsMessage = (reqId?: string): ServerMessage => ({ t: "toolGroupsSettings", ...(reqId !== undefined ? { reqId } : {}), settings: toolGroupsSettings.settings() });
  const imageGenSettings = opts.imageGenSettings ?? new ImageGenSettingsStore();
  // One source for the folder written here and the one installs are looked for in (codex round 2).
  manager.imageServers.setComfyuiPath(() => imageGenSettings.settings().comfyuiPath);
  /** Snapshots are numbered when they begin: a client keeps the newest begun, whatever order they end in. */
  let imageServersSeq = 0;
  const imageGenMessage = (reqId?: string): ServerMessage => ({ t: "imageGenSettings", ...(reqId !== undefined ? { reqId } : {}), settings: imageGenSettings.settings() });
  /** The image servers now (IMG-203), as the wire carries them. */
  const imageServersMessage = async (reqId?: string): Promise<ServerMessage> => {
    // The folder the installs are looked for with, read before they are.
    const comfyuiPath = imageGenSettings.settings().comfyuiPath;
    const seq = ++imageServersSeq;
    const snap = await manager.imageServers.snapshot();
    // ComfyUI's models for the settings (IMG-209); a server that does not tell them in time is shown without.
    const models = await Promise.all(snap.servers.map((x) => (x.kind === "comfyui" ? comfyuiModelList(x.url, 3000).catch(() => undefined) : Promise.resolve(undefined))));
    return {
      t: "imageServers",
      ...(reqId !== undefined ? { reqId } : {}),
      state: {
        seq,
        comfyuiPath,
        installs: snap.installs.map((i) => ({ id: i.id, kind: i.kind, path: i.path, ...(i.python !== undefined ? { python: i.python } : {}), status: i.status, ...(i.url !== undefined ? { url: i.url } : {}), owned: i.owned })),
        servers: snap.servers.map((x, i) => ({
          kind: x.kind,
          url: x.url,
          port: x.port,
          ...(x.version !== undefined ? { version: x.version } : {}),
          ...(x.ownedBy !== undefined ? { ownedBy: x.ownedBy } : {}),
          ...(models[i] !== undefined ? { models: models[i] } : {}),
        })),
      },
    };
  };
  /** Every client gets the image servers as they are now (a start or stop began or ended). */
  const publishImageServers = () => {
    void imageServersMessage().then(
      (m) => {
        if (!closing) server.publish(TOPIC, JSON.stringify(m));
      },
      (err) => console.warn("[imagegen] cannot read the image servers:", err),
    );
  };
  const memoryMessage = (reqId?: string): ServerMessage => {
    const index = manager.chatIndex?.stats();
    return { t: "memorySettings", ...(reqId !== undefined ? { reqId } : {}), settings: memorySettings.settings(), ...(index ? { index } : {}) };
  };

  const modelsMessage = (state: ModelsProbe): ServerMessage => ({
    t: "models",
    models: chatModels(state.models),
    defaultModel: pickDefault(state.models),
    llmOnline: state.online,
  });

  /**
   * One model monitor per connection. Anthropic and OpenAI list pi-ai's catalog; any other server is
   * asked for its models (a remote OpenAI-compatible one too). Only a local server makes its sessions
   * wait while it is down (SPEC 4.4); a cloud one that does not answer fails the run.
   */
  interface Watched {
    monitor: ModelMonitor;
    /** The settings the monitor was made for: another URL, type or key needs a new monitor. */
    key: string;
    local: boolean;
  }
  const monitors = new Map<string, Watched>();

  function probeOf(id: string): () => Promise<ModelsProbe> {
    return async () => {
      const c = registry.get(id);
      if (!c) return { online: false, models: [] };
      const type = typeOf(c);
      if (type === "anthropic" || type === "openai") {
        return {
          online: true,
          reachable: true,
          models: getModels(type).map((m) => ({
            id: m.id,
            contextWindow: m.contextWindow,
            contextKnown: true,
            name: m.name,
            capabilities: { vision: m.input.includes("image"), tools: true, reasoning: m.reasoning },
          })),
        };
      }
      if (opts.probeConnection) return opts.probeConnection(c);
      if (opts.probeModels && id === registry.defaultId()) return opts.probeModels();
      return { online: false, models: [] };
    };
  }

  function watch(c: ConnectionConfig): void {
    const key = JSON.stringify([typeOf(c), urlOf(c), c.keyRef ?? null, c.kind ?? null]);
    const old = monitors.get(c.id);
    if (old?.key === key) return;
    if (old) old.monitor.stop();
    const id = c.id;
    const local = kindOf(c) === "local";
    const monitor = new ModelMonitor({
      probe: probeOf(id),
      intervalMs: opts.modelPollMs,
      onChange: (state) => {
        if (id === registry.defaultId()) server.publish(TOPIC, JSON.stringify(modelsMessage(state)));
        if (registry.get(id)) server.publish(TOPIC, JSON.stringify(connectionModelsMessage(id, state)));
        // Sessions waiting for the server start (or continue) when it is back (SPEC 4.4).
        if (local) manager.setConnectionOnline(id, state.reachable ?? state.online);
        // The windows the scan found (PANEL-090).
        manager.refreshModelWindows(id);
        updatePolling();
      },
    });
    monitors.set(id, { monitor, key, local });
    if (local) {
      // A run that fails to reach the server asks again before it ends: down means wait in the queue.
      manager.setConnectionProbe(id, async () => {
        // A scan already in flight may have started before the run failed: ask again after it.
        const state = await monitor.refreshAfter();
        // The connection changed (or went) while asking: the old server's answer says nothing now.
        if (monitors.get(id)?.monitor !== monitor) return true;
        return state.reachable ?? state.online;
      });
    } else {
      manager.setConnectionProbe(id, null);
      manager.setConnectionOnline(id, true);
    }
    // A changed server: what was known about the old one says nothing.
    if (old) manager.setConnectionOnline(id, true);
    // Clients are looking: they learn the new (or changed) connection's models now, not at the next poll.
    if (readyCount > 0) void monitor.refresh();
  }

  function unwatch(id: string): void {
    const old = monitors.get(id);
    if (!old) return;
    old.monitor.stop();
    monitors.delete(id);
    manager.setConnectionProbe(id, null);
    manager.setConnectionOnline(id, true);
  }

  function monitorOf(id: string): ModelMonitor {
    const w = monitors.get(id);
    if (!w) throw new DaemonError("unknown_connection", { id });
    return w.monitor;
  }

  function syncMonitors(): void {
    const list = registry.all();
    for (const c of list) watch(c);
    for (const id of [...monitors.keys()]) if (!list.some((c) => c.id === id)) unwatch(id);
    updatePolling();
  }

  /**
   * A fresh look at the default connection. When the default changes (or its monitor is replaced) while
   * the probe runs, the answer is about another server: ask the new one instead.
   */
  async function defaultState(): Promise<{ id: string; state: ModelsProbe }> {
    for (let attempt = 0; ; attempt++) {
      const id = registry.defaultId();
      const monitor = monitorOf(id);
      const state = await monitor.refresh();
      if ((registry.defaultId() === id && monitors.get(id)?.monitor === monitor) || attempt >= 3) return { id, state };
    }
  }

  const connectionModelsMessage = (id: string, state: ModelsProbe, reqId?: string): ServerMessage => ({
    t: "connectionModels",
    ...(reqId === undefined ? {} : { reqId }),
    id,
    online: state.online,
    reachable: state.reachable ?? state.online,
    models: state.models,
    ...(state.hint ? { hint: state.hint } : {}),
    canLoad: state.canLoad === true,
  });

  /**
   * A fresh scan of one connection; asked again if the connection changed meanwhile. `after`: never join a
   * scan already in flight (it may predate a load or unload that just ended).
   */
  async function connectionState(id: string, after = false): Promise<ModelsProbe> {
    for (let attempt = 0; ; attempt++) {
      const monitor = monitorOf(id);
      const state = await (after ? monitor.refreshAfter() : monitor.refresh());
      if (monitors.get(id)?.monitor === monitor || attempt >= 3) return state;
    }
  }

  // ---- loads on a pick (CONN-120) ----
  const autoloader = new ModelAutoloader({
    connections: registry,
    profiles,
    refresh: (id) => connectionState(id, true),
    publish: (state) => server.publish(TOPIC, JSON.stringify({ t: "modelLoad", ...state } satisfies ServerMessage)),
    // By server and model: two connections may name the same server (another conversation format).
    inUse: (ref) => manager.modelsInUse().some((m) => sameServerModel(m, ref)),
    options: opts.autoloadOptions ?? opts.loadOptions,
  });
  manager.setModelWait((ref, signal) => autoloader.beforeTurn(ref, signal));
  // A subagent that ran on a model its parent left (REL-220): that model is unloaded once nobody uses it.
  manager.setSubagentGone((ref) => autoloader.retryRelease(ref));
  // The status dot of a session's model (CONN-141): its server is looked at again (one scan, which never loads or
  // unloads a model) before a turn and after it, so a model the server unloaded or loaded meanwhile shows at once.
  manager.setModelLook((ref) => {
    const w = monitors.get(ref.connectionId);
    if (w?.local && !closing) void w.monitor.refreshAfter().catch(() => {});
  });

  /** Whether two model references name the same model of the same server (CONN-120). */
  function sameServerModel(a: { connectionId: string; modelId: string }, b: { connectionId: string; modelId: string }): boolean {
    if (a.modelId !== b.modelId) return false;
    if (a.connectionId === b.connectionId) return true;
    const ca = registry.get(a.connectionId);
    const cb = registry.get(b.connectionId);
    return !!ca && !!cb && serverRoot(urlOf(ca)) === serverRoot(urlOf(cb));
  }

  /** The server of a connection (its URL), or null when the connection is gone. */
  const serverOf = (connectionId: string): string | null => {
    const c = registry.get(connectionId);
    return c ? serverRoot(urlOf(c)) : null;
  };

  // ---- discovery (SPEC 4.2) ----
  /** Last search result, null before the first one ends. */
  let discovered: DiscoveryResult | null = null;
  let discovering: Promise<DiscoveryResult> | null = null;
  /** What clients last got, to send only changes. */
  let discoveryKey = "";
  const discoveryMessage = (result: DiscoveryResult, reqId?: string): ServerMessage => ({
    t: "discovery",
    ...(reqId === undefined ? {} : { reqId }),
    servers: withConnections(result.servers, registry.all()),
    hints: result.hints,
  });
  /** Sends the search result to every client when it (or a server's connection) changed. */
  function publishDiscovery(): void {
    if (!discovered) return;
    const msg = discoveryMessage(discovered);
    const key = JSON.stringify(msg);
    if (key === discoveryKey) return;
    discoveryKey = key;
    server.publish(TOPIC, key);
  }
  /** Searches now, or joins the search in flight. */
  function discover(): Promise<DiscoveryResult> {
    if (!opts.discover) return Promise.resolve(discovered ?? { servers: [], hints: [] });
    if (discovering) return discovering;
    const run = opts.discover().then((result) => {
      discovered = result;
      if (!closing) publishDiscovery();
      return result;
    });
    discovering = run;
    void run.catch(() => {}).finally(() => {
      if (discovering === run) discovering = null;
    });
    return run;
  }
  /** `stop()` was called: a search ending later tells nobody. */
  let closing = false;

  // ---- the search on the local network (CONN-252) ----
  /** The scan under way, or the last one; null before the first. */
  let lan: LanScan | null = null;
  /** Set while a scan runs. */
  let lanRun: AbortController | null = null;
  const lanMessage = (scan: LanScan): ServerMessage => ({ t: "lanScan", ...scan, servers: withConnections(scan.servers, registry.all()) });
  function publishLan(): void {
    if (lan && !closing) server.publish(TOPIC, JSON.stringify(lanMessage(lan)));
  }
  /** Starts a scan; one at a time, every client sees it. */
  function startLanScan(): void {
    if (lanRun || closing) return;
    const run = new AbortController();
    lanRun = run;
    const show = (scan: LanScan) => {
      lan = scan;
      publishLan();
    };
    const empty: LanScan = { state: "done", checked: 0, total: 0, networks: [], servers: [] };
    void (opts.scanLan?.({ signal: run.signal, onProgress: show }) ?? Promise.resolve(empty))
      .catch((err): LanScan => {
        console.warn("the search on the local network failed:", err);
        return { ...(lan ?? empty), state: "cancelled", failed: true };
      })
      .then((scan) => {
        lanRun = null;
        show(scan);
      });
  }

  // ---- re-check of servers that come up or go away (CONN-134) ----
  /** The answering ports the last search was made for; null before one. */
  let answeringKey: string | null = null;
  let rechecking: Promise<void> | null = null;
  /** `servers.recheck` came while a look was in flight: one more look after it. */
  let recheckAgain = false;
  let recheckTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * One cheap look at the known ports; a full search only when the ports that answer changed since the
   * last one (a server came up or went away). Quiet: a failure waits for the next look. `fresh`: the look
   * must start after the call (`servers.recheck`); a look in flight may have asked before a server came up,
   * so another one follows it instead of joining it.
   */
  function recheckDiscovery(fresh = false): Promise<void> {
    if (!opts.discover || !opts.discoverPing) return Promise.resolve();
    if (rechecking) {
      if (fresh) recheckAgain = true;
      return rechecking;
    }
    const run = (async () => {
      const ports = await opts.discoverPing!();
      const key = JSON.stringify(ports);
      if (key === answeringKey || closing) return;
      // A search in flight may have asked before the change.
      if (discovering) await discovering.catch(() => {});
      const result = await discover();
      // The search must have seen what the look saw: a found server on a port that did not answer, an "off"
      // hint on one that did, or other ports now mean a server changed meanwhile, and the next look searches again.
      const answering = new Set(ports.map((p) => p.port));
      const agrees =
        result.servers.every((x) => answering.has(x.port)) &&
        result.hints.every((h) => !answering.has(Number(h.params?.port))) &&
        JSON.stringify(await opts.discoverPing!()) === key;
      answeringKey = agrees ? key : null;
    })();
    rechecking = run;
    void run
      .catch(() => {})
      .finally(() => {
        if (rechecking === run) rechecking = null;
        if (recheckAgain && !closing) {
          recheckAgain = false;
          void recheckDiscovery().catch(() => {});
        } else scheduleRecheck();
      });
    return run;
  }
  /**
   * Local connections whose server's answer changed since the last scan (CONN-134): one cheap look each; a
   * full scan when a server that was not ready (off, or 503 while starting) lists its models now, or one that did
   * no longer does, and for every server that answers, since its loaded models may have changed (CONN-141).
   */
  function recheckConnections(): void {
    for (const [id, w] of monitors) {
      if (!w.local) continue;
      const c = registry.get(id);
      if (!c) continue;
      const last = w.monitor.state;
      const wasUp = !!last && last.online;
      void httpStatus(`${urlOf(c).replace(/\/+$/, "")}/models`, undefined, false).then((status) => {
        const up = status !== null && status >= 200 && status < 300;
        // A scan in flight may have asked before the change: a new one after it. A server that is up gets one
        // too: which of its models are in memory may have changed (CONN-141; a scan never loads a model).
        if ((up || up !== wasUp) && !closing && monitors.get(id) === w) void w.monitor.refreshAfter().catch(() => {});
      });
    }
  }
  /** The background look runs while a client is connected (CONN-134). */
  function scheduleRecheck(): void {
    if (recheckTimer !== null) clearTimeout(recheckTimer);
    recheckTimer = null;
    if (closing || readyCount === 0 || !opts.discover || !opts.discoverPing || rechecking) return;
    recheckTimer = setTimeout(() => {
      recheckTimer = null;
      recheckDiscovery().catch(() => {});
    }, opts.serverRecheckMs ?? 12_000);
  }

  const connectionsMessage = (reqId?: string): ServerMessage => ({
    t: "connections",
    ...(reqId === undefined ? {} : { reqId }),
    connections: registry.info(),
    defaultConnectionId: registry.defaultId(),
  });

  const unsubscribeProfiles = profiles.subscribe((list) => server.publish(TOPIC, JSON.stringify({ t: "profiles", profiles: list } satisfies ServerMessage)));

  /** The answer to `profiles.get`, `set` and `reset`. */
  const profileMessage = (reqId: string, connectionId: string, modelId: string, profile: ModelProfile, defaults: ModelProfileDefaults | undefined): ServerMessage => ({
    t: "profile",
    reqId,
    connectionId,
    modelId,
    profile,
    ...(defaults ? { defaults } : {}),
  });

  const unsubscribeRegistry = registry.subscribe((change) => {
    manager.setConnections(change.connections);
    syncMonitors();
    server.publish(TOPIC, JSON.stringify(connectionsMessage()));
    // A found server may be a connection now (or no longer).
    publishDiscovery();
    if (lan?.servers.length) publishLan();
    if (change.defaultChanged) {
      void defaultState()
        .then(({ state }) => server.publish(TOPIC, JSON.stringify(modelsMessage(state))))
        .catch(() => {});
    }
  });

  /**
   * While a client looks: the default connection and every local one (their model lists and loaded flags,
   * SPEC 4.2). Any local one while sessions wait for its server.
   */
  function updatePolling(): void {
    const def = registry.defaultId();
    for (const [id, w] of monitors) w.monitor.setActive(((id === def || w.local) && readyCount > 0) || (w.local && manager.waitsForConnection(id)));
    if (readyCount === 0 || recheckTimer === null) scheduleRecheck();
  }
  function setReady(ws: ServerWebSocket<WsData>, ready: boolean): void {
    ws.data.ready = ready;
    if (ws.data.counted === ready) return;
    ws.data.counted = ready;
    readyCount += ready ? 1 : -1;
    // Nobody is left to see what a scan of the network finds.
    if (readyCount === 0) lanRun?.abort();
    updatePolling();
  }

  const server = Bun.serve<WsData>({
    hostname: opts.hostname ?? "127.0.0.1",
    port: opts.port,
    fetch(req, srv) {
      // The browser back from an MCP server's OAuth login (MCP-049): a top-level page load, guarded by its
      // one-time `state`, not by the token or the origin. A rebound host is refused all the same.
      const path = req.url.slice(req.url.indexOf("/", req.url.indexOf("//") + 2)).split("?")[0];
      if (path === OAUTH_CALLBACK_PATH) {
        if (!LOOPBACK_HOST.test(req.headers.get("host") ?? "")) return new Response("forbidden host\n", { status: 403 });
        if (req.method !== "GET") return new Response("method not allowed\n", { status: 405 });
        // A drained daemon (REL-240, codex round 2) is about to be replaced: the sign-in is not started, the page says to retry.
        if (drainedBy) return new Response("Code Gremlin is restarting. Sign in again in a moment.\n", { status: 503, headers: { "retry-after": "5" } });
        // The code exchange may take longer than Bun's 10 s idle timeout.
        srv.timeout(req, 90);
        // Work in flight: `drain` waits for it (REL-240).
        return tracked(oauthCallback(new URL(req.url).searchParams));
      }
      // Browsers let any page open a WebSocket to localhost; refuse pages and rebound hosts.
      const origin = req.headers.get("origin");
      if (origin !== null && !allowedOrigins.has(origin)) return new Response("forbidden origin\n", { status: 403 });
      if (!LOOPBACK_HOST.test(req.headers.get("host") ?? "")) return new Response("forbidden host\n", { status: 403 });
      if (srv.upgrade(req, { data: { ready: false, closed: false, counted: false, chain: Promise.resolve() } })) return undefined;
      return new Response("code-gremlin daemon: connect over WebSocket\n", { status: 426 });
    },
    websocket: {
      open(ws) {
        sockets.add(ws);
        clientAt = Date.now();
      },
      close(ws) {
        sockets.delete(ws);
        clientAt = Date.now();
        // The app that drained this daemon is gone without stopping it: it takes work again.
        if (ws === drainedBy) undrain();
        // Its window's browser is gone (BRW-157): actions waiting for it fail now.
        manager.browser.forget(ws);
        setReady(ws, false);
        if (sockets.size === 0) onAllClosed?.();
      },
      message(ws, raw) {
        ws.data.chain = tracked(ws.data.chain.then(() => onMessage(ws, raw)));
      },
    },
  });

  // The browser comes back here after an MCP server's login (`redirect_uri`).
  mcp.setOAuthRedirectUrl(`http://${callbackHost(server.hostname)}:${server.port}${OAUTH_CALLBACK_PATH}`);

  syncMonitors();
  if (opts.discover) {
    const first = opts.discoverPing ? recheckDiscovery() : discover();
    void first.catch((err) => console.warn("server discovery failed:", err));
  }

  // MCP (MCP-047): every state change, and the global list when a global server changes.
  const unsubscribeMcp = mcp.subscribe((e) => {
    if (closing) return;
    server.publish(TOPIC, JSON.stringify({ t: "mcpStatus", ...e } satisfies ServerMessage));
    // A refresh the authorization server refused dropped the tokens: the list's `signedIn` changed.
    if (e.scope === "global" && e.state.status === "needs_auth") publishGlobalMcp();
    if (e.scope === "global" && connectors.isConnectorServer(e.name)) publishConnectors();
  });
  /** The connectors' states for every client (LINK-104), after any change of their servers. */
  const publishConnectors = (): void => {
    void connectors
      .list()
      .then((list) => {
        if (!closing) server.publish(TOPIC, JSON.stringify({ t: "connectors", connectors: list } satisfies ServerMessage));
      })
      .catch((err) => console.warn("[connectors] cannot list them:", (err as Error).message));
  };
  /** A publish asked for in this tick: several changes at once (a JSON save, MCP-182) send one list. */
  let globalMcpQueued = false;
  const publishGlobalMcp = (): void => {
    if (globalMcpQueued) return;
    globalMcpQueued = true;
    queueMicrotask(() => {
      globalMcpQueued = false;
      publishGlobalMcpNow();
    });
  };
  const publishGlobalMcpNow = (): void => {
    void mcp
      .list(null)
      .then(({ servers }) => {
        if (!closing) server.publish(TOPIC, JSON.stringify({ t: "mcpServers", servers } satisfies ServerMessage));
      })
      .catch((err) => console.warn("[mcp] cannot list the servers:", err));
  };
  const unsubscribeCompaction = compaction.subscribe((settings) => {
    if (!closing) server.publish(TOPIC, JSON.stringify({ t: "compactionSettings", settings } satisfies ServerMessage));
    // The threshold is part of every session's context fill (PANEL-090).
    if (!closing) manager.remeasureContext();
  });
  const unsubscribeMemory = memorySettings.subscribe(() => {
    // Another model: its vectors are made from now on, a waiting retry goes at once.
    manager.chatIndex?.wake();
    if (!closing) server.publish(TOPIC, JSON.stringify(memoryMessage()));
  });
  const unsubscribeWeb = webSettings.subscribe(() => {
    // Sessions between turns get (or lose) the web tools now, the others at their next turn.
    manager.webSettingsChanged();
    if (!closing) server.publish(TOPIC, JSON.stringify(webMessage()));
  });
  const unsubscribeToolGroups = toolGroupsSettings.subscribe(() => {
    if (!closing) server.publish(TOPIC, JSON.stringify(toolGroupsMessage()));
  });
  // A start or stop by anyone (the agent's `image_server_start`, the settings): every client sees the servers then.
  const unsubscribeImageServers = manager.imageServers.onChange(() => {
    if (!closing) publishImageServers();
  });
  const unsubscribeImageGen = imageGenSettings.subscribe(() => {
    if (closing) return;
    server.publish(TOPIC, JSON.stringify(imageGenMessage()));
    // Another git ComfyUI folder: other installs.
    publishImageServers();
  });
  const unsubscribeOpenRouter = openRouter.subscribe((hasKey) => {
    if (!closing) server.publish(TOPIC, JSON.stringify({ t: "openRouterKey", hasKey } satisfies ServerMessage));
  });
  const unsubscribeMcpRegistry = mcpRegistry.subscribe((change) => {
    if (change.kind === "settings") {
      if (!closing) server.publish(TOPIC, JSON.stringify({ t: "mcpSettings", settings: mcpRegistry.settings() } satisfies ServerMessage));
      return;
    }
    if (change.kind !== "server") return;
    publishGlobalMcp();
    if (connectors.isConnectorServer(change.name)) publishConnectors();
  });
  // The end of an MCP login (MCP-049); a global server's `signedIn` changed with it.
  const unsubscribeMcpLogins = mcp.subscribeLogins((r) => {
    if (closing) return;
    server.publish(TOPIC, JSON.stringify({ t: "mcpLoginResult", ...r } satisfies ServerMessage));
    if (r.ok && r.scope === "global") publishGlobalMcp();
    if (r.scope === "global" && connectors.isConnectorServer(r.name)) publishConnectors();
  });

  /** The page the browser shows after a login: plain, no script; what failed is a code (the client has the text). */
  async function oauthCallback(query: URLSearchParams): Promise<Response> {
    const r = await mcp.oauthCallback(query);
    const body = r.ok
      ? "<!doctype html><meta charset=utf-8><title>Code Gremlin</title><p>Signed in. You can close this tab and return to Code Gremlin.</p>\n"
      : `<!doctype html><meta charset=utf-8><title>Code Gremlin</title><p>Sign-in failed (${escapeHtml(r.error?.code ?? "internal")}). Return to Code Gremlin.</p>\n`;
    return new Response(body, {
      status: r.ok ? 200 : 400,
      headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer", "content-security-policy": "default-src 'none'" },
    });
  }

  const unsubscribe = manager.subscribe((msg) => {
    server.publish(TOPIC, JSON.stringify(msg));
    // A deleted session may have been the last one waiting for the server.
    if (msg.t === "sessionDeleted") updatePolling();
    // A session left a model (CONN-120): unloaded when the app loaded it and nobody uses it now.
    // Only a change on the same server: another server's model stays (the spec of CONN-120).
    if (msg.t === "message" && msg.message.role === "modelChange" && serverOf(msg.message.from.connectionId) === serverOf(msg.message.to.connectionId)) {
      autoloader.release(msg.message.from);
    } else if (msg.t === "message" && msg.message.role === "modelChange") {
      // To another server: the old model stays, also after a subagent still on it ends (REL-220).
      autoloader.keep(msg.message.from);
    }
    if (msg.t !== "session") return;
    // A run just failed to reach the model server: tell clients now, not at the next poll.
    if (msg.session.error?.code === "llm_unreachable") void monitors.get(msg.session.model.connectionId)?.monitor.refresh();
    updatePolling();
  });

  async function onMessage(ws: ServerWebSocket<WsData>, raw: string | Buffer): Promise<void> {
    if (ws.data.closed) return;
    let msg: unknown;
    try {
      msg = JSON.parse(typeof raw === "string" ? raw : new TextDecoder().decode(raw));
    } catch {
      send(ws, { t: "error", code: "invalid_json" });
      return;
    }
    const reqId =
      msg && typeof msg === "object" && "reqId" in msg && typeof msg.reqId === "string" ? msg.reqId : undefined;
    // A confirmed drain (REL-240): the daemon is about to be replaced, nothing new starts. A client may still connect.
    if (drainedBy && !(msg && typeof msg === "object" && (msg as { t?: unknown }).t === "hello")) {
      fail(ws, reqId, new DaemonError("daemon_draining"));
      return;
    }
    try {
      await handle(ws, msg, reqId);
    } catch (err) {
      fail(ws, reqId, err);
    }
  }

  function fail(ws: ServerWebSocket<WsData>, reqId: string | undefined, err: unknown): void {
    const error = toUserError(err);
    if (error.code === "internal") console.error("request failed:", err);
    send(ws, reqId === undefined ? { t: "error", ...error } : { t: "error", reqId, ...error });
  }

  async function handle(ws: ServerWebSocket<WsData>, input: unknown, reqId: string | undefined): Promise<void> {
    if (!input || typeof input !== "object" || typeof (input as { t?: unknown }).t !== "string") {
      throw new DaemonError("invalid_message");
    }
    const msg = input as ClientMessage;
    if (msg.t === "hello") {
      if (!tokenMatches((msg as { token?: unknown }).token, opts.token)) {
        // A wrong token on a second hello also drops an already authorized socket.
        ws.data.closed = true;
        setReady(ws, false);
        ws.unsubscribe(TOPIC);
        send(ws, { t: "error", code: "auth_failed" });
        ws.close(CLOSE_AUTH_FAILED, "auth_failed");
        return;
      }
      const { id: defaultId, state } = await defaultState();
      // Read before the snapshot: no wait between it and the subscription below.
      const hasOpenRouterKey = await openRouter.hasKey();
      // The socket may have closed while the probe ran.
      if (ws.data.closed || !sockets.has(ws)) return;
      send(ws, {
        t: "init",
        protocolVersion: PROTOCOL_VERSION,
        sessions: manager.list(),
        models: chatModels(state.models),
        defaultModel: pickDefault(state.models),
        llmUrl: registry.get(defaultId) ? urlOf(registry.get(defaultId)!) : opts.llmUrl,
        llmOnline: state.online,
        connections: registry.info(),
        defaultConnectionId: defaultId,
        permissionRules: manager.permissions.state(),
        profiles: profiles.all(),
        compactionSettings: compaction.settings(),
        openRouterKey: hasOpenRouterKey,
        ...(manager.chatIndex ? { memorySettings: memorySettings.settings() } : {}),
        modelLoads: autoloader.states(),
        webSettings: webSettings.settings(),
        toolGroupsSettings: toolGroupsSettings.settings(),
        imageGenSettings: imageGenSettings.settings(),
        roles: roleInfos(),
      });
      ws.subscribe(TOPIC);
      if (discovered) send(ws, discoveryMessage(discovered));
      if (lan) send(ws, lanMessage(lan));
      // What is known of every connection now; a connection not looked at yet is asked (its first
      // answer goes to every client as a change).
      for (const c of registry.all()) {
        const monitor = monitors.get(c.id)?.monitor;
        if (!monitor) continue;
        if (monitor.state) send(ws, connectionModelsMessage(c.id, monitor.state));
        else void monitor.refresh();
      }
      setReady(ws, true);
      return;
    }
    if (!ws.data.ready) throw new DaemonError("hello_required");
    switch (msg.t) {
      // The app replaces this daemon only when it is idle (REL-240): checked and closed for new work in one step. The
      // drain itself is one of the requests in work.
      case "drain": {
        const r = requireReqId(msg.reqId);
        // The asking socket must still be open (codex round 2): a drain queued behind other work of a socket that closed
        // meanwhile grants nobody a lease. In work: also an MCP OAuth callback exchanging its code (it counts in `inFlight`).
        // A browser or device-flow OAuth login still waiting (REL-241) is work too: a replaced daemon would drop it.
        // So is a search on the local network (REL-253): a replaced daemon would lose what it found.
        const ok = sockets.has(ws) && !closing && !drainedBy && inFlight <= 1 && !workUnderWay(manager.list()) && mcp.loginsWaiting() === 0 && lanRun === null;
        if (ok) {
          drainedBy = ws;
          drainTimer = setTimeout(undrain, DRAIN_LEASE_MS);
          drainTimer.unref?.();
        }
        send(ws, { t: "drained", reqId: r, ok });
        return;
      }
      case "create": {
        if (typeof msg.reqId !== "string" || !msg.reqId) throw new DaemonError("invalid_message");
        const reqId = msg.reqId;
        // The CLI's `--timeout` (REL-240): a create still under way when it passes makes no session and starts no turn,
        // also when the CLI is gone by then. Counted from here, so the model probe below counts too.
        // `startBy` (codex round 2): the same deadline as a time, so the wait in this socket's queue counts too; the earlier wins.
        const within = msg.startWithinMs;
        const by = msg.startBy;
        const badNumber = (n: unknown) => n !== undefined && (typeof n !== "number" || !Number.isFinite(n) || n < 0);
        if (badNumber(within) || badNumber(by)) throw new DaemonError("invalid_message");
        const at = within === undefined && by === undefined ? undefined : Math.min(within === undefined ? Infinity : Date.now() + within, by ?? Infinity);
        const ms = within ?? Math.max(0, (by ?? 0) - Date.now());
        if (at !== undefined && Date.now() >= at) throw new DaemonError("start_deadline_passed", { ms });
        const deadline = at === undefined ? undefined : new AbortController();
        const deadlineTimer = deadline ? setTimeout(() => deadline.abort(new DaemonError("start_deadline_passed", { ms })), at! - Date.now()) : undefined;
        try {
          await createSession(ws, msg, reqId, deadline ? { signal: deadline.signal, at: at!, ms } : undefined);
        } finally {
          clearTimeout(deadlineTimer);
        }
        return;
      }
      // A chip started by hand (POLISH-080): its title request may take seconds, so outside the socket's queue.
      case "startChip": {
        const r = requireReqId(msg.reqId);
        if (typeof msg.id !== "string" || typeof msg.quote !== "string" || (msg.text !== undefined && typeof msg.text !== "string")) {
          throw new DaemonError("invalid_message");
        }
        const input = { quote: msg.quote, text: msg.text ?? "" };
        detach(ws, r, async () => {
          // `created` goes first so the client can match reqId before the chip's events arrive.
          await manager.startChip(msg.id, input, (id) => send(ws, { t: "created", reqId: r, id }));
        });
        return;
      }
      // The user's answer to a chip proposal (CHAT-099): a start creates a worktree, so outside the socket's queue.
      case "chipProposalReply": {
        const r = requireReqId(msg.reqId);
        if (typeof msg.id !== "string" || typeof msg.proposalId !== "string" || (msg.action !== "start" && msg.action !== "dismiss")) {
          throw new DaemonError("invalid_message");
        }
        const { id, proposalId, action } = msg;
        detach(ws, r, async () => {
          const proposal = await manager.chipProposalReply(id, proposalId, action);
          send(ws, { t: "chipProposalReplied", reqId: r, id, proposal });
        });
        return;
      }
      // A change of an open session's model (POLISH-085): the server is asked for its models, so outside the queue.
      case "setModel": {
        const r = requireReqId(msg.reqId);
        if (typeof msg.id !== "string") throw new DaemonError("invalid_message");
        const id = msg.id;
        const connectionId = requireConnection(msg.connectionId);
        const modelId = requireText(msg.modelId).trim();
        changeModel(ws, r, id, async () => {
          const meta = manager.get(id);
          if (!meta) throw new DaemonError("unknown_session", { id });
          // The model it runs on now: only a change waiting for the turn is taken back, nothing to check.
          // A change waiting for the turn that this pick replaces: its model may go (CONN-120).
          const pendingBefore = meta.pendingModel;
          const dropPending = () => {
            const now = manager.get(id)?.pendingModel;
            if (pendingBefore && !sameModel(pendingBefore, now) && serverOf(pendingBefore.connectionId) === serverOf(connectionId)) autoloader.release(pendingBefore);
          };
          if (meta.model.connectionId === connectionId && meta.model.modelId === modelId) {
            // Picked again after a failed load: it tries again (CONN-120); loaded or loading: nothing.
            autoloader.request({ connectionId, modelId });
            const result = await manager.setModel(id, { connectionId, modelId });
            dropPending();
            send(ws, { t: "modelSet", reqId: r, id, model: result.model, pending: result.pending });
            return;
          }
          const c = registry.get(connectionId);
          if (!c) throw new DaemonError("unknown_connection", { id: connectionId });
          // A cloud model the catalog does not have (`unknown_model`).
          connectionModel(c, modelId);
          const type = typeOf(c);
          if ((type === "anthropic" || type === "openai") && !(await registry.keyOf(c))) throw new DaemonError("api_key_required", { id: connectionId });
          // A server that answers and does not list the model: the session would only fail on it. One that does
          // not answer may come back with it (the session then waits for it, like any session on it).
          const state = await connectionState(connectionId);
          if (state.online && !state.models.some((m) => m.id === modelId)) throw new DaemonError("model_not_found", { connectionId, modelId });
          // The connection may have gone while its server was asked.
          if (!registry.has(connectionId)) throw new DaemonError("unknown_connection", { id: connectionId });
          // Into memory now (CONN-120), also while a turn on the old model goes on.
          autoloader.request({ connectionId, modelId });
          const result = await manager.setModel(id, { connectionId, modelId });
          dropPending();
          send(ws, { t: "modelSet", reqId: r, id, model: result.model, pending: result.pending });
        });
        return;
      }
      case "open": {
        // A window that opens a session runs its browser actions (BRW-157).
        manager.browser.opened(ws, msg.id);
        const { messages, waiting } = manager.opening(msg.id);
        const devServers = manager.devServers.list(msg.id);
        send(ws, { t: "snapshot", id: msg.id, messages, ...(waiting.length > 0 ? { waiting } : {}), ...(devServers.length > 0 ? { devServers } : {}) });
        return;
      }
      case "prompt":
        afterModelChange(ws, reqId, msg.id, () => manager.prompt(msg.id, msg.text, msg.images));
        return;
      // An image of the session's user messages (POLISH-176): from memory, answered by reqId.
      case "image.read": {
        const r = requireReqId(msg.reqId);
        const image = manager.readImage(msg.id, msg.name);
        send(ws, { t: "image", reqId: r, id: msg.id, ...image });
        return;
      }
      // A waiting message taken back (POLISH-244), answered by reqId.
      case "waiting.remove": {
        const r = requireReqId(msg.reqId);
        const { id, waitingId } = msg;
        if (typeof id !== "string" || typeof waitingId !== "string") throw new DaemonError("invalid_message");
        // At the start of a task of its own, not in this socket's chain of microtasks: pi moves a message from its
        // queue to the transcript with only microtasks in between, so it is either still queued or already taken.
        const removed = await new Promise<{ text: string; images: PromptImage[]; saved: Promise<boolean> }>((resolve, reject) =>
          setImmediate(() => {
            try {
              resolve(manager.removeWaiting(id, waitingId));
            } catch (err) {
              reject(err);
            }
          }),
        );
        // Answered once the save is done (codex round 1), outside the socket's queue: a stop sent next does not wait
        // for the disk (codex round 2).
        detach(ws, r, async () => {
          const saved = await removed.saved;
          send(ws, { t: "waitingRemoved", reqId: r, id, waitingId, text: removed.text, ...(removed.images.length > 0 ? { images: removed.images } : {}), ...(saved ? {} : { saveFailed: true as const }) });
        });
        return;
      }
      case "abort":
        // Prompts waiting behind a model change of the session are dropped too (codex round 2).
        if (typeof msg.id === "string") stopped.set(msg.id, (stopped.get(msg.id) ?? 0) + 1);
        manager.abort(msg.id);
        return;
      case "resume":
        afterModelChange(ws, reqId, msg.id, () => {
          manager.resume(msg.id);
          // Protocol 57 (REL-241): the asking client learns its own resume was taken.
          if (reqId !== undefined) send(ws, { t: "resumed", reqId, id: msg.id });
        }, () => {
          // Stopped before it began (REL-242): the asking client hears that too, not only its `resumed`.
          if (reqId !== undefined && sockets.has(ws)) fail(ws, reqId, new DaemonError("aborted"));
        });
        return;
      case "delete":
        await manager.delete(msg.id, {
          removeWorktree: typeof msg.removeWorktree === "boolean" ? msg.removeWorktree : undefined,
          removeBranch: typeof msg.removeBranch === "boolean" ? msg.removeBranch : undefined,
          withChips: msg.withChips === true,
          chipIds: chipIdsOf(msg.chipIds),
          removeScratch: msg.removeScratch === true,
        });
        return;
      // Git commands answer by reqId and run outside the socket's queue: a merge must not hold up an `abort`.
      case "branchStatus": {
        const r = requireReqId(msg.reqId);
        detach(ws, r, async () => {
          if (msg.withChips === true) {
            const { status, set } = await manager.branchStatusWithChips(msg.id);
            send(ws, { t: "branchStatus", reqId: r, id: msg.id, status, set });
          } else {
            send(ws, { t: "branchStatus", reqId: r, id: msg.id, status: await manager.branchStatus(msg.id) });
          }
        });
        return;
      }
      case "merge": {
        const r = requireReqId(msg.reqId);
        detach(ws, r, async () => send(ws, { t: "merged", reqId: r, id: msg.id, ...(await manager.merge(msg.id)) }));
        return;
      }
      case "gitInit": {
        const r = requireReqId(msg.reqId);
        detach(ws, r, async () => send(ws, { t: "gitInitialized", reqId: r, ...(await manager.gitInit(msg.cwd)) }));
        return;
      }
      // The changes view (PANEL-093): git commands, answered by reqId outside the socket's queue.
      case "changes": {
        const r = requireReqId(msg.reqId);
        detach(ws, r, async () => send(ws, { t: "changes", reqId: r, id: msg.id, changes: await manager.changes(msg.id) }));
        return;
      }
      case "changes.diff": {
        const r = requireReqId(msg.reqId);
        if (typeof msg.path !== "string") throw new DaemonError("invalid_message");
        detach(ws, r, async () => send(ws, { t: "fileDiff", reqId: r, id: msg.id, diff: await manager.changesDiff(msg.id, msg.path) }));
        return;
      }
      case "changes.revert": {
        const r = requireReqId(msg.reqId);
        detach(ws, r, async () => send(ws, { t: "changes", reqId: r, id: msg.id, changes: await manager.revertChanges(msg.id, checkShown(msg.shown)) }));
        return;
      }
      case "changes.commit": {
        const r = requireReqId(msg.reqId);
        if (typeof msg.message !== "string") throw new DaemonError("invalid_message");
        detach(ws, r, async () => send(ws, { t: "committed", reqId: r, id: msg.id, ...(await manager.commitChanges(msg.id, msg.message)) }));
        return;
      }
      case "changes.suggestMessage": {
        const r = requireReqId(msg.reqId);
        detach(ws, r, async () => send(ws, { t: "commitMessage", reqId: r, id: msg.id, message: await manager.suggestCommitMessage(msg.id) }));
        return;
      }
      // Slow parts (a disk write, a probe of a dead server) run outside the socket's queue,
      // so an `abort` sent right after is not held up. The new title goes out before this returns.
      case "rename":
        manager.rename(msg.id, msg.title).catch((err) => {
          if (sockets.has(ws)) fail(ws, reqId, err);
        });
        return;
      case "refreshModels":
        defaultState().then(
          ({ state }) => {
            if (sockets.has(ws)) send(ws, modelsMessage(state));
          },
          (err) => {
            if (sockets.has(ws)) fail(ws, reqId, err);
          },
        );
        return;
      case "connections.list":
        send(ws, connectionsMessage(requireReqId(msg.reqId)));
        return;
      // Key store and file writes run outside the socket's queue; the registry orders them itself.
      case "connections.add": {
        const r = requireReqId(msg.reqId);
        // A new id: the registry checks its form and that it is free.
        if (msg.id !== undefined && typeof msg.id !== "string") throw new DaemonError("invalid_message");
        const id = msg.id;
        detach(ws, r, async () => send(ws, { t: "connectionSaved", reqId: r, connection: await registry.add(id, inputOf(msg.connection)) }));
        return;
      }
      case "connections.update": {
        const r = requireReqId(msg.reqId);
        const id = requireConnection(msg.id);
        detach(ws, r, async () => send(ws, { t: "connectionSaved", reqId: r, connection: await registry.update(id, inputOf(msg.changes)) }));
        return;
      }
      case "connections.remove": {
        const r = requireReqId(msg.reqId);
        const id = requireConnection(msg.id);
        detach(ws, r, async () => {
          await registry.remove(id, (c) => manager.sessionsOn(c));
          send(ws, { t: "connectionRemoved", reqId: r, id });
        });
        return;
      }
      case "connections.test": {
        const r = requireReqId(msg.reqId);
        const id = msg.id === undefined ? undefined : requireConnection(msg.id);
        const changes = msg.connection === undefined ? undefined : inputOf(msg.connection);
        detach(ws, r, async () => {
          const { connection, apiKey } = await registry.draft(id, changes);
          send(ws, { t: "connectionTest", reqId: r, result: await testConnection(connection, apiKey, opts.testOptions) });
        });
        return;
      }
      // Permissions (CONN-037). A reply waits for a config save only after the call already runs.
      case "permissionReply":
        await manager.permissionReply(msg.id, msg.requestId, msg.decision);
        // «Всегда» is on disk now: the requester learns it by its reqId (a failed save is an error instead).
        if (msg.decision === "always" && reqId !== undefined) send(ws, { t: "permissionRules", reqId, rules: manager.permissions.state() });
        return;
      // Questions (CHAT-097): the answer goes to the model as the `ask_user` result.
      case "questionReply":
        manager.questionReply(msg.id, msg.requestId, msg.answer);
        return;
      // The agent's ask for a wider role (ROLE-197): `yes` sets it for the next turn, `no` is the model's refusal.
      case "roleSwitchReply": {
        const { id, requestId, decision } = msg;
        const reply = () => {
          // The same answer again (another client's a moment before, or this one's twice): only this client hears that
          // it was taken (codex round 2), so its command does not wait for a broadcast that already went.
          const took = manager.roleSwitchReply(id, requestId, decision);
          if (took !== "settled") {
            send(ws, { t: "roleSwitchResolved", id, requestId, outcome: decision, ...(took.repeated ? { unavailable: took.repeated } : {}) });
          }
        };
        // After the session's model changes still being checked (ROLE-200), like `setRole`: a yes is checked against
        // the model they pick. Not dropped by a stop meanwhile: the answer then finds the ask gone and says so.
        if (typeof id !== "string" || !modelChanges.has(id)) reply();
        else
          chain(id, async () => reply()).catch((err) => {
            if (sockets.has(ws)) fail(ws, reqId, err);
          });
        return;
      }
      case "setRole": {
        const r = requireReqId(msg.reqId);
        if (typeof msg.id !== "string") throw new DaemonError("invalid_message");
        const id = msg.id;
        const role = msg.role;
        // After the session's model changes still being checked: the role is checked against the model they pick.
        changeModel(ws, r, id, async () => {
          const result = await manager.setRole(id, role);
          send(ws, { t: "roleSet", reqId: r, id, role: result.role, pending: result.pending });
        });
        return;
      }
      case "setMcpOff": {
        const r = requireReqId(msg.reqId);
        if (typeof msg.id !== "string") throw new DaemonError("invalid_message");
        const off = await manager.setMcpOff(msg.id, msg.off);
        send(ws, { t: "mcpOffSet", reqId: r, id: msg.id, off });
        return;
      }
      case "setCompactAt": {
        const r = requireReqId(msg.reqId);
        if (typeof msg.id !== "string") throw new DaemonError("invalid_message");
        const percent = await manager.setCompactAt(msg.id, msg.percent);
        send(ws, { t: "compactAtSet", reqId: r, id: msg.id, percent });
        return;
      }
      case "setPermissionMode":
        await manager.setPermissionMode(msg.id, msg.mode);
        if (reqId !== undefined) send(ws, { t: "permissionModeSet", reqId, id: msg.id, mode: msg.mode });
        return;
      case "permissions.get":
        send(ws, { t: "permissionRules", reqId: requireReqId(msg.reqId), rules: manager.permissions.state() });
        return;
      case "permissions.removeProjectRule":
      case "permissions.addAutoRule":
      case "permissions.removeAutoRule":
      case "permissions.resetAutoRules":
      case "permissions.setDefaultMode": {
        const r = requireReqId(msg.reqId);
        const rules = manager.permissions;
        if (msg.t === "permissions.removeProjectRule") await rules.removeProjectRule(String(msg.project), String(msg.ruleId));
        else if (msg.t === "permissions.addAutoRule") await rules.addAutoRule(msg.list, msg.pattern);
        else if (msg.t === "permissions.removeAutoRule") await rules.removeAutoRule(msg.list, msg.pattern);
        else if (msg.t === "permissions.resetAutoRules") await rules.resetAutoRules(msg.list);
        else await rules.setDefaultMode(msg.mode);
        // Every client got the change as a broadcast; this one also gets its answer.
        send(ws, { t: "permissionRules", reqId: r, rules: rules.state() });
        return;
      }
      case "profiles.list":
        send(ws, { t: "profiles", reqId: requireReqId(msg.reqId), profiles: profiles.all() });
        return;
      case "profiles.get": {
        const r = requireReqId(msg.reqId);
        const { connectionId, modelId } = profileKey(msg);
        send(ws, profileMessage(r, connectionId, modelId, profiles.get(connectionId, modelId) ?? {}, defaultsOf(connectionId, modelId)));
        return;
      }
      // File writes run outside the socket's queue; the profile registry orders them itself.
      case "profiles.set": {
        const r = requireReqId(msg.reqId);
        const { connectionId, modelId } = profileKey(msg);
        const changes = msg.changes as ModelProfileInput | undefined;
        if (!changes || typeof changes !== "object" || Array.isArray(changes)) throw new DaemonError("invalid_message");
        detach(ws, r, async () => {
          let defaults: ModelProfileDefaults | undefined;
          // A cloud model pi-ai does not know is refused before anything is written.
          const profile = await profiles.set(connectionId, modelId, changes, (next) => {
            defaults = defaultsOf(connectionId, modelId);
            const max = defaults.maxTokensLimit;
            if (max !== undefined && next.maxTokens !== undefined && next.maxTokens > max) throw new DaemonError("profile_invalid", { field: "maxTokens", max });
          });
          send(ws, profileMessage(r, connectionId, modelId, profile, defaults ?? defaultsOf(connectionId, modelId)));
          // The profile's window (PANEL-090).
          manager.refreshModelWindows(connectionId);
        });
        return;
      }
      case "profiles.reset": {
        const r = requireReqId(msg.reqId);
        const { connectionId, modelId } = profileKey(msg);
        detach(ws, r, async () => {
          await profiles.reset(connectionId, modelId);
          manager.refreshModelWindows(connectionId);
          // A stale profile of a model the connection no longer knows is gone all the same.
          let defaults: ModelProfileDefaults | undefined;
          try {
            defaults = defaultsOf(connectionId, modelId);
          } catch (err) {
            if (!(err instanceof DaemonError && err.code === "unknown_model")) throw err;
          }
          send(ws, profileMessage(r, connectionId, modelId, {}, defaults));
        });
        return;
      }
      case "connections.models": {
        const r = requireReqId(msg.reqId);
        const id = requireConnection(msg.id);
        detach(ws, r, async () => {
          const state = await connectionState(id);
          send(ws, connectionModelsMessage(id, state, r));
        });
        return;
      }
      case "servers.recheck": {
        // The model menu or the new session form opened (CONN-134): servers that came up show at once.
        recheckDiscovery(true).catch(() => {});
        recheckConnections();
        return;
      }
      case "discovery.lan":
        startLanScan();
        return;
      case "discovery.lanCancel":
        lanRun?.abort();
        return;
      case "discovery.scan": {
        const r = requireReqId(msg.reqId);
        detach(ws, r, async () => {
          const result = await discover();
          // The ports the background look last saw say nothing about this search: the next look searches again.
          answeringKey = null;
          send(ws, discoveryMessage(result, r));
        });
        return;
      }
      case "models.load": {
        const r = requireReqId(msg.reqId);
        const id = requireConnection(msg.connectionId);
        const modelId = requireText(msg.modelId);
        const contextLength = msg.contextLength;
        if (contextLength !== undefined && (typeof contextLength !== "number" || !Number.isInteger(contextLength) || contextLength <= 0)) {
          throw new DaemonError("invalid_message");
        }
        detach(ws, r, async () => {
          const c = registry.get(id);
          if (!c) throw new DaemonError("unknown_connection", { id });
          const loaded = await loadModel(c, await registry.keyOf(c), modelId, contextLength, opts.loadOptions);
          // Clients see the model loaded before the reply.
          await connectionState(id, true).catch(() => {});
          send(ws, { t: "modelLoaded", reqId: r, connectionId: id, modelId, ...loaded });
        });
        return;
      }
      case "models.autoload": {
        const connectionId = requireConnection(msg.connectionId);
        const modelId = requireText(msg.modelId).trim();
        autoloader.request({ connectionId, modelId });
        return;
      }
      case "models.unload": {
        const r = requireReqId(msg.reqId);
        const id = requireConnection(msg.connectionId);
        const modelId = msg.modelId === undefined ? undefined : requireText(msg.modelId);
        const instanceId = msg.instanceId === undefined ? undefined : requireText(msg.instanceId);
        if (modelId === undefined && instanceId === undefined) throw new DaemonError("invalid_message");
        detach(ws, r, async () => {
          const c = registry.get(id);
          if (!c) throw new DaemonError("unknown_connection", { id });
          if (typeOf(c) !== "lmstudio") throw new DaemonError("model_control_unsupported", { id, type: typeOf(c) });
          const apiKey = await registry.keyOf(c);
          let ids: string[];
          if (instanceId !== undefined) ids = [instanceId];
          else {
            // The instances as this server (the same settings the unload goes to) has them now: another app
            // may have loaded or unloaded meanwhile.
            const list = await lmStudioList(urlOf(c), apiKey, 3000);
            if (list.kind === "unreachable") throw new DaemonError("llm_unreachable", { url: urlOf(c) });
            if (list.kind === "auth") throw new DaemonError("connection_auth_failed", { id });
            if (list.kind === "other") throw new DaemonError("model_control_unsupported", { id, type: typeOf(c) });
            const model = list.models.find((m) => m.id === modelId);
            ids = (model?.instances ?? []).map((i) => i.id);
            if (ids.length === 0) throw new DaemonError("model_not_found", { connectionId: id, modelId: modelId! });
          }
          for (const inst of ids) await unloadModel(c, apiKey, inst, opts.loadOptions);
          // Unloaded by hand: what loads under these names later is not the app's (CONN-120).
          autoloader.forget(id, modelId, ids);
          await connectionState(id, true).catch(() => {});
          send(ws, { t: "modelUnloaded", reqId: r, connectionId: id, instanceIds: ids });
        });
        return;
      }
      // MCP (MCP-047). Starts, file reads and writes run outside the socket's queue.
      case "mcp.list": {
        const r = requireReqId(msg.reqId);
        const at = mcpFolderArgs(msg.cwd, msg.configCwd);
        detach(ws, r, async () => {
          const folder = await commandFolder(at);
          const { servers, projectError } = await mcp.list(folder);
          send(ws, { t: "mcpServers", reqId: r, ...(folder ? folder : {}), servers, ...(projectError ? { projectError } : {}) });
        });
        return;
      }
      case "mcp.add":
      case "mcp.update": {
        const r = requireReqId(msg.reqId);
        if (typeof msg.name !== "string" || !msg.name) throw new DaemonError("invalid_message");
        const name = msg.name;
        const input = mcpInputOf(msg.t === "mcp.add" ? msg.server : msg.changes);
        detach(ws, r, async () => {
          if (msg.t === "mcp.add") await mcpRegistry.add(name, input);
          // A connector's server changes through the connector commands only (LINK-104): `connector_managed`.
          else await mcpRegistry.update(name, input);
          send(ws, { t: "mcpServerSaved", reqId: r, server: await mcp.serverInfo(name, null) });
        });
        return;
      }
      case "mcp.json": {
        const r = requireReqId(msg.reqId);
        send(ws, { t: "mcpJson", reqId: r, ...mcpRegistry.json() });
        return;
      }
      case "mcp.saveJson": {
        const r = requireReqId(msg.reqId);
        // A preview never writes: a `dryRun` that is not a boolean is refused, not taken as a save (codex round 1).
        if (typeof msg.text !== "string" || typeof msg.version !== "string" || (msg.dryRun !== undefined && typeof msg.dryRun !== "boolean")) throw new DaemonError("invalid_message");
        const { text, version } = msg;
        const dryRun = msg.dryRun === true;
        detach(ws, r, async () => {
          const changes = await mcpRegistry.saveJson(text, version, dryRun);
          send(ws, { t: "mcpJsonSaved", reqId: r, ...(dryRun ? { dryRun: true } : {}), ...changes });
        });
        return;
      }
      case "mcp.remove": {
        const r = requireReqId(msg.reqId);
        const name = requireText(msg.name);
        detach(ws, r, async () => {
          // A connector's entry goes the way a disconnect does (LINK-106): its OAuth credentials of every URL too.
          if (connectors.ownsEntry(name)) await connectors.disconnect(name);
          else await mcpRegistry.remove(name);
          send(ws, { t: "mcpServerRemoved", reqId: r, name });
        });
        return;
      }
      case "mcp.restart": {
        const r = requireReqId(msg.reqId);
        const name = requireText(msg.name);
        const at = mcpFolderArgs(msg.cwd, msg.configCwd);
        detach(ws, r, async () => {
          const folder = await commandFolder(at);
          const info = await mcp.restart(name, folder);
          send(ws, { t: "mcpServer", reqId: r, ...(folder ? { root: folder.root } : {}), server: info });
        });
        return;
      }
      case "mcp.approveProject":
      case "mcp.revokeProject": {
        const r = requireReqId(msg.reqId);
        const name = requireText(msg.name);
        const at = mcpFolderArgs(requireText(msg.cwd), msg.configCwd);
        const hash = msg.t === "mcp.approveProject" ? requireText(msg.configHash) : undefined;
        detach(ws, r, async () => {
          const folder: McpFolder = (await commandFolder(at))!;
          if (msg.t === "mcp.approveProject") await mcp.approve(folder, name, hash!);
          else await mcp.revoke(folder, name);
          const { servers, projectError } = await mcp.list(folder);
          send(ws, { t: "mcpServers", reqId: r, ...folder, servers, ...(projectError ? { projectError } : {}) });
        });
        return;
      }
      case "mcp.tools": {
        const r = requireReqId(msg.reqId);
        const name = requireText(msg.name);
        const at = mcpFolderArgs(msg.cwd, msg.configCwd);
        detach(ws, r, async () => {
          const folder = await commandFolder(at);
          const { scope, root, tools } = await mcp.tools(name, folder);
          send(ws, { t: "mcpTools", reqId: r, name, scope, ...(root !== null ? { root } : {}), tools });
        });
        return;
      }
      case "mcp.settings": {
        const r = requireReqId(msg.reqId);
        const changes = msg.changes;
        if (changes === undefined || changes === null) {
          send(ws, { t: "mcpSettings", reqId: r, settings: mcpRegistry.settings() });
          return;
        }
        if (typeof changes !== "object" || Array.isArray(changes)) throw new DaemonError("mcp_settings_invalid", { field: "changes" });
        detach(ws, r, async () => {
          const settings = await mcpRegistry.setSettings({
            ...(changes.mode !== undefined ? { mode: changes.mode } : {}),
            ...(changes.threshold !== undefined ? { threshold: changes.threshold } : {}),
          });
          send(ws, { t: "mcpSettings", reqId: r, settings });
        });
        return;
      }
      // A compaction asks the model server and may wait for a run slot: outside the socket's queue.
      case "compact": {
        const r = requireReqId(msg.reqId);
        const id = requireText(msg.id);
        const done = manager.compact(id);
        detach(ws, r, async () => send(ws, { t: "compacted", reqId: r, id, compaction: await done }));
        return;
      }
      case "compaction.settings": {
        const r = requireReqId(msg.reqId);
        const changes = msg.changes;
        if (changes === undefined || changes === null) {
          send(ws, { t: "compactionSettings", reqId: r, settings: compaction.settings() });
          return;
        }
        if (typeof changes !== "object" || Array.isArray(changes)) throw new DaemonError("compaction_settings_invalid", { field: "changes" });
        detach(ws, r, async () => send(ws, { t: "compactionSettings", reqId: r, settings: await compaction.set(changes) }));
        return;
      }
      // The OpenRouter key (COMPACT-058): its value is never sent back, only whether there is one.
      case "memory.settings": {
        const r = requireReqId(msg.reqId);
        const changes = msg.changes;
        if (changes === undefined || changes === null) {
          send(ws, memoryMessage(r));
          return;
        }
        if (typeof changes !== "object" || Array.isArray(changes)) throw new DaemonError("memory_settings_invalid", { field: "changes" });
        detach(ws, r, async () => {
          await memorySettings.set(changes);
          send(ws, memoryMessage(r));
        });
        return;
      }
      case "web.settings": {
        const r = requireReqId(msg.reqId);
        const changes = msg.changes;
        if (changes === undefined || changes === null) {
          send(ws, webMessage(r));
          return;
        }
        if (typeof changes !== "object" || Array.isArray(changes)) throw new DaemonError("web_settings_invalid", { field: "changes" });
        detach(ws, r, async () => {
          await webSettings.set(changes);
          send(ws, webMessage(r));
        });
        return;
      }
      case "toolGroups.settings": {
        const r = requireReqId(msg.reqId);
        const changes = msg.changes;
        if (changes === undefined || changes === null) {
          send(ws, toolGroupsMessage(r));
          return;
        }
        if (typeof changes !== "object" || Array.isArray(changes)) throw new DaemonError("tool_groups_settings_invalid", { field: "changes" });
        detach(ws, r, async () => {
          await toolGroupsSettings.set(changes);
          send(ws, toolGroupsMessage(r));
        });
        return;
      }
      case "imageGen.settings": {
        const r = requireReqId(msg.reqId);
        const changes = msg.changes;
        if (changes === undefined || changes === null) {
          send(ws, imageGenMessage(r));
          return;
        }
        if (typeof changes !== "object" || Array.isArray(changes)) throw new DaemonError("image_gen_settings_invalid", { field: "changes" });
        detach(ws, r, async () => {
          try {
            await imageGenSettings.set(changes);
          } catch (err) {
            if (err instanceof ImageGenSettingsError) throw new DaemonError("image_gen_settings_invalid", { field: err.field });
            throw err;
          }
          send(ws, imageGenMessage(r));
        });
        return;
      }
      case "imageServers.list": {
        const r = requireReqId(msg.reqId);
        detach(ws, r, async () => {
          const m = await imageServersMessage(r);
          if (sockets.has(ws)) send(ws, m);
        });
        return;
      }
      case "imageServers.start":
      case "imageServers.stop": {
        const r = requireReqId(msg.reqId);
        const id = typeof msg.id === "string" ? msg.id : "";
        const servers = manager.imageServers;
        detach(ws, r, async () => {
          // Every client hears of the start's beginning and end from the manager (`onChange`), the agent's starts too.
          try {
            await (msg.t === "imageServers.start" ? servers.start(id) : servers.stop(id));
          } catch (err) {
            throw new DaemonError("image_server_failed", { id }, err instanceof Error ? err.message : String(err));
          }
          const m = await imageServersMessage(r);
          if (sockets.has(ws)) send(ws, m);
        });
        return;
      }
      case "browser.host":
        // BRW-157: this client runs a window's built-in browser (`browserAction` to it, `browser.result` back).
        manager.browser.setHost(
          ws,
          msg.on === true ? (sessionId, requestId, request) => sockets.has(ws) && trySend(ws, { t: "browserAction", id: sessionId, requestId, request }) : null,
          (requestId) => void (sockets.has(ws) && trySend(ws, { t: "browserCancel", requestId })),
        );
        return;
      case "browser.result":
        if (typeof msg.requestId === "string") manager.browser.answer(ws, msg.requestId, msg.result);
        return;
      case "web.test": {
        const r = requireReqId(msg.reqId);
        let base: string | null;
        if (msg.url === undefined || msg.url === null || (typeof msg.url === "string" && msg.url.trim() === "")) base = webSettings.settings().searxngUrl;
        else {
          base = normalizeSearxngUrl(msg.url) ?? null;
          if (base === null) {
            send(ws, { t: "webTest", reqId: r, ok: false, error: { code: "web_settings_invalid", params: { field: "url" } } });
            return;
          }
        }
        if (base === null) {
          send(ws, { t: "webTest", reqId: r, ok: false, error: { code: "web_search_not_configured" } });
          return;
        }
        const url = base;
        detach(ws, r, async () => {
          try {
            const hits = await searxngSearch(url, "test", { count: 8, ...(opts.webTestTimeoutMs !== undefined ? { timeoutMs: opts.webTestTimeoutMs } : {}) });
            send(ws, { t: "webTest", reqId: r, ok: true, results: hits.length });
          } catch (err) {
            send(ws, { t: "webTest", reqId: r, ok: false, error: toUserError(err) });
          }
        });
        return;
      }
      case "memory.reindex": {
        const r = requireReqId(msg.reqId);
        manager.reindexChats();
        send(ws, memoryMessage(r));
        return;
      }
      // The canvas files (CNV-169): disk reads and writes, answered by reqId outside the socket's queue.
      case "canvas.list": {
        const r = requireReqId(msg.reqId);
        if (typeof msg.id !== "string") throw new DaemonError("invalid_message");
        detach(ws, r, async () => send(ws, { t: "canvasList", reqId: r, id: msg.id, canvases: await manager.canvases.list(msg.id) }));
        return;
      }
      case "canvas.read": {
        const r = requireReqId(msg.reqId);
        if (typeof msg.id !== "string") throw new DaemonError("invalid_message");
        detach(ws, r, async () => send(ws, { t: "canvas", reqId: r, id: msg.id, ...(await manager.canvases.read(msg.id, msg.path)) }));
        return;
      }
      case "canvas.update": {
        const r = requireReqId(msg.reqId);
        if (typeof msg.id !== "string") throw new DaemonError("invalid_message");
        if (msg.create !== undefined && typeof msg.create !== "boolean") throw new DaemonError("invalid_message");
        const create = msg.create === true;
        detach(ws, r, async () => send(ws, { t: "canvas", reqId: r, id: msg.id, ...(await manager.canvases.update(msg.id, msg.path, msg.ops, { create })) }));
        return;
      }
      case "memory.file": {
        const r = requireReqId(msg.reqId);
        send(ws, { t: "memoryFile", reqId: r, memory: memoryFileCommand(manager.memoryStore, msg) });
        return;
      }
      case "openrouter.key": {
        const r = requireReqId(msg.reqId);
        detach(ws, r, async () => send(ws, { t: "openRouterKey", reqId: r, hasKey: await openRouter.hasKey() }));
        return;
      }
      case "openrouter.key.set": {
        const r = requireReqId(msg.reqId);
        const key = msg.key;
        detach(ws, r, async () => {
          await openRouter.setKey(key);
          send(ws, { t: "openRouterKey", reqId: r, hasKey: true });
        });
        return;
      }
      case "openrouter.key.delete": {
        const r = requireReqId(msg.reqId);
        detach(ws, r, async () => {
          await openRouter.deleteKey();
          send(ws, { t: "openRouterKey", reqId: r, hasKey: false });
        });
        return;
      }
      case "openrouter.key.test": {
        const r = requireReqId(msg.reqId);
        const key = msg.key;
        detach(ws, r, async () => {
          const error = await openRouter.test(key === undefined || key === null ? undefined : key);
          send(ws, { t: "openRouterKeyTest", reqId: r, ok: error === null, ...(error ? { error } : {}) });
        });
        return;
      }
      case "mcp.login": {
        const r = requireReqId(msg.reqId);
        const name = requireText(msg.name);
        const at = mcpFolderArgs(msg.cwd, msg.configCwd);
        detach(ws, r, async () => {
          const folder = await commandFolder(at);
          const { loginId, url, scope } = await mcp.login(name, folder);
          send(ws, { t: "mcpLogin", reqId: r, loginId, name, scope, url });
        });
        return;
      }
      case "mcp.logout": {
        const r = requireReqId(msg.reqId);
        const name = requireText(msg.name);
        const at = mcpFolderArgs(msg.cwd, msg.configCwd);
        detach(ws, r, async () => {
          const folder = await commandFolder(at);
          const info = await mcp.logout(name, folder);
          send(ws, { t: "mcpServer", reqId: r, ...(folder ? { root: folder.root } : {}), server: info });
          if (info.scope === "global") publishGlobalMcp();
        });
        return;
      }
      case "mcp.cancelLogin": {
        const r = requireReqId(msg.reqId);
        const loginId = requireText(msg.loginId);
        send(ws, { t: "mcpLoginCancel", reqId: r, loginId, cancelled: mcp.cancelLogin(loginId) });
        return;
      }
      // Connectors (LINK-104). Logins, starts and file writes run outside the socket's queue.
      case "connectors.list": {
        const r = requireReqId(msg.reqId);
        detach(ws, r, async () => send(ws, { t: "connectors", reqId: r, connectors: await connectors.list(true) }));
        return;
      }
      case "connectors.connect": {
        const r = requireReqId(msg.reqId);
        const id = requireText(msg.id);
        detach(ws, r, async () => {
          const { loginId, url, device } = await connectors.connect(id);
          send(ws, { t: "connectorLogin", reqId: r, id, loginId, url, ...(device ? { device } : {}) });
        });
        return;
      }
      case "connectors.setToken": {
        const r = requireReqId(msg.reqId);
        const id = requireText(msg.id);
        const token = msg.token;
        detach(ws, r, async () => send(ws, { t: "connector", reqId: r, connector: await connectors.setToken(id, token) }));
        return;
      }
      case "connectors.disconnect": {
        const r = requireReqId(msg.reqId);
        const id = requireText(msg.id);
        detach(ws, r, async () => send(ws, { t: "connector", reqId: r, connector: await connectors.disconnect(id) }));
        return;
      }
      default:
        throw new DaemonError("unknown_message_type", { type: (msg as { t: string }).t });
    }
  }

  /** An optional connection id of a command: absent or blank is none; an unknown one is `unknown_connection`. */
  function connectionArg(value: unknown): string | undefined {
    if (value === undefined || value === null) return undefined;
    if (typeof value !== "string") throw new DaemonError("invalid_message");
    const id = value.trim();
    if (!id) return undefined;
    if (!registry.has(id)) throw new DaemonError("unknown_connection", { id });
    return id;
  }

  function requireConnection(value: unknown): string {
    if (typeof value !== "string" || !value) throw new DaemonError("invalid_message");
    if (!registry.has(value)) throw new DaemonError("unknown_connection", { id: value });
    return value;
  }

  /** Connection and model of a `profiles.*` command: a known connection and a model id. */
  function profileKey(msg: { connectionId?: unknown; modelId?: unknown }): { connectionId: string; modelId: string } {
    return { connectionId: requireConnection(msg.connectionId), modelId: checkModelId(msg.modelId) };
  }

  function requireText(value: unknown): string {
    if (typeof value !== "string" || !value.trim()) throw new DaemonError("invalid_message");
    return value;
  }

  /** An optional folder of an `mcp.*` command: absent is none; anything but text is refused. */
  function optionalCwd(value: unknown): string | undefined {
    if (value === undefined || value === null) return undefined;
    return requireText(value);
  }

  /**
   * The folder of an MCP command: the own folder of a session without a folder is its scope (only the global
   * servers, POLISH-084), as for its turns; any other folder as before (MCP-055).
   */
  async function commandFolder(at: { cwd?: string; configCwd?: string }): Promise<McpFolder | null> {
    // The session's own spelling of its folder is checked, not the caller's (a trailing slash follows a link).
    const own = at.cwd !== undefined ? manager.scratchFolderAt(at.cwd) : null;
    if (own !== null) return await sessionFolder(own, undefined, true);
    return await projectCommandFolder(at);
  }

  /** The folders of an MCP command (checked before it is detached): `configCwd` only with `cwd`. */
  function mcpFolderArgs(cwd: unknown, configCwd: unknown): { cwd?: string; configCwd?: string } {
    const at = { cwd: optionalCwd(cwd), configCwd: optionalCwd(configCwd) };
    if (at.configCwd !== undefined && at.cwd === undefined) throw new DaemonError("invalid_message");
    return { ...(at.cwd !== undefined ? { cwd: at.cwd } : {}), ...(at.configCwd !== undefined ? { configCwd: at.configCwd } : {}) };
  }

  function requireReqId(reqId: unknown): string {
    if (typeof reqId !== "string" || !reqId) throw new DaemonError("invalid_message");
    return reqId;
  }

  /** Runs a command after the socket's queue moves on; its reply or error goes to this socket if still open. */
  /**
   * Model changes of a session being checked (POLISH-085), the last one's promise: a change, and a prompt or
   * resume of the session sent after it, apply in the order they were sent, while other messages (an abort,
   * other sessions) go on.
   */
  const modelChanges = new Map<string, Promise<void>>();
  /** Aborts per session: a prompt that waited behind a model change runs only if none came after it. */
  const stopped = new Map<string, number>();

  function chain(id: string, op: () => Promise<void>): Promise<void> {
    const next = tracked((modelChanges.get(id) ?? Promise.resolve()).then(op, op));
    const tail = next.catch(() => {});
    modelChanges.set(id, tail);
    void tail.then(() => {
      if (modelChanges.get(id) === tail) modelChanges.delete(id);
    });
    return next;
  }

  /** `setModel` of session `id`, after the session's earlier changes. */
  function changeModel(ws: ServerWebSocket<WsData>, reqId: string, id: string, op: () => Promise<void>): void {
    // A queued session waits for the check: its turn goes to the model the change picks (codex round 2).
    const release = manager.get(id) ? manager.holdForModelChange(id) : () => {};
    chain(id, () => op().finally(release)).catch((err) => {
      if (sockets.has(ws)) fail(ws, reqId, err);
    });
  }

  /**
   * A prompt or resume: at once, or after the model changes of the session still being checked. `onDropped`: an abort
   * came while it waited, so it does not run.
   */
  function afterModelChange(ws: ServerWebSocket<WsData>, reqId: string | undefined, id: string, op: () => void, onDropped?: () => void): void {
    if (typeof id !== "string" || !modelChanges.has(id)) {
      op();
      return;
    }
    const aborts = stopped.get(id) ?? 0;
    chain(id, async () => {
      if ((stopped.get(id) ?? 0) !== aborts) {
        onDropped?.();
        return;
      }
      op();
    }).catch((err) => {
      if (sockets.has(ws)) fail(ws, reqId, err);
    });
  }

  /** `create` (the body of its case): the session, with `signal` the deadline of `startWithinMs` (REL-240). */
  async function createSession(
    ws: ServerWebSocket<WsData>,
    msg: Extract<ClientMessage, { t: "create" }>,
    reqId: string,
    deadline: { signal: AbortSignal; at: number; ms: number } | undefined,
  ): Promise<void> {
    const connectionId = connectionArg(msg.connectionId) ?? registry.defaultId();
    // A session without a folder has no chips (POLISH-078): its chip model and connection are ignored, unchecked.
    // A chat session (POLISH-113) has none either.
    const chat = msg.chat === true;
    const scratch = !chat && msg.scratch === true;
    const chipConnectionId = scratch || chat ? undefined : connectionArg(msg.chipConnectionId);
    let model = typeof msg.model === "string" && msg.model.trim() ? msg.model : undefined;
    // The loaded models change under us (LM Studio loads and unloads), so ask again.
    if (!model) model = pickDefault((await monitorOf(connectionId).refresh()).models) ?? undefined;
    // The probe above took a while: the connections may have gone meanwhile. Checked and reserved in one
    // go, so a `connections.remove` cannot slip in while the session's worktree is being made.
    for (const c of [connectionId, chipConnectionId]) if (c && !registry.has(c)) throw new DaemonError("unknown_connection", { id: c });
    // A review without --connection (REL-240): refused here already when the connection is not on this Mac; every run checks again.
    if (msg.localOnly === true && !isOnThisMac(registry.get(connectionId))) throw new DaemonError("cloud_needs_connection", { id: connectionId });
    const local = kindOf(registry.get(connectionId)) === "local";
    if (msg.ownServersOnly === true && !local) throw new DaemonError("cloud_needs_connection", { id: connectionId });
    /**
     * A review on a connection of this Mac (REL-241, codex round 1): held to this Mac by the daemon, from the connection
     * it actually picked, whatever the client saw. One on a server of the local network is the user's opt-in for that
     * server, not for the cloud: it is held to local connections (CONN-252).
     */
    const localOnly = msg.localOnly === true || (msg.review === true && isOnThisMac(registry.get(connectionId)));
    const ownServersOnly = !localOnly && (msg.ownServersOnly === true || (msg.review === true && local));
    const release = manager.reserveConnections([connectionId, ...(chipConnectionId && msg.chipModel ? [chipConnectionId] : [])]);
    // `created` goes first so the client can match reqId before the session events arrive.
    try {
      await manager.create(
        {
          cwd: msg.cwd,
          prompt: msg.prompt,
          model,
          inPlace: msg.inPlace === true,
          ...(scratch ? { scratch: true } : {}),
          ...(chat ? { chat: true } : {}),
          chipModel: msg.chipModel,
          connectionId,
          ...(chipConnectionId ? { chipConnectionId } : {}),
          ...(msg.permissionMode !== undefined ? { permissionMode: msg.permissionMode } : {}),
          ...(msg.role !== undefined ? { role: msg.role } : {}),
          ...(msg.mcpOff !== undefined ? { mcpOff: msg.mcpOff } : {}),
          ...(msg.images !== undefined ? { images: msg.images } : {}),
          ...(msg.origin === "cli" ? { origin: "cli" as const } : {}),
          ...(deadline ? { signal: deadline.signal, deadline: { at: deadline.at, ms: deadline.ms } } : {}),
          ...(localOnly ? { localOnly: true as const } : {}),
          ...(ownServersOnly ? { ownServersOnly: true as const } : {}),
          ...(msg.review === true ? { review: true as const } : {}),
        },
        (id) => {
          // The session's model goes into memory now (CONN-120); its first turn waits for that.
          const m = manager.get(id)?.model;
          if (m) autoloader.request(m);
          send(ws, { t: "created", reqId, id });
        },
      );
    } finally {
      release();
    }
  }

  function detach(ws: ServerWebSocket<WsData>, reqId: string, op: () => Promise<void>): void {
    tracked(op()).catch((err) => {
      if (sockets.has(ws)) fail(ws, reqId, err);
    });
  }

  return {
    port: server.port!,
    url: `ws://${server.hostname}:${server.port}`,
    clients: () => sockets.size,
    inFlight: () => inFlight,
    lastClientAt: () => clientAt,
    async stop() {
      closing = true;
      lanRun?.abort();
      if (recheckTimer !== null) clearTimeout(recheckTimer);
      recheckTimer = null;
      autoloader.stop();
      manager.setModelWait(null);
      unsubscribe();
      unsubscribeRegistry();
      unsubscribeProfiles();
      unsubscribeMcp();
      unsubscribeMcpRegistry();
      unsubscribeMcpLogins();
      connectors.close();
      unsubscribeCompaction();
      unsubscribeOpenRouter();
      unsubscribeMemory();
      unsubscribeWeb();
      unsubscribeToolGroups();
      unsubscribeImageGen();
      unsubscribeImageServers();
      mcp.setOAuthRedirectUrl(null);
      if (ownProfiles) profiles.close();
      if (ownMcp) await mcp.close();
      for (const id of [...monitors.keys()]) {
        monitors.get(id)!.monitor.stop();
        manager.setConnectionProbe(id, null);
      }
      monitors.clear();
      const allClosed = new Promise<void>((resolve) => {
        onAllClosed = resolve;
      });
      // Force: closes the listener and every socket at once; each socket's `close` handler runs.
      const stopped = server.stop(true);
      if (sockets.size === 0) onAllClosed!();
      // Whichever comes first: Bun's own promise hangs once the server has closed a socket itself.
      await Promise.race([stopped, allClosed]);
    },
  };
}

/**
 * Models a chat can run on now: `models` and `init.models` (the pickers of sessions and chips) list only
 * these; the full inventory (embedding models, downloaded but not served) is in `connectionModels`.
 */
export function chatModels(models: ModelInfo[]): ModelInfo[] {
  return models.filter((m) => m.type !== "embedding" && m.servable !== false);
}

/**
 * Model a `create` without one gets: a loaded model that can chat first (no load wait, LM Studio would
 * otherwise load another one), else the first that can chat; never an embedding model or one the server
 * does not serve now (`servable: false`).
 */
export function defaultModelOf(models: ModelInfo[]): string | null {
  const chat = chatModels(models);
  return (chat.find((m) => m.loaded === true) ?? chat[0])?.id ?? null;
}

/** The fields of `connections.add` / `update` / `test`: must be an object; each field is checked by the registry. */
function inputOf(value: unknown): ConnectionInput {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new DaemonError("invalid_message");
  return value as ConnectionInput;
}

/** The host of the OAuth callback URL: the loopback address the daemon listens on (127.0.0.1 unless told otherwise). */
function callbackHost(hostname: string | undefined): string {
  if (!hostname || hostname === "0.0.0.0" || hostname === "::") return "127.0.0.1";
  return hostname.includes(":") ? `[${hostname}]` : hostname;
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

/** The fields of `mcp.add` / `mcp.update`: must be an object; each field is checked by the registry. */
function mcpInputOf(value: unknown): McpServerInput {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new DaemonError("invalid_message");
  return value as McpServerInput;
}

/** `send`, and whether the frame went out (BRW-157: a browser action to a socket that is closing fails at once). */
function trySend(ws: ServerWebSocket<WsData>, msg: ServerMessage): boolean {
  try {
    // Bun: 0 dropped, -1 queued behind backpressure (it still goes out), else the bytes sent.
    return ws.send(JSON.stringify(msg)) !== 0;
  } catch {
    return false;
  }
}

function send(ws: ServerWebSocket<WsData>, msg: ServerMessage): void {
  ws.send(JSON.stringify(msg));
}

/**
 * `chipIds` of a `delete`: absent is the old behavior (all chips), anything but an array of strings is
 * refused, never read as absent (that would delete chips nobody confirmed).
 */
function chipIdsOf(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || !value.every((x) => typeof x === "string")) throw new DaemonError("invalid_message");
  return value;
}

/** `shown` of `changes.revert`: absent, or a base and a branch (PANEL-095). */
function checkShown(shown: unknown): { base: string; branch: string | null } | undefined {
  if (shown === undefined) return undefined;
  const v = shown as { base?: unknown; branch?: unknown } | null;
  if (!v || typeof v !== "object" || typeof v.base !== "string" || (v.branch !== null && typeof v.branch !== "string")) throw new DaemonError("invalid_message");
  return { base: v.base, branch: v.branch };
}

/**
 * `memory.file` (protocol 28, MEM-130): reads a memory file, or with `content` replaces it whole; with `revision` only
 * when the file is still that one. The answer is the file as it is after.
 */
export function memoryFileCommand(store: MemoryStore | undefined, msg: { file?: unknown; content?: unknown; revision?: unknown }): MemoryFileState {
  if (!store) throw new DaemonError("memory_unavailable");
  const file = msg.file as MemoryFile;
  if (typeof msg.file !== "string" || !(MEMORY_FILES as readonly string[]).includes(file)) throw new DaemonError("memory_file_invalid", { field: "file" });
  if (msg.content !== undefined && typeof msg.content !== "string") throw new DaemonError("memory_file_invalid", { field: "content" });
  if (msg.revision !== undefined && typeof msg.revision !== "string") throw new DaemonError("memory_file_invalid", { field: "revision" });
  const failed = (err: unknown): never => {
    if (err instanceof DaemonError) throw err;
    throw new DaemonError("memory_file_failed", { file }, err instanceof Error ? err.message : String(err));
  };
  try {
    if (msg.content !== undefined) {
      const next = normalizeMemory(msg.content);
      const limit = MEMORY_LIMITS[file];
      if (next.length > limit) throw new DaemonError("memory_file_too_long", { file, limit, length: next.length });
      // A write over a newer file (the model wrote a line meanwhile) would lose it: the user reads it again.
      if (msg.revision !== undefined && store.readWithRevision(file).revision !== msg.revision) throw new DaemonError("memory_file_conflict", { file });
      store.write(file, next);
    }
    const now = store.readWithRevision(file);
    return { file, text: now.text, revision: now.revision, limit: MEMORY_LIMITS[file], dir: resolve(store.dir) };
  } catch (err) {
    return failed(err);
  }
}
