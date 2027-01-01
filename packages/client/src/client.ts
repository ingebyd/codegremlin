// Daemon protocol client: one WebSocket to the daemon, the state the UI renders, and commands.
// No React here: runs in the browser (Electron renderer), in Electron main and in Bun.
import type {
  BrowserActionRequest,
  BrowserActionResult,
  BranchSetStatus,
  BranchStatus,
  ChatMessage,
  ClientMessage,
  CompactionInfo,
  ContextUsage,
  CompactionSettings,
  MemorySettings,
  WebSettings,
  ToolGroupsSettings,
  ImageGenSettings,
  ImageServersState,
  RoleId,
  MemoryFileName,
  MemoryFileState,
  CanvasFileInfo,
  CanvasOp,
  ConnectionInfo,
  ConnectionInput,
  ConnectionModels,
  ConnectorInfo,
  ConnectionTestResult,
  PermissionDecision,
  PermissionMode,
  PromptImage,
  PermissionOutcome,
  PermissionRulesState,
  QuestionAnswer,
  RoleSwitchDecision,
  ModelProfileEntry,
  ModelProfileInput,
  McpServerInfo,
  McpServerInput,
  McpToolSettings,
  DiscoveredServer,
  NestedToolCall,
  McpToolRef,
  ServerHint,
  ServerMessage,
  ToolResultTruncation,
  TurnStats,
  TurnChanges,
  FileDiff,
  SessionChanges,
  SessionMeta,
  DevServerInfo,
  SessionModelRef,
  ChipProposal,
} from "@code-gremlin/daemon/src/protocol.ts";
import { PROTOCOL_VERSION } from "@code-gremlin/daemon/src/protocol.ts";
import { compareProtocol, supportsChanges, supportsChapters, supportsConnectionKind, supportsQuestions, supportsScratch, supportsChat, supportsSetModel, supportsContextUsage, supportsPlan, supportsChipProposals, supportsStartChip, supportsTurnStats, supportsTurnSummary, supportsTurnChanges, supportsConnectors, supportsCancelLogin, supportsModelAutoload, supportsMemorySearch, supportsMemoryFiles, supportsServerRecheck, supportsLan, supportsWeb, supportsBrowser, supportsCanvas, supportsCanvasTools, supportsToolGroups, supportsImages, supportsMcpProjects, supportsMcpDirect, supportsMcpJson, supportsRoles, supportsRoleSwitch, supportsImageGen, supportsImageServers, supportsSubagents, supportsKeptStopPrompts, supportsWaitingRemove, supportsSessionMcp, supportsCompactAt, unsupportedCreateFields } from "@code-gremlin/daemon/src/protocol-compat.ts";
import type {
  BackoffOptions,
  DeleteOptions,
  CommitResult,
  GitInitResult,
  LoadResult,
  McpServerList,
  McpJson,
  McpJsonChanges,
  McpToolsResult,
  McpLoginStart,
  ConnectorLoginStart,
  McpLoginEntry,
  MergeResult,
  UnloadTarget,
  ClientError,
  ClientState,
  CommandName,
  CompactionFailure,
  DaemonClientOptions,
  OpenRouterKeyTest,
  WebTest,
  ErrorEntry,
  ProfileView,
  SocketLike,
  StreamingReply,
  NestedCallState,
  ToolCallState,
  TranscriptState,
  MemoryState,
  CanvasState,
  SessionImage,
  RemovedWaiting,
} from "./types.ts";

/** WebSocket close code the daemon uses after `auth_failed` (policy violation). */
export const CLOSE_AUTH_FAILED = 1008;

/** `WebSocket.OPEN`. */
const SOCKET_OPEN = 1;

/** At most this many `prompt`/`abort`/`resume` requests are kept to name their command in a late error. */
const MAX_UNACKED = 100;

const DEFAULT_BACKOFF: Required<BackoffOptions> = { initialMs: 500, factor: 2, maxMs: 15_000 };

/** A command the daemon (or the client) refused. `error` carries the code for the UI. */
export class CommandError extends Error {
  constructor(
    readonly command: CommandName,
    readonly error: ClientError,
  ) {
    super(error.detail ? `${command}: ${error.code}: ${error.detail}` : `${command}: ${error.code}`);
    this.name = "CommandError";
  }
}

/**
 * `create`: a session in a project folder (`cwd`), one without a folder (`scratch: true`, POLISH-078), or a chat
 * session (`chat: true`, POLISH-113).
 */
export type CreateInput = CreateOptions &
  ({ cwd: string; scratch?: false; chat?: false } | { scratch: true; cwd?: string; chat?: false } | { chat: true; cwd?: string; scratch?: false });

interface CreateOptions {
  /** First user message. */
  prompt: string;
  /** Model id; the daemon's default when omitted. */
  model?: string;
  /**
   * Work right in `cwd` on its current branch. Default: a new git worktree on branch `agent/<slug>`;
   * a folder outside git then fails with `not_git_repo` (offer `gitInit` or `inPlace`).
   */
  inPlace?: boolean;
  /** Model for the session's chips when the agent names none (`SessionMeta.chipModel`). Default: the session's model. */
  chipModel?: string;
  /** Connection of `model`. Default: the daemon's default connection (`connections.defaultConnectionId`). */
  connectionId?: string;
  /** Connection of `chipModel`. Default: `connectionId`. */
  chipConnectionId?: string;
  /** Permission mode (SPEC 7). Default: `permissionRules.defaultMode` of the daemon. */
  permissionMode?: PermissionMode;
  /**
   * The session's role (ROLE-186). Default: the kind's base role. A daemon before protocol 46 would ignore it
   * (`unsupported_by_daemon`, nothing sent): check `supportsRoles(state.protocol)` first.
   */
  role?: RoleId;
  /**
   * MCP servers off for the session (protocol 63, MCP-184): `mcpServerKey` keys, `global:<name>` or `project:<name>`.
   * An older daemon ignores it: check `supportsSessionMcp(state.protocol)` first.
   */
  mcpOff?: string[];
  /**
   * Pictures of the first message (POLISH-176); `prompt` may then be blank. A daemon before protocol 42 would drop them
   * (`unsupported_by_daemon`, nothing sent): check `supportsImages(state.protocol)` first.
   */
  images?: PromptImage[];
}

/*
 * `scratch: true` (POLISH-078): the daemon makes the session's own empty folder; `cwd`, `inPlace` and `chipModel`
 * are ignored. A daemon before protocol 3 refuses it (`unsupported_by_daemon`, nothing sent): check
 * `supportsScratch(state.protocol)` first.
 * `chat: true` (POLISH-113): a chat session, no folder at all; `cwd`, `inPlace` and `chipModel` are ignored. A daemon
 * before protocol 18 would ignore it (`unsupported_by_daemon`, nothing sent): check `supportsChat(state.protocol)` first.
 */

/** What `testConnection` checks: a saved connection, or a draft (`connection`, over saved `id` when given). */
export interface ConnectionTestTarget {
  id?: string;
  connection?: ConnectionInput;
}

/** A command sent with a `reqId`, waiting for its answer. */
type Pending =
  | { kind: "create" | "startChip"; seq: number; resolve: (id: string) => void; reject: (e: CommandError) => void }
  | { kind: "open"; seq: number; sessionId: string; resolve: () => void; reject: (e: CommandError) => void }
  | { kind: "delete"; seq: number; sessionId: string; resolve: () => void; reject: (e: CommandError) => void }
  /**
   * `prompt`, `abort` and `resume` get no reply on success, only an `error` on failure. The entry maps such an
   * error to its command; it is dropped once the daemon answers a later request (it handles one
   * socket's messages in order) or when the connection ends.
   */
  | { kind: "prompt" | "abort" | "resume"; seq: number; sessionId: string }
  /** Answered by `permissionModeSet` once saved. */
  | { kind: "setPermissionMode"; seq: number; sessionId: string; resolve: () => void; reject: (e: CommandError) => void }
  /** Answered by `roleSet` once saved (ROLE-186). */
  | { kind: "setRole"; seq: number; sessionId: string; resolve: (r: RoleSetResult) => void; reject: (e: CommandError) => void }
  /** Answered by `mcpOffSet` once saved (MCP-184). */
  | { kind: "setCompactAt"; seq: number; sessionId: string; resolve: (percent: number) => void; reject: (e: CommandError) => void }
  | { kind: "setMcpOff"; seq: number; sessionId: string; resolve: (off: string[]) => void; reject: (e: CommandError) => void }
  /** Answered by `modelSet` once saved (POLISH-085). */
  | { kind: "setModel"; seq: number; sessionId: string; resolve: (r: ModelSetResult) => void; reject: (e: CommandError) => void }
  /**
   * Answered by the `permissionResolved` broadcast of its request. A failed save of an `always` rule
   * comes as an error after that: the entry stays (`settle` null) to name it, until it ages out.
   */
  | {
      kind: "permissionReply";
      seq: number;
      sessionId: string;
      requestId: string;
      settle: { resolve: (o: PermissionOutcome) => void; reject: (e: CommandError) => void } | null;
    }
  /** Answered by `chipProposalReplied` with its reqId (CHAT-099). */
  | { kind: "chipProposalReply"; seq: number; sessionId: string; resolve: (p: ChipProposal) => void; reject: (e: CommandError) => void }
  /** Answered by the `roleSwitchResolved` broadcast of its request (ROLE-197). */
  | { kind: "roleSwitchReply"; seq: number; sessionId: string; requestId: string; decision: RoleSwitchDecision; resolve: () => void; reject: (e: CommandError) => void }
  /** Answered by the `questionResolved` broadcast of its question (CHAT-097). */
  | { kind: "questionReply"; seq: number; sessionId: string; requestId: string; answer: QuestionAnswer; resolve: () => void; reject: (e: CommandError) => void }
  /** `permissions.*` commands: answered by `permissionRules` with the reqId. */
  | {
      kind: "permissions.get" | "permissions.removeProjectRule" | "permissions.addAutoRule" | "permissions.removeAutoRule" | "permissions.resetAutoRules" | "permissions.setDefaultMode";
      seq: number;
      resolve: (r: PermissionRulesState) => void;
      reject: (e: CommandError) => void;
    }
  /**
   * `rename` is answered by a `session` broadcast with the new title (none when the title is already
   * that). Its save to disk ends later, so a `save_failed` may follow the success: the entry stays
   * (without `settle`) to name that error, until it ages out like `prompt`.
   */
  | {
      kind: "rename";
      seq: number;
      sessionId: string;
      title: string;
      settle: { resolve: () => void; reject: (e: CommandError) => void } | null;
    }
  /** Answered by the next `models` message (the daemon joins a probe already running). */
  | { kind: "refreshModels"; seq: number; resolve: () => void; reject: (e: CommandError) => void }
  | {
      kind: "branchStatus";
      seq: number;
      resolve: (s: BranchStatus, set: BranchSetStatus | undefined) => void;
      reject: (e: CommandError) => void;
    }
  | { kind: "merge"; seq: number; resolve: (r: MergeResult) => void; reject: (e: CommandError) => void }
  | { kind: "gitInit"; seq: number; resolve: (r: GitInitResult) => void; reject: (e: CommandError) => void }
  | { kind: "connections.list"; seq: number; resolve: (list: ConnectionInfo[]) => void; reject: (e: CommandError) => void }
  | {
      kind: "connections.add" | "connections.update";
      seq: number;
      resolve: (c: ConnectionInfo) => void;
      reject: (e: CommandError) => void;
    }
  | { kind: "connections.remove"; seq: number; resolve: () => void; reject: (e: CommandError) => void }
  | { kind: "connections.test"; seq: number; resolve: (r: ConnectionTestResult) => void; reject: (e: CommandError) => void }
  | { kind: "profiles.list"; seq: number; resolve: (list: ModelProfileEntry[]) => void; reject: (e: CommandError) => void }
  | {
      kind: "profiles.get" | "profiles.set" | "profiles.reset";
      seq: number;
      resolve: (v: ProfileView) => void;
      reject: (e: CommandError) => void;
    }
  | { kind: "connections.models"; seq: number; resolve: (r: ConnectionModels) => void; reject: (e: CommandError) => void }
  | {
      kind: "discovery.scan";
      seq: number;
      resolve: (r: { servers: DiscoveredServer[]; hints: ServerHint[] }) => void;
      reject: (e: CommandError) => void;
    }
  | { kind: "models.load"; seq: number; resolve: (r: LoadResult) => void; reject: (e: CommandError) => void }
  | { kind: "models.unload"; seq: number; resolve: (instanceIds: string[]) => void; reject: (e: CommandError) => void }
  | {
      kind: "mcp.list" | "mcp.approveProject" | "mcp.revokeProject";
      seq: number;
      resolve: (r: McpServerList) => void;
      reject: (e: CommandError) => void;
    }
  | { kind: "mcp.add" | "mcp.update" | "mcp.restart" | "mcp.logout"; seq: number; resolve: (s: McpServerInfo) => void; reject: (e: CommandError) => void }
  | { kind: "mcp.login"; seq: number; resolve: (r: McpLoginStart) => void; reject: (e: CommandError) => void }
  | { kind: "mcp.cancelLogin"; seq: number; resolve: (cancelled: boolean) => void; reject: (e: CommandError) => void }
  | { kind: "connectors.list"; seq: number; resolve: (r: ConnectorInfo[]) => void; reject: (e: CommandError) => void }
  | { kind: "connectors.connect"; seq: number; resolve: (r: ConnectorLoginStart) => void; reject: (e: CommandError) => void }
  | { kind: "connectors.setToken" | "connectors.disconnect"; seq: number; resolve: (r: ConnectorInfo) => void; reject: (e: CommandError) => void }
  | { kind: "mcp.remove"; seq: number; resolve: () => void; reject: (e: CommandError) => void }
  | { kind: "mcp.json"; seq: number; resolve: (r: McpJson) => void; reject: (e: CommandError) => void }
  | { kind: "mcp.saveJson"; seq: number; resolve: (r: McpJsonChanges) => void; reject: (e: CommandError) => void }
  | { kind: "mcp.tools"; seq: number; resolve: (r: McpToolsResult) => void; reject: (e: CommandError) => void }
  | { kind: "mcp.settings"; seq: number; resolve: (r: McpToolSettings) => void; reject: (e: CommandError) => void }
  | { kind: "compact"; seq: number; resolve: (r: CompactionInfo) => void; reject: (e: CommandError) => void }
  | { kind: "compaction.settings"; seq: number; resolve: (r: CompactionSettings) => void; reject: (e: CommandError) => void }
  | { kind: "memory.settings" | "memory.reindex"; seq: number; resolve: (r: MemoryState) => void; reject: (e: CommandError) => void }
  | { kind: "memory.file"; seq: number; resolve: (r: MemoryFileState) => void; reject: (e: CommandError) => void }
  | { kind: "image.read"; seq: number; resolve: (r: SessionImage) => void; reject: (e: CommandError) => void }
  | { kind: "waiting.remove"; seq: number; sessionId: string; resolve: (r: RemovedWaiting) => void; reject: (e: CommandError) => void }
  | { kind: "web.settings"; seq: number; resolve: (r: WebSettings) => void; reject: (e: CommandError) => void }
  | { kind: "toolGroups.settings"; seq: number; resolve: (r: ToolGroupsSettings) => void; reject: (e: CommandError) => void }
  | { kind: "imageGen.settings"; seq: number; resolve: (r: ImageGenSettings) => void; reject: (e: CommandError) => void }
  | { kind: "imageServers.list" | "imageServers.start" | "imageServers.stop"; seq: number; resolve: (r: ImageServersState) => void; reject: (e: CommandError) => void }
  | { kind: "web.test"; seq: number; resolve: (r: WebTest) => void; reject: (e: CommandError) => void }
  | { kind: "openrouter.key" | "openrouter.key.set" | "openrouter.key.delete"; seq: number; resolve: (hasKey: boolean) => void; reject: (e: CommandError) => void }
  | { kind: "openrouter.key.test"; seq: number; resolve: (r: OpenRouterKeyTest) => void; reject: (e: CommandError) => void }
  /** The changes view (PANEL-093): `changes` and `changes.revert` are answered by `changes`. */
  | { kind: "changes" | "changes.revert"; seq: number; resolve: (r: SessionChanges) => void; reject: (e: CommandError) => void }
  | { kind: "changes.diff"; seq: number; resolve: (r: FileDiff) => void; reject: (e: CommandError) => void }
  | { kind: "changes.commit"; seq: number; resolve: (r: CommitResult) => void; reject: (e: CommandError) => void }
  | { kind: "changes.suggestMessage"; seq: number; resolve: (message: string) => void; reject: (e: CommandError) => void }
  /** The canvases (CNV-169): `canvas.read` and `canvas.update` are answered by `canvas`. */
  | { kind: "canvas.list"; seq: number; resolve: (r: CanvasFileInfo[]) => void; reject: (e: CommandError) => void }
  | { kind: "canvas.read" | "canvas.update"; seq: number; resolve: (r: CanvasState) => void; reject: (e: CommandError) => void };

type Listener = () => void;

/**
 * Runs one action of the agent in this window's built-in browser (BRW-157): `window.agent.browser.act` in the app.
 * `sessionId`: the session whose tool asks.
 */
export type BrowserHost = (request: BrowserActionRequest, sessionId: string) => Promise<BrowserActionResult>;

const EMPTY_STATE: ClientState = {
  connection: { status: "idle" },
  protocol: null,
  sessions: [],
  models: { loaded: false, models: [], defaultModel: null, llmUrl: null, llmOnline: false },
  connections: { loaded: false, list: [], defaultConnectionId: null },
  profiles: { loaded: false, list: [] },
  connectionModels: {},
  modelLoads: {},
  discovery: { loaded: false, servers: [], hints: [] },
  lanScan: null,
  transcript: null,
  errors: [],
  permissionRules: null,
  mcp: { loaded: false, servers: [], status: {}, settings: null, logins: {} },
  connectors: { loaded: false, list: [] },
  compaction: { settings: null, failed: {}, openRouterKey: null },
  memory: { settings: null, index: null },
  web: { settings: null },
  toolGroups: { settings: null },
  imageGen: { settings: null, servers: null },
  roles: null,
  designShow: null,
  devServers: {},
  canvasChange: null,
  waitingRemoval: null,
  canvasShow: null,
};

