// Public state and option types of the daemon client.
// Wire types come from the daemon's protocol module (type-only import, no copies).
import type { ProtocolState } from "@code-gremlin/daemon/src/protocol-compat.ts";
import type {
  ChatMessage,
  CompactionFallback,
  CompactionMethodId,
  CompactionSettings,
  CompactionTrigger,
  ConnectionInfo,
  ConnectionModels,
  ConnectorInfo,
  DiscoveredServer,
  LanScan,
  ErrorCode,
  McpScope,
  McpServerInfo,
  McpServerState,
  McpToolInfo,
  McpToolRef,
  McpToolSettings,
  ToolResultImage,
  ToolResultTruncation,
  QuestionAnswer,
  QuestionAnsweredBy,
  AskedQuestion,
  Chapter,
  PlanStep,
  PlanStepStatus,
  TaskPlan,
  ChipProposal,
  ChipProposalStatus,
  SubagentInfo,
  SubagentStatus,
  TurnSummary,
  MemoryWrite,
  ChatHit,
  MemoryIndexState,
  MemoryFileName,
  MemoryFileState,
  MemorySettings,
  WebSettings,
  ToolCallProgress,
  ToolGroupName,
  ToolGroupsSettings,
  ImageGenSettings,
  ImageServersState,
  RoleInfo,
  ToolGroupUsage,
  WebSearchHit,
  WebSearchResult,
  WebFetchResult,
  WebTaintSource,
  BrowserActionRequest,
  BrowserActionResult,
  BrowserCallInfo,
  ModelInfo,
  ModelLoadState,
  ModelProfile,
  ModelProfileDefaults,
  ModelProfileEntry,
  Params,
  PermissionRulesState,
  ServerHint,
  SessionMeta,
  HtmlLintSummary,
  DevServerInfo,
  CanvasDoc,
} from "@code-gremlin/daemon/src/protocol.ts";

export type { RoleChangeReason, RoleId, RoleInfo, RoleSessionKind, RoleSwitchDecision, RoleSwitchOutcome, RoleSwitchRequest, RoleWrites } from "@code-gremlin/daemon/src/protocol.ts";

export type { ImageGenSettings, ImageInstallInfo, ImageModelInfo, ImageServerInfo, ImageServersState } from "@code-gremlin/daemon/src/protocol.ts";

export type { BlockShape, CanvasBlock, CanvasDoc, CanvasEdge, CanvasFileInfo, CanvasFrame, CanvasNode, CanvasOp } from "@code-gremlin/daemon/src/protocol.ts";

export type {
  ChangedFile,
  DiffHunk,
  DiffLine,
  FileDiff,
  SessionChanges,
  CompactionFallback,
  CompactionInfo,
  CompactionMethodId,
  JevCompactionStats,
  CompactionSettings,
  CompactionTrigger,
  ContextCategories,
  ContextUsage,
  BranchSetStatus,
  BranchStatus,
  CacheRetention,
  ChatMessage,
  ClientMessage,
  ConnectionInfo,
  ConnectionInput,
  ConnectorAuth,
  ConnectorInfo,
  ConnectorStatus,
  ConnectionModels,
  ConnectionTestResult,
  ConnectionType,
  ConversationFormat,
  ChatCompat,
  McpScope,
  McpServerInfo,
  McpServerInput,
  McpServerState,
  McpStatus,
  McpToolAnnotations,
  McpToolInfo,
  McpToolMode,
  McpToolSettings,
  McpCallRef,
  McpToolRef,
  NestedToolCall,
  ToolResultImage,
  ToolResultTruncation,
  McpTransport,
  EditMode,
  MessagesCompat,
  ModelProfile,
  ModelProfileDefaults,
  ModelProfileEntry,
  ModelProfileInput,
  ProfileCompat,
  ResponsesCompat,
  DiscoveredServer,
  LanScan,
  ErrorCode,
  Isolation,
  MessageOrigin,
  MessageSource,
  ModelCapabilities,
  ModelInfo,
  ModelInstance,
  ModelLoadState,
  Params,
  PermissionDecision,
  PermissionMode,
  PermissionOutcome,
  PermissionReason,
  PermissionReasonCode,
  PermissionRequest,
  PermissionRule,
  PermissionRulesState,
  ProjectRule,
  QuestionAnswer,
  QuestionAnsweredBy,
  AskedQuestion,
  Chapter,
  PlanStep,
  PlanStepStatus,
  TaskPlan,
  ChipProposal,
  ChipProposalStatus,
  SubagentInfo,
  SubagentStatus,
  TurnSummary,
  MemoryWrite,
  ChatHit,
  MemoryIndexState,
  MemoryFileName,
  MemoryFileState,
  MemorySettings,
  WebSettings,
  ToolCallProgress,
  ToolGroupName,
  ToolGroupsSettings,
  ToolGroupUsage,
  WebSearchHit,
  WebSearchResult,
  WebFetchResult,
  WebTaintSource,
  BrowserActionRequest,
  BrowserActionResult,
  BrowserCallInfo,
  QuestionOutcome,
  QuestionRequest,
  QueueReason,
  QueueReasonCode,
  ServerHint,
  ServerKind,
  ServerMessage,
  SessionMeta,
  SessionModelRef,
  SessionStatus,
  PromptImage,
  UserImage,
  DevServerInfo,
  DevServerStatus,
  StopInfo,
  StopReasonCode,
  TokenUsage,
  TurnStats,
  LengthCut,
  TurnChanges,
  UserError,
} from "@code-gremlin/daemon/src/protocol.ts";

