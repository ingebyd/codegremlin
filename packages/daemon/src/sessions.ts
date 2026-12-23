import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync } from "node:fs";
import { lstat, mkdir, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import {
  type AgentEvent,
  type AgentMessage,
  type AgentTool,
  type BeforeToolCallContext,
  type BeforeToolCallResult,
  type StreamFn,
} from "@mariozechner/pi-agent-core";
import {
  createAssistantMessageEventStream,
  isContextOverflow,
  streamSimple,
  type AssistantMessage,
  type AssistantMessageEvent,
  type AssistantMessageEventStream,
  type Context,
  type Message,
  type Model,
  type SimpleStreamOptions,
  type ToolResultMessage,
} from "@mariozechner/pi-ai";
import {
  compactionInfo,
  encodeView,
  estimateMessage,
  estimateMessages,
  estimateOverhead,
  keptCount,
  latestView,
  measureFill,
  modelView,
  pairsIntact,
  restoreCompactions,
  type CompactionMethod,
  type CompactionRecord,
  type Fill,
} from "./compaction/core.ts";
import { contextUsage, sameContextUsage } from "./compaction/context-usage.ts";
import { createSummaryMethod, splitInlineThinking, type SummaryMark } from "./compaction/summary.ts";
import {
  applyCut,
  latestStep,
  planCut,
  restoreTruncations,
  shareBudget,
  tighterCut,
  truncationInfo,
  type TruncationRecord,
} from "./compaction/truncate.ts";
import { DEFAULT_THRESHOLD } from "./compaction/settings.ts";
import { connectionLimit, connectionName, urlOf, type ConnectionConfig } from "./connections.ts";
import { DaemonError, encodeUserError, isOwnError, llmError, toUserError } from "./errors.ts";
import { platform, type ProcessJob } from "./platform/index.ts";
import { QueuedAgent } from "./queued-agent.ts";
import {
  addWorktree,
  branchExists,
  branchHere,
  currentBranch,
  deleteBranch,
  headCommit,
  repoTopLevel,
  findRepo,
  freeBranchName,
  hasWorktree,
  hasWorkTreeChanges,
  mainWorktree,
  initRepo,
  inspectRepo,
  isDirectory,
  branchTip,
  mergeBranch,
  removeFolder,
  returnMovedFolder,
  removeWorktree,
  unmergedCommitsOf,
  workTreeChanges,
  worktreePaths,
} from "./git.ts";
import { cleanMcpOff, type McpToolSet } from "./mcp/tools.ts";
import { callLines, createMcpDescribeTool, findTool, MAX_DESCRIBED_DIRECT, MCP_DESCRIBE_TOOL, promoteDescribed, type DescribePlan, type McpCodeTool } from "./mcp/codemode.ts";
import { DEFAULT_CONTEXT_WINDOW, LOCAL_CONNECTION_ID, localModel } from "./models.ts";
import { browserNavigateTarget, chatProtectedPaths, decide, type CallContext, type Decision } from "./permissions/policy.ts";
import { isPermissionMode, PermissionRules } from "./permissions/store.ts";
import { PI_MAX_TOKENS_CAP, REASONING_LEVEL, type RunSettings } from "./profiles.ts";
import { MAX_PROMPT_IMAGE_BASE64, MAX_RESULT_IMAGE_BASE64, MAX_RESULT_IMAGES, MAX_RESULT_IMAGES_BASE64, MAX_SNAPSHOT_IMAGES_BASE64, type PromptImage } from "./protocol.ts";
import type {
  ContextUsage,
  McpScope,
  McpToolRef,
  Params,
  NestedToolCall,
  ToolResultImage,
  BranchSetStatus,
  BranchStatus,
  CacheRetention,
  ChatMessage,
  CompactionFallback,
  CompactionInfo,
  CompactionTrigger,
  EditMode,
  FileDiff,
  MessageOrigin,
  MessageSource,
  WebTaintSource,
  PermissionDecision,
  PermissionMode,
  PermissionOutcome,
  PermissionRequest,
  AskedQuestion,
  Chapter,
  QuestionAnswer,
  QuestionAnsweredBy,
  QuestionRequest,
  RoleSwitchDecision,
  RoleSwitchOutcome,
  RoleSwitchRequest,
  RoleSwitchUnavailable,
  PlanStep,
  ChipProposal,
  TurnSummary,
  MemoryWrite,
  ChatHit,
  QueueReason,
  ServerMessage,
  SessionChanges,
  SessionMeta,
  SessionOrigin,
  SessionModelRef,
  SessionStatus,
  StopInfo,
  StopReasonCode,
  TokenUsage,
  TurnStats,
  TurnChanges,
  LengthCut,
  ChangedFile,
  UserError,
  PermissionReason,
  WebFetchResult,
  BrowserActionRequest,
  BrowserActionResult,
  BrowserCallInfo,
  HtmlLintSummary,
  WebSearchResult,
  WebSettings,
  ToolGroupName,
  ToolGroupUsage,
} from "./protocol.ts";
import { ROLE_IDS, SMALL_WINDOW, TOOL_GROUP_NAMES, type RoleChangeReason, type RoleId } from "./protocol.ts";
import { MAX_LISTED_SUBAGENTS, type SubagentInfo, type SubagentStatus } from "./protocol.ts";
import { pickSubagentName } from "./subagent-names.ts";
import { createSubagentTools, MAX_ACTIVE_SUBAGENTS, MAX_RUNNING_SUBAGENTS, SUBAGENT_ROLES, type SubagentHost } from "./tools/subagents.ts";
import { autoGroups, cleanGroups, groupDef, groupOfTool, isToolGroupName, TOOLS_ENABLE_TOOL } from "./tool-groups.ts";
import { createToolsEnableTool } from "./tools/tools-enable.ts";
import { renderGroupDoc } from "./prompts/index.ts";
import { gremlinHome } from "./store.ts";
import { ToolProgressTracker } from "./tool-progress.ts";
import { isOutput, outputTokensOf, summarizeTurn, turnStatsOf, type RequestTiming } from "./turn-stats.ts";
import { LOOP_STOP_AT, loopHintText, loopStopText, ToolLoopGuard, type LoopVerdict } from "./tool-loop.ts";
import { guardTextLoop } from "./text-loop.ts";
import { throwIfAborted } from "./tools/common.ts";
import { reviewAllows, reviewDeniedText } from "./review-tools.ts";
import { createScriptTool, type ScriptCallEvent, type ScriptDetails, type ToolGate } from "./tools/script.ts";
import { createTaskTools, MAX_ACTIVE_TASKS, type TaskHost } from "./tools/tasks.ts";
import { ASK_USER_TOOL, createAskTool, type QuestionHost, type QuestionInput } from "./tools/ask.ts";
import { ASK_PARENT_TOOL, createAskParentTool, MAX_PARENT_QUESTIONS, type ParentQuestionHost } from "./tools/ask-parent.ts";
import { checkNote, createNotifyParentTool, MAX_PARENT_NOTES, type ParentNoteHost } from "./tools/notify-parent.ts";
import { CHAPTER_TOOL, createChapterTool, type ChapterHost } from "./tools/chapter.ts";
import { createDesignShowTool, type DesignShowHost } from "./tools/design-show.ts";
import { createDevServerTool } from "./tools/dev-server.ts";
import { DevServerManager, type DevServerManagerOptions } from "./dev-servers.ts";
import { ImageServers, type ImageServersOptions } from "./imagegen/manager.ts";
import { MAX_IMAGE_BYTES } from "./imagegen/generate.ts";
import { createImageGenTools, IMAGE_GENERATE_TOOL, imageGenerateDetailsOf, type ImageGenHost, type ImageGenToolOptions } from "./tools/image-gen.ts";
import { designRoot, designsDir, resolveDesignPath, strictDesignRoot, type DesignPathError } from "./design-path.ts";
import { CanvasService } from "./canvas/service.ts";
import { CANVAS_WRITE_TOOLS, createCanvasTools } from "./canvas/tools.ts";
import { CHAPTER_CHECK_MAX_TOKENS, CHAPTER_CHECK_TIMEOUT_MS, chapterCheckContext, parseChapterCheck } from "./chapter-check.ts";
import { createPlanTool, UPDATE_PLAN_TOOL, type PlanHost } from "./tools/plan.ts";
import { createProposeChipTool, PROPOSE_CHIP_TOOL, type ChipProposalHost } from "./tools/propose-chip.ts";
import { createTurnSummaryTool, TURN_SUMMARY_TOOL } from "./tools/turn-summary.ts";
import { createDrawingTools } from "./drawing/tools.ts";
import { lintAfterWrite } from "./html-lint.ts";
import {
  findUserImage,
  imageFileName,
  IMAGES_DIR,
  promptImagesOf,
  saveImages,
  ownImagesDir,
  placePath,
  readOwnFile,
  type ImagesPlace,
  sessionImagesPlace,
  takenImageNames,
  userContent,
  userImagesOf,
  withoutUserImages,
  type SavedImage,
} from "./user-images.ts";
import { chatDesignsDir, createDesignWriteTool, DESIGN_WRITE_TOOL, MAX_DESIGN_BYTES, type HtmlAfterWrite } from "./drawing/write.ts";
import { createDesignEditTools, DESIGN_EDIT_TOOLS } from "./drawing/edit.ts";
import { createMemoryTools, MEMORY_WRITE_TOOL } from "./tools/memory.ts";
import { chatDigest, codeDigest } from "./memory/digest.ts";
import type { MemoryStore } from "./memory/store.ts";
import type { ChatIndex, IndexedChat } from "./memory/chat-index.ts";
import { CHAT_READ_TOOL, CHATS_SEARCH_TOOL, createChatReadTool, createChatsSearchTool } from "./tools/chats.ts";
import { snapshotTree, turnChanges } from "./turn-changes.ts";
import { type Dialer, type Exception, parseUrl, type Resolver } from "./web/net.ts";
import { isKnownUrl, knownUrls } from "./web/provenance.ts";
import { webOn } from "./web/settings.ts";
import { createWebTools, WEB_FETCH_TOOL, WEB_SEARCH_TOOL, type WebToolsHost } from "./web/tools.ts";
import { BROWSER_ACTION_TIMEOUT_MS, BrowserBridge } from "./browser/bridge.ts";
import { BROWSER_NAVIGATE_TOOL, BROWSER_PINNED_TOOLS, createBrowserTools, isBrowserTool, NO_BROWSER_TEXT, type BrowserPin, type BrowserToolsHost } from "./browser/tools.ts";
import { deriveTaint, forwardTaint, mergeTaint, restoreTaint, sameTaint, taintReason } from "./web/taint.ts";
import { modelChangeMessage, modelRefOf, restoreModelChanges, sameModel, type ModelChangeRecord } from "./model-change.ts";
import { availableRoles, baseRole, isRoleId, restoreRoleChanges, roleChangeMessage, roleDef, rolePrompt, roleRefusal, roleRank, roleRefusalText, roleSwitchReason, roleUnavailable, roleUnavailableParams, roleWider, roleWindow, sessionKindOf, type RoleChangeRecord, type RoleRefusal, type RoleToolName } from "./roles.ts";
import { roleFromMessages } from "./role-words.ts";
import { createRoleSwitchTool, type RoleSwitchDetails, type RoleSwitchHost } from "./tools/role-switch.ts";
import { createSkillReadTool } from "./tools/skill-read.ts";
import { createColorContrastTool } from "./tools/color-contrast.ts";
import {
  COMMIT_MESSAGE_MAX_TOKENS,
  COMMIT_MESSAGE_TIMEOUT_MS,
  checkPath,
  cleanCommitMessage,
  commitAll,
  commitMessageContext,
  fileDiff,
  headOrEmpty,
  listChanges,
  messageInput,
  revertAll,
  worktreeBase,
  type ChangesTarget,
} from "./changes.ts";
import { CHIP_TITLE_MAX_TOKENS, CHIP_TITLE_TIMEOUT_MS, chipBrief, chipTitleContext, cleanChipTitle, fallbackChipTitle } from "./chip-start.ts";

const { paths } = platform;
const realpath = paths.real;

/** Tool factory contract shared with CORE-002 (`src/tools/index.ts`). */
export type ToolsFactory = (opts: { cwd: string; canEdit?: () => boolean; fullPaths?: boolean; keepJob?: (job: ProcessJob) => void }) => AgentTool<any>[];

/** What a turn's start got from its model wait (CONN-140): `settle` ends a «model loading» status at the first output. */
export interface ModelWake {
  settle?: () => void;
}

/**
 * What a turn waits for before its model is asked (CONN-120, CONN-140); null: nothing, the turn starts in the
 * same tick.
 */
export type ModelWait = (ref: SessionModelRef, signal?: AbortSignal) => Promise<ModelWake | void> | null;

/** Storage contract shared with CORE-003 (`SessionStore` in `src/store.ts`). */
export interface SessionStoreLike<T extends { id: string }> {
  load(): Promise<T[]>;
  save(record: T): Promise<void>;
  delete(id: string): Promise<void>;
}

/** What the manager hands to the store: session metadata plus the full pi transcript. */
export interface SessionRecord extends SessionMeta {
  messages: AgentMessage[];
  /** The context compactions (M6), oldest first; the latest one says what the model gets. Absent: none. */
  compactions?: CompactionRecord[];
  /**
   * Tokens of requests whose result is in no message or record (COMPACT-062): a failed or refused compaction,
   * a reply the server cut to its window and the retry replaced. The server counted them, so the session's
   * count has them. Absent: none.
   */
  discardedUsage?: TokenUsage;
  /**
   * Tool results the model gets cut (COMPACT-063): their step did not fit the window. The transcript keeps them
   * whole. Absent: none.
   */
  truncations?: TruncationRecord[];
  /** Changes of the session's model (POLISH-085), oldest first. Absent: none. */
  modelChanges?: ModelChangeRecord[];
  /** Changes of the session's role (ROLE-186), oldest first. Absent: none. */
  roleChanges?: RoleChangeRecord[];
  /** The user chose the role themselves and no turn of theirs has started since (ROLE-204, `LiveSession.userChoseRole`). */
  userChoseRole?: true;
  /**
   * Progress notes of the session's chips (`notify_parent`, TALK-122) that its model has not read yet, oldest
   * first: they come at the start of its next turn. Absent: none.
   */
  taskNotes?: TaskNote[];
  /**
   * A chip's questions to its parent the parent has not answered yet (`LiveSession.parentOwes`, TALK-121): kept
   * over a restart (TALK-123), so the parent's late answer is not delivered instead of starting a new turn or
   * answering a later question. Absent: none.
   */
  parentOwes?: ParentOwed[];
  /** A chip's web data when it wrote its latest result (`LiveSession.recapWeb`, WEB-137). Absent: none. */
  recapWeb?: WebTaintSource[];
  /** Every name the session's subagents had (CHIP-217), so a new one never repeats one. Absent: none yet. */
  subagentNames?: string[];
}

/**
 * A chip's question its parent owes an answer to (TALK-121). `why`: it ended without the parent's answer (the user
 * answered it in the chip, or the turn was stopped). `seen`: the question reached the parent's transcript, so the
 * parent's next `message_task` to the chip answers it (TALK-123); not saved, `restore` finds it in the parent's
 * history again.
 */
export interface ParentOwed {
  requestId: string;
  question: string;
  why?: "user" | "stopped";
  seen?: boolean;
}

/** A chip's progress note waiting for its parent's next turn (TALK-122). */
export interface TaskNote {
  taskId: string;
  title: string;
  text: string;
  at: number;
  /** The chip's web data when it wrote the note (WEB-137). */
  web?: WebTaintSource[];
}

export interface SessionManagerOptions {
  /** Tools for a new session. Default: no tools. */
  toolsFactory?: ToolsFactory;
  /**
   * Optional persistence. The manager saves after every finished run and deletes on `delete`.
   * Operations on one session are serialized, so a delete always lands after earlier saves.
   */
  store?: SessionStoreLike<SessionRecord>;
  /**
   * Concurrent runs per connection for connections that set no `maxConcurrent` of their own. Default:
   * by the connection's kind, 2 local and 8 cloud (SPEC 4.4).
   */
  maxConcurrent?: number;
  /**
   * Known provider connections (`config.json`). A session's connection that is not listed is a local
   * one with default settings.
   */
  connections?: ConnectionConfig[];
  /**
   * Builds the pi model of a session when it is created or restored (the transcript needs one). Must not
   * throw. Default: `localModel(id)`.
   */
  modelFactory?: (modelId: string, connectionId: string) => Model<any>;
  /**
   * Called before every run: the model of the session's connection as it is now (its URL, format and
   * key may have changed since the last turn) and the API key. A throw ends the run with the error's
   * code (`unknown_connection`, `unknown_model`, `keychain_failed`). Absent: the model stays as built.
   */
  prepareRun?: (connectionId: string, modelId: string, opts?: RunConstraints) => Promise<{ model: Model<any>; apiKey?: string; run?: RunSettings }>;
  /** LLM stream function. Default: pi `streamSimple`. Tests pass a fake. */
  streamFn?: StreamFn;
  /** Spacing of `toolCallProgress` updates of one call, ms (POLISH-175). Default: `TOOL_PROGRESS_INTERVAL_MS`. */
  toolProgressIntervalMs?: number;
  /** API key for the provider. Local servers ignore it, but pi refuses to call without one. */
  apiKey?: string;
  /**
   * System prompt of a session, or a builder that gets the session's working folder, whether the
   * session is a chip (chips have no chip tools) and its model's edit mode (`write`: no `edit` tool).
   */
  systemPrompt?:
    | string
    | ((ctx: {
        cwd: string;
        isChip: boolean;
        /** The session is a background subagent (CHIP-217): no chip tools, no questions, its reply is its report. */
        subagent?: boolean;
        editMode: EditMode;
        codeMode?: boolean;
        scratch?: boolean;
        chat?: boolean;
        /** A chat's home folder (POLISH-222): where its `bash` runs and `~` leads. */
        home?: string;
        memory?: string;
        search?: boolean;
        web?: boolean;
        browser?: boolean;
        /** The image tools are there (IMG-202). */
        imageGen?: boolean;
        /** Tool groups on demand (TOOL-173): the session's groups, a line each. */
        groups?: readonly { name: string; line: string }[];
        /** With `groups`: the groups whose rules go in the prompt. */
        groupDocs?: readonly ToolGroupName[];
        /** A read-only review session (REL-242): the names of the tools it has; its prompt names no other. */
        reviewTools?: readonly string[];
        /** The session's role (ROLE-186): its text and skill list; absent for a base role. */
        role?: string;
      }) => string);
  /**
   * Tool groups on demand (TOOL-173, SPEC 6.15): a session starts with its core tools and `tools_enable`, its prompt
   * lists the groups; a group's tools and rules come when the model turns it on, when the parent names it
   * (`start_task`), when a rule of the daemon finds it in a user's message, or from `startGroups` («Группы с начала
   * сессии», for a model window over `SMALL_WINDOW`). Absent: every tool and its rules from the start, as before.
   */
  toolGroups?: { startGroups?: () => readonly ToolGroupName[] };
  /**
   * The agent's memory (MEM-128): every session gets `memory_read` and `memory_write`, its system prompt the memory
   * digest (taken again at the start of each turn), and a project session's folder its line in `projects.md`.
   * Absent: no memory.
   */
  memory?: MemoryStore;
  /**
   * The search index of past chats (MEM-129): chat sessions get `chats_search` and `chat_read`; a chat is indexed
   * after each turn, removed from it with the chat, and the index is brought in line with the chats at `restore`.
   * Owned by the caller (closed by it). Absent: no search.
   */
  chatIndex?: ChatIndex;
  /**
   * The web tools (WEB-135): every session (chats and chips too) gets `web_search` and `web_fetch` while `settings`
   * says they are on, from the turn after a change. Tests also make up DNS answers and where hosts really are.
   * Absent: no web tools.
   */
  web?: { settings: () => WebSettings; resolve?: Resolver; dial?: Dialer; fetchTimeoutMs?: number; searchTimeoutMs?: number };
  /** Root sessions get `start_task`, `message_task`, `list_tasks` (SPEC 5.2). Default true. */
  taskTools?: boolean;
  /** Root sessions with a project folder get `start_subagent`, `list_subagents` (CHIP-217). Default: as `taskTools`. */
  subagentTools?: boolean;
  /** Root sessions get `ask_user` (CHAT-097). Default true. */
  questionTool?: boolean;
  /** Root sessions with two or more roles get `role_switch` (ROLE-197). Default true. */
  roleSwitchTool?: boolean;
  /** A new turn of a root session takes the role its user's words ask for (ROLE-204). Default true. */
  roleWords?: boolean;
  /** Root sessions get `chapter` (PANEL-092). Default true. */
  chapterTool?: boolean;
  /**
   * After a finished chat turn without a `chapter` call the daemon asks the model whether a new chapter starts
   * (POLISH-124). Default false: the daemon (`index.ts`) turns it on; tests that script the fake model's replies
   * do not get an extra request after each chat turn.
   */
  chapterCheck?: boolean;
  /** How long the chapter check may take (POLISH-124); default 15 s. For tests. */
  chapterCheckTimeoutMs?: number;
  /** Every session gets `update_plan` (CHAT-098). Default true. */
  planTool?: boolean;
  /** Root sessions with a folder get `propose_chip` (CHAT-099). Default true. */
  chipProposalTool?: boolean;
  /** Every session gets `turn_summary` (CHAT-100). Default true. */
  turnSummaryTool?: boolean;
  /**
   * Every session gets `design_list`, `design_read`, `design_show` and the point edits `design_edit`, `design_insert`,
   * `design_remove` (CNV-170); a chat also `design_write` (DES-142, DES-144).
   * Default true.
   */
  drawingTools?: boolean;
  /**
   * Every session gets the `canvas_*` tools (CNV-171), chats and chips included: they read and write the session's
   * canvas files through `canvases`. Default false: the daemon (`index.ts`) turns it on; tests of other things keep their
   * small windows free of them.
   */
  canvasTools?: boolean;
  /** Every session with a folder gets `dev_server` (BRW-155); a chat does not. Default true. */
  devServerTool?: boolean;
  /**
   * Every session gets the `browser_*` tools (BRW-157): they run in an app window that said `browser.host` (`browser`).
   * Default false: the daemon (`index.ts`) turns it on; tests of other things keep their small windows free of them.
   */
  browserTools?: boolean;
  /** The windows' browsers (BRW-157). Default: a bridge of its own, which the server feeds with its clients. */
  browser?: BrowserBridge;
  /** How long a browser tool waits for the window (tests make it short). Default `BROWSER_ACTION_TIMEOUT_MS`. */
  browserTimeoutMs?: number;
  /** Timings and limits of the dev servers (tests make them short). */
  devServers?: Omit<DevServerManagerOptions, "onChange">;
  /** The image servers (IMG-201): where to look and how long to wait (tests make them short). */
  imageServers?: ImageServersOptions;
  /**
   * The image tools (IMG-202, group `image_gen`) in every session, chats and chips included. Default false: the daemon
   * (`index.ts`) turns it on; tests of other things keep their prompts as they were.
   */
  imageTools?: boolean;
  /** Timings of `image_generate` (tests make them short). */
  imageGen?: ImageGenToolOptions;
  /** Folder of the chats' drawings (`design_write`), one folder per chat. Default: `<GREMLIN_HOME>/designs`. */
  designsDir?: string;
  /**
   * Folder of the images of user messages (POLISH-176), one folder per session other than a chat (a chat keeps them in
   * its drawings folder, `images`). Default: `<GREMLIN_HOME>/images`.
   */
  imagesDir?: string;
  /**
   * Runs after `design_write` or a point edit (`design_edit`, `design_insert`, `design_remove`, CNV-170) wrote an `.html`
   * file; its result is added to the tool's. Default: the HTML linter (DES-143).
   */
  htmlAfterWrite?: HtmlAfterWrite;
  /**
   * Sessions in git get the files each turn changed (CHAT-101). Default false: the daemon (`index.ts`) turns it on;
   * tests that time turns by the fake model do not pay for the two snapshots of each turn.
   */
  turnChanges?: boolean;
  /** Active chips (queued, running, waiting) per session. Default 4 (SPEC 5.2). */
  maxActiveTasks?: number;
  /** Subagents of one session that run at once (CHIP-217). Default `MAX_RUNNING_SUBAGENTS`. */
  maxRunningSubagents?: number;
  /** Active subagents (queued or running) of one session (CHIP-217). Default `MAX_ACTIVE_SUBAGENTS`. */
  maxActiveSubagents?: number;
  /** How long `startChip` waits for the title from the parent's model (POLISH-080). Default 15 s. */
  chipTitleTimeoutMs?: number;
  /** How long the commit message request may take (PANEL-093); default 30 s. For tests. */
  commitMessageTimeoutMs?: number;
  /** Folder for session worktrees (SPEC 5.4). Default: `<GREMLIN_HOME>/worktrees`. */
  worktreesDir?: string;
  /** Folder for the own folders of sessions without a folder (POLISH-078). Default: `<GREMLIN_HOME>/scratch`. */
  scratchDir?: string;
  /**
   * The user's home folder (POLISH-222): a chat's `bash` runs there and its `~` paths lead there. Default: `os.homedir()`.
   */
  home?: string;
  /**
   * A chat's protected places (POLISH-222): its file tools and commands reach them only through a dangerous card, `read`
   * too. Default: `GREMLIN_HOME`, the daemon's folders above and the credential stores of `home` (`chatProtectedPaths`).
   */
  chatProtected?: readonly string[];
  /** Permission rules (SPEC 7, CONN-037). Default: the built-in lists, kept in memory only. */
  permissions?: PermissionRules;
  /**
   * The MCP tools of a session for its next turn (MCP-048), asked before each turn (the first and each
   * follow-up) with the session's folder: chips ask with their own worktree, so they get the servers their
   * parent has. A throw leaves the turn without MCP tools (logged). Absent: no MCP tools.
   */
  mcpTools?: (ctx: { cwd: string; sessionId: string; parentCwd?: string; scratch?: boolean; chat?: boolean; mcpOff?: readonly string[] }) => Promise<McpToolSet & { root: string }>;
  /**
   * Code Mode (MCP-110): parts of the model's window a described tool may take as a direct tool (`tool`), and
   * all of a turn's together (`total`); default 4% and 15%. A tool over `tool` stays a `script` tool only.
   */
  describedBudget?: { tool: number; total: number };
  /**
   * The MCP server a session gets under a name now (scope and entry revision): «Всегда» on an MCP call
   * is refused (`mcp_server_changed`) once the server is not the one on the card.
   */
  mcpServerRevision?: (ctx: { cwd: string; parentCwd?: string; scratch?: boolean; chat?: boolean }, server: string) => Promise<{ scope: McpScope; revision: string } | null>;
  /** A session's worktree was removed (its delete): the MCP servers running there can stop. */
  onWorktreeRemoved?: (path: string) => void | Promise<void>;
  /** The compaction method of the next compaction (M6), asked each time. Default: the summary. */
  compactionMethod?: () => CompactionMethod;
  /** Context fill, percent of the window, at which a session compacts before a request (M6). Default 80. */
  compactionThreshold?: () => number;
  /**
   * Cut the latest step's tool results that do not fit the model's window (COMPACT-063). Default true; the
   * benchmark's `none` baseline turns it off (it sends the history unchanged).
   */
  fitResults?: boolean;
}

export interface CreateSessionInput {
  cwd: string;
  prompt: string;
  /** A chip's brief written earlier (a proposal, WEB-137): the parent's web data then, besides its web data now. */
  briefWeb?: WebTaintSource[];
  model?: string;
  /** Work right in `cwd` on its current branch instead of a new worktree. */
  inPlace?: boolean;
  /**
   * A session without a folder (POLISH-078): its own empty folder `<scratchDir>/<id>`; `cwd`, `inPlace` and
   * `chipModel` are ignored. Root sessions only.
   */
  scratch?: boolean;
  /**
   * A chat session (POLISH-113): no folder at all, made or picked; no chip tools; file tools with full paths only (POLISH-222). `cwd`, `inPlace`, `scratch`
   * and `chipModel` are ignored. Root sessions only.
   */
  chat?: boolean;
  /** Model for the session's chips when `start_task` names none. Ignored for chips. */
  chipModel?: string;
  /** Connection of `chipModel`. Default: the session's connection. */
  chipConnectionId?: string;
  /** Pictures of the first message (POLISH-176): unchecked input, `promptImagesOf` checks it; the prompt may then be blank. */
  images?: unknown;
  /** Permission mode; default the rules' default mode. Chips always get their parent's. */
  permissionMode?: PermissionMode;
  /**
   * Makes a chip of this session (SPEC 5.1): same `repoRoot`, its worktree branched from the parent's
   * HEAD. Not on the wire: only the daemon creates chips. `cwd` and `inPlace` are then ignored.
   */
  parentId?: string;
  /** Session title; default: made from the prompt. Internal (`start_task`). */
  title?: string;
  /** Internal (`start_task`, TOOL-173): tool groups the chip starts with. */
  toolGroups?: ToolGroupName[];
  /**
   * The session's role (ROLE-186): unchecked input; absent, the kind's base role. `unknown_role`, `role_unavailable`
   * (a chip's from `start_task` too).
   */
  role?: unknown;
  /** MCP servers off for the session (MCP-184): unchecked input (`cleanMcpOff`). Chips always get their parent's. */
  mcpOff?: unknown;
  /** Provider connection of the model. Default: the parent's for a chip, else `local`. */
  connectionId?: string;
  /** Who made the session (CLI-234): `cli` for the command line. Ignored for chips. */
  origin?: SessionOrigin;
  /** The session runs only on a connection on this Mac (REL-240, `SessionMeta.localOnly`). A chip of such a parent does too. */
  localOnly?: true;
  /** The session runs only on a local connection, on this Mac or not (CONN-252, `SessionMeta.ownServersOnly`). A chip too. */
  ownServersOnly?: true;
  /** A read-only review (REL-241, `SessionMeta.review`): only the review tools at every run. A chip of such a parent too. */
  review?: true;
  /**
   * The deadline of `create.startWithinMs` as a time (REL-240): checked against the clock with the signal, so a deadline
   * already passed counts even before its timer ran.
   */
  deadline?: { at: number; ms: number };
  /**
   * Internal (`start_task`): the parent's turn was stopped. While the chip is still being created this
   * cancels it (its worktree and branch are rolled back, nothing is registered); a created chip runs on. Also the
   * deadline of `create.startWithinMs` (REL-240): aborted with a `DaemonError` as reason, which the create throws.
   */
  signal?: AbortSignal;
}

export interface DeleteOptions {
  /** Remove the session's worktree, uncommitted changes included. Default true. */
  removeWorktree?: boolean;
  /** Delete the session's branch, merged or not. Default false. */
  removeBranch?: boolean;
  /** Delete the session's chips too, with the same options. Without it a session with chips is `has_chips`. */
  withChips?: boolean;
  /** The chips the user confirmed: a different set of chips now is `has_chips`, nothing deleted. */
  chipIds?: readonly string[];
  /**
   * A session without a folder: remove its own folder with its files (the user was warned). Default false:
   * the folder stays (a client from before POLISH-078 warned about the transcript only).
   */
  removeScratch?: boolean;
}

export interface MergeResult {
  branch: string;
  into: string | null;
  commit: string;
  upToDate: boolean;
}

type Listener = (msg: ServerMessage) => void;

interface LiveSession {
  meta: SessionMeta;
  agent: QueuedAgent;
  /**
   * Set on a background subagent (CHIP-217): a hidden session of its parent. It is not listed, sends no events, is
   * never saved; its permission cards show in the parent (`subagentAsks`), its edits make the parent's branch, and
   * when its run ends it reports to the parent and goes away.
   */
  subagent?: SubagentLink;
  /** The names its subagents had (CHIP-217), saved with the record: a new one never repeats one. */
  subagentNames: Set<string>;
  /** Its subagents waiting for the user's permission (CHIP-217), oldest first: the first one's card shows in this session. */
  subagentAsks: LiveSession[];
  /** The card of a subagent the clients were last shown for this session (CHIP-217): to tell them of a change only. */
  shownAsk?: string;
  /** API key of the session's connection, set at each run's start (`prepareRun`). */
  apiKey?: string;
  /** The model profile's run settings, set at each run's start (`prepareRun`); absent: defaults. */
  run?: RunSettings;
  /** Every tool of the session; the agent gets them less `edit` in the `write` edit mode. */
  tools: AgentTool<any>[];
  /** `web_search` and `web_fetch` (WEB-135); the agent has them while `webOn`. */
  webTools: AgentTool<any>[];
  /** The web tools are on for the current turn (taken at each new turn's start). */
  webOn: boolean;
  /** `tools_enable` (TOOL-173) as it is now, made again when the session's groups change (they are in its description). */
  enableTool?: { groups: string; tool: AgentTool<any> };
  /** The web settings as of the current turn's start: its tools search and read by these. */
  webSettings: WebSettings;
  /**
   * `web_fetch` calls of this turn the user let through on a card about their target (layer 5): the call, the origin
   * on the card and what the card said (a local address, another port). Used up by the call's run.
   */
  webApproved: { toolCallId: string; origin: string; local: boolean; port: boolean }[];
  /**
   * URLs the user let a `web_fetch` call read on a card, by URL, with that call's id: its host may now be resolved and
   * the call runs (layer 4). Used up when the call runs; another call of the same URL is asked about again.
   */
  webConsented: Map<string, string>;
  /**
   * The tab and document a browser action the user was asked about acts on, by its call id (BRW-164): taken before
   * the card, so a tab switched or a page changed while the user thinks gets nothing. Used up when the call runs.
   */
  browserPins: Map<string, BrowserPin>;
  /** URLs this session's `web_search` calls found (layer 4). */
  webFound: Set<string>;
  /** Edit mode of the agent's tools and system prompt now. */
  editMode: EditMode;
  /** The MCP tools of the current turn (`mcpTools`) and the folder their servers run in. */
  mcp?: McpToolSet & { root: string };
  /**
   * Code Mode: pi names of the MCP tools the model described this turn (MCP-110), oldest first, at most
   * `MAX_DESCRIBED_DIRECT`: the model has them as direct tools from its next request until the turn ends.
   */
  described: string[];
  /** Details of `script` calls that ended in this run, by call id, until pi's result for them is made. */
  scripts: Map<string, ScriptDetails>;
  /** The prompts of a run whose model is being prepared: out of `pending`, not in the transcript yet. */
  preparing?: AgentMessage[];
  /** Prompts waiting for a run slot. */
  pending: AgentMessage[];
  /** The memory digest of the system prompt (MEM-128), as of the current turn's start; absent without memory. */
  memory?: string;
  /**
   * Messages handed to the running agent (follow-ups, steering) that have not entered its transcript
   * yet. Saved with the record, so a restart keeps them (a chip's report included); a stopped run puts
   * them into the transcript.
   */
  inAgentQueue: AgentMessage[];
  /**
   * The waiting messages the clients were last told of (POLISH-121, `waitingOf`), each with whether the user could
   * take it back then (POLISH-244, `removableWaiting`), to send a change only.
   */
  waitingShown: { message: AgentMessage; removable: boolean }[];
  /** Messages of `inAgentQueue` given as steering: the agent reads them before the follow-ups (POLISH-121, codex round 1). */
  steered: Set<AgentMessage>;
  /**
   * The prompts a turn waiting for its server goes on with, while its run prepares (POLISH-121, codex round 1): shown
   * as waiting until each enters the transcript.
   */
  carried: AgentMessage[];
  /** Transcript length when the current run started: the run's own messages come after it. */
  runStart: number;
  /** The request to the model under way (POLISH-083): when it was sent, when its first and last output came. */
  request?: { sentAt: number; firstTokenAt?: number; lastOutputAt?: number };
  /** The current turn's requests, timed (POLISH-083). */
  turnRequests: RequestTiming[];
  /** When the current turn started, for a turn that went on after its server came back (POLISH-083). */
  turnStartAt?: number;
  /** A turn cut by its server going down (`waitForServer`): its start and requests, for the run that goes on with it. */
  turnCarry?: { start: number; requests: RequestTiming[]; tree?: TurnTree };
  /** The work tree when the current turn started (CHAT-101); absent: no git, or the turn has not started. */
  turnTree?: TurnTree;
  /** The files the current turn changed, as of its last end (CHAT-101); taken by `finishRun`. */
  turnResult?: TurnChanges;
  /** Stats of the turn `finishRun` just ended, taken over by its run at once (each run keeps its own, codex round 2). */
  stagedStats?: StagedStats;
  /** What the chapter check of the chat turn `finishRun` just ended asks about (POLISH-124); taken by its run. */
  chapterAsk?: ChapterAsk;
  /** The chapter check under way (POLISH-124): a new turn, a delete or a shutdown aborts it. */
  chapterCheck?: AbortController;
  /**
   * The current turn for its chapter check (POLISH-124): where it starts in the transcript, whether `chapter` set a
   * chapter in it, and the model it runs on. Kept by a turn that goes on after an outage.
   */
  turnChapters?: { from: number; set: boolean; model: SessionModelRef };
  /**
   * Last replies whose turn stats wait for their save: snapshots leave the stats out until it worked
   * (codex round 2), so a client never sees stats a failed save then drops.
   */
  unsavedStats: Set<AgentMessage>;
  /** A report held back because a delete was under way; sent if that delete fails. */
  heldReport?: RunOutcome;
  /**
   * Reports of its chips deleted by this session's own delete (the cascade): sent if that delete fails
   * and the session stays, dropped with it otherwise.
   */
  heldChipReports: { origin: TaskReportOrigin; web?: WebTaintSource[] }[];
  /** Set by `abort` for the current run, cleared when a new run starts. */
  abortRequested: boolean;
  /** Who asked for the stop of the current run and when (with `abortRequested`); cleared when a run starts. */
  stopRequest?: StopInfo;
  /** A delete is in progress: no new prompts, no saves. */
  deleting: boolean;
  /**
   * The repository a delete confirmed as the one that made this session's worktree: a retry after the
   * worktree went (a failed branch delete or save) can still delete the branch there.
   */
  ownedRepo?: { path: string; tip: string | null };
  deleted: boolean;
  /** A merge touches this session's worktree: it does not start runs until the merge ends. */
  gitBusy: boolean;
  /**
   * The "continue" message the daemon queued after a run lost its model server: dropped, not kept in
   * the transcript, when the user stops the wait.
   */
  autoResume?: AgentMessage;
  /** Its run lost the model server: it waits at the head of the queue, after earlier such runs. */
  interrupted?: boolean;
  /** Ends the wait for the server probe of a run that is being stopped (`serverLost`). */
  cancelProbe?: () => void;
  /** Ends the wait for the turn's MCP tools (`refreshMcp`) of a run that is being stopped. */
  cancelMcpWait?: () => void;
  /** Ends the wait for a model load of the turn's start (CONN-120). */
  cancelModelWait?: () => void;
  /** Ends the turn's «model loading» status (CONN-140): at the reply's first output or the turn's end. */
  modelSettle?: () => void;
  /** The current run, including its save; set while the session is in `running`. */
  runPromise?: Promise<void>;
  /** The tool call waiting for the user's permission (status `waiting`). */
  permission?: PendingPermission;
  /** The agent's question waiting for the user's answer (status `waiting`, CHAT-097), or a chip's to its parent (TALK-121). */
  question?: PendingQuestion;
  /** The agent's ask to work as a wider role (status `waiting`, ROLE-197), or the daemon's from the user's words (ROLE-204). */
  roleSwitch?: PendingRoleSwitch;
  /** Ends the ask from the user's words before the turn (ROLE-204) of a run that is being stopped. */
  cancelWordsAsk?: () => void;
  /**
   * The user chose the role themselves (`setRole`, `create` with a role) since the last new turn began (ROLE-204): the
   * message that starts the next one does not change it by its words.
   */
  userChoseRole?: boolean;
  /** The user's answer to the last such ask: the same answer from another client a moment later is no error. */
  lastRoleSwitch?: { requestId: string; decision: RoleSwitchDecision; unavailable?: RoleSwitchUnavailable };
  /** `ask_parent` calls of the chip's current turn (TALK-121): at most `MAX_PARENT_QUESTIONS`. */
  parentQuestions?: number;
  /**
   * The chip's questions to its parent that the parent has not answered yet (TALK-121), oldest first. The parent
   * reads its messages in order, so its next `message_task` to this chip answers the oldest one it has read
   * (`seen`, TALK-123; a message sent before that is a plain message): the question still waiting gets it as the
   * answer; one that ended without the parent's answer (the user answered it in the chip, or the turn was stopped:
   * `why`) makes that message an error instead, and a later question keeps waiting.
   */
  parentOwes?: ParentOwed[];
  /**
   * A chip's web data as of its latest report (WEB-137): its `recap` goes to the parent again (the report of its
   * delete, `list_tasks`) with these, though a compaction of the chip may have cleaned it since.
   */
  recapWeb?: WebTaintSource[];
  /** `notify_parent` calls of the chip's current turn (TALK-122): at most `MAX_PARENT_NOTES`. */
  parentNotes?: number;
  /** Its chips' notes it has not read yet (`SessionRecord.taskNotes`, TALK-122), oldest first. */
  taskNotes: TaskNote[];
  /** Its run gave its connection slot away during a permission wait and has not taken it back yet. */
  parked?: boolean;
  /** Project key of the permission rules (the repository's main folder), once known. */
  project?: string;
  /** Messages already sent to clients as `message` events. */
  emitted: WeakSet<object>;
  unsubscribe: () => void;
  /** Counts runs, so a run's late save cannot overwrite the status of a later run. */
  runSeq: number;
  /** Identical tool calls in a row of the model (MCP-056). */
  loop: ToolLoopGuard;
  /** The tool call the model is writing, for `toolCallProgress` (POLISH-175). */
  toolProgress: ToolProgressTracker;
  /** Its context compactions (M6), oldest first, as saved with the record. */
  compactions: CompactionRecord[];
  /** Changes of its model (POLISH-085), oldest first, as saved with the record. */
  modelChanges: ModelChangeRecord[];
  /** Changes of its role (ROLE-186), oldest first, as saved with the record. */
  roleChanges: RoleChangeRecord[];
  /** `skill_read` (ROLE-186) of the role it was made for: the same tool while the role stays. */
  skillTool?: { role: RoleId; tool: AgentTool<any> };
  /** The tools of the role it was made for (ROLE-191): the same ones while the role stays. */
  roleTools?: { role: RoleId; tools: AgentTool<any>[] };
  /** `role_switch` (ROLE-197) for the roles it was made with: the same tool while they stay. */
  roleSwitchTool?: { roles: string; tool: AgentTool<any> };
  /** The roles `role_switch` named when the tools were last composed ("" for none): a request checks them again. */
  roleSwitchKey?: string;
  /**
   * The model changed since the last request (POLISH-085): the next one checks that the history fits the new
   * model's window and compacts it first (trigger `overflow`) when it does not.
   */
  fitAfterSwitch?: boolean;
  /** Tokens of its requests whose result went nowhere (`SessionRecord.discardedUsage`). */
  discardedUsage?: TokenUsage;
  /** Tool results the model gets cut (`SessionRecord.truncations`), by transcript index. */
  truncations: TruncationRecord[];
  /** The cut version of a transcript message, made once per record (the view keeps the same object). */
  cuts: WeakMap<AgentMessage, { rec: TruncationRecord; message: AgentMessage }>;
  /** `compact` commands waiting for the next compaction of this session. */
  compactWaiters: { resolve: (info: CompactionInfo) => void; reject: (err: unknown) => void }[];
  /** A compaction outside a run (`compact` on an idle session), including its wait for a run slot. */
  idleCompaction?: Promise<void>;
  /** Stops that compaction. */
  compactAbort?: AbortController;
  /**
   * The automatic compaction that failed in run `run`: that run does not try again before each request (a
   * failing server is not asked at every step); `retry`: nothing could be removed yet (`nothing_to_compact`,
   * or `compaction_failed` `no_gain`: everything had to stay, as a fresh batch of tool results does), so it
   * tries again once the history grew (COMPACT-062).
   */
  autoCompactFailed?: { run: number; at: number; retry: boolean };
  /** The error of the session's last failed compaction. */
  lastCompactError?: UserError;
  /**
   * The repeated call that stops the turn: the next model call of the run fails with `tool_loop`. `mcp`: the
   * server and tool of a direct MCP call, for the client's text (POLISH-068).
   */
  loopStop?: { tool: string; count: number; mcp?: McpToolRef; cut?: boolean };
  /** Replies in a row cut by the reply length limit in the middle of their tool calls, which do not run. */
  cutReplies: number;
  /**
   * The next request would be over the model's window even with the latest step's results cut as far as they
   * go (COMPACT-063): the next model call fails with `context_overflow` instead of going out (a server would
   * refuse it, or cut it silently).
   */
  overWindow?: boolean;
  /**
   * The guard's verdict on each tool call of the latest reply, by the call itself (some servers give every
   * call the id ""): counted when the reply ends, in its order, before pi looks the tool up or checks the
   * arguments (a repeated unknown call counts too).
   */
  loopVerdicts: WeakMap<object, { verdict: LoopVerdict; tool: string }>;
  /**
   * The finished run's outcome while its save is pending (it reaches `meta` only after the save).
   * Other saves in that window (e.g. `rename`) write it too, so they never put back `running`.
   * Cleared by any status change: newer state (a queued prompt, an abort) supersedes it.
   */
  savingOutcome?: RunOutcome;
  /** The pending outcome that another save already put on disk (its own save may still fail). */
  outcomeOnDisk?: RunOutcome;
}

/** A subagent's tie to its parent (CHIP-217). */
interface SubagentLink {
  parentId: string;
  name: string;
  /** The parent was stopped or deleted, or the daemon is stopping: the run ends `interrupted`, with no report. */
  interrupted?: boolean;
  /** The run ended and was handled: nothing more happens to it. */
  ended?: boolean;
}

interface PendingPermission {
  request: PermissionRequest;
  /** The call as checked, to check again when the mode or the rules change. */
  call: CallContext;
  /** Ends the wait: the call runs (`once`, `always`, `mode`, `rule`) or not (`deny`, `aborted`). */
  settle(outcome: PermissionOutcome): void;
}

/** The agent's ask to work as a role with more rights (ROLE-197), waiting for the user's answer. */
interface PendingRoleSwitch {
  request: RoleSwitchRequest;
  /** Ends the wait: with the user's answer, or `aborted` when the turn was stopped. */
  settle(outcome: RoleSwitchOutcome): void;
}

interface PendingQuestion {
  request: QuestionRequest;
  /**
   * Ends the wait: with the answer, or `null` when the turn was stopped. `by`: who answered a question to the
   * parent (`user` by default).
   */
  settle(answer: QuestionAnswer | null, by?: QuestionAnsweredBy): void;
}

/** How a run ended; applied to the session only once its record is saved. */
interface RunOutcome {
  status: SessionStatus;
  error?: UserError;
  recap?: string;
  /** For a chip's report: text of this turn only (a failed or stopped turn keeps no older recap). */
  turnRecap?: string;
  /** For `stopped`: who stopped the run, when known. */
  stop?: StopInfo;
  /** For `done`: the turn ended on a reply cut by the reply length limit (POLISH-243). */
  lengthCut?: LengthCut;
  /**
   * When the outcome was first applied: the `updatedAt` it sets, the same on disk and for the clients (POLISH-114,
   * the chat list's order after a restart).
   */
  at?: number;
}

const RECAP_MAX_LINES = 3;
const RECAP_MAX_CHARS = 300;
const TITLE_MAX_CHARS = 60;

/**
 * A pi user message with the daemon's `origin` mark and, for a message from another session, its `source`
 * (TALK-120); both kept in the transcript, ignored by providers. The model reads the source in the text.
 */
/** A message the user wrote themselves (ROLE-204): not a chip's report, not another session's message. */
function isOwnUserMessage(m: AgentMessage): m is MarkedUserMessage {
  return m.role === "user" && !(m as MarkedUserMessage).origin && !(m as MarkedUserMessage).source;
}

type MarkedUserMessage = Extract<AgentMessage, { role: "user" }> & {
  origin?: MessageOrigin;
  source?: MessageSource;
  web?: WebTaintSource[];
  /** Names of the user's pictures (POLISH-176), by the order of the content's image blocks. */
  images?: string[];
};

/** A pi reply with the daemon's mark of who stopped it (kept in the transcript, ignored by providers). */
/**
 * A pi reply with the daemon's marks (kept in the transcript, ignored by providers): who stopped it, and the
 * server and tool of each MCP tool call by call id (MCP-055).
 */
/**
 * `mcp`: the MCP calls' server and tool by call id; `mcpCalls`: the same by the call's place among the reply's
 * calls (`null`: not MCP), which holds when a model repeats ids (empty ones included). Read `mcpCalls` first.
 */
/** A session's work tree written down as a git tree (CHAT-101): where it is and the tree's id. */
interface TurnTree {
  top: string;
  tree: string;
}

/** A finished turn's stats on its last reply, until the reply is saved (POLISH-083). */
interface StagedStats {
  reply: AssistantMessage;
  stats: TurnStats;
}

type MarkedAssistantMessage = AssistantMessage & {
  stop?: StopInfo;
  mcp?: Record<string, McpToolRef>;
  mcpCalls?: (McpToolRef | null)[];
  /** The last reply of a turn that ended `done`: the turn's stats (POLISH-083). */
  turnStats?: TurnStats;
  /** The last reply of a turn that changed files: which ones (CHAT-101). */
  turnChanges?: TurnChanges;
  /** A reply cut by the reply length limit (POLISH-243), marked when it ended. */
  lengthCut?: LengthCut;
};

type TaskReportOrigin = Extract<MessageOrigin, { kind: "taskReport" }>;

/**
 * A reply cut off mid-stream by the transport (the server died while answering). Not `llm_unreachable`
 * for the user, but worth asking the server whether it is still there.
 */
const STREAM_CUT = /socket connection was closed|socket hang up|other side closed|ECONNRESET|premature close|terminated|timed out|timeout/i;

/** What the model reads when the user refused a call. Model-facing, so English. */
function deniedText(tool: string): string {
  return (
    `Permission denied: the user did not allow this ${tool} call, so it was not run. ` +
    `Do not try to get the same effect another way. Ask the user how to proceed, or continue with something else.`
  );
}

function makeRequest(
  toolCallId: string,
  tool: string,
  args: unknown,
  project: string,
  decision: Extract<Decision, { allow: false }>,
  mcp?: PermissionRequest["mcp"],
  parentToolCallId?: string,
): PermissionRequest {
  const request: PermissionRequest = {
    id: randomUUID(),
    toolCallId,
    tool,
    args,
    dangerous: decision.dangerous,
    reasons: decision.reasons,
    project,
    at: Date.now(),
  };
  if (decision.alwaysRules) request.alwaysRules = decision.alwaysRules;
  if (mcp) request.mcp = { ...mcp };
  if (parentToolCallId !== undefined) request.parentToolCallId = parentToolCallId;
  return request;
}

/** What the model reads when the turn was stopped while the call waited for permission. */
const ABORTED_TEXT = "Aborted: the session was stopped";

/** The message `resume` adds: pi continues only from a user message or a tool result. */
const RESUME_TEXT = "Continue the task from where you stopped.";

export class SessionManager implements SubagentHost, TaskHost, QuestionHost, RoleSwitchHost, ParentQuestionHost, ParentNoteHost, ChapterHost, PlanHost, ChipProposalHost, WebToolsHost, DesignShowHost, BrowserToolsHost, ImageGenHost {
  private readonly sessions = new Map<string, LiveSession>();
  /** The `waitingId` of each waiting message the clients were told of (POLISH-244): kept while the message lives. */
  private readonly waitingIds = new WeakMap<AgentMessage, string>();
  /** Ids of background subagents (CHIP-217), kept after they end: nothing about them reaches the clients. */
  private readonly hidden = new Set<string>();
  /** Chip proposals being started (`<session id>:<proposal id>`, CHAT-099): a second reply meanwhile is refused. */
  private readonly startingProposals = new Set<string>();
  /** Session ids waiting for a run slot, FIFO. */
  private readonly queue: string[] = [];
  private readonly running = new Set<string>();
  private readonly listeners = new Set<Listener>();
  private readonly connections = new Map<string, ConnectionConfig>();
  /** Connections held by sessions still being created (`reserveConnections`). */
  private readonly reserved = new Map<string, number>();
  /** Connections whose model server is known to be down: their sessions wait (SPEC 4.4). */
  private readonly offline = new Set<string>();
  /** How to ask a connection's model server whether it answers (`setConnectionProbe`). */
  private readonly probes = new Map<string, () => Promise<boolean>>();
  /** What a turn waits for before its model is asked (`setModelWait`, CONN-120, CONN-140). */
  private modelWait: ModelWait | undefined;
  /** Told before a turn's model wait and after the turn ends (`setModelLook`, CONN-141). */
  private modelLook: ((ref: SessionModelRef) => void) | undefined;
  /** Told when a subagent went (`setSubagentGone`, REL-220): a model only it kept may be free now. */
  private subagentGone: ((ref: SessionModelRef) => void) | undefined;
  private readonly toolsFactory: ToolsFactory;
  private readonly modelFactory: (modelId: string, connectionId: string) => Model<any>;
  /** Tail of the store operations per session id; kept until the last one settles. */
  private readonly storeOps = new Map<string, Promise<void>>();
  /** Runs in flight, including their status update and save after the agent settles. */
  private readonly runs = new Set<Promise<void>>();
  /** Git changes to repositories (worktrees, branches, merges) run one at a time. */
  private gitTail: Promise<unknown> = Promise.resolve();
  private readonly worktreesDir: string;
  private readonly scratchDir: string;
  /** The user's home folder: a chat's `bash` and `~` (POLISH-222). */
  private readonly home: string;
  /** A chat's protected places (POLISH-222). */
  private readonly chatProtected: readonly string[];
  /** Folder of the chat sessions' drawings (DES-142, DES-144). */
  private readonly designsDir: string;
  /** Folder of the user messages' images of sessions other than chats (POLISH-176). */
  private readonly imagesDir: string;
  /** The sessions' canvas files (CNV-169): read, checked, written, changes broadcast. */
  readonly canvases: CanvasService;
  private readonly maxActiveTasks: number;
  /** `start_task` calls still making their chip's worktree, per parent: they count toward the limit. */
  private readonly startingTasks = new Map<string, number>();
  private closed = false;
  /** `restore` is bringing records back (MEM-128): chats take their memory digest at its end. */
  private restoring = false;
  /** Allowlist, denylist and project rules of the permission modes (SPEC 7). */
  readonly permissions: PermissionRules;
  /** Runs back from a permission wait, waiting for a slot of their connection, oldest first. */
  private readonly slotWaiters: { s: LiveSession; resolve: () => void }[] = [];
  /** Sessions compacting outside a run (`compact` on an idle session): each holds a run slot. */
  private readonly compacting = new Set<string>();
  /** Sessions whose model change is being checked (`holdForModelChange`): a queued one does not start meanwhile. */
  private readonly held = new Map<string, number>();
  private readonly defaultMethod = createSummaryMethod();
  /** The sessions' dev servers (BRW-155): stopped with their session and with the daemon. */
  readonly devServers: DevServerManager;
  /** Image servers (IMG-201): ComfyUI and Draw Things; the ones the daemon started stop with it. */
  readonly imageServers: ImageServers;
  /** The app windows' browsers the `browser_*` tools act in (BRW-157); the server says which clients run one. */
  readonly browser: BrowserBridge;

  constructor(private readonly opts: SessionManagerOptions = {}) {
    this.browser = opts.browser ?? new BrowserBridge();
    this.devServers = new DevServerManager({ ...opts.devServers, onChange: (id, servers) => this.emit({ t: "devServers", id, servers }) });
    this.imageServers = new ImageServers(opts.imageServers);
    this.permissions = opts.permissions ?? new PermissionRules();
    this.permissions.subscribe((rules) => {
      this.emit({ t: "permissionRules", rules });
      // A new rule may cover a call that waits for the user.
      void this.recheckPermissions(() => true, "rule");
    });
    for (const c of opts.connections ?? []) this.connections.set(c.id, c);
    this.toolsFactory = opts.toolsFactory ?? (() => []);
    this.modelFactory = opts.modelFactory ?? ((id) => localModel(id));
    // Absolute: git resolves a relative path against the repository, the tools against the daemon's folder.
    this.worktreesDir = resolve(opts.worktreesDir ?? join(gremlinHome(), "worktrees"));
    this.scratchDir = resolve(opts.scratchDir ?? join(gremlinHome(), "scratch"));
    this.designsDir = resolve(opts.designsDir ?? designsDir(gremlinHome()));
    this.imagesDir = resolve(opts.imagesDir ?? join(gremlinHome(), IMAGES_DIR));
    this.home = resolve(opts.home ?? homedir());
    this.chatProtected = opts.chatProtected ?? [
      ...new Set([resolve(gremlinHome()), this.worktreesDir, this.scratchDir, this.designsDir, this.imagesDir, ...chatProtectedPaths(this.home)]),
    ];
    this.canvases = new CanvasService({
      rootOf: (id) => this.designRootRef(id),
      emit: (msg) => this.emit(msg),
      // A canvas edit from «Холст» follows the session branch contract (REL-193): its first change of files makes the
      // branch, as the agent's canvas tools do (`beforeTool`, CHIP-112).
      beforeUserWrite: async (id) => {
        const s = this.sessions.get(id);
        if (!s || s.deleted || !needsBranch(s.meta)) return false;
        await this.ensureBranch(s);
        return true;
      },
    });
    this.maxActiveTasks = Math.max(1, opts.maxActiveTasks ?? MAX_ACTIVE_TASKS);
  }

  /** Subscribe to events for all sessions. Returns an unsubscribe function. */
  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  list(): SessionMeta[] {
    return [...this.sessions.values()].filter((s) => !s.subagent).map((s) => this.outward(s));
  }

  /**
   * The models the sessions use now or next, the hidden subagents (CHIP-217) included: an app-loaded model one of them
   * still runs on is never unloaded.
   */
  modelsInUse(): SessionModelRef[] {
    const out: SessionModelRef[] = [];
    for (const s of this.sessions.values()) {
      if (s.deleted) continue;
      out.push(s.meta.model);
      if (s.meta.pendingModel !== undefined) out.push(s.meta.pendingModel);
    }
    return out;
  }

  /**
   * The own folder of a session without a folder that `cwd` names, as the session has it (POLISH-084): MCP
   * commands for it (the settings) see only the global servers, as its turns do. Null: not such a folder.
   */
  scratchFolderAt(cwd: string): string | null {
    const at = resolve(cwd);
    for (const s of this.sessions.values()) if (s.meta.scratch && s.meta.cwd === at) return s.meta.cwd;
    return null;
  }

  get(id: string): SessionMeta | undefined {
    const s = this.sessions.get(id);
    return s && !s.subagent ? this.outward(s) : undefined;
  }

  /**
   * What the clients see of session `s` (CHIP-217): its meta, and while one of its subagents waits for the user's
   * permission and the session has no card of its own, that card, the session `waiting` for it. The session's own
   * status stays as it is inside the daemon (its runs, its saves).
   */
  private outward(s: LiveSession): SessionMeta {
    const meta = { ...s.meta };
    const ask = this.shownSubagentAsk(s);
    if (ask) {
      meta.status = "waiting";
      meta.permissionRequest = ask;
      delete meta.queueReason;
    }
    return meta;
  }

  /** The card of a subagent session `s` shows now (CHIP-217): the oldest one, unless `s` has a card of its own. */
  private shownSubagentAsk(s: LiveSession): PermissionRequest | undefined {
    if (s.permission || s.deleted) return undefined;
    for (const sub of s.subagentAsks) {
      const request = sub.permission?.request;
      if (request && sub.subagent) return { ...request, subagent: { id: sub.meta.id, name: sub.subagent.name } };
    }
    return undefined;
  }

  /** A permission card of `s` came up (CHIP-217): a subagent's joins its parent's queue; a session's own hides theirs. */
  private subagentAskStarted(s: LiveSession): void {
    const parent = s.subagent ? this.sessions.get(s.subagent.parentId) : s;
    if (!parent) return;
    if (s.subagent && !parent.subagentAsks.includes(s)) parent.subagentAsks.push(s);
    this.syncSubagentAsk(parent);
  }

  /** A permission card of `s` went with `outcome` (CHIP-217): out of its parent's queue; the next card shows. */
  private subagentAskEnded(s: LiveSession, outcome: PermissionOutcome, requestId: string): void {
    const parent = s.subagent ? this.sessions.get(s.subagent.parentId) : s;
    if (!parent) return;
    if (s.subagent) {
      const at = parent.subagentAsks.indexOf(s);
      if (at >= 0) parent.subagentAsks.splice(at, 1);
    }
    const shown = parent.shownAsk;
    this.syncSubagentAsk(parent, s.subagent ? outcome : "aborted");
    // A subagent's card answered while the parent's own card hid it: the reply still learns its outcome.
    if (s.subagent && shown !== requestId && !parent.deleted) this.emit({ t: "permissionResolved", id: parent.meta.id, requestId, outcome });
  }

  /** Tells the clients when the subagent card session `s` shows changed (CHIP-217). */
  private syncSubagentAsk(s: LiveSession, outcome: PermissionOutcome = "aborted"): void {
    if (s.deleted) return;
    const ask = this.shownSubagentAsk(s);
    if (ask?.id === s.shownAsk) return;
    const was = s.shownAsk;
    s.shownAsk = ask?.id;
    // The card that went: answered (`outcome`), stopped, or hidden by the session's own card (shown again after it).
    if (was !== undefined && !s.permission) this.emit({ t: "permissionResolved", id: s.meta.id, requestId: was, outcome });
    this.emit({ t: "session", session: { ...s.meta } });
    if (ask) this.emit({ t: "permissionRequest", id: s.meta.id, request: ask });
  }

  /** Transcript of a session in the client format; images within `MAX_SNAPSHOT_IMAGES_BASE64`, newest first. */
  snapshot(id: string): ChatMessage[] {
    return capSnapshotImages(this.transcriptOf(this.require(id)));
  }

  /** The transcript of `s` in the client format, every image with its data. */
  private transcriptOf(s: LiveSession): ChatMessage[] {
    const url = s.agent.state.model.baseUrl;
    // Each compaction (M6) and each change of the model (POLISH-085) stands where it happened: the GUI draws its
    // bar there. At one place, in the order they happened.
    const out: ChatMessage[] = [];
    const marks = [
      ...s.compactions.map((r) => ({ at: r.at, timestamp: r.timestamp, message: () => compactionMessage(r) })),
      ...s.modelChanges.map((r) => ({ at: r.at, timestamp: r.timestamp, message: () => modelChangeMessage(r) })),
      ...s.roleChanges.map((r) => ({ at: r.at, timestamp: r.timestamp, message: () => roleChangeMessage(r) })),
    ].sort((a, b) => a.at - b.at || a.timestamp - b.timestamp);
    let k = 0;
    s.agent.state.messages.forEach((m, i) => {
      while (k < marks.length && marks[k]!.at <= i) out.push(marks[k++]!.message());
      const c = toChatMessage(m, url);
      if (c?.role === "assistant" && s.unsavedStats.has(m)) delete c.turnStats;
      if (c?.role === "toolResult") {
        const cut = s.truncations.find((r) => r.index === i);
        if (cut) c.truncated = truncationInfo(cut);
      }
      if (c) out.push(c);
    });
    while (k < marks.length) out.push(marks[k++]!.message());
    // Generated images (IMG-202) are read from disk newest first, only while the snapshot's images budget lasts: the
    // rest stay named, read with `image.read` (codex round 1).
    let left = MAX_SNAPSHOT_IMAGES_BASE64;
    for (let i = out.length - 1; i >= 0 && left > 0; i--) {
      const c = out[i]!;
      if (c.role !== "toolResult" || c.toolName !== IMAGE_GENERATE_TOOL || !c.images?.some((x) => x.name)) continue;
      const filled = this.withGeneratedData(s, c, left);
      for (const x of filled.role === "toolResult" ? (filled.images ?? []) : []) if (x.name && x.data) left -= x.data.length;
      out[i] = filled;
    }
    return out;
  }

  /**
   * What `open` sends (POLISH-176): the transcript and the waiting messages, their images within one
   * `MAX_SNAPSHOT_IMAGES_BASE64` together (the waiting ones are the newest: first in), the rest read with `image.read`.
   */
  opening(id: string): { messages: ChatMessage[]; waiting: ChatMessage[] } {
    const s = this.require(id);
    // Capped once, over both: a picture the transcript alone would drop may keep its data when room is left.
    const messages = this.transcriptOf(s);
    const waiting = this.waitingChat(s, this.waitingOf(s), false);
    const capped = capSnapshotImages([...messages, ...waiting]);
    return { messages: capped.slice(0, messages.length), waiting: capped.slice(messages.length) };
  }

  /**
   * Messages sent to session `id` that the model has not read yet (POLISH-121): shown after the transcript,
   * in the order the model reads them. Sent with `snapshot` and in the `waiting` event.
   */
  waiting(id: string): ChatMessage[] {
    const s = this.require(id);
    return this.waitingChat(s, this.waitingOf(s));
  }

  /**
   * What `waiting` lists: the follow-ups the running agent holds, and while a turn waits for its server
   * (`turnCarry`, cleared by a stop and by the run that goes on) the prompts it goes on with (the daemon's own
   * «continue» is not one).
   */
  private waitingOf(s: LiveSession): AgentMessage[] {
    // In the order the agent reads them: steering, then follow-ups, each in the order sent.
    const steered = s.inAgentQueue.filter((m) => s.steered.has(m));
    const followUps = s.inAgentQueue.filter((m) => !s.steered.has(m));
    return [...s.carried, ...steered, ...followUps, ...(s.turnCarry ? s.pending.filter((m) => m !== s.autoResume) : [])];
  }

  private waitingChat(s: LiveSession, messages: AgentMessage[], cap = true): ChatMessage[] {
    const url = s.agent.state.model.baseUrl;
    const out = messages.flatMap((m) => {
      const c = toChatMessage(m, url);
      if (c?.role !== "user") return [];
      // The handle of a message the user may take back (POLISH-244).
      return [this.removableWaiting(s, m) ? { ...c, waitingId: this.waitingIdOf(m) } : c];
    });
    // Their pictures (POLISH-176) within the snapshot's budget, as one frame sends them all.
    return cap ? capSnapshotImages(out) : out;
  }

  /**
   * Whether the user may take back waiting message `m` (POLISH-244): their own words (no parent's message, no report),
   * held for the running agent (`inAgentQueue`, also while a stopped run settles) or for a turn waiting for its server
   * (`pending` with `turnCarry`). Not one a run already goes on with (`carried`): its turn has it.
   */
  private removableWaiting(s: LiveSession, m: AgentMessage): boolean {
    if (!isOwnUserMessage(m) || s.carried.includes(m)) return false;
    return s.inAgentQueue.includes(m) || (s.turnCarry !== undefined && m !== s.autoResume && s.pending.includes(m));
  }

  /** The `waitingId` of `m` (POLISH-244): made the first time it is asked for, the same while the daemon runs. */
  private waitingIdOf(m: AgentMessage): string {
    let id = this.waitingIds.get(m);
    if (id === undefined) {
      id = randomUUID();
      this.waitingIds.set(m, id);
    }
    return id;
  }

  /**
   * Takes back waiting message `waitingId` of session `id` (POLISH-244, `waiting.remove`): out of the agent's queue and
   * the daemon's lists, so the model never reads it. Returns its text and pictures for the input field, and `saved`:
   * true once the record without it is on disk, so a restart does not bring it back; false when the save failed (the
   * next save of the session writes it). Its picture files stay in the session's images folder: a name freed there
   * could go to another picture while a client still holds the old one under it (codex round 2).
   * `waiting_gone` when the session holds no such removable message (the model took it, the turn ended, the id is
   * unknown): nothing changes then. Synchronous, and called at the start of a task
   * (`QueuedAgent.removeQueued`): the agent cannot take the message halfway through.
   */
  removeWaiting(id: string, waitingId: string): { text: string; images: PromptImage[]; saved: Promise<boolean> } {
    const s = this.require(id);
    if (s.deleting || s.deleted) throw new DaemonError("unknown_session", { id });
    const gone = () => new DaemonError("waiting_gone", { id, waitingId: typeof waitingId === "string" ? waitingId : "" });
    if (typeof waitingId !== "string") throw gone();
    const m = this.waitingOf(s).find((x) => this.waitingIds.get(x) === waitingId);
    if (!m || !this.removableWaiting(s, m)) throw gone();
    s.agent.removeQueued(m);
    s.steered.delete(m);
    const queued = s.inAgentQueue.indexOf(m);
    if (queued >= 0) s.inAgentQueue.splice(queued, 1);
    else {
      s.pending.splice(s.pending.indexOf(m), 1);
      // A turn waiting for its server with no prompt left goes on with the daemon's own «continue» (`waitForServer`).
      if (s.pending.length === 0) {
        const resume: MarkedUserMessage = { role: "user", content: RESUME_TEXT, timestamp: Date.now(), origin: { kind: "resume" } };
        s.pending.push(resume);
        s.autoResume = resume;
      }
    }
    const chat = toChatMessage(m, s.agent.state.model.baseUrl);
    this.syncWaiting(s, chat);
    const saved = this.persist(s).then((failed) => failed === null, () => false);
    const text = chat?.role === "user" ? chat.text : "";
    const images = userImagesOf(m).flatMap((x) => (x.data === undefined ? [] : [{ name: x.name, mimeType: x.mimeType, data: x.data }]));
    return { text, images, saved };
  }

  /**
   * Tells the clients when the waiting messages of `s` changed (POLISH-121), or which of them the user may take back.
   * `removed`: the message a client just took back (REL-242); its pictures go without their data.
   */
  private syncWaiting(s: LiveSession, removed?: ChatMessage | null): void {
    if (s.deleted) return;
    const now = this.waitingOf(s).map((message) => ({ message, removable: this.removableWaiting(s, message) }));
    const was = s.waitingShown;
    if (now.length === was.length && now.every((x, i) => x.message === was[i]!.message && x.removable === was[i]!.removable)) return;
    s.waitingShown = now;
    const gone = removed?.role === "user" ? { ...removed, ...(removed.images ? { images: removed.images.map(({ data: _data, ...x }) => x) } : {}) } : undefined;
    this.emit({ t: "waiting", id: s.meta.id, messages: this.waitingChat(s, now.map((x) => x.message)), ...(gone ? { removed: gone } : {}) });
  }

  /**
   * Creates a session and queues its first prompt. By default the session gets its own worktree at the folder's
   * HEAD (SPEC 5.4): a chip on a new branch `agent/<slug>`, a root session on a detached HEAD until its first change
   * of files makes its branch (CHIP-112, `ensureBranch`); `inPlace` works right in the folder.
   * An in-place session is set up synchronously (no await before it is registered).
   * `onCreated` runs before any event about the new session is emitted.
   */
  async create(input: CreateSessionInput, onCreated?: (id: string) => void): Promise<SessionMeta> {
    // The first message's pictures (POLISH-176): checked before anything is made, saved once the session has its id; a
    // create that fails after that takes its images folder away.
    const pictures = promptImagesOf(input.images);
    let made: { id: string; place: ImagesPlace } | undefined;
    try {
      return await this.createSession(input, onCreated, pictures, (id, place) => (made = { id, place }));
    } catch (err) {
      if (made && !this.sessions.has(made.id)) await this.removeImages(made.id, made.place);
      throw err;
    }
  }

  private async createSession(
    input: CreateSessionInput,
    onCreated: ((id: string) => void) | undefined,
    pictures: readonly PromptImage[],
    onImagesDir: (id: string, place: ImagesPlace) => void,
  ): Promise<SessionMeta> {
    this.assertOpen();
    const parent = input.parentId === undefined ? undefined : this.require(input.parentId);
    if (parent?.deleting) throw new DaemonError("unknown_session", { id: parent.meta.id });
    // A session without a folder has no chips (POLISH-078): no repository to branch them from.
    if (parent && folderless(parent.meta)) throw new Error("A session without a folder cannot start tasks.");
    const chat = !parent && input.chat === true;
    const scratch = !parent && !chat && input.scratch === true;
    // Blank checks only: the path and the text are used exactly as the user gave them.
    const folder = parent ? parent.meta.cwd : scratch || chat ? "" : paths.canonical(absolutePath(input.cwd));
    // Where the system has one spelling nothing awaits, so a session in the folder itself is registered at once.
    const picked = typeof folder === "string" ? folder : await folder;
    this.assertOpen();
    const prompt = typeof input.prompt === "string" ? input.prompt : "";
    if (!prompt.trim() && pictures.length === 0) throw new DaemonError("prompt_required");
    const modelId = typeof input.model === "string" ? input.model.trim() : "";
    if (!modelId) throw new DaemonError("no_model");

    const connectionId = input.connectionId?.trim() || parent?.meta.model.connectionId || LOCAL_CONNECTION_ID;
    if (input.permissionMode !== undefined && !isPermissionMode(input.permissionMode)) {
      throw new DaemonError("invalid_permission_mode", { mode: String(input.permissionMode) });
    }
    // The role (ROLE-186): checked before anything is made, against the kind of session and its model's window.
    const kind = sessionKindOf({ ...(chat ? { chat: true as const } : {}), ...(scratch ? { scratch: true as const } : {}), parentId: parent ? parent.meta.id : null });
    let role = baseRole(kind);
    if (input.role !== undefined && input.role !== null) {
      if (!isRoleId(input.role)) throw new DaemonError("unknown_role", { role: String(input.role) });
      const refusal = roleRefusal(input.role, kind, roleWindow(this.modelFactory(modelId, connectionId).contextWindow));
      if (refusal) throw roleUnavailable(input.role, refusal);
      role = input.role;
    }
    // The servers off (MCP-184): checked before anything is made; a chip gets its parent's.
    const ownMcpOff = parent || input.mcpOff === undefined ? [] : cleanMcpOff(input.mcpOff);
    if (ownMcpOff === null) throw new DaemonError("invalid_message");
    const chipModelId = !parent && !scratch && !chat && typeof input.chipModel === "string" ? input.chipModel.trim() : "";
    const chipConnectionId = input.chipConnectionId?.trim() || connectionId;

    const id = randomUUID();
    const title = normalizeTitle(input.title)
      ? makeTitle(normalizeTitle(input.title))
      : makeTitle(prompt) || (pictures[0] ? imageFileName(pictures[0].name, pictures[0].mimeType) : "");
    let images: SavedImage[] = [];
    if (pictures.length > 0) {
      const place = this.imagesPlaceOf({ id, chat });
      onImagesDir(id, place);
      images = saveImages(place, pictures, new Set());
    }
    let place: Pick<SessionMeta, "repoRoot" | "cwd" | "branch" | "isolation" | "worktree" | "scratch" | "chat" | "base"> = {
      repoRoot: picked,
      cwd: picked,
      branch: null,
      isolation: "in-place",
    };
    if (chat) {
      // No folder at all (POLISH-113): nothing is made, nothing on disk but the transcript.
      place = { repoRoot: "", cwd: "", branch: null, isolation: "in-place", chat: true };
    } else if (scratch) {
      const dir = this.scratchFolderOf(id);
      // Made only in a real `scratch` folder: a link there would put it elsewhere (POLISH-084, codex round 1).
      ensureScratchFolder(dir);
      // `shutdown` began meanwhile, or the create's deadline passed: nothing is registered, so the folder goes too (only the one
      // made here).
      if (this.closed || input.signal?.aborted || pastDeadline(input.deadline)) {
        if ((await this.scratchFolderState(dir, id).catch(() => "other" as const)) === "own") await rm(dir, { recursive: true, force: true }).catch(() => {});
        if (this.closed) throw new DaemonError("shutting_down");
        throwIfCancelled(input.signal, input.deadline);
      }
      place = { repoRoot: dir, cwd: dir, branch: null, isolation: "in-place", scratch: true };
    } else if (parent || input.inPlace !== true) {
      const repo = await inspectRepo(picked);
      // Named after the project, also for a chip whose parent's worktree is named after its session id.
      const { root, cwd } = worktreePaths(this.worktreesDir, (await mainWorktree(repo.top)) ?? repo.top, id, repo.subdir);
      /** Leaves the repository as it was. Errors are only logged: the caller reports its own. */
      const discard = async (name: string | null) => {
        try {
          await removeWorktree(repo.top, root);
          if (name) await deleteBranch(repo.top, name);
        } catch (err) {
          console.error(`cannot clean up worktree ${root}:`, err);
        }
      };
      const stillWanted = () => {
        if (this.closed) throw new DaemonError("shutting_down");
        if (parent?.deleting) throw new DaemonError("unknown_session", { id: parent.meta.id });
        throwIfCancelled(input.signal, input.deadline);
      };
      // One git operation, cleanup included, so `shutdown` waits for all of it.
      // What the changes view compares the session with (PANEL-093): the branch of the folder it forked from.
      let baseBranch: string | null = null;
      const branch = await this.withGit(async () => {
        stillWanted();
        baseBranch = await currentBranch(repo.top).catch(() => null);
        // A root session gets its branch at its first change of files (CHIP-112): until then a detached HEAD.
        const name = parent ? await freeBranchName(repo.top, title) : null;
        let added = false;
        try {
          // Inside the cleanup: a failing post-checkout hook leaves the checkout and branch behind.
          await addWorktree(repo.top, root, name, repo.head).catch(async (err) => {
            // Rolled back only when this request made the checkout: a branch of that name that another
            // git process made meanwhile (the add then fails without a checkout) is not ours.
            added = await isDirectory(root);
            throw err;
          });
          added = true;
          // A picked folder with only untracked or ignored files is not in the checkout: the agent still works there.
          await mkdir(cwd, { recursive: true });
          // HEAD may hold a symlink where the user has a real folder: the agent must stay inside its worktree.
          const real = await realpath(cwd);
          const realRoot = await realpath(root);
          if (!paths.inside(real, realRoot)) {
            throw new DaemonError("git_failed", undefined, `${cwd} leads out of the worktree (${real})`);
          }
          stillWanted();
        } catch (err) {
          if (added) await discard(name);
          throw err;
        }
        return name;
      });
      // `shutdown` may have begun while this awaited: it waits for git again, so this cleanup is covered.
      if (this.closed || parent?.deleting || input.signal?.aborted || pastDeadline(input.deadline)) {
        await this.withGit(() => discard(branch));
        stillWanted();
      }
      place = {
        repoRoot: parent ? parent.meta.repoRoot : picked,
        cwd,
        branch,
        isolation: "worktree",
        worktree: root,
        base: { branch: baseBranch, commit: repo.head },
      };
    }

    // The last look at the deadline (REL-240): from here to the queued turn nothing awaits, so a create that took too long
    // never starts one. A worktree or scratch folder made for it had its look right after its last await, where it can still
    // be removed (nothing awaits since): checked again here, the clock could leave it behind.
    if (!place.worktree && !place.scratch) throwIfCancelled(input.signal, input.deadline);
    const now = Date.now();
    const meta: SessionMeta = {
      id,
      parentId: parent ? parent.meta.id : null,
      title,
      ...place,
      model: { connectionId, modelId },
      // The form picks the chip model from the same server list as the session's model.
      ...(chipModelId ? { chipModel: { connectionId: chipConnectionId, modelId: chipModelId } } : {}),
      // A chip works under its parent's mode (SPEC 7).
      permissionMode: parent ? parent.meta.permissionMode : (input.permissionMode ?? this.permissions.getDefaultMode()),
      role,
      ...(!parent && input.origin === "cli" ? { origin: "cli" as const } : {}),
      ...(input.localOnly || parent?.meta.localOnly ? { localOnly: true as const } : {}),
      ...(input.ownServersOnly || parent?.meta.ownServersOnly ? { ownServersOnly: true as const } : {}),
      ...(input.review || parent?.meta.review ? { review: true as const } : {}),
      ...mcpOffMeta(parent ? parent.meta.mcpOff : ownMcpOff),
      status: "queued",
      recap: "",
      createdAt: now,
      updatedAt: now,
    };
    // The project's line in `projects.md` (MEM-128): the daemon adds it at the first session in the folder; the
    // model writes what the project is and where to look. Chips share their parent's project.
    if (this.opts.memory && !parent && !folderless(meta)) {
      try {
        this.opts.memory.ensureProject(meta.repoRoot);
      } catch (err) {
        console.warn(`[memory] cannot add the project ${meta.repoRoot}:`, err instanceof Error ? err.message : err);
      }
    }
    const s = this.attach(meta, []);
    // A role the user chose for the new session: the words of its first message do not change it (ROLE-204).
    if (input.role !== undefined && input.role !== null) s.userChoseRole = true;
    // Tool groups from the start (TOOL-173): the settings' for a model window over `SMALL_WINDOW`, and the parent's.
    if (this.opts.toolGroups) {
      const window = s.agent.state.model.contextWindow;
      const start = window > SMALL_WINDOW ? cleanGroups(this.opts.toolGroups.startGroups?.() ?? []) : [];
      // The role's groups (ROLE-186) after them, by the same rule as the start groups: only where they fit.
      const own = window > SMALL_WINDOW ? roleDef(role).groups : [];
      this.turnOnGroups(s, [...start, ...cleanGroups(input.toolGroups ?? []), ...own], false);
    }
    onCreated?.(id);
    this.emit({ t: "session", session: { ...meta } });
    if (parent) {
      const source = parentSource(parent.meta);
      this.enqueuePrompt(s, prompt, { kind: "parent", parentId: parent.meta.id }, false, source, forwardTaint(mergeTaint(input.briefWeb, parent.meta.webTaint ?? []), source));
    }
    else this.enqueuePrompt(s, prompt, undefined, false, undefined, undefined, images);
    return { ...s.meta };
  }

  /**
   * Sends a user message to a session: queued for idle sessions, a follow-up for running ones. `images` (POLISH-176):
   * pictures with it (`promptImagesOf`), saved in the session's images folder; the text may then be blank.
   */
  prompt(id: string, text: string, images?: unknown): void {
    this.assertOpen();
    const s = this.require(id);
    if (s.deleting) throw new DaemonError("unknown_session", { id });
    const body = typeof text === "string" ? text : "";
    const pictures = promptImagesOf(images);
    if (!body.trim() && pictures.length === 0) throw new DaemonError("text_required");
    this.assertWorktree(s);
    const saved = saveImages(this.imagesPlaceOf(s.meta), pictures, this.takenImages(s));
    this.enqueuePrompt(s, body, undefined, false, undefined, undefined, saved);
  }

  /** The images folder of a session (POLISH-176): a chat's `<designs>/<id>/images`, else `<images>/<id>`. */
  private imagesPlaceOf(meta: { id: string; chat?: boolean }): ImagesPlace {
    return sessionImagesPlace(meta, { images: this.imagesDir, designs: this.designsDir });
  }

  /**
   * Removes a session's images folder (POLISH-176) when it is there and its own (`ownImagesDir`: no part of the way to it
   * is a link). A failure is only logged.
   */
  private async removeImages(id: string, place: ImagesPlace): Promise<void> {
    try {
      const dir = ownImagesDir(place, false);
      if (dir) await rm(dir, { recursive: true, force: true });
    } catch (err) {
      console.warn(`[sessions] cannot remove the images of ${id}:`, err instanceof Error ? err.message : err);
    }
  }

  /**
   * The session's messages that may carry the user's pictures (POLISH-176): the transcript and those still waiting for
   * the agent, also the ones a turn carries across a wait for its server (`carried`), as `waiting` shows them.
   */
  private imageMessages(s: LiveSession): AgentMessage[] {
    return [...s.agent.state.messages, ...s.carried, ...s.pending, ...s.inAgentQueue];
  }

  /** Names of the images the session's messages carry, sent or still waiting for the agent (POLISH-176). */
  private takenImages(s: LiveSession): Set<string> {
    const taken = takenImageNames(this.imageMessages(s));
    // A generated image's name stays its own (IMG-202): a picture the user sends later never takes it (codex round 1).
    for (const g of generatedImages(s.agent.state.messages)) taken.add(g.name);
    return taken;
  }

  /**
   * An image of the session's user messages by its name (`image.read`, POLISH-176), or one `image_generate` saved in its
   * images folder (IMG-202).
   */
  readImage(id: string, name: string): { name: string; mimeType: string; data: string } {
    const s = this.require(id);
    const found = typeof name === "string" ? findUserImage(this.imageMessages(s), name) : undefined;
    if (found?.data) return { name: found.name, mimeType: found.mimeType, data: found.data };
    const generated = typeof name === "string" ? generatedImages(s.agent.state.messages).find((g) => g.name === name) : undefined;
    // At most what a generation saves: the file may have been replaced since (codex round 2).
    const data = generated ? this.generatedData(s, generated.name, Math.ceil((MAX_IMAGE_BYTES * 4) / 3) + 4) : undefined;
    if (!generated || data === undefined) throw new DaemonError("image_not_found", { name: typeof name === "string" ? name : "" });
    return { name: generated.name, mimeType: generated.mimeType, data };
  }

  /** Saves a generated image in session `sessionId`'s images folder (`image_generate`, IMG-202) under a free name. */
  saveGeneratedImage(sessionId: string, image: { name: string; mimeType: string; data: string }): { name: string; path: string } {
    // A subagent's images go in its parent's folder (CHIP-217): they stay, and go, with the parent.
    const s = this.outwardOwner(this.live(sessionId));
    const taken = this.takenImages(s);
    const place = this.imagesPlaceOf(s.meta);
    let saved: SavedImage[];
    try {
      saved = saveImages(place, [image], taken);
    } catch (err) {
      throw new Error(err instanceof DaemonError ? `cannot save the image in ${placePath(place)}${err.message ? `: ${err.message}` : ""}` : String(err));
    }
    return { name: saved[0]!.name, path: join(placePath(place), saved[0]!.name) };
  }

  /**
   * The base64 of generated image `name` in session `s`'s images folder, when its file is there and its base64 is at
   * most `max` long; undefined otherwise. The folder is the session's own (never through a link).
   */
  private generatedData(s: LiveSession, name: string, max: number): string | undefined {
    try {
      const place = this.imagesPlaceOf(s.meta);
      const dir = ownImagesDir(place, false);
      if (!dir) return undefined;
      // Checked and read through one descriptor, never through a link, the folders still their own (REL-206).
      return readOwnFile(join(dir, name), Math.floor(max / 4) * 3, () => ownImagesDir(place, false) === dir)?.toString("base64");
    } catch {
      return undefined;
    }
  }

  /**
   * `c` with the data of its generated images (IMG-202) read from the session's images folder, each at most
   * `MAX_PROMPT_IMAGE_BASE64` and all within `budget`.
   */
  private withGeneratedData(s: LiveSession, c: ChatMessage, budget = Number.POSITIVE_INFINITY): ChatMessage {
    if (c.role !== "toolResult" || c.toolName !== IMAGE_GENERATE_TOOL || !c.images?.some((x) => x.name && x.data === undefined)) return c;
    let left = budget;
    return {
      ...c,
      images: c.images.map((x) => {
        if (!x.name || x.data !== undefined) return x;
        const data = this.generatedData(s, x.name, Math.min(MAX_PROMPT_IMAGE_BASE64, left));
        if (data === undefined) return x;
        left -= data.length;
        return { ...x, data };
      }),
    };
  }

  /** Appends user messages that never ran to an idle session's transcript and tells clients. */
  private keepInTranscript(s: LiveSession, messages: AgentMessage[]): void {
    for (const m of messages) {
      s.agent.state.messages.push(m);
      this.questionSeen(m);
      this.emitMessage(s, m);
      s.steered.delete(m);
    }
    if (s.carried.length > 0) s.carried = s.carried.filter((m) => !messages.includes(m));
    this.measureContext(s);
    this.syncWaiting(s);
  }

  /**
   * `<worktreesDir>/<repo>/<id>`, the folder `create` makes for session `id`, by its real path: a
   * symlink on the way may lead out of the worktrees dir. Unknown (missing, unreadable): not ours.
   */
  private async isOwnWorktreeFolder(path: string, id: string): Promise<boolean> {
    try {
      const real = await realpath(path);
      return basename(real) === id && dirname(dirname(real)) === (await realpath(this.worktreesDir));
    } catch {
      return false;
    }
  }

  /**
   * Its tools would fail on every call: say why instead. The own folder of a session without a folder is the
   * daemon's: removed by hand, it is made again (empty), the way the session started.
   */
  private assertWorktree(s: LiveSession): void {
    if (s.meta.isolation === "worktree" && s.meta.worktree) returnMovedFolder(s.meta.worktree);
    if (s.meta.isolation === "worktree" && !existsSync(s.meta.cwd)) {
      throw new DaemonError("worktree_missing", { path: s.meta.cwd });
    }
    if (s.meta.scratch) ensureScratchFolder(s.meta.cwd);
  }

  /** What the daemon runs in a folder it is about to remove stops first, where a running program keeps the folder (Windows). */
  private async releaseFolder(path: string): Promise<void> {
    if (platform.openFilesHoldFolders) await this.opts.onWorktreeRemoved?.(path);
  }

  /** The own folder of session `id` without a folder (POLISH-078): `<scratchDir>/<id>`. */
  private scratchFolderOf(id: string): string {
    return join(this.scratchDir, id);
  }

  /**
   * What is at `<scratchDir>/<id>`, the folder `create` makes for a session without a folder: `own` (a real
   * folder there, by its real path), `missing`, or `other` (a symlink or a file put in its place). A failed
   * lookup (no access) is `delete_failed`: the user can fix it and delete again.
   */
  private async scratchFolderState(path: string, id: string): Promise<"own" | "missing" | "other"> {
    if (path !== this.scratchFolderOf(id)) return "other";
    try {
      // Neither the scratch folder nor the session's folder may be a link (POLISH-084): a link at either
      // would take a recursive delete out of the data folder. Checked without following links, then the
      // real path against the data folder's own real path.
      const root = await lstat(this.scratchDir);
      if (root.isSymbolicLink() || !root.isDirectory()) return "other";
      const st = await lstat(path);
      if (st.isSymbolicLink() || !st.isDirectory()) return "other";
      const home = await realpath(dirname(this.scratchDir));
      return (await realpath(path)) === join(home, basename(this.scratchDir), id) ? "own" : "other";
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return "missing";
      throw new DaemonError("delete_failed", { id }, err instanceof Error ? err.message : String(err));
    }
  }

  /** Stops the current run, or takes the session out of the queue. A chip's parent is told either way. */
  abort(id: string): void {
    const s = this.require(id);
    // Its subagents stop with it (CHIP-217), and their cards go.
    this.stopSubagents(id, stopInfo("user"));
    // A compaction outside a run (`compact` on an idle session) stops too; its status does not change.
    s.compactAbort?.abort();
    const wasQueued = this.queue.includes(id);
    this.removeFromQueue(id);
    // The daemon's own "continue" after an outage is not the user's: it goes, the user's prompts stay.
    const dropped = s.pending.filter((m) => m !== s.autoResume);
    s.pending = [];
    s.autoResume = undefined;
    // A turn cut by an outage ends here: a later prompt starts a new one (POLISH-083).
    s.turnCarry = undefined;
    // Its described tools end with it (MCP-110); a running turn clears them when it settles.
    if (!this.running.has(id)) this.clearDescribed(s);
    const stop = stopInfo("user");
    if (this.running.has(id)) {
      // The run settles on its own and finishRun reports `stopped` (and tells the parent).
      this.stopRun(s, stop);
      // Prompts sent while an earlier stop of this run settled (REL-228) are not lost: like the follow-ups the run
      // held, they join the transcript without a reply once it settles (finishRun), shown as waiting until then.
      if (dropped.length > 0) {
        s.inAgentQueue.push(...dropped);
        this.syncWaiting(s);
        void this.persist(s);
      }
      return;
    }
    if (wasQueued) {
      // A turn an outage cut may have left programs running (Windows, WIN-247).
      void this.devServers.endJobs(id);
      // A `compact` the queued turn would have done goes with it.
      for (const w of s.compactWaiters.splice(0)) w.reject(new DaemonError("aborted"));
      this.dropQueuedCompaction(s);
      // The prompts stay in the transcript without a reply (as the saved record and a restart already
      // had them): `resume` then continues with the task, e.g. a chip's brief that never ran.
      this.keepInTranscript(s, dropped);
      // A role chosen during a turn an outage interrupted (ROLE-186): that turn ends here.
      if (s.meta.pendingRole && !s.idleCompaction) this.applyPendingRole(s, { save: false });
      this.setStatus(s, "stopped", undefined, stop);
      void this.persist(s);
      this.notifyParent(s, { status: "stopped" });
    }
  }

  /**
   * Continues a `stopped` or failed session with a new turn. pi continues only from a user message,
   * so a short "continue" message (`origin: resume`) goes in first.
   */
  resume(id: string): void {
    this.assertOpen();
    const s = this.require(id);
    if (s.deleting) throw new DaemonError("unknown_session", { id });
    const { status } = s.meta;
    const busy = this.running.has(id) || this.queue.includes(id);
    if (busy || (status !== "stopped" && status !== "error")) throw new DaemonError("not_resumable", { id, status });
    this.assertWorktree(s);
    this.enqueuePrompt(s, RESUME_TEXT, { kind: "resume" });
  }

  // ---- chip tools (SPEC 5.2), called by the parent's agent ----

  /**
   * `start_task`: a chip of root session `parentId` with its own worktree from the parent's HEAD, on
   * the parent's chip model (else its model) unless `model` is given. Resolves once the chip exists and its brief is queued.
   * Errors are for the model: plain text, or a `DaemonError` the tool explains.
   */
  async startTask(parentId: string, input: { title: string; brief: string; model?: string; groups?: readonly string[]; role?: string }, signal?: AbortSignal): Promise<SessionMeta> {
    this.assertOpen();
    const parent = this.require(parentId);
    if (parent.meta.parentId !== null) throw new Error("A task cannot start tasks of its own (one level of nesting).");
    const brief = typeof input.brief === "string" ? input.brief : "";
    if (!brief.trim()) throw new DaemonError("prompt_required");
    const active = this.activeTasks(parentId);
    if (active >= this.maxActiveTasks) {
      throw new Error(
        `Too many active tasks: ${active} of ${this.maxActiveTasks} are queued or running. ` +
          `Wait until one finishes (you will get a message), then start the next one.`,
      );
    }
    // The tool groups the parent names (TOOL-173): known ones only, an unknown name is the model's error to fix.
    const groups = input.groups ?? [];
    if (!Array.isArray(groups)) throw new Error("`groups` must be a list of tool group names.");
    const unknown = groups.filter((g) => !isToolGroupName(g));
    if (unknown.length > 0) throw new Error(`Unknown tool group ${unknown.map((g) => `"${String(g)}"`).join(", ")}. Groups: ${TOOL_GROUP_NAMES.join(", ")}.`);
    const own = typeof input.model === "string" && input.model.trim() ? input.model.trim() : null;
    const chipModel = this.chipModelOf(parent, own);
    // The chip's role (ROLE-186): the parent names it, an unknown or unfit one is the model's error to fix.
    const role = typeof input.role === "string" && input.role.trim() ? input.role.trim() : undefined;
    if (role !== undefined) {
      const roles = ROLE_IDS.filter((r) => roleDef(r).kinds.includes("chip"));
      if (!isRoleId(role)) throw new Error(`Unknown role "${role}". Roles of a task: ${roles.join(", ")}.`);
      const window = roleWindow(this.modelFactory(chipModel.model, chipModel.connectionId ?? parent.meta.model.connectionId).contextWindow);
      const refusal = roleRefusal(role, "chip", window);
      if (refusal) throw new Error(`${roleRefusalText(role, refusal)} Roles of a task: ${roles.join(", ")}.`);
    }
    const release = this.holdTaskPlace(parentId);
    try {
      return await this.create({ cwd: parent.meta.cwd, prompt: brief, parentId, title: input.title, signal, ...(groups.length > 0 ? { toolGroups: cleanGroups(groups) } : {}), ...(role !== undefined ? { role } : {}), ...chipModel });
    } finally {
      release();
    }
  }

  /**
   * A chip the user starts by hand from text selected in root session `parentId` (POLISH-080): what
   * `start_task` does (a worktree from the parent's HEAD, the parent's chip model, the 4-chip limit, the run
   * queue, the report to the parent), with the quote and the user's text as its brief. The parent's model
   * names it with a short request; on an error or after `chipTitleTimeoutMs` it is named after the first words
   * of the text (or the quote). Errors are codes for the client: `unknown_session`, `nested_chip` (a chip),
   * `scratch_chip` (a session without a folder), `chip_limit`, `prompt_required` (no quote and no text), and
   * those of `create` (`not_git_repo`, `no_commits`, `worktree_missing`, `git_failed`, `shutting_down`).
   */
  async startChip(parentId: string, input: { quote: string; text: string }, onCreated?: (id: string) => void): Promise<SessionMeta> {
    this.assertOpen();
    const parent = this.chipParent(parentId);
    const quote = typeof input.quote === "string" ? input.quote : "";
    const text = typeof input.text === "string" ? input.text : "";
    // Checked on what the user gave, before any markup (a quote of non-breaking spaces is nothing to do).
    if (!quote.trim() && !text.trim()) throw new DaemonError("prompt_required");
    const brief = chipBrief(quote, text);
    // The parent's web data as the quote is taken (codex round 2): a compaction while the title is made keeps it.
    return this.launchChip(parent, brief, () => this.chipTitle(parent, brief, quote, text), onCreated, parent.meta.webTaint?.map((x) => ({ ...x })));
  }

  /** The root session with a folder that a chip the user starts goes under (POLISH-080); throws the codes of `startChip`. */
  private chipParent(parentId: string): LiveSession {
    const parent = this.sessions.get(typeof parentId === "string" ? parentId : "");
    // A subagent (CHIP-217) is unknown to the clients: never a chip's parent.
    if (!parent || parent.subagent || parent.deleting || parent.deleted) throw new DaemonError("unknown_session", { id: String(parentId) });
    const id = parent.meta.id;
    if (parent.meta.parentId !== null) throw new DaemonError("nested_chip", { id });
    if (folderless(parent.meta)) throw new DaemonError("scratch_chip", { id });
    return parent;
  }

  /**
   * Starts a chip the user asked for (POLISH-080 by hand, CHAT-099 from a proposal) under `parent`: the worktree
   * check, the 4-chip limit (`chip_limit`), the repository check, then `title()` and `create`.
   */
  private async launchChip(parent: LiveSession, brief: string, title: () => Promise<string>, onCreated?: (id: string) => void, briefWeb?: WebTaintSource[]): Promise<SessionMeta> {
    const id = parent.meta.id;
    this.assertWorktree(parent);
    const active = this.activeTasks(id);
    if (active >= this.maxActiveTasks) throw new DaemonError("chip_limit", { id, active, max: this.maxActiveTasks });
    // Held from now: the title request takes a while, and a second start meanwhile counts this one.
    const release = this.holdTaskPlace(id);
    try {
      // A folder outside git or a repository without commits cannot have a chip: said before the model is asked
      // (its tokens may cost). `create` inspects the repository again for the worktree.
      await inspectRepo(parent.meta.cwd);
      const name = await title();
      return await this.create({ cwd: parent.meta.cwd, prompt: brief, parentId: id, title: name, ...this.chipModelOf(parent, null), ...(briefWeb ? { briefWeb } : {}) }, onCreated);
    } finally {
      release();
    }
  }

  // ---- background subagents (CHIP-217), called by the parent's agent ----

  /**
   * `start_subagent`: a background subagent of root session `parentId`, a hidden session in the parent's folder (no
   * worktree, no branch, never listed or saved) on the parent's model and permission mode, its brief queued for a run
   * slot like any session. Returns at once. Errors are plain text for the model.
   */
  startSubagent(parentId: string, input: { brief: string; role?: string; groups?: readonly string[] }): SubagentInfo {
    this.assertOpen();
    const parent = this.require(parentId);
    if (parent.subagent || parent.meta.parentId !== null) throw new Error("A subagent or a task cannot start subagents (one level of nesting).");
    if (parent.deleting || parent.deleted) throw new Error(`Unknown session ${parentId}.`);
    if (folderless(parent.meta)) throw new Error("A session without a project folder cannot start subagents.");
    const brief = typeof input.brief === "string" ? input.brief : "";
    if (!brief.trim()) throw new Error("The brief is empty: describe the job.");
    if (parent.meta.isolation === "worktree" && !existsSync(parent.meta.cwd)) throw new Error(`The worktree ${parent.meta.cwd} is gone.`);
    const active = this.activeSubagents(parentId);
    const max = this.maxActiveSubagents();
    if (active >= max) {
      throw new Error(`Too many active subagents: ${active} of ${max} are queued or running. Wait until one reports (you will get a message), then start the next one.`);
    }
    // The tool groups the parent names (TOOL-173): known ones only.
    const groups = input.groups ?? [];
    if (!Array.isArray(groups)) throw new Error("`groups` must be a list of tool group names.");
    const unknown = groups.filter((g) => !isToolGroupName(g));
    if (unknown.length > 0) throw new Error(`Unknown tool group ${unknown.map((g) => `"${String(g)}"`).join(", ")}. Groups: ${TOOL_GROUP_NAMES.join(", ")}.`);
    // The roles of a chip (ROLE-186), checked against the parent's model.
    const role = typeof input.role === "string" && input.role.trim() ? input.role.trim() : "coder";
    if (!isRoleId(role) || !SUBAGENT_ROLES.includes(role)) throw new Error(`Unknown role "${role}". Roles of a subagent: ${SUBAGENT_ROLES.join(", ")}.`);
    const window = roleWindow(this.modelFactory(parent.meta.model.modelId, parent.meta.model.connectionId).contextWindow);
    const refusal = roleRefusal(role, "chip", window);
    if (refusal) throw new Error(`${roleRefusalText(role, refusal)} Roles of a subagent: ${SUBAGENT_ROLES.join(", ")}.`);
    const name = pickSubagentName(parent.subagentNames);
    parent.subagentNames.add(name);
    const id = randomUUID();
    const now = Date.now();
    const meta: SessionMeta = {
      id,
      parentId: null,
      title: name,
      repoRoot: parent.meta.repoRoot,
      cwd: parent.meta.cwd,
      branch: parent.meta.branch,
      isolation: parent.meta.isolation,
      ...(parent.meta.worktree !== undefined ? { worktree: parent.meta.worktree } : {}),
      model: { ...parent.meta.model },
      ...(parent.meta.localOnly ? { localOnly: true as const } : {}),
      ...(parent.meta.ownServersOnly ? { ownServersOnly: true as const } : {}),
      ...(parent.meta.review ? { review: true as const } : {}),
      ...mcpOffMeta(parent.meta.mcpOff),
      // The parent's mode, now and whenever it changes (`setPermissionMode`).
      permissionMode: parent.meta.permissionMode,
      role,
      status: "queued",
      recap: "",
      createdAt: now,
      updatedAt: now,
    };
    this.hidden.add(id);
    const sub = this.attach(meta, [], [], undefined, [], [], [], { parentId, name });
    // The project's rules key is the parent's (the same folder).
    if (parent.project !== undefined) sub.project = parent.project;
    // Tool groups from the start (TOOL-173), as `create` does: the settings', the parent's, the role's.
    if (this.opts.toolGroups) {
      const big = sub.agent.state.model.contextWindow > SMALL_WINDOW;
      const start = big ? cleanGroups(this.opts.toolGroups.startGroups?.() ?? []) : [];
      this.turnOnGroups(sub, [...start, ...cleanGroups(groups), ...(big ? roleDef(role).groups : [])], false);
    }
    const info: SubagentInfo = { id, name, status: "queued", startedAt: now };
    this.setSubagents(parent, [...(parent.meta.subagents ?? []), info]);
    // The brief comes from the parent (its web data with it, WEB-137), as a chip's does.
    const source = parentSource(parent.meta);
    this.enqueuePrompt(sub, brief, { kind: "parent", parentId }, false, source, forwardTaint(parent.meta.webTaint, source));
    return { ...(this.subagentEntry(parentId, id) ?? info) };
  }

  /** `list_subagents`: the subagents of session `parentId`, oldest first. */
  listSubagents(parentId: string): SubagentInfo[] {
    const parent = this.require(parentId);
    return (parent.meta.subagents ?? []).map((x) => ({ ...x }));
  }

  private maxActiveSubagents(): number {
    return Math.max(1, this.opts.maxActiveSubagents ?? MAX_ACTIVE_SUBAGENTS);
  }

  private maxRunningSubagents(): number {
    return Math.max(1, this.opts.maxRunningSubagents ?? MAX_RUNNING_SUBAGENTS);
  }

  /** The live subagents of session `parentId` (queued or running). */
  private subagentsOf(parentId: string): LiveSession[] {
    return [...this.sessions.values()].filter((x) => x.subagent?.parentId === parentId && !x.subagent.ended && !x.deleted);
  }

  private activeSubagents(parentId: string): number {
    return this.subagentsOf(parentId).length;
  }

  /** Subagents of session `parentId` that hold a run (a permission wait included). */
  private runningSubagents(parentId: string): number {
    return this.subagentsOf(parentId).filter((x) => this.running.has(x.meta.id)).length;
  }

  private subagentEntry(parentId: string, id: string): SubagentInfo | undefined {
    return this.sessions.get(parentId)?.meta.subagents?.find((x) => x.id === id);
  }

  /**
   * Puts the subagent list of `parent` (CHIP-217): the active ones always, of the finished ones the latest, within
   * `MAX_LISTED_SUBAGENTS`. Clients get a `session` event (not activity: `updatedAt` stays); saved unless a run will.
   */
  private setSubagents(parent: LiveSession, list: SubagentInfo[], save = true): void {
    let out = list;
    while (out.length > MAX_LISTED_SUBAGENTS) {
      const i = out.findIndex((x) => x.status !== "queued" && x.status !== "running");
      if (i < 0) break;
      // An ended subagent leaves the list: nothing of it can reach the clients any more.
      if (!this.sessions.has(out[i]!.id)) this.hidden.delete(out[i]!.id);
      out = [...out.slice(0, i), ...out.slice(i + 1)];
    }
    parent.meta.subagents = out;
    if (parent.deleted) return;
    this.emit({ t: "session", session: { ...parent.meta } });
    // A run saves the session at its end; a save now would write its transcript halfway.
    if (save && !this.running.has(parent.meta.id)) void this.persist(parent);
  }

  /** The status of subagent `s` in its parent's list. `save: false`: the caller saves the parent. */
  private setSubagentStatus(s: LiveSession, status: SubagentStatus, save = true): void {
    const link = s.subagent;
    const parent = link ? this.sessions.get(link.parentId) : undefined;
    if (!link || !parent) return;
    const list = parent.meta.subagents ?? [];
    const at = list.findIndex((x) => x.id === s.meta.id);
    if (at < 0 || list[at]!.status === status) return;
    const done = status !== "queued" && status !== "running";
    const entry: SubagentInfo = { ...list[at]!, status, ...(done ? { endedAt: Date.now() } : {}) };
    this.setSubagents(parent, list.map((x, i) => (i === at ? entry : x)), save);
  }

  /**
   * Stops the subagents of session `parentId` (CHIP-217): its stop, its delete. A queued one ends at once, a running
   * one when its run settles; neither reports, both end `interrupted`, and their permission cards go.
   */
  private stopSubagents(parentId: string, stop: StopInfo): void {
    for (const sub of this.subagentsOf(parentId)) {
      sub.subagent!.interrupted = true;
      if (this.running.has(sub.meta.id)) this.stopRun(sub, stop);
      else {
        this.removeFromQueue(sub.meta.id);
        sub.pending = [];
        this.subagentEnded(sub, undefined);
      }
    }
  }

  /**
   * Subagent `s` ended (CHIP-217): its run settled, or it was stopped before it ran. Its status goes to its parent's
   * list; a run that finished (`done`) or failed (`error`) reports to the parent with its last reply as a message, the
   * way a chip's report does; then it goes away.
   */
  private subagentEnded(s: LiveSession, outcome: RunOutcome | undefined): void {
    const link = s.subagent;
    if (!link || link.ended) return;
    link.ended = true;
    const reported = outcome !== undefined && !link.interrupted && (outcome.status === "done" || outcome.status === "error");
    const status: SubagentStatus = reported ? (outcome.status as "done" | "error") : "interrupted";
    const report = reported ? subagentReportOf(s) : "";
    const web = s.meta.webTaint ? [...s.meta.webTaint] : undefined;
    const usage = s.meta.usage;
    this.disposeSubagent(s);
    try {
      this.subagentGone?.({ ...s.meta.model });
    } catch (err) {
      console.warn("[sessions] subagentGone failed:", err);
    }
    const parent = this.sessions.get(link.parentId);
    if (!parent || parent.deleted) return;
    // Its tokens count in the parent's total (saved there), never in the parent's context. A report is saved with its
    // status in one write of the parent (REL-220): a crash between two writes would leave a finished subagent without it.
    if (usage) this.addSubagentUsage(parent, usage, !reported);
    this.setSubagentStatus(s, status, !reported);
    if (!reported) return;
    const origin: TaskReportOrigin = { kind: "taskReport", taskId: s.meta.id, title: link.name, status: status as "done" | "error", branch: null, recap: report, subagent: true };
    if (status === "error" && outcome.error) origin.error = outcome.error;
    if (status === "done" && outcome.lengthCut) origin.lengthCut = outcome.lengthCut;
    this.deliverSubagentReport(parent, origin, web);
  }

  /** Adds the tokens of an ended subagent to `parent`'s count: kept with its other uncounted requests' tokens. */
  private addSubagentUsage(parent: LiveSession, u: TokenUsage, save = true): void {
    if (u.input + u.output + u.cacheRead + u.cacheWrite + u.totalTokens <= 0) return;
    parent.discardedUsage = addUsage(parent.discardedUsage ?? zeroUsage(), u);
    parent.meta.usage = addUsage(parent.meta.usage ?? zeroUsage(), u);
    // The status change right after sends it; a run saves the session at its end.
    if (save && !this.running.has(parent.meta.id)) void this.persist(parent);
  }

  /**
   * Hands a subagent's report to its parent: a follow-up of a running parent, a new turn of an idle one. The parent is
   * saved with it (its subagent list included) before a turn of it starts (REL-220): the report has no other copy.
   */
  private deliverSubagentReport(parent: LiveSession, origin: TaskReportOrigin, sources: WebTaintSource[] | undefined): void {
    if (parent.deleting || parent.deleted) return;
    const source: MessageSource = { kind: "chip", sessionId: origin.taskId, title: origin.title, subagent: true };
    const web = forwardTaint(sources, source);
    if (parent.meta.isolation === "worktree" && !existsSync(parent.meta.cwd)) {
      console.warn(`[sessions] subagent ${origin.title} ended, but its parent's worktree ${parent.meta.cwd} is gone`);
      if (!this.running.has(parent.meta.id)) void this.persist(parent);
      return;
    }
    if (this.closed) {
      // The daemon is stopping: no new turn, but the report is saved with the parent for after the restart.
      const msg: MarkedUserMessage = { role: "user", content: withSourceMarker(source, subagentReportText(origin)), timestamp: Date.now(), origin, source };
      if (web) {
        msg.web = web;
        this.addTaint(parent, web);
      }
      parent.pending.push(msg);
      void this.persist(parent);
      return;
    }
    // An idle parent waits in the queue until the save with the report is on disk: `enqueuePrompt` saves a queued
    // prompt, but one that starts a run at once is saved only when it enters the transcript. A running parent saves
    // the follow-up at once.
    const release = this.holdQueued(parent.meta.id);
    this.enqueuePrompt(parent, subagentReportText(origin), origin, false, source, web);
    void (this.storeOps.get(parent.meta.id) ?? Promise.resolve()).finally(release);
  }

  /** Drops subagent `s` (CHIP-217): out of the queue, the sessions and its parent's card queue. Its id stays hidden while its parent lists it. */
  private disposeSubagent(s: LiveSession): void {
    const id = s.meta.id;
    this.removeFromQueue(id);
    s.deleted = true;
    void this.devServers.endJobs(id);
    s.toolProgress.reset();
    s.unsubscribe();
    this.sessions.delete(id);
    const parent = s.subagent ? this.sessions.get(s.subagent.parentId) : undefined;
    if (!parent || parent.deleted) this.hidden.delete(id);
    if (parent) {
      const at = parent.subagentAsks.indexOf(s);
      if (at >= 0) {
        parent.subagentAsks.splice(at, 1);
        this.syncSubagentAsk(parent);
      }
    }
  }

  /** The session the clients see for `s` (CHIP-217): a subagent's parent (gone: the subagent, deleted), else `s`. */
  private outwardOwner(s: LiveSession): LiveSession {
    if (!s.subagent) return s;
    const parent = this.sessions.get(s.subagent.parentId);
    return parent && !parent.deleted ? parent : s;
  }

  /** The session whose branch a change of files of `s` makes (CHIP-112): a subagent's parent, else `s` itself. */
  private branchOwner(s: LiveSession): LiveSession | undefined {
    if (!s.subagent) return s;
    const parent = this.sessions.get(s.subagent.parentId);
    return parent && !parent.deleted ? parent : undefined;
  }

  // ---- chip proposals (CHAT-099, DESIGN-SPEC 5.5 element 04) ----

  /** `propose_chip` of session `sessionId`: a pending proposal, saved with the session and broadcast. */
  proposeChip(sessionId: string, toolCallId: string, title: string, brief: string): ChipProposal {
    const s = this.live(sessionId);
    const proposal: ChipProposal = { id: randomUUID(), toolCallId, title, brief, status: "pending", at: Date.now() };
    // The brief was written with the session's web data in its context (WEB-137): the chip gets it at the start.
    if (s.meta.webTaint) proposal.web = s.meta.webTaint.map((x) => ({ ...x }));
    if (s.deleted) return proposal;
    s.meta.chipProposals = [...(s.meta.chipProposals ?? []), proposal];
    this.touch(s);
    void this.persist(s);
    return { ...proposal };
  }

  /**
   * The user's answer to chip proposal `proposalId` of root session `id` (CHAT-099): `start` starts the chip as
   * `startChip` does, with the proposal's brief and title; `dismiss` marks it. Returns the proposal as it is now.
   * Errors: `chip_proposal_gone` (not pending, or being started), those of `startChip` for `start` (the proposal
   * then stays pending), `invalid_message` (another action), `save_failed` (the decision holds in memory, so a
   * started proposal is not started twice, but did not reach the disk).
   */
  async chipProposalReply(id: string, proposalId: string, action: "start" | "dismiss", onCreated?: (id: string) => void): Promise<ChipProposal> {
    this.assertOpen();
    if (action !== "start" && action !== "dismiss") throw new DaemonError("invalid_message");
    const parent = this.chipParent(id);
    const sid = parent.meta.id;
    const key = `${sid}:${String(proposalId)}`;
    const proposal = parent.meta.chipProposals?.find((p) => p.id === proposalId);
    if (!proposal || proposal.status !== "pending" || this.startingProposals.has(key)) {
      throw new DaemonError("chip_proposal_gone", { id: sid, proposalId: String(proposalId) });
    }
    if (action === "dismiss") {
      await this.decideProposal(parent, proposal.id, { status: "dismissed" });
      return { ...this.proposalOf(parent, proposal.id)! };
    }
    this.startingProposals.add(key);
    try {
      const title = proposal.title;
      const chip = await this.launchChip(parent, proposal.brief, async () => title, onCreated, proposal.web);
      await this.decideProposal(parent, proposal.id, { status: "started", chipId: chip.id });
      return { ...(this.proposalOf(parent, proposal.id) ?? { ...proposal, status: "started", chipId: chip.id }) };
    } finally {
      this.startingProposals.delete(key);
    }
  }

  private proposalOf(s: LiveSession, proposalId: string): ChipProposal | undefined {
    return s.meta.chipProposals?.find((p) => p.id === proposalId);
  }

  /**
   * Records the user's decision on a proposal (a new list, so earlier `session` copies stay as they were) and saves
   * it; a failed save is `save_failed` (the decision holds in memory).
   */
  private async decideProposal(s: LiveSession, proposalId: string, decision: { status: "started" | "dismissed"; chipId?: string }): Promise<void> {
    if (s.deleted || !s.meta.chipProposals) return;
    const decidedAt = Date.now();
    s.meta.chipProposals = s.meta.chipProposals.map((p) => (p.id === proposalId ? { ...p, ...decision, decidedAt } : p));
    this.touch(s);
    const saveError = await this.persist(s);
    if (saveError !== null) throw new DaemonError("save_failed", { id: s.meta.id }, saveError);
  }

  /** Active chips of `parentId`, the ones still being created included (SPEC 5.2). */
  private activeTasks(parentId: string): number {
    return this.listTasks(parentId).filter((t) => isActive(t.status)).length + (this.startingTasks.get(parentId) ?? 0);
  }

  /** Counts a chip being created toward its parent's limit until the returned function is called. */
  private holdTaskPlace(parentId: string): () => void {
    this.startingTasks.set(parentId, (this.startingTasks.get(parentId) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = (this.startingTasks.get(parentId) ?? 1) - 1;
      if (left > 0) this.startingTasks.set(parentId, left);
      else this.startingTasks.delete(parentId);
    };
  }

  /** The model of a new chip: `own`, else the parent's chip model with its connection, else the parent's model. */
  private chipModelOf(parent: LiveSession, own: string | null): { model: string; connectionId?: string } {
    // The chip model of the session comes with its connection, so the chip queues on that connection.
    const model = own ?? parent.meta.chipModel?.modelId ?? parent.meta.model.modelId;
    const connectionId = own === null && parent.meta.chipModel ? parent.meta.chipModel.connectionId : undefined;
    return connectionId ? { model, connectionId } : { model };
  }

  /**
   * A title for a chip started by hand (POLISH-080): one short request to the parent's model, without tools
   * and with a small reply limit, outside the run queue (it is a few tokens, and waiting for the parent's own
   * run would only reach the timeout). Any failure, an empty or long answer, or the timeout: the first words.
   * Its tokens count to the parent, like a compaction's.
   */
  private async chipTitle(parent: LiveSession, brief: string, quote: string, text: string): Promise<string> {
    const fallback = fallbackChipTitle(quote, text);
    try {
      const answer = await this.shortRequest(parent, chipTitleContext(brief), CHIP_TITLE_MAX_TOKENS, this.opts.chipTitleTimeoutMs ?? CHIP_TITLE_TIMEOUT_MS);
      return cleanChipTitle(answer) || fallback;
    } catch (err) {
      console.warn(`[sessions] chip title request failed, using the first words: ${err instanceof Error ? err.message : String(err)}`);
      return fallback;
    }
  }

  /**
   * One short request to session `s`'s model (a chip title, POLISH-080; a commit message, PANEL-093): without
   * tools and with a small reply limit, outside the run queue. Its tokens count to the session, like a
   * compaction's. The answer's text; "" on an error, an abort or after `timeoutMs`. Throws only when the request
   * cannot be made (the caller falls back). `signal` aborts it (the answer is then ""); with `baseUrl` a model
   * on another server is not asked ("").
   */
  private async shortRequest(s: LiveSession, context: Context, maxReply: number, timeoutMs: number, signal?: AbortSignal, baseUrl?: string): Promise<string> {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), Math.max(1, timeoutMs));
    // The caller's abort ends the request like the timeout (POLISH-124: a new turn aborts the chapter check).
    if (signal?.aborted) ctl.abort();
    else signal?.addEventListener("abort", () => ctl.abort(), { once: true });
    try {
      const ask = async (): Promise<string> => {
        let model = s.agent.state.model;
        let apiKey = s.apiKey ?? this.opts.apiKey ?? "local";
        let temperature = s.run?.temperature;
        let profileMax = s.run?.maxTokens;
        let repeatPenalty = s.run?.repeatPenalty;
        if (this.opts.prepareRun) {
          const prepared = await this.opts.prepareRun(s.meta.model.connectionId, s.meta.model.modelId, runConstraints(s.meta));
          model = prepared.model;
          apiKey = prepared.apiKey ?? this.opts.apiKey ?? "local";
          temperature = prepared.run?.temperature;
          profileMax = prepared.run?.maxTokens;
          repeatPenalty = prepared.run?.repeatPenalty;
        }
        // `baseUrl` (POLISH-124): only that server may get the request.
        if (baseUrl !== undefined && model.baseUrl !== baseUrl) return "";
        // Within the profile's reply length and the model's own ceiling, as `complete` does.
        let maxTokens = profileMax !== undefined ? Math.min(profileMax, maxReply) : maxReply;
        if (model.maxTokens > 0) maxTokens = Math.min(maxTokens, model.maxTokens);
        const request: SimpleStreamOptions = {
          apiKey,
          maxTokens,
          cacheRetention: "none",
          signal: ctl.signal,
          ...(temperature !== undefined ? { temperature } : {}),
        };
        withRepeatPenalty(request, model, repeatPenalty);
        const stream = this.opts.streamFn ?? streamSimple;
        const reply = await (await stream(model, stableContext(model, context), request)).result();
        if (reply.usage && !s.deleted) this.addDiscardedUsage(s, usageOfCounts(reply.usage));
        if (reply.stopReason === "error" || reply.stopReason === "aborted") return "";
        return reply.content.map((c) => (c.type === "text" ? c.text : "")).join("");
      };
      // The timeout wins even over a stream that ignores its signal.
      const timedOut = new Promise<string>((done) => ctl.signal.addEventListener("abort", () => done(""), { once: true }));
      return await Promise.race([ask(), timedOut]);
    } finally {
      clearTimeout(timer);
      ctl.abort();
    }
  }

  /**
   * `message_task`: a message from the parent to its chip `id`. A running chip gets it as steering
   * (read after its current tool calls), an idle one starts a new turn. A chip waiting for the parent's answer
   * (`ask_parent`, TALK-121) gets the message as that answer (`answered`).
   */
  messageTask(parentId: string, id: string, text: string): { task: SessionMeta; steered: boolean; answered?: boolean } {
    this.assertOpen();
    const chip = this.sessions.get(typeof id === "string" ? id.trim() : "");
    if (!chip || chip.meta.parentId !== parentId || chip.deleting) {
      throw new Error(`No task with id ${String(id)} among this session's tasks. Call list_tasks for the ids.`);
    }
    const body = typeof text === "string" ? text : "";
    if (!body.trim()) throw new DaemonError("text_required");
    // Only a question the parent has read is what its message answers (TALK-123). The parent reads them in order:
    // older ones it never got (dropped from its queue) wait for no answer any more.
    const seenAt = chip.parentOwes?.findIndex((x) => x.seen) ?? -1;
    if (seenAt > 0) chip.parentOwes!.splice(0, seenAt);
    const owed = seenAt >= 0 ? chip.parentOwes![0] : undefined;
    const pending = chip.question;
    if (owed && !owed.why && pending && pending.request.to === "parent" && pending.request.id === owed.requestId) {
      // An answer resumes the chip's turn: its folder must still be there (TALK-121).
      this.assertWorktree(chip);
      chip.parentOwes!.shift();
      pending.settle({ text: body.trim() }, "parent");
      void this.persist(chip);
      return { task: { ...chip.meta }, steered: false, answered: true };
    }
    if (owed) {
      // The parent's late answer to a question that no longer waits (TALK-121): not delivered.
      chip.parentOwes!.shift();
      void this.persist(chip);
      const closed = { question: owed.question, why: owed.why ?? "stopped" };
      const why =
        closed.why === "user"
          ? "the user already answered it in the task's card, and the task went on with that answer"
          : "the task's turn was stopped, so the question no longer waits for an answer";
      throw new Error(
        `Not delivered: the task's question ${JSON.stringify(closed.question)} is closed (${why}). ` +
          "If you still have something to tell the task, call message_task again.",
      );
    }
    this.assertWorktree(chip);
    if (!isActive(chip.meta.status)) {
      // Waking an idle chip makes it active again: the same limit as `start_task`.
      const active = this.activeTasks(parentId);
      if (active >= this.maxActiveTasks) {
        throw new Error(
          `Too many active tasks: ${active} of ${this.maxActiveTasks} are queued or running. ` +
            `Wait until one finishes (you will get a message), then message this one.`,
        );
      }
    }
    const steered = this.running.has(chip.meta.id) && !chip.abortRequested;
    const parent = this.sessions.get(parentId);
    const source: MessageSource = parent ? parentSource(parent.meta) : { kind: "parent", sessionId: parentId, title: "" };
    this.enqueuePrompt(chip, body, { kind: "parent", parentId }, true, source, parent ? this.outgoingTaint(parent, source) : undefined);
    return { task: { ...chip.meta }, steered };
  }

  /**
   * `list_tasks` showed session `parentId` the results of chips `ids` (WEB-137): the web data those results were
   * written with comes into its context. Returns it (for the result's details), none when there is none.
   */
  tasksListed(parentId: string, ids: readonly string[]): WebTaintSource[] | undefined {
    const parent = this.sessions.get(parentId);
    if (!parent) return undefined;
    let web: WebTaintSource[] | undefined;
    for (const id of ids) {
      const chip = this.sessions.get(id);
      if (!chip || chip.meta.parentId !== parentId || !chip.meta.recap) continue;
      // As of its last report, and its context now (a result written since, not reported yet: codex round 2).
      const more = forwardTaint(mergeTaint(chip.recapWeb, chip.meta.webTaint ?? []), { kind: "chip", sessionId: id, title: chip.meta.title });
      if (more) web = mergeTaint(web, more);
    }
    this.addTaint(parent, web);
    return web;
  }

  /** `list_tasks`: the chips of session `parentId`, oldest first. */
  listTasks(parentId: string): SessionMeta[] {
    return [...this.sessions.values()]
      .filter((c) => c.meta.parentId === parentId && !c.deleting)
      .sort((a, b) => a.meta.createdAt - b.meta.createdAt)
      .map((c) => ({ ...c.meta }));
  }

  /**
   * Gives a session a new title: trimmed, line breaks turned into spaces. Clients get the `session`
   * event at once; the promise settles after the save and fails with `save_failed` if it did not
   * land (the new title stays in memory; the same rename again retries the save). `updatedAt` is kept:
   * renaming is not activity and must not reorder the sidebar.
   */
  async rename(id: string, title: string): Promise<void> {
    this.assertOpen();
    const s = this.require(id);
    if (s.deleting) throw new DaemonError("unknown_session", { id });
    const next = normalizeTitle(title);
    if (!next) throw new DaemonError("title_required");
    if (next !== s.meta.title) {
      s.meta.title = next;
      this.emit({ t: "session", session: { ...s.meta } });
      if (s.meta.chat) this.indexOp(() => this.opts.chatIndex?.setTitle(id, next));
    }
    // Saved even when unchanged: retrying after a failed save must reach the disk.
    const saveError = await this.persist(s);
    if (saveError !== null) throw new DaemonError("save_failed", { id }, saveError);
  }

  /**
   * Stops the session and removes it. For a worktree session the worktree goes too (unless
   * `removeWorktree: false`), after its run has settled, and the branch when `removeBranch` is set.
   * The git steps come first and are safe to repeat: a failed step leaves the session in place to retry.
   * With a store, the session is dropped (and clients told) only after the record is gone.
   */
  async delete(id: string, opts: DeleteOptions = {}): Promise<void> {
    const s = this.require(id);
    // Chip transcripts go only with the user's explicit consent (the dialog names them).
    const children = [...this.sessions.values()].filter((c) => c.meta.parentId === id && !c.deleted);
    if (children.length > 0 && opts.withChips !== true) throw new DaemonError("has_chips", { id, count: children.length });
    // The dialog named these chips: one started or deleted since was not confirmed.
    if (opts.chipIds !== undefined) {
      const confirmed = new Set(opts.chipIds);
      if (confirmed.size !== children.length || children.some((c) => !confirmed.has(c.meta.id))) {
        throw new DaemonError("has_chips", { id, count: children.length });
      }
    }
    // A chip deleted by another request meanwhile: its own options apply, never this delete's.
    const busy = children.find((c) => c.deleting);
    if (busy) throw new DaemonError("session_busy", { id: busy.meta.id });
    const removeTree = opts.removeWorktree !== false;
    const removeBranchToo = opts.removeBranch === true;
    // A folder that would be refused below (a link at it or at `scratch`): refused now, before its run stops and
    // its queued prompts go (POLISH-084, codex round 1). Checked again right before the removal.
    if (s.meta.scratch && opts.removeScratch === true && (await this.scratchFolderState(s.meta.cwd, id)) === "other") {
      throw new DaemonError("scratch_failed", { path: s.meta.cwd }, "not a folder of its own under the data folder");
    }
    // Set before anything else: no new chips, and chips stopped below do not report to this session.
    s.deleting = true;
    this.removeFromQueue(id);
    // Its subagents stop (CHIP-217): they work in its folder, which may go below.
    this.stopSubagents(id, stopInfo("delete"));
    // Its chips' notes (TALK-122) that waited with its prompts wait again: a delete that fails keeps them.
    s.taskNotes = [...s.pending.flatMap(noteOf), ...s.taskNotes];
    s.pending = [];
    // Dropped prompts are not waiting, also when the delete then fails (codex round 1).
    this.syncWaiting(s);
    if (this.running.has(id)) this.stopRun(s, stopInfo("delete"));
    // A `compact` the queued turn would have done goes with it (the run of a running one rejects its own).
    else {
      for (const w of s.compactWaiters.splice(0)) w.reject(new DaemonError("aborted"));
      this.dropQueuedCompaction(s);
    }
    const store = this.opts.store;
    /** The chip's branch went with this delete: its report to the parent names none. */
    let branchDeleted = false;
    try {
      // Its chips first, with the same options: a chip without its parent would hang in no tree.
      // A chip started meanwhile was refused (`deleting`), so these are all of them.
      for (const chip of [...this.sessions.values()].filter((c) => c.meta.parentId === id && !c.deleted)) {
        try {
          // The confirmed set was checked above; a chip has none of its own.
          await this.delete(chip.meta.id, { ...opts, chipIds: undefined });
        } catch (err) {
          const e = toUserError(err);
          // Which folder is held, and whose place it could not go back to.
          const { path, from } = e.code === "folder_in_use" ? (e.params ?? {}) : {};
          throw new DaemonError("chip_delete_failed", { id: chip.meta.id, code: e.code, ...(path ? { path } : {}), ...(from ? { from } : {}) }, e.detail);
        }
      }
      // The stopped run settles first: a tool still writing would put files back into a removed
      // worktree, and a chip's last reply must reach its recap for the report below.
      if (s.runPromise) await s.runPromise;
      // So do its subagents' runs (CHIP-217).
      for (const sub of [...this.sessions.values()]) if (sub.subagent?.parentId === id && sub.runPromise) await sub.runPromise;
      s.compactAbort?.abort();
      if (s.idleCompaction) await s.idleCompaction;
      // Its dev servers (BRW-155) stop before its folder goes: they hold files in it. A delete that fails below
      // leaves the session without them; the model starts them again when needed.
      await this.devServers.stopSession(id, false);
      // A folder an earlier try left beside its place (Windows) goes back first: what follows looks for it there. Also when
      // the folder is to stay: without the session nobody would know where it is.
      if (s.meta.worktree) returnMovedFolder(s.meta.worktree);
      if (s.meta.scratch) returnMovedFolder(s.meta.cwd);
      // Commits on a detached HEAD are not lost with the worktree (CHIP-112).
      if (removeTree) {
        await this.withGit(() => this.keepDetachedWork(s)).catch((err) =>
          console.warn(`[sessions] cannot keep the detached commits of ${id}: ${err instanceof Error ? err.message : String(err)}`),
        );
      }
      // Read after the run settled: its first change may have made the session's branch (CHIP-112).
      const { isolation, worktree, branch, repoRoot } = s.meta;
      if (isolation === "worktree" && (removeTree || removeBranchToo)) {
        await this.withGit(async () => {
          // Through the worktree first: the picked folder may have been moved or renamed since.
          const repo = await findRepo([...(worktree ? [worktree] : []), repoRoot]);
          // A branch is deleted only in the repository that made this session's worktree: a folder now
          // holding another repository may have a branch of the same name. Checked before the prune below.
          // A retry after the worktree went: the same path and the branch still at the tip seen then
          // (a repository put in its place would not have it).
          const tipNow = repo !== null && branch ? await branchTip(repo, branch) : null;
          const owned =
            repo !== null &&
            worktree !== undefined &&
            ((s.ownedRepo?.path === repo && s.ownedRepo.tip === tipNow) || (await hasWorktree(repo, worktree)));
          if (owned) s.ownedRepo = { path: repo, tip: tipNow };
          if (removeTree && worktree) {
            // Without the repository the folder goes alone: only the daemon's own folder of this session.
            const own = await this.isOwnWorktreeFolder(worktree, id);
            if (repo || own) {
              await this.releaseFolder(worktree);
              await removeWorktree(repo, worktree, own);
              void this.opts.onWorktreeRemoved?.(worktree);
            }
            else console.warn(`[sessions] not removing ${worktree}: not this session's folder under ${this.worktreesDir}`);
          }
          if (removeBranchToo && branch) {
            if (!owned) throw new DaemonError("git_failed", undefined, `cannot confirm the repository of branch ${branch}`);
            await deleteBranch(repo!, branch);
            branchDeleted = true;
          }
        });
      }
      if (s.meta.scratch) {
        const dir = s.meta.cwd;
        // Only the daemon's own folder of this session; gone already: nothing to remove.
        const keep = opts.removeScratch !== true;
        // Kept anyway: a failed lookup only means its MCP servers are left to the idle stop.
        const state = keep ? await this.scratchFolderState(dir, id).catch(() => "other" as const) : await this.scratchFolderState(dir, id);
        if (keep) console.warn(`[sessions] keeping ${dir}: the client did not confirm removing it`);
        // A link (or a file) at the scratch folder or at the session's folder: nothing is removed and the delete
        // fails, so the session stays until the user puts its folder right (POLISH-084).
        else if (state === "other") throw new DaemonError("scratch_failed", { path: dir }, "not a folder of its own under the data folder");
        else if (state === "own") {
          try {
            await this.releaseFolder(dir);
            await removeFolder(dir);
          } catch (err) {
            if (err instanceof DaemonError) throw err;
            throw new DaemonError("delete_failed", { id }, err instanceof Error ? err.message : String(err));
          }
        }
        // Global MCP servers that ran in its folder stop with it, also when the folder is already gone; never
        // through a link put in its place (that would stop another folder's servers).
        if (dir === this.scratchFolderOf(id) && state !== "other") void this.opts.onWorktreeRemoved?.(dir);
      }
      // A deleted chat leaves the search at once, its pieces and vectors (MEM-129): before the record goes, so a
      // delete the index refused fails and can be tried again.
      if (s.meta.chat && this.opts.chatIndex) {
        try {
          this.opts.chatIndex.remove(id);
        } catch (err) {
          throw new DaemonError("delete_failed", { id }, `the chat index: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      if (store) {
        try {
          await this.storeOp(id, () => store.delete(id));
        } catch (err) {
          throw new DaemonError("delete_failed", { id }, err instanceof Error ? err.message : String(err));
        }
      }
    } catch (err) {
      s.deleting = false;
      // Chips the cascade deleted before it failed: their last results stay in this session's history.
      for (const report of s.heldChipReports.splice(0)) this.reportToParentOf(s, report.origin, report.web);
      // The chip stays: its parent hears how the run this delete stopped ended.
      const held = s.heldReport;
      s.heldReport = undefined;
      if (held) this.notifyParent(s, held);
      if (!this.running.has(id)) {
        // Its queued prompts were dropped above: it will not run, so it must not stay `queued`.
        if (s.meta.status === "queued") this.setStatus(s, "stopped", undefined, stopInfo("delete"));
        // Saves were skipped while the delete was pending: the session stays, so save it now.
        void this.persist(s);
      }
      throw err;
    }
    if (s.deleted) return;
    s.deleted = true;
    s.toolProgress.reset();
    s.chapterCheck?.abort();
    // The ids of its ended subagents (CHIP-217); a live one's goes when it ends (`disposeSubagent`).
    for (const x of s.meta.subagents ?? []) if (!this.sessions.has(x.id)) this.hidden.delete(x.id);
    // No dev server for it from now on (one started meanwhile stops too).
    void this.devServers.stopSession(id);
    // Its pictures go with it (POLISH-176), also those of prompts it dropped before they ran: its own images folder,
    // never one reached through a link.
    await this.removeImages(id, this.imagesPlaceOf(s.meta));
    // The «Всегда» rules of a session without a folder were for its folder alone: they go with it, saved
    // before the delete is reported. A failed save is only logged: the session is gone either way, and the
    // next start removes them again (`pruneScratchRules`).
    if (s.meta.scratch || s.meta.chat) {
      await this.permissions
        .removeProject(s.project ?? (s.meta.chat ? chatRulesKey(id) : s.meta.repoRoot))
        .catch((err) => console.warn(`[sessions] cannot remove the rules of ${s.meta.repoRoot}:`, err instanceof Error ? err.message : err));
    }
    for (const w of s.compactWaiters.splice(0)) w.reject(new DaemonError("unknown_session", { id }));
    // Replaced by the report of the delete below.
    s.heldReport = undefined;
    s.unsubscribe();
    this.sessions.delete(id);
    // The dialog promises the chip's result stays in the parent's history (CHIP-030), running or not.
    // Queued before `sessionDeleted`: a client that waits for the chips (CLI --wait-tasks) sees the
    // parent busy with the report by the time the chip is gone.
    this.reportToParent(s, {
      kind: "taskReport",
      taskId: id,
      title: s.meta.title,
      status: "deleted",
      branch: branchDeleted ? null : s.meta.branch,
      recap: s.meta.recap,
    });
    this.emit({ t: "sessionDeleted", id });
  }

  /**
   * Brings back the sessions saved in the store (SPEC 9). Call once at startup, before clients
   * connect. A session saved while `running` or `queued` comes back `stopped`: its run died with
   * the daemon. Restored sessions take new prompts like any other.
   */
  async restore(): Promise<SessionMeta[]> {
    const store = this.opts.store;
    if (!store) return [];
    const restored: SessionMeta[] = [];
    this.restoring = true;
    /** «Всегда» rules of sessions without a folder saved under their old folder (`GREMLIN_HOME` moved): old to new. */
    const moved: [string, string][] = [];
    for (const record of await store.load()) {
      if (this.sessions.has(record.id)) continue;
      if (!isRestorable(record)) {
        console.warn(`[sessions] skipping saved session ${record.id}: not a session record`);
        continue;
      }
      const { messages, compactions, discardedUsage, truncations, modelChanges, roleChanges, taskNotes, parentOwes, recapWeb, userChoseRole, subagentNames, ...saved } = record;
      const meta: SessionMeta = { ...saved };
      // A role change that waited for the turn the daemon died with (ROLE-186): applied below, if the session can have it.
      const pendingRole = isRoleId(meta.pendingRole) ? meta.pendingRole : null;
      const pendingRoleReason = pendingRole !== null && typeof meta.pendingRoleReason === "string" ? meta.pendingRoleReason : undefined;
      delete meta.pendingRole;
      delete meta.pendingRoleReason;
      // A change that waited for the turn the daemon died with (POLISH-085): applied below, if it is one.
      const pendingModel = modelRefOf(meta.pendingModel);
      delete meta.pendingModel;
      // A compaction dies with the daemon; the saved ones come back with the record.
      delete meta.compacting;
      // Measured again (PANEL-090).
      delete meta.context;
      // The wait died with the daemon (see below); a new one gets its own reason.
      delete meta.queueReason;
      // A permission request dies with its turn: the session comes back `stopped` (CONN-037). So does a question (CHAT-097).
      delete meta.permissionRequest;
      delete meta.questionRequest;
      // So does the agent's ask for a wider role (ROLE-197).
      delete meta.roleSwitchRequest;
      // Chapters (PANEL-092): only well-formed ones whose call is in the saved transcript, numbered again in order.
      const chapters = restoredChapters(meta.chapters, messages ?? []);
      if (chapters.length > 0) meta.chapters = chapters;
      else delete meta.chapters;
      // Chip proposals (CHAT-099): only well-formed ones; a start the daemon died in stays pending.
      const proposals = restoredProposals(meta.chipProposals);
      if (proposals.length > 0) meta.chipProposals = proposals;
      else delete meta.chipProposals;
      // Subagents (CHIP-217) die with the daemon: a queued or running one comes back `interrupted`.
      const subagents = restoredSubagents(meta.subagents);
      if (subagents.length > 0) meta.subagents = subagents;
      else delete meta.subagents;
      if (!isPermissionMode(meta.permissionMode)) meta.permissionMode = "bypass";
      // A chip's latest note (TALK-122): only a well-formed one.
      if (meta.parentNote !== undefined && !isParentNote(meta.parentNote)) delete meta.parentNote;
      // Only the one known origin (CLI-234), and only on a root session.
      if (meta.origin !== undefined && (meta.origin !== "cli" || meta.parentId !== null)) delete meta.origin;
      // `localOnly` this daemon wrote only for older ones (REL-253): the session is `ownServersOnly`, not held to this Mac.
      const stored = meta as SessionMeta & Record<string, unknown>;
      // Saved before the mark existed (0.11.4 to 0.11.8): saved again below, so an older daemon finds `localOnly` too.
      const unmarked = meta.ownServersOnly === true && meta.localOnly !== true;
      if (stored[OWN_SERVERS_MARK] === true && meta.ownServersOnly === true && meta.localOnly === true) delete meta.localOnly;
      delete stored[OWN_SERVERS_MARK];
      if (meta.localOnly !== undefined && meta.localOnly !== true) delete meta.localOnly;
      if (meta.ownServersOnly !== undefined && meta.ownServersOnly !== true) delete meta.ownServersOnly;
      if (meta.review !== undefined && meta.review !== true) delete meta.review;
      if (meta.mcpOff !== undefined) {
        const off = cleanMcpOff(meta.mcpOff);
        if (off && off.length > 0) meta.mcpOff = off;
        else delete meta.mcpOff;
      }
      if (meta.status === "running" || meta.status === "queued" || meta.status === "waiting") {
        meta.status = "stopped";
        delete meta.error;
        // The daemon died with it: when it went down is not known, so the time it was found.
        meta.stop = stopInfo("restart");
      } else if (meta.status !== "stopped" || !isStopInfo(meta.stop)) {
        delete meta.stop;
      }
      // Only the literal `true` makes a session without a folder (an edited record may say "false"): any other
      // value is dropped here, so every later check of the flag agrees with this one.
      if (meta.scratch !== undefined && meta.scratch !== true) {
        console.warn(`[sessions] ${meta.id}: ignoring scratch ${JSON.stringify(meta.scratch)}`);
        delete meta.scratch;
      }
      // Only the literal `true` makes a chat session (POLISH-113), as for `scratch`; one flag only, `chat` first.
      if (meta.chat !== undefined && meta.chat !== true) {
        console.warn(`[sessions] ${meta.id}: ignoring chat ${JSON.stringify(meta.chat)}`);
        delete meta.chat;
      }
      if (meta.chat === true) {
        // As `create` makes it: no folder, in place, no branch, a root (an edited record must not name a folder).
        if (meta.cwd !== "" || meta.repoRoot !== "") console.warn(`[sessions] ${meta.id}: a chat has no folder, not ${meta.cwd}`);
        meta.cwd = "";
        meta.repoRoot = "";
        meta.isolation = "in-place";
        meta.branch = null;
        meta.parentId = null;
        delete meta.scratch;
        delete meta.worktree;
        delete meta.chipModel;
        delete meta.base;
      }
      // A session without a folder works in its own folder under this daemon's scratch folder, whatever the
      // record says (`GREMLIN_HOME` moved since, or the record was edited): never in some other place.
      if (meta.scratch === true) {
        const own = this.scratchFolderOf(meta.id);
        if (meta.cwd !== own || meta.repoRoot !== own) console.warn(`[sessions] ${meta.id}: works in ${own}, not ${meta.cwd}`);
        // The data folder moved (its old `scratch/<id>`): the session's «Всегда» rules move with it (POLISH-084).
        // Any other old path (an edited record) keeps its rules where they are.
        if (typeof meta.cwd === "string" && meta.cwd !== own && isAbsolute(meta.cwd) && basename(meta.cwd) === meta.id && basename(dirname(meta.cwd)) === "scratch") {
          moved.push([meta.cwd, own]);
        }
        meta.cwd = own;
        meta.repoRoot = own;
        // As `create` makes it: in place, no branch, no worktree (an edited record must not name one).
        meta.isolation = "in-place";
        meta.branch = null;
        // A root, as `create` makes it: a session without a folder is never a chip.
        meta.parentId = null;
        delete meta.worktree;
        delete meta.chipModel;
        // Removed by hand: made again (empty), the session goes on. Something else in its place: it says why
        // it cannot run, like a missing worktree.
        try {
          ensureScratchFolder(own);
        } catch (err) {
          meta.status = "error";
          meta.error = toUserError(err);
          delete meta.stop;
        }
      }
      // A worktree removed by hand: the session still opens (transcript, delete) but says why it cannot run.
      if (meta.isolation === "worktree") {
        try {
          if (meta.worktree) returnMovedFolder(meta.worktree);
          if (!(await isDirectory(meta.cwd))) throw new DaemonError("worktree_missing", { path: meta.cwd });
        } catch (err) {
          meta.status = "error";
          meta.error = toUserError(err);
          delete meta.stop;
        }
      }
      // A length cut (POLISH-243) of a turn that ended `done`: only a well-formed one.
      const lengthCut = meta.status === "done" ? lengthCutOf(meta.lengthCut) : undefined;
      if (lengthCut) meta.lengthCut = lengthCut;
      else delete meta.lengthCut;
      // The role (ROLE-186): a known one for this kind of session, else (a record from before roles, an edited one) the
      // kind's base role. The model's window is checked once the session is back.
      const kind = sessionKindOf(meta);
      if (!isRoleId(meta.role) || !roleDef(meta.role).kinds.includes(kind)) meta.role = baseRole(kind);
      // The tool groups that were on (TOOL-173): known names only, each once.
      const groups = cleanGroups(meta.toolGroups);
      if (groups.length > 0) meta.toolGroups = groups;
      else delete meta.toolGroups;
      try {
        const unused = discardedUsage && typeof discardedUsage === "object" ? usageOfCounts(discardedUsage) : undefined;
        const s = this.attach(
          meta,
          messages ?? [],
          restoreCompactions(compactions, messages ?? []),
          unused,
          restoreTruncations(truncations, messages ?? []),
          restoreModelChanges(modelChanges, (messages ?? []).length),
          restoreRoleChanges(roleChanges, (messages ?? []).length),
        );
        // Its chips' notes it has not read yet (TALK-122) wait for its next turn again.
        s.taskNotes = restoreTaskNotes(taskNotes);
        // The names its subagents had (CHIP-217): a new one never repeats one.
        for (const n of [...(Array.isArray(subagentNames) ? subagentNames : []), ...subagents.map((x) => x.name)]) if (typeof n === "string" && n) s.subagentNames.add(n);
        // The user's own role choice still waits for their next message (ROLE-204).
        if (userChoseRole === true) s.userChoseRole = true;
        // The web data of its context (WEB-137): as saved, and what its transcript holds (a read whose save the daemon
        // died before); the saved order last, so the latest read still names the card.
        const taint = mergeTaint(deriveTaint(modelView(s.agent.state.messages, latestView(s.compactions))), restoreTaint(meta.webTaint) ?? []);
        if (taint) s.meta.webTaint = taint;
        else delete s.meta.webTaint;
        const recapTaint = restoreTaint(recapWeb);
        if (recapTaint) s.recapWeb = recapTaint;
        // Its questions the parent still owes an answer to (TALK-121) are closed: the wait died with the daemon,
        // and the parent's late answer is not delivered (TALK-123).
        const owes = restoreParentOwes(parentOwes);
        if (owes.length > 0) s.parentOwes = owes;
        // No request since the latest change: the next one still checks the new model's window (POLISH-085).
        // (Prompts that waited for a slot are saved in the history too: only a reply says a request was made.)
        const lastChange = s.modelChanges.at(-1);
        if (lastChange && !s.agent.state.messages.slice(lastChange.at).some((m) => m.role === "assistant")) s.fitAfterSwitch = true;
        // The turn it waited for is over (the daemon died with it): the session goes on on the new model.
        const applied = pendingModel !== null && !sameModel(pendingModel, s.meta.model);
        if (applied) this.applyModel(s, pendingModel, { save: false });
        // Likewise a role chosen during that turn (ROLE-186), then a model window now too small for the role (a profile
        // changed while the daemon was down).
        if (pendingRole !== null && pendingRole !== s.meta.role) {
          s.meta.pendingRole = pendingRole;
          if (pendingRoleReason !== undefined) s.meta.pendingRoleReason = pendingRoleReason;
          this.applyPendingRole(s, { save: false });
        }
        // Not saved for this alone (a record from before roles, a model now too small): derived again at each start, so a
        // transient restore error (a missing worktree) is not written over the saved status.
        this.fitRoleToModel(s, { save: false });
        restored.push({ ...s.meta });
        // A run the daemon died with: saved as stopped now, so the stop keeps its first time.
        // (Not a missing worktree: that may come back with its disk.)
        // A subagent the daemon died with is saved `interrupted` at once: its end time stays the one found now (CHIP-217).
        const subagentsEnded = Array.isArray(saved.subagents) && (saved.subagents as Partial<SubagentInfo>[]).some((x) => x?.status === "queued" || x?.status === "running");
        if ((meta.status === "stopped" && saved.status !== "stopped") || applied || subagentsEnded || saved.pendingModel !== undefined || saved.pendingRole !== undefined || unmarked) void this.persist(s);
      } catch (err) {
        // One bad record must not keep the daemon from starting.
        console.warn(`[sessions] skipping saved session ${record.id}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    this.moveScratchRules(moved);
    this.pruneScratchRules();
    // A chip's owed questions its parent's restored history has (TALK-123): the parent's next message answers them.
    // One the parent's save missed never reached it, and its messages stay plain.
    const askingParents = new Set([...this.sessions.values()].flatMap((c) => (c.parentOwes?.length && c.meta.parentId ? [c.meta.parentId] : [])));
    for (const id of askingParents) for (const m of this.sessions.get(id)?.agent.state.messages ?? []) this.questionSeen(m);
    // A chat's digest lists the other chats (MEM-128): taken once all of them are back (`attach` skipped it meanwhile).
    this.restoring = false;
    if (this.opts.memory) for (const s of this.sessions.values()) if (!this.turnUnderWay(s)) this.refreshMemory(s);
    // The chat index follows the chats there are (MEM-129): ones deleted while the daemon was down go, changed ones
    // are indexed again.
    this.indexOp(() => {
      const r = this.opts.chatIndex?.sync(this.indexedChats());
      if (r && (r.removed > 0 || r.indexed > 0)) console.log(`[chat-index] ${r.indexed} chat(s) indexed, ${r.removed} removed`);
    });
    return restored;
  }

  /**
   * Rules of a session without a folder saved under its folder in the old data folder go to its folder now,
   * unless a session still works in the old one. A failed save is only logged: they stay in effect in memory.
   */
  private moveScratchRules(moved: readonly [string, string][]): void {
    const live = new Set([...this.sessions.values()].flatMap((x) => [x.meta.repoRoot, x.meta.cwd, ...(x.project ? [x.project] : [])]));
    for (const [from, to] of moved) {
      if (live.has(from) || this.permissions.projectRules(from).length === 0) continue;
      void this.permissions
        .moveProject(from, to)
        .catch((err) => console.warn(`[sessions] cannot move the rules of ${from}:`, err instanceof Error ? err.message : err));
    }
  }

  /**
   * The «Всегда» rules of sessions without a folder that are gone (POLISH-078): their delete removes them, but
   * a failed save of `config.json` left them on disk. Tried again at each start; a failure is only logged.
   */
  private pruneScratchRules(): void {
    // Any session's folder counts as live, a project session opened on a folder left in `scratch/` included; so
    // does a folder holding one (its rules may be kept under the repository around it, codex round 2 of POLISH-084).
    const live = [...this.sessions.values()].flatMap((x) => (x.meta.chat ? [] : [x.meta.repoRoot, x.meta.cwd, ...(x.project ? [x.project] : [])]));
    const inUse = (project: string) => live.some((p) => paths.inside(p, project));
    // The rules of chats that are gone (POLISH-113) too.
    const chats = new Set([...this.sessions.values()].filter((x) => x.meta.chat).map((x) => chatRulesKey(x.meta.id)));
    for (const { project } of this.permissions.state().projects) {
      const goneChat = project.startsWith(CHAT_RULES_PREFIX) && !chats.has(project);
      if (!goneChat && (dirname(project) !== this.scratchDir || inUse(project))) continue;
      void this.permissions
        .removeProject(project)
        .catch((err) => console.warn(`[sessions] cannot remove the rules of ${project}:`, err instanceof Error ? err.message : err));
    }
  }

  /** What removing the session's worktree and branch would lose (`branchStatus`). */
  async branchStatus(id: string): Promise<BranchStatus> {
    return (await this.branchStatusOf(this.require(id), [])).status;
  }

  /**
   * `branchStatus` with `withChips`, for the delete of session `id` together with its chips: every
   * count is against the branches, tags and remote branches that survive deleting the whole set, so a
   * commit only the set holds is counted (CHIP-030); `set` has each chip's status and the set's total.
   */
  async branchStatusWithChips(id: string): Promise<{ status: BranchStatus; set: BranchSetStatus }> {
    const s = this.require(id);
    const chips = [...this.sessions.values()]
      .filter((c) => c.meta.parentId === id && !c.deleted)
      .sort((a, b) => a.meta.createdAt - b.meta.createdAt);
    const members = [s, ...chips];
    const gone = members.flatMap((m) => (m.meta.isolation === "worktree" && m.meta.branch ? [m.meta.branch] : []));
    const answers = await Promise.all(members.map((m) => this.branchStatusOf(m, gone)));
    // The set lives in one repository (chips branch from their parent's).
    const gitDir = answers.find((a) => a.gitDir !== null)?.gitDir ?? null;
    const existing = answers.flatMap((a) => (a.status.branchExists && a.status.branch ? [a.status.branch] : []));
    return {
      status: answers[0]!.status,
      set: {
        chips: chips.map((c, i) => ({ id: c.meta.id, status: answers[i + 1]!.status })),
        unmergedCommits: gitDir ? await unmergedCommitsOf(gitDir, existing, gone) : 0,
      },
    };
  }

  /** `branchStatus` of one session; its unmerged commits are those no branch outside `gone` (and its own) has. */
  private async branchStatusOf(s: LiveSession, gone: readonly string[]): Promise<{ status: BranchStatus; gitDir: string | null }> {
    const { isolation, branch, repoRoot } = s.meta;
    const worktree = s.meta.worktree ?? null;
    if (isolation !== "worktree" || !branch) {
      // A root session without its branch yet (CHIP-112): its worktree may still hold changes that would go with it.
      if (isolation === "worktree" && worktree !== null) {
        const worktreeExists = await isDirectory(worktree);
        const changes = worktreeExists ? await workTreeChanges(worktree) : { dirty: false, ignored: false };
        return { status: { branch: null, branchExists: false, unmergedCommits: 0, worktree, worktreeExists, ...changes }, gitDir: null };
      }
      return {
        status: {
          branch: null,
          branchExists: false,
          unmergedCommits: 0,
          worktree: null,
          worktreeExists: false,
          dirty: false,
          ignored: false,
        },
        gitDir: null,
      };
    }
    const worktreeExists = worktree !== null && (await isDirectory(worktree));
    // Any folder of the repository answers for its branches; the worktree may be gone, the project too.
    const gitDir = await findRepo([...(worktree ? [worktree] : []), repoRoot]);
    const exists = gitDir !== null && (await branchExists(gitDir, branch));
    const changes = worktreeExists ? await workTreeChanges(worktree!) : { dirty: false, ignored: false };
    const without = gone.includes(branch) ? gone : [branch, ...gone];
    return {
      status: {
        branch,
        branchExists: exists,
        unmergedCommits: exists ? await unmergedCommitsOf(gitDir!, [branch], without) : 0,
        worktree,
        worktreeExists,
        ...changes,
      },
      gitDir,
    };
  }

  /**
   * Merges chip `id`'s branch into its parent's branch, in the parent's worktree. Refused while the
   * chip or the parent runs or waits for a slot; while it merges, neither starts a run.
   */
  async merge(id: string): Promise<MergeResult> {
    this.assertOpen();
    const child = this.require(id);
    if (child.deleting) throw new DaemonError("unknown_session", { id });
    const parentId = child.meta.parentId;
    if (!parentId) throw new DaemonError("not_a_chip", { id });
    const parent = this.sessions.get(parentId);
    if (!parent || parent.deleting) throw new DaemonError("unknown_session", { id: parentId });
    const branch = child.meta.branch;
    if (!branch) throw new DaemonError("no_branch", { id });
    for (const s of [child, parent]) {
      const sid = s.meta.id;
      if (this.running.has(sid) || this.queue.includes(sid) || s.gitBusy) throw new DaemonError("session_busy", { id: sid });
    }
    // The parent's subagents work in its folder (CHIP-217): a merge waits until none is queued or running.
    if (this.activeSubagents(parent.meta.id) > 0) throw new DaemonError("session_busy", { id: parent.meta.id });
    // At once, before any await: a prompt that comes right after the merge waits for it.
    child.gitBusy = parent.gitBusy = true;
    try {
      // The parent's own worktree root; an in-place parent merges into what its folder has checked out.
      const dir = parent.meta.isolation === "worktree" ? (parent.meta.worktree ?? parent.meta.cwd) : parent.meta.cwd;
      if (parent.meta.isolation === "worktree" && !(await isDirectory(dir))) {
        throw new DaemonError("worktree_missing", { path: parent.meta.cwd });
      }
      return await this.withGit(async () => {
        // A merge changes the parent's files: a parent without its branch yet gets it first (CHIP-112).
        if (needsBranch(parent.meta)) await this.makeBranch(parent);
        const into = await currentBranch(dir);
        // The merge goes into the parent's branch: a detached HEAD has none.
        if (!into) throw new DaemonError("no_branch", { id: parent.meta.id });
        // Someone switched the parent's worktree to another branch: never merge into that one.
        const expected = parent.meta.branch;
        if (expected && into !== expected) {
          throw new DaemonError("branch_mismatch", { id: parent.meta.id, expected, actual: into ?? "HEAD" });
        }
        const outcome = await mergeBranch(dir, branch, into ?? "HEAD");
        return { branch, into, ...outcome };
      });
    } finally {
      child.gitBusy = parent.gitBusy = false;
      // Prompts sent during the merge waited for it.
      this.pump();
    }
  }

  /**
   * On the user's explicit request (SPEC 5.4): `git init` in a folder outside any repository, plus a
   * first commit "Initial commit" of all its files (`.gitignore` applies). See `initRepo`.
   */
  async gitInit(cwd: string): Promise<{ cwd: string; commit: string }> {
    this.assertOpen();
    const dir = await paths.canonical(absolutePath(cwd));
    const commit = await this.withGit(() => initRepo(dir));
    return { cwd: dir, commit };
  }

  // ---- changes (PANEL-093, DESIGN-SPEC 8.1, 8.2) ----

  /**
   * Where session `id`'s changes are and what they are compared with: a worktree session's worktree against where
   * it forked from its base branch (`meta.base`; for a session from before protocol 8 the branch of its picked
   * folder, or its parent's for a chip), an in-place one's repository against HEAD. Throws `unknown_session`,
   * `scratch_changes`, `worktree_missing` or `not_git_repo`.
   */
  private async changesTarget(id: string): Promise<{ s: LiveSession; target: ChangesTarget }> {
    this.assertOpen();
    const s = this.require(id);
    if (s.deleting) throw new DaemonError("unknown_session", { id });
    if (folderless(s.meta)) throw new DaemonError("scratch_changes", { id: s.meta.id });
    if (s.meta.isolation === "worktree") {
      const top = s.meta.worktree ?? s.meta.cwd;
      // Its own checkout, not a link to another one or a folder that lost its `.git` inside an outer repository.
      const own = await lstat(top).then((st) => st.isDirectory() && !st.isSymbolicLink()).catch(() => false);
      const gitTop = own ? await repoTopLevel(top) : null;
      const realTop = await realpath(top).catch(() => null);
      if (!gitTop || !realTop || (await realpath(gitTop).catch(() => null)) !== realTop) throw new DaemonError("worktree_missing", { path: s.meta.cwd });
      const saved = s.meta.base;
      let baseBranch = saved && (typeof saved.branch === "string" || saved.branch === null) ? saved.branch : null;
      let commit = saved && typeof saved.commit === "string" ? saved.commit : null;
      if (!saved) {
        // A session from before protocol 8: the folder it forked from as it is now.
        const parent = s.meta.parentId ? this.sessions.get(s.meta.parentId) : undefined;
        const from = parent ? (parent.meta.worktree ?? parent.meta.cwd) : s.meta.repoRoot;
        if (await isDirectory(from)) {
          baseBranch = await currentBranch(from).catch(() => null);
          if (!baseBranch) commit = await headCommit(from).catch(() => null);
        }
      }
      // Without its branch yet (CHIP-112) the session's base is the commit its worktree was made from, as it is.
      const base = needsBranch(s.meta) && saved && typeof saved.commit === "string" ? saved.commit : await worktreeBase(top, baseBranch, commit);
      return { s, target: { top, base, baseLabel: baseBranch, branch: await currentBranch(top) } };
    }
    if (!(await isDirectory(s.meta.cwd))) throw new DaemonError("cwd_not_found", { path: s.meta.cwd });
    const top = await repoTopLevel(s.meta.cwd);
    if (!top) throw new DaemonError("not_git_repo", { path: s.meta.cwd });
    return { s, target: { top, base: await headOrEmpty(top), baseLabel: "HEAD", branch: await currentBranch(top) } };
  }

  /** Checkouts a commit or «Отменить всё» of an in-place session is changing now (real paths), with a count. */
  private readonly lockedTrees = new Map<string, number>();

  /** Whether in-place session `s` works inside a checkout another session is changing now: its run waits. */
  private inLockedTree(s: LiveSession): boolean {
    if (this.lockedTrees.size === 0 || folderless(s.meta)) return false;
    let real = s.meta.cwd;
    try {
      real = paths.realSync(s.meta.cwd);
    } catch {
      // A folder gone: its run fails on its own.
    }
    for (const top of this.lockedTrees.keys()) if (paths.inside(real, top)) return true;
    return false;
  }

  /** `changes`: the changed files of session `id` with +/- (see `changesTarget`). */
  async changes(id: string): Promise<SessionChanges> {
    const { target } = await this.changesTarget(id);
    return await listChanges(target);
  }

  /** `changes.diff`: the unified diff of one changed file of session `id`. */
  async changesDiff(id: string, path: string): Promise<FileDiff> {
    checkPath(path);
    const { target } = await this.changesTarget(id);
    return await fileDiff(target, path);
  }

  /**
   * Runs a change of session `id`'s work tree (a commit, «Отменить всё») in the daemon's git queue, with its target
   * read there. Refused (`session_busy`) while the session runs, waits for a slot, is merged or compacted, and while
   * another active session works in the same folder (sessions in the folder itself share one checkout).
   */
  private async withIdleTree<T>(id: string, op: (s: LiveSession, target: ChangesTarget) => Promise<T>): Promise<T> {
    const { s, target } = await this.changesTarget(id);
    const sid = s.meta.id;
    // The checkout itself, whatever the sessions call it: an in-place session may be opened inside another
    // session's worktree. Resolved first: from the checks to the lock nothing yields.
    const lock = await realpath(target.top).catch(() => target.top);
    const busy = (x: LiveSession) => this.running.has(x.meta.id) || this.queue.includes(x.meta.id) || x.gitBusy || !!x.idleCompaction || isActive(x.meta.status);
    if (busy(s)) throw new DaemonError("session_busy", { id: sid });
    const inside = (p: string) => {
      let real = p;
      try {
        real = paths.realSync(p);
      } catch {
        // A folder gone: compared as it is.
      }
      return paths.inside(real, lock);
    };
    for (const other of this.sessions.values()) {
      if (other === s || other.deleted || folderless(other.meta)) continue;
      if (busy(other) && inside(other.meta.cwd)) throw new DaemonError("session_busy", { id: other.meta.id });
    }
    // At once, after the checks and before any await: a prompt that comes meanwhile waits for it, and so does a
    // run of any other session in the same checkout (`inLockedTree`).
    s.gitBusy = true;
    this.lockedTrees.set(lock, (this.lockedTrees.get(lock) ?? 0) + 1);
    try {
      // The target again inside the queue: a commit of another session before this one moved HEAD.
      return await this.withGit(async () => op(s, (await this.changesTarget(id)).target));
    } finally {
      const left = (this.lockedTrees.get(lock) ?? 1) - 1;
      if (left > 0) this.lockedTrees.set(lock, left);
      else this.lockedTrees.delete(lock);
      s.gitBusy = false;
      // Prompts sent meanwhile waited for it.
      this.pump();
    }
  }

  /** «Отменить всё» of session `id` (only on the user's request): its work tree back to the base. The changes after. */
  async revertChanges(id: string, shown?: { base: string; branch: string | null }): Promise<SessionChanges> {
    return await this.withIdleTree(id, async (s, target) => {
      // The user confirmed what was shown: a checkout that moved since (a commit, another branch) is not reverted.
      if (shown && (shown.base !== target.base || shown.branch !== target.branch)) {
        throw new DaemonError("git_failed", undefined, "the changes shown are out of date (a commit or a branch switch since): look at them again");
      }
      // Someone switched the session's worktree to another branch: never rewind that one. A session without its
      // branch yet (CHIP-112) is on a detached HEAD: a branch checked out there is someone else's too.
      const expected = s.meta.isolation === "worktree" ? s.meta.branch : null;
      if (expected && target.branch !== expected) {
        throw new DaemonError("branch_mismatch", { id: s.meta.id, expected, actual: target.branch ?? "HEAD" });
      }
      if (needsBranch(s.meta) && target.branch !== null) {
        throw new DaemonError("branch_mismatch", { id: s.meta.id, expected: "HEAD", actual: target.branch });
      }
      await revertAll(target);
      // A picked subfolder with only new files is gone with them: the agent still works there.
      await mkdir(s.meta.cwd, { recursive: true }).catch(() => {});
      return await listChanges(target);
    });
  }

  /** Commits every change of session `id` with `message`. The commit and the changes after it. */
  async commitChanges(id: string, message: string): Promise<{ commit: string; changes: SessionChanges }> {
    if (typeof message !== "string" || !message.trim()) throw new DaemonError("commit_message_required");
    return await this.withIdleTree(id, async (s, target) => {
      // A commit goes on the session's branch: made now if the session has none yet (CHIP-112).
      if (needsBranch(s.meta)) {
        await this.makeBranch(s);
        target = (await this.changesTarget(id)).target;
      }
      const commit = await commitAll(target.top, message);
      // HEAD moved: an in-place session's base with it.
      return { commit, changes: await listChanges((await this.changesTarget(id)).target) };
    });
  }

  /**
   * A commit message for what a commit of session `id` would take now (its changes against HEAD, not against the
   * base: earlier commits of the session are not in it), from a short request to its model; "" on any failure.
   */
  async suggestCommitMessage(id: string): Promise<string> {
    const { s, target } = await this.changesTarget(id);
    const pending: ChangesTarget = { ...target, base: await headOrEmpty(target.top) };
    const changes = await listChanges(pending);
    if (changes.files.length === 0) return "";
    try {
      const input = await messageInput(pending, changes);
      const answer = await this.shortRequest(s, commitMessageContext(input), COMMIT_MESSAGE_MAX_TOKENS, this.opts.commitMessageTimeoutMs ?? COMMIT_MESSAGE_TIMEOUT_MS);
      return cleanCommitMessage(answer);
    } catch (err) {
      console.warn(`[sessions] commit message request failed: ${err instanceof Error ? err.message : String(err)}`);
      return "";
    }
  }

  // ---- permissions (SPEC 7, CONN-037) ----

  /**
   * Answers the pending permission request `requestId` of session `id`. `always` first lets the call
   * run, then adds the request's rules to its project; a failed save of `config.json` rejects with
   * `config_write_failed` (the rules hold in memory until restart).
   */
  async permissionReply(id: string, requestId: string, decision: PermissionDecision): Promise<void> {
    const shown = this.sessions.get(id);
    // The card of a subagent shown in its parent (CHIP-217): the answer is the subagent's.
    const sub = shown?.subagentAsks.find((x) => x.permission?.request.id === requestId);
    const s = sub && !shown?.permission ? sub : this.require(id);
    const pending = s.permission;
    if (!pending || pending.request.id !== requestId) {
      throw new DaemonError("permission_request_gone", { id, requestId: String(requestId) });
    }
    if (decision !== "once" && decision !== "always" && decision !== "deny") throw new DaemonError("invalid_message");
    // The card must still be what the rules say now: a call that became dangerous meanwhile gets a
    // new request, and this answer (to the old card) does nothing.
    const current = await this.decideCurrent(s, pending.call);
    if (s.permission !== pending || pending.request.id !== requestId) {
      throw new DaemonError("permission_request_gone", { id, requestId: String(requestId) });
    }
    if (current !== null && !current.allow && this.replaceIfChanged(s, pending, current)) {
      throw new DaemonError("permission_request_gone", { id, requestId: String(requestId) });
    }
    if (decision === "always") {
      const rules = pending.request.alwaysRules;
      if (!rules) throw new DaemonError("always_not_offered", { id, requestId });
      // The rule names the server by name: it must still be the server the card was about. Otherwise
      // the card stays (the call itself would be refused as `mcp_server_changed`).
      const ref = pending.request.mcp;
      if (ref && this.opts.mcpServerRevision) {
        const parent = s.meta.parentId ? this.sessions.get(s.meta.parentId) : undefined;
        const now = await this.opts
          .mcpServerRevision({ cwd: s.meta.cwd, ...(parent ? { parentCwd: parent.meta.cwd } : {}), ...placeOf(s.meta) }, ref.server)
          .catch(() => null);
        if (!now || now.scope !== ref.scope || (ref.revision !== undefined && now.revision !== ref.revision)) {
          throw new DaemonError("mcp_server_changed", { name: ref.server, tool: ref.tool });
        }
        // A card replaced meanwhile (web data came in, WEB-137): this answer was to the old one.
        if (s.permission !== pending || pending.request.id !== requestId || !pending.request.alwaysRules) {
          throw new DaemonError("permission_request_gone", { id, requestId: String(requestId) });
        }
      }
      // Settled before the rule exists: the recheck the new rule starts must not answer it as `rule`.
      pending.settle("always");
      await this.permissions.addProjectRules(pending.request.project, rules);
      return;
    }
    pending.settle(decision);
  }

  // ---- chapters (PANEL-092, DESIGN-SPEC 8.1) ----

  /**
   * `chapter` of session `sessionId`: a new chapter, numbered after the last one, starts at the call `toolCallId`.
   * Clients learn it from the `session` event; it is saved right away (the transcript with its call is saved too).
   */
  addChapter(sessionId: string, toolCallId: string, title: string): Chapter {
    const s = this.live(sessionId);
    // The reply with this call is in the messages already (pi adds a reply before it runs its calls).
    const nth = Math.max(0, chapterReplies(s.agent.state.messages, toolCallId) - 1);
    if (s.turnChapters) s.turnChapters.set = true;
    return this.pushChapter(s, { toolCallId, nth }, title);
  }

  /** A new chapter of session `s`, numbered after the last one, at `place`: sent in a `session` event and saved. */
  private pushChapter(s: LiveSession, place: Pick<Chapter, "toolCallId" | "nth" | "userAt">, title: string): Chapter {
    const chapters = s.meta.chapters ?? [];
    // A chapter at a user message starts when that message was sent.
    const chapter: Chapter = { n: (chapters.at(-1)?.n ?? 0) + 1, title, at: place.userAt ?? Date.now(), ...place };
    s.meta.chapters = [...chapters, chapter];
    this.emit({ t: "session", session: { ...s.meta } });
    void this.persist(s);
    return chapter;
  }

  /**
   * What the chapter check of the chat turn that just ended `done` asks about (POLISH-124): its first user message
   * (where a chapter would start), its last question and the start of its answer. None outside a chat, without
   * the check, or when the model set a chapter in the turn itself.
   */
  private chapterAskOf(s: LiveSession): ChapterAsk | undefined {
    if (this.opts.chapterCheck !== true || this.opts.chapterTool === false || !s.meta.chat || s.meta.parentId) return undefined;
    const turnInfo = s.turnChapters;
    if (!turnInfo || turnInfo.set) return undefined;
    const messages = s.agent.state.messages;
    // The turn's first user message (from where the turn started, an outage included), else the last one before it.
    const from = Math.min(turnInfo.from, messages.length);
    let at = messages.findIndex((m, i) => i >= from && isTypedPrompt(m));
    for (let i = from - 1; at < 0 && i >= 0; i--) if (isTypedPrompt(messages[i]!)) at = i;
    if (at < 0) return undefined;
    const first = messages[at]!;
    // The last question with its own answer (a follow-up sent while the model answered has one of its own).
    const last = Math.max(at, findLastIndexOf(messages, isTypedPrompt));
    const question = messages[last] as Extract<AgentMessage, { role: "user" }>;
    const answer = messages
      .slice(last)
      .flatMap((m) => (m.role === "assistant" ? [assistantText(m)] : []))
      .filter(Boolean)
      .join("\n\n");
    const nth = messages.slice(0, at).filter((m) => m.role === "user" && m.timestamp === first.timestamp).length;
    return { userAt: first.timestamp, nth, question: textOf(question.content), answer, model: turnInfo.model, baseUrl: s.agent.state.model.baseUrl };
  }

  /**
   * The chapter check of a chat turn (POLISH-124): one short request to the session's model, outside the run queue;
   * `NEW: <title>` sets a chapter at the turn's user message, as `chapter` would. `SAME`, a malformed answer, an
   * error or the timeout set nothing, and the user sees no error. Not made while the model's server is down; a new
   * turn (or a delete, a shutdown) aborts it, and an answer that comes after a new turn started is dropped.
   */
  private async checkChapter(s: LiveSession, ask: ChapterAsk, seq: number): Promise<void> {
    if (s.deleted || this.closed || this.offline.has(s.meta.model.connectionId)) return;
    // The user picked another model meanwhile: the turn's words do not go to it (it runs from the next turn).
    if (s.meta.model.connectionId !== ask.model.connectionId || s.meta.model.modelId !== ask.model.modelId) return;
    s.chapterCheck?.abort();
    const ctl = new AbortController();
    s.chapterCheck = ctl;
    const id = s.meta.id;
    try {
      const context = chapterCheckContext(s.meta.chapters?.at(-1)?.title, ask.question, ask.answer);
      const usage = JSON.stringify(s.meta.usage);
      // Only to the server that answered the turn: a connection whose address changed meanwhile gets nothing.
      const answer = await this.shortRequest(s, context, CHAPTER_CHECK_MAX_TOKENS, this.opts.chapterCheckTimeoutMs ?? CHAPTER_CHECK_TIMEOUT_MS, ctl.signal, ask.baseUrl);
      if (ctl.signal.aborted || s.deleted || this.closed || s.runSeq !== seq || this.running.has(id) || this.queue.includes(id)) return;
      const title = parseChapterCheck(answer);
      // The turn's message must still be in the transcript (it is what a click on the chapter scrolls to).
      if (title && userMessagesAt(s.agent.state.messages, ask.userAt) > ask.nth) {
        this.pushChapter(s, { toolCallId: daemonChapterId(ask.userAt), nth: ask.nth, userAt: ask.userAt }, title);
      } else if (JSON.stringify(s.meta.usage) !== usage) {
        // No chapter, but the check's tokens count to the session: clients hear of the new total.
        this.emit({ t: "session", session: { ...s.meta } });
      }
    } catch (err) {
      console.warn(`[sessions] ${id}: chapter check failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      if (s.chapterCheck === ctl) s.chapterCheck = undefined;
    }
  }

  // ---- plan (CHAT-098, DESIGN-SPEC 5.5 element 01) ----

  /**
   * `update_plan` of session `sessionId`: the plan is replaced whole and broadcast. It is saved with
   * its tool result (the checkpoint after each tool result, POLISH-134), not here: a save here would
   * put on disk a plan whose result is not yet in the transcript, and a restart at that moment
   * brings the plan back without its card.
   */
  setPlan(sessionId: string, toolCallId: string, steps: PlanStep[]): void {
    const s = this.live(sessionId);
    if (s.deleted) return;
    const plan = { steps: steps.map((x) => ({ ...x })), toolCallId, at: Date.now() };
    s.meta.plan = plan;
    this.emit({ t: "plan", id: s.meta.id, plan });
    this.touch(s);
  }

  /** The folder session `meta` draws in (DES-144): a chat's own folder in `designs`, else its working folder. */
  designRootOf(meta: Pick<SessionMeta, "id" | "cwd" | "chat">): string {
    return designRoot(meta, this.designsDir);
  }

  /** Session `id`'s drawings root and whether it is a folder the app made (CNV-169); null once deleted. */
  designRootRef(id: string): { root: string; strict: boolean } | null {
    // The clients' canvas commands: a subagent (CHIP-217) has no canvas tools, and its id is unknown to them.
    const s = this.require(id);
    if (s.deleted) return null;
    return { root: this.designRootOf(s.meta), strict: strictDesignRoot(s.meta) };
  }

  /** `design_show` (DES-144): a drawing of the session's root, shown in every client's preview. */
  async showDesign(sessionId: string, path: string): Promise<{ ok: true; path: string; root: string } | { ok: false; code: DesignPathError }> {
    // A subagent's drawing shows in its parent's preview (CHIP-217): the clients know only the parent.
    const s = this.outwardOwner(this.live(sessionId));
    if (s.deleted) return { ok: false, code: "session_unknown" };
    const root = this.designRootOf(s.meta);
    const r = await resolveDesignPath(root, path, { strictRoot: strictDesignRoot(s.meta) });
    if (!r.ok) return r;
    this.emit({ t: "designShow", id: s.meta.id, path: r.path });
    return { ok: true, path: r.path, root };
  }

  /** `canvas_show` (CNV-171): canvas `path` (relative to the session's root, read by the tool) shown in every client. */
  showCanvas(sessionId: string, path: string): void {
    const s = this.outwardOwner(this.live(sessionId));
    if (s.deleted) return;
    this.emit({ t: "canvasShow", id: s.meta.id, path });
  }

  /** A new turn starts with a new message: the last turn's plan stays only in its transcript (CHAT-098). */
  private clearPlan(s: LiveSession): void {
    if (!s.meta.plan) return;
    delete s.meta.plan;
    this.emit({ t: "plan", id: s.meta.id, plan: null });
    this.touch(s);
  }

  // ---- questions (CHAT-097, DESIGN-SPEC 5.4) ----

  /**
   * `ask_user` of session `sessionId`: puts the question to the user and waits in `waiting`, its run slot given
   * away like during a permission wait. Resolves with the answer once the turn has a slot again; rejects
   * when the turn is stopped (or the session deleted, the daemon shut down). The question dies with the
   * daemon: a restart brings the session back `stopped`, the question gone.
   */
  askUser(sessionId: string, toolCallId: string, input: QuestionInput, signal?: AbortSignal): Promise<QuestionAnswer> {
    const s = this.live(sessionId);
    if (signal?.aborted || s.abortRequested || s.deleted || this.closed) return Promise.reject(new Error(ABORTED_TEXT));
    return this.ask(s, this.questionRequestOf(toolCallId, input), signal).then((r) => r.answer);
  }

  /**
   * `notify_parent` of chip `sessionId` (TALK-122, SPEC 5.3): a progress note for its parent. It does not wake the
   * parent: the note waits (saved with the parent) and comes at the start of the parent's next turn, or with the
   * next message the parent gets (a chip's report or question, the user's message). The chip's card shows it at
   * once (`SessionMeta.parentNote`). Throws when the parent is gone and after `MAX_PARENT_NOTES` notes of the turn.
   */
  noteToParent(sessionId: string, text: string): void {
    const s = this.live(sessionId);
    if (s.abortRequested || s.deleted || s.deleting || this.closed) throw new Error(ABORTED_TEXT);
    const note = checkNote(text);
    const parentId = s.meta.parentId;
    const parent = parentId ? this.sessions.get(parentId) : undefined;
    if (!parent || parent.deleted || parent.deleting) {
      throw new Error("notify_parent: the parent session is gone. Go on with your work and say it in your summary.");
    }
    const sent = s.parentNotes ?? 0;
    if (sent >= MAX_PARENT_NOTES) {
      throw new Error(
        `notify_parent: this turn already left ${MAX_PARENT_NOTES} notes, the limit. Do not send more: put the rest in your end-of-turn summary.`,
      );
    }
    s.parentNotes = sent + 1;
    const at = Date.now();
    const web = this.outgoingTaint(s, { kind: "chip", sessionId: s.meta.id, title: s.meta.title });
    parent.taskNotes.push({ taskId: s.meta.id, title: s.meta.title, text: note, at, ...(web ? { web } : {}) });
    s.meta.parentNote = { text: note, at };
    this.touch(s, s.meta.updatedAt);
    void this.persist(parent);
    void this.persist(s);
  }

  /** The notes of `s`'s chips it has not read yet (TALK-122), as marked messages; they leave the waiting list. */
  private takeNotes(s: LiveSession): MarkedUserMessage[] {
    if (s.taskNotes.length === 0) return [];
    const notes = s.taskNotes;
    s.taskNotes = [];
    return notes.map((n) => {
      const origin: MessageOrigin = { kind: "taskNote", taskId: n.taskId, title: n.title, text: n.text };
      const source: MessageSource = { kind: "chip", sessionId: n.taskId, title: n.title };
      const msg: MarkedUserMessage = { role: "user", content: withSourceMarker(source, taskNoteText(n.text)), timestamp: n.at, origin, source };
      // A note of a chip with web data in its context (WEB-137) brings it along.
      if (n.web) {
        msg.web = n.web;
        this.addTaint(s, n.web);
      }
      return msg;
    });
  }

  /**
   * `ask_parent` of chip `sessionId` (TALK-121, SPEC 5.3): puts the question to its parent session (a new turn of
   * an idle parent, a follow-up of a busy one) and waits in `waiting` like `ask_user`. The parent answers with
   * `message_task` (`messageTask`), the user in the chip's card (`questionReply`); the first answer wins. Rejects
   * like `askUser`, when the parent is gone or cannot run, and after `MAX_PARENT_QUESTIONS` questions of the turn.
   */
  askParent(sessionId: string, toolCallId: string, input: QuestionInput, signal?: AbortSignal): Promise<{ answer: QuestionAnswer; by: QuestionAnsweredBy }> {
    const s = this.live(sessionId);
    if (signal?.aborted || s.abortRequested || s.deleted || this.closed) return Promise.reject(new Error(ABORTED_TEXT));
    const parentId = s.meta.parentId;
    const parent = parentId ? this.sessions.get(parentId) : undefined;
    if (!parent || parent.deleted || parent.deleting) {
      return Promise.reject(new Error("ask_parent: the parent session is gone. Decide yourself and say so in your summary."));
    }
    if (parent.meta.isolation === "worktree" && !existsSync(parent.meta.cwd)) {
      return Promise.reject(new Error("ask_parent: the parent session cannot run (its worktree is gone). Decide yourself and say so in your summary."));
    }
    const asked = s.parentQuestions ?? 0;
    if (asked >= MAX_PARENT_QUESTIONS) {
      return Promise.reject(
        new Error(
          `ask_parent: this turn already asked ${MAX_PARENT_QUESTIONS} questions, the limit. Do not ask more: decide ` +
            "yourself where you can, and write the remaining questions in your end-of-turn summary.",
        ),
      );
    }
    s.parentQuestions = asked + 1;
    const request: QuestionRequest = { ...this.questionRequestOf(toolCallId, input), to: "parent" };
    (s.parentOwes ??= []).push({ requestId: request.id, question: request.question });
    const waiting = this.ask(s, request, signal);
    const origin: MessageOrigin = {
      kind: "taskQuestion",
      taskId: s.meta.id,
      title: s.meta.title,
      requestId: request.id,
      question: request.question,
      options: [...request.options],
    };
    const from: MessageSource = { kind: "chip", sessionId: s.meta.id, title: s.meta.title };
    this.enqueuePrompt(parent, taskQuestionText(origin, s.meta.id), origin, false, from, this.outgoingTaint(s, from));
    return waiting.then(
      (r) => r,
      (err: unknown) => {
        // The parent may still answer the question it got: its next message to this chip says it is closed.
        this.closeOwed(s, request.id, "stopped");
        throw err;
      },
    );
  }

  /** A question to the parent ended without the parent's answer: its late answer gets an error (`parentOwes`). */
  private closeOwed(s: LiveSession, requestId: string, why: "user" | "stopped"): void {
    const owed = s.parentOwes?.find((x) => x.requestId === requestId);
    if (owed && !owed.why) {
      owed.why = why;
      // Saved now: after a crash the parent's late answer still names the right reason (TALK-123).
      void this.persist(s);
    }
  }

  /** A chip's question entered its parent's transcript (TALK-123): the parent's next message to the chip answers it. */
  private questionSeen(m: AgentMessage): void {
    const o = (m as MarkedUserMessage).origin;
    if (o?.kind !== "taskQuestion") return;
    const owed = this.sessions.get(o.taskId)?.parentOwes?.find((x) => x.requestId === o.requestId);
    if (owed) owed.seen = true;
  }

  private questionRequestOf(toolCallId: string, input: QuestionInput): QuestionRequest {
    return {
      id: randomUUID(),
      toolCallId,
      question: input.question,
      options: [...input.options],
      ...(input.recommended !== undefined ? { recommended: input.recommended } : {}),
      at: Date.now(),
    };
  }

  /**
   * Puts question `request` of session `s` to whoever answers it and waits in `waiting`, its run slot given away
   * like during a permission wait. Resolves with the answer once the turn has a slot again; rejects when the turn
   * is stopped (or the session deleted, the daemon shut down). The question dies with the daemon: a restart brings
   * the session back `stopped`, the question gone.
   */
  private ask(s: LiveSession, request: QuestionRequest, signal?: AbortSignal): Promise<{ answer: QuestionAnswer; by: QuestionAnsweredBy }> {
    return new Promise((resolve, reject) => {
      const onAbort = () => pending.settle(null);
      const pending: PendingQuestion = {
        request,
        settle: (answer, by = "user") => {
          if (s.question !== pending) return;
          s.question = undefined;
          signal?.removeEventListener("abort", onAbort);
          delete s.meta.questionRequest;
          // Back to `running` also when stopped: the run settles and reports `stopped` by itself.
          if (s.meta.status === "waiting") this.setStatus(s, "running");
          this.emit({
            t: "questionResolved",
            id: s.meta.id,
            requestId: request.id,
            outcome: answer ? "answered" : "aborted",
            ...(answer ? { answer } : {}),
            ...(answer && request.to === "parent" ? { by } : {}),
          });
          if (!answer) {
            s.parked = false;
            reject(new Error(ABORTED_TEXT));
            return;
          }
          // The parent may still answer a question the user answered here: its next message to this chip says so.
          if (request.to === "parent" && by === "user") this.closeOwed(s, request.id, "user");
          // The turn goes on with the model: it waits for a run slot of its connection again. The answer was
          // taken: it is the call's result even when the turn is stopped meanwhile (the stop then ends the turn).
          void this.reacquireSlot(s, signal).then(
            () => resolve({ answer, by }),
            () => resolve({ answer, by }),
          );
        },
      };
      s.question = pending;
      s.meta.questionRequest = request;
      signal?.addEventListener("abort", onAbort, { once: true });
      this.setStatus(s, "waiting");
      this.emit({ t: "questionRequest", id: s.meta.id, request });
      // While the user thinks, the session does not use the model server: its run slot goes to others.
      s.parked = true;
      this.pump();
      // On disk as `waiting`: a restart brings the session back `stopped`, the question gone.
      void this.persist(s);
    });
  }

  /**
   * Answers the pending question `requestId` of session `id`: an option by its 1-based number, or the user's
   * own text (trimmed, not empty). `question_request_gone` when nothing waits under that id, `invalid_answer`
   * for an answer the question does not take (it still waits).
   */
  questionReply(id: string, requestId: string, answer: QuestionAnswer): void {
    const s = this.require(id);
    const pending = s.question;
    if (!pending || pending.request.id !== requestId) {
      throw new DaemonError("question_request_gone", { id, requestId: String(requestId) });
    }
    const a = answer as unknown;
    if (typeof a !== "object" || a === null) throw new DaemonError("invalid_answer", { id, requestId });
    if ("option" in a && pending.request.options.length === 0 && typeof (a as { option: unknown }).option === "number") {
      // A question without options (TALK-121) takes a number as words (the CLI sends digits as an option).
      pending.settle({ text: String((a as { option: number }).option) });
      return;
    }
    if ("option" in a) {
      const n = (a as { option: unknown }).option;
      if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > pending.request.options.length) {
        throw new DaemonError("invalid_answer", { id, requestId });
      }
      pending.settle({ option: n });
      return;
    }
    if ("text" in a) {
      const text = (a as { text: unknown }).text;
      if (typeof text !== "string" || !text.trim()) throw new DaemonError("invalid_answer", { id, requestId });
      pending.settle({ text: text.trim() });
      return;
    }
    throw new DaemonError("invalid_answer", { id, requestId });
  }

  /**
   * Changes the permission mode of session `id`, also mid-run; a root session's chips get it too (they
   * work under their parent's mode). A call waiting for permission that the new mode lets through runs.
   * Clients get the `session` events at once; the promise settles after the saves and fails with
   * `save_failed` if one did not land (the mode holds in memory; the same command again retries).
   */
  async setPermissionMode(id: string, mode: PermissionMode): Promise<void> {
    this.assertOpen();
    const s = this.require(id);
    if (s.deleting) throw new DaemonError("unknown_session", { id });
    if (!isPermissionMode(mode)) throw new DaemonError("invalid_permission_mode", { mode: String(mode) });
    // A chip works under its parent's mode (DESIGN-SPEC 8.4 «как у родителя»): changed through the parent.
    if (s.meta.parentId !== null) throw new DaemonError("mode_follows_parent", { id, parentId: s.meta.parentId });
    // Its subagents (CHIP-217) too: they work under its mode.
    const targets = [s, ...(s.meta.parentId === null ? [...this.sessions.values()].filter((c) => (c.meta.parentId === id || c.subagent?.parentId === id) && !c.deleting) : [])];
    for (const t of targets) {
      if (t.meta.permissionMode === mode) continue;
      t.meta.permissionMode = mode;
      // Not activity: `updatedAt` stays, so the sidebar order does not jump.
      this.emit({ t: "session", session: { ...t.meta } });
    }
    const ids = new Set(targets.map((t) => t.meta.id));
    void this.recheckPermissions((t) => ids.has(t.meta.id), "mode");
    // Saved even when unchanged: retrying after a failed save must reach the disk.
    for (const t of targets) {
      const saveError = await this.persist(t);
      if (saveError !== null) throw new DaemonError("save_failed", { id: t.meta.id }, saveError);
    }
  }

  /**
   * Changes the model of session `id` (POLISH-085), a root session or a chip: only this session, never its
   * parent or other chips. Between turns it applies at once (a queued session moves to the new connection's
   * queue); while a turn is under way (a run, a permission wait, a compaction) it waits in `pendingModel` and
   * applies when that ends. The caller checked the connection, its key and the model. Clients get the `session`
   * event at once; the promise settles after the save and fails with `save_failed` if it did not land (the
   * change holds in memory; the same command again retries).
   */
  async setModel(id: string, to: SessionModelRef): Promise<{ model: SessionModelRef; pending: boolean }> {
    this.assertOpen();
    const s = this.require(id);
    if (s.deleting || s.deleted) throw new DaemonError("unknown_session", { id });
    if (!this.connections.has(to.connectionId)) throw new DaemonError("unknown_connection", { id: to.connectionId });
    const ref: SessionModelRef = { connectionId: to.connectionId, modelId: to.modelId };
    if (sameModel(ref, s.meta.model)) {
      // The model it has: a change waiting for the turn is taken back.
      if (s.meta.pendingModel) {
        delete s.meta.pendingModel;
        // Not activity: `updatedAt` stays, so the sidebar order does not jump.
        this.emit({ t: "session", session: { ...s.meta } });
      }
    } else if (this.turnUnderWay(s)) {
      if (!sameModel(ref, s.meta.pendingModel)) {
        s.meta.pendingModel = ref;
        this.emit({ t: "session", session: { ...s.meta } });
      }
    } else {
      this.applyModel(s, ref, { save: false });
    }
    // Saved even when unchanged: retrying after a failed save must reach the disk.
    const saveError = await this.persist(s);
    if (saveError !== null) throw new DaemonError("save_failed", { id }, saveError);
    return { model: { ...s.meta.model }, pending: s.meta.pendingModel !== undefined };
  }

  /**
   * Sets the MCP servers turned off for session `id` (MCP-184), a root session or a chip: `off` replaces
   * `SessionMeta.mcpOff`. Tools are gathered before each turn, so it applies from the next one; a turn under way keeps
   * its tools. Clients get the `session` event at once; the promise settles after the save and fails with `save_failed`
   * if it did not land (the change holds in memory; the same command again retries).
   */
  async setMcpOff(id: string, value: unknown): Promise<string[]> {
    this.assertOpen();
    const s = this.require(id);
    if (s.deleting || s.deleted) throw new DaemonError("unknown_session", { id });
    const off = cleanMcpOff(value);
    if (off === null) throw new DaemonError("invalid_message");
    const before = s.meta.mcpOff ?? [];
    if (before.length !== off.length || before.some((k, i) => k !== off[i])) {
      if (off.length > 0) s.meta.mcpOff = off;
      else delete s.meta.mcpOff;
      // Not activity: `updatedAt` stays, so the sidebar order does not jump.
      this.emit({ t: "session", session: { ...s.meta } });
    }
    // Saved even when unchanged: retrying after a failed save must reach the disk.
    const saveError = await this.persist(s);
    if (saveError !== null) throw new DaemonError("save_failed", { id }, saveError);
    // The list this request saved, not a later one another client set meanwhile (codex astra).
    return off;
  }

  /**
   * Changes the role of session `id` (ROLE-186), a root session or a chip. Between turns it applies at once; while a
   * turn is under way it waits in `pendingRole` and applies when that ends. Refused for a role the session's kind or
   * model window does not allow (`role_unavailable`). Clients get the `session` event at once; the promise settles after
   * the save and fails with `save_failed` if it did not land (the change holds in memory).
   */
  async setRole(id: string, to: unknown): Promise<{ role: RoleId; pending: boolean }> {
    this.assertOpen();
    const s = this.require(id);
    if (s.deleting || s.deleted) throw new DaemonError("unknown_session", { id });
    if (!isRoleId(to)) throw new DaemonError("unknown_role", { role: String(to) });
    const current = this.roleOf(s);
    if (to === current) {
      // The role it has: a change waiting for the turn is taken back.
      if (s.meta.pendingRole) {
        delete s.meta.pendingRole;
        delete s.meta.pendingRoleReason;
        this.emit({ t: "session", session: { ...s.meta } });
      }
    } else {
      // Checked on the model the next turn has: a model chosen during the turn applies before the role.
      const pending = s.meta.pendingModel;
      const window = pending ? this.modelFactory(pending.modelId, pending.connectionId).contextWindow : undefined;
      const refusal = this.roleRefusalOf(s, to, window);
      if (refusal) throw roleUnavailable(to, refusal);
      // A turn an outage cut (`turnCarry`) is under way too: its resume goes on in the role it had.
      if (this.turnUnderWay(s) || s.turnCarry) {
        if (s.meta.pendingRole !== to || s.meta.pendingRoleReason !== undefined) {
          s.meta.pendingRole = to;
          delete s.meta.pendingRoleReason;
          this.emit({ t: "session", session: { ...s.meta } });
        }
      } else {
        this.applyRole(s, to, "user", { save: false });
      }
    }
    // The user's own choice (a refused one is none): the words of their next message do not change it (ROLE-204).
    s.userChoseRole = true;
    // Saved even when unchanged: retrying after a failed save must reach the disk.
    const saveError = await this.persist(s);
    if (saveError !== null) throw new DaemonError("save_failed", { id }, saveError);
    return { role: this.roleOf(s), pending: s.meta.pendingRole !== undefined };
  }

  /** The role session `s` works as now (a record from before ROLE-186 has the base role of its kind). */
  private roleOf(s: LiveSession): RoleId {
    return s.meta.role ?? baseRole(sessionKindOf(s.meta));
  }

  /** Why session `s` on its model now cannot work as `role`; null when it can. */
  private roleRefusalOf(s: LiveSession, role: RoleId, window = s.agent.state.model.contextWindow): RoleRefusal | null {
    return roleRefusal(role, sessionKindOf(s.meta), roleWindow(window));
  }

  /**
   * Puts session `s` in role `to` now (ROLE-186): its transcript gets the change where it stands, the role's groups turn
   * on, its tools and prompt (text, `skill_read`) are made again for the next request. `save: false`: the caller saves.
   */
  private applyRole(s: LiveSession, to: RoleId, reason: RoleChangeReason, opts: { save?: boolean; agentReason?: string } = {}): void {
    const from = this.roleOf(s);
    // A fallback keeps a pending role the model allows (`fitRoleToModel` drops the others): it applies when the turn ends.
    if (s.meta.pendingRole === to) {
      delete s.meta.pendingRole;
      delete s.meta.pendingRoleReason;
    }
    if (from === to) {
      if (opts.save !== false) void this.persist(s);
      return;
    }
    const record: RoleChangeRecord = { at: s.agent.state.messages.length, from, to, reason, ...(reason === "agent" && opts.agentReason !== undefined ? { agentReason: opts.agentReason } : {}), timestamp: Date.now() };
    s.meta.role = to;
    s.roleChanges.push(record);
    // The role's groups (TOOL-173) stay on, like any group, until the session ends. As the start groups: only for a
    // model window over `SMALL_WINDOW`, else they come on demand.
    const groups = s.agent.state.model.contextWindow > SMALL_WINDOW ? roleDef(to).groups : [];
    if (this.opts.toolGroups && groups.length > 0) {
      const before = s.meta.toolGroups;
      this.turnOnGroups(s, groups, false);
      if (s.meta.toolGroups === before) this.composeTools(s);
    } else this.composeTools(s);
    this.measureContext(s);
    // Not activity: `updatedAt` stays, so the sidebar order does not jump.
    this.emit({ t: "session", session: { ...s.meta } });
    this.emit({ t: "message", id: s.meta.id, message: roleChangeMessage(record) });
    if (opts.save !== false) void this.persist(s);
  }

  /**
   * A role chosen during the turn (ROLE-186) applies when it ends, if the session can still have it (its model may have
   * changed meanwhile). `save: false`: the caller saves.
   */
  private applyPendingRole(s: LiveSession, opts: { save?: boolean } = {}): void {
    const to = s.meta.pendingRole;
    if (!to || s.deleted) return;
    if (this.roleRefusalOf(s, to)) {
      delete s.meta.pendingRole;
      delete s.meta.pendingRoleReason;
      this.emit({ t: "session", session: { ...s.meta } });
      if (opts.save !== false) void this.persist(s);
      return;
    }
    // Chosen by the agent's `role_switch` (ROLE-197): its line says so, with its reason.
    const agentReason = s.meta.pendingRoleReason;
    if (agentReason !== undefined) this.applyRole(s, to, "agent", { ...opts, agentReason });
    else this.applyRole(s, to, "user", opts);
  }

  /**
   * The session's model window is now below what its role needs (ROLE-186): it goes back to the base role of its kind,
   * with a `roleChange` of reason `small_model`; a pending role that needs more goes too. Returns whether it changed.
   */
  private fitRoleToModel(s: LiveSession, opts: { save?: boolean } = {}): boolean {
    if (s.deleted) return false;
    // A subagent keeps the role its parent started it with (CHIP-217): the start's permission check counted on it.
    if (s.subagent) return false;
    let changed = false;
    // A pending role goes with the next turn's model (ROLE-199, codex): a model chosen during the turn is checked, not
    // the one the session leaves.
    const nextWindow = s.meta.pendingModel ? this.switchWindow(s) : undefined;
    if (s.meta.pendingRole && this.roleRefusalOf(s, s.meta.pendingRole, nextWindow)?.reason === "small_model") {
      delete s.meta.pendingRole;
      delete s.meta.pendingRoleReason;
      changed = true;
    }
    const role = this.roleOf(s);
    if (this.roleRefusalOf(s, role)?.reason === "small_model") {
      this.applyRole(s, baseRole(sessionKindOf(s.meta)), "small_model", opts);
      return true;
    }
    if (changed) {
      this.emit({ t: "session", session: { ...s.meta } });
      if (opts.save !== false) void this.persist(s);
    }
    return changed;
  }

  /**
   * Keeps a queued session from starting while a model change of it is being checked (POLISH-085, codex round 2):
   * the turn it waits with goes to the model the change picks. Returns the release (which starts the queue).
   */
  holdForModelChange(id: string): () => void {
    return this.holdQueued(id);
  }

  /** Keeps queued session `id` from starting until the returned release (which starts the queue) is called. */
  private holdQueued(id: string): () => void {
    this.held.set(id, (this.held.get(id) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = (this.held.get(id) ?? 1) - 1;
      if (left > 0) this.held.set(id, left);
      else this.held.delete(id);
      this.pump();
    };
  }

  /** A turn (or a compaction) of the session is under way: a model change waits for it to end. */
  private turnUnderWay(s: LiveSession): boolean {
    return this.running.has(s.meta.id) || s.idleCompaction !== undefined || this.compacting.has(s.meta.id);
  }

  /**
   * Puts the session on model `to` now (POLISH-085): its transcript gets the change where it stands, its agent
   * the new model (built by the connection's format and the model's profile; `prepareRun` brings key and run
   * settings before the next request), and the next request checks that the history fits the new window. A
   * queued session waits on the new connection from here. `save: false`: the caller saves; `pump: false`: the
   * caller starts the queue (a run that still settles).
   */
  private applyModel(s: LiveSession, to: SessionModelRef, opts: { save?: boolean; pump?: boolean } = {}): void {
    const from = s.meta.model;
    delete s.meta.pendingModel;
    if (sameModel(from, to)) {
      this.emit({ t: "session", session: { ...s.meta } });
      if (opts.save !== false) void this.persist(s);
      return;
    }
    const record: ModelChangeRecord = {
      at: s.agent.state.messages.length,
      from: { ...from },
      to: { ...to },
      timestamp: Date.now(),
    };
    s.meta.model = { ...to };
    s.modelChanges.push(record);
    s.agent.state.model = this.modelFactory(to.modelId, to.connectionId);
    s.fitAfterSwitch = true;
    // The new window: in the `session` event below too.
    this.measureContext(s);
    // Not activity: `updatedAt` stays, so the sidebar order does not jump.
    this.emit({ t: "session", session: { ...s.meta } });
    this.emit({ t: "message", id: s.meta.id, message: modelChangeMessage(record) });
    // A model too small for the role (ROLE-186): back to the base role, after the model's line.
    this.fitRoleToModel(s, { save: false });
    // Waiting for a slot or a server of the old connection: the new one's now.
    if (opts.pump !== false && this.queue.includes(s.meta.id)) this.pump();
    if (opts.save !== false) void this.persist(s);
  }

  /**
   * The loop guard (MCP-056) for the tool calls of a reply that just ended: each is counted in order; the
   * one that stops the turn marks it (the next model call fails), and calls after it are refused too.
   */
  private countLoop(s: LiveSession, m: AssistantMessage): void {
    if (m.stopReason === "error" || m.stopReason === "aborted") return;
    // The calls of a reply cut by the reply length limit do not run (pi's agent loop), and each cut is elsewhere, so
    // their arguments say nothing about a repeat: such replies in a row count, however many calls each has.
    const last = m.content.findLast((c) => c.type === "toolCall");
    if (m.stopReason === "length" && last) {
      s.loop.reset();
      if (++s.cutReplies >= LOOP_STOP_AT) s.loopStop = { tool: last.name, count: s.cutReplies, cut: true };
      return;
    }
    s.cutReplies = 0;
    for (const c of m.content) {
      if (c.type !== "toolCall") continue;
      if (s.loopStop) {
        s.loopVerdicts.set(c, { verdict: { action: "stop", count: s.loopStop.count }, tool: s.loopStop.tool });
        continue;
      }
      const verdict = s.loop.check(c.name, c.arguments);
      s.loopVerdicts.set(c, { verdict, tool: c.name });
      if (verdict.action === "stop") {
        const m = s.mcp?.calls.get(c.name);
        s.loopStop = { tool: c.name, count: verdict.count, ...(m ? { mcp: { server: m.server, tool: m.tool } } : {}) };
      }
    }
  }

  /**
   * The loop guard's answer for a call (`countLoop`): `undefined` lets it on to the permission check; a
   * repeat is refused with a hint, the call that stopped the turn and the ones after it with why.
   */
  private guardLoop(s: LiveSession, ctx: BeforeToolCallContext): Promise<BeforeToolCallResult> | undefined {
    const v = s.loopVerdicts.get(ctx.toolCall);
    if (!v || v.verdict.action === "run") return undefined;
    if (v.verdict.action === "block") return Promise.resolve({ block: true, reason: loopHintText(v.tool, v.verdict.count, this.describeCalls(s, v.tool, ctx.args)) });
    return Promise.resolve({ block: true, reason: loopStopText(v.tool, v.verdict.count) });
  }

  /**
   * The ready calls for a repeated `mcp_describe` (MCP-110): of the tools it names that exist, as its result
   * gave them; none for other tools or outside Code Mode.
   */
  private describeCalls(s: LiveSession, tool: string, args: unknown): string | undefined {
    const code = s.mcp?.code;
    if (tool !== MCP_DESCRIBE_TOOL || !code) return undefined;
    const names = (args as { tools?: unknown } | undefined)?.tools;
    if (!Array.isArray(names)) return undefined;
    // As the describe ordered them: each tool at its last mention.
    const all = names.filter((n): n is string => typeof n === "string").map((n) => findTool(code, n)).filter((t) => t !== undefined);
    const found = all.filter((t, i) => all.lastIndexOf(t) === i);
    return found.length > 0 ? callLines(found, this.describePlan(s, found)) : undefined;
  }

  /** What a direct tool of `name` costs in the request (as the «Контекст» block estimates it), in tokens. */
  private directCost(s: LiveSession, name: string): number {
    const t = s.mcp?.direct?.get(name);
    return t ? estimateOverhead("", [t]) : 0;
  }

  /** The token budgets of the described tools (MCP-110): one tool's and a turn's, by the model's window. */
  private describedBudget(s: LiveSession): { tool: number; total: number } {
    const window = s.agent.state.model.contextWindow > 0 ? s.agent.state.model.contextWindow : DEFAULT_CONTEXT_WINDOW;
    const b = this.opts.describedBudget ?? { tool: 0.04, total: 0.15 };
    return { tool: window * b.tool, total: window * b.total };
  }

  /** Which of the tools an `mcp_describe` describes become direct tools, and which are too large to (MCP-110). */
  private describePlan(s: LiveSession, found: McpCodeTool[]): DescribePlan {
    const budget = this.describedBudget(s);
    const tooLarge = found.filter((t) => !s.mcp?.direct?.has(t.name) || this.directCost(s, t.name) > budget.tool);
    const add = found.filter((t) => !tooLarge.includes(t)).map((t) => t.name);
    const list = promoteDescribed(s.described, add, (n) => this.directCost(s, n), MAX_DESCRIBED_DIRECT, budget.total);
    return { direct: found.filter((t) => list.includes(t.name)), tooLarge };
  }

  /**
   * Tools an `mcp_describe` described (its result's `described`): they become the model's direct tools from
   * its next request (MCP-110), the latest last; past `MAX_DESCRIBED_DIRECT`, or past the turn's share of the
   * window, the oldest give way. One over a tool's share is not added (its describe said so).
   */
  private addDescribed(s: LiveSession, names: unknown): void {
    const direct = s.mcp?.direct;
    if (!direct || !Array.isArray(names)) return;
    const budget = this.describedBudget(s);
    const cost = (n: string) => this.directCost(s, n);
    const add = names.filter((n): n is string => typeof n === "string" && direct.has(n) && cost(n) <= budget.tool);
    if (add.length === 0) return;
    s.described = promoteDescribed(s.described, add, cost, MAX_DESCRIBED_DIRECT, budget.total);
    this.setDescribedTools(s);
  }

  /** The turn ended: no described tools among the agent's tools (MCP-110). */
  private clearDescribed(s: LiveSession): void {
    if (s.described.length === 0) return;
    s.described = [];
    this.setDescribedTools(s);
  }

  /** The agent's tools with the described ones as they are now; the context measured with them. */
  private setDescribedTools(s: LiveSession): void {
    const direct = new Set<unknown>(s.mcp?.direct?.values() ?? []);
    s.agent.state.tools = [...s.agent.state.tools.filter((t) => !direct.has(t)), ...describedTools(s)].filter((t) => !s.meta.review || reviewAllows(t.name));
    this.measureContext(s);
  }

  /**
   * pi's `beforeToolCall`: runs the call, or waits in `waiting` for the user's answer. `parentToolCallId`:
   * the call is made by that `script` call (Code Mode), its card says so.
   */
  private async checkPermission(
    s: LiveSession,
    ctx: BeforeToolCallContext,
    signal?: AbortSignal,
    parentToolCallId?: string,
  ): Promise<BeforeToolCallResult | undefined> {
    // A session without a folder works only in its own folder (POLISH-078): a link put in its place since the
    // turn began stops every call, in any mode (codex round 2 of POLISH-080).
    if (s.meta.scratch) {
      try {
        ensureScratchFolder(s.meta.cwd);
      } catch {
        return { block: true, reason: scratchReplacedText(s.meta.cwd) };
      }
    }
    const tool = ctx.toolCall.name;
    // A read-only review (REL-241): a tool outside its list is refused in every mode, whatever brought it in.
    if (s.meta.review && !reviewAllows(tool)) return { block: true, reason: reviewDeniedText(tool) };
    // A browser action without a window (BRW-157): it fails now, and no card asks for something that cannot happen.
    if (this.opts.browserTools === true && isBrowserTool(tool) && !s.mcp?.calls.has(tool) && !this.browser.hasHost()) {
      return { block: true, reason: NO_BROWSER_TEXT };
    }
    // The same for a command on a computer that cannot run one (Windows without Git, WIN-247).
    if (!s.mcp?.calls.has(tool) && (tool === "bash" || (tool === "dev_server" && (ctx.args as { action?: unknown } | null)?.action === "start"))) {
      const why = platform.commandsUnavailable();
      if (why) return { block: true, reason: why };
    }
    if (s.meta.permissionMode === "bypass") return undefined;
    const call = await this.callContext(s, tool, ctx.args, ctx.toolCall.id, signal);
    const decision = await this.decideCurrent(s, call);
    if (decision === null || decision.allow) return undefined;
    if (signal?.aborted || s.abortRequested || s.deleted || this.closed) return { block: true, reason: ABORTED_TEXT };
    // A page action the user is asked about acts on the tab and document there now, not on what is there after the
    // answer (BRW-164); the card names that page.
    let browserPage: string | undefined;
    if (BROWSER_PINNED_TOOLS.has(tool) && !s.mcp?.calls.has(tool)) {
      const pin = await this.browserPin(s, ctx.args, signal);
      if (typeof pin === "string") return { block: true, reason: pin };
      s.browserPins.set(ctx.toolCall.id, pin);
      browserPage = pin.url;
      if (signal?.aborted || s.abortRequested || s.deleted || this.closed) return { block: true, reason: ABORTED_TEXT };
    }
    const request = makeRequest(ctx.toolCall.id, tool, ctx.args, call.project, decision, this.mcpRef(s, tool), parentToolCallId);
    if (browserPage !== undefined) request.browserPage = browserPage;
    return await new Promise<BeforeToolCallResult | undefined>((resolve) => {
      const onAbort = () => pending.settle("aborted");
      const pending: PendingPermission = {
        request,
        call,
        settle: (outcome) => {
          if (s.permission !== pending) return;
          s.permission = undefined;
          signal?.removeEventListener("abort", onAbort);
          delete s.meta.permissionRequest;
          // Back to `running` also when stopped: the run settles and reports `stopped` by itself.
          if (s.meta.status === "waiting") this.setStatus(s, "running");
          this.emit({ t: "permissionResolved", id: s.meta.id, requestId: pending.request.id, outcome });
          // A subagent's card leaves its parent (CHIP-217); the parent's own card gone, a subagent's may show again.
          this.subagentAskEnded(s, outcome, pending.request.id);
          if (outcome === "deny" || outcome === "aborted") s.browserPins.delete(ctx.toolCall.id);
          const result: BeforeToolCallResult | undefined =
            outcome === "deny"
              ? { block: true, reason: deniedText(tool) }
              : outcome === "aborted"
                ? { block: true, reason: ABORTED_TEXT }
                : undefined;
          if (outcome === "aborted") {
            // A script that ended with this call still waiting (Code Mode): the turn goes on, so the run stays
            // parked until the script's result takes a slot again (`afterToolCall`). A stopped run needs none.
            if (parentToolCallId !== undefined && !s.abortRequested && !s.deleted && !this.closed) {
              resolve(result);
              return;
            }
            s.parked = false;
            resolve(result);
            return;
          }
          // A `web_fetch` the user let through (WEB-135): its URL may be resolved now, and with a card about its target
          // (layer 5) that target may be reached by this call.
          if ((outcome === "once" || outcome === "always") && (tool === WEB_FETCH_TOOL || tool === BROWSER_NAVIGATE_TOOL) && !s.mcp?.calls.has(tool)) this.recordWebApproval(s, pending.request);
          // The turn goes on with the model: it waits for a run slot of its connection again.
          const approved = pending.request;
          void this.reacquireSlot(s, signal, parentToolCallId !== undefined)
            .then(async () => {
              if (outcome === "deny" || signal?.aborted || s.abortRequested || s.deleted || this.closed) return result;
              // The folder of a session without a folder, again after the wait (POLISH-084): a link may have
              // been put in its place while the user thought.
              if (s.meta.scratch) {
                try {
                  ensureScratchFolder(s.meta.cwd);
                } catch {
                  return { block: true, reason: scratchReplacedText(s.meta.cwd) };
                }
              }
              // The wait for the slot can be long: the rules, the mode or the call's target (a symlink
              // swapped meanwhile) may have changed. A call that now needs another card than the one the
              // user answered (or, let through by a rule or mode, any card at all) is asked again.
              const again = await this.decideCurrent(s, await this.callContext(s, tool, ctx.args, ctx.toolCall.id, signal));
              if (again === null || again.allow) return result;
              if (outcome === "once" || outcome === "always") {
                const next = makeRequest(approved.toolCallId, tool, ctx.args, approved.project, again, approved.mcp, parentToolCallId);
                if (approved.dangerous === next.dangerous && JSON.stringify(approved.reasons) === JSON.stringify(next.reasons)) return result;
              }
              return await this.checkPermission(s, ctx, signal, parentToolCallId);
            })
            .then(resolve, () => resolve({ block: true, reason: ABORTED_TEXT }));
        },
      };
      s.permission = pending;
      s.meta.permissionRequest = request;
      signal?.addEventListener("abort", onAbort, { once: true });
      this.setStatus(s, "waiting");
      this.emit({ t: "permissionRequest", id: s.meta.id, request });
      // A subagent asks the user in its parent (CHIP-217); a session's own card hides its subagents' meanwhile.
      this.subagentAskStarted(s);
      // While the user thinks, the session does not use the model server: its run slot goes to others.
      s.parked = true;
      this.pump();
      // On disk as `waiting`: a restart brings the session back `stopped`, the request gone.
      void this.persist(s);
    });
  }

  /**
   * Takes a run slot of the session's connection again after a permission wait; turns already under
   * way go before queued sessions (`pump`). A stop ends the wait at once.
   */
  private reacquireSlot(s: LiveSession, signal?: AbortSignal, nested = false): Promise<void> {
    if (!s.parked) return Promise.resolve();
    // A call of a script (Code Mode) whose script ended: the wait ends, but the turn goes on, so the slot
    // is still to be taken (`afterToolCall` of the script waits for it). A stopped run takes none.
    const keepParked = () => nested && !s.abortRequested && !s.deleted && !this.closed;
    const conn = s.meta.model.connectionId;
    if (this.runningOn(conn) < this.limitOf(conn) || signal?.aborted || this.closed) {
      if (this.runningOn(conn) < this.limitOf(conn) || !keepParked()) s.parked = false;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      const leave = (acquired: boolean) => {
        signal?.removeEventListener("abort", onAbort);
        const i = this.slotWaiters.indexOf(waiter);
        if (i >= 0) this.slotWaiters.splice(i, 1);
        if (acquired) s.parked = false;
        resolve();
      };
      const waiter = { s, resolve: () => leave(true) };
      const onAbort = () => leave(!keepParked());
      signal?.addEventListener("abort", onAbort, { once: true });
      this.slotWaiters.push(waiter);
    });
  }


  /** The card of a waiting call differs from `decision`: a new request replaces it. Returns whether it did. */
  private replaceIfChanged(s: LiveSession, pending: PendingPermission, decision: Extract<Decision, { allow: false }>): boolean {
    const old = pending.request;
    const next = makeRequest(old.toolCallId, old.tool, old.args, old.project, decision, old.mcp, old.parentToolCallId);
    if (old.dangerous === next.dangerous && JSON.stringify([old.reasons, old.alwaysRules]) === JSON.stringify([next.reasons, next.alwaysRules])) {
      return false;
    }
    pending.request = next;
    s.meta.permissionRequest = next;
    this.emit({ t: "session", session: { ...s.meta } });
    this.emit({ t: "permissionRequest", id: s.meta.id, request: next });
    void this.persist(s);
    // A subagent's card shown in its parent is the new one now (CHIP-217).
    const parent = s.subagent ? this.sessions.get(s.subagent.parentId) : undefined;
    if (parent) this.syncSubagentAsk(parent);
    return true;
  }

  /**
   * The decision for `call` under the session's mode and the rules as they are when it is made: a
   * change of either while checking checks again. `null` when the session's mode is bypass by then.
   */
  private async decideCurrent(s: LiveSession, call: CallContext): Promise<Decision | null> {
    for (;;) {
      const mode = s.meta.permissionMode;
      if (mode === "bypass") return null;
      const revision = this.permissions.revision;
      // The web data in the context as of now (WEB-137, codex round 2): a chip's report may come in meanwhile.
      const taint = s.meta.webTaint;
      if (taint?.length) call.taint = taintReason(taint);
      else delete call.taint;
      // A role that does not write code (ROLE-186): the role the turn works as (a change waits for the turn's end).
      const role = s.meta.role;
      const writes = role ? roleDef(role).writes : "any";
      if (role && writes !== "any") call.roleLimit = { role, writes };
      else delete call.roleLimit;
      const decision = await decide({ ...call, mode }, this.permissions);
      if (mode === s.meta.permissionMode && revision === this.permissions.revision && taint === s.meta.webTaint && role === s.meta.role) {
        call.mode = mode;
        return decision;
      }
    }
  }

  /**
   * Checks the waiting calls of the sessions `which` picks again: those now allowed run (`outcome`);
   * one whose card changed (it became dangerous, or «Всегда» no longer fits) gets a new request, so an
   * answer to the old card is `permission_request_gone`.
   */
  private async recheckPermissions(which: (s: LiveSession) => boolean, outcome: PermissionOutcome): Promise<void> {
    for (const s of [...this.sessions.values()]) {
      const pending = s.permission;
      if (!pending || !which(s)) continue;
      try {
        const decision = await this.decideCurrent(s, pending.call);
        // Answered or replaced meanwhile.
        if (s.permission !== pending) continue;
        if (decision === null || decision.allow) {
          pending.settle(outcome);
          continue;
        }
        this.replaceIfChanged(s, pending, decision);
      } catch (err) {
        console.error(`[sessions] permission recheck of ${s.meta.id} failed:`, err);
      }
    }
  }

  private async callContext(s: LiveSession, tool: string, args: unknown, toolCallId?: string, signal?: AbortSignal): Promise<CallContext> {
    const { cwd, worktree, permissionMode } = s.meta;
    const call: CallContext = { mode: permissionMode, tool, args, cwd, scope: worktree ?? cwd, project: await this.projectOf(s) };
    // A chat (POLISH-222): full paths from the home folder, no worktree, its protected places.
    if (s.meta.chat) Object.assign(call, { chat: true, cwd: this.home, scope: "/", protect: this.chatProtected });
    const m = s.mcp?.calls.get(tool);
    if (m) call.mcp = { server: m.server, scope: m.scope, tool: m.tool, readOnly: m.readOnly };
    // Web data in the context (WEB-135 layer 3, WEB-137): its risky calls ask, naming the latest read.
    if (s.meta.webTaint?.length) call.taint = taintReason(s.meta.webTaint);
    if ((tool === WEB_FETCH_TOOL || tool === BROWSER_NAVIGATE_TOOL) && !m) {
      // The URLs of the user's messages and of this session's searches (WEB-135, layer 4), as the transcript has them now.
      const known = () => [...s.webFound, ...knownUrls(s.agent.state.messages)];
      const browser = tool === BROWSER_NAVIGATE_TOOL;
      // The browser's page reads a URL's fragment: a known URL with a fragment of the model's own is not known (BRW-157).
      const sameHref = (url: URL) => known().some((k) => parseUrl(k)?.href === url.href);
      call.web = {
        known: (url) => isKnownUrl(url, known()) && (!browser || url.hash === "" || sameHref(url)),
        ...(browser
          ? {
              local: async (url: URL) => {
                if (knownUrls(s.agent.state.messages, true).some((o) => parseUrl(o)?.origin === url.origin)) return true;
                // Only a server that answered (`running`, BRW-155), and only while its own processes still listen on
                // that port (BRW-164): its worker may have exited since, and another program taken the port.
                const servers = this.devServers.list(s.meta.id).filter((d) => d.status === "running" && d.url !== undefined && parseUrl(d.url)?.origin === url.origin);
                for (const d of servers) if (await this.devServers.ownsPort(s.meta.id, d.id)) return true;
                return false;
              },
            }
          : {}),
        consented: (url) => toolCallId !== undefined && s.webConsented.get(url.href) === toolCallId,
        ...(this.opts.web?.resolve ? { resolve: this.opts.web.resolve } : {}),
        ...(signal ? { signal } : {}),
      };
    }
    return call;
  }

  /**
   * The permission gate of the calls a `script` makes (Code Mode): the same check as a direct call of the
   * model, with the assistant message that holds the `script` call.
   */
  private scriptGate(s: LiveSession): ToolGate {
    return async ({ id, name, args, parentId }, signal) => {
      const { messages, systemPrompt, tools } = s.agent.state;
      const assistantMessage = messages.findLast(
        (m): m is AssistantMessage => m.role === "assistant" && m.content.some((c) => c.type === "toolCall" && c.id === parentId),
      );
      if (!assistantMessage) throw new Error(`No assistant message holds tool call ${parentId}`);
      const ctx: BeforeToolCallContext = {
        assistantMessage,
        toolCall: { type: "toolCall", id, name, arguments: args },
        args,
        context: { systemPrompt, messages, tools },
      };
      return this.beforeTool(s, ctx, signal, parentId);
    };
  }

  /** A call a `script` makes, to clients: nested in the `script` call (MCP-050). */
  private emitScriptCall(s: LiveSession, e: ScriptCallEvent): void {
    if (e.type === "start") {
      this.emit({ t: "toolStart", id: s.meta.id, toolCallId: e.id, name: e.name, args: e.args, parentToolCallId: e.parentId, ...(e.mcp ? { mcp: e.mcp } : {}) });
    } else {
      this.emit({
        t: "toolEnd",
        id: s.meta.id,
        toolCallId: e.id,
        parentToolCallId: e.parentId,
        name: e.name,
        ok: e.ok,
        ...(e.error !== undefined ? { error: e.error } : {}),
        ...(e.mcp ? { mcp: e.mcp } : {}),
        ...(e.result !== undefined ? { result: e.result } : {}),
        ...(e.resultBytes !== undefined ? { resultBytes: e.resultBytes } : {}),
      });
    }
  }

  /** The server and tool of an MCP tool of the session's current turn, for its permission card. */
  private mcpRef(s: LiveSession, tool: string): PermissionRequest["mcp"] {
    const m = s.mcp?.calls.get(tool);
    return m ? { server: m.server, scope: m.scope, tool: m.tool, ...(m.revision ? { revision: m.revision } : {}) } : undefined;
  }

  /** Whether a session works (queued, running, waiting) with MCP servers of folder `root` (MCP-048: they stay). */
  mcpFolderBusy(root: string | null): boolean {
    // The servers of no folder (`null`) are the chats' (POLISH-113): they stay while a chat works.
    if (root === null) {
      for (const s of this.sessions.values()) if (!s.deleted && s.meta.chat && isActive(s.meta.status)) return true;
      return false;
    }
    for (const s of this.sessions.values()) if (!s.deleted && s.mcp?.root === root && isActive(s.meta.status)) return true;
    return false;
  }

  /** The project of the rules: the repository's main folder (all its worktrees share it), else the picked folder. */
  private async projectOf(s: LiveSession): Promise<string> {
    if (s.project) return s.project;
    // A session without a folder is a project of its own (its rules go with it), whatever holds `GREMLIN_HOME`.
    if (s.meta.scratch) return (s.project = s.meta.repoRoot);
    // A chat session too (POLISH-113), under a key of its own that no folder can have and a moved data folder does not
    // change: its rules go with it, and the start's clean-up (`pruneScratchRules`) knows them.
    if (s.meta.chat) return (s.project = chatRulesKey(s.meta.id));
    const { worktree, repoRoot } = s.meta;
    const repo = await findRepo([...(worktree ? [worktree] : []), repoRoot]).catch(() => null);
    s.project = repo ?? repoRoot;
    return s.project;
  }

  // ---- connections (SPEC 4.4) ----

  /** Replaces the known connections (after `connections.*`): new limits and names apply at once. */
  setConnections(connections: ConnectionConfig[]): void {
    this.connections.clear();
    for (const c of connections) this.connections.set(c.id, c);
    this.pump();
  }

  /**
   * Counts `connectionIds` as in use until the returned function is called: a session being created
   * (its worktree takes a while) holds its connections, so `connections.remove` cannot take them away.
   */
  reserveConnections(connectionIds: string[]): () => void {
    for (const id of connectionIds) this.reserved.set(id, (this.reserved.get(id) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      for (const id of connectionIds) {
        const left = (this.reserved.get(id) ?? 1) - 1;
        if (left > 0) this.reserved.set(id, left);
        else this.reserved.delete(id);
      }
    };
  }

  /** Sessions (chips included, deleted ones not, being created included) whose model or chip model is on the connection. */
  sessionsOn(connectionId: string): number {
    let n = this.reserved.get(connectionId) ?? 0;
    for (const s of this.sessions.values()) {
      if (s.deleted) continue;
      if (s.meta.model.connectionId === connectionId || s.meta.chipModel?.connectionId === connectionId || s.meta.pendingModel?.connectionId === connectionId) n++;
    }
    return n;
  }

  /** Concurrent runs allowed on a connection. */
  limitOf(connectionId: string): number {
    return connectionLimit(this.connections.get(connectionId), this.opts.maxConcurrent);
  }

  /**
   * What the model monitor found about a connection's server. While it is down, sessions on it wait
   * in `queued` (`connection_offline`); when it is back they start, or continue the turn the outage
   * cut short, in queue order.
   */
  setConnectionOnline(connectionId: string, online: boolean): void {
    if (online === !this.offline.has(connectionId)) return;
    if (online) this.offline.delete(connectionId);
    else this.offline.add(connectionId);
    this.pump();
  }

  /**
   * How to ask a connection's model server whether it answers; `null` removes it. With a probe, a run
   * that fails with `llm_unreachable` is checked: a server that is down puts the session back in the
   * queue to continue later, instead of ending the turn with an error.
   */
  setConnectionProbe(connectionId: string, probe: (() => Promise<boolean>) | null): void {
    if (probe) this.probes.set(connectionId, probe);
    else this.probes.delete(connectionId);
  }

  /**
   * What a turn waits for before its model is asked (CONN-120): the load of the model the user picked, when one
   * is under way (null: none, the turn starts in the same tick); `null` removes it.
   */
  setModelWait(wait: ModelWait | null): void {
    this.modelWait = wait ?? undefined;
  }

  /**
   * Told the model of a session whose turn starts (before its model wait) and of one whose turn ended (CONN-141):
   * the server's loaded state of it is looked at again. Must not throw; `null` removes it.
   */
  setModelLook(look: ((ref: SessionModelRef) => void) | null): void {
    this.modelLook = look ?? undefined;
  }

  /**
   * Told with its model when a subagent (CHIP-217) left the sessions (REL-220): `modelsInUse` no longer has it, so a
   * model the app loaded that only it kept (its parent switched models meanwhile) may be unloaded now.
   */
  setSubagentGone(gone: ((ref: SessionModelRef) => void) | null): void {
    this.subagentGone = gone ?? undefined;
  }

  /** Tells `modelLook` about `ref`; a failure of it never reaches the turn. */
  private lookAtModel(ref: SessionModelRef): void {
    try {
      this.modelLook?.(ref);
    } catch (err) {
      console.error("model look failed:", err);
    }
  }

  /** Some session waits for a connection's server (`connectionId`'s, or any) to come back: keep polling it. */
  waitsForConnection(connectionId?: string): boolean {
    for (const id of this.queue) {
      const s = this.sessions.get(id);
      const conn = s?.meta.model.connectionId;
      if (s && !s.deleted && conn !== undefined && this.offline.has(conn) && (connectionId === undefined || conn === connectionId)) return true;
    }
    return false;
  }

  /** Takes no new work, aborts every run and waits until agents and store writes settle. */
  async shutdown(): Promise<void> {
    this.closed = true;
    // The dev servers (BRW-155) stop at once, not after the runs drained: a launcher that kills a slow daemon
    // (the desktop app after 5 s) must not leave them running.
    const devServersStopped = Promise.all([this.devServers.shutdown(), this.imageServers.shutdown()]);
    const stop = stopInfo("restart");
    // Sessions waiting for a slot stop now: saved with the shutdown's time and their unread prompts.
    for (const id of [...this.queue]) {
      const s = this.sessions.get(id);
      if (!s || s.deleted || s.deleting || this.running.has(id)) continue;
      // A subagent waiting for a slot ends `interrupted` (CHIP-217); its parent is saved with that.
      if (s.subagent) {
        this.subagentEnded(s, undefined);
        continue;
      }
      s.meta.status = "stopped";
      s.meta.stop = stop;
      delete s.meta.queueReason;
      void this.persist(s);
      for (const w of s.compactWaiters.splice(0)) w.reject(new DaemonError("shutting_down"));
    }
    this.queue.length = 0;
    for (const s of this.sessions.values()) {
      // A session stopped from the queue above keeps its prompts in memory too (REL-220): a save of it after this one
      // (a subagent of it that ends later) must not write it without them.
      if (this.running.has(s.meta.id)) {
        s.pending = [];
        this.stopRun(s, stop);
      }
      s.chapterCheck?.abort();
      s.compactAbort?.abort();
    }
    // A run ends with its status update and save, so wait for the runs, then for git and the writes.
    for (;;) {
      while (this.runs.size > 0) await Promise.allSettled([...this.runs]);
      const tail = this.gitTail;
      await tail;
      if (tail === this.gitTail && this.runs.size === 0) break;
    }
    while (this.storeOps.size > 0) await Promise.allSettled([...this.storeOps.values()]);
    await devServersStopped;
  }

  // ---- context compaction (M6) ----

  /**
   * Compacts the session's context now, whatever its fill: a running session before its next request to
   * the model (or right after the turn when none comes), a queued one when its turn starts, an idle one at
   * once (in a run slot of its connection; its status does not change). Resolves with the compaction;
   * rejects with `nothing_to_compact`, `compaction_failed`, `aborted` (stopped first) or `unknown_session`.
   */
  compact(id: string): Promise<CompactionInfo> {
    this.assertOpen();
    const s = this.require(id);
    if (s.deleting) throw new DaemonError("unknown_session", { id });
    return new Promise<CompactionInfo>((resolve, reject) => {
      s.compactWaiters.push({ resolve, reject });
      this.startIdleCompaction(s);
      // A turn queued for a slot does it when it starts: it waits in the queue too (POLISH-069).
      if (this.queue.includes(id) && !s.meta.compacting) {
        s.meta.compacting = { trigger: "manual", method: this.methodFor(s).id, startedAt: Date.now(), queued: true };
        this.emit({ t: "session", session: { ...s.meta } });
      }
    });
  }

  /**
   * The queued `compact` of a turn that will not run is gone: so is its state (it never started). `tookSlot`: the
   * turn got its slot (no longer `queued`) but stopped before the compaction began (POLISH-070, codex round 1).
   */
  private dropQueuedCompaction(s: LiveSession, tookSlot = false): void {
    if (!s.meta.compacting || (!tookSlot && !s.meta.compacting.queued) || s.idleCompaction) return;
    delete s.meta.compacting;
    if (!s.deleted) this.emit({ t: "session", session: { ...s.meta } });
  }

  /** Where the threshold of the automatic compaction comes from from now on (`compactionThreshold`). */
  /** Where the web settings come from from now on (WEB-135); the network parts the manager got stay. */
  /** «Группы с начала сессии» (TOOL-173) for new sessions; only with groups on demand and no start groups of its own. */
  setStartGroups(startGroups: () => readonly ToolGroupName[]): void {
    if (this.opts.toolGroups && !this.opts.toolGroups.startGroups) this.opts.toolGroups = { ...this.opts.toolGroups, startGroups };
  }

  setWebSettings(settings: () => WebSettings): void {
    this.opts.web = { ...this.opts.web, settings };
    this.webSettingsChanged();
  }

  setCompactionThreshold(threshold: () => number): void {
    this.opts.compactionThreshold = threshold;
  }

  /** Where the method of the next compaction comes from from now on (`compactionMethod`). */
  setCompactionMethod(method: () => CompactionMethod): void {
    this.opts.compactionMethod = method;
  }

  /** The threshold of the automatic compaction, percent of the window. */
  private threshold(): number {
    const t = this.opts.compactionThreshold?.() ?? DEFAULT_THRESHOLD;
    return Number.isFinite(t) && t > 0 ? t : DEFAULT_THRESHOLD;
  }

  private method(): CompactionMethod {
    return this.opts.compactionMethod?.() ?? this.defaultMethod;
  }

  /**
   * The method for this session: a local-only one (REL-240, codex round 2) always gets the summary by its own model, which
   * `prepareRun` holds to this Mac; another method (Jev) sends the history through a client of its own. So does a session
   * held to local connections (CONN-252): naming a server of the local network sends the code there, not to the cloud.
   */
  private methodFor(s: LiveSession): CompactionMethod {
    return s.meta.localOnly || s.meta.ownServersOnly ? this.defaultMethod : this.method();
  }

  /** A run ended with `compact` commands it did not get to: they run now, or fail when the turn was stopped. */
  private afterRunCompaction(s: LiveSession): void {
    if (s.compactWaiters.length === 0 || this.running.has(s.meta.id) || this.queue.includes(s.meta.id)) return;
    if (s.deleted || s.deleting || this.closed || s.abortRequested) {
      const err = s.deleted || s.deleting ? new DaemonError("unknown_session", { id: s.meta.id }) : new DaemonError("aborted");
      for (const w of s.compactWaiters.splice(0)) w.reject(err);
      // The run is over: a compaction it took the slot for and never began is not under way.
      this.dropQueuedCompaction(s, true);
      return;
    }
    this.startIdleCompaction(s);
  }

  /** Starts the compaction of an idle session that `compact` asked for; a run under way or queued does it itself. */
  private startIdleCompaction(s: LiveSession): void {
    const id = s.meta.id;
    if (s.compactWaiters.length === 0 || s.idleCompaction || this.running.has(id) || this.queue.includes(id)) return;
    if (s.deleted || s.deleting || this.closed) return;
    const job = this.runIdleCompaction(s);
    s.idleCompaction = job;
    this.runs.add(job);
    void job.finally(() => {
      this.runs.delete(job);
      if (s.idleCompaction === job) s.idleCompaction = undefined;
      // A model chosen during the compaction (POLISH-085) applies now, before the prompts that waited start.
      // A role chosen then too (ROLE-186), before the queue starts: the model first without starting it.
      const idle = !s.deleted && !s.idleCompaction && !this.running.has(s.meta.id);
      if (s.meta.pendingModel && idle) this.applyModel(s, s.meta.pendingModel, { pump: false });
      if (s.meta.pendingRole && idle) this.applyPendingRole(s);
      // Prompts sent meanwhile waited for it.
      this.pump();
      this.startIdleCompaction(s);
    });
  }

  private async runIdleCompaction(s: LiveSession): Promise<void> {
    const id = s.meta.id;
    const ctl = new AbortController();
    s.compactAbort = ctl;
    // Shown while it waits for a slot too (COMPACT-062): the menu offers «Остановить», not another «Сжать»;
    // `queued` says it waits (POLISH-069).
    const conn = s.meta.model.connectionId;
    const queued = this.runningOn(conn) >= this.limitOf(conn);
    s.meta.compacting = { trigger: "manual", method: this.methodFor(s).id, startedAt: Date.now(), ...(queued ? { queued: true } : {}) };
    this.emit({ t: "session", session: { ...s.meta } });
    try {
      // The summary is a request to the connection's server like a turn: it takes a run slot.
      await this.takeSlot(s, ctl.signal);
      if (ctl.signal.aborted || this.closed) throw new DaemonError("aborted");
      if (s.meta.compacting?.queued && !s.deleted) {
        s.meta.compacting = { trigger: "manual", method: s.meta.compacting.method, startedAt: Date.now() };
        this.emit({ t: "session", session: { ...s.meta } });
      }
      if (s.deleted || s.deleting) throw new DaemonError("unknown_session", { id });
      if (this.opts.prepareRun) {
        const { model, apiKey, run } = await this.opts.prepareRun(s.meta.model.connectionId, s.meta.model.modelId, runConstraints(s.meta));
        if (ctl.signal.aborted || this.closed) throw new DaemonError("aborted");
        s.agent.state.model = model;
        s.apiKey = apiKey;
        this.applyRunSettings(s, run);
      }
      // Rejects the waiters itself when it fails.
      await this.compactSession(s, s.agent.state.messages, "manual", ctl.signal);
    } catch (err) {
      for (const w of s.compactWaiters.splice(0)) w.reject(err);
    } finally {
      this.compacting.delete(id);
      if (s.compactAbort === ctl) s.compactAbort = undefined;
      // Stopped or failed before the compaction itself began (it clears its own state).
      if (s.meta.compacting && !s.deleted) {
        delete s.meta.compacting;
        this.emit({ t: "session", session: { ...s.meta } });
      }
    }
  }

  /** Waits for a run slot of the session's connection and holds it (`compacting`) until released. */
  private takeSlot(s: LiveSession, signal: AbortSignal): Promise<void> {
    const id = s.meta.id;
    const conn = s.meta.model.connectionId;
    if (this.runningOn(conn) < this.limitOf(conn)) {
      this.compacting.add(id);
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      const leave = (acquired: boolean) => {
        signal.removeEventListener("abort", onAbort);
        const i = this.slotWaiters.indexOf(waiter);
        if (i >= 0) this.slotWaiters.splice(i, 1);
        if (acquired) this.compacting.add(id);
        resolve();
      };
      const waiter = { s, resolve: () => leave(true) };
      const onAbort = () => leave(false);
      signal.addEventListener("abort", onAbort, { once: true });
      this.slotWaiters.push(waiter);
    });
  }

  /**
   * pi's `transformContext`: what the model gets of `messages` (the loop's copy of the transcript). Before
   * that a compaction runs when `compact` asked for one or the fill reached the threshold. A failed
   * compaction leaves the context as it was; the turn goes on.
   */
  private async contextFor(s: LiveSession, messages: AgentMessage[], signal?: AbortSignal): Promise<AgentMessage[]> {
    if (!s.deleted && !this.closed && !signal?.aborted) {
      // Groups on demand (TOOL-173): the window is measured with the prompt this context gets (a `tools_enable` result
      // made in the last step carries the rules the prompt had until now), not the one composed while it ran.
      if (this.opts.toolGroups) {
        const prompt = this.promptOf(s, this.viewOf(s, messages));
        if (prompt !== undefined) s.agent.state.systemPrompt = prompt;
      }
      // The first request after a change of the model (POLISH-085): a history over the new window is compacted
      // as after an overflow, whatever the threshold says.
      const overSwitch = s.fitAfterSwitch === true && this.overWindow(s, messages);
      s.fitAfterSwitch = false;
      const trigger: CompactionTrigger | null =
        s.compactWaiters.length > 0 ? "manual" : overSwitch ? "overflow" : this.autoDue(s, messages) ? "auto" : null;
      if (trigger) {
        const ok = await this.compactSession(s, messages, trigger, signal);
        // A failed one after a change of the model counts as an automatic one: not again before every request.
        if (!ok && trigger !== "manual") {
          const e = s.lastCompactError;
          const retry = e?.code === "nothing_to_compact" || (e?.code === "compaction_failed" && e.params?.reason === "no_gain");
          s.autoCompactFailed = { run: s.runSeq, at: messages.length, retry };
        }
      }
      // What a compaction could not make small enough: the latest step's results (COMPACT-063).
      s.overWindow = this.fitStep(s, messages, false) === "over";
      // Groups on demand (TOOL-173): a compaction or a cut that shortened a `tools_enable` result puts its rules back in
      // the prompt; the step is fitted again with that prompt (once: a second change is caught by an overflow).
      if (this.opts.toolGroups) {
        const prompt = this.promptOf(s, this.viewOf(s, messages));
        if (prompt !== undefined && prompt !== s.agent.state.systemPrompt) {
          s.agent.state.systemPrompt = prompt;
          s.overWindow = this.fitStep(s, messages, false) === "over";
        }
      }
    }
    return this.modelFacing(s, this.viewOf(s, messages));
  }

  /**
   * What the model reads of `view`: other connections' replies marked (`foreignMarked`), and for a model without vision
   * (POLISH-176) a line in place of each picture the user sent. At every request, the first and an overflow retry, so the
   * pictures go as pictures after a change to a model that sees them.
   */
  private modelFacing(s: LiveSession, view: AgentMessage[]): AgentMessage[] {
    const marked = this.foreignMarked(s, view);
    return s.agent.state.model.input.includes("image") ? marked : withoutUserImages(marked);
  }

  /**
   * The replies another connection made (POLISH-085) go to the model as another model's, also when both
   * connections give the same provider, API and model id (two OpenAI connections with other keys): pi-ai then
   * sends their reasoning as text, without the signatures and encrypted content the other server made.
   */
  private foreignMarked(s: LiveSession, view: AgentMessage[]): AgentMessage[] {
    if (s.modelChanges.length === 0) return view;
    const model = s.agent.state.model;
    const current = s.meta.model.connectionId;
    let index: Map<AgentMessage, number> | undefined;
    return view.map((m) => {
      if (m.role !== "assistant") return m;
      const a = m as AssistantMessage;
      if (a.provider !== model.provider || a.api !== model.api || a.model !== model.id) return m;
      index ??= new Map(s.agent.state.messages.map((x, i) => [x, i]));
      const at = index.get(m);
      // Not in the transcript yet: a reply of this turn, made on this connection.
      if (at === undefined) return m;
      const made = connectionAt(s.modelChanges, at);
      return made === current ? m : { ...a, provider: `${a.provider}@${made}` };
    });
  }

  /**
   * What the model gets of `messages`: the latest compaction's view, with the tool results the session cut
   * (COMPACT-063) in their cut version.
   */
  private viewOf(s: LiveSession, messages: readonly AgentMessage[]): AgentMessage[] {
    const view = modelView(messages, latestView(s.compactions));
    if (s.truncations.length === 0) return view;
    const swap = this.cutsOf(s, messages);
    return swap.size === 0 ? view : view.map((m) => swap.get(m) ?? m);
  }

  /** The cut version of each cut tool result of `messages`, by the transcript's own message. */
  private cutsOf(s: LiveSession, messages: readonly AgentMessage[]): Map<AgentMessage, AgentMessage> {
    const swap = new Map<AgentMessage, AgentMessage>();
    for (const rec of s.truncations) {
      const m = messages[rec.index];
      if (!m || m.role !== "toolResult" || m.toolCallId !== rec.toolCallId) continue;
      let cut = s.cuts.get(m);
      if (cut?.rec !== rec) {
        cut = { rec, message: applyCut(m, rec, callArgs(messages, rec.index, rec.toolCallId)) };
        s.cuts.set(m, cut);
      }
      swap.set(m, cut.message);
    }
    return swap;
  }

  /**
   * The reply length the session's requests ask for (POLISH-243): the profile's, else pi's default (the model's ceiling,
   * at most `PI_MAX_TOKENS_CAP`). Undefined when the model names none, or pi changes it for reasoning.
   */
  private replyLimit(s: LiveSession): number | undefined {
    const model = s.agent.state.model;
    // With reasoning on, pi's Anthropic and Bedrock requests add the thinking budget to the reply length (codex round
    // 1): the limit the request asked for is not known here. A model with adaptive thinking gets the reply length as it is
    // (REL-242).
    if (s.run?.reasoning && (model.api === "anthropic-messages" || model.api === "bedrock-converse-stream") && !adaptiveThinking(model)) return undefined;
    if (s.run?.maxTokens !== undefined) return s.run.maxTokens;
    return model.maxTokens > 0 ? Math.min(model.maxTokens, PI_MAX_TOKENS_CAP) : undefined;
  }

  /** Tokens kept free for the model's reply when results are cut to the window (COMPACT-063). */
  private replyReserve(s: LiveSession, window: number): number {
    const model = s.agent.state.model;
    const reply = s.run?.maxTokens ?? (model.maxTokens > 0 ? model.maxTokens : 4096);
    // The reply length the request asks for, at most a quarter of the window (astra round 1).
    return Math.min(Math.floor(window / 4), Math.max(1024, reply));
  }

  /**
   * When the next request is over the window less the reply's room, cuts the largest tool results of the
   * latest step (COMPACT-063) so that it fits: the model gets the head and the tail of each with a note.
   * `overflow`: the server refused the request as too long (or cut it), so it is over the window whatever the
   * estimate says. A result is only ever cut further, never put back. Returns `cut` when something new was
   * cut, `over` when the request is still over the window with the step cut as far as it goes, else `none`.
   */
  private fitStep(s: LiveSession, messages: readonly AgentMessage[], overflow: boolean): "none" | "cut" | "over" {
    if (this.opts.fitResults === false) return "none";
    const window = s.agent.state.model.contextWindow;
    if (!window || window <= 0) return "none";
    const step = latestStep(messages);
    if (step.length === 0) return "none";
    const { view, fill } = this.fillOf(s, messages);
    const limit = window - this.replyReserve(s, window);
    const tokens = overflow ? Math.max(fill.tokens, window + 1) : fill.tokens;
    if (tokens <= limit) return "none";
    // Estimates on the safe side: never below the estimate itself.
    const scale = Math.max(1, fill.scale);
    const inView = new Set(view);
    const swap = this.cutsOf(s, messages);
    // Results the model gets at all (a compaction may have replaced one) and what they take now.
    const items = step
      .map((index) => ({ index, m: messages[index] as ToolResultMessage }))
      .filter(({ m }) => inView.has(swap.get(m) ?? m));
    if (items.length === 0) return "none";
    const now = items.reduce((n, { m }) => n + scale * estimateMessage(swap.get(m) ?? m), 0);
    const budget = limit - (tokens - now);
    const budgets = shareBudget(
      items.map(({ m }) => scale * estimateMessage(m)),
      budget,
    );
    const at = Date.now();
    const changed: TruncationRecord[] = [];
    items.forEach(({ index, m }, k) => {
      const b = budgets[k];
      if (b === undefined) return;
      const planned = planCut(m, index, b, scale, window, at);
      if (!planned) return;
      const prev = s.truncations.find((r) => r.index === index);
      // Only further, in every part: what a cut in place left out never comes back.
      const rec = prev ? tighterCut(m, prev, planned) : planned;
      if (!rec) return;
      s.truncations = [...s.truncations.filter((r) => r !== prev), rec].sort((a, b) => a.index - b.index);
      changed.push(rec);
    });
    // Even the notes do not fit (a large batch, or the rest of the request takes the window): not sent.
    const after = this.fillOf(s, messages).fill.tokens;
    if (changed.length === 0) return after > window ? "over" : "none";
    for (const rec of changed) {
      let resultIndex = 0;
      for (let i = 0; i < rec.index; i++) if (messages[i]!.role === "toolResult") resultIndex++;
      this.emit({ t: "toolResultTruncated", id: s.meta.id, toolCallId: rec.toolCallId, resultIndex, truncation: truncationInfo(rec) });
    }
    this.measureContext(s);
    void this.persist(s);
    return after > window ? "over" : "cut";
  }

  /** Whether the next request (its reply's room included) does not fit the model's window. */
  private overWindow(s: LiveSession, messages: readonly AgentMessage[]): boolean {
    const window = s.agent.state.model.contextWindow;
    if (!window || window <= 0) return false;
    return this.fillOf(s, messages).fill.tokens > window - this.replyReserve(s, window);
  }

  /** Whether the context of the next request reached the threshold. */
  private autoDue(s: LiveSession, messages: readonly AgentMessage[]): boolean {
    const window = s.agent.state.model.contextWindow;
    if (!window || window <= 0) return false;
    // It failed in this turn already: not again before every request.
    const failed = s.autoCompactFailed;
    if (failed?.run === s.runSeq && (!failed.retry || failed.at === messages.length)) return false;
    // Nothing new since the last compaction: it did what it could.
    if (s.compactions.at(-1)?.at === messages.length) return false;
    // Also when the latest step's results and the reply's room would not fit (the reserve may be more than the
    // 20% the threshold leaves): a compaction is tried before those results are cut (COMPACT-063). Without
    // results to cut the threshold alone decides.
    return this.fillOf(s, messages).fill.tokens >= this.autoLevel(s, messages, window);
  }

  /**
   * Fill at which the automatic compaction runs before the next request: the threshold, or less when the latest
   * step's results and the reply's room would not fit (COMPACT-063).
   */
  private autoLevel(s: LiveSession, messages: readonly AgentMessage[], window: number): number {
    const noCut = this.opts.fitResults === false || latestStep(messages).length === 0;
    return Math.min((window * this.threshold()) / 100, noCut ? Infinity : window - this.replyReserve(s, window));
  }

  /**
   * Measures how full the session's context is (PANEL-090) into `meta.context`; `emit`: clients hear a change
   * (`contextUsage`). Of the transcript as it stands, as the next request would carry it.
   */
  private measureContext(s: LiveSession, emit = true): void {
    if (s.deleted) return;
    const next = this.contextOf(s);
    if (sameContextUsage(s.meta.context, next)) return;
    s.meta.context = next;
    if (emit) this.emit({ t: "contextUsage", id: s.meta.id, context: next });
  }

  private contextOf(s: LiveSession): ContextUsage {
    const messages = s.agent.state.messages;
    const { measured: view, fill } = this.fillOf(s, messages);
    const mcp = new Set<unknown>([...(s.mcp?.tools ?? []), ...(s.mcp?.direct?.values() ?? [])]);
    const code = !!s.mcp?.code;
    // Code Mode: `script` comes with the MCP tools (MCP-050), it is how the model calls them.
    const isMcp = (t: { name: string }) => mcp.has(t) || (code && t.name === "script");
    const tools = s.agent.state.tools;
    const window = s.agent.state.model.contextWindow > 0 ? s.agent.state.model.contextWindow : DEFAULT_CONTEXT_WINDOW;
    return contextUsage({
      autoCompactAt: this.autoLevel(s, messages, window),
      view,
      systemPrompt: s.agent.state.systemPrompt,
      tools: tools.filter((t) => !isMcp(t)),
      mcpTools: tools.filter(isMcp),
      tokens: fill.tokens,
      window,
      threshold: this.threshold(),
      ...(s.memory ? { memory: s.memory } : {}),
      ...(this.groupUsage(s) ?? {}),
    });
  }

  /** The groups that are on with their tools and rules in tokens (TOOL-173); undefined when none is. */
  private groupUsage(s: LiveSession): { groups: ToolGroupUsage[] } | undefined {
    if (!this.opts.toolGroups) return undefined;
    const available = this.availableGroups(s);
    const on = (s.meta.toolGroups ?? []).filter((g) => available.includes(g));
    if (on.length === 0) return undefined;
    const ctx = this.promptContext(s);
    const tools = s.agent.state.tools;
    return { groups: on.map((g) => ({ name: g, tokens: estimateOverhead(renderGroupDoc(g, ctx), tools.filter((t) => groupOfTool(t.name) === g)) })) };
  }

  /**
   * A scan of connection `connectionId` may have found its models' windows (PANEL-090, codex round 1): the
   * sessions on it that are not in a turn get their model built again (a turn's own comes from `prepareRun`)
   * and their context measured with it.
   */
  refreshModelWindows(connectionId: string): void {
    for (const s of this.sessions.values()) if (s.meta.model.connectionId === connectionId) this.refreshModelWindow(s);
  }

  /** The session's model built again when its window changed (a scan or a profile); not during a turn. */
  private refreshModelWindow(s: LiveSession): void {
    if (s.deleted || this.turnUnderWay(s)) return;
    const model = this.modelFactory(s.meta.model.modelId, s.meta.model.connectionId);
    if (model.contextWindow === s.agent.state.model.contextWindow) return;
    s.agent.state.model = model;
    this.measureContext(s);
    // A profile or a scan made the window too small for the role (ROLE-186).
    this.fitRoleToModel(s);
  }

  /** Measures every session again (the threshold of the automatic compaction changed). */
  remeasureContext(): void {
    for (const s of this.sessions.values()) this.measureContext(s);
  }

  /**
   * The model's view of `messages` and how full a request with it is. The fill counts what the model gets (REL-193):
   * for a model without vision the line in place of each picture the user sent, not the picture (`modelFacing`); the
   * view keeps the pictures, for a later model that sees them. `measured` is the view as counted.
   */
  private fillOf(s: LiveSession, messages: readonly AgentMessage[]): { view: AgentMessage[]; measured: AgentMessage[]; fill: Fill; overhead: number } {
    const latest = latestView(s.compactions);
    const view = this.viewOf(s, messages);
    const model = s.agent.state.model;
    const measured = model.input.includes("image") ? view : withoutUserImages(view);
    // Pictures the model gets as lines (REL-193, codex round 1): a count made with them as pictures (a compaction's own,
    // a reply of another model) is too large; only this model's replies after the last other one's count.
    const lines = measured.some((m, i) => m !== view[i]);
    const overhead = estimateOverhead(s.agent.state.systemPrompt, s.agent.state.tools);
    const usable = latest !== undefined && latest.at <= messages.length;
    const tail = usable ? messages.length - latest.at : 0;
    // Replies made before the latest compaction counted a larger context.
    let trustFrom = usable ? view.length - tail : 0;
    if (lines) {
      // Another model, or the same one on another connection (which may see pictures: codex round 2), as `foreignMarked`.
      const current = s.meta.model.connectionId;
      let index: Map<AgentMessage, number> | undefined;
      const other = measured.findLastIndex((m) => {
        if (m.role !== "assistant") return false;
        const a = m as AssistantMessage;
        if (a.model !== model.id || a.provider !== model.provider) return true;
        if (s.modelChanges.length === 0) return false;
        index ??= new Map(messages.map((x, i) => [x, i]));
        const at = index.get(m);
        return at !== undefined && connectionAt(s.modelChanges, at) !== current;
      });
      trustFrom = Math.max(trustFrom, other + 1);
    }
    // The compaction's own count of its view holds until a result of that view is cut later (COMPACT-063, astra
    // round 2): then it counts the uncut result, and the estimate of the view as it is now is what holds.
    const stale = usable && s.truncations.some((r) => r.index < latest.at && r.timestamp >= latest.timestamp);
    const fill = measureFill(measured, overhead, trustFrom, usable && !stale && !lines ? { tokensAfter: latest.tokensAfter, tail } : undefined);
    return { view, measured, fill, overhead };
  }

  /**
   * One compaction of `messages` (the transcript or the loop's copy of it): the method makes the new view,
   * the record keeps it, clients hear the start and the end. Resolves whether it worked; a failure leaves
   * the context as it was and rejects the `compact` commands of a `manual` one.
   */
  private async compactSession(s: LiveSession, messages: readonly AgentMessage[], trigger: CompactionTrigger, signal?: AbortSignal): Promise<boolean> {
    const id = s.meta.id;
    const method = this.methodFor(s);
    const window = s.agent.state.model.contextWindow > 0 ? s.agent.state.model.contextWindow : DEFAULT_CONTEXT_WINDOW;
    const latest = latestView(s.compactions);
    const { view, fill, overhead } = this.fillOf(s, messages);
    const at = messages.length;
    // A manual one that got its slot runs from then (POLISH-069): the timer does not start again.
    const prev = s.meta.compacting;
    const startedAt = prev && !prev.queued && prev.trigger === trigger ? prev.startedAt : Date.now();
    s.meta.compacting = { trigger, method: method.id, startedAt };
    // Not activity: `updatedAt` stays, so the sidebar order does not jump.
    this.emit({ t: "session", session: { ...s.meta } });
    this.emit({ t: "compactionStart", id, trigger, method: method.id, tokensBefore: fill.tokens, window });
    // A method that gave up its own way and went on with another (Jev to the summary): why, for the end.
    let fallback: CompactionFallback | undefined;
    let used = method.id;
    // Every reply of the session's model it asked for: counted even when the result is not used.
    let spent: TokenUsage | undefined;
    const guard = () => {
      if (s.meta.scratch) ensureScratchFolder(s.meta.cwd);
    };
    try {
      guard();
      const result = await method.compact({
        messages: view,
        window,
        tokens: fill.tokens,
        estimate: (list) => Math.round(fill.scale * estimateMessages(list)),
        ...(signal ? { signal } : {}),
        // A session without a folder sends its history (to its model, to Jev) only from its own folder (POLISH-084).
        beforeRequest: guard,
        complete: async (context, o) => {
          guard();
          const reply = await this.complete(s, context, o);
          if (reply.usage) spent = addUsage(spent ?? zeroUsage(), usageOfCounts(reply.usage));
          return reply;
        },
        onFallback: (f, next) => {
          if (signal?.aborted || this.closed || s.deleted) return;
          fallback = f;
          used = next;
          if (s.meta.compacting) s.meta.compacting = { ...s.meta.compacting, method: next, fallback: f };
          this.emit({ t: "session", session: { ...s.meta } });
        },
      });
      if (signal?.aborted || this.closed) throw new DaemonError("aborted");
      if (s.deleted) throw new DaemonError("unknown_session", { id });
      used = result.method ?? used;
      fallback = result.fallback ?? fallback;
      if (!pairsIntact(view, result.messages)) throw new DaemonError("compaction_failed", { method: used, reason: "invalid_view" });
      // A view that is not smaller (a summary longer than the little it replaced) is not used.
      if (estimateMessages(result.messages) >= estimateMessages(view)) throw new DaemonError("compaction_failed", { method: used, reason: "no_gain" });
      // The key out of the summary everywhere it goes: the record's text and the model's view, which is saved
      // and may go to OpenRouter later (COMPACT-062).
      const key = this.keyOf(s);
      // Cut tool results stay references into the transcript: the cut is applied again when the view is read.
      const originals = new Map([...this.cutsOf(s, messages)].map(([m, cut]) => [cut, m]));
      const own = originals.size > 0 ? result.messages.map((m) => originals.get(m) ?? m) : result.messages;
      const safe = key ? own.map((m) => redactSummary(m, key)) : own;
      const items = encodeView(safe, messages, latest);
      const kept = keptCount(items);
      const record: CompactionRecord = {
        id: randomUUID(),
        method: used,
        trigger,
        at,
        tokensBefore: fill.tokens,
        // In the units of `tokensBefore` (codex round 2): the lines a model without vision gets for kept pictures.
        tokensAfter: Math.round(fill.scale * (overhead + estimateMessages(s.agent.state.model.input.includes("image") ? result.messages : withoutUserImages(result.messages)))),
        window,
        kept,
        summarized: Math.max(0, at - kept),
        timestamp: Date.now(),
        view: items,
      };
      if (result.summary !== undefined) record.summary = redactText(result.summary, key);
      if (result.usage) record.usage = result.usage;
      if (result.jev) record.jev = result.jev;
      if (fallback) record.fallback = fallback;
      // Only the latest view is used: older records stay as history.
      for (const r of s.compactions) delete r.view;
      s.compactions.push(record);
      // A compaction that removed the web results (and the marked messages) of the context cleans it (WEB-137).
      this.retaint(s);
      if (result.usage) s.meta.usage = addUsage(s.meta.usage ?? zeroUsage(), usageOfCounts(result.usage));
      delete s.meta.compacting;
      this.measureContext(s);
      this.emit({ t: "session", session: { ...s.meta } });
      const info = compactionInfo(record);
      this.emit({ t: "compactionEnd", id, trigger, method: method.id, compaction: info, ...(fallback ? { fallback } : {}) });
      this.emit({ t: "message", id, message: compactionMessage(record) });
      // `compact` is answered once the record is on disk: a failed save holds until a restart only.
      const saveError = await this.persist(s);
      for (const w of s.compactWaiters.splice(0)) {
        if (saveError === null) w.resolve(info);
        else w.reject(new DaemonError("save_failed", { id }, saveError));
      }
      return true;
    } catch (err) {
      const e: UserError = signal?.aborted || this.closed ? { code: "aborted" } : compactionError(err, used, this.keyOf(s));
      s.lastCompactError = e;
      delete s.meta.compacting;
      // The requests it made still cost tokens (COMPACT-062).
      if (spent && !s.deleted) this.addDiscardedUsage(s, spent);
      if (!s.deleted) {
        this.emit({ t: "session", session: { ...s.meta } });
        this.emit({ t: "compactionEnd", id, trigger, method: method.id, error: e, ...(fallback ? { fallback } : {}) });
      }
      if (trigger === "manual") {
        for (const w of s.compactWaiters.splice(0)) w.reject(new DaemonError(e.code, e.params, e.detail));
      }
      return false;
    }
  }

  /** Adds tokens of a request whose result went nowhere to the session's count, and saves them. */
  private addDiscardedUsage(s: LiveSession, u: TokenUsage): void {
    if (u.input + u.output + u.cacheRead + u.cacheWrite + u.totalTokens <= 0) return;
    s.discardedUsage = addUsage(s.discardedUsage ?? zeroUsage(), u);
    s.meta.usage = addUsage(s.meta.usage ?? zeroUsage(), u);
    void this.persist(s);
  }

  /** The key a request of the session goes with, for redaction: none for the local placeholder. */
  private keyOf(s: LiveSession): string | undefined {
    const key = s.apiKey ?? this.opts.apiKey;
    return key && key !== "local" ? key : undefined;
  }

  /** A request of a compaction method to the session's model, with the run's key and settings. */
  private async complete(s: LiveSession, context: Context, opts: { maxTokens: number; signal?: AbortSignal }): Promise<AssistantMessage> {
    const stream = this.opts.streamFn ?? streamSimple;
    const model = s.agent.state.model;
    const run = s.run;
    // Within the profile's reply length and the model's own ceiling (a cloud model may allow less than asked).
    let maxTokens = run?.maxTokens !== undefined ? Math.min(run.maxTokens, opts.maxTokens) : opts.maxTokens;
    if (model.maxTokens > 0) maxTokens = Math.min(maxTokens, model.maxTokens);
    const request: SimpleStreamOptions = {
      apiKey: s.apiKey ?? this.opts.apiKey ?? "local",
      maxTokens,
      cacheRetention: "none",
      ...(opts.signal ? { signal: opts.signal } : {}),
      ...(run?.temperature !== undefined ? { temperature: run.temperature } : {}),
    };
    withRepeatPenalty(request, model, run?.repeatPenalty);
    return await (await stream(model, stableContext(model, context), request)).result();
  }

  /**
   * The model's reply stream, but a reply that fails at once because the request is longer than the server's
   * window is not passed on: the context is compacted and the request repeated once (M6). Otherwise every
   * event goes through as it came.
   */
  private retryOnOverflow(
    s: LiveSession,
    first: AssistantMessageEventStream | Promise<AssistantMessageEventStream>,
    model: Model<any>,
    context: Context,
    request: SimpleStreamOptions,
  ): AssistantMessageEventStream {
    const out = createAssistantMessageEventStream();
    const stream = this.opts.streamFn ?? streamSimple;
    void (async () => {
      // `start` is held back until the reply shows it is not an overflow: pi adds the reply on `start`.
      const held: AssistantMessageEvent[] = [];
      let passing = false;
      /** pi reads the stream's result after it ends: one that ended without `done` or `error` passes its result on. */
      let ended = false;
      const pipe = async (source: AssistantMessageEventStream): Promise<void> => {
        for await (const e of source) {
          if (e.type === "done" || e.type === "error") ended = true;
          // Cut to the window again after the compaction: an overflow, not an empty success (COMPACT-062).
          out.push(silentOverflow(e, model.contextWindow) ? overflowError(e as Extract<AssistantMessageEvent, { type: "done" }>, model.contextWindow) : e);
        }
        if (!ended) {
          ended = true;
          out.end(await source.result());
        }
      };
      try {
        const src = await first;
        for await (const e of src) {
          if (e.type === "done" || e.type === "error") ended = true;
          if (passing) {
            out.push(e);
            continue;
          }
          // Events with no output yet (an empty text block some servers open) are held too: a cut reply may
          // still follow them (astra round 2).
          if (noOutput(e)) {
            held.push(e);
            continue;
          }
          // An error that says so, or (COMPACT-062) a reply the server cut to its window: stopped at `length`
          // with no output and the window full. Nothing of it went out yet (no content before it).
          const silent = silentOverflow(e, model.contextWindow);
          const overflow = (e.type === "error" && e.reason === "error" && isContextOverflow(e.error, model.contextWindow)) || silent;
          if (overflow && !request.signal?.aborted && !s.deleted && !this.closed) {
            // The loop's context is the transcript as it is now (the failed reply never entered it).
            const messages = s.agent.state.messages;
            const compacted = await this.compactSession(s, messages, "overflow", request.signal);
            // What the compaction could not make small enough: the latest step's results (COMPACT-063). The
            // server refused the view before the compaction: a new view is measured as it is (astra round 1).
            // A session without a folder whose folder was replaced meanwhile: the turn ends with that, not with the
            // overflow (POLISH-084, codex round 2), and nothing more goes out.
            if (s.meta.scratch && !request.signal?.aborted && !s.deleted && !this.closed) {
              try {
                ensureScratchFolder(s.meta.cwd);
              } catch (err) {
                await pipe(failedReply(model, encodeUserError(err)));
                return;
              }
            }
            const fit = request.signal?.aborted || s.deleted || this.closed ? "none" : this.fitStep(s, messages, !compacted);
            if ((compacted || fit === "cut") && fit !== "over") {
              // The replaced reply's request was counted by the server: the session counts it too.
              const replaced = e.type === "done" ? e.message : e.type === "error" ? e.error : undefined;
              if (replaced?.usage) this.addDiscardedUsage(s, usageOfCounts(replaced.usage));
              const view = this.viewOf(s, messages);
              const again: Context = { ...context, messages: this.modelFacing(s, view).filter(isLlmMessage) };
              ended = false;
              // The reply comes from this request (POLISH-083): its wait is timed from here, not from the
              // refused one before the compaction (the turn's duration still holds both).
              s.request = { sentAt: Date.now() };
              // The repeated request of a session without a folder: its folder checked again (POLISH-084).
              let scratchError: string | undefined;
              if (s.meta.scratch) {
                try {
                  ensureScratchFolder(s.meta.cwd);
                } catch (err) {
                  scratchError = encodeUserError(err);
                }
              }
              // Groups on demand (TOOL-173): the prompt made for the compacted view (rules whose result it dropped).
              if (this.opts.toolGroups) this.syncRequest(s, again);
              await pipe(scratchError !== undefined ? failedReply(model, scratchError) : await stream(model, stableContext(model, again), request));
              return;
            }
          }
          passing = true;
          for (const h of held.splice(0)) out.push(h);
          // Not recovered (stopped, or the compaction failed): a cut reply ends the turn as an overflow.
          out.push(silent ? overflowError(e as Extract<AssistantMessageEvent, { type: "done" }>, model.contextWindow) : e);
        }
        for (const h of held.splice(0)) out.push(h);
        if (!ended) {
          ended = true;
          out.end(await src.result());
        }
      } catch (err) {
        // A stream function must not throw; if it does, the turn ends with its error like any failed reply.
        const message: AssistantMessage = {
          role: "assistant",
          content: [],
          api: model.api,
          provider: model.provider,
          model: model.id,
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: request.signal?.aborted ? "aborted" : "error",
          errorMessage: err instanceof Error ? err.message : String(err),
          timestamp: Date.now(),
        };
        out.push({ type: "error", reason: message.stopReason as "error" | "aborted", error: message });
      } finally {
        out.end();
      }
    })();
    return out;
  }

  // ---- internals ----

  /** Builds the pi agent of a session and registers it. */
  private attach(
    meta: SessionMeta,
    messages: AgentMessage[],
    compactions: CompactionRecord[] = [],
    discardedUsage?: TokenUsage,
    truncations: TruncationRecord[] = [],
    modelChanges: ModelChangeRecord[] = [],
    roleChanges: RoleChangeRecord[] = [],
    sub?: SubagentLink,
  ): LiveSession {
    const apiKey = this.opts.apiKey ?? "local";
    const prompt = this.opts.systemPrompt;
    const isChip = meta.parentId !== null;
    // A subagent (CHIP-217) has neither chip nor subagent tools, asks nobody, and has none of the tools that show in the
    // window of its own session (it has none): chapters, the plan, proposals, the dev server, the browser, the canvas.
    const isSub = sub !== undefined;
    // The session's token count is its replies' (restored ones included): never taken from a saved record.
    // Its compactions' summaries count too (M6).
    meta.usage = compactions.reduce((sum, r) => (r.usage ? addUsage(sum, usageOfCounts(r.usage)) : sum), sumUsage(messages));
    if (discardedUsage) meta.usage = addUsage(meta.usage, discardedUsage);
    // The file tools ask whether `edit` is there now (the edit mode changes per run): set once the session is made.
    // A chat (POLISH-222) has them with full paths only, `bash` in the user's home folder.
    let live: LiveSession | undefined;
    const canEdit = () => live?.editMode !== "write";
    const tools = this.toolsFactory({ ...(meta.chat ? { cwd: this.home, fullPaths: true } : { cwd: meta.cwd }), canEdit, keepJob: (job) => this.devServers.keepJob(meta.id, job) });
    // One level of nesting: chips never get the chip tools. A session without a folder has no repository for them.
    if (!isChip && !isSub && !folderless(meta) && this.opts.taskTools !== false) tools.push(...createTaskTools(this, meta.id));
    // Background subagents (CHIP-217): where chips are; a subagent's own result comes back to this session.
    if (!isChip && !isSub && !folderless(meta) && (this.opts.subagentTools ?? this.opts.taskTools) !== false) tools.push(...createSubagentTools(this, meta.id));
    // A root session asks the user (CHAT-097); a chip asks its parent (TALK-121), and the user can answer that too.
    if (this.opts.questionTool !== false && !isSub) tools.push(isChip ? createAskParentTool(this, meta.id) : createAskTool(this, meta.id));
    // A chip leaves its parent progress notes (TALK-122); they wait for the parent's next turn.
    if (isChip) tools.push(createNotifyParentTool(this, meta.id));
    // Chapters are for the user's «Среда» of a root session; a chip's panel is its «Чип» tab (PANEL-092).
    if (!isChip && !isSub && this.opts.chapterTool !== false) tools.push(createChapterTool(this, meta.id));
    // Chips keep a plan too: it shows in their own transcript (CHAT-098).
    if (this.opts.planTool !== false && !isSub) tools.push(createPlanTool(this, meta.id));
    // A proposal becomes a chip: none in a chip (one level of nesting) or a session without a folder (CHAT-099).
    if (!isChip && !isSub && !folderless(meta) && this.opts.chipProposalTool !== false) tools.push(createProposeChipTool(this, meta.id));
    // Every session ends its turns with a summary, chips too: it shows in their own transcript (CHAT-100). A subagent's
    // reply is its report.
    if (this.opts.turnSummaryTool !== false && !isSub) tools.push(createTurnSummaryTool());
    // Memory (MEM-128): in every session, chips and chats included.
    // A session in a project may replace its own line of `projects.md` (MEM-129); chips share their parent's project.
    if (this.opts.memory) tools.push(...createMemoryTools(this.opts.memory, meta.chat || meta.scratch ? undefined : meta.repoRoot || undefined));
    // Drawing knowledge (DES-142): in every session, chats and chips included.
    if (this.opts.drawingTools !== false) {
      tools.push(...createDrawingTools());
      // A chat has no folder and no `write`: it saves drawings into its own drawings folder.
      if (meta.chat) tools.push(createDesignWriteTool({ dir: chatDesignsDir(this.designsDir, meta.id), afterWrite: this.opts.htmlAfterWrite ?? lintDesignWrite }));
      // Point edits of a drawing (CNV-170): a chat's in its drawings folder, any other session's in its working folder.
      tools.push(
        ...createDesignEditTools({
          root: () => this.designRootOf(meta),
          strictRoot: strictDesignRoot(meta),
          chat: meta.chat === true,
          afterWrite: this.opts.htmlAfterWrite ?? (meta.chat ? lintDesignWrite : lintDesignEdit),
          ...(meta.chat ? { maxBytes: MAX_DESIGN_BYTES } : {}),
        }),
      );
      // Every session shows its drawings in the clients' preview (DES-144); a chat's root is the folder above.
      tools.push(createDesignShowTool(this, meta.id));
    }
    // The canvas (CNV-171): in every session, its canvas files in the same root as its drawings.
    if (this.opts.canvasTools === true && !isSub) tools.push(...createCanvasTools(this, meta.id));
    // The project's dev server in the background (BRW-155): a chat has no folder to run it in.
    if (!meta.chat && !isSub && this.opts.devServerTool !== false) tools.push(createDevServerTool(this.devServers, meta.id, meta.cwd, { browser: this.opts.browserTools === true }));
    // The window's built-in browser (BRW-157): in every session, chats and chips included.
    if (this.opts.browserTools === true && !isSub) tools.push(...createBrowserTools(this, meta.id));
    // Pictures on the user's local image servers (IMG-202): in every session, chats and chips included.
    if (this.opts.imageTools === true) tools.push(...createImageGenTools(this, meta.id, this.opts.imageGen));
    // Past chats (MEM-129): only a chat searches them, never the current one.
    const chatIndex = this.opts.chatIndex;
    if (meta.chat && chatIndex) {
      const host = { chatIndex, chatOf: (id: string) => this.chatOf(id) };
      tools.push(createChatsSearchTool(host, meta.id), createChatReadTool(host, meta.id));
    }
    // Web (WEB-135): in every session, chats and chips included, while the settings say so.
    const webTools = this.opts.web ? createWebTools(this, meta.id) : [];
    const webOn = this.webToolsOn();
    const model = this.modelFactory(meta.model.modelId, meta.model.connectionId);
    // While records come back the other chats are not all there: `restore` takes a chat's digest at its end.
    const memory = this.restoring && meta.chat ? undefined : this.memoryDigest(meta, model.contextWindow);
    const stream = this.opts.streamFn ?? streamSimple;
    const agent = new QueuedAgent({
      initialState: {
        systemPrompt:
          typeof prompt === "function"
            ? prompt({ cwd: meta.cwd, isChip, ...(isSub ? { subagent: true } : {}), editMode: "edit", ...placeOf(meta), ...(meta.chat ? { home: this.home } : {}), ...roleOfPrompt(meta), ...(memory !== undefined ? { memory } : {}), ...(meta.chat && chatIndex ? { search: true } : {}), ...(webOn ? { web: true } : {}), ...(this.opts.browserTools === true && !isSub ? { browser: true } : {}), ...(this.opts.canvasTools === true && !isSub ? { canvas: true } : {}), ...(this.opts.imageTools === true ? { imageGen: true } : {}) })
            : (prompt ?? ""),
        model,
        tools: webOn ? [...tools, ...webTools] : tools,
        messages,
      },
      // The model profile's temperature, reply length and prompt cache as of the run's start (`prepareRun`).
      // The cache key is the session's id (`sessionId` below): stable across its turns, its own per chip.
      // Without run settings the connection is not known, so no cloud cache parameters (pi's default is
      // `short`, which would reach local servers too).
      streamFn: (model, context, options) => {
        const run = this.sessions.get(meta.id)?.run;
        const extra: { temperature?: number; maxTokens?: number; cacheRetention: CacheRetention } = {
          cacheRetention: run?.cacheRetention ?? "none",
        };
        if (run?.temperature !== undefined) extra.temperature = run.temperature;
        if (run?.maxTokens !== undefined) extra.maxTokens = run.maxTokens;
        // A loop the guard stopped (MCP-056): the turn ends here, with a failed reply that says why.
        const live = this.sessions.get(meta.id);
        // Over the window even with the latest step cut (COMPACT-063): the turn ends here, nothing goes out.
        if (live?.overWindow) {
          live.overWindow = false;
          return failedReply(model, encodeUserError(new DaemonError("context_overflow")));
        }
        // Each request of the turn, follow-ups the loop takes on its own included: a session without a folder only
        // in its own folder (POLISH-078).
        if (live?.meta.scratch) {
          try {
            ensureScratchFolder(live.meta.cwd);
          } catch (err) {
            return failedReply(model, encodeUserError(err));
          }
        }
        const loop = live?.loopStop;
        if (live && loop) {
          live.loopStop = undefined;
          return failedReply(model, encodeUserError(new DaemonError("tool_loop", loopParams(loop))));
        }
        // A reply that loops (POLISH-088) is stopped by the daemon: its own signal next to the run's.
        const stopLoop = new AbortController();
        const signal = options?.signal ? AbortSignal.any([options.signal, stopLoop.signal]) : stopLoop.signal;
        const request: SimpleStreamOptions = { ...options, ...extra, signal };
        withRepeatPenalty(request, model, run?.repeatPenalty);
        // Timed from here (POLISH-083): the first output and the end come with the agent's events.
        if (live) live.request = { sentAt: Date.now() };
        if (live) {
          // Groups on demand (TOOL-173): the request has the session's tools and prompt as they are now (a group turned
          // on in the last step, rules that left the context with a compaction).
          if (this.opts.toolGroups) this.syncRequest(live, context);
          else {
            // The roles of `role_switch` follow the model's window here too (ROLE-197, codex round 2).
            if (this.roleSwitchStale(live)) {
              this.composeTools(live);
              this.syncRequest(live, context);
            }
            syncDescribed(live, context.tools);
          }
        }
        const first = stream(model, stableContext(model, context), request);
        // A server that refuses the request as too long: compact and ask once more (M6).
        // A reply that loops is cut and ends the turn (POLISH-088).
        return live ? guardTextLoop(this.retryOnOverflow(live, first, model, context, request), () => stopLoop.abort()) : first;
      },
      // What the model gets of the transcript (M6): compacted, and compacted now when it is full.
      transformContext: (messages, signal) => this.contextFor(s, messages, signal),
      // The connection's key as of the run's start (`prepareRun`), else the placeholder local servers ignore.
      getApiKey: () => this.sessions.get(meta.id)?.apiKey ?? apiKey,
      sessionId: meta.id,
      // Every tool call passes the permission check of the session's mode (SPEC 7).
      // Repeats of one call are refused before they are asked about (MCP-056).
      beforeToolCall: (ctx, signal) => this.guardLoop(s, ctx) ?? this.beforeTool(s, ctx, signal),
      afterToolCall: async ({ toolCall, result, isError }) => {
        if (toolCall.name === MCP_DESCRIBE_TOOL) {
          if (!isError) this.addDescribed(s, (result.details as { described?: unknown } | undefined)?.described);
          return undefined;
        }
        if (toolCall.name !== "script") return undefined;
        // A script may end while one of its calls waits for the user, its slot given away: the turn takes
        // a slot of its connection again before it goes on to the model.
        await this.reacquireSlot(s, s.agent.signal);
        // pi keeps no details of a tool that threw: a failed script keeps its calls in its result.
        const details = s.scripts.get(toolCall.id);
        s.scripts.delete(toolCall.id);
        return details ? { details } : undefined;
      },
      // One call at a time, whatever the mode (it may change mid-run): each call is checked after the
      // previous one ran, so a call that makes a symlink cannot slip a later read past its check.
      toolExecution: "sequential",
    });
    const s: LiveSession = {
      meta,
      agent,
      ...(sub ? { subagent: sub } : {}),
      subagentNames: new Set(),
      subagentAsks: [],
      tools,
      webTools,
      webOn,
      webSettings: this.webSettingsNow(),
      webApproved: [],
      webConsented: new Map(),
      browserPins: new Map(),
      webFound: new Set(),
      scripts: new Map(),
      described: [],
      editMode: "edit",
      pending: [],
      inAgentQueue: [],
      waitingShown: [],
      steered: new Set(),
      carried: [],
      runStart: 0,
      turnRequests: [],
      unsavedStats: new Set(),
      abortRequested: false,
      deleting: false,
      deleted: false,
      gitBusy: false,
      heldChipReports: [],
      taskNotes: [],
      // Restored messages were sent to clients by an earlier daemon; never re-emit them.
      emitted: new WeakSet(agent.state.messages),
      unsubscribe: () => {},
      runSeq: 0,
      loop: new ToolLoopGuard(),
      cutReplies: 0,
      toolProgress: new ToolProgressTracker((p) => {
        if (!s.deleted) this.emit({ t: "toolCallProgress", id: s.meta.id, ...p });
      }, this.opts.toolProgressIntervalMs, undefined, () => s.meta.chat === true),
      loopVerdicts: new WeakMap(),
      compactions,
      modelChanges,
      roleChanges,
      ...(discardedUsage ? { discardedUsage } : {}),
      truncations,
      cuts: new WeakMap(),
      compactWaiters: [],
      ...(memory !== undefined ? { memory } : {}),
    };
    live = s;
    s.unsubscribe = agent.subscribe((event) => this.onAgentEvent(s, event));
    this.sessions.set(meta.id, s);
    // Tool groups on demand (TOOL-173): the core, `tools_enable`, the groups that are on, and a prompt that lists them.
    // A role with skills (ROLE-186): `skill_read`; with tools of its own (ROLE-191): those.
    // The agent's role switch (ROLE-197): `role_switch` with two or more roles.
    if (this.opts.toolGroups || roleSkillsOf(meta).length > 0 || roleToolNamesOf(meta).length > 0 || this.switchableRoles(s).length > 0 || meta.review) this.composeTools(s);
    this.measureContext(s, false);
    return s;
  }

  /** A session the clients may name: a subagent (CHIP-217) is not one, its id is unknown to them. */
  private require(id: string): LiveSession {
    const s = this.live(id);
    if (s.subagent) throw new DaemonError("unknown_session", { id: String(id) });
    return s;
  }

  /** Any live session, a subagent included: for the calls of a session's own tools. */
  private live(id: string): LiveSession {
    const s = this.sessions.get(id);
    if (!s) throw new DaemonError("unknown_session", { id: String(id) });
    return s;
  }

  private assertOpen(): void {
    if (this.closed) throw new DaemonError("shutting_down");
  }

  /** Runs a git change after the earlier ones have settled. */
  /**
   * pi's `beforeToolCall` of the session (and of the calls a `script` makes): the permission check, then, for an
   * allowed `write`, `edit`, point edit of a drawing (CNV-170) or canvas change (CNV-171) of a root session still without its branch, the branch before the file changes (CHIP-112).
   */
  private async beforeTool(
    s: LiveSession,
    ctx: BeforeToolCallContext,
    signal?: AbortSignal,
    parentToolCallId?: string,
  ): Promise<BeforeToolCallResult | undefined> {
    const result = await this.checkPermission(s, ctx, signal, parentToolCallId);
    const tool = ctx.toolCall.name;
    // The point edits of a drawing (CNV-170) and the canvas changes (CNV-171) change a file too.
    // A subagent's edit makes its parent's branch (CHIP-217): they share the folder.
    const owner = this.branchOwner(s);
    if (result?.block || (tool !== "write" && tool !== "edit" && !DESIGN_EDIT_TOOLS.has(tool) && !CANVAS_WRITE_TOOLS.has(tool)) || !owner || !needsBranch(owner.meta)) return result;
    try {
      await this.ensureBranch(owner);
    } catch (err) {
      const detail = err instanceof DaemonError ? (err.detail ?? err.code) : err instanceof Error ? err.message : String(err);
      return { block: true, reason: `The session's git branch could not be created, so the file was not changed: ${detail}` };
    }
    return result;
  }

  /**
   * Whether `top` is the session's own worktree checkout: a real folder (no link), the top of a git checkout, and still
   * registered as a worktree of the repository the session's project is in.
   */
  private async isOwnCheckout(s: LiveSession, top: string): Promise<boolean> {
    const own = await lstat(top).then((st) => st.isDirectory() && !st.isSymbolicLink()).catch(() => false);
    if (!own) return false;
    const gitTop = await repoTopLevel(top);
    const realTop = await realpath(top).catch(() => null);
    if (!gitTop || !realTop || (await realpath(gitTop).catch(() => null)) !== realTop) return false;
    // Asked of the session's project, not of the checkout itself: a clone put in its place lists itself.
    const repo = await findRepo([s.meta.repoRoot]);
    if (repo === null || (await realpath(repo).catch(() => null)) === realTop) return false;
    return await hasWorktree(repo, top);
  }

  /** Commits on the detached HEAD of root session `s` without its branch since its worktree was made (CHIP-112). */
  private async detachedWork(s: LiveSession, top: string): Promise<boolean> {
    const base = s.meta.base?.commit;
    if (base === undefined || (await currentBranch(top)) !== null) return false;
    const head = await headCommit(top);
    return head !== null && head !== base;
  }

  /**
   * Before its worktree goes with a delete: commits made on the detached HEAD of a session without its branch would
   * lose their last reference, so they get the session's branch now (kept unless the delete removes branches).
   */
  private async keepDetachedWork(s: LiveSession): Promise<void> {
    if (!needsBranch(s.meta)) return;
    const top = s.meta.worktree ?? s.meta.cwd;
    if (!(await isDirectory(top)) || !(await this.detachedWork(s, top).catch(() => false))) return;
    await this.makeBranch(s);
  }

  /** Makes the branch of root session `s` if it has none yet (CHIP-112), in the daemon's git queue. */
  private async ensureBranch(s: LiveSession): Promise<void> {
    if (!needsBranch(s.meta)) return;
    await this.withGit(() => this.makeBranch(s));
  }

  /**
   * At the end of a turn: the branch of root session `s` still without one, if its work tree changed some other way
   * than `write`/`edit` (uncommitted or untracked files, a commit on its detached HEAD). Failures are only logged:
   * the next turn's end, a `write` or a commit tries again.
   */
  private async branchIfChanged(s: LiveSession): Promise<void> {
    // A subagent's changes are its parent's (CHIP-217): they make the parent's branch.
    if (s.subagent) {
      const owner = this.branchOwner(s);
      if (owner) await this.branchIfChanged(owner);
      return;
    }
    if (!needsBranch(s.meta) || s.deleting || s.deleted) return;
    const top = s.meta.worktree ?? s.meta.cwd;
    try {
      await this.withGit(async () => {
        if (!needsBranch(s.meta) || s.deleting || s.deleted || !(await isDirectory(top))) return;
        if ((await this.detachedWork(s, top)) || (await hasWorkTreeChanges(top))) await this.makeBranch(s);
      });
    } catch (err) {
      console.warn(`[sessions] cannot create the branch of ${s.meta.id}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * The branch of root session `s` (CHIP-112), inside the git queue: a new `agent/<slug>` of its title now, at its
   * worktree's HEAD, checked out there with the work tree as it is. A branch someone else checked out there is never
   * taken as the session's. Only in the session's own checkout: not through a link, and still a worktree of its
   * repository. The session's metadata goes to clients and, outside a run, to disk.
   */
  private async makeBranch(s: LiveSession): Promise<void> {
    if (!needsBranch(s.meta)) return;
    const top = s.meta.worktree ?? s.meta.cwd;
    if (!(await this.isOwnCheckout(s, top))) throw new DaemonError("worktree_missing", { path: s.meta.cwd });
    const name = await freeBranchName(top, s.meta.title);
    try {
      await branchHere(top, name);
    } catch (err) {
      // A failing post-checkout hook: the branch was made and checked out all the same, so it is the session's.
      if ((await currentBranch(top).catch(() => null)) !== name) throw err;
    }
    s.meta.branch = name;
    this.touch(s);
    // A run saves the session at its end; a save now would write its transcript halfway.
    if (!this.running.has(s.meta.id)) void this.persist(s);
  }

  private withGit<T>(op: () => Promise<T>): Promise<T> {
    const next = this.gitTail.then(op);
    this.gitTail = next.catch(() => {});
    return next;
  }

  /** Chains a store operation after the earlier ones of the same session. */
  private storeOp(id: string, op: () => Promise<void>): Promise<void> {
    const prev = this.storeOps.get(id) ?? Promise.resolve();
    const next = prev.then(op);
    const tail = next.catch(() => {});
    this.storeOps.set(id, tail);
    void tail.then(() => {
      if (this.storeOps.get(id) === tail) this.storeOps.delete(id);
    });
    return next;
  }

  private emit(msg: ServerMessage): void {
    // Nothing about a subagent (CHIP-217) reaches the clients: what they see of it is in its parent's `subagents`.
    if (this.hidden.size > 0) {
      const m = msg as { id?: unknown; session?: { id?: unknown } };
      const id = typeof m.id === "string" ? m.id : m.session?.id;
      if (typeof id === "string" && this.hidden.has(id)) return;
    }
    // A session's meta as the clients see it: with the card of a subagent that waits for the user (CHIP-217).
    if (msg.t === "session") {
      const s = this.sessions.get(msg.session.id);
      const ask = s ? this.shownSubagentAsk(s) : undefined;
      if (ask) {
        const { queueReason: _gone, ...rest } = msg.session;
        msg = { ...msg, session: { ...rest, status: "waiting", permissionRequest: ask } };
      }
    }
    for (const l of this.listeners) {
      try {
        l(msg);
      } catch (err) {
        console.error("session listener failed:", err);
      }
    }
  }

  private setStatus(s: LiveSession, status: SessionStatus, error?: UserError, stop?: StopInfo): void {
    s.savingOutcome = undefined;
    s.meta.status = status;
    if (status !== "queued") delete s.meta.queueReason;
    if (error === undefined) delete s.meta.error;
    else s.meta.error = error;
    if (status === "stopped" && stop) s.meta.stop = stop;
    else delete s.meta.stop;
    // A cut is the outcome of a finished turn (POLISH-243): any other status ends it.
    delete s.meta.lengthCut;
    this.touch(s);
    // A subagent's run took its slot, or waits for one (CHIP-217): its parent's list says so. Its end comes from
    // `subagentEnded`.
    if (s.subagent && !s.subagent.ended && (status === "queued" || status === "running")) this.setSubagentStatus(s, status);
  }

  /** Stops the session's current run; `stop` says who asked (kept on the stopped reply and the session). */
  private stopRun(s: LiveSession, stop: StopInfo): void {
    // The first stop of the run is the cause (a shutdown right after the user's stop does not replace it).
    if (!s.abortRequested || !s.stopRequest) s.stopRequest = stop;
    s.abortRequested = true;
    // What its earlier commands left running stops too, where the daemon can tell it (Windows, WIN-247).
    void this.devServers.endJobs(s.meta.id);
    s.agent.clearAllQueues();
    s.agent.abort();
    s.cancelProbe?.();
    s.cancelMcpWait?.();
    s.cancelModelWait?.();
    s.cancelWordsAsk?.();
  }

  /** The turn's «model loading» status ends (CONN-140). */
  private settleModel(s: LiveSession): void {
    const settle = s.modelSettle;
    s.modelSettle = undefined;
    settle?.();
  }

  /** Applies a run outcome to `meta` (the session's or a record's copy) without telling clients. */
  private applyOutcome(meta: SessionMeta, o: RunOutcome): void {
    meta.status = o.status;
    if (o.status !== "queued") delete meta.queueReason;
    if (o.error === undefined) delete meta.error;
    else meta.error = o.error;
    if (o.status === "stopped" && o.stop) meta.stop = o.stop;
    else delete meta.stop;
    if (o.status === "done" && o.lengthCut) meta.lengthCut = o.lengthCut;
    else delete meta.lengthCut;
    if (o.recap !== undefined) meta.recap = o.recap;
    o.at ??= Date.now();
    meta.updatedAt = o.at;
  }

  /** Moves `updatedAt` (to `at`, else now) and tells the clients. */
  private touch(s: LiveSession, at = Date.now()): void {
    s.meta.updatedAt = at;
    if (!s.deleted) this.emit({ t: "session", session: { ...s.meta } });
  }

  /**
   * Queues a user message: a follow-up of a running session (or steering with `steer`: read after the
   * current tool calls), else a new run. `origin` marks a message the daemon wrote for someone else.
   */
  private enqueuePrompt(
    s: LiveSession,
    text: string,
    origin?: MessageOrigin,
    steer = false,
    source?: MessageSource,
    web?: WebTaintSource[],
    images: readonly SavedImage[] = [],
  ): void {
    // The user's words (or the parent's, for a chip) turn groups on before the model reads them (TOOL-173).
    if (!origin || origin.kind === "parent") this.autoEnableGroups(s, text);
    const msg: MarkedUserMessage = { role: "user", content: userContent(source ? withSourceMarker(source, text) : text, images), timestamp: Date.now() };
    // The pictures' names (POLISH-176): the transcript shows them, a model without vision reads them in its line.
    if (images.length > 0) msg.images = images.map((x) => x.name);
    if (origin) msg.origin = origin;
    if (source) msg.source = source;
    // From a session with web data in its context (WEB-137): this one has it too from now. Added after the chips'
    // notes that go before it (codex round 2), so the latest read names the card.
    if (source && web) msg.web = web;
    const taintNow = () => {
      if (source && web) this.addTaint(s, web);
    };
    const running = this.running.has(s.meta.id);
    if (running && !s.abortRequested) {
      taintNow();
      // Drained by the run loop below if the agent already stopped polling. Its chips' notes (TALK-122) stay for
      // its next turn: the agent reads queued messages one request each, so a note here would cost a request.
      if (steer) {
        s.agent.steer(msg);
        s.steered.add(msg);
      } else s.agent.followUp(msg);
      s.inAgentQueue.push(msg);
      // Shown at once (POLISH-121), muted until the agent takes it.
      this.syncWaiting(s);
      // A message is activity (POLISH-114): the chat list puts the session on top now, not at the next reply.
      this.touch(s);
      // Saved now: a report or follow-up must survive a restart before the agent reads it.
      void this.persist(s);
      return;
    }
    // Idle, queued, or a run that is being aborted: wait for a slot as a new run.
    // A session waiting for its server continues with this message: the daemon's "continue" is not needed.
    if (s.autoResume) {
      s.pending = s.pending.filter((m) => m !== s.autoResume);
      s.autoResume = undefined;
    }
    // Its chips' notes (TALK-122) come with the message that starts its next turn, before it; not with «Продолжить»,
    // nor with a message a turn waiting for its server goes on with (`turnCarry`, TALK-123).
    s.pending.push(...(origin?.kind === "resume" || s.turnCarry ? [] : this.takeNotes(s)), msg);
    taintNow();
    // A turn waiting for its server goes on with it: shown as waiting (POLISH-121).
    this.syncWaiting(s);
    // A new turn (not a «continue» of the stopped one) starts without a plan (CHAT-098).
    if (origin?.kind !== "resume") this.clearPlan(s);
    let told = false;
    if (!this.queue.includes(s.meta.id)) {
      this.queue.push(s.meta.id);
      if (!running && s.meta.status !== "queued") {
        this.setStatus(s, "queued");
        told = true;
      }
    }
    // A message is activity (POLISH-114), also for a session already waiting in the queue.
    if (!told) this.touch(s);
    this.pump();
    // Still waiting for a slot: save the prompt now, so a restart brings it back (as `stopped`).
    // A prompt that started a run is saved when it enters the transcript.
    if (this.queue.includes(s.meta.id)) void this.persist(s);
  }

  private removeFromQueue(id: string): void {
    const i = this.queue.indexOf(id);
    if (i >= 0) this.queue.splice(i, 1);
  }

  /** Runs on a connection now, a run still settling after an abort included. */
  private runningOn(connectionId: string): number {
    let n = 0;
    for (const id of this.compacting) if (this.sessions.get(id)?.meta.model.connectionId === connectionId) n++;
    for (const id of this.running) {
      const s = this.sessions.get(id);
      // A session waiting for the user's permission gave its slot away (`reacquireSlot`).
      if (s && !s.parked && s.meta.model.connectionId === connectionId) n++;
    }
    return n;
  }

  /**
   * Starts queued sessions in queue order while their connection has a free slot and its server is not
   * known to be down (SPEC 4.4). One queue for all sessions, roots and chips alike; a full or offline
   * connection holds only its own sessions.
   */
  private pump(): void {
    // Turns under way that waited for a permission go first: they hold their place in the queue.
    for (const w of [...this.slotWaiters]) {
      const conn = w.s.meta.model.connectionId;
      if (this.runningOn(conn) < this.limitOf(conn)) w.resolve();
    }
    let i = 0;
    while (i < this.queue.length) {
      const id = this.queue[i]!;
      const s = this.sessions.get(id);
      if (!s || s.deleted || s.pending.length === 0) {
        this.queue.splice(i, 1);
        continue;
      }
      const conn = s.meta.model.connectionId;
      // Still finishing an aborted run (it starts again once that run settles), being merged, or
      // its connection is full or down.
      if (this.running.has(id) || s.idleCompaction || s.gitBusy || this.inLockedTree(s) || this.held.has(id) || this.offline.has(conn) || this.runningOn(conn) >= this.limitOf(conn)) {
        i++;
        continue;
      }
      // A session's own subagents run at most `maxRunningSubagents` at once (CHIP-217): the rest wait their turn.
      if (s.subagent && (this.runningSubagents(s.subagent.parentId) >= this.maxRunningSubagents() || this.sessions.get(s.subagent.parentId)?.gitBusy)) {
        i++;
        continue;
      }
      this.queue.splice(i, 1);
      const run = this.run(s);
      this.runs.add(run);
      s.runPromise = run;
      void run.finally(() => {
        this.runs.delete(run);
        if (s.runPromise === run) s.runPromise = undefined;
      });
    }
    this.updateQueueReasons();
  }

  /** Why a queued session waits; none for a short wait of another kind (a merge, an abort settling). */
  private queueReason(s: LiveSession): QueueReason | undefined {
    const connectionId = s.meta.model.connectionId;
    const c = this.connections.get(connectionId);
    const connection = connectionName(connectionId, c);
    if (this.offline.has(connectionId)) {
      return { code: "connection_offline", params: { connectionId, connection, url: c ? urlOf(c) : s.agent.state.model.baseUrl } };
    }
    const limit = this.limitOf(connectionId);
    if (this.runningOn(connectionId) >= limit) return { code: "connection_busy", params: { connectionId, connection, limit } };
    return undefined;
  }

  /** Brings the `queueReason` of every waiting session up to date; clients hear only of changes. */
  private updateQueueReasons(): void {
    for (const id of this.queue) {
      const s = this.sessions.get(id);
      if (!s || s.deleted || s.meta.status !== "queued") continue;
      const next = this.queueReason(s);
      if (JSON.stringify(next) === JSON.stringify(s.meta.queueReason)) continue;
      if (next) s.meta.queueReason = next;
      else delete s.meta.queueReason;
      // Not activity: `updatedAt` stays, so the sidebar order does not jump.
      this.emit({ t: "session", session: { ...s.meta } });
    }
  }

  private async run(s: LiveSession): Promise<void> {
    const id = s.meta.id;
    const seq = ++s.runSeq;
    this.running.add(id);
    s.abortRequested = false;
    s.stopRequest = undefined;
    s.savingOutcome = undefined;
    s.runStart = s.agent.state.messages.length;
    // A new turn does not wait for the chapter check of the last one: it is aborted (POLISH-124).
    s.chapterCheck?.abort();
    s.chapterAsk = undefined;
    // A turn its server cut goes on with its start and requests (POLISH-083, codex round 1); else a new turn.
    const carry = s.turnCarry;
    s.turnCarry = undefined;
    if (!carry || !s.turnChapters) s.turnChapters = { from: s.runStart, set: false, model: { ...s.meta.model } };
    s.request = undefined;
    s.turnRequests = carry?.requests ?? [];
    s.turnStartAt = carry?.start;
    s.turnTree = carry?.tree;
    s.turnResult = undefined;
    // A new turn starts without the tools an earlier one described (MCP-110); a turn its server cut keeps them.
    if (!carry) this.clearDescribed(s);
    s.loop.reset();
    s.cutReplies = 0;
    s.loopStop = undefined;
    // The web data in the context stays (WEB-137): only the user's card answers of the last turn go.
    if (!carry) {
      s.webApproved = [];
      s.webConsented.clear();
    }
    // A new turn of a chip asks its parent anew (TALK-121); a turn its server cut keeps its count.
    if (!carry) {
      s.parentQuestions = 0;
      s.parentNotes = 0;
    }
    // Its chips' notes (TALK-122) open a new turn, oldest first: those that came with its prompts and those since.
    // A turn that goes on (after an outage, or «Продолжить») leaves the ones since for the next new turn.
    const isNote = (m: AgentMessage) => (m as MarkedUserMessage).origin?.kind === "taskNote";
    const goesOn = carry !== undefined || s.pending.some((m) => (m as MarkedUserMessage).origin?.kind === "resume");
    const notes = [...s.pending.filter(isNote), ...(goesOn ? [] : this.takeNotes(s))].sort((a, b) => a.timestamp - b.timestamp);
    const batch = [...notes, ...s.pending.filter((m) => !isNote(m))];
    s.pending = [];
    // The user's own role choice (ROLE-204) is for the first new turn with their own message: taken now, before any
    // wait, so a choice made while this turn prepares is for the next one; a chip's report does not take it.
    const wordsTurn = carry === undefined && !goesOn && batch.some(isOwnUserMessage);
    const userChoseRole = wordsTurn && s.userChoseRole === true;
    if (wordsTurn) s.userChoseRole = false;
    // The prompts a turn cut by an outage goes on with stay waiting while the run prepares (codex round 1).
    s.carried = carry ? batch.filter((m) => m !== s.autoResume) : [];
    s.autoResume = undefined;
    s.interrupted = false;
    this.syncWaiting(s);
    // A `compact` that waited with the queued turn has the slot now: it runs from here (POLISH-069).
    if (s.meta.compacting?.queued) s.meta.compacting = { trigger: "manual", method: s.meta.compacting.method, startedAt: Date.now() };
    this.setStatus(s, "running");
    /** The model server went down under the run: the turn waits for it instead of ending. */
    let lost = false;
    try {
      // A connection that cannot give a model (removed, unknown model, key store refused) fails the turn.
      // No await without `prepareRun`: the run starts in the same tick, as before connections came.
      let prepared = this.opts.prepareRun ? await this.prepare(s, batch, this.opts.prepareRun) : true;
      // The own folder of a session without a folder, checked again now (POLISH-078, codex round 1 of POLISH-080):
      // the prompt may have waited for a slot while a link was put in its place. Before MCP servers start there.
      if (prepared && s.meta.scratch) prepared = this.scratchReady(s, batch);
      // The MCP tools as they are now (MCP-048); servers may take a while to start.
      if (prepared && this.opts.mcpTools) {
        s.preparing = batch;
        await this.refreshMcp(s);
        s.preparing = undefined;
        if (s.abortRequested || s.deleted || this.closed) {
          this.dropAgentQueue(s);
          this.keepInTranscript(s, batch);
          prepared = false;
        }
      }
      // Again after the MCP servers started (they may take a while): the agent's tools work there from now on.
      if (prepared && s.meta.scratch) prepared = this.scratchReady(s, batch);
      // The work tree as the turn finds it (CHAT-101), unless the turn goes on after an outage with its own.
      if (prepared && !s.turnTree && this.opts.turnChanges === true && !folderless(s.meta) && !s.subagent) {
        s.preparing = batch;
        s.turnTree = await this.snapshotTurn(s);
        s.preparing = undefined;
        if (s.abortRequested || s.deleted || this.closed) {
          this.dropAgentQueue(s);
          this.keepInTranscript(s, batch);
          prepared = false;
        }
      }
      if (prepared) {
        // A turn that goes on after an outage keeps the prompt it had (`carry`): only a new turn takes memory again.
        if (carry === undefined) this.refreshMemory(s);
        // The web settings as of this turn (WEB-135): the tools come or go with a new turn only.
        if (carry === undefined) this.refreshWeb(s);
        // The role the user's words ask for (ROLE-204), before the model reads them: a new turn only.
        // No await without an ask: the prompt enters the transcript in the same tick, as before (a save waits on it).
        if (wordsTurn && !userChoseRole) {
          const words = this.roleFromWords(s, batch);
          if (words !== true) prepared = await words;
        }
        if (!prepared) {
          this.dropAgentQueue(s);
          this.keepInTranscript(s, batch);
        } else await s.agent.prompt(batch);
      }
      for (;;) {
        if (!prepared) break;
        // Before any follow-up: a dead server would only fail it too. The slot stays taken while the
        // server is asked, so no other run starts on a dead server meanwhile.
        if (await this.serverLost(s)) {
          // Work the turn did so far gets its branch now: a stop while it waits for the server ends it here (CHIP-112).
          await this.branchIfChanged(s);
          // A stop, delete or shutdown during that git work ends the turn instead of waiting for the server.
          if (s.abortRequested || s.deleted || this.closed) break;
          lost = true;
          break;
        }
        // The files the turn changed, before it may end (CHAT-101); again after any follow-up that lands meanwhile.
        if (!s.agent.hasQueuedMessages()) {
          await this.measureTurnChanges(s);
          // A turn that changed files some other way (`bash`, an MCP tool) gets the session's branch now (CHIP-112).
          await this.branchIfChanged(s);
        }
        // Prompts that arrived while running were queued as follow-ups. If one landed after
        // the loop stopped polling, it is still in the queue: keep the slot and run it.
        if (s.abortRequested || s.deleted || this.closed || !s.agent.hasQueuedMessages()) break;
        this.emitUnreportedFailure(s);
        // A follow-up of a session without a folder: its folder checked again before its MCP servers start
        // there (POLISH-084), and after (its queued messages stay in the transcript below).
        if (s.meta.scratch && !this.scratchReady(s, [])) break;
        await this.refreshMcp(s);
        if (s.abortRequested || s.deleted || this.closed) break;
        if (s.meta.scratch && !this.scratchReady(s, [])) break;
        // The user may have taken the follow-up back meanwhile (POLISH-244, codex round 1): with none left the turn ends
        // the usual way at the loop's top, not with a `continue` pi refuses after a reply.
        if (!s.agent.hasQueuedMessages()) continue;
        await s.agent.continue();
      }
    } catch (err) {
      // prompt()/continue() only throw on misuse (agent already busy, bad transcript tail).
      this.recordFailure(s, err instanceof Error ? err.message : String(err));
    } finally {
      this.running.delete(id);
      s.parked = false;
      this.settleModel(s);
      // The server may have loaded the model for this turn (or unloaded it meanwhile): looked at again (CONN-141).
      if (!s.deleted) this.lookAtModel(s.meta.model);
    }
    // The turn is over (MCP-110): the tools it described are not direct tools any more. A turn that waits for
    // its model server goes on later and keeps them.
    if (!lost) this.clearDescribed(s);
    // A scan or a profile during the turn may have changed the window (PANEL-090, codex round 2).
    this.refreshModelWindow(s);
    // A model chosen during the turn (POLISH-085): the next turn (or the rest of this one after an outage) runs on it.
    // The queue is not pumped here: this run still has to settle (`finishRun`), and pumps itself after that.
    if (s.meta.pendingModel && !s.deleted) {
      // The turn's failed reply (a failed `prepareRun`) goes to clients before the change, where the snapshot has it.
      this.emitUnreportedFailure(s);
      this.applyModel(s, s.meta.pendingModel, { save: false, pump: false });
    }
    // A role chosen during the turn (ROLE-186): the next turn works as it.
    if (s.meta.pendingRole && !s.deleted && !lost) {
      // The turn's failed reply goes to clients before the change, where the snapshot has it.
      this.emitUnreportedFailure(s);
      this.applyPendingRole(s, { save: false });
    }
    if (lost) {
      this.waitForServer(s);
      return;
    }
    // A stopped run dropped what was queued for it: keep it in the transcript (like a stopped queue).
    if (s.inAgentQueue.length > 0 && !s.deleted) this.keepInTranscript(s, s.inAgentQueue.splice(0));
    // Carried prompts that never entered the transcript are not waiting any more (POLISH-121).
    if (s.carried.length > 0) {
      s.carried = [];
      this.syncWaiting(s);
    }
    // The outcome becomes visible (to events and to `init`) only once it is saved, so `done`
    // means the reply is on disk.
    let outcome: RunOutcome | undefined;
    /** The turn's end, for the parent of a chip; none when a newer prompt takes the turn over. */
    let report: RunOutcome | undefined;
    /** This run's turn stats, until its save says whether they stay (POLISH-083). */
    let staged: StagedStats | undefined;
    /** What this run's chapter check asks about (POLISH-124), taken at once like the stats. */
    let ask: ChapterAsk | undefined;
    if (!s.deleted) {
      outcome = this.finishRun(s);
      staged = s.stagedStats;
      s.stagedStats = undefined;
      ask = s.chapterAsk;
      s.chapterAsk = undefined;
      report = outcome;
      if (this.queue.includes(id)) {
        // The stopped turn is still reported; the queued prompt makes a turn (and a report) of its own.
        // A prompt sent while the run was being aborted waits for the next slot.
        this.publishTurnStats(s, staged, true);
        staged = undefined;
        this.applyOutcome(s.meta, outcome);
        this.touch(s, s.meta.updatedAt);
        this.setStatus(s, "queued");
        outcome = undefined;
      } else if (!this.opts.store) {
        // Nothing to save: the outcome is final now, before the slot goes to the next session.
        this.publishTurnStats(s, staged, true);
        staged = undefined;
        this.applyOutcome(s.meta, outcome);
        this.touch(s, s.meta.updatedAt);
        outcome = undefined;
      }
    }
    // The slot is free now; a slow save must not hold up the queue.
    this.pump();
    if (s.deleted) return;
    s.savingOutcome = outcome;
    s.outcomeOnDisk = undefined;
    const saveError = await this.persist(s, outcome);
    // The chat's new messages go into the search (MEM-129).
    if (s.meta.chat && !s.deleted && !s.deleting) this.indexOp(() => this.opts.chatIndex?.update(this.indexedChat(s)));
    // A status change while saving (a queued prompt, an abort) supersedes this outcome.
    const current = outcome !== undefined && s.savingOutcome === outcome;
    if (current) s.savingOutcome = undefined;
    // A newer prompt took over the session meanwhile: its status wins.
    const superseded = !current || s.deleted || s.runSeq !== seq || this.running.has(id) || this.queue.includes(id);
    // The turn's stats once its reply is on disk; a failed save drops them (no line under a turn that failed).
    if (staged) this.publishTurnStats(s, staged, saveError === null || s.outcomeOnDisk === outcome);
    if (outcome && !superseded) {
      // A save chained after this one (e.g. a rename) may have written the same outcome.
      if (saveError === null || s.outcomeOnDisk === outcome) {
        this.applyOutcome(s.meta, outcome);
        this.touch(s, s.meta.updatedAt);
      } else {
        const error: UserError = { code: "save_failed", params: { id }, detail: saveError };
        this.setStatus(s, "error", error);
        // The parent hears what clients see: the turn's result did not reach the disk.
        if (report) report = { ...report, status: "error", error };
      }
    }
    // After the chip's own status, so clients see it done before the parent hears of it.
    if (report) this.notifyParent(s, report);
    // A subagent's run is all it does (CHIP-217): it reports to its parent and goes away.
    if (s.subagent) {
      this.subagentEnded(s, report);
      return;
    }
    // A chat turn done without a `chapter` call: the daemon asks whether a new chapter starts (POLISH-124). Not
    // when a newer prompt took the session over, or the turn's save failed.
    const newer = s.runSeq !== seq || this.running.has(id) || this.queue.includes(id);
    if (ask && !newer && s.meta.status === "done") void this.checkChapter(s, ask, seq);
    // A `compact` the turn did not get to (no request to the model after it): now, unless the turn was stopped.
    this.afterRunCompaction(s);
  }

  /**
   * SPEC 5.3: a chip's turn ended; its parent gets a message with the result. A running parent reads
   * it as a follow-up, an idle one starts a new turn. While the daemon stops, a finished turn's report is
   * only saved with the parent (a run the shutdown stopped reports nothing); while the chip is being deleted it is held (sent if the delete fails); nothing when
   * the parent is being deleted or cannot run (its worktree is gone).
   */
  private notifyParent(chip: LiveSession, outcome: RunOutcome): void {
    const parentId = chip.meta.parentId;
    if (!parentId || chip.deleted) return;
    if (chip.deleting) {
      chip.heldReport = outcome;
      return;
    }
    const status = outcome.status === "done" || outcome.status === "error" ? outcome.status : "stopped";
    const recap = outcome.turnRecap ?? outcome.recap ?? "";
    const origin: TaskReportOrigin = {
      kind: "taskReport",
      taskId: chip.meta.id,
      title: chip.meta.title,
      status,
      branch: chip.meta.branch,
      recap,
    };
    if (status === "error" && outcome.error) origin.error = outcome.error;
    if (status === "done" && outcome.lengthCut) origin.lengthCut = outcome.lengthCut;
    // A run the shutdown cut short is no result: the chip comes back `stopped` and reports when resumed.
    // (A stop the user asked for before the shutdown is still reported, saved for after the restart.)
    if (this.closed && status === "stopped" && outcome.stop?.reason !== "user") return;
    this.reportToParent(chip, origin);
  }

  /**
   * Hands a chip's report to its parent: a follow-up of a running parent, a new turn of an idle one;
   * while the daemon stops, only saved with the parent. Nothing when the parent is being deleted or
   * cannot run (its worktree is gone). A deleted chip's report never starts a turn: an idle parent only
   * keeps it in its history.
   */
  private reportToParent(chip: LiveSession, origin: TaskReportOrigin): void {
    const parentId = chip.meta.parentId;
    const parent = parentId ? this.sessions.get(parentId) : undefined;
    // The chip's web data goes with its report (WEB-137): what it has now and what it had when it wrote the result
    // (a deleted chip's last result is an older one).
    const sources = origin.status === "deleted" ? mergeTaint(chip.recapWeb, chip.meta.webTaint ?? []) : chip.meta.webTaint;
    if (origin.status !== "deleted") {
      if (sources) chip.recapWeb = [...sources];
      else delete chip.recapWeb;
      void this.persist(chip);
    }
    if (parent) this.reportToParentOf(parent, origin, forwardTaint(sources, chipSource(origin)));
  }

  private reportToParentOf(parent: LiveSession, origin: TaskReportOrigin, web?: WebTaintSource[]): void {
    if (parent.deleted) return;
    if (parent.deleting) {
      // Only a deleted chip reports here (other reports of a chip being deleted are held with the chip).
      if (origin.status === "deleted") parent.heldChipReports.push({ origin, ...(web ? { web } : {}) });
      return;
    }
    const source = chipSource(origin);
    const msg: MarkedUserMessage = { role: "user", content: withSourceMarker(source, taskReportText(origin)), timestamp: Date.now(), origin, source };
    if (web) msg.web = web;
    // Every way below puts the report in the parent's context, or saves it for there (WEB-137).
    if (web && !(parent.meta.isolation === "worktree" && !existsSync(parent.meta.cwd) && origin.status !== "deleted")) this.addTaint(parent, web);
    const queued = this.queue.includes(parent.meta.id);
    if (origin.status === "deleted" && !queued && this.running.has(parent.meta.id) && parent.abortRequested) {
      // A turn being stopped: the report joins its history when the run settles, without a new turn
      // that would undo the user's stop. Its chips' notes (TALK-122) go before it.
      parent.inAgentQueue.push(...this.takeNotes(parent), msg);
      this.syncWaiting(parent);
      void this.persist(parent);
      return;
    }
    const busy = this.running.has(parent.meta.id) || queued;
    if (origin.status === "deleted" && !busy) {
      // A deleted chip's last result does not wake an idle parent (user decision 2026-11-24): it only
      // goes into the parent's history, also when the parent cannot run or the daemon is stopping. Its chips'
      // notes (TALK-122) go before it: the chip's last word comes last.
      this.keepInTranscript(parent, [...this.takeNotes(parent), msg]);
      void this.persist(parent);
      return;
    }
    if (parent.meta.isolation === "worktree" && !existsSync(parent.meta.cwd)) {
      console.warn(`[sessions] chip ${origin.taskId} ended, but its parent's worktree ${parent.meta.cwd} is gone`);
      // The parent cannot run, but a deleted chip's last result still goes with the turn under way.
      if (origin.status === "deleted") this.enqueuePrompt(parent, taskReportText(origin), origin, false, source, web);
      return;
    }
    if (this.closed) {
      // The daemon is stopping: no new turn, but the report is saved with the parent for after the restart,
      // after its chips' notes (TALK-122).
      parent.pending.push(...this.takeNotes(parent), msg);
      void this.persist(parent);
      return;
    }
    this.enqueuePrompt(parent, taskReportText(origin), origin, false, source, web);
  }


  /**
   * The run just ended with `llm_unreachable` and the connection's probe says its server is down (the
   * connection is then marked offline). Without a probe, or when the server answers, the run ends as usual.
   */
  private async serverLost(s: LiveSession): Promise<boolean> {
    if (s.abortRequested || s.deleted || this.closed) return false;
    const last = s.agent.state.messages.at(-1);
    if (!last || last.role !== "assistant" || last.stopReason !== "error") return false;
    // An error the daemon recorded itself (a stopped loop): the server is fine.
    if (isOwnError(last.errorMessage)) return false;
    const unreachable = llmError(last.errorMessage, s.agent.state.model.baseUrl).code === "llm_unreachable";
    if (!unreachable && !STREAM_CUT.test(last.errorMessage ?? "")) return false;
    const conn = s.meta.model.connectionId;
    const probe = this.probes.get(conn);
    if (!probe) return false;
    let online: boolean;
    if (this.offline.has(conn)) {
      // Already known down (the monitor saw it): no need to ask again.
      online = false;
    } else {
      // A stop must not wait for the probe (up to a few seconds against a dead server).
      const stopped = new Promise<boolean>((resolve) => (s.cancelProbe = () => resolve(true)));
      try {
        online = await Promise.race([probe().catch(() => false), stopped]);
      } finally {
        s.cancelProbe = undefined;
      }
      if (s.abortRequested || s.deleted || this.closed) return false;
      if (!online) this.offline.add(conn);
    }
    // Stopped, deleted or shut down while the server was asked: that wins.
    return !online && !s.abortRequested && !s.deleted && !this.closed;
  }

  /**
   * Puts a session whose run lost its model server back at the head of the queue (`connection_offline`).
   * The turn is not over: the parent hears nothing yet. Prompts sent meanwhile go first when it
   * continues, else a "continue" message (`origin: resume`) picks the task up again.
   */
  private waitForServer(s: LiveSession): void {
    const id = s.meta.id;
    this.emitUnreportedFailure(s);
    s.agent.clearAllQueues();
    s.pending = [...s.inAgentQueue.splice(0), ...s.pending];
    s.steered.clear();
    if (s.pending.length === 0) {
      const msg: MarkedUserMessage = { role: "user", content: RESUME_TEXT, timestamp: Date.now(), origin: { kind: "resume" } };
      s.pending.push(msg);
      s.autoResume = msg;
    }
    this.removeFromQueue(id);
    // Ahead of work that never started, behind runs the same outage cut earlier (FIFO among them).
    let at = 0;
    while (at < this.queue.length && this.sessions.get(this.queue[at]!)?.interrupted) at++;
    this.queue.splice(at, 0, id);
    s.interrupted = true;
    s.turnCarry = { start: this.turnStart(s), requests: s.turnRequests, ...(s.turnTree ? { tree: s.turnTree } : {}) };
    this.syncWaiting(s);
    this.setStatus(s, "queued");
    this.pump();
    void this.persist(s);
  }

  /** pi records run failures as an assistant message without a message_end event. */
  private emitUnreportedFailure(s: LiveSession): void {
    const messages = s.agent.state.messages;
    const last = messages[messages.length - 1];
    if (last && last.role === "assistant" && !s.emitted.has(last)) {
      this.emitMessage(s, last);
      // pi appended it without a `message_end` (PANEL-090, codex round 2).
      this.measureContext(s);
    }
  }

  /** How the run ended; the session itself is not changed. */
  private finishRun(s: LiveSession): RunOutcome {
    s.toolProgress.reset();
    this.emitUnreportedFailure(s);
    const lastAssistant = findLast(s.agent.state.messages, (m): m is AssistantMessage => m.role === "assistant");
    this.markTurnChanges(s, lastAssistant);

    // The last words of this run, for a chip's report (older turns' recaps do not count).
    const turnText = s.agent.state.messages
      .slice(s.runStart)
      .flatMap((m) => (m.role === "assistant" ? [makeRecap(assistantText(m))] : []))
      .filter(Boolean)
      .at(-1);
    // A chip's report is its last words; a turn that ended on its summary alone reports the summary (CHAT-100).
    const summary = currentSummary(s.agent.state.messages, s.runStart);
    const turnRecap = turnText ?? (summary ? makeRecap(summary.changed) : "");
    if (s.abortRequested || lastAssistant?.stopReason === "aborted") {
      const outcome: RunOutcome = { status: "stopped", turnRecap };
      if (s.abortRequested && s.stopRequest) outcome.stop = s.stopRequest;
      return outcome;
    }
    if (lastAssistant?.stopReason === "error") {
      return { status: "error", error: messageError(lastAssistant, s.agent.state.model.baseUrl), turnRecap };
    }
    this.markTurnStats(s, lastAssistant);
    s.chapterAsk = this.chapterAskOf(s);
    // The recap is the turn's summary (CHAT-100), else the last reply, even when that reply has no text.
    const outcome: RunOutcome = summary
      ? { status: "done", recap: makeRecap(summary.changed) }
      : { status: "done", recap: lastAssistant ? makeRecap(assistantText(lastAssistant)) : "" };
    // The turn ended on a reply cut by the length limit (POLISH-243): this run's, marked when it ended.
    const cut = lastAssistant && s.agent.state.messages.lastIndexOf(lastAssistant) >= s.runStart ? lengthCutOf((lastAssistant as MarkedAssistantMessage).lengthCut) : undefined;
    if (cut) outcome.lengthCut = cut;
    return outcome;
  }

  /** The session's work tree as a git tree now (CHAT-101); none without a folder, out of git, or when git fails. */
  private async snapshotTurn(s: LiveSession): Promise<TurnTree | undefined> {
    if (folderless(s.meta)) return undefined;
    const dir = s.meta.isolation === "worktree" ? (s.meta.worktree ?? s.meta.cwd) : s.meta.cwd;
    if (!(await isDirectory(dir))) return undefined;
    const top = await repoTopLevel(dir).catch(() => null);
    if (!top) return undefined;
    const tree = await snapshotTree(top);
    return tree ? { top, tree } : undefined;
  }

  /** The files changed since the turn's start (CHAT-101), kept for `finishRun`. Nothing when git fails. */
  private async measureTurnChanges(s: LiveSession): Promise<void> {
    const start = s.turnTree;
    if (!start || s.deleted) return;
    const now = await snapshotTree(start.top);
    if (!now) return;
    s.turnResult = await turnChanges(start.top, start.tree, now).catch(() => s.turnResult);
  }

  /**
   * The turn's changed files go on its last reply (CHAT-101), saved with the transcript, and to clients. None when
   * no file changed, or the last reply is not this run's. The turn ends here: the next one starts from a new tree.
   */
  private markTurnChanges(s: LiveSession, last: AssistantMessage | undefined): void {
    const changes = s.turnResult;
    s.turnResult = undefined;
    s.turnTree = undefined;
    if (!changes || changes.files.length === 0 || !last || s.agent.state.messages.lastIndexOf(last) < s.runStart) return;
    (last as MarkedAssistantMessage).turnChanges = changes;
    if (!s.deleted) this.emit({ t: "turnChanges", id: s.meta.id, timestamp: last.timestamp, changes });
  }

  /** When the current turn started: kept from before an outage, else its first message, else its first request. */
  private turnStart(s: LiveSession): number {
    if (s.turnStartAt !== undefined) return s.turnStartAt;
    // A chip's note (TALK-122) opens the turn with the time it was written, not when the turn started.
    const first = s.agent.state.messages.slice(s.runStart).find((m) => m.role === "user" && (m as MarkedUserMessage).origin?.kind !== "taskNote");
    return first?.timestamp ?? s.turnRequests[0]?.sentAt ?? Date.now();
  }

  /**
   * A turn that ended `done` (POLISH-083): its stats go on its last reply, saved with the transcript, and are
   * sent to clients once that save worked (`publishTurnStats`). None when the turn had no output, or its last
   * reply is not its own (no request in this run).
   */
  private markTurnStats(s: LiveSession, last: AssistantMessage | undefined): void {
    const start = this.turnStart(s);
    const requests = s.turnRequests;
    s.turnRequests = [];
    s.turnStartAt = undefined;
    s.request = undefined;
    if (!last || s.agent.state.messages.lastIndexOf(last) < s.runStart) return;
    const stats = summarizeTurn(start, requests);
    if (!stats) return;
    (last as MarkedAssistantMessage).turnStats = stats;
    s.unsavedStats.add(last);
    s.stagedStats = { reply: last, stats };
  }

  /** A finished turn's stats to clients (before its `done`); `saved` false: the save failed, they go. */
  private publishTurnStats(s: LiveSession, staged: StagedStats | undefined, saved: boolean): void {
    if (!staged) return;
    s.unsavedStats.delete(staged.reply);
    if (!saved) {
      delete (staged.reply as MarkedAssistantMessage).turnStats;
      return;
    }
    if (!s.deleted) this.emit({ t: "turnStats", id: s.meta.id, timestamp: staged.reply.timestamp, stats: staged.stats });
  }

  /**
   * Brings the session's model and key up to date with its connection (`prepareRun`). On failure the
   * prompts go into the transcript with a failed reply carrying the error's code, and nothing runs.
   */
  /** A session without a folder runs only in its own folder: anything else in its place fails the turn (`scratch_failed`). */
  private scratchReady(s: LiveSession, batch: AgentMessage[]): boolean {
    try {
      ensureScratchFolder(s.meta.cwd);
      return true;
    } catch (err) {
      this.dropAgentQueue(s);
      this.keepInTranscript(s, batch);
      this.recordFailure(s, encodeUserError(err));
      return false;
    }
  }

  private async prepare(s: LiveSession, batch: AgentMessage[], prepareRun: NonNullable<SessionManagerOptions["prepareRun"]>): Promise<boolean> {
    // Saved with the session meanwhile (`persist`): a crash during a slow key read keeps the task.
    s.preparing = batch;
    try {
      // The model the user picked is still loading (CONN-120), or the server unloaded it (CONN-140): the turn
      // waits for it; a stop ends the wait.
      // A stop also tells the check: no load starts for a turn that is gone.
      const stop = new AbortController();
      this.lookAtModel(s.meta.model);
      const load = this.modelWait?.(s.meta.model, stop.signal);
      if (load) {
        const wake = await new Promise<ModelWake | void>((resolve) => {
          s.cancelModelWait = () => {
            stop.abort();
            resolve();
          };
          void load.then(resolve, () => resolve());
        });
        s.cancelModelWait = undefined;
        if (wake) s.modelSettle = wake.settle;
        // Stopped first: a status the wait still brings ends at once.
        else void load.then((w) => w?.settle?.(), () => {});
      }
      const { model, apiKey, run } = await prepareRun(s.meta.model.connectionId, s.meta.model.modelId, runConstraints(s.meta));
      s.preparing = undefined;
      // Stopped (or deleted, or the daemon stopping) while the key was read: nothing starts.
      if (s.abortRequested || s.deleted || this.closed) {
        this.dropAgentQueue(s);
        this.keepInTranscript(s, batch);
        return false;
      }
      s.agent.state.model = model;
      s.apiKey = apiKey;
      this.applyRunSettings(s, run);
      // The model as the server has it now may be too small for the role (ROLE-186): the turn starts in the base role.
      this.fitRoleToModel(s, { save: false });
      // A subagent keeps its role (CHIP-217) and never gets a wider one (REL-220): one the model is too small for now
      // (its window shrank while it waited for a slot) fails, and its parent hears why.
      const refusal = s.subagent ? this.roleRefusalOf(s, this.roleOf(s)) : null;
      if (refusal?.reason === "small_model") {
        const role = this.roleOf(s);
        throw new DaemonError("role_unavailable", { role, reason: "small_model", window: refusal.window, minWindow: refusal.minWindow }, roleRefusalText(role, refusal));
      }
      return true;
    } catch (err) {
      s.preparing = undefined;
      this.dropAgentQueue(s);
      this.keepInTranscript(s, batch);
      this.recordFailure(s, encodeUserError(err));
      return false;
    }
  }

  /**
   * The model profile's part of a run (SPEC 4.3, 6.3): reasoning on or off, and in the `write` edit mode
   * the agent gets no `edit` tool and a system prompt without it.
   */
  private applyRunSettings(s: LiveSession, run: RunSettings | undefined): void {
    s.run = run;
    s.agent.state.thinkingLevel = run?.reasoning ? REASONING_LEVEL : "off";
    const editMode: EditMode = run?.editMode ?? "edit";
    if (editMode === s.editMode) return;
    s.editMode = editMode;
    this.applyTools(s);
  }

  /**
   * The agent's tools and system prompt: the session's own tools (less `edit` in the `write` edit mode) plus
   * the turn's MCP tools. In Code Mode (MCP-050) the MCP tools are `mcp_search` and `mcp_describe`, the
   * session gets `script` to call them, and the system prompt its Code Mode section.
   */
  private applyTools(s: LiveSession): void {
    this.composeTools(s);
    this.measureContext(s);
  }

  /**
   * The agent's tools and system prompt as `applyTools` describes them. With groups on demand (TOOL-173) the own tools
   * are the core and `tools_enable` first, then the MCP tools, then the groups that are on in the order they came on
   * (a group turned on changes the end of the list, so the prompt cache keeps as much as it can).
   */
  private composeTools(s: LiveSession): void {
    const base = s.editMode === "write" ? s.tools.filter((t) => t.name !== "edit") : s.tools;
    // The web tools (WEB-135) are the session's own while on (the Code Mode sandbox exposes only the file tools).
    const own = s.webOn ? [...base, ...s.webTools] : base;
    // The agent's role switch (ROLE-197): a root session with two or more roles it can have; with the own core tools,
    // before `tools_enable` (only the groups come after it).
    const roleSwitch = this.roleSwitchToolOf(s);
    s.roleSwitchKey = this.switchableRoles(s).join(",");
    let core = roleSwitch ? [...own, roleSwitch] : own;
    let extra: AgentTool<any>[] = [];
    // A review session (REL-241) has no groups: its few tools are all in the core, and `tools_enable` is not one of them.
    if (this.opts.toolGroups && !s.meta.review) {
      const available = this.availableGroups(s);
      core = core.filter((t) => groupOfTool(t.name) === undefined);
      if (available.length > 0) core.push(this.enableToolOf(s, available));
      const on = (s.meta.toolGroups ?? []).filter((g) => available.includes(g));
      extra = on.flatMap((g) => own.filter((t) => groupOfTool(t.name) === g));
    }
    // The role's skills (ROLE-186): `skill_read` in the core while the role has some.
    const skill = this.skillToolOf(s);
    if (skill) core = [...core, skill];
    // The role's own tools (ROLE-191), in the core after `skill_read`.
    core = [...core, ...this.roleToolsOf(s)];
    if (s.meta.review) {
      // A read-only review (REL-241, review-tools.ts): only its review tools, no MCP tools and no `script`.
      s.agent.state.tools = [...core, ...extra].filter((t) => reviewAllows(t.name));
      const reviewPrompt = this.promptOf(s, modelView(s.agent.state.messages, latestView(s.compactions)));
      if (reviewPrompt !== undefined) s.agent.state.systemPrompt = reviewPrompt;
      return;
    }
    const code = s.mcp?.code;
    if (code) {
      const script = createScriptTool({
        ...(s.meta.chat ? { cwd: this.home, fullPaths: true } : { cwd: s.meta.cwd }),
        tools: [...core, ...extra],
        mcp: code,
        gate: this.scriptGate(s),
        onCall: (e) => this.emitScriptCall(s, e),
        onDone: (id, details) => s.scripts.set(id, details),
      });
      s.agent.state.tools = [...core, script, ...s.mcp!.tools, ...extra, ...describedTools(s)];
    } else {
      s.agent.state.tools = s.mcp ? [...core, ...s.mcp.tools, ...extra] : [...core, ...extra];
    }
    const prompt = this.promptOf(s, modelView(s.agent.state.messages, latestView(s.compactions)));
    if (prompt !== undefined) s.agent.state.systemPrompt = prompt;
  }

  /**
   * The session's system prompt for a request with `messages` in its context (undefined: a fixed prompt). With groups on
   * demand (TOOL-173) it lists the session's groups and carries the rules of those that are on and whose `tools_enable`
   * result is not among `messages` (turned on by a rule, or the result gone with a compaction).
   */
  private promptOf(s: LiveSession, messages: readonly { role: string }[]): string | undefined {
    const prompt = this.opts.systemPrompt;
    if (typeof prompt !== "function") return undefined;
    const ctx = this.promptContext(s);
    // A read-only review (REL-242): a prompt of its own, with the tools it has now (`composeTools` set them).
    if (s.meta.review) return prompt({ ...ctx, reviewTools: s.agent.state.tools.map((t) => t.name) });
    if (this.opts.toolGroups) {
      const available = this.availableGroups(s);
      const given = enabledByResult(messages);
      ctx.groups = available.map((g) => ({ name: g, line: groupDef(g).line }));
      ctx.groupDocs = (s.meta.toolGroups ?? []).filter((g) => available.includes(g) && !given.has(g));
    }
    return prompt(ctx);
  }

  private promptContext(s: LiveSession): Parameters<Extract<NonNullable<SessionManagerOptions["systemPrompt"]>, Function>>[0] {
    return {
      cwd: s.meta.cwd,
      isChip: s.meta.parentId !== null,
      ...(s.subagent ? { subagent: true } : {}),
      editMode: s.editMode,
      codeMode: !!s.mcp?.code,
      ...placeOf(s.meta),
      ...(s.meta.chat ? { home: this.home } : {}),
      ...roleOfPrompt(s.meta, this.switchableRoles(s).length > 0),
      ...(s.memory !== undefined ? { memory: s.memory } : {}),
      ...(s.meta.chat && this.opts.chatIndex ? { search: true } : {}),
      ...(s.webOn ? { web: true } : {}),
      ...(this.opts.browserTools === true && !s.subagent ? { browser: true } : {}),
      ...(this.opts.canvasTools === true && !s.subagent ? { canvas: true } : {}),
      ...(this.opts.imageTools === true ? { imageGen: true } : {}),
    };
  }

  /** The groups session `s` has now (TOOL-173): those with a tool among its own (the web tools while on), in registry order. */
  private availableGroups(s: LiveSession): ToolGroupName[] {
    if (s.meta.review) return [];
    const own = s.webOn ? [...s.tools, ...s.webTools] : s.tools;
    const names = new Set(own.map((t) => groupOfTool(t.name)));
    return TOOL_GROUP_NAMES.filter((g) => names.has(g));
  }

  /** `tools_enable` naming `available` (TOOL-173): the same tool while the list stays. */
  private enableToolOf(s: LiveSession, available: readonly ToolGroupName[]): AgentTool<any> {
    const key = available.join(",");
    if (s.enableTool?.groups !== key) s.enableTool = { groups: key, tool: createToolsEnableTool(this, s.meta.id, available) };
    return s.enableTool.tool;
  }

  /** `skill_read` for the session's role now (ROLE-186): the same tool while the role stays; none for a role without skills. */
  private skillToolOf(s: LiveSession): AgentTool<any> | undefined {
    const role = s.meta.role ?? baseRole(sessionKindOf(s.meta));
    const skills = roleDef(role).skills;
    if (skills.length === 0) return undefined;
    if (s.skillTool?.role !== role) s.skillTool = { role, tool: createSkillReadTool(this, s.meta.id, skills.map((k) => k.name)) };
    return s.skillTool.tool;
  }

  /** The tools of the session's role now (ROLE-191): the same ones while the role stays; none for a base role. */
  private roleToolsOf(s: LiveSession): AgentTool<any>[] {
    const role = s.meta.role ?? baseRole(sessionKindOf(s.meta));
    if (s.roleTools?.role !== role) s.roleTools = { role, tools: roleDef(role).tools.map((name) => ROLE_TOOLS[name]()) };
    return s.roleTools.tools;
  }

  /**
   * The window `role_switch` goes by (ROLE-199): the model the next turn has (a model chosen during the turn applies
   * before the role), with its profile as it is now. The one source of the tool's list, its staleness and its checks.
   */
  private switchWindow(s: LiveSession): number {
    const next = s.meta.pendingModel ?? s.meta.model;
    return this.modelFactory(next.modelId, next.connectionId).contextWindow;
  }

  /**
   * The role session `s` works as on the next turn (ROLE-200): its pending role when the next turn's model
   * (`switchWindow`, or `window`) keeps it, else its own role, or the base role of its kind when that model is too small
   * for it (`fitRoleToModel` at the turn's end). What `role_switch` reports.
   */
  private nextTurnRole(s: LiveSession, window = this.switchWindow(s)): RoleId {
    const pending = s.meta.pendingRole;
    if (pending !== undefined && this.roleRefusalOf(s, pending, window) === null) return pending;
    const role = this.roleOf(s);
    return this.roleRefusalOf(s, role, window)?.reason === "small_model" ? baseRole(sessionKindOf(s.meta)) : role;
  }

  /** The roles session `s` can switch among (ROLE-197) on `switchWindow`: none for a chip, which keeps its parent's choice. */
  private switchableRoles(s: LiveSession): RoleId[] {
    if (s.meta.parentId !== null || s.subagent || s.meta.review || this.opts.roleSwitchTool === false) return [];
    const roles = availableRoles(sessionKindOf(s.meta), roleWindow(this.switchWindow(s)));
    return roles.length >= 2 ? roles : [];
  }

  /** The roles `role_switch` can name changed since the tools were composed (a model or profile changed the window). */
  private roleSwitchStale(s: LiveSession): boolean {
    return this.switchableRoles(s).join(",") !== (s.roleSwitchKey ?? "");
  }

  /** `role_switch` for session `s` now (ROLE-197): the same tool while its roles stay; none with fewer than two. */
  private roleSwitchToolOf(s: LiveSession): AgentTool<any> | undefined {
    const roles = this.switchableRoles(s);
    if (roles.length === 0) return undefined;
    const key = roles.join(",");
    if (s.roleSwitchTool?.roles !== key) s.roleSwitchTool = { roles: key, tool: createRoleSwitchTool(this, s.meta.id, roles) };
    return s.roleSwitchTool.tool;
  }

  /**
   * `role_switch` of session `sessionId` (ROLE-197, SPEC 6.18): the role the next turn works as becomes `to`. Compared
   * with that role (a pending one, else the session's): one with no more rights (`roleWider`) is set at once, as a
   * pending role of the agent; one with more asks the user (`RoleSwitchRequest`) in every permission mode and is set on
   * their yes. Throws an error the model reads for an unknown or unfit role, an empty reason, a no, a stopped turn.
   */
  async switchRole(sessionId: string, toolCallId: string, role: string, rawReason: unknown, signal?: AbortSignal): Promise<RoleSwitchDetails> {
    const s = this.live(sessionId);
    if (signal?.aborted || s.abortRequested || s.deleted || this.closed) throw new Error(ABORTED_TEXT);
    if (s.meta.parentId !== null) throw new Error("A task keeps the role its parent gave it.");
    const roles = this.switchableRoles(s);
    if (!isRoleId(role)) throw new Error(`Unknown role "${role}". Roles: ${roles.join(", ")}.`);
    const reason = roleSwitchReason(rawReason);
    if (!reason) throw new Error("role_switch: give a `reason`, one short sentence for the user.");
    // Checked on the window the tool lists its roles by (`switchWindow`, ROLE-199): the model the next turn has, with
    // its profile as it is now (codex round 2: a profile may shrink the window during the turn).
    const refusalNow = () => this.roleRefusalOf(s, role, this.switchWindow(s));
    const refusal = refusalNow();
    if (refusal) throw new Error(roleRefusalText(role, refusal));
    // The role the next turn really has (ROLE-200): a pending role the next turn's model drops gives no rights.
    const next = this.nextTurnRole(s);
    // The same role and no other one pending: nothing changes. With another one pending (one the next turn's model
    // drops), the switch below takes it back, as a switch to the session's own role does (codex round 1).
    if (role === next && (s.meta.pendingRole === undefined || s.meta.pendingRole === role)) return { from: next, to: role, how: "same" };
    // A model chosen during the turn may still be taken back, a profile that shrank the window put back (codex rounds 1
    // and 2): rights are compared with the strictest role the next turn may have, on the window of the model chosen,
    // of the session's own model as its profile is now, and of the model the turn runs on.
    const own = this.modelFactory(s.meta.model.modelId, s.meta.model.connectionId).contextWindow;
    const from = [own, s.agent.state.model.contextWindow]
      .map((w) => this.nextTurnRole(s, w))
      .reduce((a, b) => (roleRank(b) < roleRank(a) ? b : a), next);
    if (roleWider(from, role)) {
      // The user's yes sets the role at once (codex round 1): the run slot the turn waits for afterwards is for the
      // model's next step, not for the choice, which a later `setRole` or a restart must find in place.
      let refused: RoleRefusal | null = null;
      const onYes = (): RoleRefusal | null => {
        // The model may have changed while the user thought: the yes is then not applied, and the client hears why
        // (`roleSwitchResolved.unavailable`, ROLE-199).
        refused = refusalNow();
        if (refused === null) this.setAgentRole(s, role, reason);
        return refused;
      };
      const outcome = await this.askRoleSwitch(s, { id: randomUUID(), toolCallId, from, to: role, reason, at: Date.now() }, onYes, signal);
      if (outcome === "aborted") throw new Error(ABORTED_TEXT);
      // The role the next turn has after the wait for the run slot: the user may have chosen another meanwhile
      // (codex round 2), or a model whose window drops the role (ROLE-200); the model reads that one.
      const now = this.nextTurnRole(s);
      if (outcome === "no") throw new Error(`The user said no: you stay ${roleDef(now).name.en} (${now}). Do not ask again unless the user asks for it.`);
      if (refused !== null) throw new Error(roleRefusalText(role, refused));
      if (now === role) return { from, to: now, how: "asked" };
      // The yes was applied (pending, or the session's own role, which takes a pending one back), then the next turn's
      // model changed to one too small for the role (ROLE-200); not when the user chose another role meanwhile (codex
      // rounds 1 and 2): that is their choice.
      const kept = s.meta.pendingRole === role || (s.meta.pendingRole === undefined && this.roleOf(s) === role);
      const lost = kept ? refusalNow() : null;
      if (lost !== null) throw new Error(`The user agreed, but the model of the next turn changed meanwhile. ${roleRefusalText(role, lost)} From the next turn you work as ${roleDef(now).name.en} (${now}).`);
      return { from, to: now, how: "user" };
    }
    this.setAgentRole(s, role, reason);
    const saveError = await this.persist(s);
    if (saveError !== null) console.error(`[sessions] role switch of ${s.meta.id} not saved:`, saveError);
    // The role the next turn has after the save (ROLE-199): the user may have chosen another role meanwhile, or a model
    // whose window drops the pending one at the turn's end (codex round 2); the model reads that one, as after a yes.
    const now = this.nextTurnRole(s);
    return { from, to: now, how: now === role ? "applied" : "replaced" };
  }

  /**
   * The agent's role for the next turn (ROLE-197): pending until the turn under way ends (the tool runs in a turn), or
   * at once between turns. Back to the session's own role takes the pending one back.
   */
  private setAgentRole(s: LiveSession, to: RoleId, reason: string): void {
    if (to === this.roleOf(s)) {
      if (s.meta.pendingRole !== undefined) {
        delete s.meta.pendingRole;
        delete s.meta.pendingRoleReason;
        this.emit({ t: "session", session: { ...s.meta } });
      }
      return;
    }
    if (this.turnUnderWay(s) || s.turnCarry) {
      s.meta.pendingRole = to;
      s.meta.pendingRoleReason = reason;
      this.emit({ t: "session", session: { ...s.meta } });
      return;
    }
    this.applyRole(s, to, "agent", { save: false, agentReason: reason });
  }

  /**
   * The role the user's words ask for (ROLE-204, SPEC 6.18), before a new turn of a root session sends anything to the
   * model: `roleFromWords` on the user's own messages of `batch` (not a chip's report, not another session's message).
   * A role with no more rights (`roleWider`) applies now, so the whole turn works as it, with a `roleChange` of reason
   * `words`; a wider one asks the user first (`RoleSwitchRequest` with `source` `words`), a no leaves the turn in its
   * role. Nothing for a chip, a role the session cannot have on its model, a role the user chose themselves since the
   * last turn began. True at once without an ask; else resolves false when the turn was stopped while it asked.
   */
  private roleFromWords(s: LiveSession, batch: AgentMessage[]): true | Promise<boolean> {
    if (s.meta.parentId !== null || this.opts.roleWords === false) return true;
    // Each message on its own (codex round 1): a request at the start of one is not lost in the middle of the batch.
    const texts = batch.filter(isOwnUserMessage).map((m) => (typeof m.content === "string" ? m.content : m.content.map((c) => (c.type === "text" ? c.text : "")).join("\n")));
    const asked = roleFromMessages(texts);
    if (!asked) return true;
    const from = this.roleOf(s);
    const to = asked.role;
    if (to === from || s.meta.pendingRole !== undefined || this.roleRefusalOf(s, to) !== null) return true;
    if (!roleWider(from, to)) {
      // Saved with the message when the turn's prompt enters the transcript (codex round 2), not before without it.
      this.applyRole(s, to, "words", { save: false });
      return true;
    }
    return this.askRoleFromWords(s, batch, from, to, asked.phrase);
  }

  /**
   * The ask before the turn for a wider role from the user's words (ROLE-204): false when the turn was stopped. The
   * batch is saved with the session and shown as waiting meanwhile (codex round 1): a restart keeps the message.
   */
  private async askRoleFromWords(s: LiveSession, batch: AgentMessage[], from: RoleId, to: RoleId, phrase: string): Promise<boolean> {
    const stop = new AbortController();
    s.cancelWordsAsk = () => stop.abort();
    s.preparing = batch;
    s.carried = [...batch];
    this.syncWaiting(s);
    try {
      const request: RoleSwitchRequest = { id: randomUUID(), toolCallId: "", from, to, reason: roleSwitchReason(phrase), at: Date.now(), source: "words" };
      // A yes applies at once, unless the model changed meanwhile to one too small for the role.
      const onYes = (): RoleRefusal | null => {
        const refusal = this.roleRefusalOf(s, to);
        if (refusal === null) this.applyRole(s, to, "words", { save: false });
        return refusal;
      };
      const outcome = await this.askRoleSwitch(s, request, onYes, stop.signal);
      return outcome !== "aborted" && !s.abortRequested && !s.deleted && !this.closed;
    } finally {
      s.cancelWordsAsk = undefined;
      s.preparing = undefined;
      // The batch stays waiting (`carried`) until it is in the transcript (codex round 2): the agent's `message_end`
      // takes each one out as it lands, `keepInTranscript` for a stopped turn.
    }
  }

  /**
   * Puts the agent's ask for a wider role to the user (ROLE-197) and waits in `waiting`, its run slot given away like
   * during a permission wait. Resolves with the answer once the turn has a slot again, or `aborted` when the turn is
   * stopped (or the session deleted, the daemon shut down). The ask dies with the daemon like a permission request.
   */
  private askRoleSwitch(s: LiveSession, request: RoleSwitchRequest, onYes: () => RoleRefusal | null, signal?: AbortSignal): Promise<RoleSwitchOutcome> {
    return new Promise((resolve) => {
      const onAbort = () => pending.settle("aborted");
      const pending: PendingRoleSwitch = {
        request,
        settle: (outcome) => {
          if (s.roleSwitch !== pending) return;
          s.roleSwitch = undefined;
          signal?.removeEventListener("abort", onAbort);
          delete s.meta.roleSwitchRequest;
          // A yes takes effect now, before the wait for a run slot (codex round 1); one whose role became unavailable
          // meanwhile is not applied, and the answer says so (ROLE-199).
          const refusal = outcome === "yes" ? onYes() : null;
          const unavailable = refusal ? roleUnavailableParams(request.to, refusal) : undefined;
          if (outcome !== "aborted") s.lastRoleSwitch = { requestId: request.id, decision: outcome, ...(unavailable ? { unavailable } : {}) };
          // Back to `running` also when stopped: the run settles and reports `stopped` by itself.
          if (s.meta.status === "waiting") this.setStatus(s, "running");
          this.emit({ t: "roleSwitchResolved", id: s.meta.id, requestId: request.id, outcome, ...(unavailable ? { unavailable } : {}) });
          void this.persist(s);
          if (outcome === "aborted") {
            s.parked = false;
            resolve(outcome);
            return;
          }
          // The turn goes on with the model: it waits for a run slot of its connection again.
          void this.reacquireSlot(s, signal).then(
            () => resolve(outcome),
            () => resolve(outcome),
          );
        },
      };
      s.roleSwitch = pending;
      s.meta.roleSwitchRequest = request;
      signal?.addEventListener("abort", onAbort, { once: true });
      this.setStatus(s, "waiting");
      this.emit({ t: "roleSwitchRequest", id: s.meta.id, request });
      // While the user thinks, the session does not use the model server: its run slot goes to others.
      s.parked = true;
      this.pump();
      // On disk as `waiting`: a restart brings the session back `stopped`, the ask gone.
      void this.persist(s);
    });
  }

  /**
   * Answers the agent's pending ask `requestId` of session `id` for a wider role (ROLE-197): `yes` or `no`.
   * `role_switch_request_gone` when nothing waits under that id. `repeated`: the same answer as the one just taken
   * (another client's, or this one's again); no new `roleSwitchResolved` goes out for it.
   */
  roleSwitchReply(id: string, requestId: string, decision: RoleSwitchDecision): "settled" | { repeated: RoleSwitchUnavailable | undefined } {
    if (decision !== "yes" && decision !== "no") throw new DaemonError("invalid_message");
    // A deleted session took its request with it (codex round 1): the late answer finds it gone.
    const s = this.sessions.get(id);
    const pending = s?.roleSwitch;
    if (!s || s.deleted || !pending || pending.request.id !== requestId) {
      // The same answer another client gave a moment before (codex round 1): taken already, no error.
      if (s && !s.deleted && s.lastRoleSwitch?.requestId === requestId && s.lastRoleSwitch.decision === decision) return { repeated: s.lastRoleSwitch.unavailable };
      throw new DaemonError("role_switch_request_gone", { id: String(id), requestId: String(requestId) });
    }
    pending.settle(decision);
    return "settled";
  }

  /** `skill_read` (ROLE-186): see `SkillReadHost`. */
  readRoleSkill(sessionId: string, name: string): { role: RoleId; skill: string; doc: string } {
    const s = this.live(sessionId);
    const role = s.meta.role ?? baseRole(sessionKindOf(s.meta));
    const skills = roleDef(role).skills;
    const skill = skills.find((k) => k.name === name);
    if (!skill) throw new Error(skills.length === 0 ? `Your role has no skills.` : `Unknown skill "${name}". Skills of your role: ${skills.map((k) => k.name).join(", ")}.`);
    return { role, skill: skill.name, doc: skill.doc };
  }

  /**
   * A request about to go out (TOOL-173): its prompt made for its context and its tools (pi's array of the run, which pi
   * also looks the calls up in) set in place to the session's.
   */
  private syncRequest(s: LiveSession, context: Context): void {
    // The roles of `role_switch` follow the model's window (ROLE-197, codex round 1): a model or profile change that
    // changes them makes the tools and the prompt again, also when nothing else did.
    if (this.roleSwitchStale(s)) this.composeTools(s);
    const prompt = this.promptOf(s, context.messages);
    if (prompt !== undefined) {
      s.agent.state.systemPrompt = prompt;
      context.systemPrompt = prompt;
    }
    const tools = s.agent.state.tools;
    if (!context.tools) return;
    if (tools.length === context.tools.length && tools.every((t, i) => t === context.tools![i])) return;
    context.tools.splice(0, context.tools.length, ...(tools as Context["tools"] & object));
  }

  /** `tools_enable` (TOOL-173): see `ToolsEnableHost`. */
  enableToolGroup(sessionId: string, name: string): { group: ToolGroupName; doc: string; already: boolean } {
    const s = this.live(sessionId);
    const available = this.availableGroups(s);
    if (!isToolGroupName(name)) throw new Error(`Unknown tool group "${name}". Groups: ${available.join(", ")}.`);
    if (!available.includes(name)) {
      const why = name === "web" && s.webTools.length > 0 ? " now: web search is off in the settings" : "";
      throw new Error(`The group "${name}" is not available in this session${why}. Groups: ${available.join(", ")}.`);
    }
    const already = (s.meta.toolGroups ?? []).includes(name);
    if (!already) this.turnOnGroups(s, [name]);
    return { group: name, doc: renderGroupDoc(name, this.promptContext(s)), already };
  }

  /**
   * Turns groups on in session `s` (TOOL-173): the ones it has and that are not on yet, after those that are. Clients
   * hear of it, and it is saved at once (a restart keeps it). `emit` false: a session being made, the caller tells the
   * clients and its first save keeps them.
   */
  private turnOnGroups(s: LiveSession, names: readonly ToolGroupName[], emit = true): void {
    if (!this.opts.toolGroups || s.deleted) return;
    // Only the groups the session has now (the web tools while web is on): a group turned on stays in the record.
    const possible = new Set(this.availableGroups(s));
    const current = s.meta.toolGroups ?? [];
    const add = names.filter((g, i) => possible.has(g) && !current.includes(g) && names.indexOf(g) === i);
    if (add.length === 0) return;
    s.meta.toolGroups = [...current, ...add];
    // A session being made: its usage goes out with its first `session` event, after `created`.
    this.composeTools(s);
    this.measureContext(s, emit);
    if (!emit) return;
    this.emit({ t: "session", session: { ...s.meta } });
    void this.persist(s);
  }

  /**
   * A message from the user (or the parent, for a chip) turns on the groups it asks for (TOOL-173): words and links by
   * `autoGroups`, and the preview's comments (`drawing`). No model call.
   */
  private autoEnableGroups(s: LiveSession, text: string): void {
    if (!this.opts.toolGroups) return;
    const add = autoGroups(text, new Set(this.availableGroups(s)));
    if (add.length > 0) this.turnOnGroups(s, add);
  }

  /**
   * The memory digest of a session (MEM-128): a chat's `owner.md` and latest other chats, a code session's (and a
   * chip's) project line and owner's short part. Undefined without memory.
   */
  private memoryDigest(meta: SessionMeta, contextWindow: number): string | undefined {
    const store = this.opts.memory;
    if (!store) return undefined;
    const owner = store.readOrEmpty("owner.md");
    if (meta.chat) {
      const chats = [...this.sessions.values()]
        .filter((o) => o.meta.chat && o.meta.id !== meta.id && !o.deleting && !o.deleted)
        .map((o) => ({ title: o.meta.title, at: o.meta.updatedAt, ...(o.meta.chapters ? { chapters: o.meta.chapters } : {}) }));
      return chatDigest({ owner, chats, window: contextWindow > 0 ? contextWindow : DEFAULT_CONTEXT_WINDOW });
    }
    return codeDigest({ owner, projects: store.readOrEmpty("projects.md"), project: meta.scratch ? "" : meta.repoRoot });
  }

  /**
   * The memory digest taken again at the start of a turn (MEM-128): what `memory_write` saved shows from the turn
   * after it. Within a turn the prompt stays as it was (follow-ups included).
   */
  /** A chat that is there (MEM-129): not a code session, not being deleted. */
  private chatOf(id: string): { title: string; messages: readonly AgentMessage[]; updatedAt: number } | undefined {
    const s = this.sessions.get(id);
    if (!s || !s.meta.chat || s.deleting || s.deleted) return undefined;
    return { title: s.meta.title, messages: s.agent.state.messages, updatedAt: s.meta.updatedAt };
  }

  private indexedChat(s: LiveSession): IndexedChat {
    return { id: s.meta.id, title: s.meta.title, updatedAt: s.meta.updatedAt, messages: s.agent.state.messages };
  }

  /** Every chat that is there, for the index. */
  private indexedChats(): IndexedChat[] {
    return [...this.sessions.values()].filter((s) => s.meta.chat && !s.deleting && !s.deleted).map((s) => this.indexedChat(s));
  }

  /** A change of the chat index: its failure is only logged (the search is a help, never a turn's failure). */
  private indexOp(op: () => void): void {
    if (!this.opts.chatIndex) return;
    try {
      op();
    } catch (err) {
      console.warn("[chat-index] update failed:", err instanceof Error ? err.message : err);
    }
  }

  /** Makes the chat index again from the chats (`memory.reindex`, MEM-129); vectors follow in the background. */
  reindexChats(): void {
    // The user's own command: a failure reaches them (the background updates only log theirs).
    this.opts.chatIndex?.clear();
    this.opts.chatIndex?.sync(this.indexedChats());
  }

  /** The chat index, when the daemon has one (MEM-129). */
  get chatIndex(): ChatIndex | undefined {
    return this.opts.chatIndex;
  }

  /** The memory files, when the daemon has them (MEM-128; the settings read and edit them, MEM-130). */
  get memoryStore(): MemoryStore | undefined {
    return this.opts.memory;
  }

  /** Whether the web tools are on now (WEB-135). */
  private webToolsOn(): boolean {
    return webOn(this.webSettingsNow());
  }

  /** The web settings as they are now; off without web tools. */
  private webSettingsNow(): WebSettings {
    return this.opts.web?.settings() ?? { enabled: false, searxngUrl: null };
  }

  /** The web tools and the prompt's web part as the settings are now (WEB-135); a turn under way keeps its own. */
  private refreshWeb(s: LiveSession): void {
    if (s.deleted) return;
    s.webSettings = this.webSettingsNow();
    const on = webOn(s.webSettings);
    if (on === s.webOn) return;
    s.webOn = on;
    this.applyTools(s);
  }

  /** The web settings changed (WEB-135): sessions between turns get the tools now, the others at their next turn. */
  webSettingsChanged(): void {
    for (const s of this.sessions.values()) if (!this.turnUnderWay(s)) this.refreshWeb(s);
  }

  // ---- WebToolsHost (WEB-135) ----

  webSettings(sessionId: string): WebSettings {
    return this.sessions.get(sessionId)?.webSettings ?? { enabled: false, searxngUrl: null };
  }

  get webNet(): WebToolsHost["webNet"] {
    const w = this.opts.web;
    if (!w) return undefined;
    return {
      ...(w.resolve ? { resolve: w.resolve } : {}),
      ...(w.dial ? { dial: w.dial } : {}),
      ...(w.fetchTimeoutMs !== undefined ? { fetchTimeoutMs: w.fetchTimeoutMs } : {}),
      ...(w.searchTimeoutMs !== undefined ? { searchTimeoutMs: w.searchTimeoutMs } : {}),
    };
  }

  /** A `web_fetch` card the user answered with yes (WEB-135). */
  private recordWebApproval(s: LiveSession, request: PermissionRequest): void {
    const raw = (request.args as { url?: unknown } | null | undefined)?.url;
    // `browser_navigate` (BRW-157): the URL as the window takes it, fragment included (its page reads it).
    const url = request.tool === BROWSER_NAVIGATE_TOOL ? browserNavigateTarget(raw).url : parseUrl(raw);
    if (!url) return;
    if (request.tool !== BROWSER_NAVIGATE_TOOL) url.hash = "";
    s.webConsented.set(url.href, request.toolCallId);
    if (!request.dangerous) return;
    const codes = new Set(request.reasons.map((r) => r.code));
    s.webApproved.push({ toolCallId: request.toolCallId, origin: url.origin, local: codes.has("web_local_address"), port: codes.has("web_port") });
  }

  webAllow(sessionId: string, toolCallId: string, url: URL): "all" | ((url: URL, what: Exception) => boolean) | undefined {
    const s = this.sessions.get(sessionId);
    if (!s) return undefined;
    // The call runs now: its consent is used up (a later call of the URL is asked about again).
    for (const [href, id] of s.webConsented) if (id === toolCallId) s.webConsented.delete(href);
    if (s.meta.permissionMode === "bypass") return "all";
    // The user saw this call's target on the card and let it through: that origin (not one a redirect picks), and only
    // what the card named. Used up here: a later call with the same id (some servers repeat them) gets nothing.
    const origin = url.origin;
    const mine = s.webApproved.filter((a) => a.toolCallId === toolCallId && a.origin === origin);
    if (mine.length === 0) return undefined;
    s.webApproved = s.webApproved.filter((a) => !mine.includes(a));
    const local = mine.some((a) => a.local);
    const port = mine.some((a) => a.port);
    return (u, what) => u.origin === origin && (what === "local" ? local : port);
  }

  browserAct(sessionId: string, request: BrowserActionRequest, signal?: AbortSignal): Promise<BrowserActionResult> {
    return this.browser.act(sessionId, request, { timeoutMs: this.opts.browserTimeoutMs ?? BROWSER_ACTION_TIMEOUT_MS, ...(signal ? { signal } : {}) });
  }

  /**
   * The tab (the one the call names, else the active one) and the document it shows now, from the window's `tabs`
   * (BRW-164); text for the model when there is none.
   */
  private async browserPin(s: LiveSession, args: unknown, signal?: AbortSignal): Promise<BrowserPin | string> {
    const answer = await this.browserAct(s.meta.id, { action: "tabs" }, signal);
    if (!answer.ok) return `The browser could not be reached (${answer.error.code}): nothing was done. ${answer.error.message}`;
    const named = (args as { tabId?: unknown } | null | undefined)?.tabId;
    const want = named !== undefined ? String(named) : answer.result.activeId;
    if (typeof want !== "string" || want === "") return "No tab is open: open a page with browser_navigate first.";
    const tabs = Array.isArray(answer.result.tabs) ? (answer.result.tabs as { id?: unknown; doc?: unknown; url?: unknown }[]) : [];
    const tab = tabs.find((t) => t && t.id === want);
    if (!tab) return `There is no tab ${want}: pick one from browser_tabs.`;
    // A window that cannot name the document (an app before BRW-164) could not keep the approval to it (codex round 1).
    if (typeof tab.doc !== "string" || tab.doc === "") return "The app window is too old to bind this action to the page the user approves: nothing was done. Ask the user to update the Code Gremlin app.";
    return { tabId: want, doc: tab.doc, ...(typeof tab.url === "string" && tab.url ? { url: tab.url.slice(0, 2048) } : {}) };
  }

  browserPinned(sessionId: string, toolCallId: string): BrowserPin | undefined {
    const s = this.sessions.get(sessionId);
    const pin = s?.browserPins.get(toolCallId);
    if (pin) s!.browserPins.delete(toolCallId);
    return pin;
  }

  browserVision(sessionId: string): boolean {
    const s = this.sessions.get(sessionId);
    return !!s && s.agent.state.model.input.includes("image");
  }

  browserConsumed(sessionId: string, toolCallId: string): void {
    const s = this.sessions.get(sessionId);
    if (!s) return;
    for (const [href, id] of s.webConsented) if (id === toolCallId) s.webConsented.delete(href);
    s.webApproved = s.webApproved.filter((a) => a.toolCallId !== toolCallId);
  }

  webTaint(sessionId: string, source: WebTaintSource): void {
    const s = this.sessions.get(sessionId);
    if (s) this.addTaint(s, [source]);
  }

  /**
   * Web data came into `s`'s context (WEB-137): its own read, or a message of another session that had some. Clients
   * get the new list at once; it is saved with the session's next save (and found again in the transcript on restore).
   */
  private addTaint(s: LiveSession, sources: readonly WebTaintSource[] | undefined): void {
    if (!sources || sources.length === 0 || s.deleted) return;
    const next = mergeTaint(s.meta.webTaint, sources);
    if (sameTaint(next, s.meta.webTaint)) return;
    if (next) s.meta.webTaint = next;
    else delete s.meta.webTaint;
    this.emit({ t: "session", session: { ...s.meta } });
    // A card already open was made without it (codex round 1): its call is checked with the taint from now, so its
    // «Всегда» goes (an answer to the old card is `permission_request_gone`).
    const pending = s.permission;
    if (pending && next) {
      pending.call.taint = taintReason(next);
      void this.recheckPermissions((x) => x === s, "rule");
    }
  }

  /**
   * The web data of `s`'s context found anew (WEB-137), after a compaction: what its view and its waiting messages
   * still hold. Nothing left: the session is clean again.
   */
  private retaint(s: LiveSession): void {
    const view = modelView(s.agent.state.messages, latestView(s.compactions));
    const next = deriveTaint([...view, ...s.pending, ...s.inAgentQueue, ...s.carried, ...(s.preparing ?? [])]);
    if (next) s.meta.webTaint = next;
    else delete s.meta.webTaint;
  }

  /** What a message from `s` to another session carries of its web data (WEB-137). */
  private outgoingTaint(s: LiveSession, via: MessageSource): WebTaintSource[] | undefined {
    return forwardTaint(s.meta.webTaint, via);
  }

  webSearched(sessionId: string, urls: string[]): void {
    const s = this.sessions.get(sessionId);
    if (s) for (const u of urls) s.webFound.add(u);
  }

  private refreshMemory(s: LiveSession): void {
    if (s.deleted) return;
    const next = this.memoryDigest(s.meta, s.agent.state.model.contextWindow);
    if (next === undefined || next === s.memory) return;
    s.memory = next;
    this.applyTools(s);
  }

  /**
   * Gathers the session's MCP tools for the next turn (`mcpTools`): servers added and `list_changed`
   * since show from this turn on. A failure leaves the turn without MCP tools.
   */
  private async refreshMcp(s: LiveSession): Promise<void> {
    const get = this.opts.mcpTools;
    if (!get) return;
    // A read-only review (REL-241) has no MCP tools: an MCP server may change anything. No server is started for it.
    if (s.meta.review) {
      s.mcp = undefined;
      s.described = [];
      this.applyTools(s);
      return;
    }
    const parent = s.meta.parentId ? this.sessions.get(s.meta.parentId) : undefined;
    // A stop ends the wait at once; a server start another session waits for goes on.
    const stopped = new Promise<"stopped">((resolve) => (s.cancelMcpWait = () => resolve("stopped")));
    try {
      const got = await Promise.race([
        get({ cwd: s.meta.cwd, sessionId: s.meta.id, ...(parent ? { parentCwd: parent.meta.cwd } : {}), ...placeOf(s.meta), ...(s.meta.mcpOff?.length ? { mcpOff: s.meta.mcpOff } : {}) }),
        stopped,
      ]);
      if (got === "stopped") return;
      // Code Mode: the session's own `mcp_describe`, which knows what fits as a direct tool (MCP-110).
      const code = got.code;
      s.mcp = code ? { ...got, tools: got.tools.map((t) => (t.name === MCP_DESCRIBE_TOOL ? createMcpDescribeTool(code, (found) => this.describePlan(s, found)) : t)) } : got;
      // The described tools the servers still have (MCP-110): a turn goes on with them after an outage or a
      // follow-up; a new turn starts without any (the last one cleared them at its end).
      s.described = s.described.filter((n) => got.direct?.has(n));
    } catch (err) {
      console.warn(`[sessions] ${s.meta.id}: no MCP tools this turn:`, err instanceof Error ? err.message : err);
      s.mcp = undefined;
      s.described = [];
    } finally {
      s.cancelMcpWait = undefined;
    }
    this.applyTools(s);
  }

  /**
   * Follow-ups sent while the run was being prepared sit in the agent's queue and in `inAgentQueue`.
   * A run that never starts keeps them in the transcript once (from `inAgentQueue`, at the run's end),
   * so the agent must not run them again on the next turn.
   */
  private dropAgentQueue(s: LiveSession): void {
    s.agent.clearAllQueues();
  }

  private recordFailure(s: LiveSession, message: string): void {
    const failure: AssistantMessage = {
      role: "assistant",
      content: [{ type: "text", text: "" }],
      api: s.agent.state.model.api,
      provider: s.agent.state.model.provider,
      model: s.agent.state.model.id,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "error",
      errorMessage: message,
      timestamp: Date.now(),
    };
    s.agent.state.messages.push(failure);
    this.measureContext(s);
  }

  /**
   * Saves the session, with `outcome` applied to the saved copy only. Resolves with the error
   * text when the save failed, else `null`.
   */
  private async persist(s: LiveSession, outcome?: RunOutcome): Promise<string | null> {
    const store = this.opts.store;
    // A subagent (CHIP-217) is never saved: what stays of it is its parent's `subagents` and its report there.
    if (!store || s.deleting || s.subagent) return null;
    // Taken now, so a later run's save (chained after this one) always wins. Prompts still
    // waiting for a slot go in as user messages: after a restart they are part of the history.
    // The daemon's own "continue" after an outage is not history until it runs: after a restart the
    // session is `stopped` and `resume` adds its own.
    const pending = s.pending.filter((m) => m !== s.autoResume);
    const record: SessionRecord = {
      ...s.meta,
      messages: [...s.agent.state.messages, ...(s.preparing ?? []), ...s.inAgentQueue, ...pending],
    };
    if (s.compactions.length > 0) record.compactions = s.compactions.map((r) => ({ ...r }));
    if (s.discardedUsage) record.discardedUsage = { ...s.discardedUsage };
    if (s.truncations.length > 0) record.truncations = s.truncations.map((r) => ({ ...r }));
    if (s.modelChanges.length > 0) record.modelChanges = s.modelChanges.map((r) => ({ ...r, from: { ...r.from }, to: { ...r.to } }));
    if (s.roleChanges.length > 0) record.roleChanges = s.roleChanges.map((r) => ({ ...r }));
    if (s.userChoseRole) record.userChoseRole = true;
    if (s.taskNotes.length > 0) record.taskNotes = s.taskNotes.map((n) => ({ ...n }));
    if (s.recapWeb?.length) record.recapWeb = s.recapWeb.map((x) => ({ ...x }));
    if (s.subagentNames.size > 0) record.subagentNames = [...s.subagentNames];
    if (s.parentOwes?.length) record.parentOwes = s.parentOwes.map(({ requestId, question, why }) => ({ requestId, question, ...(why ? { why } : {}) }));
    delete record.compacting;
    delete record.context;
    // REL-253 (1): daemons of protocol 56-60 do not know `ownServersOnly`, but read `localOnly` as "local connections only",
    // which is what it means. Saved with both and a mark, so such a daemon holds the session to local connections too.
    if (record.ownServersOnly && !record.localOnly) Object.assign(record, { localOnly: true, [OWN_SERVERS_MARK]: true });
    const id = s.meta.id;
    const stashed = outcome ? undefined : this.running.has(id) || this.queue.includes(id) ? undefined : s.savingOutcome;
    const applied = outcome ?? stashed;
    if (applied) this.applyOutcome(record, applied);
    const seq = s.runSeq;
    try {
      await this.storeOp(s.meta.id, () => store.save(record));
      if (stashed) this.stashedOutcomeSaved(s, stashed, seq);
      return null;
    } catch (err) {
      console.error(`failed to save session ${s.meta.id}:`, err);
      return err instanceof Error ? err.message : String(err);
    }
  }

  /**
   * A save wrote a run's pending outcome. If the run's own save already failed and nothing newer
   * happened since, the session shows `save_failed` although the outcome is on disk: show it.
   */
  private stashedOutcomeSaved(s: LiveSession, o: RunOutcome, seq: number): void {
    if (s.savingOutcome === o) {
      s.outcomeOnDisk = o;
      return;
    }
    const id = s.meta.id;
    if (s.deleted || s.runSeq !== seq || this.running.has(id) || this.queue.includes(id)) return;
    if (s.meta.status !== "error" || s.meta.error?.code !== "save_failed") return;
    this.applyOutcome(s.meta, o);
    this.touch(s, s.meta.updatedAt);
  }

  private emitMessage(s: LiveSession, m: AgentMessage): void {
    redactKey(m, s.apiKey);
    // The reply a stop cut short keeps who stopped it, in the transcript too (CHIP-030).
    if (m.role === "assistant" && m.stopReason === "aborted" && s.abortRequested && s.stopRequest) {
      (m as MarkedAssistantMessage).stop = s.stopRequest;
    }
    // A reply cut by the reply length limit (POLISH-243; an overflow came here as an error already): marked with its
    // length, saved with the transcript.
    if (m.role === "assistant" && m.stopReason === "length" && !(m as MarkedAssistantMessage).lengthCut) {
      const cut = replyLengthCut(m, this.replyLimit(s));
      if (cut) (m as MarkedAssistantMessage).lengthCut = cut;
    }
    // Its MCP calls keep their server and tool (MCP-055): a name `mcp__a_b__c` does not tell them apart.
    if (m.role === "assistant" && s.mcp) {
      const refs: Record<string, McpToolRef> = {};
      const byPlace: (McpToolRef | null)[] = [];
      for (const c of m.content) {
        if (c.type !== "toolCall") continue;
        const ref = s.mcp.calls.get(c.name);
        byPlace.push(ref ? { server: ref.server, tool: ref.tool } : null);
        if (ref) refs[c.id] = { server: ref.server, tool: ref.tool };
      }
      if (Object.keys(refs).length > 0) Object.assign(m as MarkedAssistantMessage, { mcp: refs, mcpCalls: byPlace });
    }
    s.emitted.add(m);
    const message = toChatMessage(m, s.agent.state.model.baseUrl);
    if (message && !s.deleted) this.emit({ t: "message", id: s.meta.id, message: this.withGeneratedData(s, message) });
  }

  private onAgentEvent(s: LiveSession, event: AgentEvent): void {
    // Out of the agent's queue now (POLISH-244): `removeWaiting` cannot take it back any more.
    if (event.type === "message_start") s.agent.taken(event.message);
    if (s.deleted) return;
    const id = s.meta.id;
    switch (event.type) {
      case "message_start":
        if (event.message.role === "assistant") this.emit({ t: "streamStart", id });
        // A user message (a prompt, a follow-up mid-run, a parent's message to a chip): repeats count from
        // one again, and a stop the guard had marked is off, so the model answers the message (MCP-056).
        if (event.message.role === "user") {
          s.loop.reset();
          s.cutReplies = 0;
          s.loopStop = undefined;
        }
        break;
      case "message_update": {
        const e = event.assistantMessageEvent;
        if (isOutput(e)) this.settleModel(s);
        if (s.request && isOutput(e)) {
          const now = Date.now();
          s.request.firstTokenAt ??= now;
          s.request.lastOutputAt = now;
        }
        if (e.type === "text_delta") this.emit({ t: "delta", id, kind: "text", delta: e.delta });
        else if (e.type === "thinking_delta") this.emit({ t: "delta", id, kind: "thinking", delta: e.delta });
        else s.toolProgress.event(e);
        break;
      }
      case "message_end": {
        s.toolProgress.reset();
        this.questionSeen(event.message);
        const queued = s.inAgentQueue.indexOf(event.message);
        if (queued >= 0) s.inAgentQueue.splice(queued, 1);
        s.steered.delete(event.message);
        const carried = s.carried.indexOf(event.message);
        if (carried >= 0) s.carried.splice(carried, 1);
        this.emitMessage(s, event.message);
        // Taken by the agent: an ordinary message from now on (POLISH-121).
        this.syncWaiting(s);
        // A reply brings the server's count; a prompt or a tool result adds to it (PANEL-090).
        this.measureContext(s);
        // Checkpoint when a turn starts (the prompt or a follow-up is in the transcript, status
        // `running`): after a crash the session comes back `stopped` with the user's text.
        // And after each tool call: its effects are on disk, so the transcript of them must be too
        // (pi closes the calls of a batch cut short with placeholder results).
        if (event.message.role === "user" || event.message.role === "toolResult") void this.persist(s);
        // A turn summary is the session's recap from now on (CHAT-100).
        if (event.message.role === "toolResult" && event.message.toolName === TURN_SUMMARY_TOOL && !event.message.isError) {
          const summary = summaryOf(event.message.details);
          const recap = summary ? makeRecap(summary.changed) : "";
          if (recap && recap !== s.meta.recap) {
            s.meta.recap = recap;
            this.touch(s);
          }
        }
        if (event.message.role === "assistant") {
          // The request's reply ended (POLISH-083). A failed reply the daemon made itself had no request.
          if (s.request) {
            const { tokens, estimated } = outputTokensOf(event.message);
            s.turnRequests.push({ ...s.request, endAt: Date.now(), outputTokens: tokens, estimated });
            s.request = undefined;
          }
          this.countLoop(s, event.message);
          // Once the turn has a summary, its `changed` is the recap (CHAT-100): a closing reply does not replace it.
          const recap = currentSummary(s.agent.state.messages, s.runStart) ? "" : makeRecap(assistantText(event.message));
          if (recap) s.meta.recap = recap;
          const usage = usageOf(event.message);
          if (usage) s.meta.usage = addUsage(s.meta.usage ?? zeroUsage(), usage);
          if (recap || usage) this.touch(s);
        }
        break;
      }
      case "tool_execution_start": {
        const ref = s.mcp?.calls.get(event.toolName);
        this.emit({ t: "toolStart", id, toolCallId: event.toolCallId, name: event.toolName, args: event.args, ...(ref ? { mcp: { server: ref.server, tool: ref.tool } } : {}) });
        break;
      }
    }
  }
}

// ---- pure helpers ----

/**
 * The arguments of the call `id` that the result at `index` answers: in the assistant message before it. Ids
 * may repeat in one reply (or be ""): the n-th result with an id answers the n-th call with it (astra round 1).
 */
function callArgs(messages: readonly AgentMessage[], index: number, id: string): Record<string, unknown> | undefined {
  let nth = 0;
  for (let i = index - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role === "toolResult") {
      if (m.toolCallId === id) nth++;
      continue;
    }
    if (m.role !== "assistant") return undefined;
    const calls = (m as AssistantMessage).content.filter((c) => c.type === "toolCall" && c.id === id);
    const call = calls[nth];
    return call?.type === "toolCall" ? call.arguments : undefined;
  }
  return undefined;
}

/** The connection the message at transcript index `at` was made on, by the model changes (POLISH-085). */
function connectionAt(changes: readonly ModelChangeRecord[], at: number): string {
  let made = changes[0]!.from.connectionId;
  for (const c of changes) {
    if (c.at > at) break;
    made = c.to.connectionId;
  }
  return made;
}

/** A compaction as a transcript entry (M6). */
function compactionMessage(r: CompactionRecord): ChatMessage {
  return { role: "compaction", compaction: compactionInfo(r), timestamp: r.timestamp };
}

/** What pi's default `convertToLlm` keeps: the roles providers know. */
function isLlmMessage(m: AgentMessage): m is Message {
  return m.role === "user" || m.role === "assistant" || m.role === "toolResult";
}

/** A failed compaction's error for clients: the method's own code, else `compaction_failed`. */
function compactionError(err: unknown, method: string, apiKey: string | undefined): UserError {
  const e: UserError =
    err instanceof DaemonError ? toUserError(err) : { code: "compaction_failed", params: { method, reason: "llm_error" }, detail: err instanceof Error ? err.message : String(err) };
  if (e.detail) e.detail = redactText(e.detail, apiKey);
  return e;
}

/** A stream event that carries no output yet: the start, an opened block, an empty delta or an empty block's end. */
function noOutput(e: AssistantMessageEvent): boolean {
  switch (e.type) {
    case "start":
    case "text_start":
    case "thinking_start":
      return true;
    case "text_delta":
    case "thinking_delta":
      return e.delta === "";
    case "text_end":
    case "thinking_end":
      return e.content === "";
    default:
      return false;
  }
}

/** A reply the server cut to its window: stopped at `length` with no output and the window full (COMPACT-062). */
function silentOverflow(e: AssistantMessageEvent, window: number): boolean {
  return e.type === "done" && e.message.stopReason === "length" && isContextOverflow(e.message, window);
}

/** That reply as the error it is: the turn ends with `context_overflow`, not an empty success. */
function overflowError(e: Extract<AssistantMessageEvent, { type: "done" }>, window: number): AssistantMessageEvent {
  const errorMessage = `the request filled the ${window}-token window: the prompt is greater than the context length (the server stopped at length with no output)`;
  return { type: "error", reason: "error", error: { ...e.message, stopReason: "error", errorMessage } };
}

/** A summary message of a view without the connection's key; other messages as they are. */
function redactSummary(m: AgentMessage, apiKey: string | undefined): AgentMessage {
  if (!(m as SummaryMark).compactionSummary || typeof (m as { content?: unknown }).content !== "string") return m;
  const text = (m as { content: string }).content;
  const clean = redactText(text, apiKey);
  return clean === text ? m : ({ ...m, content: clean } as AgentMessage);
}

/** `text` without the connection's key (some gateways echo it in their errors). */
function redactText(text: string, apiKey: string | undefined): string {
  return apiKey && text.includes(apiKey) ? text.split(apiKey).join("[api key]") : text;
}

/** Token counts from a saved record (checked like a reply's). */
function usageOfCounts(u: TokenUsage): TokenUsage {
  return { input: count(u.input), output: count(u.output), cacheRead: count(u.cacheRead), cacheWrite: count(u.cacheWrite), totalTokens: count(u.totalTokens) };
}

/**
 * The profile's repeat penalty on a request (POLISH-088): `repeat_penalty` in the body of a Chat request.
 * `RunSettings` has it only for a local Chat connection; any other API never gets it.
 */
function withRepeatPenalty(request: SimpleStreamOptions, model: Model<any>, penalty: number | undefined): void {
  if (penalty === undefined || model.api !== "openai-completions") return;
  const own = request.onPayload;
  request.onPayload = async (payload, m) => {
    const body = ((await own?.(payload, m)) ?? payload) as Record<string, unknown>;
    return { ...body, repeat_penalty: penalty };
  };
}

/** A model reply that fails at once with `errorMessage`, without asking the server (a stopped loop). */
function failedReply(model: Model<any>, errorMessage: string) {
  const stream = createAssistantMessageEventStream();
  const message: AssistantMessage = {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "error",
    errorMessage,
    timestamp: Date.now(),
  };
  queueMicrotask(() => {
    stream.push({ type: "error", reason: "error", error: message });
    stream.end();
  });
  return stream;
}

/** A chip that counts toward the parent's limit (SPEC 5.2). */
function isActive(status: SessionStatus): boolean {
  return status === "queued" || status === "running" || status === "waiting";
}

/**
 * The first line the model reads in a message from another session (TALK-120, SPEC 5.2, 5.3):
 * `[from parent "Title" (id X)]` in a chip, `[from task "Title" (id X)]` in a parent. The title is quoted
 * as JSON, so a quote or a bracket in it cannot end the mark early. Model-facing, so English.
 */
export function sourceMarker(src: MessageSource): string {
  const who = src.kind === "parent" ? "parent" : src.subagent ? "subagent" : "task";
  return `[from ${who} ${JSON.stringify(src.title.replace(/\s+/g, " ").trim())} (id ${src.sessionId})]`;
}

/** `text` as the model reads it: the source mark on its own line, then the message. */
export function withSourceMarker(src: MessageSource, text: string): string {
  return `${sourceMarker(src)}\n${text}`;
}

/** The source of a message from parent session `meta` to its chip. */
function parentSource(meta: SessionMeta): MessageSource {
  return { kind: "parent", sessionId: meta.id, title: meta.title };
}

/** The source of a chip's report in its parent. */
function chipSource(o: TaskReportOrigin): MessageSource {
  return { kind: "chip", sessionId: o.taskId, title: o.title };
}

/** A saved source the client can read (records come from disk). */
function isMessageSource(v: unknown): v is MessageSource {
  if (typeof v !== "object" || v === null) return false;
  const x = v as Partial<MessageSource>;
  return (x.kind === "parent" || x.kind === "chip") && typeof x.sessionId === "string" && typeof x.title === "string";
}

/**
 * What the parent's agent reads after the source mark when its chip asks it a question (`ask_parent`, TALK-121).
 * Model-facing, so English.
 */
export function taskQuestionText(o: Extract<MessageOrigin, { kind: "taskQuestion" }>, taskId: string): string {
  const lines = ["The task asks you a question and waits for your answer (its turn is blocked until then):", o.question];
  if (o.options.length > 0) lines.push("Options:", ...o.options.map((x, i) => `${i + 1}. ${x}`));
  lines.push(
    `Answer with message_task to this task (id ${taskId}): your message becomes the answer, in your own words or an ` +
      "option. If the decision is the user's or you do not know, ask the user with ask_user first, then answer the task.",
  );
  return lines.join("\n");
}

/**
 * What the parent's agent reads after the source mark for a chip's progress note (`notify_parent`, TALK-122).
 * Model-facing, so English.
 */
export function taskNoteText(text: string): string {
  return `A progress note from the task (it goes on working and waits for no answer):\n${text}`;
}

/** The waiting note a message of `takeNotes` was made of (TALK-122); none for another message. */
function noteOf(m: AgentMessage): TaskNote[] {
  const o = (m as MarkedUserMessage).origin;
  const web = (m as MarkedUserMessage).web;
  return o?.kind === "taskNote" ? [{ taskId: o.taskId, title: o.title, text: o.text, at: m.timestamp, ...(web ? { web } : {}) }] : [];
}

/** A saved `SessionMeta.parentNote` the client can read (TALK-122). */
function isParentNote(v: unknown): v is { text: string; at: number } {
  if (typeof v !== "object" || v === null) return false;
  const x = v as { text?: unknown; at?: unknown };
  return typeof x.text === "string" && typeof x.at === "number" && Number.isFinite(x.at);
}

/**
 * Saved `SessionRecord.parentOwes` (TALK-123), each closed as stopped (a wait does not survive a restart). Seen
 * once all sessions are back, if the parent's history has the question (`restore`).
 */
function restoreParentOwes(v: unknown): ParentOwed[] {
  if (!Array.isArray(v)) return [];
  return v.flatMap((n: unknown): ParentOwed[] => {
    if (typeof n !== "object" || n === null) return [];
    const x = n as Partial<ParentOwed>;
    if (typeof x.requestId !== "string" || typeof x.question !== "string") return [];
    return [{ requestId: x.requestId, question: x.question, why: x.why === "user" ? "user" : "stopped" }];
  });
}

/** Saved notes of a parent's chips (TALK-122): only well-formed ones, in order. */
function restoreTaskNotes(v: unknown): TaskNote[] {
  if (!Array.isArray(v)) return [];
  return v.flatMap((n: unknown): TaskNote[] => {
    if (typeof n !== "object" || n === null) return [];
    const x = n as Partial<TaskNote>;
    if (typeof x.taskId !== "string" || typeof x.title !== "string" || typeof x.text !== "string" || typeof x.at !== "number" || !Number.isFinite(x.at)) return [];
    const web = restoreTaint(x.web);
    return [{ taskId: x.taskId, title: x.title, text: x.text, at: x.at, ...(web ? { web } : {}) }];
  });
}

/** What the parent's agent reads after the source mark when a chip's turn ends (SPEC 5.3). Model-facing, so English. */
export function taskReportText(o: TaskReportOrigin): string {
  const how =
    o.status === "done"
      ? "finished"
      : o.status === "error"
        ? "failed"
        : o.status === "deleted"
          ? "was deleted by the user (it is gone: do not message it)"
          : "was stopped by the user";
  const lines = [`The task ${how}${o.branch ? `, branch ${o.branch}` : ""}.`];
  if (o.error) lines.push(`Error: ${o.error.code}${o.error.detail ? ` (${o.error.detail})` : ""}`);
  if (o.lengthCut) lines.push(lengthCutText(o.lengthCut));
  const label = o.status === "deleted" ? "Last result" : "Result";
  lines.push(o.recap ? `${label}:\n${o.recap}` : "No result text.");
  return lines.join("\n");
}

/** Most visible characters of a cut reply that still count as «the whole limit went to reasoning» (POLISH-243). */
export const REASONING_CUT_TEXT_MAX = 200;

/**
 * Whether pi asks `model` for adaptive thinking (REL-242): the model decides how much to think inside the reply length. The
 * rule of `supportsAdaptiveThinking` in pi-ai's Anthropic and Bedrock providers (not exported there): the id, for Bedrock
 * the name too (an inference profile's ARN does not name the model).
 */
export function adaptiveThinking(model: Model<any>): boolean {
  const names = model.api === "bedrock-converse-stream" ? [model.id, model.name] : [model.id];
  return names.some((n) => /(opus-4[-.][67]|sonnet-4[-.]6)/.test(model.api === "bedrock-converse-stream" ? n.toLowerCase().replace(/[\s_.:]+/g, "-") : n));
}

/**
 * The length cut of reply `m` that stopped at `length` (POLISH-243): its tokens (the server's count of its output, else
 * `limit`), and whether the limit went to reasoning (thinking, no tool call, at most `REASONING_CUT_TEXT_MAX` visible
 * characters). Reasoning a server left in the text (`<think>`, closed or cut) is thinking, not visible text (REL-242). Undefined for a reply with a tool call: the turn went on with it, nothing ended there.
 */
export function replyLengthCut(m: AssistantMessage, limit: number | undefined): LengthCut | undefined {
  if (m.content.some((c) => c.type === "toolCall")) return undefined;
  const cut: LengthCut = {};
  const output = m.usage?.output;
  const tokens = typeof output === "number" && Number.isSafeInteger(output) && output > 0 ? output : limit;
  if (tokens !== undefined && Number.isSafeInteger(tokens) && tokens > 0) cut.tokens = tokens;
  let text = "";
  // A signed reasoning block counts without its text: some servers send none (codex round 2).
  let thought = false;
  for (const c of m.content) {
    if (c.type === "text") text += c.text;
    else if (c.type === "thinking" && (c.thinking.trim() || c.thinkingSignature)) thought = true;
  }
  const inline = splitInlineThinking(text);
  if ((thought || inline.thinking) && inline.text.length <= REASONING_CUT_TEXT_MAX) cut.reasoning = true;
  return cut;
}

/** A saved length cut (POLISH-243) the client can read: records come from disk. One with a bad field is no cut (REL-242). */
export function lengthCutOf(x: unknown): LengthCut | undefined {
  if (!x || typeof x !== "object" || Array.isArray(x)) return undefined;
  const c = x as { tokens?: unknown; reasoning?: unknown };
  const cut: LengthCut = {};
  if (c.tokens !== undefined) {
    if (typeof c.tokens !== "number" || !Number.isSafeInteger(c.tokens) || c.tokens <= 0) return undefined;
    cut.tokens = c.tokens;
  }
  if (c.reasoning !== undefined) {
    if (c.reasoning !== true) return undefined;
    cut.reasoning = true;
  }
  return cut;
}

/** The line of a chip's report about a reply cut by the length limit (POLISH-243). Model-facing, so English. */
export function lengthCutText(c: LengthCut): string {
  const limit = c.tokens !== undefined ? ` (${c.tokens} tokens)` : "";
  return c.reasoning
    ? `The reply hit the reply length limit${limit}: the model spent the whole limit on reasoning, so the result below is cut or missing.`
    : `The reply hit the reply length limit${limit}: the result below is cut mid-reply.`;
}

function stopInfo(reason: StopReasonCode): StopInfo {
  return { reason, at: Date.now() };
}

/** A saved stop mark the client can read (records come from disk). */
function isStopInfo(v: unknown): v is StopInfo {
  if (typeof v !== "object" || v === null) return false;
  const x = v as Partial<StopInfo>;
  return typeof x.reason === "string" && isDateValue(x.at);
}

/**
 * A folder from the client as an absolute path. Blank is `cwd_required`; otherwise used exactly as
 * given. Absolute from the start: a relative folder would point elsewhere after a daemon restart.
 * Joined, not `path.resolve`: it folds `link/..` by text, while the filesystem (and the tools) follow
 * the link first.
 */
function absolutePath(raw: unknown): string {
  const path = typeof raw === "string" ? raw : "";
  if (!path.trim()) throw new DaemonError("cwd_required");
  return paths.resolve(process.cwd(), path);
}

/** The result of a call that did not run: the folder of a session without a folder was replaced. */
function scratchReplacedText(cwd: string): string {
  return `The session's folder ${cwd} was replaced (a link or a file is in its place): the call did not run.`;
}

/**
 * The own folder of a session without a folder, ready for its tools: made (empty) when missing; a symlink or a
 * file in its place is `scratch_failed` (the agent must never work in another folder through it).
 */
function ensureScratchFolder(dir: string): void {
  // The scratch folder itself is the daemon's too: a link there would take the session elsewhere (POLISH-084).
  let root: ReturnType<typeof lstatSync> | undefined;
  try {
    root = lstatSync(dirname(dir));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new DaemonError("scratch_failed", { path: dir }, err instanceof Error ? err.message : String(err));
    }
  }
  if (root && (root.isSymbolicLink() || !root.isDirectory())) throw new DaemonError("scratch_failed", { path: dir }, "the scratch folder is not a folder of its own");
  let st: ReturnType<typeof lstatSync> | undefined;
  try {
    st = lstatSync(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new DaemonError("scratch_failed", { path: dir }, err instanceof Error ? err.message : String(err));
    }
  }
  if (st && (st.isSymbolicLink() || !st.isDirectory())) throw new DaemonError("scratch_failed", { path: dir }, "not a folder of its own");
  // Its files may be beside it since a delete that did not go through (Windows): an empty one would hide them.
  returnMovedFolder(dir);
  if (st) return;
  try {
    mkdirSync(dir, { recursive: true });
  } catch (err) {
    throw new DaemonError("scratch_failed", { path: dir }, err instanceof Error ? err.message : String(err));
  }
}

/** The store checks only the id; a record must also carry what `attach` needs. */
function isRestorable(r: SessionRecord): boolean {
  const x = r as Partial<SessionRecord>;
  return (
    // A chat session has no folder (POLISH-113): its saved `cwd` is never used; every other one has one.
    (x.chat === true || (typeof x.cwd === "string" && x.cwd !== "")) &&
    typeof x.model === "object" &&
    x.model !== null &&
    typeof x.model.modelId === "string" &&
    typeof x.status === "string" &&
    typeof x.title === "string" &&
    typeof x.recap === "string" &&
    isDateValue(x.createdAt) &&
    isDateValue(x.updatedAt) &&
    (x.messages === undefined || (Array.isArray(x.messages) && x.messages.every(isRestorableMessage)))
  );
}

/** A number that `new Date()` turns into a real date (clients format it). */
function isDateValue(v: unknown): boolean {
  return typeof v === "number" && !Number.isNaN(new Date(v).getTime());
}

/** What `snapshot` and pi read from a saved message of a known role. Other roles are not shown. */
function isRestorableMessage(m: unknown): boolean {
  if (typeof m !== "object" || m === null) return false;
  const x = m as { role?: unknown; content?: unknown; toolCallId?: unknown; errorMessage?: unknown };
  if (typeof x.role !== "string") return false;
  const parts = (c: unknown): boolean =>
    Array.isArray(c) && c.every((p) => typeof p === "object" && p !== null && typeof (p as { type?: unknown }).type === "string");
  switch (x.role) {
    case "user":
      return typeof x.content === "string" || parts(x.content);
    case "assistant":
      return parts(x.content) && (x.errorMessage === undefined || typeof x.errorMessage === "string");
    case "toolResult":
      return typeof x.toolCallId === "string" && parts(x.content);
    default:
      return true;
  }
}

function findLast<T, S extends T>(arr: readonly T[], pred: (x: T) => x is S): S | undefined {
  for (let i = arr.length - 1; i >= 0; i--) {
    const x = arr[i]!;
    if (pred(x)) return x;
  }
  return undefined;
}

function textOf(content: string | readonly { type: string; text?: string }[]): string {
  if (typeof content === "string") return content;
  return content
    .filter((c) => c.type === "text")
    .map((c) => c.text ?? "")
    .join("");
}

/**
 * Takes the connection's API key out of a failed reply's error text before it is shown or saved: some
 * gateways echo the credential in their auth errors. Any key, however short: an odd word in an error
 * text costs less than a leaked key.
 */
function redactKey(m: AgentMessage, apiKey: string | undefined): void {
  if (!apiKey || m.role !== "assistant") return;
  if (m.errorMessage?.includes(apiKey)) m.errorMessage = m.errorMessage.split(apiKey).join("[api key]");
}

function assistantText(m: AssistantMessage): string {
  return textOf(m.content);
}

/** The user-facing error of a failed or stopped reply, if any. */
function messageError(m: AssistantMessage, llmUrl: string): UserError | undefined {
  if (m.stopReason === "aborted") return { code: "aborted" };
  if (m.stopReason === "error") {
    // Too long for the model's window, also after a compaction and a second try (M6).
    if (!isOwnError(m.errorMessage) && isContextOverflow(m)) {
      const detail = m.errorMessage?.trim();
      return detail ? { code: "context_overflow", detail } : { code: "context_overflow" };
    }
    return llmError(m.errorMessage, llmUrl);
  }
  return undefined;
}

export function makeTitle(prompt: string): string {
  const line = prompt.split("\n").find((l) => l.trim())?.trim() ?? "";
  return line.length > TITLE_MAX_CHARS ? `${line.slice(0, TITLE_MAX_CHARS - 3).trimEnd()}...` : line;
}

/** A title the user typed: one line, trimmed. Empty means none was given. */
export function normalizeTitle(title: unknown): string {
  return typeof title === "string" ? title.replace(/[\r\n]+/g, " ").trim() : "";
}

/** First non-empty lines of a reply (SPEC 5.3: `recap`). */
export function makeRecap(text: string): string {
  const lines = text
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, RECAP_MAX_LINES)
    .join("\n");
  return lines.length > RECAP_MAX_CHARS ? `${lines.slice(0, RECAP_MAX_CHARS - 3).trimEnd()}...` : lines;
}

/**
 * The request's context with every earlier message sent the way it was sent before (CONN-044), so a
 * prompt cache keeps matching the start of the request. pi's Messages provider marks the last user message
 * for the cache by turning a text into a block list; the next turn the same message went as plain text,
 * which changed the start of the request. Every user text goes as a block list there, marked or not.
 * (pi's Chat markers can also land on an assistant text, which pi always sends as plain text: only a
 * change in pi could keep that one as it was.)
 */
/** The direct tools of the MCP tools the session described this turn (MCP-110), oldest first. */
function describedTools(s: LiveSession): AgentTool<any>[] {
  const direct = s.mcp?.direct;
  if (!direct) return [];
  return s.described.map((n) => direct.get(n)).filter((t): t is AgentTool<any> => t !== undefined);
}

/**
 * The groups whose rules a `tools_enable` result among `messages` gives the model (TOOL-173): the result as it was made,
 * not one a cut or a compaction shortened (it keeps its details, but no longer the rules).
 */
export function enabledByResult(messages: readonly { role: string }[]): Set<ToolGroupName> {
  const out = new Set<ToolGroupName>();
  for (const m of messages) {
    if (m.role !== "toolResult") continue;
    const r = m as { toolName?: string; isError?: boolean; content?: unknown; details?: { group?: unknown; doc?: unknown; chars?: unknown } };
    if (r.toolName !== TOOLS_ENABLE_TOOL || r.isError || r.details?.doc !== true || !isToolGroupName(r.details.group)) continue;
    const text = Array.isArray(r.content) ? r.content.map((c: { type?: string; text?: string }) => (c.type === "text" ? (c.text ?? "") : "")).join("") : "";
    if (typeof r.details.chars === "number" && text.length === r.details.chars) out.add(r.details.group);
  }
  return out;
}

/**
 * The tools of a request as the session has them now (MCP-110): pi takes the agent's tools once, at the start
 * of a run, and looks a call's tool up in that same array, so the described tools go into it (in place) before
 * each request, and the ones no longer described leave it.
 */
function syncDescribed(s: LiveSession, tools: AgentTool<any>[] | Context["tools"]): void {
  const direct = s.mcp?.direct;
  if (!direct || !tools) return;
  const all = new Set<unknown>(direct.values());
  const next = [...tools.filter((t) => !all.has(t)), ...describedTools(s)];
  if (next.length === tools.length && next.every((t, i) => t === tools[i])) return;
  tools.splice(0, tools.length, ...(next as typeof tools));
}

export function stableContext(model: Model<any>, context: Context): Context {
  // Chat with Anthropic markers (Claude on OpenRouter) marks the same way.
  const marks = model.api === "anthropic-messages" || (model.api === "openai-completions" && (model.compat as { cacheControlFormat?: string } | undefined)?.cacheControlFormat === "anthropic");
  if (!marks) return context;
  if (!context.messages.some((m) => m.role === "user" && typeof m.content === "string")) return context;
  return {
    ...context,
    messages: context.messages.map((m) =>
      m.role === "user" && typeof m.content === "string" ? { ...m, content: [{ type: "text" as const, text: m.content }] } : m,
    ),
  };
}

function zeroUsage(): TokenUsage {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 };
}

/** A count from a message (records come from disk): a finite number not below zero, else 0. */
function count(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0;
}

/** The token counts of an assistant message (pi-ai `usage`), prompt cache included. Absent: none known. */
export function usageOf(m: AgentMessage): TokenUsage | undefined {
  if (m.role !== "assistant") return undefined;
  const u = (m as AssistantMessage).usage as Partial<AssistantMessage["usage"]> | undefined;
  if (!u || typeof u !== "object") return undefined;
  return {
    input: count(u.input),
    output: count(u.output),
    cacheRead: count(u.cacheRead),
    cacheWrite: count(u.cacheWrite),
    totalTokens: count(u.totalTokens),
  };
}

function addUsage(a: TokenUsage, b: TokenUsage): TokenUsage {
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite: a.cacheWrite + b.cacheWrite,
    totalTokens: a.totalTokens + b.totalTokens,
  };
}

/** The tokens of every reply in `messages` (`SessionMeta.usage`). */
export function sumUsage(messages: readonly AgentMessage[]): TokenUsage {
  let sum = zeroUsage();
  for (const m of messages) {
    const u = usageOf(m);
    if (u) sum = addUsage(sum, u);
  }
  return sum;
}

/** The calls of a `script` result (its details, from disk too: checked field by field). */
function scriptCalls(details: unknown): NestedToolCall[] {
  const calls = (details as { calls?: unknown } | null)?.calls;
  if (!Array.isArray(calls)) return [];
  const out: NestedToolCall[] = [];
  for (const c of calls as Partial<NestedToolCall>[]) {
    if (!c || typeof c.id !== "string" || typeof c.name !== "string" || typeof c.args !== "string" || typeof c.ok !== "boolean") continue;
    const call: NestedToolCall = { id: c.id, name: c.name, args: c.args, ok: c.ok };
    if (typeof c.error === "string") call.error = c.error;
    const ref = mcpRefOf(c.mcp);
    if (ref) call.mcp = ref;
    if (typeof c.result === "string") call.result = c.result;
    if (typeof c.resultBytes === "number" && Number.isFinite(c.resultBytes)) call.resultBytes = c.resultBytes;
    out.push(call);
  }
  return out;
}

/** A server and tool read back from disk (checked field by field). */
/** Params of `tool_loop`: the pi name and the count, for a direct MCP call its server and tool, for cut replies why. */
function loopParams(loop: { tool: string; count: number; mcp?: McpToolRef; cut?: boolean }): Params {
  return { tool: loop.tool, count: loop.count, ...(loop.cut ? { reason: "length" } : {}), ...(loop.mcp ? { server: loop.mcp.server, mcpTool: loop.mcp.tool } : {}) };
}

function mcpRefOf(v: unknown): McpToolRef | undefined {
  const r = v as Partial<McpToolRef> | null | undefined;
  return r && typeof r === "object" && typeof r.server === "string" && typeof r.tool === "string" ? { server: r.server, tool: r.tool } : undefined;
}

/** The images `image_generate` saved in a session (IMG-202), by its successful results. */
function generatedImages(messages: readonly AgentMessage[]): { name: string; mimeType: string }[] {
  const out: { name: string; mimeType: string }[] = [];
  for (const m of messages) {
    if (m.role !== "toolResult" || m.toolName !== IMAGE_GENERATE_TOOL || m.isError) continue;
    const d = imageGenerateDetailsOf(m.details);
    if (d) out.push({ name: d.name, mimeType: d.mimeType });
  }
  return out;
}

/** Image types a client shows from base64 (raster only: no SVG). */
const SHOWN_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

/** The images of a tool result for clients (MCP-055): bounded in number and size; the rest named only. */
export function resultImages(content: readonly { type: string; data?: unknown; mimeType?: unknown }[]): ToolResultImage[] {
  const out: ToolResultImage[] = [];
  let total = 0;
  for (const c of content) {
    if (c.type !== "image" || out.length >= MAX_RESULT_IMAGES) continue;
    const data = typeof c.data === "string" ? c.data : "";
    // The server's text, bounded: a type that is not a short `type/subtype` goes as "" (unknown).
    const raw = typeof c.mimeType === "string" ? c.mimeType.toLowerCase() : "";
    const mimeType = raw.length <= 100 && /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(raw) ? raw : "";
    const image: ToolResultImage = { mimeType, bytes: Math.floor((data.length * 3) / 4) };
    const fits = data.length > 0 && data.length <= MAX_RESULT_IMAGE_BASE64 && total + data.length <= MAX_RESULT_IMAGES_BASE64;
    if (fits && SHOWN_IMAGE_TYPES.has(mimeType) && /^[A-Za-z0-9+/]*={0,2}$/.test(data)) {
      image.data = data;
      total += data.length;
    }
    out.push(image);
  }
  return out;
}

/**
 * A transcript sent whole (one frame) keeps image data within `MAX_SNAPSHOT_IMAGES_BASE64`: the newest results
 * first, older ones keep their type and size only (MCP-055). Messages with images are copied, not changed.
 */
export function capSnapshotImages(messages: ChatMessage[], budget = MAX_SNAPSHOT_IMAGES_BASE64): ChatMessage[] {
  let left = budget;
  const fit = <T extends { data?: string }>(images: readonly T[]): T[] =>
    images.map((x) => {
      if (x.data === undefined) return x;
      if (x.data.length <= left) {
        left -= x.data.length;
        return x;
      }
      const { data: _data, ...named } = x;
      return named as T;
    });
  const out = messages.slice();
  for (let i = out.length - 1; i >= 0; i--) {
    const m = out[i]!;
    // The user's pictures (POLISH-176) share the budget; one left without data is read with `image.read`.
    if ((m.role !== "toolResult" && m.role !== "user") || !m.images?.some((x) => x.data !== undefined)) continue;
    out[i] = m.role === "user" ? { ...m, images: fit(m.images) } : { ...m, images: fit(m.images) };
  }
  return out;
}

/** Converts a pi message to the client transcript format. Unknown roles are dropped. */
export function toChatMessage(m: AgentMessage, llmUrl = ""): ChatMessage | null {
  switch (m.role) {
    case "user": {
      const msg: ChatMessage = { role: "user", text: textOf(m.content), timestamp: m.timestamp };
      const images = userImagesOf(m);
      if (images.length > 0) msg.images = images;
      const origin = (m as MarkedUserMessage).origin;
      if (origin && typeof origin === "object") msg.origin = origin;
      const source = (m as MarkedUserMessage).source;
      if (isMessageSource(source)) {
        msg.source = source;
        // The client shows the source from the field: the text comes without the model's mark.
        const mark = `${sourceMarker(source)}\n`;
        if (msg.text.startsWith(mark)) msg.text = msg.text.slice(mark.length);
        const web = restoreTaint((m as MarkedUserMessage).web);
        if (web) msg.web = web;
      }
      return msg;
    }
    case "assistant": {
      const msg: ChatMessage = {
        role: "assistant",
        text: "",
        thinking: "",
        toolCalls: [],
        timestamp: m.timestamp,
      };
      const marked = m as MarkedAssistantMessage;
      let place = 0;
      for (const c of m.content) {
        if (c.type === "text") msg.text += c.text;
        else if (c.type === "thinking") msg.thinking += c.thinking;
        else if (c.type === "toolCall") {
          const at = place++;
          const ref = marked.mcpCalls ? mcpRefOf(marked.mcpCalls[at]) : mcpRefOf(marked.mcp?.[c.id]);
          msg.toolCalls.push({ id: c.id, name: c.name, args: c.arguments, ...(ref ? { mcp: ref } : {}) });
        }
      }
      const error = messageError(m, llmUrl);
      if (error) msg.error = error;
      const stop = (m as MarkedAssistantMessage).stop;
      if (error?.code === "aborted" && isStopInfo(stop)) msg.stop = stop;
      const usage = usageOf(m);
      if (usage) msg.usage = usage;
      const stats = error ? undefined : turnStatsOf(marked.turnStats);
      if (stats) msg.turnStats = stats;
      const changes = turnChangesOf(marked.turnChanges);
      if (changes) msg.turnChanges = changes;
      const cut = error || m.stopReason !== "length" ? undefined : lengthCutOf(marked.lengthCut);
      if (cut) msg.lengthCut = cut;
      return msg;
    }
    case "toolResult": {
      const msg: ChatMessage = {
        role: "toolResult",
        toolCallId: m.toolCallId,
        toolName: m.toolName,
        text: textOf(m.content),
        isError: m.isError,
        timestamp: m.timestamp,
      };
      const calls = m.toolName === "script" ? scriptCalls(m.details) : [];
      if (calls.length > 0) msg.calls = calls;
      const asks = m.toolName === ASK_USER_TOOL || m.toolName === ASK_PARENT_TOOL;
      const answer = asks && !m.isError ? questionAnswerOf(m.details) : undefined;
      if (answer) msg.answer = answer;
      const asked = answer ? askedQuestionOf(m.details) : undefined;
      if (asked) msg.asked = asked;
      const by = answer && m.toolName === ASK_PARENT_TOOL ? (m.details as { by?: unknown } | null | undefined)?.by : undefined;
      if (by === "parent" || by === "user") msg.answeredBy = by;
      const plan = m.toolName === UPDATE_PLAN_TOOL && !m.isError ? planOf(m.details) : undefined;
      if (plan) msg.plan = plan;
      const proposalId = m.toolName === PROPOSE_CHIP_TOOL && !m.isError ? (m.details as { proposalId?: unknown } | null | undefined)?.proposalId : undefined;
      if (typeof proposalId === "string" && proposalId) msg.chipProposal = proposalId;
      const summary = m.toolName === TURN_SUMMARY_TOOL && !m.isError ? summaryOf(m.details) : undefined;
      if (summary) msg.summary = summary;
      const memory = m.toolName === MEMORY_WRITE_TOOL && !m.isError ? memoryWriteOf(m.details) : undefined;
      if (memory) msg.memory = memory;
      // Past chats (MEM-129): the pieces found and the chat read, for the GUI's compact view.
      const hits = m.toolName === CHATS_SEARCH_TOOL && !m.isError ? chatHitsOf(m.details) : undefined;
      if (hits) msg.chatHits = hits;
      const read = m.toolName === CHAT_READ_TOOL && !m.isError ? chatReadOf(m.details) : undefined;
      if (read) msg.chatRead = read;
      // Web (WEB-135): the search's results and the page read, for the GUI's compact lines.
      const webSearch = m.toolName === WEB_SEARCH_TOOL && !m.isError ? webSearchOf(m.details) : undefined;
      if (webSearch) msg.webSearch = webSearch;
      const webFetch = m.toolName === WEB_FETCH_TOOL && !m.isError ? webFetchOf(m.details) : undefined;
      if (webFetch) msg.webFetch = webFetch;
      // The built-in browser (BRW-157): what the call did and on which page, for the GUI's line.
      const browser = isBrowserTool(m.toolName) && !m.isError ? browserInfoOf(m.details) : undefined;
      if (browser) msg.browser = browser;
      // Design findings of a drawn `.html` file (DES-143), for the GUI's file card.
      const htmlLint = (m.toolName === "write" || m.toolName === "edit" || m.toolName === DESIGN_WRITE_TOOL || DESIGN_EDIT_TOOLS.has(m.toolName)) && !m.isError ? htmlLintOf(m.details) : undefined;
      if (htmlLint) msg.htmlLint = htmlLint;
      // An MCP tool's details name its server and tool (`McpToolDetails`).
      const ref = m.toolName.startsWith("mcp__") ? mcpRefOf(m.details) : undefined;
      if (ref) msg.mcp = ref;
      const images = Array.isArray(m.content) ? resultImages(m.content) : [];
      // A generated image (IMG-202) is in the session's images folder, not in the result: named, its data read later.
      const generated = m.toolName === IMAGE_GENERATE_TOOL && !m.isError ? imageGenerateDetailsOf(m.details) : undefined;
      if (generated) images.push({ name: generated.name, mimeType: generated.mimeType, bytes: generated.bytes });
      if (images.length > 0) msg.images = images;
      return msg;
    }
    default:
      return null;
  }
}

/** How many assistant messages have a `chapter` call with id `toolCallId` (PANEL-092). */
function chapterReplies(messages: readonly AgentMessage[], toolCallId: string): number {
  let count = 0;
  for (const m of messages) {
    if (m.role !== "assistant" || !Array.isArray(m.content)) continue;
    if (m.content.some((p) => p.type === "toolCall" && p.name === CHAPTER_TOOL && p.id === toolCallId)) count++;
  }
  return count;
}

/**
 * The saved chapters of a session (PANEL-092) that still make sense: an object with a non-empty title, a time and
 * a `chapter` call (its id and occurrence, `nth`: 0 when absent) that is in `messages`. Numbered 1.. again in order.
 */
function restoredChapters(saved: unknown, messages: readonly AgentMessage[]): Chapter[] {
  if (!Array.isArray(saved)) return [];
  const out: Chapter[] = [];
  for (const c of saved as unknown[]) {
    const x = c as Partial<Chapter> | null;
    if (!x || typeof x !== "object" || typeof x.title !== "string" || !x.title.trim()) continue;
    if (!isDateValue(x.at) || typeof x.toolCallId !== "string") continue;
    const nth = typeof x.nth === "number" && Number.isSafeInteger(x.nth) && x.nth >= 0 ? x.nth : 0;
    // A chapter the daemon set after a chat turn (POLISH-124): its place is that turn's user message.
    if (x.userAt !== undefined) {
      if (typeof x.userAt !== "number" || !Number.isFinite(x.userAt) || userMessagesAt(messages, x.userAt) <= nth) continue;
      out.push({ n: out.length + 1, title: x.title, at: x.at as number, toolCallId: x.toolCallId, nth, userAt: x.userAt });
      continue;
    }
    if (chapterReplies(messages, x.toolCallId) <= nth) continue;
    out.push({ n: out.length + 1, title: x.title, at: x.at as number, toolCallId: x.toolCallId, nth });
  }
  return out;
}

/** How many user messages have `timestamp` `at` (POLISH-124: the place of a chapter the daemon set). */
function userMessagesAt(messages: readonly AgentMessage[], at: number): number {
  return messages.filter((m) => m.role === "user" && m.timestamp === at).length;
}

/** A message the user typed (or another session sent), not one the daemon wrote for someone (a resume, a chip's report). */
function isTypedPrompt(m: AgentMessage): m is Extract<AgentMessage, { role: "user" }> {
  return m.role === "user" && (m as MarkedUserMessage).origin === undefined;
}

/** What the chapter check of a chat turn asks about (POLISH-124). */
interface ChapterAsk {
  /** The `timestamp` of the turn's first user message and how many earlier user messages share it. */
  userAt: number;
  nth: number;
  /** The turn's last question and its answer's text. */
  question: string;
  answer: string;
  /** The model the turn ran on and its server's address: the check goes to them only. */
  model: SessionModelRef;
  baseUrl: string;
}

/**
 * The `toolCallId` of a chapter the daemon set (POLISH-124): no real call has it, so a client before protocol 25
 * (which finds a chapter by its call) scrolls nowhere instead of to some call of a server with blank call ids.
 */
function daemonChapterId(userAt: number): string {
  return `user:${userAt}`;
}

/** The index of the last element of `arr` that `pred` holds for; -1 when none. */
function findLastIndexOf<T>(arr: readonly T[], pred: (x: T) => boolean): number {
  for (let i = arr.length - 1; i >= 0; i--) if (pred(arr[i]!)) return i;
  return -1;
}

/** The checked question in an `ask_user` result's details (CHAT-097), when it is one. */
function askedQuestionOf(details: unknown): AskedQuestion | undefined {
  const q = (details as { asked?: unknown } | null | undefined)?.asked as Record<string, unknown> | undefined;
  if (!q || typeof q !== "object" || typeof q.question !== "string" || !Array.isArray(q.options)) return undefined;
  if (!q.options.every((o) => typeof o === "string")) return undefined;
  const asked: AskedQuestion = { question: q.question, options: q.options as string[] };
  if (typeof q.recommended === "number") asked.recommended = q.recommended;
  if (q.to === "parent") asked.to = "parent";
  return asked;
}

/** The answer in an `ask_user` result's details (CHAT-097), when it is one. */
function questionAnswerOf(details: unknown): QuestionAnswer | undefined {
  const a = (details as { answer?: unknown } | null | undefined)?.answer as Record<string, unknown> | undefined;
  if (!a || typeof a !== "object") return undefined;
  if (typeof a.option === "number" && Number.isInteger(a.option) && a.option >= 1) return { option: a.option };
  if (typeof a.text === "string") return { text: a.text };
  return undefined;
}

/** The plan in an `update_plan` result's details (CHAT-098), when it is one. */
function planOf(details: unknown): PlanStep[] | undefined {
  const steps = (details as { plan?: unknown } | null | undefined)?.plan;
  if (!Array.isArray(steps) || steps.length === 0) return undefined;
  const out: PlanStep[] = [];
  for (const x of steps) {
    const step = x as Record<string, unknown> | null;
    if (!step || typeof step.text !== "string" || (step.status !== "pending" && step.status !== "in_progress" && step.status !== "done")) return undefined;
    out.push({ text: step.text, status: step.status });
  }
  return out;
}

/** A saved turn's changed files (CHAT-101), when they still make sense. */
/**
 * A root worktree session still without its branch (CHIP-112): made on a detached HEAD, its branch comes with its
 * first change of files. Sessions made before CHIP-112 and chips always have one; in-place ones never.
 */
export function needsBranch(meta: SessionMeta): boolean {
  return meta.isolation === "worktree" && !meta.branch && meta.parentId === null && meta.scratch !== true;
}

export function turnChangesOf(x: unknown): TurnChanges | undefined {
  const c = x as { files?: unknown; added?: unknown; deleted?: unknown } | null | undefined;
  if (!c || typeof c !== "object" || !Array.isArray(c.files)) return undefined;
  const files: ChangedFile[] = [];
  for (const f of c.files as Record<string, unknown>[]) {
    if (!f || typeof f !== "object" || typeof f.path !== "string" || !f.path) continue;
    const status = f.status === "added" || f.status === "deleted" ? f.status : "modified";
    const n = (v: unknown) => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : 0);
    files.push({ path: f.path, status, added: n(f.added), deleted: n(f.deleted), ...(f.binary === true ? { binary: true as const } : {}) });
  }
  if (files.length === 0) return undefined;
  return { files, added: files.reduce((k, f) => k + f.added, 0), deleted: files.reduce((k, f) => k + f.deleted, 0) };
}

/** The pieces a `chats_search` result found (MEM-129), when its details have them. */
export function chatHitsOf(details: unknown): ChatHit[] | undefined {
  const x = (details as { chatHits?: unknown } | null | undefined)?.chatHits;
  if (!Array.isArray(x)) return undefined;
  const out: ChatHit[] = [];
  for (const h of x as Record<string, unknown>[]) {
    if (!h || typeof h !== "object") continue;
    if (typeof h.chatId !== "string" || typeof h.title !== "string" || typeof h.at !== "number" || typeof h.message !== "number" || typeof h.text !== "string") continue;
    if (h.role !== "user" && h.role !== "assistant") continue;
    out.push({ chatId: h.chatId, title: h.title, at: h.at, message: h.message, role: h.role, text: h.text });
  }
  return out;
}

/** The results of a `web_search` (WEB-135), when its details have them. */
export function webSearchOf(details: unknown): WebSearchResult | undefined {
  const x = (details as { webSearch?: unknown } | null | undefined)?.webSearch as Record<string, unknown> | undefined;
  if (!x || typeof x !== "object" || typeof x.query !== "string" || !Array.isArray(x.results)) return undefined;
  const results: WebSearchResult["results"] = [];
  for (const r of x.results as Record<string, unknown>[]) {
    if (!r || typeof r !== "object" || typeof r.title !== "string" || typeof r.url !== "string" || typeof r.domain !== "string" || typeof r.snippet !== "string") continue;
    results.push({ title: r.title, url: r.url, domain: r.domain, snippet: r.snippet });
  }
  return { query: x.query, results };
}

/** What a `web_fetch` read (WEB-135), when its details say. */
/** The `BrowserCallInfo` of a `browser_*` result's details, checked (BRW-157). */
export function browserInfoOf(details: unknown): BrowserCallInfo | undefined {
  const b = (details as { browser?: unknown } | null | undefined)?.browser;
  if (!b || typeof b !== "object") return undefined;
  const x = b as Record<string, unknown>;
  if (typeof x.action !== "string") return undefined;
  const out: BrowserCallInfo = { action: x.action };
  for (const k of ["tabId", "url", "domain", "title"] as const) if (typeof x[k] === "string") out[k] = x[k] as string;
  return out;
}

export function webFetchOf(details: unknown): WebFetchResult | undefined {
  const x = (details as { webFetch?: unknown } | null | undefined)?.webFetch as Record<string, unknown> | undefined;
  if (!x || typeof x !== "object") return undefined;
  const { url, finalUrl, domain, title, contentType, bytes, chars, truncated } = x;
  if (typeof url !== "string" || typeof finalUrl !== "string" || typeof domain !== "string" || typeof title !== "string" || typeof contentType !== "string") return undefined;
  if (typeof bytes !== "number" || typeof chars !== "number" || typeof truncated !== "boolean") return undefined;
  return { url, finalUrl, domain, title, contentType, bytes, chars, truncated };
}

/** `design_write`'s after-write hook by default: the same HTML linter as `write` / `edit` (DES-143), `lint` in details. */
export const lintDesignWrite: HtmlAfterWrite = (path, html) => {
  // A chat has no `edit`: the fix is `design_edit` or another `design_write` of the same name (DES-150, CNV-170).
  const lint = lintAfterWrite(path, html, `design_edit, or design_write (the same name: ${JSON.stringify(basename(path))})`);
  return lint ? { text: lint.text, details: { lint: lint.summary } } : undefined;
};

/** The point edits' after-write hook outside a chat (CNV-170): the HTML linter, fixed with `design_edit` (in any edit mode). */
export const lintDesignEdit: HtmlAfterWrite = (path, html) => {
  const lint = lintAfterWrite(path, html, "design_edit");
  return lint ? { text: lint.text, details: { lint: lint.summary } } : undefined;
};

/** The design findings in a `write`/`edit`/`design_write` result's details (DES-143), checked field by field. */
export function htmlLintOf(details: unknown): HtmlLintSummary | undefined {
  const x = (details as { lint?: unknown } | null | undefined)?.lint as Record<string, unknown> | undefined;
  if (!x || typeof x !== "object") return undefined;
  const { count, p0, rules } = x;
  if (typeof count !== "number" || !Number.isInteger(count) || count < 1) return undefined;
  if (typeof p0 !== "number" || !Number.isInteger(p0) || p0 < 0 || p0 > count) return undefined;
  if (!Array.isArray(rules) || !rules.every((r) => typeof r === "string")) return undefined;
  return { count, p0, rules: rules.slice(0, 50) };
}

/** The chat a `chat_read` result read (MEM-129), when its details name it. */
export function chatReadOf(details: unknown): { chatId: string; title: string } | undefined {
  const x = (details as { chatRead?: unknown } | null | undefined)?.chatRead as Record<string, unknown> | undefined;
  if (!x || typeof x !== "object" || typeof x.chatId !== "string" || typeof x.title !== "string") return undefined;
  return { chatId: x.chatId, title: x.title };
}

/** What a `memory_write` result saved (MEM-128), when its details have it. */
export function memoryWriteOf(details: unknown): MemoryWrite | undefined {
  const x = (details as { memory?: unknown } | null | undefined)?.memory as Record<string, unknown> | undefined;
  if (!x || typeof x !== "object" || (x.file !== "owner.md" && x.file !== "projects.md")) return undefined;
  if ((x.mode !== "append" && x.mode !== "replace" && x.mode !== "project") || typeof x.text !== "string") return undefined;
  return { file: x.file, mode: x.mode, text: x.text };
}

/** The summary in a `turn_summary` result's details (CHAT-100), when it is one. */
export function summaryOf(details: unknown): TurnSummary | undefined {
  const x = (details as { summary?: unknown } | null | undefined)?.summary as Record<string, unknown> | undefined;
  if (!x || typeof x !== "object" || typeof x.changed !== "string" || !x.changed.trim()) return undefined;
  const out: TurnSummary = { changed: x.changed };
  if (typeof x.unverified === "string" && x.unverified.trim()) out.unverified = x.unverified;
  const d = x.decision as Record<string, unknown> | undefined;
  if (d && typeof d === "object" && typeof d.question === "string" && d.question.trim() && Array.isArray(d.options)) {
    const options = d.options.filter((o): o is string => typeof o === "string" && o.trim() !== "");
    if (options.length > 0 && options.length === d.options.length) out.decision = { question: d.question, options };
  }
  return out;
}

/**
 * The summary that ends the current turn of a run (CHAT-100): the last successful `turn_summary` result after the
 * run's last user message (a follow-up starts over), at or after `runStart`. Undefined when there is none.
 */
export function currentSummary(messages: readonly AgentMessage[], runStart: number): TurnSummary | undefined {
  for (let i = messages.length - 1; i >= Math.max(0, runStart); i--) {
    const m = messages[i]!;
    if (m.role === "user") return undefined;
    if (m.role === "toolResult" && m.toolName === TURN_SUMMARY_TOOL && !m.isError) {
      const summary = summaryOf(m.details);
      if (summary) return summary;
    }
  }
  return undefined;
}

/** The saved chip proposals of a session (CHAT-099) that still make sense: id, call, title, brief, status and time. */
function restoredProposals(saved: unknown): ChipProposal[] {
  if (!Array.isArray(saved)) return [];
  const out: ChipProposal[] = [];
  for (const raw of saved as unknown[]) {
    const x = raw as Partial<ChipProposal> | null;
    if (!x || typeof x !== "object" || typeof x.id !== "string" || !x.id || typeof x.toolCallId !== "string") continue;
    if (typeof x.title !== "string" || !x.title.trim() || typeof x.brief !== "string" || !x.brief.trim() || !isDateValue(x.at)) continue;
    if (x.status !== "pending" && x.status !== "started" && x.status !== "dismissed") continue;
    const p: ChipProposal = { id: x.id, toolCallId: x.toolCallId, title: x.title, brief: x.brief, status: x.status, at: x.at as number };
    if (x.status !== "pending" && isDateValue(x.decidedAt)) p.decidedAt = x.decidedAt as number;
    if (x.status === "started" && typeof x.chipId === "string") p.chipId = x.chipId;
    const web = restoreTaint(x.web);
    if (web) p.web = web;
    out.push(p);
  }
  return out;
}

/** A session with no project folder (POLISH-078 `scratch`, POLISH-113 `chat`): no git, no chips, no changes view. */
function folderless(meta: Pick<SessionMeta, "scratch" | "chat">): boolean {
  return meta.scratch === true || meta.chat === true;
}

/** The «Всегда» rules of a chat (POLISH-113) are kept under `chat:<id>`: not a path, so no project has it. */
const CHAT_RULES_PREFIX = "chat:";
function chatRulesKey(id: string): string {
  return `${CHAT_RULES_PREFIX}${id}`;
}

/** The place flags the prompt and MCP hooks take: `chat`, `scratch` or none. */
function placeOf(meta: Pick<SessionMeta, "scratch" | "chat">): { chat: true } | { scratch: true } | Record<string, never> {
  return meta.chat ? { chat: true } : meta.scratch ? { scratch: true } : {};
}

/** The role part of a session's prompt context (ROLE-186): absent for a base role, so its prompt stays as it was. */
function roleOfPrompt(meta: SessionMeta, canSwitch = false): { role?: string } {
  const text = meta.role ? rolePrompt(meta.role, canSwitch, meta.review === true) : "";
  return text ? { role: text } : {};
}

/** The skills of a session's role (ROLE-186). */
function roleSkillsOf(meta: SessionMeta): readonly { name: string }[] {
  return meta.role ? roleDef(meta.role).skills : [];
}

/** How each role tool (ROLE-191) is made. */
const ROLE_TOOLS: Record<RoleToolName, () => AgentTool<any>> = { color_contrast: createColorContrastTool };

function roleToolNamesOf(meta: SessionMeta): readonly string[] {
  return meta.role ? roleDef(meta.role).tools : [];
}

/** Most characters of a subagent's report (CHIP-217): its last reply, cut beyond this. */
const MAX_SUBAGENT_REPORT = 20_000;

/** The report of subagent `s` (CHIP-217): the text of its last reply that has text, whole up to `MAX_SUBAGENT_REPORT`. */
function subagentReportOf(s: LiveSession): string {
  const messages = s.agent.state.messages;
  // The last reply only: text before a later tool call is not the result.
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role !== "assistant") continue;
    const text = assistantText(m).trim();
    return text.length > MAX_SUBAGENT_REPORT ? `${text.slice(0, MAX_SUBAGENT_REPORT)}\n[... the report was cut at ${MAX_SUBAGENT_REPORT} characters]` : text;
  }
  return "";
}

/** What the parent's agent reads after the source mark for a subagent's report (CHIP-217). Model-facing, so English. */
export function subagentReportText(o: TaskReportOrigin): string {
  const lines = [o.status === "error" ? "The subagent failed." : "The subagent finished."];
  if (o.error) lines.push(`Error: ${o.error.code}${o.error.detail ? ` (${o.error.detail})` : ""}`);
  if (o.lengthCut) lines.push(lengthCutText(o.lengthCut));
  lines.push(o.recap ? `Report:\n${o.recap}` : "No report text.");
  return lines.join("\n");
}

/** Saved subagents of a session (CHIP-217): well-formed ones only; a queued or running one is `interrupted` now. */
function restoredSubagents(raw: unknown): SubagentInfo[] {
  if (!Array.isArray(raw)) return [];
  const out: SubagentInfo[] = [];
  const at = Date.now();
  for (const x of raw as Partial<SubagentInfo>[]) {
    if (!x || typeof x !== "object" || typeof x.id !== "string" || typeof x.name !== "string" || !isDateValue(x.startedAt)) continue;
    const ended = x.status === "done" || x.status === "error" || x.status === "interrupted";
    const status: SubagentStatus = ended ? x.status! : "interrupted";
    const endedAt = ended && isDateValue(x.endedAt) ? x.endedAt : at;
    out.push({ id: x.id, name: x.name, status, startedAt: x.startedAt as number, endedAt: endedAt as number });
  }
  return out.slice(-MAX_LISTED_SUBAGENTS);
}

/**
 * Like `throwIfAborted`, but an abort whose reason is a `DaemonError` (the deadline of `create.startWithinMs`, REL-240)
 * throws that error, so the client gets its code.
 */
/** Whether the create deadline (REL-240) has passed by the clock. */
function pastDeadline(deadline: { at: number } | undefined): boolean {
  return deadline !== undefined && Date.now() >= deadline.at;
}

function throwIfCancelled(signal: AbortSignal | undefined, deadline?: { at: number; ms: number }): void {
  if (deadline !== undefined && pastDeadline(deadline)) throw new DaemonError("start_deadline_passed", { ms: deadline.ms });
  if (signal?.aborted && signal.reason instanceof DaemonError) throw signal.reason;
  throwIfAborted(signal);
}

/** What a run of a session must keep to (`SessionManagerOptions.prepareRun`). */
export interface RunConstraints {
  /** Only a connection on this Mac (REL-240, `SessionMeta.localOnly`): checked on the same settings the model is built from. */
  localOnly?: boolean;
  /** Only a local connection, on this Mac or on the local network (CONN-252, `SessionMeta.ownServersOnly`). */
  ownServersOnly?: boolean;
}

function runConstraints(meta: SessionMeta): RunConstraints | undefined {
  if (!meta.localOnly && !meta.ownServersOnly) return undefined;
  return { ...(meta.localOnly ? { localOnly: true } : {}), ...(meta.ownServersOnly ? { ownServersOnly: true } : {}) };
}

/** `SessionMeta.mcpOff` of a new session (MCP-184): set only when some server is off. */
function mcpOffMeta(off: readonly string[] | null | undefined): { mcpOff?: string[] } {
  return off && off.length > 0 ? { mcpOff: [...off] } : {};
}

/**
 * The mark of a `localOnly` written only for daemons of protocol 56-60 (REL-253): the session is `ownServersOnly`. A daemon
 * of protocol 61-63 that does not know the mark reads the session as held to this Mac: stricter, never looser.
 */
const OWN_SERVERS_MARK = "localOnlyForOldDaemons";