export { compareProtocol, supportsChanges, supportsChapters, supportsChipProposals, supportsConnectors, supportsContextUsage, supportsPlan, supportsQuestions, supportsScratch, supportsChat, supportsSetModel, supportsStartChip, supportsTurnStats, supportsTurnSummary, supportsTurnChanges, supportsCancelLogin, supportsModelAutoload, supportsMemorySearch, supportsMemoryFiles, supportsServerRecheck, supportsLan, supportsWeb, supportsBrowser, supportsCanvas, supportsCanvasTools, supportsToolGroups, supportsImages, supportsMcpProjects, supportsMcpDirect, supportsMcpJson, supportsRoles, supportsRoleSwitch, supportsImageGen, supportsImageServers, supportsSubagents, supportsKeptStopPrompts, supportsWaitingRemove, supportsSessionMcp, supportsCompactAt };

/** Key of a model of a connection in `ClientState.modelLoads` (CONN-120). */
export function modelLoadKey(connectionId: string, modelId: string): string {
  return `${connectionId}\u0000${modelId}`;
}

/** What `setRole` did (ROLE-186): the session's role now, and whether the chosen one waits for the turn under way. */
export interface RoleSetResult {
  role: RoleId;
  pending: boolean;
}

/** What `setModel` did (POLISH-085): the session's model now, and whether the change waits for the turn under way. */
export interface ModelSetResult {
  model: SessionModelRef;
  pending: boolean;
}

/** Key of an MCP server instance in `ClientState.mcp.status`. */
export function mcpStatusKey(name: string, scope: "global" | "project", root: string | null): string {
  return `${scope}\u0000${root ?? ""}\u0000${name}`;
}

/**
 * Connects to the daemon, says `hello` with the token, keeps the state current from the daemon's
 * events, and reconnects with a growing delay when the link drops. After a reconnect the state is
 * rebuilt from `init`, and the open session is opened again.
 *
 * Subscribe with `subscribe` and read `getState()`; the state object is immutable, so it fits
 * `useSyncExternalStore` and selector-based stores directly.
 */
export class DaemonClient {
  private state: ClientState = EMPTY_STATE;
  private readonly listeners = new Set<Listener>();
  private readonly url: string;
  private readonly token: string;
  private readonly backoff: Required<BackoffOptions>;
  private readonly createSocket: (url: string) => SocketLike;
  private readonly now: () => number;
  private readonly handshakeTimeoutMs: number;
  private readonly protocolVersion: number;

  private ws: SocketLike | null = null;
  /** Bumped for every socket and on teardown: events of older sockets are ignored. */
  private generation = 0;
  /** Attempts since the last successful `init`. */
  private attempt = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  /** Gives up on a socket that has not brought `init` in time. */
  private handshakeTimer: ReturnType<typeof setTimeout> | null = null;
  /** The daemon refused the token on the current socket. */
  private authFailed = false;

  private reqSeq = 0;
  private readonly pending = new Map<string, Pending>();
  /** reqIds of `prompt`/`abort`/`resume` in `pending`, oldest first (some may be settled already). */
  private unacked: string[] = [];
  /** reqIds of `open` requests per session, in send order: `snapshot` carries no reqId. */
  private readonly pendingOpens = new Map<string, string[]>();
  /** `create` calls answered with `created`, resolved once the session itself is in the state. */
  private readonly awaitingSession = new Map<string, { command: "create" | "startChip"; resolve: (id: string) => void; reject: (e: CommandError) => void }>();
  /** Replies being streamed, for every session whose `streamStart` this connection saw. */
  private readonly streams = new Map<string, StreamingReply>();
  /** Streams of `streams` this connection learned of from a `toolCallProgress`, not their start (POLISH-175). */
  private readonly lateStreams = new Set<string>();
  private errorSeq = 0;
  /** Open transcript: tool call id -> keys of its calls still waiting for a result, oldest first. */
  private unresolvedCalls: UnresolvedCalls = new Map();
  /**
   * Sessions whose automatic compaction (`auto` or `overflow`) just found nothing to remove (POLISH-069), with no
   * message of theirs since: when the daemon then cuts the step's results to the window, the failure is dropped.
   */
  private readonly autoNothingToCompact = new Set<string>();
  /**
   * Calls of `script` calls still running (MCP-050), per session and script call id, from `toolStart` and
   * `toolEnd`: kept for every session, so a transcript opened while a script runs shows what it did so far.
   * Dropped with the script's result (which lists them all) or once the session stops working.
   */
  private readonly nested = new Map<string, Map<string, NestedCallState[]>>();
  /** `delete` promises per session, while their request is pending. */
  private readonly deletes = new Map<string, Promise<void>>();
  /** Runs the daemon's browser actions in this client's window (BRW-157); null: this client has no browser. */
  private browserHost: BrowserHost | null = null;
  /** Stops a forwarded action still waiting in the window (BRW-157). */
  private browserCancel: ((requestId: string) => void) | null = null;
  /** Browser actions of the daemon this client still runs (BRW-164): cancelled in the window when the socket goes. */
  private readonly browserRunning = new Set<string>();

  constructor(opts: DaemonClientOptions) {
    if (opts.url === undefined && opts.port === undefined) throw new Error("DaemonClient needs `port` or `url`");
    this.url = opts.url ?? `ws://127.0.0.1:${opts.port}`;
    this.token = opts.token;
    this.backoff = { ...DEFAULT_BACKOFF, ...opts.backoff };
    this.createSocket = opts.createSocket ?? ((url) => new WebSocket(url) as unknown as SocketLike);
    this.now = opts.now ?? Date.now;
    this.handshakeTimeoutMs = opts.handshakeTimeoutMs ?? 10_000;
    this.protocolVersion = opts.protocolVersion ?? PROTOCOL_VERSION;
  }

  // ---- store ----

  getState = (): ClientState => this.state;

  subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private update(patch: Partial<ClientState>): void {
    this.state = { ...this.state, ...patch };
    for (const l of [...this.listeners]) l();
  }

  // ---- connection ----

  /** Starts connecting. No-op while connecting or connected. Can be called again after `stop()`. */
  start(): void {
    const { status } = this.state.connection;
    if (status === "connecting" || status === "connected" || status === "reconnecting") return;
    this.attempt = 0;
    this.connect();
  }

  /** Closes the connection and stops retrying. Pending commands fail with `connection_lost`. */
  stop(): void {
    this.clearRetry();
    this.teardown();
    this.settleCreated(() => false);
    this.update({ connection: { status: "offline", reason: "stopped" }, transcript: this.staleTranscript() });
  }

  /** Connects now instead of waiting for the retry timer ("Retry" button). Also retries after `auth_failed`. */
  reconnectNow(): void {
    const { status } = this.state.connection;
    if (status === "connecting" || status === "connected") return;
    this.connect();
  }

  private connect(): void {
    this.clearRetry();
    this.teardown();
    const gen = this.generation;
    this.attempt++;
    this.authFailed = false;
    this.update({ connection: { status: "connecting", attempt: this.attempt } });
    // A subscriber may have called stop() or reconnectNow() while being told about `connecting`.
    if (gen !== this.generation) return;

    let ws: SocketLike;
    try {
      ws = this.createSocket(this.url);
    } catch {
      this.onSocketGone(false);
      return;
    }
    this.ws = ws;
    let opened = false;
    // A daemon that accepts the socket but never sends `init` must not hold the client in `connecting`.
    this.handshakeTimer = setTimeout(() => {
      this.handshakeTimer = null;
      if (gen === this.generation) this.onSocketGone(opened);
    }, this.handshakeTimeoutMs);
    ws.addEventListener("open", () => {
      if (gen !== this.generation) return;
      opened = true;
      this.sendRaw({ t: "hello", token: this.token });
    });
    ws.addEventListener("message", (ev) => {
      if (gen !== this.generation) return;
      this.onFrame(ev.data);
    });
    ws.addEventListener("close", (ev) => {
      if (gen !== this.generation) return;
      if (ev.code === CLOSE_AUTH_FAILED) this.authFailed = true;
      this.onSocketGone(opened);
    });
    ws.addEventListener("error", () => {
      if (gen !== this.generation) return;
      // Browsers fire `close` right after; closing here covers runtimes that do not.
      this.onSocketGone(opened);
    });
  }