/** An image of a session's user messages as `image.read` answers (POLISH-176). */
export interface SessionImage {
  name: string;
  mimeType: string;
  data: string;
}

/** A waiting message taken back (POLISH-244, `removeWaiting`): its text and its pictures with their data, for the input. */
export interface RemovedWaiting {
  text: string;
  images: SessionImage[];
  /** The daemon could not save the session without it: after a daemon restart the message may come back (REL-242). */
  saveFailed?: true;
}

/**
 * Error codes the client produces itself, next to the daemon's `ErrorCode`.
 * Like daemon codes, the UI turns them into text (SPEC 8.1).
 */
export type ClientOnlyErrorCode =
  /** The command was issued while the client had no ready connection. */
  | "not_connected"
  /** The connection dropped before the daemon answered the command; its outcome is unknown. */
  | "connection_lost"
  /**
   * The daemon is too old for what the command asks (e.g. `create` with a `connectionId` or a
   * `permissionMode` before M4: it would ignore them, run on its own server and in Bypass; a connection's
   * `kind` before protocol 2). Nothing was sent.
   */
  | "unsupported_by_daemon"
  /** An MCP sign-in URL that is not http(s) (MCP-055): the UI does not open it. */
  | "mcp_login_url_invalid";

export type ClientErrorCode = ErrorCode | ClientOnlyErrorCode;

/** A user-facing error from the daemon or from the client: a code plus params, never text. */
export interface ClientError {
  code: ClientErrorCode;
  params?: Params;
  /** Raw diagnostic text (not localized). */
  detail?: string;
}

/** Why the client is not connected and will not retry on its own. */
export type OfflineReason =
  /** The daemon refused the token (`auth_failed`). A new token is needed. */
  | "auth_failed"
  /** `stop()` was called. */
  | "stopped";

/** Why the last connection attempt or connection ended, while the client retries. */
export type RetryReason =
  /** The socket never opened (daemon not running, port closed). */
  | "connect_failed"
  /** An open connection closed. */
  | "connection_lost";

/** State of the link to the daemon (DESIGN-SPEC 9.3). */
export type ConnectionState =
  /** Not started yet. */
  | { status: "idle" }
  /** An attempt is in progress: socket opening or waiting for `init`. `attempt` counts from 1 since the last success. */
  | { status: "connecting"; attempt: number }
  /** `init` received: state is current and commands are accepted. */
  | { status: "connected" }
  /** Waiting before the next attempt. `nextAttemptAt` is a `Date.now()` timestamp. */
  | { status: "reconnecting"; attempt: number; nextAttemptAt: number; reason: RetryReason }
  /** No connection and no automatic retry. */
  | { status: "offline"; reason: OfflineReason };

/** Models and the model server state, from `init` and then every `models` message. */
export interface ModelsState {
  /** False until the first `init`. */
  loaded: boolean;
  models: readonly ModelInfo[];
  /** Model `create` uses when it names none. */
  defaultModel: string | null;
  /** LLM server address (for "server X does not answer" texts). */
  llmUrl: string | null;
  /** The model server answers (the dot next to the model, DESIGN-SPEC 7.5, 9.2). False until `init`. */
  llmOnline: boolean;
}

/** Provider connections (SPEC 4.1), from `init` and then every `connections` message. */
/** How the daemon's protocol version compares with this client's (POLISH-065); shared with the CLI. */
export type { ProtocolMatch, ProtocolState } from "@code-gremlin/daemon/src/protocol-compat.ts";

export interface ConnectionsState {
  /** False until the first `init` (and with a daemon from before M4, which sends none). */
  loaded: boolean;
  list: readonly ConnectionInfo[];
  /** The connection `create` uses when it names none; `models` is about this one. Null until loaded. */
  defaultConnectionId: string | null;
}

/**
 * MCP servers (MCP-047). `servers`: the global ones, from `listMcpServers()` without a folder and every
 * `mcpServers` broadcast (a change of the global list). `status`: the last `mcpStatus` of every instance
 * by `mcpStatusKey(name, scope, root)`; an instance not there has not changed since the client connected.
 */
export interface McpState {
  /** False until the first global list arrives. */
  loaded: boolean;
  servers: readonly McpServerInfo[];
  status: Readonly<Record<string, McpStatusEntry>>;
  /** How MCP tools reach the model (MCP-048): from `mcpSettings()` and every change broadcast; null until then. */
  settings: McpToolSettings | null;
  /**
   * OAuth logins (MCP-049) by `loginId`: this client's from `loginMcpServer` (pending until the browser
   * comes back) and every `mcpLoginResult` the daemon sends (also other clients' logins).
   */
  logins: Readonly<Record<string, McpLoginEntry>>;
}

export interface McpLoginEntry {
  loginId: string;
  name: string;
  scope: McpScope;
  /** A project server's project; null for a global one (and while pending). */
  project: string | null;
  status: "pending" | "done" | "failed";
  /** With `failed`: `mcp_oauth_denied`, `mcp_oauth_failed`, `mcp_oauth_unreachable`, `mcp_oauth_timeout`, `mcp_oauth_cancelled`. */
  error?: ClientError;
}

/** Answer of `loginMcpServer`: open `url` in the browser; the end shows in `mcp.logins[loginId]`. */
export interface ConnectorsState {
  /** False until the first list arrives (and with a daemon from before LINK-104). */
  loaded: boolean;
  list: readonly ConnectorInfo[];
}

/**
 * What `connectConnector` started (LINK-104): open `url` in the browser. A device flow (LINK-107, GitHub) also has
 * `device`: the code the user enters at its `verificationUri` (also `url`) before `expiresAt` (ms since epoch).
 */
export interface ConnectorLoginStart {
  id: string;
  loginId: string;
  url: string;
  device?: { userCode: string; verificationUri: string; expiresAt: number };
}

export interface McpLoginStart {
  loginId: string;
  name: string;
  scope: McpScope;
  url: string;
}

export interface McpStatusEntry {
  name: string;
  scope: McpScope;
  /** The instance's folder; null for a global HTTP server and the folder-less instance of a global stdio one. */
  root: string | null;
  state: McpServerState;
}

/** A server list for a folder (answer of `listMcpServers`, `approveMcpServer`, `revokeMcpServer`). */
/** The settings MCP servers as one JSON text (MCP-182, `mcp.json`). */
export interface McpJson {
  text: string;
  /** Passed back with `saveMcpJson`: a change made meanwhile fails it with `mcp_json_stale`. */
  version: string;
  /** Names of connectors' entries the text leaves out. */
  connectors: string[];
}

/** What `saveMcpJson` changed (with `dryRun`: would change): server names. */
export interface McpJsonChanges {
  added: string[];
  changed: string[];
  removed: string[];
}

export interface McpServerList {
  servers: McpServerInfo[];
  /** With a folder: its project (main folder of the repository) and its root (where `.mcp.json` is read). */
  project?: string;
  root?: string;
  /** Where the project's `.mcp.json` was read when not in `root` (MCP-055: a chip reads its parent's). */
  configRoot?: string;
  /** The folder's `.mcp.json` could not be read; only global servers are listed. */
  projectError?: ClientError;
}

/** Answer of `mcpTools`. */
export interface McpToolsResult {
  name: string;
  scope: McpScope;
  root?: string;
  tools: McpToolInfo[];
}