  /** Drops the current socket (if any) and everything tied to it. */
  private teardown(): void {
    this.generation++;
    // The daemon already counts their requests as failed: one still waiting in a tab's queue must not run (BRW-164).
    this.cancelBrowserActions();
    if (this.handshakeTimer !== null) clearTimeout(this.handshakeTimer);
    this.handshakeTimer = null;
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      try {
        ws.close(1000);
      } catch {
        // Already closed.
      }
    }
    this.streams.clear();
    this.lateStreams.clear();
    this.pendingOpens.clear();
    const pending = [...this.pending.values()];
    this.pending.clear();
    this.unacked = [];
    for (const p of pending) {
      const lost = (kind: CommandName) => new CommandError(kind, { code: "connection_lost" });
      if (p.kind === "rename" || p.kind === "permissionReply") p.settle?.reject(lost(p.kind));
      else if ("reject" in p) p.reject(lost(p.kind));
    }
  }

  private onSocketGone(opened: boolean): void {
    this.teardown();
    const transcript = this.staleTranscript();
    if (this.authFailed) {
      this.update({ connection: { status: "offline", reason: "auth_failed" }, transcript });
      return;
    }
    const { initialMs, factor, maxMs } = this.backoff;
    const delay = Math.min(maxMs, initialMs * factor ** Math.max(0, this.attempt - 1));
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.connect();
    }, delay);
    this.update({
      connection: {
        status: "reconnecting",
        attempt: this.attempt + 1,
        nextAttemptAt: this.now() + delay,
        reason: opened ? "connection_lost" : "connect_failed",
      },
      transcript,
    });
  }

  private clearRetry(): void {
    if (this.retryTimer !== null) clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }

  /** Without a link the transcript can go stale: it waits for a fresh snapshot. */
  private staleTranscript(): TranscriptState | null {
    const t = this.state.transcript;
    if (!t || t.status === "error") return t;
    if (t.status === "loading" && t.streaming === null) return t;
    return { ...t, status: "loading", streaming: null };
  }

  private sendRaw(msg: ClientMessage | (ClientMessage & { reqId: string })): boolean {
    if (!this.ws) return false;
    try {
      this.ws.send(JSON.stringify(msg));
      return true;
    } catch {
      return false;
    }
  }

  // ---- incoming ----

  private onFrame(data: unknown): void {
    let msg: ServerMessage;
    try {
      msg = JSON.parse(typeof data === "string" ? data : String(data)) as ServerMessage;
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object") return;
    switch (msg.t) {
      case "init":
        this.onInit(msg);
        return;
      case "session":
        this.onSession(msg.session);
        return;
      case "sessionDeleted":
        this.onSessionDeleted(msg.id);
        return;
      case "created": {
        const p = this.takePending(msg.reqId);
        // The daemon sends the session right after; resolve then, so the caller finds it in `sessions`.
        // If the link drops first, the next `init` decides (see onInit).
        if (p?.kind === "create" || p?.kind === "startChip") this.awaitingSession.set(msg.id, { command: p.kind, resolve: p.resolve, reject: p.reject });
        return;
      }
      case "snapshot":
        this.onSnapshot(msg.id, msg.messages, msg.waiting ?? []);
        // BRW-155: the session's dev servers as of now (none from a daemon before protocol 36).
        this.setDevServers(msg.id, Array.isArray(msg.devServers) ? msg.devServers : []);
        return;
      case "devServers":
        if (typeof msg.id === "string" && Array.isArray(msg.servers)) this.setDevServers(msg.id, msg.servers);
        return;
      case "waiting":
        this.onWaiting(msg.id, msg.messages);
        if (msg.removed?.role === "user") this.update({ waitingRemoval: { sessionId: msg.id, message: msg.removed, waiting: msg.messages, seq: (this.state.waitingRemoval?.seq ?? 0) + 1 } });
        return;
      case "streamStart":
        this.lateStreams.delete(msg.id);
        this.streams.set(msg.id, { text: "", thinking: "" });
        this.syncStreaming(msg.id);
        return;
      case "delta": {
        const s = this.streams.get(msg.id);
        // A stream that began before this connection: its start is unknown, so no partial text.
        if (!s || this.lateStreams.has(msg.id)) return;
        this.streams.set(
          msg.id,
          msg.kind === "text" ? { ...s, text: s.text + msg.delta } : { ...s, thinking: s.thinking + msg.delta },
        );
        this.syncStreaming(msg.id);
        return;
      }
      case "toolCallProgress": {
        const { t: _t, id: _id, ...progress } = msg;
        // Each update is whole (tool, size so far, file), so a reply that began before this connection gets its row
        // too (codex round 1); its text stays unknown: `delta`s of it are still dropped.
        let s = this.streams.get(msg.id);
        if (!s) {
          if (progress.done) return;
          s = { text: "", thinking: "" };
          this.lateStreams.add(msg.id);
        }
        // A whole call keeps its row (`done`) until the reply's message brings its card: the reply may still write
        // another call (codex round 2).
        const calls = [...(s.toolCalls ?? [])];
        const at = calls.findIndex((c) => c.index === progress.index);
        if (at >= 0) calls[at] = progress;
        else if (progress.done) return;
        else calls.push(progress);
        this.streams.set(msg.id, { ...s, toolCalls: calls });
        this.syncStreaming(msg.id);
        return;
      }
      case "message":
        this.autoNothingToCompact.delete(msg.id);
        this.onChatMessage(msg.id, msg.message);
        return;
      case "toolStart":
        // The assistant `message` with the call always comes first, and the call is `running` from then on.
        // A call a `script` makes (`parentToolCallId`, MCP-050) is nested in the script's call.
        if (msg.parentToolCallId !== undefined) {
          this.onNestedCall(msg.id, msg.parentToolCallId, { id: msg.toolCallId, name: msg.name, args: argsText(msg.args), status: "running", ...(msg.mcp ? { mcp: msg.mcp } : {}) });
        } else if (msg.mcp) this.onDirectMcpStart(msg.id, msg.toolCallId, msg.mcp);
        return;
      case "toolEnd":
        this.onNestedCall(msg.id, msg.parentToolCallId, {
          id: msg.toolCallId,
          name: msg.name,
          status: msg.ok ? "done" : "error",
          ...(msg.error !== undefined ? { error: msg.error } : {}),
          ...(msg.mcp ? { mcp: msg.mcp } : {}),
          ...(msg.result !== undefined ? { result: msg.result } : {}),
          ...(msg.resultBytes !== undefined ? { resultBytes: msg.resultBytes } : {}),
        });
        return;
      case "error": {
        const { t: _t, reqId, ...error } = msg;
        this.onError(reqId, error);
        return;
      }
      case "models":
        this.onModels(msg);
        return;
      case "branchStatus": {
        const p = this.takePending(msg.reqId);
        if (p?.kind === "branchStatus") p.resolve(msg.status, msg.set);
        return;
      }
      case "merged": {
        const p = this.takePending(msg.reqId);
        if (p?.kind === "merge") p.resolve({ branch: msg.branch, into: msg.into, commit: msg.commit, upToDate: msg.upToDate });
        return;
      }
      case "gitInitialized": {
        const p = this.takePending(msg.reqId);
        if (p?.kind === "gitInit") p.resolve({ cwd: msg.cwd, commit: msg.commit });
        return;
      }
      case "changes": {
        const p = this.takePending(msg.reqId);
        if (p?.kind === "changes" || p?.kind === "changes.revert") p.resolve(msg.changes);
        return;
      }
      case "fileDiff": {
        const p = this.takePending(msg.reqId);
        if (p?.kind === "changes.diff") p.resolve(msg.diff);
        return;
      }
      case "committed": {
        const p = this.takePending(msg.reqId);
        if (p?.kind === "changes.commit") p.resolve({ commit: msg.commit, changes: msg.changes });
        return;
      }
      case "commitMessage": {
        const p = this.takePending(msg.reqId);
        if (p?.kind === "changes.suggestMessage") p.resolve(msg.message);
        return;
      }
      case "connections": {
        // `models` is about the default connection: its address follows a new default or an edited URL.
        const def = msg.connections.find((c) => c.id === msg.defaultConnectionId);
        this.update({
          connections: { loaded: true, list: msg.connections, defaultConnectionId: msg.defaultConnectionId },
          connectionModels: this.knownModels(msg.connections),
          ...(def && def.url !== this.state.models.llmUrl ? { models: { ...this.state.models, llmUrl: def.url } } : {}),
        });
        if (msg.reqId === undefined) return;
        const p = this.takePending(msg.reqId);
        if (p?.kind === "connections.list") p.resolve(msg.connections);
        return;
      }
      case "connectionSaved": {
        // Every client also gets `connections` with the new list (it comes first).
        const p = this.takePending(msg.reqId);
        if (p?.kind === "connections.add" || p?.kind === "connections.update") p.resolve(msg.connection);
        return;
      }
      case "connectionRemoved": {
        const p = this.takePending(msg.reqId);
        if (p?.kind === "connections.remove") p.resolve();
        return;
      }
      case "connectionTest": {
        const p = this.takePending(msg.reqId);
        if (p?.kind === "connections.test") p.resolve(msg.result);
        return;
      }
      case "permissionRules": {
        this.update({ permissionRules: msg.rules });
        if (msg.reqId === undefined) return;
        const p = this.takePending(msg.reqId);
        if (p && p.kind.startsWith("permissions.") && "resolve" in p) (p.resolve as (r: PermissionRulesState) => void)(msg.rules);
        return;
      }
      case "permissionResolved":
        // The session's own `session` event clears its `permissionRequest`.
        for (const [reqId, p] of this.pending) {
          if (p.kind !== "permissionReply" || p.requestId !== msg.requestId || !p.settle) continue;
          p.settle.resolve(msg.outcome);
          p.settle = null;
          this.trackUnacked(reqId);
        }
        return;
      case "permissionModeSet": {
        const p = this.takePending(msg.reqId);
        if (p?.kind === "setPermissionMode") p.resolve();
        return;
      }
      case "compactAtSet": {
        const p = this.takePending(msg.reqId);
        if (p?.kind === "setCompactAt") p.resolve(msg.percent);
        return;
      }
      case "mcpOffSet": {
        const p = this.takePending(msg.reqId);
        if (p?.kind === "setMcpOff") p.resolve(msg.off);
        return;
      }
      case "roleSet": {
        const p = this.takePending(msg.reqId);
        if (p?.kind === "setRole") p.resolve({ role: msg.role, pending: msg.pending });
        return;
      }
      case "modelSet": {
        const p = this.takePending(msg.reqId);
        if (p?.kind === "setModel") p.resolve({ model: msg.model, pending: msg.pending });
        return;
      }
      case "permissionRequest":
        // The same request arrives on the session (`SessionMeta.permissionRequest`), which is what the UI reads.
        return;
      case "questionRequest":
        // Likewise on the session (`SessionMeta.questionRequest`, CHAT-097).
        return;
      case "roleSwitchRequest":
        // Likewise on the session (`SessionMeta.roleSwitchRequest`, ROLE-197).
        return;
      case "roleSwitchResolved":
        // The session's own `session` event clears its `roleSwitchRequest`. Another client may have answered first with
        // the other answer: that reply is not ours and ours then gets `role_switch_request_gone` by its reqId.
        for (const [reqId, p] of [...this.pending]) {
          if (p.kind !== "roleSwitchReply" || p.requestId !== msg.requestId) continue;
          if (msg.outcome !== "aborted" && msg.outcome !== p.decision) continue;
          this.pending.delete(reqId);
          if (msg.outcome === "aborted") p.reject(new CommandError("roleSwitchReply", { code: "role_switch_request_gone", params: { id: msg.id, requestId: msg.requestId } }));
          // A yes taken but not applied: the role became unavailable meanwhile (ROLE-199).
          else if (msg.unavailable) p.reject(new CommandError("roleSwitchReply", { code: "role_unavailable", params: { ...msg.unavailable } }));
          else p.resolve();
        }
        return;
      case "plan":
        // Likewise on the session (`SessionMeta.plan`, CHAT-098).
        return;
      case "browserCancel":
        if (typeof msg.requestId === "string") {
          this.browserRunning.delete(msg.requestId);
          this.browserCancel?.(msg.requestId);
        }
        return;
      case "browserAction":
        if (typeof msg.requestId === "string" && msg.request && typeof msg.request === "object") this.runBrowserAction(msg.id, msg.requestId, msg.request);
        return;
      case "designShow":
        // DES-144: the GUI opens its preview of the file; `seq` tells a new ask from the last one.
        if (typeof msg.id === "string" && typeof msg.path === "string") {
          this.update({ designShow: { sessionId: msg.id, path: msg.path, seq: (this.state.designShow?.seq ?? 0) + 1 } });
        }
        return;
      case "canvasShow":
        // CNV-171: the GUI opens «Холст» on the canvas; `seq` tells a new ask from the last one.
        if (typeof msg.id === "string" && typeof msg.path === "string") {
          this.update({ canvasShow: { sessionId: msg.id, path: msg.path, seq: (this.state.canvasShow?.seq ?? 0) + 1 } });
        }
        return;
      case "chipProposalReplied": {
        const p = this.takePending(msg.reqId);
        if (p?.kind === "chipProposalReply") p.resolve(msg.proposal);
        return;
      }
      case "questionResolved":
        // The session's own `session` event clears its `questionRequest`. Another client may have answered first
        // with another answer: that reply is not ours and ours then gets `question_request_gone` by its reqId.
        for (const [reqId, p] of [...this.pending]) {
          if (p.kind !== "questionReply" || p.requestId !== msg.requestId) continue;
          // The parent session answered a chip's question (TALK-121): never this client's reply, even with the same text.
          if (msg.outcome === "answered" && (msg.by === "parent" || JSON.stringify(msg.answer) !== JSON.stringify(p.answer))) continue;
          this.pending.delete(reqId);
          if (msg.outcome === "answered") p.resolve();
          else p.reject(new CommandError("questionReply", { code: "question_request_gone", params: { id: msg.id, requestId: msg.requestId } }));
        }
        return;
      case "profiles": {
        this.update({ profiles: { loaded: true, list: msg.profiles } });
        if (msg.reqId === undefined) return;
        const p = this.takePending(msg.reqId);
        if (p?.kind === "profiles.list") p.resolve(msg.profiles);
        return;
      }
      case "profile": {
        // A change also comes to every client as `profiles` (first).
        const p = this.takePending(msg.reqId);
        if (p?.kind === "profiles.get" || p?.kind === "profiles.set" || p?.kind === "profiles.reset") {
          p.resolve({ connectionId: msg.connectionId, modelId: msg.modelId, profile: msg.profile, ...(msg.defaults ? { defaults: msg.defaults } : {}) });
        }
        return;
      }
      case "connectionModels": {
        const { t: _t, reqId, ...models } = msg;
        // Models of a connection removed meanwhile are not kept.
        if (!this.state.connections.loaded || this.state.connections.list.some((c) => c.id === models.id)) {
          this.update({ connectionModels: { ...this.state.connectionModels, [models.id]: models } });
        }
        if (reqId === undefined) return;
        const p = this.takePending(reqId);
        if (p?.kind === "connections.models") p.resolve(models);
        return;
      }
      case "discovery": {
        this.update({ discovery: { loaded: true, servers: msg.servers, hints: msg.hints } });
        if (msg.reqId === undefined) return;
        const p = this.takePending(msg.reqId);
        if (p?.kind === "discovery.scan") p.resolve({ servers: msg.servers, hints: msg.hints });
        return;
      }
      case "lanScan": {
        const { t: _t, ...lanScan } = msg;
        this.update({ lanScan });
        return;
      }
      case "modelLoaded": {
        const p = this.takePending(msg.reqId);
        if (p?.kind === "models.load") p.resolve(msg.contextLength === undefined ? { instanceId: msg.instanceId } : { instanceId: msg.instanceId, contextLength: msg.contextLength });
        return;
      }
      case "modelLoad": {
        const key = modelLoadKey(msg.connectionId, msg.modelId);
        const next = { ...this.state.modelLoads };
        if (msg.status === "done") delete next[key];
        else
          next[key] = {
            connectionId: msg.connectionId,
            modelId: msg.modelId,
            status: msg.status,
            ...(msg.error ? { error: msg.error } : {}),
            // CONN-140 (protocol 32): when it started, and whether it lasts until a reply's first output.
            ...(typeof msg.since === "number" ? { since: msg.since } : {}),
            ...(msg.untilReply === true ? { untilReply: true } : {}),
          };
        this.update({ modelLoads: next });
        return;
      }
      case "modelUnloaded": {
        const p = this.takePending(msg.reqId);
        if (p?.kind === "models.unload") p.resolve(msg.instanceIds);
        return;
      }
      case "mcpServers": {
        const list: McpServerList = { servers: msg.servers };
        if (msg.project !== undefined) list.project = msg.project;
        if (msg.root !== undefined) list.root = msg.root;
        if (msg.configRoot !== undefined) list.configRoot = msg.configRoot;
        if (msg.projectError) list.projectError = msg.projectError;
        // The global list: a broadcast, or the answer to a list without a folder.
        if (msg.reqId === undefined || msg.root === undefined) {
          this.update({ mcp: { ...this.state.mcp, loaded: true, servers: msg.servers.filter((x) => x.scope === "global") } });
        }
        if (msg.reqId === undefined) return;
        const p = this.takePending(msg.reqId);
        if (p?.kind === "mcp.list" || p?.kind === "mcp.approveProject" || p?.kind === "mcp.revokeProject") p.resolve(list);
        return;
      }
      case "mcpServerSaved": {
        const p = this.takePending(msg.reqId);
        if (p?.kind === "mcp.add" || p?.kind === "mcp.update") p.resolve(msg.server);
        return;
      }
      case "mcpJson": {
        const p = this.takePending(msg.reqId);
        if (p?.kind === "mcp.json") p.resolve({ text: msg.text, version: msg.version, connectors: msg.connectors });
        return;
      }
      case "mcpJsonSaved": {
        const p = this.takePending(msg.reqId);
        if (p?.kind === "mcp.saveJson") p.resolve({ added: msg.added, changed: msg.changed, removed: msg.removed });
        return;
      }
      case "mcpServerRemoved": {
        const p = this.takePending(msg.reqId);
        if (p?.kind === "mcp.remove") p.resolve();
        return;
      }
      case "mcpServer": {
        const p = this.takePending(msg.reqId);
        if (p?.kind === "mcp.restart" || p?.kind === "mcp.logout") p.resolve(msg.server);
        return;
      }
      case "mcpTools": {
        const p = this.takePending(msg.reqId);
        if (p?.kind === "mcp.tools") p.resolve({ name: msg.name, scope: msg.scope, ...(msg.root !== undefined ? { root: msg.root } : {}), tools: msg.tools });
        return;
      }
      case "turnStats":
        this.onTurnStats(msg.id, msg.timestamp, msg.stats);
        return;
      case "turnChanges":
        this.onTurnChanges(msg.id, msg.timestamp, msg.changes);
        return;
      case "contextUsage":
        this.onContextUsage(msg.id, msg.context);
        return;
      case "toolResultTruncated":
        this.dropNothingToCompact(msg.id);
        this.onResultTruncated(msg.id, msg.toolCallId, msg.resultIndex, msg.truncation);
        return;
      case "compactionStart": {
        this.autoNothingToCompact.delete(msg.id);
        if (!Object.hasOwn(this.state.compaction.failed, msg.id)) return;
        const { [msg.id]: _gone, ...failed } = this.state.compaction.failed;
        this.update({ compaction: { ...this.state.compaction, failed } });
        return;
      }
      case "compactionEnd":
        if (msg.error) {
          const entry: CompactionFailure = { trigger: msg.trigger, method: msg.method, error: msg.error, ...(msg.fallback ? { fallback: msg.fallback } : {}), at: this.now() };
          this.update({ compaction: { ...this.state.compaction, failed: { ...this.state.compaction.failed, [msg.id]: entry } } });
          if (msg.trigger !== "manual" && nothingRemoved(msg.error)) this.autoNothingToCompact.add(msg.id);
        }
        return;
      case "compacted": {
        const p = this.takePending(msg.reqId);
        if (p?.kind === "compact") p.resolve(msg.compaction);
        return;
      }
      case "compactionSettings": {
        const settings = withMethod(msg.settings);
        this.update({ compaction: { ...this.state.compaction, settings } });
        if (msg.reqId === undefined) return;
        const p = this.takePending(msg.reqId);
        if (p?.kind === "compaction.settings") p.resolve(settings);
        return;
      }
      case "memorySettings": {
        const memory: MemoryState = { settings: msg.settings, index: msg.index ?? this.state.memory.index };
        this.update({ memory });
        if (msg.reqId === undefined) return;
        const p = this.takePending(msg.reqId);
        if (p?.kind === "memory.settings" || p?.kind === "memory.reindex") p.resolve(memory);
        return;
      }
      case "canvasList": {
        const p = this.takePending(msg.reqId);
        if (p?.kind === "canvas.list") p.resolve(msg.canvases);
        return;
      }
      case "canvas": {
        const p = this.takePending(msg.reqId);
        if (p?.kind === "canvas.read" || p?.kind === "canvas.update") p.resolve({ path: msg.path, rev: msg.rev, doc: msg.doc });
        return;
      }
      case "canvasChanged":
        // CNV-169: a canvas was written; the «Холст» showing it takes the new canvas.
        if (typeof msg.id === "string" && typeof msg.path === "string" && typeof msg.rev === "string" && msg.doc) {
          this.update({ canvasChange: { sessionId: msg.id, path: msg.path, rev: msg.rev, doc: msg.doc, seq: (this.state.canvasChange?.seq ?? 0) + 1 } });
        }
        return;
      case "memoryFile": {
        const p = this.takePending(msg.reqId);
        if (p?.kind === "memory.file") p.resolve(msg.memory);
        return;
      }
      case "image": {
        const p = this.takePending(msg.reqId);
        if (p?.kind === "image.read") p.resolve({ name: msg.name, mimeType: msg.mimeType, data: msg.data });
        return;
      }
      case "waitingRemoved": {
        const p = this.takePending(msg.reqId);
        if (p?.kind === "waiting.remove") p.resolve({ text: msg.text, images: msg.images ?? [], ...(msg.saveFailed === true ? { saveFailed: true as const } : {}) });
        return;
      }
      case "openRouterKey": {
        this.update({ compaction: { ...this.state.compaction, openRouterKey: msg.hasKey } });
        if (msg.reqId === undefined) return;
        const p = this.takePending(msg.reqId);
        if (p?.kind === "openrouter.key" || p?.kind === "openrouter.key.set" || p?.kind === "openrouter.key.delete") p.resolve(msg.hasKey);
        return;
      }
      case "webSettings": {
        this.update({ web: { settings: msg.settings } });
        if (msg.reqId === undefined) return;
        const p = this.takePending(msg.reqId);
        if (p?.kind === "web.settings") p.resolve(msg.settings);
        return;
      }
      case "toolGroupsSettings": {
        this.update({ toolGroups: { settings: msg.settings } });
        if (msg.reqId === undefined) return;
        const p = this.takePending(msg.reqId);
        if (p?.kind === "toolGroups.settings") p.resolve(msg.settings);
        return;
      }
      case "imageGenSettings": {
        this.update({ imageGen: { ...this.state.imageGen, settings: msg.settings } });
        if (msg.reqId === undefined) return;
        const p = this.takePending(msg.reqId);
        if (p?.kind === "imageGen.settings") p.resolve(msg.settings);
        return;
      }
      case "imageServers": {
        // A snapshot begun before the one shown (they end in any order) does not replace it; its command still resolves.
        const shown = this.state.imageGen.servers?.seq;
        if (shown === undefined || msg.state.seq === undefined || msg.state.seq >= shown) this.update({ imageGen: { ...this.state.imageGen, servers: msg.state } });
        if (msg.reqId === undefined) return;
        const p = this.takePending(msg.reqId);
        if (p?.kind === "imageServers.list" || p?.kind === "imageServers.start" || p?.kind === "imageServers.stop") p.resolve(msg.state);
        return;
      }
      case "webTest": {
        const p = this.takePending(msg.reqId);
        if (p?.kind === "web.test") p.resolve({ ok: msg.ok, ...(msg.results !== undefined ? { results: msg.results } : {}), ...(msg.error ? { error: msg.error } : {}) });
        return;
      }
      case "openRouterKeyTest": {
        const p = this.takePending(msg.reqId);
        if (p?.kind === "openrouter.key.test") p.resolve({ ok: msg.ok, ...(msg.error ? { error: msg.error } : {}) });
        return;
      }
      case "mcpSettings": {
        this.update({ mcp: { ...this.state.mcp, settings: msg.settings } });
        if (msg.reqId === undefined) return;
        const p = this.takePending(msg.reqId);
        if (p?.kind === "mcp.settings") p.resolve(msg.settings);
        return;
      }
      case "mcpLogin": {
        const p = this.takePending(msg.reqId);
        if (p?.kind !== "mcp.login") return;
        // A result that came first (it cannot, the browser needs the URL) is not overwritten.
        if (!this.state.mcp.logins[msg.loginId]) {
          const entry: McpLoginEntry = { loginId: msg.loginId, name: msg.name, scope: msg.scope, project: null, status: "pending" };
          this.update({ mcp: { ...this.state.mcp, logins: { ...this.state.mcp.logins, [msg.loginId]: entry } } });
        }
        p.resolve({ loginId: msg.loginId, name: msg.name, scope: msg.scope, url: msg.url });
        return;
      }
      case "mcpLoginCancel": {
        const p = this.takePending(msg.reqId);
        if (p?.kind === "mcp.cancelLogin") p.resolve(msg.cancelled);
        return;
      }
      case "mcpLoginResult": {
        const entry: McpLoginEntry = { loginId: msg.loginId, name: msg.name, scope: msg.scope, project: msg.project, status: msg.ok ? "done" : "failed" };
        if (msg.error) entry.error = msg.error;
        this.update({ mcp: { ...this.state.mcp, logins: { ...this.state.mcp.logins, [msg.loginId]: entry } } });
        return;
      }
      case "connectors": {
        this.update({ connectors: { loaded: true, list: msg.connectors } });
        if (msg.reqId === undefined) return;
        const p = this.takePending(msg.reqId);
        if (p?.kind === "connectors.list") p.resolve(msg.connectors);
        return;
      }
      case "connectorLogin": {
        const p = this.takePending(msg.reqId);
        if (p?.kind !== "connectors.connect") return;
        if (!this.state.mcp.logins[msg.loginId]) {
          const entry: McpLoginEntry = { loginId: msg.loginId, name: msg.id, scope: "global", project: null, status: "pending" };
          this.update({ mcp: { ...this.state.mcp, logins: { ...this.state.mcp.logins, [msg.loginId]: entry } } });
        }
        p.resolve({ id: msg.id, loginId: msg.loginId, url: msg.url, ...(msg.device ? { device: { userCode: msg.device.userCode, verificationUri: msg.device.verificationUri, expiresAt: msg.device.expiresAt } } : {}) });
        return;
      }
      case "connector": {
        const p = this.takePending(msg.reqId);
        if (p?.kind === "connectors.setToken" || p?.kind === "connectors.disconnect") p.resolve(msg.connector);
        return;
      }
      case "mcpStatus": {
        const key = mcpStatusKey(msg.name, msg.scope, msg.root);
        this.update({ mcp: { ...this.state.mcp, status: { ...this.state.mcp.status, [key]: { name: msg.name, scope: msg.scope, root: msg.root, state: msg.state } } } });
        return;
      }
      default:
        // Message types from newer daemons are ignored until supported.
        return;
    }
  }

  private onInit(msg: Extract<ServerMessage, { t: "init" }>): void {
    if (this.handshakeTimer !== null) clearTimeout(this.handshakeTimer);
    // Calls of scripts seen before the link dropped: their ends (and whole scripts) may have been missed, and
    // a model may reuse a script's call id; the scripts' results list them.
    this.nested.clear();
    this.handshakeTimer = null;
    this.attempt = 0;
    this.update({
      connection: { status: "connected" },
      protocol: compareProtocol(msg.protocolVersion, this.protocolVersion),
      sessions: msg.sessions,
      models: { loaded: true, models: msg.models, defaultModel: msg.defaultModel, llmUrl: msg.llmUrl, llmOnline: msg.llmOnline },
      // A daemon from before M4 sends no connections.
      connections: Array.isArray(msg.connections)
        ? { loaded: true, list: msg.connections, defaultConnectionId: msg.defaultConnectionId ?? null }
        : { loaded: false, list: [], defaultConnectionId: null },
      permissionRules: msg.permissionRules ?? null,
      // A daemon from before CONN-036 sends no profiles.
      profiles: Array.isArray(msg.profiles) ? { loaded: true, list: msg.profiles } : { loaded: false, list: [] },
      // The daemon sends each connection's models again after `init`; until then the old ones stay.
      connectionModels: Array.isArray(msg.connections) ? this.knownModels(msg.connections) : {},
      // Loads on a pick (CONN-120): what the daemon has now; a daemon before protocol 21 has none.
      modelLoads: Object.fromEntries((Array.isArray(msg.modelLoads) ? msg.modelLoads : []).map((l) => [modelLoadKey(l.connectionId, l.modelId), l])),
      // What was known before the link dropped says nothing now (the daemon may even be one without MCP):
      // the global list is asked again below.
      mcp: { loaded: false, servers: [], status: {}, settings: null, logins: {} },
      // A daemon that has looked on the local network sends what it found again after `init` (CONN-252).
      lanScan: null,
      // Connectors may have changed while the link was down (LINK-104): asked again below when the daemon has them.
      connectors: { loaded: false, list: [] },
      // A daemon from before M6 sends no compaction settings.
      // A daemon from before COMPACT-058 says nothing of an OpenRouter key.
      compaction: { settings: msg.compactionSettings ? withMethod(msg.compactionSettings) : null, failed: {}, openRouterKey: typeof msg.openRouterKey === "boolean" ? msg.openRouterKey : null },
      // A daemon before protocol 27 (or one without the chat index) sends no memory settings; the index's state comes
      // with `memorySettings()`.
      memory: { settings: msg.memorySettings ?? null, index: null },
      // A daemon before protocol 30 has no web tools.
      web: { settings: msg.webSettings ?? null },
      // A daemon before protocol 39 gives every tool at once (TOOL-173).
      toolGroups: { settings: msg.toolGroupsSettings ?? null },
      // A daemon before protocol 50 has no image servers in the settings (IMG-203); the servers are asked for on demand.
      imageGen: { settings: msg.imageGenSettings ?? null, servers: null },
      // A daemon before protocol 46 has no roles (ROLE-186).
      roles: msg.roles ?? null,
      // Dev servers come again with each session's events and snapshot (BRW-155); a restarted daemon has none.
      devServers: {},
    });
    // The global MCP servers (a daemon from before M5 refuses: the list stays not loaded).
    this.listMcpServers().catch(() => {});
    if (supportsConnectors(this.state.protocol)) this.listConnectors().catch(() => {});
    // `created` arrived but the link dropped before the session did: it counts only if the daemon still has it.
    const known = new Set(msg.sessions.map((s) => s.id));
    this.settleCreated((id) => known.has(id));
    // This window runs the agent's browser actions (BRW-157): said before the open session is opened again, so the
    // daemon sends that session's actions here.
    if (this.browserHost && supportsBrowser(this.state.protocol)) this.sendRaw({ t: "browser.host", on: true });
    // Restore the open session: its transcript may have moved on while the link was down.
    const t = this.state.transcript;
    // No caller awaits this one: a failure shows in the transcript (`status: "error"`).
    if (t) this.sendOpen(t.sessionId).catch(() => {});
  }

  /**
   * `connectionModels` without the connections that are gone, and without those now on another server or
   * type (the id stays across edits): the old server's models and instances say nothing about the new one.
   */
  private knownModels(list: readonly ConnectionInfo[]): Record<string, ConnectionModels> {
    const before = this.state.connections.loaded ? this.state.connections.list : null;
    const out: Record<string, ConnectionModels> = {};
    for (const c of list) {
      const m = this.state.connectionModels[c.id];
      const old = before?.find((x) => x.id === c.id);
      if (m && (!before || (old && old.url === c.url && old.type === c.type))) out[c.id] = m;
    }
    return out;
  }

  private onModels(msg: Extract<ServerMessage, { t: "models" }>): void {
    this.update({
      models: { ...this.state.models, loaded: true, models: msg.models, defaultModel: msg.defaultModel, llmOnline: msg.llmOnline },
    });
    for (const [reqId, p] of [...this.pending]) {
      if (p.kind !== "refreshModels") continue;
      this.pending.delete(reqId);
      p.resolve();
    }
  }

  private onSession(session: SessionMeta): void {
    const sessions = this.state.sessions;
    const i = sessions.findIndex((s) => s.id === session.id);
    const next = i < 0 ? [...sessions, session] : sessions.map((s, j) => (j === i ? session : s));
    this.update({ sessions: next });
    for (const [reqId, p] of [...this.pending]) {
      if (p.kind === "rename" && p.settle && p.sessionId === session.id && p.title === session.title) {
        const { resolve } = p.settle;
        p.settle = null;
        this.trackUnacked(reqId);
        resolve();
      }
    }
    const created = this.awaitingSession.get(session.id);
    if (created) {
      this.awaitingSession.delete(session.id);
      created.resolve(session.id);
    }
    if (!BUSY_STATUSES.includes(session.status)) this.nested.delete(session.id);
    const t = this.state.transcript;
    if (t?.sessionId === session.id && t.status === "ready") {
      const toolCalls = settleToolCalls(t.toolCalls, session.status);
      if (toolCalls !== t.toolCalls) this.update({ transcript: { ...t, toolCalls } });
    }
  }

  /** How full a session's context is (PANEL-090): its `SessionMeta.context` from now on. */
  private onContextUsage(id: string, context: ContextUsage): void {
    const sessions = this.state.sessions;
    const i = sessions.findIndex((s) => s.id === id);
    if (i < 0) return;
    this.update({ sessions: sessions.map((s, j) => (j === i ? { ...s, context } : s)) });
  }

  /** Resolves the `create` calls whose session `exists`, rejects the rest with `connection_lost`. */
  private settleCreated(exists: (id: string) => boolean): void {
    const waiting = [...this.awaitingSession];
    this.awaitingSession.clear();
    for (const [id, w] of waiting) {
      if (exists(id)) w.resolve(id);
      else w.reject(new CommandError(w.command, { code: "connection_lost" }));
    }
  }

  private onSessionDeleted(id: string): void {
    this.streams.delete(id);
    this.lateStreams.delete(id);
    this.nested.delete(id);
    for (const [reqId, p] of [...this.pending]) {
      if (p.kind === "delete" && p.sessionId === id) {
        this.pending.delete(reqId);
        p.resolve();
      }
    }
    const patch: Partial<ClientState> = { sessions: this.state.sessions.filter((s) => s.id !== id) };
    if (this.state.transcript?.sessionId === id) patch.transcript = null;
    if (id in this.state.devServers) {
      const { [id]: _gone, ...rest } = this.state.devServers;
      patch.devServers = rest;
    }
    this.update(patch);
  }

  /** The dev servers of session `id` (BRW-155); an empty list drops the session's entry. */
  private setDevServers(id: string, servers: readonly DevServerInfo[]): void {
    const { [id]: _old, ...rest } = this.state.devServers;
    if (servers.length === 0 && !(id in this.state.devServers)) return;
    this.update({ devServers: servers.length > 0 ? { ...rest, [id]: servers } : rest });
  }

  private onSnapshot(id: string, messages: ChatMessage[], waiting: ChatMessage[]): void {
    const queue = this.pendingOpens.get(id);
    const reqId = queue?.shift();
    if (queue && queue.length === 0) this.pendingOpens.delete(id);
    if (reqId !== undefined) {
      const p = this.takePending(reqId);
      if (p?.kind === "open") p.resolve();
    }
    const t = this.state.transcript;
    if (!t || t.sessionId !== id) return;
    const toolCalls: Record<string, ToolCallState> = {};
    this.unresolvedCalls = new Map();
    // A script with a result in the history is over: what is kept live belongs to a script still running
    // (a model may reuse call ids, so it is not merged into older results).
    const live = this.nested.get(id);
    messages.forEach((m, i) => foldToolMessage(toolCalls, this.unresolvedCalls, m, i));
    // Scripts still running: what they did so far.
    for (const [parentId, calls] of live ?? []) {
      const key = this.unresolvedCalls.get(parentId)?.[0];
      const call = key === undefined ? undefined : toolCalls[key];
      if (key !== undefined && call) toolCalls[key] = { ...call, calls };
    }
    const status = this.state.sessions.find((s) => s.id === id)?.status;
    this.update({
      transcript: {
        sessionId: id,
        status: "ready",
        messages,
        waiting,
        streaming: this.streams.get(id) ?? null,
        toolCalls: status ? settleToolCalls(toolCalls, status) : toolCalls,
      },
    });
  }

  private onChatMessage(id: string, message: ChatMessage): void {
    if (message.role === "assistant") {
      this.streams.delete(id);
      this.lateStreams.delete(id);
    }
    const live = this.nested.get(id);
    const liveCalls = message.role === "toolResult" ? live?.get(message.toolCallId) : undefined;
    if (message.role === "toolResult") live?.delete(message.toolCallId);
    const t = this.state.transcript;
    if (!t || t.sessionId !== id) return;
    if (t.status !== "ready") {
      // The pending snapshot already holds this message.
      if (message.role === "assistant") this.update({ transcript: { ...t, streaming: null } });
      return;
    }
    // A waiting message the agent took (POLISH-121): in its place now, not twice. The `waiting` event follows.
    const waiting = message.role === "user" ? withoutWaiting(t.waiting, message) : t.waiting;
    this.update({
      transcript: {
        ...t,
        ...(waiting !== t.waiting ? { waiting } : {}),
        messages: [...t.messages, message],
        streaming: this.streams.get(id) ?? null,
        toolCalls: foldToolMessage({ ...t.toolCalls }, this.unresolvedCalls, message, t.messages.length, liveCalls && message.role === "toolResult" ? new Map([[message.toolCallId, liveCalls]]) : undefined),
      },
    });
  }

  /** The waiting messages of session `id` (POLISH-121): the whole list from now on. */
  private onWaiting(id: string, messages: ChatMessage[]): void {
    const t = this.state.transcript;
    if (!t || t.sessionId !== id) return;
    // While loading, the snapshot still to come is newer; kept anyway, it replaces this.
    this.update({ transcript: { ...t, waiting: messages } });
  }

  /**
   * A turn of the open transcript ended `done` (POLISH-083): its stats go on its last reply, the assistant
   * message with `timestamp` (the latest such). A snapshot still pending was taken after it, so holds them.
   */
  private onTurnStats(id: string, timestamp: number, stats: TurnStats): void {
    const t = this.state.transcript;
    if (!t || t.sessionId !== id || t.status !== "ready") return;
    const at = t.messages.findLastIndex((m) => m.role === "assistant" && m.timestamp === timestamp);
    const found = at >= 0 ? t.messages[at] : undefined;
    if (!found || found.role !== "assistant") return;
    const messages = t.messages.slice();
    messages[at] = { ...found, turnStats: stats };
    this.update({ transcript: { ...t, messages } });
  }

  /**
   * A turn of the open transcript changed files (CHAT-101): they go on its last reply, the assistant message with
   * `timestamp` (the latest such). A snapshot still pending was taken after it, so holds them.
   */
  private onTurnChanges(id: string, timestamp: number, changes: TurnChanges): void {
    const t = this.state.transcript;
    if (!t || t.sessionId !== id || t.status !== "ready") return;
    const at = t.messages.findLastIndex((m) => m.role === "assistant" && m.timestamp === timestamp);
    const found = at >= 0 ? t.messages[at] : undefined;
    if (!found || found.role !== "assistant") return;
    const messages = t.messages.slice();
    messages[at] = { ...found, turnChanges: changes };
    this.update({ transcript: { ...t, messages } });
  }

  /**
   * A result of the open transcript goes to the model cut from now on (COMPACT-063): its message and its call
   * say so. The result is the `resultIndex`-th `toolResult` message (call ids may repeat); its call is the one
   * `foldToolMessage` paired it with (`resultIndex` of the call).
   */
  private onResultTruncated(id: string, toolCallId: string, resultIndex: number, truncation: ToolResultTruncation): void {
    const t = this.state.transcript;
    // A snapshot still pending was taken after the cut, or comes with it.
    if (!t || t.sessionId !== id || t.status !== "ready") return;
    let seen = -1;
    const at = t.messages.findIndex((m) => m.role === "toolResult" && ++seen === resultIndex);
    const found = at >= 0 ? t.messages[at] : undefined;
    if (!found || found.role !== "toolResult" || found.toolCallId !== toolCallId) return;
    const messages = t.messages.slice();
    messages[at] = { ...found, truncated: truncation };
    const call = Object.values(t.toolCalls).find((c) => c.resultIndex === at);
    const toolCalls = call ? { ...t.toolCalls, [call.key]: { ...call, truncated: truncation } } : t.toolCalls;
    this.update({ transcript: { ...t, messages, toolCalls } });
  }

  /**
   * The step's results were cut to the model's window (COMPACT-063) right after an automatic compaction of the
   * same step (`auto` or `overflow`) found nothing to remove: «nothing to compact» would say the context was left as it was, while
   * the cut results carry their own marks. The failure line goes (POLISH-069); a Jev fallback's reason stays.
   */
  private dropNothingToCompact(id: string): void {
    if (!this.autoNothingToCompact.delete(id) || !Object.hasOwn(this.state.compaction.failed, id)) return;
    const { [id]: gone, ...failed } = this.state.compaction.failed;
    // Why Jev was not used (no key, say) still asks for something: that part stays (POLISH-070, codex round 2).
    const keep = gone?.fallback ? { [id]: { ...gone, onlyFallback: true as const } } : {};
    this.update({ compaction: { ...this.state.compaction, failed: { ...failed, ...keep } } });
  }

  /** A call of a running `script` started (`patch` with args) or ended: kept, and shown in the open transcript. */
  private onNestedCall(sessionId: string, parentId: string, patch: Omit<NestedCallState, "args"> & { args?: string }): void {
    let scripts = this.nested.get(sessionId);
    if (!scripts) this.nested.set(sessionId, (scripts = new Map()));
    const calls = [...(scripts.get(parentId) ?? [])];
    const at = calls.findIndex((c) => c.id === patch.id);
    if (at === -1) calls.push({ args: "", ...patch });
    else calls[at] = { ...calls[at]!, ...patch, args: patch.args ?? calls[at]!.args };
    scripts.set(parentId, calls);
    const t = this.state.transcript;
    if (!t || t.sessionId !== sessionId || t.status !== "ready") return;
    const key = this.unresolvedCalls.get(parentId)?.[0];
    const call = key === undefined ? undefined : t.toolCalls[key];
    if (key === undefined || !call || call.status !== "running") return;
    this.update({ transcript: { ...t, toolCalls: { ...t.toolCalls, [key]: { ...call, calls } } } });
  }

  /** A direct MCP call started (MCP-055): its server and tool, when its reply did not carry them (an older transcript). */
  private onDirectMcpStart(sessionId: string, toolCallId: string, mcp: McpToolRef): void {
    const t = this.state.transcript;
    if (!t || t.sessionId !== sessionId || t.status !== "ready") return;
    const key = this.unresolvedCalls.get(toolCallId)?.[0];
    const call = key === undefined ? undefined : t.toolCalls[key];
    if (key === undefined || !call || call.mcp) return;
    this.update({ transcript: { ...t, toolCalls: { ...t.toolCalls, [key]: { ...call, mcp } } } });
  }

  private syncStreaming(id: string): void {
    const t = this.state.transcript;
    if (!t || t.sessionId !== id) return;
    this.update({ transcript: { ...t, streaming: this.streams.get(id) ?? null } });
  }

  private onError(reqId: string | undefined, error: ClientError): void {
    if (error.code === "auth_failed") {
      // The daemon closes the socket next; the connection state says why.
      this.authFailed = true;
      return;
    }
    const p = reqId === undefined ? undefined : this.takePending(reqId);
    if (!p) {
      this.pushError(error);
      return;
    }
    switch (p.kind) {
      case "create":
      case "startChip":
        p.reject(new CommandError(p.kind, error));
        return;
      case "delete":
        p.reject(new CommandError("delete", error));
        return;
      case "open": {
        const queue = this.pendingOpens.get(p.sessionId);
        const at = queue?.indexOf(reqId!) ?? -1;
        if (queue && at >= 0) queue.splice(at, 1);
        if (queue && queue.length === 0) this.pendingOpens.delete(p.sessionId);
        const t = this.state.transcript;
        // Only the latest open decides: an older failed one does not hide a newer snapshot.
        if (t && t.sessionId === p.sessionId && !this.pendingOpens.has(p.sessionId)) {
          this.update({ transcript: { ...t, status: "error", error, streaming: null } });
        }
        p.reject(new CommandError("open", error));
        return;
      }
      case "refreshModels":
      case "branchStatus":
      case "merge":
      case "gitInit":
      case "connections.list":
      case "connections.add":
      case "connections.update":
      case "connections.remove":
      case "connections.test":
      case "permissions.get":
      case "permissions.removeProjectRule":
      case "permissions.addAutoRule":
      case "permissions.removeAutoRule":
      case "permissions.resetAutoRules":
      case "permissions.setDefaultMode":
      case "setPermissionMode":
      case "setModel":
      case "setMcpOff":
      case "setCompactAt":
      case "setRole":
      case "questionReply":
      case "roleSwitchReply":
      case "chipProposalReply":
      case "profiles.list":
      case "profiles.get":
      case "profiles.set":
      case "profiles.reset":
      case "connections.models":
      case "discovery.scan":
      case "models.load":
      case "models.unload":
      case "mcp.list":
      case "mcp.add":
      case "mcp.update":
      case "mcp.remove":
      case "mcp.json":
      case "mcp.saveJson":
      case "mcp.restart":
      case "mcp.approveProject":
      case "mcp.revokeProject":
      case "mcp.tools":
      case "mcp.settings":
      case "mcp.login":
      case "mcp.cancelLogin":
      case "mcp.logout":
      case "connectors.list":
      case "connectors.connect":
      case "connectors.setToken":
      case "connectors.disconnect":
      case "compact":
      case "compaction.settings":
      case "memory.settings":
      case "memory.reindex":
      case "memory.file":
      case "image.read":
      case "waiting.remove":
      case "web.settings":
      case "toolGroups.settings":
      case "imageGen.settings":
      case "imageServers.list":
      case "imageServers.start":
      case "imageServers.stop":
      case "web.test":
      case "openrouter.key":
      case "openrouter.key.set":
      case "openrouter.key.delete":
      case "openrouter.key.test":
      case "changes":
      case "changes.diff":
      case "changes.revert":
      case "changes.commit":
      case "changes.suggestMessage":
      case "canvas.list":
      case "canvas.read":
      case "canvas.update":
        p.reject(new CommandError(p.kind, error));
        return;
      case "permissionReply":
        if (p.settle) {
          p.settle.reject(new CommandError("permissionReply", error));
          p.settle = null;
          return;
        }
        // The call already ran; the «Всегда» rule was not saved (`config_write_failed`).
        this.pushError(error, "permissionReply", p.sessionId);
        return;
      case "rename":
        if (p.settle) {
          p.settle.reject(new CommandError("rename", error));
          p.settle = null;
          return;
        }
        // Already reported done (the new title went out), then the save failed.
        this.pushError(error, "rename", p.sessionId);
        return;
      default:
        this.pushError(error, p.kind, p.sessionId, reqId);
    }
  }

  /**
   * Removes and returns a pending request. An `abort` sent before it is settled too: the daemon handles aborts in order.
   * Not a `prompt` or a `resume` (REL-242): the daemon may hold them behind a model change and answer later commands
   * first, so their late error must still find its request (`reqId` brings the message back into the draft).
   */
  private takePending(reqId: string): Pending | undefined {
    const p = this.pending.get(reqId);
    if (!p) return undefined;
    this.pending.delete(reqId);
    for (const [id, q] of [...this.pending]) {
      if (q.kind === "abort" && q.seq < p.seq) {
        this.pending.delete(id);
      }
    }
    this.unacked = this.unacked.filter((id) => this.pending.has(id));
    return p;
  }

  private pushError(error: ClientError, command?: CommandName, sessionId?: string, reqId?: string): void {
    const entry: ErrorEntry = { id: ++this.errorSeq, error, at: this.now() };
    if (command) entry.command = command;
    if (sessionId !== undefined) entry.sessionId = sessionId;
    if (reqId !== undefined) entry.reqId = reqId;
    this.update({ errors: [...this.state.errors, entry] });
  }

  // ---- commands ----

  private isReady(): boolean {
    // A socket already closing silently drops what is sent to it.
    return this.state.connection.status === "connected" && this.ws !== null && this.ws.readyState === SOCKET_OPEN;
  }

  /** Sends a command with a fresh reqId; returns it, or null when there is no ready connection. */
  private sendCommand(msg: ClientMessage, entry: (seq: number) => Pending): string | null {
    if (!this.isReady()) return null;
    const seq = ++this.reqSeq;
    const reqId = `r${seq}`;
    // The daemon echoes `reqId` on the error of any request, not only on `create`.
    if (!this.sendRaw({ ...msg, reqId })) return null;
    const p = entry(seq);
    this.pending.set(reqId, p);
    // A rename joins them once its promise is settled: an unsettled one must never be evicted.
    if (p.kind === "prompt" || p.kind === "abort" || p.kind === "resume") this.trackUnacked(reqId);
    return reqId;
  }

  /** Keeps a settled request only to name a late error; the oldest go first past the cap. */
  private trackUnacked(reqId: string): void {
    this.unacked.push(reqId);
    // Without a reply they would pile up; an error for a dropped one still lands in `errors`, just unnamed.
    while (this.unacked.length > MAX_UNACKED) this.pending.delete(this.unacked.shift()!);
  }

  /**
   * Renames a session. Resolves when the new title is in `sessions` (at once when it already is).
   * The title is trimmed and line breaks become spaces, as the daemon does. A `save_failed` after
   * that lands in `errors` with `command: "rename"`; the same rename again retries the save.
   */
  rename(id: string, title: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const normalized = normalizeTitle(title);
      const entry: Extract<Pending, { kind: "rename" }> = {
        kind: "rename",
        seq: 0,
        sessionId: id,
        title: normalized,
        settle: { resolve, reject },
      };
      const sent = this.sendCommand({ t: "rename", id, title }, (seq) => Object.assign(entry, { seq }));
      if (sent === null) {
        reject(new CommandError("rename", { code: "not_connected" }));
        return;
      }
      // Unchanged title: the daemon only saves and sends no `session`. An empty title is refused by it.
      const current = this.state.sessions.find((s) => s.id === id);
      if (normalized && current?.title === normalized) {
        entry.settle = null;
        this.trackUnacked(sent);
        resolve();
      }
    });
  }

  /** Asks the daemon to look at the model server now. Resolves when the fresh `models` arrives. */
  refreshModels(): Promise<void> {
    return new Promise((resolve, reject) => {
      const sent = this.sendCommand({ t: "refreshModels" }, (seq) => ({ kind: "refreshModels", seq, resolve, reject }));
      if (sent === null) reject(new CommandError("refreshModels", { code: "not_connected" }));
    });
  }

  /** Creates a session and starts its first run. Resolves with the new session id. */
  create(input: CreateInput): Promise<string> {
    return new Promise((resolve, reject) => {
      // A daemon from before M4 (no connections in `init`) would silently run on its own server; one from
      // before CONN-037 (no permission rules in `init`) ignores the mode and runs in Bypass; one before
      // protocol 3 has no sessions without a folder (POLISH-078).
      const daemon = {
        connections: this.state.connections.loaded,
        permissionModes: this.state.permissionRules !== null,
        scratch: supportsScratch(this.state.protocol),
        chat: supportsChat(this.state.protocol),
      };
      if (this.isReady() && unsupportedCreateFields(daemon, input).length > 0) {
        reject(new CommandError("create", { code: "unsupported_by_daemon" }));
        return;
      }
      const folderless = input.scratch === true || input.chat === true;
      const msg: ClientMessage = { t: "create", reqId: "", cwd: folderless ? "" : (input.cwd ?? ""), prompt: input.prompt };
      if (input.chat === true) msg.chat = true;
      else if (input.scratch === true) msg.scratch = true;
      if (input.model !== undefined) msg.model = input.model;
      if (input.inPlace !== undefined) msg.inPlace = input.inPlace;
      if (input.chipModel !== undefined) msg.chipModel = input.chipModel;
      if (input.connectionId !== undefined) msg.connectionId = input.connectionId;
      if (input.chipConnectionId !== undefined) msg.chipConnectionId = input.chipConnectionId;
      if (input.permissionMode !== undefined) msg.permissionMode = input.permissionMode;
      if (input.role !== undefined) {
        if (this.isReady() && !supportsRoles(this.state.protocol)) {
          reject(new CommandError("create", { code: "unsupported_by_daemon" }));
          return;
        }
        msg.role = input.role;
      }
      if (input.mcpOff !== undefined && input.mcpOff.length > 0) {
        // An older daemon would ignore it and start every server (codex astra).
        if (this.isReady() && !supportsSessionMcp(this.state.protocol)) {
          reject(new CommandError("create", { code: "unsupported_by_daemon" }));
          return;
        }
        msg.mcpOff = input.mcpOff;
      }
      if (input.images && input.images.length > 0) {
        if (this.isReady() && !supportsImages(this.state.protocol)) {
          reject(new CommandError("create", { code: "unsupported_by_daemon" }));
          return;
        }
        msg.images = input.images;
      }
      const sent = this.sendCommand(msg, (seq) => ({ kind: "create", seq, resolve, reject }));
      if (sent === null) reject(new CommandError("create", { code: "not_connected" }));
    });
  }

  /**
   * Starts a chip of root session `parentId` by hand (POLISH-080): its brief is `quote` (the text the user
   * selected) and `text` (what they typed; blank: the quote alone). Resolves with the chip's id once the
   * chip is in `sessions` (its title comes from the session's model, so this can take seconds). Fails with
   * `chip_limit` (params: active, max), `not_git_repo`, `no_commits`, `nested_chip`, `scratch_chip`,
   * `worktree_missing`, `prompt_required`, ... A daemon before protocol 4 has no such command
   * (`unsupported_by_daemon`, nothing sent): check `supportsStartChip(state.protocol)` first.
   */
  startChip(parentId: string, quote: string, text: string): Promise<string> {
    return new Promise((resolve, reject) => {
      if (this.isReady() && !supportsStartChip(this.state.protocol)) {
        reject(new CommandError("startChip", { code: "unsupported_by_daemon" }));
        return;
      }
      const msg: ClientMessage = { t: "startChip", reqId: "", id: parentId, quote, text };
      const sent = this.sendCommand(msg, (seq) => ({ kind: "startChip", seq, resolve, reject }));
      if (sent === null) reject(new CommandError("startChip", { code: "not_connected" }));
    });
  }

  /**
   * Makes `id` the open session and loads its transcript. Resolves when the snapshot arrives.
   * Without a connection it rejects with `not_connected`, but the session stays open and loads
   * after the next connect.
   */
  open(id: string): Promise<void> {
    const t = this.state.transcript;
    if (!t || t.sessionId !== id) {
      this.update({
        transcript: { sessionId: id, status: "loading", messages: [], streaming: this.streams.get(id) ?? null, toolCalls: {} },
      });
    } else if (t.status !== "loading") {
      const { error: _error, ...rest } = t;
      this.update({ transcript: { ...rest, status: "loading" } });
    }
    return this.sendOpen(id);
  }

  private sendOpen(id: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const reqId = this.sendCommand({ t: "open", id }, (seq) => ({ kind: "open", seq, sessionId: id, resolve, reject }));
      if (reqId === null) {
        reject(new CommandError("open", { code: "not_connected" }));
        return;
      }
      const queue = this.pendingOpens.get(id);
      if (queue) queue.push(reqId);
      else this.pendingOpens.set(id, [reqId]);
    });
  }

  /**
   * Makes this client the runner of the agent's browser actions (BRW-157): `host` runs one in this window's built-in
   * browser and resolves its result (never rejects; a throw becomes a `failed` result). `null`: no longer. The daemon
   * learns it now and after every reconnect (a daemon before protocol 37 has no browser tools: nothing is sent).
   */
  setBrowserHost(host: BrowserHost | null, cancel?: (requestId: string) => void): void {
    const was = this.browserHost !== null;
    // Another runner, or none: what the old one still holds is no longer this daemon connection's (BRW-164).
    if (this.browserHost !== host) this.cancelBrowserActions();
    this.browserHost = host;
    this.browserCancel = host && cancel ? cancel : null;
    if (was !== (host !== null) && this.state.connection.status === "connected" && supportsBrowser(this.state.protocol)) {
      this.sendRaw({ t: "browser.host", on: host !== null });
    }
  }

  /** Tells the window not to run the actions this client still holds (their daemon connection or runner is gone). */
  private cancelBrowserActions(): void {
    const cancel = this.browserCancel;
    const ids = [...this.browserRunning];
    this.browserRunning.clear();
    if (cancel) for (const id of ids) cancel(id);
  }

  private runBrowserAction(sessionId: string, requestId: string, request: BrowserActionRequest): void {
    const host = this.browserHost;
    const gen = this.generation;
    const answer = (result: BrowserActionResult) => {
      this.browserRunning.delete(requestId);
      // A reply of an older socket: that daemon connection is gone, and with it the request.
      if (gen === this.generation) this.sendRaw({ t: "browser.result", requestId, result });
    };
    if (!host) {
      answer({ ok: false, error: { code: "no_window", message: "This client has no browser." } });
      return;
    }
    this.browserRunning.add(requestId);
    let pending: Promise<BrowserActionResult>;
    try {
      // The daemon's id goes with the request: `browserCancel` names it.
      pending = Promise.resolve(host({ ...request, id: requestId }, sessionId));
    } catch (err) {
      pending = Promise.reject(err);
    }
    pending.then(answer, (err: unknown) => answer({ ok: false, error: { code: "failed", message: String(err instanceof Error ? err.message : err).slice(0, 500) } }));
  }

  /** Forgets the open session (client side only). */
  closeSession(): void {
    if (this.state.transcript) this.update({ transcript: null });
  }

  /**
   * Sends a user message (a follow-up when the session is running). The daemon confirms nothing:
   * a failure lands in `errors` with `command: "prompt"` and this request's `reqId` (returned; null: not
   * sent, `not_connected`).
   */
  prompt(id: string, text: string, images?: readonly PromptImage[]): string | null {
    // Pictures (POLISH-176) to a daemon before protocol 42 would be dropped: nothing is sent.
    if (images && images.length > 0 && this.isReady() && !supportsImages(this.state.protocol)) {
      this.pushError({ code: "unsupported_by_daemon" }, "prompt", id);
      return null;
    }
    const msg: ClientMessage = { t: "prompt", id, text, ...(images && images.length > 0 ? { images: [...images] } : {}) };
    const sent = this.sendCommand(msg, (seq) => ({ kind: "prompt", seq, sessionId: id }));
    if (sent === null) this.pushError({ code: "not_connected" }, "prompt", id);
    return sent;
  }

  /** Stops the run or takes the session out of the queue. Failures land in `errors`. */
  abort(id: string): void {
    const sent = this.sendCommand({ t: "abort", id }, (seq) => ({ kind: "abort", seq, sessionId: id }));
    if (sent === null) this.pushError({ code: "not_connected" }, "abort", id);
  }

  /**
   * Continues a `stopped` (or failed) session, e.g. a chip («Продолжить»): a new turn after a short
   * "continue" message (`origin: { kind: "resume" }`). Failures land in `errors` (`not_resumable` when
   * the session is running, queued or done).
   */
  resume(id: string): void {
    const sent = this.sendCommand({ t: "resume", id }, (seq) => ({ kind: "resume", seq, sessionId: id }));
    if (sent === null) this.pushError({ code: "not_connected" }, "resume", id);
  }

  /**
   * Deletes a session. Resolves once the daemon reports it deleted. For a worktree session the
   * worktree is removed unless `removeWorktree: false`; the branch only with `removeBranch: true`
   * (check `branchStatus` first to warn about unmerged commits). A failed git step (`git_failed`)
   * leaves the session to retry.
   */
  delete(id: string, opts: DeleteOptions = {}): Promise<void> {
    // A delete of this session is already on its way: share its outcome instead of a second request.
    const inFlight = this.deletes.get(id);
    if (inFlight) return inFlight;
    const promise = new Promise<void>((resolve, reject) => {
      const msg: ClientMessage = { t: "delete", id };
      if (opts.removeWorktree !== undefined) msg.removeWorktree = opts.removeWorktree;
      if (opts.removeBranch !== undefined) msg.removeBranch = opts.removeBranch;
      if (opts.withChips !== undefined) msg.withChips = opts.withChips;
      if (opts.chipIds !== undefined) msg.chipIds = [...opts.chipIds];
      if (opts.removeScratch !== undefined) msg.removeScratch = opts.removeScratch;
      const sent = this.sendCommand(msg, (seq) => ({ kind: "delete", seq, sessionId: id, resolve, reject }));
      if (sent === null) reject(new CommandError("delete", { code: "not_connected" }));
    });
    this.deletes.set(id, promise);
    const forget = () => {
      if (this.deletes.get(id) === promise) this.deletes.delete(id);
    };
    promise.then(forget, forget);
    return promise;
  }

  /** Sends a `changes.*` command (PANEL-093); an older daemon has none (`unsupported_by_daemon`, nothing sent). */
  private changesCommand<K extends "changes" | "changes.diff" | "changes.revert" | "changes.commit" | "changes.suggestMessage", R>(
    kind: K,
    msg: ClientMessage,
  ): Promise<R> {
    return new Promise((resolve, reject) => {
      if (this.isReady() && !supportsChanges(this.state.protocol)) {
        reject(new CommandError(kind, { code: "unsupported_by_daemon" }));
        return;
      }
      const sent = this.sendCommand(msg, (seq) => ({ kind, seq, resolve, reject }) as unknown as Pending);
      if (sent === null) reject(new CommandError(kind, { code: "not_connected" }));
    });
  }

  /**
   * The changed files of session `id` with +/- (PANEL-093): a worktree session against its base branch, an in-place
   * one against HEAD, uncommitted and untracked files included. Errors: `scratch_changes`, `not_git_repo`,
   * `worktree_missing`, `git_failed`. Check `supportsChanges(state.protocol)` first.
   */
  changes(id: string): Promise<SessionChanges> {
    return this.changesCommand("changes", { t: "changes", reqId: "", id });
  }

  /** The unified diff of one changed file (`path` as `changes` gave it). */
  fileDiff(id: string, path: string): Promise<FileDiff> {
    return this.changesCommand("changes.diff", { t: "changes.diff", reqId: "", id, path });
  }

  /** «Отменить всё», after the user confirmed: the work tree back to its base. Resolves with the changes after (`session_busy` while it runs). */
  revertChanges(id: string, shown?: { base: string; branch: string | null }): Promise<SessionChanges> {
    return this.changesCommand("changes.revert", { t: "changes.revert", reqId: "", id, ...(shown ? { shown } : {}) });
  }

  /** Commits every change with `message`. Errors: `commit_message_required`, `nothing_to_commit`, `session_busy`, `git_failed`. */
  commitChanges(id: string, message: string): Promise<CommitResult> {
    return this.changesCommand("changes.commit", { t: "changes.commit", reqId: "", id, message });
  }

  /** A commit message the session's model suggests for its changes ("" when it gave none). */
  suggestCommitMessage(id: string): Promise<string> {
    return this.changesCommand("changes.suggestMessage", { t: "changes.suggestMessage", reqId: "", id });
  }

  /**
   * What deleting a session's worktree and branch would lose: its branch, commits no other branch
   * has (`unmergedCommits`) and uncommitted changes (`dirty`). For the delete dialog's warning.
   */
  branchStatus(id: string): Promise<BranchStatus> {
    return new Promise((resolve, reject) => {
      const sent = this.sendCommand({ t: "branchStatus", reqId: "", id }, (seq) => ({ kind: "branchStatus", seq, resolve, reject }));
      if (sent === null) reject(new CommandError("branchStatus", { code: "not_connected" }));
    });
  }

  /**
   * `branchStatus` for deleting session `id` together with its chips (CHIP-030): the session's status
   * and each chip's, counted against what survives deleting the whole set, so a commit only the
   * session and a chip share is unmerged; `unmergedCommits` is the set's total, each commit once.
   */
  branchStatusWithChips(id: string): Promise<{ status: BranchStatus } & BranchSetStatus> {
    return new Promise((resolve, reject) => {
      const sent = this.sendCommand({ t: "branchStatus", reqId: "", id, withChips: true }, (seq) => ({
        kind: "branchStatus",
        seq,
        resolve: (status, set) => {
          // A daemon from before CHIP-030 ignores `withChips`: its answer covers the session alone,
          // which is no check of the set (the caller falls back to `branchStatus` of each).
          if (set) resolve({ status, ...set });
          else reject(new CommandError("branchStatus", { code: "internal", detail: "the daemon answered without the set (withChips unsupported)" }));
        },
        reject,
      }));
      if (sent === null) reject(new CommandError("branchStatus", { code: "not_connected" }));
    });
  }

  /**
   * Merges chip `id`'s branch into its parent's branch ("Merge into the session branch"). Fails with
   * `session_busy` while either runs, `merge_conflict` (aborted; params list the files), `not_a_chip`, `branch_mismatch`,
   * `no_branch`, `merge_failed` or `worktree_missing`.
   */
  merge(id: string): Promise<MergeResult> {
    return new Promise((resolve, reject) => {
      const sent = this.sendCommand({ t: "merge", reqId: "", id }, (seq) => ({ kind: "merge", seq, resolve, reject }));
      if (sent === null) reject(new CommandError("merge", { code: "not_connected" }));
    });
  }

  /**
   * Only on the user's explicit request: `git init` in `cwd` plus a first commit "Initial commit" with
   * all the folder's files (`.gitignore` applies), so a worktree session sees the project. The dialog
   * must say that commit will be made. Fails with `already_git_repo` (nothing done), `cwd_not_found`
   * or `git_failed` (no `.git` left behind).
   */
  gitInit(cwd: string): Promise<GitInitResult> {
    return new Promise((resolve, reject) => {
      const sent = this.sendCommand({ t: "gitInit", reqId: "", cwd }, (seq) => ({ kind: "gitInit", seq, resolve, reject }));
      if (sent === null) reject(new CommandError("gitInit", { code: "not_connected" }));
    });
  }

  // ---- connections (SPEC 4.1) ----

  /** The daemon's connections now. `connections` in the state is kept current anyway. */
  listConnections(): Promise<ConnectionInfo[]> {
    return new Promise((resolve, reject) => {
      const sent = this.sendCommand({ t: "connections.list", reqId: "" }, (seq) => ({ kind: "connections.list", seq, resolve, reject }));
      if (sent === null) reject(new CommandError("connections.list", { code: "not_connected" }));
    });
  }

  /**
   * Adds a connection. `id` absent: the daemon makes one from the type. A key (`apiKey`) goes to the
   * daemon's `secrets.json`; the answer only says `hasKey`. Fails with `connection_invalid` (params.field),
   * `connection_exists`, `keychain_failed` or `config_write_failed`.
   */
  addConnection(connection: ConnectionInput, id?: string): Promise<ConnectionInfo> {
    return new Promise((resolve, reject) => {
      if (this.kindUnsupported(connection)) {
        reject(new CommandError("connections.add", { code: "unsupported_by_daemon" }));
        return;
      }
      const msg: ClientMessage = { t: "connections.add", reqId: "", connection };
      if (id !== undefined) msg.id = id;
      const sent = this.sendCommand(msg, (seq) => ({ kind: "connections.add", seq, resolve, reject }));
      if (sent === null) reject(new CommandError("connections.add", { code: "not_connected" }));
    });
  }

  /**
   * Changes a connection; its sessions use the change from their next turn. `apiKey: null` deletes the
   * key; moving to another server or type without a new key drops it too. Fails like `addConnection`,
   * or `unknown_connection`.
   */
  updateConnection(id: string, changes: ConnectionInput): Promise<ConnectionInfo> {
    return new Promise((resolve, reject) => {
      if (this.kindUnsupported(changes)) {
        reject(new CommandError("connections.update", { code: "unsupported_by_daemon" }));
        return;
      }
      const sent = this.sendCommand({ t: "connections.update", reqId: "", id, changes }, (seq) => ({ kind: "connections.update", seq, resolve, reject }));
      if (sent === null) reject(new CommandError("connections.update", { code: "not_connected" }));
    });
  }

  /**
   * A connection's `kind` (local or cloud) to a daemon before protocol 2 (POLISH-066): it would ignore the field
   * and save the connection as its address says (POLISH-070, codex round 2). Nothing is sent.
   */
  private kindUnsupported(input: ConnectionInput): boolean {
    return input.kind !== undefined && this.isReady() && !supportsConnectionKind(this.state.protocol);
  }

  /** Removes a connection and its key. Fails with `connection_in_use` (params: id, count) while sessions use it. */
  removeConnection(id: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const sent = this.sendCommand({ t: "connections.remove", reqId: "", id }, (seq) => ({ kind: "connections.remove", seq, resolve, reject }));
      if (sent === null) reject(new CommandError("connections.remove", { code: "not_connected" }));
    });
  }

  /**
   * Checks a connection without generating anything: reachable, key accepted, formats the server has.
   * A draft over a saved connection reuses its key only for the same server.
   */
  testConnection(target: ConnectionTestTarget): Promise<ConnectionTestResult> {
    return new Promise((resolve, reject) => {
      const msg: ClientMessage = { t: "connections.test", reqId: "" };
      if (target.id !== undefined) msg.id = target.id;
      if (target.connection !== undefined) msg.connection = target.connection;
      const sent = this.sendCommand(msg, (seq) => ({ kind: "connections.test", seq, resolve, reject }));
      if (sent === null) reject(new CommandError("connections.test", { code: "not_connected" }));
    });
  }

  // ---- MCP (MCP-047) ----

  private mcpCommand<T>(msg: Extract<ClientMessage, { t: `mcp.${string}` }>, kind: Extract<Pending["kind"], `mcp.${string}`>, resolve: (v: T) => void, reject: (e: CommandError) => void): void {
    const sent = this.sendCommand(msg, (seq) => ({ kind, seq, resolve, reject }) as Pending);
    if (sent === null) reject(new CommandError(kind, { code: "not_connected" }));
  }

  /**
   * MCP servers: the global ones, and with `cwd` (any folder of a project) also its `.mcp.json` ones, each
   * with its state for that folder. Without `cwd` it also refreshes `mcp.servers` in the state.
   * `configCwd` (MCP-055, with `cwd`): read the `.mcp.json` of that folder while the servers run in `cwd`'s,
   * as a chip's session does (pass its parent session's `cwd`). The other MCP commands take it alike.
   */
  listMcpServers(cwd?: string, configCwd?: string): Promise<McpServerList> {
    return new Promise((resolve, reject) => {
      this.mcpCommand({ t: "mcp.list", reqId: "", ...folderArgs(cwd, configCwd) }, "mcp.list", resolve, reject);
    });
  }

  /**
   * Adds a global MCP server. Secret values (`secretEnv`, `secretHeaders`) go to the daemon's
   * `secrets.json`; the answer only names them. Fails with `mcp_server_invalid` (params.field),
   * `mcp_server_exists`, `keychain_failed` or `config_write_failed`.
   */
  addMcpServer(name: string, server: McpServerInput): Promise<McpServerInfo> {
    return new Promise((resolve, reject) => {
      if (this.refuseProjects(server, "mcp.add", reject)) return;
      this.mcpCommand({ t: "mcp.add", reqId: "", name, server }, "mcp.add", resolve, reject);
    });
  }

  /**
   * `projects` to a daemon before protocol 44 (MCP-181), or `direct` to one before protocol 62 (MCP-183): refused with
   * `unsupported_by_daemon`, as the daemon would ignore it (the server global, or not direct) and report success.
   */
  private refuseProjects(input: McpServerInput, kind: "mcp.add" | "mcp.update", reject: (e: CommandError) => void): boolean {
    if (!this.isReady()) return false;
    const projects = input.projects !== undefined && !supportsMcpProjects(this.state.protocol);
    const direct = input.direct !== undefined && !supportsMcpDirect(this.state.protocol);
    if (!projects && !direct) return false;
    reject(new CommandError(kind, { code: "unsupported_by_daemon" }));
    return true;
  }

  /** Changes a global MCP server (it starts again with the change when next needed). Fails like `addMcpServer`, or `unknown_mcp_server`. */
  updateMcpServer(name: string, changes: McpServerInput): Promise<McpServerInfo> {
    return new Promise((resolve, reject) => {
      if (this.refuseProjects(changes, "mcp.update", reject)) return;
      this.mcpCommand({ t: "mcp.update", reqId: "", name, changes }, "mcp.update", resolve, reject);
    });
  }

  /**
   * The settings MCP servers as one JSON text (MCP-182): stored secrets as `<secret:SERVER/NAME>` placeholders,
   * connectors left out. A daemon before protocol 45 has none (`unsupported_by_daemon`, nothing sent): check
   * `supportsMcpJson(state.protocol)` first.
   */
  mcpJson(): Promise<McpJson> {
    return new Promise((resolve, reject) => {
      if (this.isReady() && !supportsMcpJson(this.state.protocol)) return reject(new CommandError("mcp.json", { code: "unsupported_by_daemon" }));
      this.mcpCommand({ t: "mcp.json", reqId: "" }, "mcp.json", resolve, reject);
    });
  }

  /**
   * Makes the settings MCP servers what `text` says (MCP-182): added, changed and removed as the form would, in
   * one write. `version`: from `mcpJson`. `dryRun`: only checks and says what would change. Fails with
   * `mcp_json_invalid` (params line, column, reason), `mcp_json_stale`, `keychain_failed`, `config_write_failed`,
   * or `unsupported_by_daemon` (before protocol 45, nothing sent).
   */
  saveMcpJson(text: string, version: string, dryRun = false): Promise<McpJsonChanges> {
    return new Promise((resolve, reject) => {
      if (this.isReady() && !supportsMcpJson(this.state.protocol)) return reject(new CommandError("mcp.saveJson", { code: "unsupported_by_daemon" }));
      this.mcpCommand({ t: "mcp.saveJson", reqId: "", text, version, ...(dryRun ? { dryRun: true } : {}) }, "mcp.saveJson", resolve, reject);
    });
  }

  /** Removes a global MCP server with its secrets; its processes stop. */
  removeMcpServer(name: string): Promise<void> {
    return new Promise((resolve, reject) => this.mcpCommand({ t: "mcp.remove", reqId: "", name }, "mcp.remove", resolve, reject));
  }

  /** Stops and starts a server now; resolves with its state after the start (which may be an error). */
  restartMcpServer(name: string, cwd?: string, configCwd?: string): Promise<McpServerInfo> {
    return new Promise((resolve, reject) => this.mcpCommand({ t: "mcp.restart", reqId: "", name, ...folderArgs(cwd, configCwd) }, "mcp.restart", resolve, reject));
  }

  /**
   * Approves project server `name` of `cwd`'s project as shown (`configHash` from its `McpServerInfo`;
   * fails with `mcp_config_changed` if `.mcp.json` changed meanwhile). Resolves with the folder's list.
   */
  approveMcpServer(cwd: string, name: string, configHash: string, configCwd?: string): Promise<McpServerList> {
    return new Promise((resolve, reject) =>
      this.mcpCommand({ t: "mcp.approveProject", reqId: "", cwd, name, configHash, ...(configCwd !== undefined ? { configCwd } : {}) }, "mcp.approveProject", resolve, reject),
    );
  }

  /** Withdraws a project server's approval (its processes in the project stop). Resolves with the folder's list. */
  revokeMcpServer(cwd: string, name: string, configCwd?: string): Promise<McpServerList> {
    return new Promise((resolve, reject) =>
      this.mcpCommand({ t: "mcp.revokeProject", reqId: "", cwd, name, ...(configCwd !== undefined ? { configCwd } : {}) }, "mcp.revokeProject", resolve, reject),
    );
  }

  /** The tools of a server (started if needed) with their annotations. A project server needs `cwd`. */
  mcpTools(name: string, cwd?: string, configCwd?: string): Promise<McpToolsResult> {
    return new Promise((resolve, reject) => this.mcpCommand({ t: "mcp.tools", reqId: "", name, ...folderArgs(cwd, configCwd) }, "mcp.tools", resolve, reject));
  }

  /**
   * How MCP tools reach the model (MCP-048): reads the settings, or with `changes` changes them (from the
   * next turn of each session). Also kept in `state.mcp.settings`. Fails with `mcp_settings_invalid`
   * (params.field: `mode`, `threshold`) or `config_write_failed`.
   */
  mcpSettings(changes?: Partial<McpToolSettings>): Promise<McpToolSettings> {
    return new Promise((resolve, reject) => this.mcpCommand({ t: "mcp.settings", reqId: "", ...(changes !== undefined ? { changes } : {}) }, "mcp.settings", resolve, reject));
  }

  /**
   * Starts an OAuth login of an HTTP server (MCP-049; a project server with `cwd`). Resolves with the URL
   * to open in the browser; the browser comes back to the daemon, and the end shows in
   * `state.mcp.logins[loginId]` (`done`, or `failed` with the error); the server starts again by itself.
   * Rejects with `unknown_mcp_server`, `mcp_needs_approval`, `mcp_oauth_unsupported` (stdio),
   * `mcp_oauth_unreachable`, `mcp_oauth_failed`.
   */
  loginMcpServer(name: string, cwd?: string, configCwd?: string): Promise<McpLoginStart> {
    return new Promise((resolve, reject) => this.mcpCommand({ t: "mcp.login", reqId: "", name, ...folderArgs(cwd, configCwd) }, "mcp.login", resolve, reject));
  }

  /**
   * Cancels one login by its id (LINK-106; a connector's too): its page in the browser no longer signs in, and
   * its end comes as `state.mcp.logins[loginId]` `failed` with `mcp_oauth_cancelled`. Resolves with whether it
   * was still under way. A daemon before protocol 16 has no such command: resolves `false` at once.
   */
  cancelMcpLogin(loginId: string): Promise<boolean> {
    if (!supportsCancelLogin(this.state.protocol)) return Promise.resolve(false);
    return new Promise((resolve, reject) => this.mcpCommand({ t: "mcp.cancelLogin", reqId: "", loginId }, "mcp.cancelLogin", resolve, reject));
  }

  /** Signs out of an HTTP server (tokens revoked and deleted); resolves with its info after (`signedIn: false`). */
  logoutMcpServer(name: string, cwd?: string, configCwd?: string): Promise<McpServerInfo> {
    return new Promise((resolve, reject) => this.mcpCommand({ t: "mcp.logout", reqId: "", name, ...folderArgs(cwd, configCwd) }, "mcp.logout", resolve, reject));
  }

  // ---- connectors (LINK-104) ----

  private connectorCommand<T>(msg: Extract<ClientMessage, { t: `connectors.${string}` }>, resolve: (v: T) => void, reject: (e: CommandError) => void): void {
    const kind = msg.t;
    const sent = this.sendCommand(msg, (seq) => ({ kind, seq, resolve, reject }) as Pending);
    if (sent === null) reject(new CommandError(kind, { code: "not_connected" }));
  }

  /** The connectors of the catalog with their states; also refreshes `connectors` in the state. */
  listConnectors(): Promise<ConnectorInfo[]> {
    return new Promise((resolve, reject) => this.connectorCommand({ t: "connectors.list", reqId: "" }, resolve, reject));
  }

  /**
   * Connects by OAuth: open the `url` it resolves with (a device flow, LINK-107: show `device.userCode` first);
   * the end comes as an `mcp.logins` entry with its `loginId`. Fails with `connector_oauth_unavailable` (sign in with a token), `connector_name_taken`,
   * `mcp_oauth_unreachable`, `mcp_oauth_failed`.
   */
  connectConnector(id: string): Promise<ConnectorLoginStart> {
    return new Promise((resolve, reject) => this.connectorCommand({ t: "connectors.connect", reqId: "", id }, resolve, reject));
  }

  /** Connects with a personal token (kept by the daemon, never sent back); fails with `connector_token_invalid`. */
  setConnectorToken(id: string, token: string): Promise<ConnectorInfo> {
    return new Promise((resolve, reject) => this.connectorCommand({ t: "connectors.setToken", reqId: "", id, token }, resolve, reject));
  }

  /** Disconnects: signs out, removes the server and its token. */
  disconnectConnector(id: string): Promise<ConnectorInfo> {
    return new Promise((resolve, reject) => this.connectorCommand({ t: "connectors.disconnect", reqId: "", id }, resolve, reject));
  }

  // ---- context compaction (M6) ----

  /**
   * Compacts a session's context now: an idle session at once, a running one before its next request to the
   * model (or right after the turn). Resolves with the compaction (its transcript entry arrives as a message);
   * fails with `nothing_to_compact`, `compaction_failed` (params.reason), `aborted` or `unknown_session`.
   */
  compact(sessionId: string): Promise<CompactionInfo> {
    return new Promise((resolve, reject) => {
      const sent = this.sendCommand({ t: "compact", reqId: "", id: sessionId }, (seq) => ({ kind: "compact", seq, resolve, reject }));
      if (sent === null) reject(new CommandError("compact", { code: "not_connected" }));
    });
  }

  /**
   * Reads the compaction settings, or with `changes` changes them. Also kept in `state.compaction.settings`.
   * Fails with `compaction_settings_invalid` (params.field) or `config_write_failed`.
   */
  compactionSettings(changes?: Partial<CompactionSettings>): Promise<CompactionSettings> {
    return new Promise((resolve, reject) => {
      const msg: ClientMessage = { t: "compaction.settings", reqId: "", ...(changes !== undefined ? { changes } : {}) };
      const sent = this.sendCommand(msg, (seq) => ({ kind: "compaction.settings", seq, resolve, reject }));
      if (sent === null) reject(new CommandError("compaction.settings", { code: "not_connected" }));
    });
  }

  /**
   * Reads the memory settings and the chat index's state, or with `changes` changes the settings (MEM-129). Also
   * kept in `state.memory`. Fails with `memory_settings_invalid` (params.field) or `config_write_failed`; a daemon
   * before protocol 27 with `unsupported_by_daemon` (nothing sent).
   */
  memorySettings(changes?: Partial<MemorySettings>): Promise<MemoryState> {
    return new Promise((resolve, reject) => {
      if (this.isReady() && !supportsMemorySearch(this.state.protocol)) {
        reject(new CommandError("memory.settings", { code: "unsupported_by_daemon" }));
        return;
      }
      const msg: ClientMessage = { t: "memory.settings", reqId: "", ...(changes !== undefined ? { changes } : {}) };
      const sent = this.sendCommand(msg, (seq) => ({ kind: "memory.settings", seq, resolve, reject }));
      if (sent === null) reject(new CommandError("memory.settings", { code: "not_connected" }));
    });
  }

  /** Makes the chat index again from the chats (MEM-129); resolves with the state after it. */
  reindexMemory(): Promise<MemoryState> {
    return new Promise((resolve, reject) => {
      if (this.isReady() && !supportsMemorySearch(this.state.protocol)) {
        reject(new CommandError("memory.reindex", { code: "unsupported_by_daemon" }));
        return;
      }
      const sent = this.sendCommand({ t: "memory.reindex", reqId: "" }, (seq) => ({ kind: "memory.reindex", seq, resolve, reject }));
      if (sent === null) reject(new CommandError("memory.reindex", { code: "not_connected" }));
    });
  }

  /**
   * Reads a memory file (MEM-130), or with `content` replaces it whole; with `revision` (of the last read) only when
   * the file did not change since (else `memory_file_conflict`). Resolves with the file as it is now. Other errors:
   * `memory_file_too_long`, `memory_file_failed`, `memory_file_invalid`, `memory_unavailable`; a daemon before
   * protocol 28 `unsupported_by_daemon` (nothing sent).
   */
  memoryFile(file: MemoryFileName, write?: { content: string; revision?: string }): Promise<MemoryFileState> {
    return new Promise((resolve, reject) => {
      if (this.isReady() && !supportsMemoryFiles(this.state.protocol)) {
        reject(new CommandError("memory.file", { code: "unsupported_by_daemon" }));
        return;
      }
      const msg: ClientMessage = {
        t: "memory.file",
        reqId: "",
        file,
        ...(write ? { content: write.content, ...(write.revision !== undefined ? { revision: write.revision } : {}) } : {}),
      };
      const sent = this.sendCommand(msg, (seq) => ({ kind: "memory.file", seq, resolve, reject }));
      if (sent === null) reject(new CommandError("memory.file", { code: "not_connected" }));
    });
  }

  /**
   * An image of session `id`'s user messages by its name (POLISH-176): for one a snapshot sent without data. Fails with
   * `image_not_found`; a daemon before protocol 42: `unsupported_by_daemon`.
   */
  readImage(id: string, name: string): Promise<SessionImage> {
    return new Promise((resolve, reject) => {
      if (this.isReady() && !supportsImages(this.state.protocol)) {
        reject(new CommandError("image.read", { code: "unsupported_by_daemon" }));
        return;
      }
      const sent = this.sendCommand({ t: "image.read", reqId: "", id, name }, (seq) => ({ kind: "image.read", seq, resolve, reject }));
      if (sent === null) reject(new CommandError("image.read", { code: "not_connected" }));
    });
  }

  /**
   * Takes back waiting message `waitingId` of session `id` (POLISH-244, its `ChatMessage.waitingId`): resolves with its
   * text and pictures once the daemon took it out of the queue (the `waiting` event drops it from the list);
   * `saveFailed` when the session could not be saved without it (REL-242). Fails with
   * `waiting_gone` when the model already took it (or the turn ended), `unknown_session`; a daemon before protocol 59:
   * `unsupported_by_daemon`.
   */
  removeWaiting(id: string, waitingId: string): Promise<RemovedWaiting> {
    return new Promise((resolve, reject) => {
      if (this.isReady() && !supportsWaitingRemove(this.state.protocol)) {
        reject(new CommandError("waiting.remove", { code: "unsupported_by_daemon" }));
        return;
      }
      const sent = this.sendCommand({ t: "waiting.remove", reqId: "", id, waitingId }, (seq) => ({ kind: "waiting.remove", seq, sessionId: id, resolve, reject }));
      if (sent === null) reject(new CommandError("waiting.remove", { code: "not_connected" }));
    });
  }

  // ---- the canvases (CNV-169) ----

  /** The canvas files of session `id`'s drawings root. A daemon before protocol 38: `unsupported_by_daemon`. */
  canvasList(id: string): Promise<CanvasFileInfo[]> {
    return this.canvasCommand("canvas.list", { t: "canvas.list", reqId: "", id });
  }

  /** The canvas at `path` of session `id` (relative to its drawings root). */
  canvasRead(id: string, path: string): Promise<CanvasState> {
    return this.canvasCommand("canvas.read", { t: "canvas.read", reqId: "", id, path });
  }

  /**
   * The user's edits (`ops`) on the canvas at `path`; `create`: a canvas not there yet starts empty. Resolves with the
   * canvas after the change; every client also gets it as `canvasChange`.
   */
  canvasUpdate(id: string, path: string, ops: CanvasOp[], opts: { create?: boolean } = {}): Promise<CanvasState> {
    return this.canvasCommand("canvas.update", { t: "canvas.update", reqId: "", id, path, ops, ...(opts.create ? { create: true } : {}) });
  }

  private canvasCommand<K extends "canvas.list" | "canvas.read" | "canvas.update", R>(kind: K, msg: ClientMessage): Promise<R> {
    return new Promise<R>((resolve, reject) => {
      if (this.isReady() && !supportsCanvas(this.state.protocol)) {
        reject(new CommandError(kind, { code: "unsupported_by_daemon" }));
        return;
      }
      const sent = this.sendCommand(msg, (seq) => ({ kind, seq, resolve, reject }) as Pending);
      if (sent === null) reject(new CommandError(kind, { code: "not_connected" }));
    });
  }

  // ---- the OpenRouter key of the `jev` method (COMPACT-058); its value never comes back ----

  /** Whether the daemon has an OpenRouter key (also in `state.compaction.openRouterKey`). */
  openRouterKey(): Promise<boolean> {
    return this.openRouterCommand({ t: "openrouter.key", reqId: "" }, "openrouter.key");
  }

  /** Stores the OpenRouter key in the daemon. Fails with `openrouter_key_invalid` or `keychain_failed`. */
  setOpenRouterKey(key: string): Promise<boolean> {
    return this.openRouterCommand({ t: "openrouter.key.set", reqId: "", key }, "openrouter.key.set");
  }

  /** Deletes the OpenRouter key. Fails with `keychain_failed`. */
  deleteOpenRouterKey(): Promise<boolean> {
    return this.openRouterCommand({ t: "openrouter.key.delete", reqId: "" }, "openrouter.key.delete");
  }

  /**
   * Reads the web settings, or with `changes` changes them (WEB-135). Also kept in `state.web`. Fails with
   * `web_settings_invalid` (params.field) or `config_write_failed`; a daemon before protocol 30 with `unsupported_by_daemon`.
   */
  webSettings(changes?: Partial<WebSettings>): Promise<WebSettings> {
    return new Promise((resolve, reject) => {
      if (this.isReady() && !supportsWeb(this.state.protocol)) {
        reject(new CommandError("web.settings", { code: "unsupported_by_daemon" }));
        return;
      }
      const msg: ClientMessage = { t: "web.settings", reqId: "", ...(changes !== undefined ? { changes } : {}) };
      const sent = this.sendCommand(msg, (seq) => ({ kind: "web.settings", seq, resolve, reject }));
      if (sent === null) reject(new CommandError("web.settings", { code: "not_connected" }));
    });
  }

  /**
   * Reads the tool group settings, or with `changes` changes them (TOOL-173). Also kept in `state.toolGroups`. Fails
   * with `tool_groups_settings_invalid` (params.field) or `config_write_failed`; a daemon before protocol 39 with
   * `unsupported_by_daemon`.
   */
  toolGroupsSettings(changes?: Partial<ToolGroupsSettings>): Promise<ToolGroupsSettings> {
    return new Promise((resolve, reject) => {
      if (this.isReady() && !supportsToolGroups(this.state.protocol)) {
        reject(new CommandError("toolGroups.settings", { code: "unsupported_by_daemon" }));
        return;
      }
      const msg: ClientMessage = { t: "toolGroups.settings", reqId: "", ...(changes !== undefined ? { changes } : {}) };
      const sent = this.sendCommand(msg, (seq) => ({ kind: "toolGroups.settings", seq, resolve, reject }));
      if (sent === null) reject(new CommandError("toolGroups.settings", { code: "not_connected" }));
    });
  }

  /**
   * Reads the image generation settings, or with `changes` changes them (IMG-203). Also kept in
   * `state.imageGen.settings`. Fails with `image_gen_settings_invalid` (params.field) or `config_write_failed`; a daemon
   * before protocol 50 with `unsupported_by_daemon`.
   */
  imageGenSettings(changes?: Partial<ImageGenSettings>): Promise<ImageGenSettings> {
    const msg: ClientMessage = { t: "imageGen.settings", reqId: "", ...(changes !== undefined ? { changes } : {}) };
    return this.imageCommand("imageGen.settings", msg);
  }

  /** The image servers now (IMG-203): installs with their state, servers that answer. Also kept in `state.imageGen.servers`. */
  imageServers(): Promise<ImageServersState> {
    return this.imageCommand("imageServers.list", { t: "imageServers.list", reqId: "" });
  }

  /**
   * Starts image server install `id` and resolves once its server answers (minutes for a ComfyUI). Fails with
   * `image_server_failed` (`detail`: the daemon's reason).
   */
  startImageServer(id: string): Promise<ImageServersState> {
    return this.imageCommand("imageServers.start", { t: "imageServers.start", reqId: "", id });
  }

  /** Stops image server install `id` that Code Gremlin started. Fails with `image_server_failed`. */
  stopImageServer(id: string): Promise<ImageServersState> {
    return this.imageCommand("imageServers.stop", { t: "imageServers.stop", reqId: "", id });
  }

  private imageCommand<R>(kind: "imageGen.settings" | "imageServers.list" | "imageServers.start" | "imageServers.stop", msg: ClientMessage): Promise<R> {
    return new Promise<R>((resolve, reject) => {
      if (this.isReady() && !supportsImageServers(this.state.protocol)) {
        reject(new CommandError(kind, { code: "unsupported_by_daemon" }));
        return;
      }
      const sent = this.sendCommand(msg, (seq) => ({ kind, seq, resolve, reject }) as Pending);
      if (sent === null) reject(new CommandError(kind, { code: "not_connected" }));
    });
  }

  /** Checks a SearXNG address (`url`, before saving it) or the saved one with one search (WEB-135). */
  testWeb(url?: string): Promise<WebTest> {
    return new Promise((resolve, reject) => {
      if (this.isReady() && !supportsWeb(this.state.protocol)) {
        reject(new CommandError("web.test", { code: "unsupported_by_daemon" }));
        return;
      }
      const msg: ClientMessage = { t: "web.test", reqId: "", ...(url !== undefined ? { url } : {}) };
      const sent = this.sendCommand(msg, (seq) => ({ kind: "web.test", seq, resolve, reject }));
      if (sent === null) reject(new CommandError("web.test", { code: "not_connected" }));
    });
  }

  /** Checks `key` (before storing it), or the stored key, with one small request to OpenRouter. */
  testOpenRouterKey(key?: string): Promise<OpenRouterKeyTest> {
    return new Promise((resolve, reject) => {
      const msg: ClientMessage = { t: "openrouter.key.test", reqId: "", ...(key !== undefined ? { key } : {}) };
      const sent = this.sendCommand(msg, (seq) => ({ kind: "openrouter.key.test", seq, resolve, reject }));
      if (sent === null) reject(new CommandError("openrouter.key.test", { code: "not_connected" }));
    });
  }

  private openRouterCommand(msg: ClientMessage, kind: "openrouter.key" | "openrouter.key.set" | "openrouter.key.delete"): Promise<boolean> {
    return new Promise((resolve, reject) => {
      const sent = this.sendCommand(msg, (seq) => ({ kind, seq, resolve, reject }));
      if (sent === null) reject(new CommandError(kind, { code: "not_connected" }));
    });
  }

  // ---- permissions (SPEC 7, CONN-037) ----

  /**
   * Answers session `id`'s pending permission request `requestId` (`SessionMeta.permissionRequest`):
   * `once` runs the call, `always` also adds the request's `alwaysRules` to its project, `deny` refuses
   * it. Resolves with how the request ended (another client may have answered first). Rejects with
   * `permission_request_gone` when nothing is pending under that id (answered, turn stopped, daemon
   * restarted), `always_not_offered` for a dangerous call. A `config_write_failed` after an `always`
   * lands in `errors` (the call ran; the rule holds until the daemon restarts).
   */
  permissionReply(id: string, requestId: string, decision: PermissionDecision): Promise<PermissionOutcome> {
    return new Promise((resolve, reject) => {
      const sent = this.sendCommand({ t: "permissionReply", id, requestId, decision }, (seq) => ({
        kind: "permissionReply",
        seq,
        sessionId: id,
        requestId,
        settle: { resolve, reject },
      }));
      if (sent === null) reject(new CommandError("permissionReply", { code: "not_connected" }));
    });
  }

  /**
   * Answers session `id`'s pending role switch `requestId` (`SessionMeta.roleSwitchRequest`, ROLE-197): `yes` lets the
   * agent work as the asked role from the next turn, `no` refuses. Resolves once the daemon took it
   * (`roleSwitchResolved`). Rejects with `role_switch_request_gone` (answered elsewhere, turn stopped, daemon
   * restarted); with `role_unavailable` (ROLE-199) when a yes was taken but the role became unavailable meanwhile (the
   * role stays); with `unsupported_by_daemon` (nothing sent) when the daemon is older than protocol 47.
   */
  roleSwitchReply(id: string, requestId: string, decision: RoleSwitchDecision): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.isReady() && !supportsRoleSwitch(this.state.protocol)) {
        reject(new CommandError("roleSwitchReply", { code: "unsupported_by_daemon" }));
        return;
      }
      const sent = this.sendCommand({ t: "roleSwitchReply", reqId: "", id, requestId, decision }, (seq) => ({
        kind: "roleSwitchReply",
        seq,
        sessionId: id,
        requestId,
        decision,
        resolve,
        reject,
      }));
      if (sent === null) reject(new CommandError("roleSwitchReply", { code: "not_connected" }));
    });
  }

  /**
   * Answers session `id`'s pending question `requestId` (`SessionMeta.questionRequest`, CHAT-097): an option by
   * its 1-based number, or the user's own text. Resolves once the daemon took it (`questionResolved`).
   * Rejects with `question_request_gone` (answered elsewhere, turn stopped, daemon restarted),
   * `invalid_answer`; with `unsupported_by_daemon` (nothing sent) when the daemon is older than protocol 9.
   */
  questionReply(id: string, requestId: string, answer: QuestionAnswer): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.isReady() && !supportsQuestions(this.state.protocol)) {
        reject(new CommandError("questionReply", { code: "unsupported_by_daemon" }));
        return;
      }
      // One canonical copy, as the daemon takes and broadcasts it (trimmed text, no other fields): sent, and kept to
      // recognize the broadcast of this answer as ours.
      const canonical: QuestionAnswer = "option" in answer ? { option: answer.option } : { text: answer.text.trim() };
      const sent = this.sendCommand({ t: "questionReply", reqId: "", id, requestId, answer: canonical }, (seq) => ({
        kind: "questionReply",
        seq,
        sessionId: id,
        requestId,
        answer: canonical,
        resolve,
        reject,
      }));
      if (sent === null) reject(new CommandError("questionReply", { code: "not_connected" }));
    });
  }

  /**
   * Answers chip proposal `proposalId` of root session `id` (`SessionMeta.chipProposals`, CHAT-099): `start` starts the
   * chip (its brief and title from the proposal) as `startChip` does, `dismiss` only marks it. Resolves with the
   * proposal as it is now (for `start`, once the chip is in `sessions`). Rejects with `chip_proposal_gone` (answered
   * already), `chip_limit` (params: active, max), `not_git_repo`, `no_commits`, `worktree_missing`, ...; with
   * `unsupported_by_daemon` (nothing sent) when the daemon is older than protocol 12.
   */
  chipProposalReply(id: string, proposalId: string, action: "start" | "dismiss"): Promise<ChipProposal> {
    return new Promise((resolve, reject) => {
      if (this.isReady() && !supportsChipProposals(this.state.protocol)) {
        reject(new CommandError("chipProposalReply", { code: "unsupported_by_daemon" }));
        return;
      }
      const sent = this.sendCommand({ t: "chipProposalReply", reqId: "", id, proposalId, action }, (seq) => ({
        kind: "chipProposalReply",
        seq,
        sessionId: id,
        resolve,
        reject,
      }));
      if (sent === null) reject(new CommandError("chipProposalReply", { code: "not_connected" }));
    });
  }

  /**
   * Changes the permission mode of a root session, also while it runs; its chips follow. The change
   * arrives as `session` events at once; resolves once it is saved. Rejects with
   * `invalid_permission_mode`, `mode_follows_parent` (a chip: change its parent), `save_failed` (the
   * mode holds until the daemon restarts), `unknown_session`.
   */
  setPermissionMode(id: string, mode: PermissionMode): Promise<void> {
    return new Promise((resolve, reject) => {
      const sent = this.sendCommand({ t: "setPermissionMode", id, mode }, (seq) => ({ kind: "setPermissionMode", seq, sessionId: id, resolve, reject }));
      if (sent === null) reject(new CommandError("setPermissionMode", { code: "not_connected" }));
    });
  }

  /**
   * Changes the model (and maybe the connection) of session `id`, a root session or a chip (POLISH-085). Between
   * turns it applies at once, during a turn from the next one (`SessionMeta.pendingModel` until then). The change
   * arrives as a `session` event and a `modelChange` transcript entry; resolves once it is saved. Rejects with
   * `unknown_session`, `unknown_connection`, `api_key_required`, `keychain_failed`, `unknown_model`,
   * `model_not_found`, `save_failed`, `shutting_down`; with `unsupported_by_daemon` (nothing sent) when the
   * daemon is older than protocol 6: check `supportsSetModel(state.protocol)` first.
   */
  /**
   * The user picked a model (CONN-120): the daemon starts loading it when it is not in memory and its server can
   * load; `modelLoads` follows the load. Nothing without a link or with a daemon before protocol 21.
   */
  autoloadModel(ref: SessionModelRef): void {
    if (!this.isReady() || !supportsModelAutoload(this.state.protocol)) return;
    this.sendRaw({ t: "models.autoload", connectionId: ref.connectionId, modelId: ref.modelId });
  }

  setModel(id: string, ref: SessionModelRef): Promise<ModelSetResult> {
    return new Promise((resolve, reject) => {
      if (this.isReady() && !supportsSetModel(this.state.protocol)) {
        reject(new CommandError("setModel", { code: "unsupported_by_daemon" }));
        return;
      }
      const msg: ClientMessage = { t: "setModel", reqId: "", id, connectionId: ref.connectionId, modelId: ref.modelId };
      const sent = this.sendCommand(msg, (seq) => ({ kind: "setModel", seq, sessionId: id, resolve, reject }));
      if (sent === null) reject(new CommandError("setModel", { code: "not_connected" }));
    });
  }

  /**
   * Changes the role of session `id` (ROLE-186): at once between turns, else from the next turn (`pending`). A daemon
   * before protocol 46 does not know it: check `supportsRoles(state.protocol)` first.
   */
  setRole(id: string, role: RoleId): Promise<RoleSetResult> {
    return new Promise((resolve, reject) => {
      if (this.isReady() && !supportsRoles(this.state.protocol)) {
        reject(new CommandError("setRole", { code: "unsupported_by_daemon" }));
        return;
      }
      const msg: ClientMessage = { t: "setRole", reqId: "", id, role };
      const sent = this.sendCommand(msg, (seq) => ({ kind: "setRole", seq, sessionId: id, resolve, reject }));
      if (sent === null) reject(new CommandError("setRole", { code: "not_connected" }));
    });
  }

  /**
   * Sets the MCP servers turned off for session `id` (MCP-184): `off` replaces the list and applies from the next turn.
   * Resolves with the list saved. A daemon before protocol 63 does not know it: check `supportsSessionMcp(state.protocol)`.
   */
  setMcpOff(id: string, off: string[]): Promise<string[]> {
    return new Promise((resolve, reject) => {
      if (this.isReady() && !supportsSessionMcp(this.state.protocol)) {
        reject(new CommandError("setMcpOff", { code: "unsupported_by_daemon" }));
        return;
      }
      const msg: ClientMessage = { t: "setMcpOff", reqId: "", id, off };
      const sent = this.sendCommand(msg, (seq) => ({ kind: "setMcpOff", seq, sessionId: id, resolve, reject }));
      if (sent === null) reject(new CommandError("setMcpOff", { code: "not_connected" }));
    });
  }

  /**
   * Sets the threshold of session `id`'s automatic compaction, percent of the window (`COMPACT_AT_MIN` to `COMPACT_AT_MAX`).
   * A daemon before protocol 64 does not know it: check `supportsCompactAt(state.protocol)`.
   */
  setCompactAt(id: string, percent: number): Promise<number> {
    return new Promise((resolve, reject) => {
      if (this.isReady() && !supportsCompactAt(this.state.protocol)) {
        reject(new CommandError("setCompactAt", { code: "unsupported_by_daemon" }));
        return;
      }
      const msg: ClientMessage = { t: "setCompactAt", reqId: "", id, percent };
      const sent = this.sendCommand(msg, (seq) => ({ kind: "setCompactAt", seq, sessionId: id, resolve, reject }));
      if (sent === null) reject(new CommandError("setCompactAt", { code: "not_connected" }));
    });
  }

  /** Reads the permission rules now (they also stay current in `permissionRules`). */
  getPermissionRules(): Promise<PermissionRulesState> {
    return this.rulesCommand({ t: "permissions.get", reqId: "" });
  }

  /** Removes a project rule («Правила Авто»). Rejects with `unknown_rule` when it is gone. */
  removeProjectRule(project: string, ruleId: string): Promise<PermissionRulesState> {
    return this.rulesCommand({ t: "permissions.removeProjectRule", reqId: "", project, ruleId });
  }

  /** Adds a pattern (words, e.g. `npm run lint`) to Auto's allowlist or denylist. Rejects with `invalid_rule`. */
  addAutoRule(list: "allow" | "deny", pattern: string): Promise<PermissionRulesState> {
    return this.rulesCommand({ t: "permissions.addAutoRule", reqId: "", list, pattern });
  }

  /** Removes a pattern from Auto's allowlist or denylist. Rejects with `unknown_rule`. */
  removeAutoRule(list: "allow" | "deny", pattern: string): Promise<PermissionRulesState> {
    return this.rulesCommand({ t: "permissions.removeAutoRule", reqId: "", list, pattern });
  }

  /** Puts Auto's allowlist or denylist back to its built-in patterns (protocol 19). */
  resetAutoRules(list: "allow" | "deny"): Promise<PermissionRulesState> {
    return this.rulesCommand({ t: "permissions.resetAutoRules", reqId: "", list });
  }

  /** Sets the mode of new root sessions. */
  setDefaultPermissionMode(mode: PermissionMode): Promise<PermissionRulesState> {
    return this.rulesCommand({ t: "permissions.setDefaultMode", reqId: "", mode });
  }

  /** A `permissions.*` command; `config_write_failed` rejects it (the change holds until restart). */
  private rulesCommand(msg: Extract<ClientMessage, { t: `permissions.${string}` }>): Promise<PermissionRulesState> {
    return new Promise((resolve, reject) => {
      const sent = this.sendCommand(msg, (seq) => ({ kind: msg.t, seq, resolve, reject }));
      if (sent === null) reject(new CommandError(msg.t, { code: "not_connected" }));
    });
  }

  // ---- model profiles (SPEC 4.3) ----

  /** Every stored profile now. `profiles` in the state is kept current anyway. */
  listProfiles(): Promise<ModelProfileEntry[]> {
    return new Promise((resolve, reject) => {
      const sent = this.sendCommand({ t: "profiles.list", reqId: "" }, (seq) => ({ kind: "profiles.list", seq, resolve, reject }));
      if (sent === null) reject(new CommandError("profiles.list", { code: "not_connected" }));
    });
  }

  /**
   * A model's profile (`{}`: none) and its defaults, for the settings form. Fails with
   * `unknown_connection` or `unknown_model` (a cloud model pi-ai does not know).
   */
  getProfile(connectionId: string, modelId: string): Promise<ProfileView> {
    return this.profileCommand("profiles.get", { t: "profiles.get", reqId: "", connectionId, modelId });
  }

  /**
   * Changes a model's profile: absent fields stay, `null` goes back to the default. Sessions and chips on
   * the model use it from their next turn. Fails with `profile_invalid` (params.field),
   * `unknown_connection`, `unknown_model` or `config_write_failed`.
   */
  setProfile(connectionId: string, modelId: string, changes: ModelProfileInput): Promise<ProfileView> {
    return this.profileCommand("profiles.set", { t: "profiles.set", reqId: "", connectionId, modelId, changes });
  }

  /** Drops a model's profile: back to the defaults from its next turn. */
  resetProfile(connectionId: string, modelId: string): Promise<ProfileView> {
    return this.profileCommand("profiles.reset", { t: "profiles.reset", reqId: "", connectionId, modelId });
  }

  private profileCommand(kind: "profiles.get" | "profiles.set" | "profiles.reset", msg: ClientMessage): Promise<ProfileView> {
    return new Promise((resolve, reject) => {
      const sent = this.sendCommand(msg, (seq) => ({ kind, seq, resolve, reject }));
      if (sent === null) reject(new CommandError(kind, { code: "not_connected" }));
    });
  }

  // ---- model scan and server discovery (SPEC 4.2) ----

  /**
   * Scans connection `id`'s models now ("Обновить"): LM Studio's native list (type, quantization, size,
   * context, capabilities, loaded instances), else the server's `GET /models`, cloud from pi-ai's catalog.
   * `connectionModels` in the state is updated too. A server that is off answers `online: false`, with a
   * `hint` when the daemon can tell why (`lmstudio_server_off`, `llama_app_off`, `auth_required`).
   */
  scanModels(id: string): Promise<ConnectionModels> {
    return new Promise((resolve, reject) => {
      const sent = this.sendCommand({ t: "connections.models", reqId: "", id }, (seq) => ({ kind: "connections.models", seq, resolve, reject }));
      if (sent === null) reject(new CommandError("connections.models", { code: "not_connected" }));
    });
  }

  /**
   * The model menu or the new session form opened (CONN-134): the daemon looks at once whether a model server
   * that was off answers now (or one that answered went away); `discovery` and `connectionModels` follow when
   * something changed. Nothing without a link or with a daemon before protocol 29.
   */
  recheckServers(): void {
    if (!this.isReady() || !supportsServerRecheck(this.state.protocol)) return;
    this.sendRaw({ t: "servers.recheck" });
  }

  /** Looks for model servers on `127.0.0.1` again ("Найти серверы снова"). `discovery` in the state is updated too. */
  findServers(): Promise<{ servers: DiscoveredServer[]; hints: ServerHint[] }> {
    return new Promise((resolve, reject) => {
      const sent = this.sendCommand({ t: "discovery.scan", reqId: "" }, (seq) => ({ kind: "discovery.scan", seq, resolve, reject }));
      if (sent === null) reject(new CommandError("discovery.scan", { code: "not_connected" }));
    });
  }

  /**
   * Looks for model servers on the local network (CONN-252), only when the user asks: `lanScan` in the state follows
   * it. False: no link, or a daemon before protocol 61.
   */
  scanLan(): boolean {
    if (!this.isReady() || !supportsLan(this.state.protocol)) return false;
    this.sendRaw({ t: "discovery.lan" });
    return true;
  }

  /** Ends the search on the local network; what it found stays in `lanScan`. */
  cancelLanScan(): void {
    if (!this.isReady() || !supportsLan(this.state.protocol)) return;
    this.sendRaw({ t: "discovery.lanCancel" });
  }

  /**
   * Loads a model on an LM Studio connection (`ConnectionModels.canLoad`), with `contextLength` when given;
   * may take minutes. Resolves after `connectionModels` shows it loaded. Fails with
   * `model_control_unsupported`, `model_not_found`, `model_load_failed` (detail), `connection_auth_failed`
   * or `llm_unreachable`.
   */
  loadModel(connectionId: string, modelId: string, contextLength?: number): Promise<LoadResult> {
    return new Promise((resolve, reject) => {
      const msg: ClientMessage = { t: "models.load", reqId: "", connectionId, modelId };
      if (contextLength !== undefined) msg.contextLength = contextLength;
      const sent = this.sendCommand(msg, (seq) => ({ kind: "models.load", seq, resolve, reject }));
      if (sent === null) reject(new CommandError("models.load", { code: "not_connected" }));
    });
  }

  /** Unloads one instance, or every loaded instance of a model, from an LM Studio connection. Resolves with the instances unloaded. */
  unloadModel(connectionId: string, target: UnloadTarget): Promise<string[]> {
    return new Promise((resolve, reject) => {
      const msg: ClientMessage = { t: "models.unload", reqId: "", connectionId, ...target };
      const sent = this.sendCommand(msg, (seq) => ({ kind: "models.unload", seq, resolve, reject }));
      if (sent === null) reject(new CommandError("models.unload", { code: "not_connected" }));
    });
  }

  /**
   * Puts the rejection of an awaited command (`rename`, `delete`, ...) into `errors`, so a caller
   * that keeps its own UI open for a retry still shows the failure with the others. Only a
   * `CommandError` is recorded; returns whether it was. `sessionId` names the session the command
   * was about.
   */
  reportError(err: unknown, sessionId?: string): boolean {
    if (!(err instanceof CommandError)) return false;
    this.pushError(err.error, err.command, sessionId);
    return true;
  }

  /** Removes an entry from `errors` (the UI showed it). */
  dismissError(entryId: number): void {
    const errors = this.state.errors.filter((e) => e.id !== entryId);
    if (errors.length !== this.state.errors.length) this.update({ errors });
  }
}