/** Model profiles (SPEC 4.3), from `init` and then every `profiles` message. */
export interface ProfilesState {
  /** False until the first `init` (and with a daemon from before CONN-036, which sends none). */
  loaded: boolean;
  /** Stored profiles; a model not listed runs on its defaults (`getProfile` tells them). */
  list: readonly ModelProfileEntry[];
}

/** A model's profile and what it uses where the profile sets nothing (answer of the profile commands). */
export interface ProfileView {
  connectionId: string;
  modelId: string;
  /** `{}`: no profile. */
  profile: ModelProfile;
  /** Absent only after `resetProfile` of a model its connection no longer knows (the reset succeeded). */
  defaults?: ModelProfileDefaults;
}

/**
 * Model servers found on `127.0.0.1` (SPEC 4.2). Show servers without `connectionId` apart from the
 * connections, with an "add" action (`addConnection({ type, url })`); `hints` are installed servers that
 * are off.
 */
export interface DiscoveryState {
  /** False until the daemon has sent a search result. */
  loaded: boolean;
  servers: readonly DiscoveredServer[];
  hints: readonly ServerHint[];
}

/** The assistant reply being streamed right now. */
export interface StreamingReply {
  text: string;
  thinking: string;
  /**
   * The tool calls the reply is writing (POLISH-175), in the order they began: each its tool, the size of its
   * arguments so far and the file it names; `done` once the call is whole. The reply's message (with their cards)
   * ends the stream. Absent: none.
   */
  toolCalls?: readonly ToolCallProgress[];
}

export type ToolCallStatus = "running" | "done" | "error";

/** One tool call of the open session. */
export interface ToolCallState {
  /** Key in `TranscriptState.toolCalls`: `toolCallKey(messageIndex, id, nth)` (`toolCallKeys` for a reply). */
  key: string;
  /** Tool call id from the model (not unique: some models reuse ids across replies, some servers in one reply). */
  id: string;
  /** Index in `TranscriptState.messages` of the assistant message that made the call. */
  messageIndex: number;
  /** Index in `TranscriptState.messages` of its result, once it has one. */
  resultIndex?: number;
  name: string;
  args: unknown;
  /**
   * `running` until its result arrives; `error` when the result is an error, or when the reply that
   * made the call failed or was stopped, or when the session ended without its result (then the
   * call never finished and has no `result`).
   */
  status: ToolCallStatus;
  /** Result text, once finished. */
  result?: string;
  /** Images of the result (MCP-055), bounded by the daemon; one without `data` is too large to show. */
  images?: readonly ToolResultImage[];
  /** An MCP tool call (MCP-055): its server and the tool's own name, from the daemon (never parsed from `name`). */
  mcp?: McpToolRef;
  /**
   * The model got the result cut (COMPACT-063): its step did not fit the model's window. `result` is still the
   * whole result. From the result (`ChatMessage.truncated`) or later live (`toolResultTruncated`).
   */
  truncated?: ToolResultTruncation;
  /** An `ask_user` call (CHAT-097): the user's answer, from its result (`ChatMessage.answer`). */
  answer?: QuestionAnswer;
  /** With `answer`: the question as the daemon asked it (`ChatMessage.asked`). */
  asked?: AskedQuestion;
  /** An answered `ask_parent` call (TALK-121, protocol 23): who answered (`ChatMessage.answeredBy`). */
  answeredBy?: QuestionAnsweredBy;
  /** An `update_plan` call (CHAT-098): the plan it set, from its result (`ChatMessage.plan`). */
  plan?: PlanStep[];
  /** A `propose_chip` call (CHAT-099): the id of the proposal it made (`ChatMessage.chipProposal`). */
  chipProposal?: string;
  /** A `turn_summary` call (CHAT-100): the summary as the daemon checked it, from its result (`ChatMessage.summary`). */
  summary?: TurnSummary;
  /** A `memory_write` call (MEM-128, protocol 26): what it saved, from its result (`ChatMessage.memory`). */
  memory?: MemoryWrite;
  /** A `chats_search` call (MEM-129, protocol 27): the pieces found, from its result (`ChatMessage.chatHits`). */
  chatHits?: ChatHit[];
  /** A `chat_read` call (MEM-129, protocol 27): the chat it read, from its result (`ChatMessage.chatRead`). */
  chatRead?: { chatId: string; title: string };
  /** A `web_search` call (WEB-136, protocol 30): the query and results, from its result (`ChatMessage.webSearch`). */
  webSearch?: WebSearchResult;
  /** A `web_fetch` call (WEB-136, protocol 30): what it read, from its result (`ChatMessage.webFetch`). */
  webFetch?: WebFetchResult;
  /** A `browser_*` call (BRW-157, protocol 37): what it did and on which page, from its result (`ChatMessage.browser`). */
  browser?: BrowserCallInfo;
  /**
   * The HTML linter's findings of a `write` / `edit` of a `.html` file (DES-143, protocol 34), from its result
   * (`ChatMessage.htmlLint`): how many, of them P0, the rule ids. Absent for a clean file or an older daemon.
   */
  htmlLint?: HtmlLintSummary;
  /**
   * A `script` call (Code Mode, MCP-050): the calls it made, in order. Live from `toolStart`/`toolEnd` while
   * it runs, then from its result (`ChatMessage.calls`), also after a reload. Absent when it made none.
   */
  calls?: readonly NestedCallState[];
}

/** A call a `script` made (MCP-050), as the transcript shows it. */
export interface NestedCallState {
  /** `<script call id>.<n>`: a permission request names it in `toolCallId`. */
  id: string;
  /** The tool's name as a direct call has it: `read`, `bash`, ..., `mcp__<server>__<tool>`. */
  name: string;
  /** Arguments as JSON text: in full while live; from the script's result, the daemon's short form (long strings cut). */
  args: string;
  status: ToolCallStatus;
  /** First line of the error of a failed call (English, from the tool). */
  error?: string;
  /** An MCP tool: its server and the tool's own name, from the daemon (`toolStart`, the script's result). */
  mcp?: McpToolRef;
  /**
   * What the call gave the script (MCP-055), cut by the daemon; absent for a failed call, a call still running,
   * or once the script's results used up their budget. `resultBytes`: the whole text's size when cut or left out.
   */
  result?: string;
  resultBytes?: number;
}

/** Transcript of the open session. */
export interface TranscriptState {
  sessionId: string;
  /**
   * `loading`: waiting for `snapshot` (after `open` or a reconnect; `messages` may hold the stale copy).
   * `ready`: `messages` is current and updates live. `error`: the daemon refused `open` (see `error`).
   */
  status: "loading" | "ready" | "error";
  error?: ClientError;
  /** Finished messages, in order. */
  messages: readonly ChatMessage[];
  /**
   * Messages sent to the session that the model has not read yet (POLISH-121), in the order it reads them:
   * shown after the transcript, muted. Absent or empty: none (a daemon before protocol 20 sends none).
   */
  waiting?: readonly ChatMessage[];
  /**
   * The reply being streamed, or null. Partial text is shown only for streams whose start this
   * client saw: a stream already running when the client (re)connected appears once it finishes.
   */
  streaming: StreamingReply | null;
  /** Tool calls by `toolCallKey(messageIndex, id, nth)`, from the assistant messages and the tool results. */
  toolCalls: Readonly<Record<string, ToolCallState>>;
}

export type CommandName =
  | "create"
  | "startChip"
  | "open"
  | "prompt"
  | "abort"
  | "resume"
  | "delete"
  | "rename"
  | "refreshModels"
  | "branchStatus"
  | "merge"
  | "gitInit"
  | "connections.list"
  | "connections.add"
  | "connections.update"
  | "connections.remove"
  | "connections.test"
  | "permissionReply"
  | "questionReply"
  | "roleSwitchReply"
  | "chipProposalReply"
  | "setPermissionMode"
  | "setModel"
  | "setRole"
  | "setMcpOff"
  | "setCompactAt"
  | "permissions.get"
  | "permissions.removeProjectRule"
  | "permissions.addAutoRule"
  | "permissions.removeAutoRule"
  | "permissions.resetAutoRules"
  | "permissions.setDefaultMode"
  | "profiles.list"
  | "profiles.get"
  | "profiles.set"
  | "profiles.reset"
  | "connections.models"
  | "discovery.scan"
  | "models.load"
  | "models.unload"
  | "mcp.list"
  | "mcp.add"
  | "mcp.update"
  | "mcp.remove"
  | "mcp.json"
  | "mcp.saveJson"
  | "mcp.restart"
  | "mcp.approveProject"
  | "mcp.revokeProject"
  | "mcp.tools"
  | "mcp.settings"
  | "mcp.login"
  | "mcp.cancelLogin"
  | "mcp.logout"
  | "connectors.list"
  | "connectors.connect"
  | "connectors.setToken"
  | "connectors.disconnect"
  | "compact"
  | "compaction.settings"
  | "memory.settings"
  | "memory.reindex"
  | "memory.file"
  | "image.read"
  | "waiting.remove"
  | "web.settings"
  | "toolGroups.settings"
  | "imageGen.settings"
  | "imageServers.list"
  | "imageServers.start"
  | "imageServers.stop"
  | "web.test"
  | "openrouter.key"
  | "openrouter.key.set"
  | "openrouter.key.delete"
  | "openrouter.key.test"
  | "changes"
  | "changes.diff"
  | "changes.revert"
  | "changes.commit"
  | "changes.suggestMessage"
  | "canvas.list"
  | "canvas.read"
  | "canvas.update";