/** A compaction that failed because it could remove nothing: no old turns, or too little gain. */
function nothingRemoved(error: ClientError): boolean {
  return error.code === "nothing_to_compact" || (error.code === "compaction_failed" && error.params?.reason === "no_gain");
}

/** The daemon's title rule (`normalizeTitle` in daemon/src/sessions.ts): trimmed, line breaks as spaces. */
function normalizeTitle(title: string): string {
  return title.replace(/[\r\n]+/g, " ").trim();
}

/**
 * Key of a tool call in `TranscriptState.toolCalls`: models may reuse call ids across replies, and some servers
 * give several calls of one reply the same id (or ""). `nth` counts the calls before it in its reply with the
 * same id: the first keeps the plain `<messageIndex>:<id>`, a repeat is `<messageIndex>.<nth>:<id>`. Every key
 * ends with `:<id>`.
 */
export function toolCallKey(messageIndex: number, toolCallId: string, nth = 0): string {
  return nth === 0 ? `${messageIndex}:${toolCallId}` : `${messageIndex}.${nth}:${toolCallId}`;
}

/** The keys of a reply's calls, in order (`toolCallKey` with each call's repeat count). */
export function toolCallKeys(messageIndex: number, calls: readonly { id: string }[]): string[] {
  const seen = new Map<string, number>();
  return calls.map((c) => {
    const nth = seen.get(c.id) ?? 0;
    seen.set(c.id, nth + 1);
    return toolCallKey(messageIndex, c.id, nth);
  });
}

/**
 * A call id to the keys of its calls without a result, oldest first. The daemon runs a reply's calls one
 * after another and answers them in order, so the n-th result with an id answers the n-th call with it.
 */
type UnresolvedCalls = Map<string, string[]>;

/**
 * Folds the message at `index` into the tool call table, in place (callers pass their own copy).
 * `unresolved` maps a call id to the keys of its calls without a result, so a result goes to the call
 * it answers even when a model reuses ids (across replies or in one). A call starts as `running`; its
 * result makes it `done` or `error`. A call of a reply that failed or was stopped never runs: `error`,
 * no result.
 */
function foldToolMessage(
  calls: Record<string, ToolCallState>,
  unresolved: UnresolvedCalls,
  m: ChatMessage,
  index: number,
  live?: ReadonlyMap<string, readonly NestedCallState[]>,
): Record<string, ToolCallState> {
  if (m.role === "assistant") {
    const keys = toolCallKeys(index, m.toolCalls);
    // A new reply's calls are the ones its results answer: older calls with the same ids never got theirs.
    for (const tc of m.toolCalls) unresolved.delete(tc.id);
    m.toolCalls.forEach((tc, at) => {
      const key = keys[at]!;
      calls[key] = { key, id: tc.id, messageIndex: index, name: tc.name, args: tc.args, status: m.error ? "error" : "running", ...(tc.mcp ? { mcp: tc.mcp } : {}) };
      if (m.error) return;
      const queue = unresolved.get(tc.id);
      if (queue) queue.push(key);
      else unresolved.set(tc.id, [key]);
    });
  } else if (m.role === "toolResult") {
    const queue = unresolved.get(m.toolCallId);
    const key = queue?.[0];
    const prev = key === undefined ? undefined : calls[key];
    if (!prev || key === undefined) return calls;
    queue!.shift();
    if (queue!.length === 0) unresolved.delete(m.toolCallId);
    const next: ToolCallState = { ...prev, status: m.isError ? "error" : "done", result: m.text, resultIndex: index };
    if (m.images?.length) next.images = m.images;
    if (!next.mcp && m.mcp) next.mcp = m.mcp;
    if (m.truncated) next.truncated = m.truncated;
    else delete next.truncated;
    if (m.answer) next.answer = m.answer;
    if (m.asked) next.asked = m.asked;
    if (m.answeredBy) next.answeredBy = m.answeredBy;
    if (m.plan) next.plan = m.plan;
    if (m.chipProposal) next.chipProposal = m.chipProposal;
    if (m.summary) next.summary = m.summary;
    if (m.memory) next.memory = m.memory;
    if (m.chatHits) next.chatHits = m.chatHits;
    if (m.chatRead) next.chatRead = m.chatRead;
    if (m.webSearch) next.webSearch = m.webSearch;
    if (m.webFetch) next.webFetch = m.webFetch;
    if (m.browser) next.browser = m.browser;
    if (m.htmlLint) next.htmlLint = m.htmlLint;
    else delete next.htmlLint;
    const nested = resultCalls(m.calls, live?.get(m.toolCallId) ?? prev.calls);
    if (nested) next.calls = nested;
    else delete next.calls;
    calls[key] = next;
  }
  return calls;
}