/** Outcome of `commitChanges` (PANEL-093): the new commit and the changes after it. */
export interface CommitResult {
  commit: string;
  changes: import("@code-gremlin/daemon/src/protocol.ts").SessionChanges;
}

/** Outcome of `loadModel`: the new instance (what `unloadModel` takes). */
export interface LoadResult {
  instanceId: string;
  /** The context size it was loaded with, when the call set one. */
  contextLength?: number;
}

/** What `unloadModel` unloads: one instance, or every loaded instance of a model. */
export type UnloadTarget = { instanceId: string } | { modelId: string };

/** Outcome of `merge`: the chip's branch went into the parent's branch. */
export interface MergeResult {
  /** The chip's branch. */
  branch: string;
  /** The parent's branch; null when the parent's folder is on a detached HEAD. */
  into: string | null;
  /** HEAD of the parent's worktree after the merge. */
  commit: string;
  /** Nothing was merged: the parent already had every commit. */
  upToDate: boolean;
}

/** Outcome of `gitInit`. */
export interface GitInitResult {
  /** The folder, as the daemon saw it (absolute). */
  cwd: string;
  /** The "Initial commit". */
  commit: string;
}

/** Options of `delete` (worktree sessions; in-place sessions ignore them). */
export interface DeleteOptions {
  /** Remove the worktree, uncommitted changes included. Default true. */
  removeWorktree?: boolean;
  /**
   * A session without a folder (POLISH-078): remove its own folder with its files; say so in the dialog.
   * Default false: the folder stays.
   */
  removeScratch?: boolean;
  /** Delete the branch even when unmerged. Default false. Ask `branchStatus` first to warn. */
  removeBranch?: boolean;
  /**
   * Also delete the session's chips (transcripts, and worktrees and branches by the flags above).
   * Without it a session with chips is refused with `has_chips` (params: `id`, `count`): the dialog
   * must name the chips first (DESIGN-SPEC 10). Default false.
   */
  withChips?: boolean;
  /**
   * With `withChips`: the ids of the chips the dialog named. If the session's chips are no longer exactly
   * these (one started or went meanwhile), the daemon refuses with `has_chips` and deletes nothing.
   */
  chipIds?: readonly string[];
}

/** An error nobody awaits: from `prompt`/`abort`, or a daemon error without a request. */
export interface ErrorEntry {
  /** Unique within the client, for `dismissError`. */
  id: number;
  error: ClientError;
  /** The command that failed, when known. */
  command?: CommandName;
  /** The session the command was about, when known. */
  sessionId?: string;
  /** The failed request's id, when the daemon named it (`prompt` returns it). */
  reqId?: string;
  /** `Date.now()` when it arrived. */
  at: number;
}