/**
 * The calls of a finished `script`: its result's list, with the full arguments the live events gave (the
 * result has them shortened). Without a list in the result (an older daemon), what was seen live, with the
 * calls that never ended marked failed.
 */
function resultCalls(result: NestedToolCall[] | undefined, live: readonly NestedCallState[] | undefined): NestedCallState[] | undefined {
  if (!result) return live?.length ? live.map((c) => (c.status === "running" ? { ...c, status: "error" } : c)) : undefined;
  if (result.length === 0) return undefined;
  const seen = new Map((live ?? []).map((c) => [c.id, c]));
  return result.map((c) => {
    const args = seen.get(c.id)?.args;
    return {
      id: c.id,
      name: c.name,
      args: args || c.args,
      status: c.ok ? "done" : "error",
      ...(c.error !== undefined ? { error: c.error } : {}),
      ...(c.mcp ? { mcp: c.mcp } : {}),
      ...(c.result !== undefined ? { result: c.result } : {}),
      ...(c.resultBytes !== undefined ? { resultBytes: c.resultBytes } : {}),
    };
  });
}

/** The folders of an MCP command: `configCwd` goes only with `cwd` (the daemon refuses it alone). */
function folderArgs(cwd: string | undefined, configCwd: string | undefined): { cwd?: string; configCwd?: string } {
  if (cwd === undefined) return {};
  return configCwd !== undefined ? { cwd, configCwd } : { cwd };
}