/** Everything the UI reads. Immutable: every change makes a new object, unchanged parts keep their identity. */
export interface ClientState {
  connection: ConnectionState;
  /**
   * The daemon's protocol version against the client's (POLISH-065), from every `init`; null until the
   * first one. Kept while the link is down: it is about the daemon last connected.
   */
  protocol: ProtocolState | null;
  /** Sessions in the daemon's order; new sessions are appended. */
  sessions: readonly SessionMeta[];
  models: ModelsState;
  /** Provider connections. Not `connection`, which is the link to the daemon. */
  connections: ConnectionsState;
  /** Model profiles of every connection. */
  profiles: ProfilesState;
  /**
   * Model list of each connection by id (SPEC 4.2 scan), as the daemon last sent it: after `hello`, on every
   * change (local connections are polled while a client is connected) and after `scanModels`. A connection
   * not here yet has not been looked at.
   */
  connectionModels: Readonly<Record<string, ConnectionModels>>;
  /**
   * Loads the daemon started because a model was picked (CONN-120), under way or failed, by `modelLoadKey`:
   * from `init` and every `modelLoad`. Empty with a daemon before protocol 21.
   */
  modelLoads: Readonly<Record<string, ModelLoadState>>;
  discovery: DiscoveryState;
  /** The search on the local network (`scanLan`); null: none since the daemon started. */
  lanScan: LanScan | null;
  /** The open session's transcript, or null when none is open. */
  transcript: TranscriptState | null;
  /**
   * Auto's allowlist and denylist, the projects' «Всегда» rules and the default mode (CONN-037), from
   * `init` and every `permissionRules`. Null until the first `init`, or with a daemon without them.
   * A session's pending permission request is `SessionMeta.permissionRequest`.
   */
  permissionRules: PermissionRulesState | null;
  /** MCP servers and their states (MCP-047). */
  mcp: McpState;
  /**
   * Connectors (LINK-104): from `listConnectors()` and every `connectors` broadcast. A connector's login is in
   * `mcp.logins` (its `name` is the connector's id).
   */
  connectors: ConnectorsState;
  /** Context compaction (M6). A compaction under way is `SessionMeta.compacting`; a done one is in the transcript. */
  compaction: CompactionState;
  /** Memory settings and the chat index (MEM-129). */
  memory: MemoryState;
  /** Web settings (WEB-135): from `init`, `webSettings()` and every change; null until then, or with a daemon before protocol 30. */
  web: { settings: WebSettings | null };
  /**
   * Tool group settings (TOOL-173): from `init`, `toolGroupsSettings()` and every change; null until then, or with a
   * daemon before protocol 39.
   */
  toolGroups: { settings: ToolGroupsSettings | null };
  /**
   * Image generation (IMG-203): the settings from `init`, `imageGenSettings()` and every change; the servers from
   * `imageServers()`, a start or stop and every `imageServers` event. Null until then, or with a daemon before protocol 50.
   */
  imageGen: { settings: ImageGenSettings | null; servers: ImageServersState | null };
  /** The built-in roles (ROLE-186) from `init`, in picker order; null with a daemon before protocol 46. */
  roles: RoleInfo[] | null;
  /**
   * The last drawing the daemon asked to show (DES-144, `designShow`, protocol 35): the session, the real path of the
   * file and `seq`, which grows with every event (the same file shown again is a new ask). Null until one comes;
   * live only, never from `init`.
   */
  designShow: DesignShowAsk | null;
  /**
   * The sessions' dev servers (BRW-155, `dev_server`, protocol 36), by session id: from each `devServers` event and the
   * `snapshot` of an opened session. A session absent: none known. Cleared by `init` (the daemon may have restarted).
   */
  devServers: Readonly<Record<string, readonly DevServerInfo[]>>;
  /**
   * The last canvas a write changed (CNV-169, `canvasChanged`, protocol 38): the session, the canvas's path relative to
   * the session's drawings root, its new `rev` and the canvas; `seq` grows with every event. Null until one comes; live only.
   */
  canvasChange: CanvasChange | null;
  /**
   * The last canvas the daemon asked to show (CNV-171, `canvasShow`, protocol 40): the session, the canvas's path
   * relative to its drawings root and `seq`, which grows with every event. Null until one comes; live only.
   */
  canvasShow: CanvasShowAsk | null;
  /**
   * The last waiting message a client took back (REL-242, `removed` of the `waiting` event, protocol 60), of any session,
   * open here or not; `seq` grows with every one. Null until one comes; live only.
   */
  waitingRemoval: WaitingRemoval | null;
  errors: readonly ErrorEntry[];
}

/** A waiting message some client took back (REL-242); its pictures come without their data. */
export interface WaitingRemoval {
  sessionId: string;
  message: Extract<ChatMessage, { role: "user" }>;
  /** The messages of the session that still wait after it. */
  waiting: readonly ChatMessage[];
  seq: number;
}