/** Arguments of a live nested call as JSON text. */
function argsText(args: unknown): string {
  if (args === undefined) return "";
  // A nested call's long arguments come as their head, already text (MCP-054).
  if (typeof args === "string") return args;
  try {
    return JSON.stringify(args) ?? "";
  } catch {
    return String(args);
  }
}

const BUSY_STATUSES: readonly SessionMeta["status"][] = ["running", "queued", "waiting"];

/**
 * Once a session stopped, finished or failed, no call of it is still executing (a daemon that
 * died mid-tool restores the session as `stopped` with the call unanswered): those become `error`.
 */
function settleToolCalls(
  calls: Readonly<Record<string, ToolCallState>>,
  status: SessionMeta["status"],
): Readonly<Record<string, ToolCallState>> {
  if (status === "running" || status === "queued" || status === "waiting") return calls;
  let next: Record<string, ToolCallState> | undefined;
  for (const [key, call] of Object.entries(calls)) {
    if (call.status !== "running") continue;
    next ??= { ...calls };
    next[key] = { ...call, status: "error", ...(call.calls ? { calls: call.calls.map((c) => (c.status === "running" ? { ...c, status: "error" as const } : c)) } : {}) };
  }
  return next ?? calls;
}

export function createDaemonClient(opts: DaemonClientOptions): DaemonClient {
  return new DaemonClient(opts);
}

/** Compaction settings with a method: a daemon from before COMPACT-058 sends none, which means `summary`. */
function withMethod(settings: CompactionSettings): CompactionSettings {
  return settings.method ? settings : { ...settings, method: "summary" };
}

/** `waiting` without the first message like `message` (same time and text), or `waiting` itself when none is. */
function withoutWaiting(waiting: readonly ChatMessage[] | undefined, message: Extract<ChatMessage, { role: "user" }>): readonly ChatMessage[] | undefined {
  if (!waiting) return waiting;
  const at = waiting.findIndex((w) => w.role === "user" && w.timestamp === message.timestamp && w.text === message.text);
  return at < 0 ? waiting : [...waiting.slice(0, at), ...waiting.slice(at + 1)];
}