/** A canvas as the daemon answers it (CNV-169): its path relative to the session's drawings root, its version, the canvas. */
export interface CanvasState {
  path: string;
  rev: string;
  doc: CanvasDoc;
}

/** A canvas a write changed (CNV-169). */
export interface CanvasChange extends CanvasState {
  sessionId: string;
  seq: number;
}

/** An ask to show a drawing in the preview (DES-144). */
export interface DesignShowAsk {
  sessionId: string;
  path: string;
  seq: number;
}

/** An ask to show a canvas on «Холст» (CNV-171). */
export interface CanvasShowAsk {
  sessionId: string;
  path: string;
  seq: number;
}

/** Memory settings and the chat index (MEM-129). */
export interface MemoryState {
  /** From `init`, `memorySettings()` and every change; null until then, or with a daemon before protocol 27. */
  settings: MemorySettings | null;
  /** The index's state as of the last `memorySettings()` / `reindexMemory()` answer (or change); null until then. */
  index: MemoryIndexState | null;
}

/** Context compaction (M6). */
export interface CompactionState {
  /** From `init` and every change; null until then, or with a daemon from before M6. */
  settings: CompactionSettings | null;
  /**
   * The last failed compaction of a session, by session id, until its next one starts: `compaction_failed`,
   * `nothing_to_compact`, `aborted`. Any trigger (`auto` and `overflow` too: the turn went on without it).
   */
  failed: Readonly<Record<string, CompactionFailure>>;
  /**
   * An OpenRouter key (the `jev` method) is stored in the daemon (COMPACT-058): from `init` and every change;
   * null until then, or with a daemon from before COMPACT-058. The value itself never reaches the client.
   */
  openRouterKey: boolean | null;
}

/** Answer of `testOpenRouterKey`. */
/** The answer of `web.test` (WEB-135): `ok` with the number of results, else why not. */
export interface WebTest {
  ok: boolean;
  results?: number;
  /** `web_search_not_configured`, `web_settings_invalid`, `web_search_unreachable`, `web_search_no_json`, `web_search_error`. */
  error?: ClientError;
}

export interface OpenRouterKeyTest {
  ok: boolean;
  /** Why not: `openrouter_no_key`, `openrouter_key_invalid`, `openrouter_unauthorized`, `openrouter_error`, `openrouter_unreachable`, `openrouter_invalid_answer`. */
  error?: ClientError;
}

export interface CompactionFailure {
  trigger: CompactionTrigger;
  method: CompactionMethodId;
  error: ClientError;
  /** It started as `jev` and failed as a summary too: why Jev was not used (COMPACT-058). */
  fallback?: CompactionFallback;
  /**
   * The automatic compaction found nothing to remove and the step's results were then cut to the window
   * (POLISH-069): «nothing to compact» is no longer said, only why Jev was not used (POLISH-070).
   */
  onlyFallback?: true;
  /** When the client heard of it (`Date.now()`). */
  at: number;
}

export interface BackoffOptions {
  /** First delay. Default 500 ms. */
  initialMs?: number;
  /** Growth per failed attempt. Default 2. */
  factor?: number;
  /** Upper bound. Default 15 s. */
  maxMs?: number;
}

/** Minimal WebSocket surface the client needs (browser `WebSocket` and Bun's both fit). */
export interface SocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "open" | "error", listener: () => void): void;
  addEventListener(type: "close", listener: (ev: { code: number }) => void): void;
  addEventListener(type: "message", listener: (ev: { data: unknown }) => void): void;
}

export interface DaemonClientOptions {
  /** Daemon port on 127.0.0.1. Either `port` or `url`. */
  port?: number;
  /** Full WebSocket URL, overrides `port`. */
  url?: string;
  /** Daemon token for `hello`. */
  token: string;
  backoff?: BackoffOptions;
  /** Socket factory. Default: the global `WebSocket`. */
  createSocket?: (url: string) => SocketLike;
  /** How long an open socket may take to bring `init` before it counts as failed. Default 10 s. */
  handshakeTimeoutMs?: number;
  /** The protocol version the daemon is compared with (POLISH-065), for tests. Default `PROTOCOL_VERSION`. */
  protocolVersion?: number;
  /** Clock, for tests. Default `Date.now`. */
  now?: () => number;
}
