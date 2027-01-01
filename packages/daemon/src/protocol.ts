// Wire protocol between the daemon and any GUI client (WebSocket, JSON).
// Type-only module: the desktop app imports these types directly.
// M1 subset of SPEC sections 5.1 and 10.
//
// The GUI is multilingual (SPEC 8.1): anything a user reads that the daemon produces
// (errors, notices) travels as a code plus params, and the client picks the text.
// Model output and user input (titles, recaps, transcript text) pass through as is.

/**
 * Version of this protocol, sent in `init` (POLISH-065). The protocol grows only by new fields and
 * commands; the number goes up with every change a client needs to know of. Daemons before it send none
 * (counted as older than 1). A client compares it with the version it was built for: an older daemon
 * gets the «daemon outdated» strip, a newer one the «app outdated» strip.
 */
export const PROTOCOL_VERSION = 64;

import type { CanvasDoc, CanvasFileInfo, CanvasOp } from "./canvas/format.ts";
export type { BlockShape, CanvasBlock, CanvasDoc, CanvasEdge, CanvasFileInfo, CanvasFrame, CanvasNode, CanvasOp } from "./canvas/format.ts";

// Versions: 1 POLISH-065 (`protocolVersion` in `init`); 2 POLISH-066 (`kind` of `ConnectionInput`,
// `ownKind` of `ConnectionInfo`); 3 POLISH-078 (`create` with `scratch`); 4 POLISH-080 (`startChip`);
// 5 POLISH-083 (`turnStats` of the last assistant message and the `turnStats` event); 6 POLISH-085 (`setModel`,
// `SessionMeta.pendingModel`, the `modelChange` transcript entry); 7 PANEL-090 (`SessionMeta.context`, the
// `contextUsage` event); 8 PANEL-093 (`changes`, `changes.diff`, `changes.revert`, `changes.commit`,
// `changes.suggestMessage`, `SessionMeta.base`); 9 CHAT-097 (`questionReply`, `questionRequest`, `questionResolved`,
// `SessionMeta.questionRequest`); 10 PANEL-092 (`SessionMeta.chapters`); 11 CHAT-098 (`update_plan`,
// `SessionMeta.plan`, the `plan` event, `plan` of the tool result); 12 CHAT-099 (`propose_chip`,
// `SessionMeta.chipProposals`, `chipProposalReply`, `chipProposalReplied`, `chipProposal` of the tool result);
// 13 CHAT-100 (`turn_summary`, `summary` of the tool result, `SessionMeta.recap` from its `changed`); 14 CHAT-101
// (`turnChanges` of the last assistant message and the `turnChanges` event); 15 LINK-104 (`connectors.list`,
// `connectors.connect`, `connectors.setToken`, `connectors.disconnect`, the `connectors`, `connectorLogin` and
// `connector` answers, `McpServerInfo.connector`); 16 LINK-106 (`mcp.cancelLogin`, the `mcpLoginCancel` answer);
// 17 LINK-107 (GitHub signs in by the device flow: `device` of the `connectorLogin` answer, `ConnectorInfo.signIn`);
// 18 POLISH-113 (`create` with `chat`, `SessionMeta.chat`); 19 POLISH-119 (`PermissionRulesState.auto.defaults`,
// `permissions.resetAutoRules`); 20 POLISH-121 (`waiting` of `snapshot`, the `waiting` event);
// 21 CONN-120 (`models.autoload`, the `modelLoad` event, `init.modelLoads`); 22 TALK-120 (`ChatMessage.source`); 23 TALK-121 (`ask_parent`: `QuestionRequest.to`,
// `questionResolved.by`, `AskedQuestion.to`, `ChatMessage.answeredBy`, the `taskQuestion` origin); 24 TALK-122
// (`notify_parent`: the `taskNote` origin, `SessionMeta.parentNote`); 25 POLISH-124 (`Chapter.userAt`: a chapter the
// daemon set after a chat turn); 26 MEM-128 (`memory_read`, `memory_write`: `ChatMessage.memory` of a write's result,
// `ContextUsage.memory`); 27 MEM-129 (`chats_search`, `chat_read`: `ChatMessage.chatHits` and `ChatMessage.chatRead` of
// their results; `memory.settings`, `memory.reindex`, the `memorySettings` answer, `init.memorySettings`; mode
// `project` of `MemoryWrite`); 28 MEM-130 (`memory.file`, the `memoryFile` answer: the memory files for the settings); 29
// CONN-134 (`servers.recheck`: the model menu or the new session form opened); 30 WEB-135 (`web_search`, `web_fetch`:
// `ChatMessage.webSearch` and `ChatMessage.webFetch` of their results; `web.settings`, `web.test`, the `webSettings` and
// `webTest` answers, `init.webSettings`; permission reasons `web_url_unknown`, `web_local_address`, `web_scheme`,
// `web_port`, `web_tainted`; errors `web_settings_invalid`, `web_search_*`); 31 WEB-137 (`SessionMeta.webTaint`,
// `ChatMessage.web` of a message from a session with web data in its context, `via` params of `web_tainted`); 32 CONN-140
// (`ModelLoadState.since` and `ModelLoadState.untilReply`: a turn found its model unloaded by the server); 33 CONN-141
// (`ModelInfo.loading`: the server is loading the model now); 34 DES-143 (`ChatMessage.htmlLint` of a `write`/`edit` result
// of a `.html` file with design findings); 35 DES-144 (`design_show`: the `designShow` event); 36 BRW-155 (`dev_server`:
// the `devServers` event, `devServers` of `snapshot`, `DevServerInfo`); 37 BRW-157 (`browser_*` tools: `browser.host`,
// `browser.result`, the `browserAction` and `browserCancel` events, `ChatMessage.browser`, permission reason `browser_input`);
// 38 CNV-169 (`canvas.list`, `canvas.read`, `canvas.update`, the `canvasList` and `canvas` answers, the `canvasChanged`
// event, errors `canvas_path`, `canvas_invalid`, `canvas_version`, `canvas_too_large`, `canvas_failed`); 39 TOOL-173
// (tool groups on demand: `SessionMeta.toolGroups`, `ContextUsage.groups`, `toolGroups.settings`, the
// `toolGroupsSettings` answer, `init.toolGroupsSettings`, error `tool_groups_settings_invalid`); 40 CNV-171 (the agent's
// canvas tools: tool group `canvas`, the `canvasShow` event); 41 POLISH-175 (the `toolCallProgress` event: a tool call
// the model is still writing); 42 POLISH-176 (images in user messages: `images` of `prompt` and `create`,
// `ChatMessage.images` of a user message, `image.read`, the `image` answer, errors `image_invalid`, `image_not_found`,
// `image_failed`); 43 CONN-169 (connection type and server kind `omlx`: oMLX, found on port 8000 by its own answers); 44
// MCP-181 (`projects` of `McpServerInput`, `McpServerInfo` and `ConnectorInfo`: a global server limited to projects); 45
// MCP-182 (the settings MCP servers as one JSON text: `mcp.json`, `mcp.saveJson`, the `mcpJson` and `mcpJsonSaved`
// answers, errors `mcp_json_invalid`, `mcp_json_stale`); 46
// ROLE-186 (session roles: `SessionMeta.role`, `SessionMeta.pendingRole`, `setRole`, the `roleSet` answer, the
// `roleChange` transcript entry, `init.roles`, `role` of `create`, errors `unknown_role` and `role_unavailable`,
// permission reason `role_limit`); 47 ROLE-197 (the agent's `role_switch`: `RoleSwitchRequest`,
// `SessionMeta.roleSwitchRequest`, `SessionMeta.pendingRoleReason`, the `roleSwitchRequest` and `roleSwitchResolved`
// events, `roleSwitchReply`, error `role_switch_request_gone`, `roleChange` reason `agent` with `agentReason`;
// ROLE-199 added `roleSwitchResolved.unavailable`); 48 ROLE-204 (a role from the user's words before the turn:
// `roleChange` reason `words`, `RoleSwitchRequest.source` `words`); 49 IMG-202 (tool group `image_gen`: `ToolResultImage.name` of an
// image saved in the session's images folder, read with `image.read` when the result carries no `data`); 50 IMG-203 (the
// image servers in the settings: `imageGen.settings`, the `imageGenSettings` answer, `init.imageGenSettings`,
// `imageServers.list`, `imageServers.start`, `imageServers.stop`, the `imageServers` answer and event, errors
// `image_gen_settings_invalid`, `image_server_failed`); 51 IMG-209 (`ImageServerInfo.models` of a ComfyUI); 52 CHIP-217
// (background subagents: `SessionMeta.subagents`, `PermissionRequest.subagent`, `MessageSource.subagent`, `subagent` of a
// `taskReport` origin); 53 POLISH-222 (a chat's file tools: permission reasons `chat_change`,
// `sensitive_path` and `hard_link`); 54 REL-228 (a stop of a running turn keeps the user's prompts that waited for
// the next turn in the transcript, without a reply: no prompt goes with no word of it); 55 CLI-234 (`SessionMeta.origin`
// and `create.origin`: a session the command line made carries `cli`); 56 REL-240 (`create.startWithinMs`: a
// session made later starts no turn, `start_deadline_passed`; `create.localOnly` and `SessionMeta.localOnly`: the
// session runs only on a local connection, `cloud_needs_connection`; `drain` and its `drained` answer: an idle daemon stops
// taking work until the asking socket closes, `daemon_draining`); 57 REL-241 (`create.review` and `SessionMeta.review`: a
// read-only review session gets only its review tools at every run; a review on a local connection is held to local ones by
// the daemon; `resume.reqId` and its `resumed` answer); 58 POLISH-243 (a reply cut by the reply length limit: `LengthCut`,
// `ChatMessage.lengthCut` of the cut reply, `SessionMeta.lengthCut` of a turn that ended `done` on it, `lengthCut` of a
// `taskReport` origin); 59 POLISH-244 (a waiting message taken back: `ChatMessage.waitingId` of a waiting user message,
// `waiting.remove`, the `waitingRemoved` answer with `saveFailed`, error `waiting_gone`); 60 REL-242 (`removed` of the
// `waiting` event: the message a client took back, for the other clients; `aborted` with the `reqId` of a resume a stop dropped);
// 61 CONN-252 (`discovery.lan`, `discovery.lanCancel` and the `lanScan` event: model servers on the local network; an
// OpenAI-compatible server at a private address is local by default; `localOnly` means a connection on this Mac, a
// loopback address; `create.ownServersOnly` and `SessionMeta.ownServersOnly`: any local connection, no cloud). 62 MCP-183 (`direct` of a global MCP server);
// 63 MCP-184 (`create.mcpOff`, `SessionMeta.mcpOff`, `setMcpOff` and its `mcpOffSet` answer: MCP servers turned off for one session);
// 64 (`SessionMeta.compactAt`, `setCompactAt` and its `compactAtSet` answer: a compaction threshold of one session).

/** The range of `SessionMeta.compactAt`, percent of the window (user decision 2027-01-01). */
export const COMPACT_AT_MIN = 50;
export const COMPACT_AT_MAX = 90;

/** Who made a root session (CLI-234): `cli`, the command line (`code-gremlin-daemon cli`). */
export type SessionOrigin = "cli";

/** A tool call the model is still writing (POLISH-175): what a client shows in place of its card until it is whole. */
export interface ToolCallProgress {
  /** Place of the call in the reply's content: a reply may write several calls, their updates may interleave. */
  index: number;
  /** The tool's name; "" while the model has not written it yet. */
  name: string;
  /** UTF-8 bytes of the call's arguments (their JSON) written so far. */
  bytes: number;
  /**
   * The file the call names, for tools known to take one (`path` of `write`, `edit`, `read`, `design_show`; `file` of
   * the drawing edits, `canvas_add_frame` and `canvas_update`; the `name` of a `design_write` with `.html`), once the
   * model has written it whole. Absent: no such argument (yet), or a tool the daemon does not know (an MCP tool).
   */
  path?: string;
  /** The call is whole: no more updates of it; its card comes with the assistant `message`. */
  done?: boolean;
}

/**
 * Tool groups (TOOL-173, SPEC 6.15): a session starts with its core tools and `tools_enable`; a group's tools and rules
 * come when the model (or a rule of the daemon) turns it on. The order is the order of the settings' list.
 * CNV-171 adds `canvas` (the `canvas_*` tools); IMG-202 `image_gen` (the `image_*` tools, protocol 49).
 */
export const TOOL_GROUP_NAMES = ["browser", "web", "drawing", "canvas", "tasks", "memory", "dev_server", "image_gen"] as const;
export type ToolGroupName = (typeof TOOL_GROUP_NAMES)[number];

/** Tool group settings (`toolGroups` in `config.json`, protocol 39, TOOL-173). */
export interface ToolGroupsSettings {
  /**
   * «Группы с начала сессии»: groups every new session (chips and chats included) starts with when its model's window
   * is over `SMALL_WINDOW` tokens; a smaller window starts with the core only. Default: none.
   */
  startGroups: ToolGroupName[];
}

/** Image generation settings (`imageGen` in `config.json`, protocol 50, IMG-203). */
export interface ImageGenSettings {
  /** Absolute folder of a git ComfyUI (the one with `main.py`); null: only the typical folders are looked at. */
  comfyuiPath: string | null;
}

/** A found install of an image server (protocol 50, IMG-203). */
export interface ImageInstallInfo {
  /** `comfyui-desktop`, `drawthings`, or `comfyui-git:<folder>`. */
  id: string;
  kind: "comfyui-desktop" | "comfyui-git" | "drawthings";
  /** The app bundle, or the folder of a git ComfyUI. */
  path: string;
  /** A git ComfyUI: the Python of its own environment; null when it has none (it cannot start). */
  python?: string | null;
  status: "stopped" | "starting" | "running";
  /** Where its server answers (running, or starting at a known address). */
  url?: string;
  /** Code Gremlin started it: `imageServers.stop` may stop it. */
  owned: boolean;
}

/** A model ComfyUI lists (protocol 51, IMG-209). */
export interface ImageModelInfo {
  name: string;
  /** A full checkpoint (models/checkpoints) or a diffusion model with a separate text encoder and VAE (models/diffusion_models). */
  kind: "checkpoint" | "diffusion_model";
  /** A diffusion model Code Gremlin builds a workflow for: its family (`Flux 2 Klein 4B`). */
  family?: string;
  /** A diffusion model Code Gremlin cannot use: why (English, from the daemon). */
  unsupported?: string;
}

/** An image server that answers now (protocol 50, IMG-203). */
export interface ImageServerInfo {
  kind: "comfyui" | "drawthings";
  url: string;
  port: number;
  version?: string;
  /** The install Code Gremlin started it from; absent: started by someone else. */
  ownedBy?: string;
  /** ComfyUI: its image models, 3D and image-conditioned models left out (protocol 51, IMG-209, REL-210); absent when they could not be read. */
  models?: ImageModelInfo[];
}

/** The image servers as the daemon sees them now (protocol 50, IMG-203). */
export interface ImageServersState {
  /**
   * Grows with every snapshot the daemon begins: one that ends after a newer one (they probe ports in parallel) is
   * older and does not replace it. Starts again from 1 with a restarted daemon.
   */
  seq?: number;
  /** The folder of a git ComfyUI the installs were looked for with (the settings' `comfyuiPath` then). */
  comfyuiPath?: string | null;
  installs: ImageInstallInfo[];
  servers: ImageServerInfo[];
}

/**
 * Session roles (ROLE-186, SPEC 6.18): a built-in set the daemon adds to a session: a short role text in the prompt,
 * tool groups from the start, limits on permissions and skills the model reads on demand. A chat works as `companion`,
 * a session with a folder (and a chip) as `coder` unless another role is chosen.
 */
export const ROLE_IDS = ["companion", "coder", "orchestrator", "reviewer", "pm", "designer"] as const;
export type RoleId = (typeof ROLE_IDS)[number];

/**
 * The kinds of sessions a role is for (ROLE-186): `chat` (POLISH-113), `code` (a root session with a folder), `scratch`
 * (a root session without a folder, POLISH-078: no chips) and `chip` (a session `start_task` made).
 */
export type RoleSessionKind = "chat" | "code" | "scratch" | "chip";

/**
 * Roles that need a large model (`RoleInfo.largeModel`) are refused for a session whose model window is below this
 * many tokens (the real window, CONN-178: the model profile's first), and a session whose model changes to such a
 * window falls back to its base role.
 */
export const ROLE_MIN_WINDOW = 32768;

/** A built-in role as clients see it (`init.roles`, protocol 46, ROLE-186). */
export interface RoleInfo {
  id: RoleId;
  name: { ru: string; en: string };
  /** One short line for the role picker. */
  description: { ru: string; en: string };
  /** The kinds of sessions it can be chosen for. */
  kinds: RoleSessionKind[];
  /** The role a session of these kinds starts with (and falls back to). */
  defaultFor: RoleSessionKind[];
  /** Refused below `ROLE_MIN_WINDOW` tokens of the session's model window. */
  largeModel: boolean;
  /** Tool groups the role turns on when it starts (TOOL-173). */
  groups: ToolGroupName[];
  /**
   * What the role writes without the permission check's other reasons (`role_limit`): `any`; `none` (Ревьюер: file
   * writes and commands that may change files ask in `ask` and `auto`); `plan` (PM: like `none`, but it writes
   * Markdown files, `*.md`, its plan documents).
   */
  writes: RoleWrites;
  /** Names of its skills (documents the model reads with `skill_read`). */
  skills: string[];
}

/** What a role writes without asking (`RoleInfo.writes`). */
export type RoleWrites = "any" | "none" | "plan";

/**
 * Why a role took the place of another (`roleChange`): the user (`setRole`), a model too small for it, the agent
 * (`agent`, protocol 47, ROLE-197: its `role_switch`, with the agent's reason in `agentReason`), or the user's words
 * (`words`, protocol 48, ROLE-204: their message asked for another role's work before the turn began).
 */
export type RoleChangeReason = "user" | "small_model" | "agent" | "words";

/**
 * The agent asks the user to let it work as a role with more rights (protocol 47, ROLE-197, SPEC 6.18): its
 * `role_switch` named a role wider than the one the session has (`roleWider`). Set on the session while it is `waiting`
 * (`SessionMeta.roleSwitchRequest`) and sent as `roleSwitchRequest`; asked in every permission mode, Bypass too, and
 * never with «Всегда». The user answers with `roleSwitchReply`: `yes` makes `to` the session's role from the next turn
 * (like a pending `setRole`), `no` is the model's refusal and the role stays. Like a permission request it dies with
 * its turn and with the daemon: after a restart the session is `stopped` and the request is gone.
 */
export interface RoleSwitchRequest {
  /** Unique id; `roleSwitchReply` names it. */
  id: string;
  /** The `role_switch` call that asks; "" for an ask from the user's words (`source` `words`), which has no call. */
  toolCallId: string;
  /** The role the next turn would work as without the switch: the pending role, else the session's role. */
  from: RoleId;
  /** The role the agent asks for. */
  to: RoleId;
  /** The agent's reason, as it wrote it (trimmed, one line, at most `ROLE_SWITCH_REASON_MAX` characters). */
  reason: string;
  /** When it was asked (ms since epoch). */
  at: number;
  /**
   * Protocol 48 (ROLE-204): `words`: the daemon asks before the turn because the user's message asked for this role's
   * work; `reason` is then the words of the message that did. Absent: the agent's `role_switch`.
   */
  source?: "words";
}

/** The longest reason of a `role_switch` (characters): a longer one is cut with «…». */
export const ROLE_SWITCH_REASON_MAX = 200;

/** The user's answer to a `RoleSwitchRequest` (the card's Да and Нет). */
export type RoleSwitchDecision = "yes" | "no";

/** How a `RoleSwitchRequest` ended (`roleSwitchResolved`): the user's answer, or `aborted` (the turn was stopped). */
export type RoleSwitchOutcome = RoleSwitchDecision | "aborted";

/**
 * A yes the daemon did not apply (`roleSwitchResolved.unavailable`, protocol 47, ROLE-199): the asked role became one
 * the session cannot have while the user thought (the next turn's model has a smaller window). The params of the
 * `role_unavailable` error: { role, reason } with `reason` `session_kind` (also { kind }) or `small_model` (also
 * { window, minWindow }). The role stays; the model reads the refusal.
 */
export type RoleSwitchUnavailable = { role: RoleId; reason: "session_kind"; kind: RoleSessionKind } | { role: RoleId; reason: "small_model"; window: number; minWindow: number };

/** A model window up to this many tokens starts with the core tools only (TOOL-173). */
export const SMALL_WINDOW = 8192;

/** An enabled tool group's share of the next request (TOOL-173): its tool definitions and its rules, tokens. */
export interface ToolGroupUsage {
  name: ToolGroupName;
  tokens: number;
}

/** Actions of the window's built-in browser (BRW-156, SPEC 6.12) the daemon asks a window client to run (BRW-157). */
export const BROWSER_ACTIONS = ["tabs", "navigate", "read_page", "get_text", "find", "click", "type", "key", "scroll", "wait", "screenshot", "console", "network"] as const;
export type BrowserActionName = (typeof BROWSER_ACTIONS)[number];

/** One action (SPEC 6.12): its name, the tab (the window's open one when absent), its arguments. */
export interface BrowserActionRequest {
  /** The window's side: the `requestId` of `browserAction`, so `browserCancel` can stop it (the daemon sends none). */
  id?: string;
  action: BrowserActionName;
  tabId?: string;
  /**
   * The document the action must act on (BRW-164): the `doc` of its tab in a `tabs` answer taken before the user was
   * asked. Another document there now (a navigation, a reload, a crash): `page_changed`, nothing done.
   */
  doc?: string;
  args?: Record<string, unknown>;
}

/**
 * The window's answer, as `window.agent.browser.act` gives it (SPEC 6.12). Error codes: `bad_request`, `bad_url`,
 * `no_tab`, `stale_ref`, `unknown_ref`, `not_visible`, `not_editable`, `sensitive_field`, `navigation_failed`,
 * `timeout`, `tab_closed`, `page_changed`, `failed`; new ones may come.
 */
export type BrowserActionResult = { ok: true; result: Record<string, unknown> } | { ok: false; error: { code: string; message: string } };

/**
 * What a `browser_*` call did (BRW-157, protocol 37), for its transcript line: the action and the page it ended on (from
 * the page: shown as text only). Nothing of what `browser_type` typed.
 */
export interface BrowserCallInfo {
  /** The window's action: `navigate`, `read_page`, `get_text`, `find`, `click`, `type`, `key`, `scroll`, `screenshot`, `console`, `network`, `tabs`. */
  action: string;
  tabId?: string;
  /** The page's address after the action (absent for `tabs`, `console`, `network`). */
  url?: string;
  /** Its host name. */
  domain?: string;
  title?: string;
}

/**
 * A dev server a session runs in the background with `dev_server` (BRW-155, protocol 36). `starting`: launched, not
 * answering HTTP yet; `running`: answered at `url`; `exited`: the process ended by itself (`exitCode`, `null` when a
 * signal ended it). A server stopped by `stop` or with its session leaves the list.
 */
export type DevServerStatus = "starting" | "running" | "exited";

export interface DevServerInfo {
  /** The session's handle for it (`dev-3f9a1c0b7d2e-1`, ...: the daemon launch's tag and a number): what `logs` and `stop` take. */
  id: string;
  /** The shell command, as the model gave it. */
  command: string;
  /** The folder it runs in (absolute). */
  cwd: string;
  /** The address it answers at once known: found in its output or built from the `port` it was given. */
  url?: string;
  status: DevServerStatus;
  /** With `exited`. */
  exitCode?: number | null;
  /** When it was launched (ms since epoch). */
  startedAt: number;
}

/** Values substituted into a localized string. */
export type Params = Record<string, string | number>;

export type ErrorCode =
  /** The frame is not JSON. */
  | "invalid_json"
  /** The frame is JSON but not a client message. */
  | "invalid_message"
  /** `t` is not a known message type. params: { type } */
  | "unknown_message_type"
  /** A session command came before `hello`. */
  | "hello_required"
  /** `hello` carried no token or a wrong one; the daemon closes the connection. */
  | "auth_failed"
  /** params: { id } */
  | "unknown_session"
  | "cwd_required"
  | "prompt_required"
  | "text_required"
  /**
   * An image of `prompt` or `create` (POLISH-176) the daemon does not take: not PNG, JPEG, GIF or WebP, not base64, too
   * large, too many. params: { reason } (`type`, `data`, `size`, `count`, `name`)
   */
  | "image_invalid"
  /** `image.read` named no image of the session's messages (POLISH-176). params: { name } */
  | "image_not_found"
  /**
   * `waiting.remove` (protocol 59, POLISH-244) named no message the session still holds as waiting: the model already
   * took it (it is in the transcript now, or its turn is under way with it), the session's turn ended, or the id is
   * unknown. Nothing changed. params: { id, waitingId }
   */
  | "waiting_gone"
  /** An image of a message could not be saved in the session's images folder (POLISH-176). params: { path } */
  | "image_failed"
  /** `rename` carried an empty title. */
  | "title_required"
  /** `create` named no model and the LLM server lists none. */
  | "no_model"
  /** The session record could not be removed from disk; retry is possible. params: { id } */
  | "delete_failed"
  /**
   * A folder to remove (a worktree, a session's own folder) is held by an open file or a program running in it (Windows).
   * Nothing was removed; retry is possible. params: { path }; with `from`: the folder of `from` is at `path` now and could
   * not go back, as something else is in its place or it is held; nothing of either was removed.
   */
  | "folder_in_use"
  /** A finished run could not be saved to disk; `detail` has the reason. params: { id } */
  | "save_failed"
  /** The daemon is stopping and takes no new work. */
  | "shutting_down"
  /** `create` with `startWithinMs` that took longer (REL-240): no session, no turn. params: { ms } */
  | "start_deadline_passed"
  /** A run of a `localOnly` session (REL-240) whose connection is not on this Mac: nothing was sent. params: { id } */
  | "cloud_needs_connection"
  /** The daemon confirmed `drain` (REL-240): it is about to be replaced and takes no request until the drain ends. */
  | "daemon_draining"
  /** The LLM server did not answer. params: { url } */
  | "llm_unreachable"
  /** The LLM server answered with an error; `detail` has its text. */
  | "llm_error"
  /** The user stopped the run. */
  | "aborted"
  /**
   * The daemon stopped the turn: `count` replies in a row were cut by the reply length limit inside a tool
   * call, `tool` is the last one. params: { tool, count, reason: "length" }. Without `reason` it comes only
   * from older transcripts: identical calls in a row (MCP-056, removed), for a direct MCP tool with
   * { server, mcpTool } (POLISH-068)
   */
  | "tool_loop"
  /**
   * The daemon stopped the reply: its text (or its reasoning) repeated itself (POLISH-088), the same line
   * (list numbers and markers aside) or the same piece of 40 or more characters 8 times in a row. The reply
   * is kept cut before the second copy; the session takes new prompts as usual. params: { repeats, sample
   * (the start of the repeated text, up to 80 characters) }
   */
  | "text_loop"
  /** The picked folder does not exist (or is not a folder). params: { path } */
  | "cwd_not_found"
  /**
   * The own empty folder of a session without a folder (POLISH-078, `create` with `scratch`) could not be
   * made. params: { path }
   */
  | "scratch_failed"
  /**
   * A worktree session was asked for in a folder outside any git repository. The client offers
   * `gitInit` or `create` with `inPlace`. params: { path }
   */
  | "not_git_repo"
  /**
   * The repository has no commits yet, so there is no HEAD to branch a worktree from (a repository the
   * user made; `gitInit` commits). The client offers in-place. params: { path } (repository top)
   */
  | "no_commits"
  /**
   * The session's worktree folder is gone (removed by hand, or the disk is not mounted). Set as the
   * session error after a restart, and returned for `prompt`. params: { path }
   */
  | "worktree_missing"
  /** `gitInit` on a folder that is already in a repository (or has a `.git`): nothing done. params: { path } */
  | "already_git_repo"
  /** A git command failed; `detail` has git's message. */
  | "git_failed"
  /** `merge` on a session without a parent. params: { id } */
  | "not_a_chip"
  /** `startChip` from a chip: chips start no chips of their own (one level of nesting, SPEC 5.2). params: { id } */
  | "nested_chip"
  /** `startChip` from a session without a folder (POLISH-078): no repository to branch a chip from. params: { id } */
  | "scratch_chip"
  /** A `changes.*` command for a session without a folder (PANEL-093): it has no changes view. params: { id } */
  | "scratch_changes"
  /** `changes.commit` with an empty message (PANEL-093). */
  | "commit_message_required"
  /** `changes.commit` when the work tree has nothing to commit (PANEL-093). params: { id } */
  | "nothing_to_commit"
  /**
   * `startChip` while the session already has the most active chips (queued, running, waiting, or being
   * created): nothing started. params: { id, active, max }
   */
  | "chip_limit"
  /**
   * `merge` on a chip without a branch (in-place), or into a parent whose folder is on a detached HEAD.
   * params: { id } (the session without a branch)
   */
  | "no_branch"
  /** `merge` while the chip or its parent is running, queued or being merged. params: { id } (the busy session) */
  | "session_busy"
  /**
   * The merge stopped on conflicts and was aborted (`git merge --abort`): the parent's worktree is as before.
   * params: { branch, into, files (conflicted paths joined by "\n"), count }
   */
  | "merge_conflict"
  /**
   * The parent's worktree is not on the parent's branch any more (someone switched it): nothing merged.
   * params: { id (parent), expected, actual ("HEAD" when detached) }
   */
  | "branch_mismatch"
  /** git refused the merge for another reason (e.g. local changes in the way); `detail` has its message. params: { branch, into } */
  | "merge_failed"
  /** `resume` on a session that is not `stopped` or `error` (running, queued, done). params: { id, status } */
  | "not_resumable"
  /**
   * `delete` of a session failed while deleting one of its chips (they go first); the session and the
   * chips not deleted yet stay. `detail` has the chip's error. params: { id (the chip), code (its error code); path, from (those of `folder_in_use`) }
   */
  | "chip_delete_failed"
  /**
   * `delete` of a session that has chips, without `withChips: true`: nothing deleted. The client names
   * the chips in its dialog and sends `withChips`; also when `chipIds` (the chips the dialog named) no
   * longer match its chips: nothing is deleted. params: { id, count }
   */
  | "has_chips"
  /** A command named a connection the daemon does not know. params: { id } */
  | "unknown_connection"
  /** `connections.add` with an id another connection has. params: { id } */
  | "connection_exists"
  /**
   * `connections.remove` of a connection that sessions still use (their own model or their chip model):
   * nothing removed. params: { id, count } (sessions on it)
   */
  | "connection_in_use"
  /**
   * A connection field is missing or wrong. params: { field } (`id`, `type`, `name`, `url`, `format`,
   * `maxConcurrent`, `apiKey`), and for `format` also { type } (the connection type it does not fit)
   */
  | "connection_invalid"
  /** The connection needs an API key (cloud) and has none. params: { id } */
  | "api_key_required"
  /**
   * The key store (`<GREMLIN_HOME>/secrets.json`) could not store or delete a key: the file is broken
   * or cannot be written; `detail` says why. The name is from the Keychain store it replaced.
   */
  | "keychain_failed"
  /** A cloud connection was asked for a model pi-ai's catalog does not have. params: { connectionId, modelId } */
  | "unknown_model"
  /** `config.json` could not be written; `detail` has the reason. params: { path } */
  | "config_write_failed"
  /**
   * `permissionReply` for a request that is no longer pending: answered already, its turn was stopped,
   * the daemon restarted, or the mode changed and let the call through. Nothing done. params: { id, requestId }
   */
  | "permission_request_gone"
  /** `permissionReply` with `always` for a request that offers no «Всегда» (a dangerous call). params: { id, requestId } */
  | "always_not_offered"
  /**
   * `questionReply` for a question that is no longer pending (CHAT-097): answered already, its turn was
   * stopped, or the daemon restarted. Nothing done. params: { id, requestId }
   */
  | "question_request_gone"
  /**
   * `roleSwitchReply` for a request that is no longer pending (protocol 47, ROLE-197): answered already, its turn was
   * stopped, or the daemon restarted. Nothing done. params: { id, requestId }
   */
  | "role_switch_request_gone"
  /**
   * `questionReply` with an answer the question does not take (CHAT-097): an option number outside its
   * options, or an empty text. The question still waits. params: { id, requestId }
   */
  | "invalid_answer"
  /**
   * `chipProposalReply` for a proposal that is not pending (CHAT-099): unknown, started or dismissed already, or
   * being started by another reply. Nothing done. params: { id, proposalId }
   */
  | "chip_proposal_gone"
  /** `setRole` or `create` with a role that is not one of `ROLE_IDS` (ROLE-186). params: { role } */
  | "unknown_role"
  /**
   * `setRole` or `create` with a role the session cannot have (ROLE-186). params: { role, reason } with `reason`
   * `session_kind` (not for this kind of session; also { kind }) or `small_model` (the model's window is below
   * `ROLE_MIN_WINDOW`; also { window, minWindow }).
   */
  | "role_unavailable"
  /** `setPermissionMode` on a chip: chips follow their parent's mode, change the parent's. params: { id, parentId } */
  | "mode_follows_parent"
  /** `setPermissionMode` or `create` with a mode other than `ask`, `auto`, `bypass`. params: { mode } */
  | "invalid_permission_mode"
  /** A rule command with an empty pattern or shell syntax in it (quotes, `;`, `|`, `$`, globs). params: { pattern } */
  | "invalid_rule"
  /** `permissions.removeProjectRule` or `permissions.removeAutoRule` named no existing rule. params: { id } or { list, pattern } */
  | "unknown_rule"
  /**
   * A model profile field is wrong (SPEC 4.3). params: { field } (`modelId`, `contextWindow`, `maxTokens`,
   * `temperature`, `repeatPenalty`, `compat`, `compat.<flag>`, `reasoning`, `editMode`, `format`), and for `format` also
   * { type } (the connection type it does not fit). With { conflict } (`reasoning` or `temperature`): the
   * field cannot go with that one (in the Messages format, thinking on drops the temperature); with
   * { conflict: "compat.supportsReasoningEffort" }: reasoning on in the Chat format needs that flag or a
   * thinking format other than `openai`. For `maxTokens` above the catalog model's ceiling: { max }.
   */
  | "profile_invalid"
  /**
   * `models.load` / `models.unload` on a connection whose server cannot load or unload models from the app
   * (only LM Studio can, SPEC 4.1). params: { id, type }
   */
  | "model_control_unsupported"
  /**
   * The server does not have this model (`models.load`, `setModel`) or has it not loaded (`models.unload`).
   * params: { connectionId, modelId }
   */
  | "model_not_found"
  /** The server refused or failed to load or unload the model; `detail` has its message. params: { connectionId, modelId } */
  | "model_load_failed"
  /** The server refused the connection's key (or wants one: LM Studio's `LM_API_TOKEN`). params: { id } */
  | "connection_auth_failed"
  /** A command named an MCP server the daemon does not know (globally, or in the project's `.mcp.json`). params: { name } */
  | "unknown_mcp_server"
  /** `mcp.add` with a name a global MCP server already has. params: { name } */
  | "mcp_server_exists"
  /**
   * An MCP server field is missing or wrong. params: { field } (`name`, `type`, `command`, `args`, `env`,
   * `env.<NAME>`, `secretEnv.<NAME>`, `url`, `headers`, `headers.<Name>`, `secretHeaders.<Name>`, `timeoutMs`).
   * Also the status error of a `.mcp.json` entry the daemon cannot use (scope `project`).
   */
  | "mcp_server_invalid"
  /** The project's `.mcp.json` is not a JSON object with `mcpServers`; `detail` says why. params: { path } */
  | "mcp_project_config_invalid"
  /** A project MCP server (`.mcp.json`) is not approved for this project (or its entry changed since). params: { name, project } */
  | "mcp_needs_approval"
  /**
   * `mcp.approveProject` with a `configHash` that is no longer the entry's: `.mcp.json` changed after the
   * client showed it. Nothing approved; the client shows the new entry. params: { name, project }
   */
  | "mcp_config_changed"
  /** The MCP server could not be started or did not answer `initialize`; `detail` has the reason (stderr tail). params: { name } */
  | "mcp_start_failed"
  /** The MCP server's process ended or its link closed while in use. params: { name } */
  | "mcp_server_exited"
  /** The HTTP MCP server answered 401: it needs a login (MCP-049). params: { name } */
  | "mcp_unauthorized"
  /** An MCP request took longer than its timeout. params: { name, timeoutMs } and { tool } for a call */
  | "mcp_timeout"
  /** The MCP server answered a request with an error; `detail` has its message. params: { name } and { tool } for a call */
  | "mcp_request_failed"
  /**
   * The MCP server failed a moment ago and its pause before the next start is not over (params:
   * { name, retryInMs }), or it failed too often in a row and waits for `mcp.restart` (no `retryInMs`).
   * `detail` has the last error's code.
   */
  | "mcp_unavailable"
  /**
   * A `.mcp.json` entry names an environment variable (`${VAR}`) the daemon does not have and gives no
   * default (`${VAR:-default}`): the server does not start. params: { name, variable }
   */
  | "mcp_env_missing"
  /** `mcp.settings` with a wrong field. params: { field } (`mode`, `threshold`) */
  | "mcp_settings_invalid"
  /**
   * An MCP tool call of the model named a server that changed since the turn's tools were listed (its
   * entry, or a project server now hides the global one, or the tool is no longer read-only as Авто
   * assumed): not called; the next turn has the new tools. params: { name, tool }
   */
  | "mcp_server_changed"
  /** `mcp.login` / `mcp.logout` for a stdio server: only HTTP servers sign in. params: { name } */
  | "mcp_oauth_unsupported"
  /** The authorization server (or the MCP server's metadata) did not answer; `detail` has the network error. params: { name } */
  | "mcp_oauth_unreachable"
  /**
   * The login failed. params: { name, reason? }: `reason` is the OAuth error code when the authorization
   * server gave one (`invalid_grant`: the code expired or was used already; `invalid_client`, ...), or
   * `no_callback` (the daemon has no callback page), `token_not_storable` (a token too long for `secrets.json`),
   * `no_dynamic_registration` (the authorization server registers no clients, RFC 7591: this app has no client
   * id there, LINK-104).
   * `detail` has the server's description.
   */
  | "mcp_oauth_failed"
  /** The user refused the access in the browser (`access_denied`). params: { name } */
  | "mcp_oauth_denied"
  /** The browser did not come back in time (10 min). params: { name } */
  | "mcp_oauth_timeout"
  /** A newer login of the same server, a logout or the daemon's stop ended this login. params: { name } */
  | "mcp_oauth_cancelled"
  /** The callback page was opened with a `state` of no login in flight (forged, used already or expired); nothing changed. */
  | "mcp_oauth_state_invalid"
  /** A connector command named a connector the catalog does not have (LINK-104). params: { id } */
  | "unknown_connector"
  /**
   * `connectors.connect` of a service whose OAuth does not let this app in (LINK-104): sign in with a token
   * (`connectors.setToken`). params: { id, reason } (`no_dynamic_registration`). Nothing was created.
   */
  | "connector_oauth_unavailable"
  /** `connectors.setToken` with an empty token or one with spaces or control characters. params: { id } */
  | "connector_token_invalid"
  /**
   * A global MCP server of the connector's name is the user's own (not made by the connector): the
   * connector cannot use the name. params: { id, name }
   */
  | "connector_name_taken"
  /**
   * The connector's entry in `config.json` is on another transport or URL than the catalog's (an old or
   * hand-edited entry): no token goes there; `connectors.disconnect` removes it (LINK-104). params: { id }
   */
  | "connector_url_mismatch"
  /** `mcp.update` of a server a connector made (LINK-104): the connector commands change it. params: { name } */
  | "connector_managed"
  /**
   * `mcp.saveJson` with a text that is not a valid MCP servers JSON (MCP-182); nothing changed. params: { line,
   * column, reason } and by reason: `token` (`syntax`: the character found), `key` (`duplicate`), `name` (the
   * server), `field` (`unknown_field`, `transport_field`, `field`, `secret`: the field, `env.NAME` / `headers.Name`
   * for one value). Reasons: `syntax`, `end` (the text stops early), `duplicate` (a key twice in one object), `root`
   * (not an object with `mcpServers`), `servers` (`mcpServers` is not an object), `entry` (a server is not an
   * object), `name` (not a usable server name), `connector` (a connector's name), `unknown_field`, `transport_field`
   * (a field of the other transport: `url` with `command`), `field` (a wrong value), `secret` (a placeholder that
   * names no stored secret), `size` (the text, or the servers it makes, over 1 MiB).
   */
  | "mcp_json_invalid"
  /** `mcp.saveJson` of a text made before the servers changed (elsewhere): nothing changed; the client reads it again. */
  | "mcp_json_stale"
  /**
   * The model server refused a request as longer than the model's context window, also after the daemon
   * compacted the context and repeated the request once (M6). `detail` has the server's text.
   */
  | "context_overflow"
  /** `compact` of a session whose context has too little to compact (no older turns to summarize). params: { id } */
  | "nothing_to_compact"
  /**
   * A compaction failed; the context the model gets stays as it was. params: { method, reason }: `reason`
   * is `llm_error` or `llm_unreachable` (the summary request failed; `detail` has the server's text),
   * `empty_summary` (the model answered no text, twice), `summary_cut` (the summary hit the reply length limit, twice),
   * `invalid_view` (the method broke a tool call and its result apart), `no_gain` (the new context would not be smaller),
   * `window_too_small` (the model's window has no room for a summary request).
   */
  | "compaction_failed"
  /** `compaction.settings` with a wrong field. params: { field } (`threshold`, `method`) */
  | "compaction_settings_invalid"
  /**
   * `memory.settings` with a wrong field (protocol 27, MEM-129). params: { field } (`changes`, `embeddings`,
   * `connectionId`: no such connection, or one without embeddings).
   */
  | "memory_settings_invalid"
  /** `web.settings` with a wrong field (protocol 30, WEB-135). params: { field } (`changes`, `enabled`, `searxngUrl`) */
  | "web_settings_invalid"
  /** `toolGroups.settings` with a wrong field (protocol 39, TOOL-173). params: { field } (`changes`, `startGroups`) */
  | "tool_groups_settings_invalid"
  /** `imageGen.settings` with a wrong field (protocol 50, IMG-203). params: { field } (`changes`, `comfyuiPath`) */
  | "image_gen_settings_invalid"
  /**
   * `imageServers.start` or `imageServers.stop` failed (protocol 50, IMG-203): no such install, a server that did not
   * start in time, one Code Gremlin did not start. params: { id }; `detail` has the daemon's reason (English).
   */
  | "image_server_failed"
  /** `web.test` without a SearXNG address in the settings or the command (protocol 30). */
  | "web_search_not_configured"
  /** SearXNG could not be reached or did not answer in time (protocol 30). params: { url }; `detail` has the reason. */
  | "web_search_unreachable"
  /**
   * SearXNG refused the JSON format (HTTP 403) or answered something else than JSON (protocol 30): `json` is not in
   * `search.formats` of its `settings.yml`. params: { url }
   */
  | "web_search_no_json"
  /** SearXNG answered with another HTTP error (protocol 30). params: { url, status } */
  | "web_search_error"
  /** `memory.file` with a wrong field (protocol 28, MEM-130). params: { field } (`file`, `content`, `revision`) */
  | "memory_file_invalid"
  /**
   * `memory.file` with `revision`: the file changed since that read (the model or another window wrote it). Nothing
   * written; read it again. params: { file }
   */
  | "memory_file_conflict"
  /** `memory.file`: the text is over the file's limit. Nothing written. params: { file, limit, length } */
  | "memory_file_too_long"
  /** `memory.file`: the file cannot be read or written (a link in its place, no access); `detail` says why. params: { file } */
  | "memory_file_failed"
  /** `memory.file` to a daemon that runs without the memory files. */
  | "memory_unavailable"
  /**
   * A canvas file (CNV-169, protocol 38) cannot be used at that path. params: { reason } (`session_unknown`, `outside`
   * of the session's drawings root, `not_canvas`: not a `<name>.canvas.json` file, `missing`).
   */
  | "canvas_path"
  /**
   * The canvas file, or a change to it, breaks the format (CNV-169). Nothing written. params: { reason } (`json`,
   * `shape`, `id`, `duplicate_id`, `number`, `size`, `label`, `kind`, `frame_path`, `edge_end`, `too_many`), and `at`
   * (where: `nodes[2].w`, a node's id) when known.
   */
  | "canvas_invalid"
  /** The canvas file has a later format version than this daemon reads (CNV-169). params: { version } */
  | "canvas_version"
  /** The canvas file is (or would be) over its limit (CNV-169). params: { limit } (bytes) */
  | "canvas_too_large"
  /** The canvas file cannot be written (no access, a full disk); `detail` says why. */
  | "canvas_failed"
  /** `openrouter.key.set` with a value that cannot be a key (empty, too long, control characters). Nothing changed. */
  | "openrouter_key_invalid"
  /** No OpenRouter key is stored (`openrouter.key.test` without one; a `jev` compaction fell back to the summary). */
  | "openrouter_no_key"
  /** OpenRouter refused the key (HTTP 401 or 403). params: { status } */
  | "openrouter_unauthorized"
  /**
   * OpenRouter answered with another HTTP error (402 no credits, 429 rate limit, 404 no endpoint that keeps
   * zero data retention, 5xx). params: { status }; `detail` has the start of the body, without the key.
   */
  | "openrouter_error"
  /** OpenRouter could not be reached, or did not answer in time. `detail` has the reason. */
  | "openrouter_unreachable"
  /**
   * OpenRouter answered something that is not a Jev answer (malformed JSON, missing answers, a probability
   * outside 0..1). params: { question } when one answer is wrong.
   */
  | "openrouter_invalid_answer"
  /** A `jev` compaction: the history does not fit one Jev request, even shortened. Fell back to the summary. */
  | "jev_history_too_long"
  /**
   * A `jev` compaction removed less than 25% of the context (or nothing: no older tool calls), or what it left
   * still does not fit the model's window. params: { reduction } (percent, 0..100, rounded down). Fell back to
   * the summary.
   */
  | "jev_low_gain"
  /** Unexpected daemon failure; `detail` has the message. */
  | "internal";

/** A user-facing error: localized by the client from `code` and `params`. */
export interface UserError {
  code: ErrorCode;
  params?: Params;
  /** Raw text from the provider or runtime, for diagnostics only (not localized). */
  detail?: string;
}

/** SPEC 5.1. `waiting`: the session waits for the user's answer to `permissionRequest` (CONN-037). */
export type SessionStatus = "queued" | "running" | "waiting" | "done" | "error" | "stopped";

export type Isolation = "worktree" | "in-place";
/** SPEC 7: `ask` (Запрос), `auto` (Авто), `bypass`. */
export type PermissionMode = "ask" | "auto" | "bypass";

/**
 * Why a tool call needs the user's permission (CONN-037), localized by the client. New codes may
 * come; a client shows an unknown one as a generic reason.
 * - `outside_worktree` (dangerous): the call reads, writes or runs outside the session's worktree (its
 *   `worktree`, or `cwd` for an in-place session), symlinks followed. params: { path } (physical path)
 * - `git_metadata` (dangerous): a write to, or a command that names, git's own files (`.git`, its
 *   config and hooks): they decide what later git commands run. params: { path }
 * - `denylist` (dangerous): a command matches a denylist pattern of Auto. params: { pattern, command }
 * - `ask_mode`: the session is in Запрос, which asks before every change and command. params: { tool }
 * - `unknown_command`: in Auto, a command no allowlist pattern or project rule covers. params: { command }
 * - `dynamic_command`: a command the daemon cannot check before it runs (a variable or substitution in
 *   the program name or a path, `eval` of computed text, a folder `cd` cannot know). params: { command }
 * - `unknown_tool`: a tool the permission rules do not know. params: { tool }
 */
export type PermissionReasonCode =
  | "outside_worktree"
  | "git_metadata"
  | "denylist"
  | "ask_mode"
  | "unknown_command"
  | "dynamic_command"
  | "unknown_tool"
  /** Запрос mode: a call of an MCP tool. params: { server, tool } (the pi name is the request's `tool`) */
  | "mcp_tool"
  /** Авто mode: an MCP tool its server does not mark read-only (`readOnlyHint`). params: { server, tool } */
  | "mcp_not_read_only"
  /**
   * Авто mode (protocol 30, WEB-135): `web_fetch` of a URL that is neither in this session's `web_search` results nor
   * in the user's messages (the model made it up or took it from a page). params: { url }
   */
  | "web_url_unknown"
  /**
   * Dangerous (protocol 30): `web_fetch` of `localhost`, a loopback, private, link-local or other non-public address
   * (the host's DNS answer counts). params: { url, host, address } (`address` "" for a name like `localhost`)
   */
  | "web_local_address"
  /** Dangerous (protocol 30): `web_fetch` of a URL that is not http or https. params: { url, scheme } */
  | "web_scheme"
  /** Dangerous (protocol 30): `web_fetch` of a port other than 80 (http) or 443 (https). params: { url, port } */
  | "web_port"
  /**
   * Protocol 30: the session's context holds web content (`web_fetch`, or `web_search` results), so a command, a file
   * change, an MCP tool that is not read-only, a task or a memory write asks. params: { kind: "fetch", domain } or
   * { kind: "search", query }. Protocol 31 (WEB-137): it stays while the content is in the context (until a compaction
   * removes it), and a message from another session with web data in its context brings it; then params also have
   * `via` (`chip` or `parent`), `viaId` and `viaTitle`: that session, which read it.
   */
  | "web_tainted"
  /**
   * Protocol 37 (BRW-157): `browser_type`, or `browser_key` with keys that type or may send a form (anything but keys
   * that only move), enters text or sends a form on a page; asked in Запрос and Авто, never with «Всегда».
   * params: { tool, ref?, keys? } (never the typed text)
   */
  | "browser_input"
  /**
   * Protocol 37 (BRW-157): `browser_navigate` of a known URL whose host name did not resolve when checked (an error, no
   * answer in 5 s): its addresses are unchecked, the browser may still reach them. params: { url, host }
   */
  | "web_unresolved"
  /**
   * Protocol 46 (ROLE-186): the session's role does not write this (`RoleInfo.writes`: Ревьюер, PM): a file write (for
   * PM: other than a `.md` file), a change of a drawing or a canvas in a folder, a command that may change files
   * (anything but the commands that only look at files and git, a redirect to a file; tests and builds too), an MCP tool
   * not marked read-only, `start_task` or `message_task` is asked about in Запрос and Авто, never with «Всегда».
   * params: { role, tool }
   */
  | "role_limit"
  /**
   * Protocol 53 (POLISH-222): in a chat, `write`, `edit` and every `bash` call ask in Авто too (only Bypass runs them
   * without asking); «Всегда» is a rule of that chat. params: { tool }
   */
  | "chat_change"
  /**
   * Dangerous (protocol 53, POLISH-222): in a chat, a read, write or command reaches a protected place: the daemon's data
   * folder (`GREMLIN_HOME`: keys, sessions, memory) or a store of the user's credentials (`~/.ssh`, `~/.aws` and the
   * like), symlinks followed. Asked in Запрос and Авто, `read` too, never with «Всегда». params: { path } (physical path)
   */
  | "sensitive_path"
  /**
   * Dangerous (protocol 53, POLISH-222): in a chat, a read or change of a file that has another hard link: its other
   * name may be in a protected place. Asked in Запрос and Авто, `read` too, never with «Всегда». params: { path }
   */
  | "hard_link";

export interface PermissionReason {
  code: PermissionReasonCode;
  params: Params;
}

/**
 * A rule of a project (from «Всегда»): what it lets through without asking, in Запрос and Авто.
 * - `command`: bash commands that start with these words (`bun test` covers `bun test src/a.test.ts`).
 * - `edit`: `write` and `edit` inside the session's worktree.
 * - `tool`: every call of a tool the rules do not know otherwise.
 * A dangerous call (denylist, outside the worktree) is never covered.
 */
export type PermissionRule =
  | { kind: "command"; prefix: string }
  | { kind: "edit" }
  | { kind: "tool"; tool: string }
  /** One tool of an MCP server (MCP-048): `tool` is its name on the server, `scope` and `server` say which server. */
  | { kind: "mcpTool"; scope: McpScope; server: string; tool: string };

/** A stored project rule. */
export type ProjectRule = PermissionRule & { id: string; createdAt: number };

/** Answer to a permission request (the card's buttons). */
export type PermissionDecision = "once" | "always" | "deny";

/**
 * How a permission request ended (`permissionResolved`).
 * - `once`, `always`, `deny`: the user's `permissionReply`.
 * - `aborted`: the turn was stopped (`abort`, delete, daemon shutdown); the call did not run.
 * - `mode`: `setPermissionMode` changed the mode so that the call needs no permission; it ran.
 * - `rule`: a «Всегда» in another session of the project added a rule that covers the call; it ran.
 */
export type PermissionOutcome = PermissionDecision | "aborted" | "mode" | "rule";

/**
 * A chapter of a session (PANEL-092, DESIGN-SPEC 8.1 «Главы»): a stage of the agent's work, which the model
 * starts by calling `chapter`. In a chat the daemon also sets one after a turn without that call (POLISH-124): it
 * then starts at the turn's user message (`userAt`) and `toolCallId` is `user:<userAt>`, no call's id. The current chapter is the last one.
 */
export interface Chapter {
  /** 1-based number in the session, in order. */
  n: number;
  /** Short name, as the model gave it (trimmed, whitespace folded, at most 60 characters). */
  title: string;
  /** When it started (ms since epoch). */
  at: number;
  /**
   * The `chapter` call that started it: its place in the transcript (the assistant message with this call).
   * `user:<userAt>` for a chapter the daemon set (`userAt`): it names no call.
   */
  toolCallId: string;
  /**
   * How many earlier assistant messages of the transcript have a `chapter` call with the same `toolCallId` (0 for
   * most): some model servers reuse call ids across replies, so the id alone may not name one reply. With
   * `userAt`: how many earlier user messages have that `timestamp`.
   */
  nth: number;
  /**
   * A chapter the daemon set after a chat turn in which the model did not call `chapter` (POLISH-124, protocol 25):
   * the `timestamp` of the user message that started that turn, its place in the transcript. Absent for a
   * chapter of a `chapter` call.
   */
  userAt?: number;
}

/**
 * A question of the agent to the user (CHAT-097, DESIGN-SPEC 5.4): the model called `ask_user`. Set on the
 * session while it is `waiting` (`SessionMeta.questionRequest`) and sent as `questionRequest`. Like a
 * permission request it dies with its turn and with the daemon: after a restart the session is `stopped`
 * and the question is gone. Absent from daemons before protocol 9.
 */
export interface QuestionRequest {
  /** Unique id; `questionReply` names it. */
  id: string;
  /** The `ask_user` call that asks it. */
  toolCallId: string;
  /** The question, as the model wrote it (trimmed). */
  question: string;
  /**
   * 2-4 options (trimmed, non-empty, distinct), numbered 1.. in this order. A question to the parent (`to`) may
   * have none: then only an answer in words.
   */
  options: string[];
  /** The option the model recommends, 1-based. Absent: none. */
  recommended?: number;
  /**
   * `parent` (protocol 23, TALK-121): a chip's `ask_parent`. The parent session answers it with `message_task`;
   * the user can answer it in the chip with `questionReply` like any question. Absent: `ask_user`.
   */
  to?: "parent";
  /** When it was asked (ms since epoch). */
  at: number;
}

/** Status of a plan step (CHAT-098). */
export type PlanStepStatus = "pending" | "in_progress" | "done";

/** One step of the agent's plan (CHAT-098): its text (trimmed, one line) and status. */
export interface PlanStep {
  text: string;
  status: PlanStepStatus;
}

/**
 * The agent's plan of the session's turn (CHAT-098, DESIGN-SPEC 5.5 element 01): the last `update_plan` call
 * replaced it whole. Kept on the session (`SessionMeta.plan`, saved with it) from that call until the next
 * user turn starts. Absent from daemons before protocol 11.
 */
export interface TaskPlan {
  /** 1-12 steps in order. */
  steps: PlanStep[];
  /** The `update_plan` call that set it. */
  toolCallId: string;
  /** When it was set (ms since epoch). */
  at: number;
}

/**
 * The agent's end-of-turn summary (CHAT-100, DESIGN-SPEC 5.5 element 02), from a `turn_summary` call: what changed,
 * what was not verified, and a decision only when the next move is the user's. Kept in the call's result
 * (`ChatMessage.summary`), so it stays with its turn and survives a restart. The user answers a decision by sending
 * the chosen option as their next message.
 */
export interface TurnSummary {
  /** What is now true or changed, one to three sentences. Its first lines are the session's `recap`. */
  changed: string;
  /** What the agent did not check; absent when it said nothing. */
  unverified?: string;
  /** A question for the user with 1-3 answers (the recommended one first); absent when nothing waits on the user. */
  decision?: { question: string; options: string[] };
}

/** Where a chip proposal stands (CHAT-099): waiting for the user, started as a chip, or dismissed. */
export type ChipProposalStatus = "pending" | "started" | "dismissed";

/**
 * A chip the agent proposed with `propose_chip` (CHAT-099, DESIGN-SPEC 5.5 element 04): not started until the user
 * says so (`chipProposalReply`). Kept on the session (`SessionMeta.chipProposals`), saved with it.
 */
export interface ChipProposal {
  /** Unique id; `chipProposalReply` names it and the call's result carries it (`ChatMessage.chipProposal`). */
  id: string;
  /** The `propose_chip` call that made it. */
  toolCallId: string;
  /** The chip's title, one line. */
  title: string;
  /** The chip's task. */
  brief: string;
  status: ChipProposalStatus;
  /** When it was proposed (ms since epoch). */
  at: number;
  /** With `started` or `dismissed`: when the user decided. */
  decidedAt?: number;
  /**
   * Protocol 31 (WEB-137): the session's web data when it proposed the chip; the chip starts with it in its context.
   */
  web?: WebTaintSource[];
  /** With `started`: the chip's id. */
  chipId?: string;
}

/** A question as the daemon checked and asked it (`QuestionRequest` without its ids and time). */
export interface AskedQuestion {
  question: string;
  options: string[];
  recommended?: number;
  /** `parent`: an `ask_parent` call (protocol 23, TALK-121). */
  to?: "parent";
}

/** Who answered a question to the parent (protocol 23, TALK-121): the parent session or the user in the chip. */
export type QuestionAnsweredBy = "parent" | "user";

/** The user's answer to a question: an option by its 1-based number, or their own text. */
export type QuestionAnswer = { option: number } | { text: string };

/**
 * How a question ended (`questionResolved`): `answered` (with the answer), or `aborted` (the turn was
 * stopped, the session deleted, the daemon shut down).
 */
export type QuestionOutcome = "answered" | "aborted";

/**
 * A tool call waiting for the user's answer (DESIGN-SPEC 5.3). Set on the session while it is `waiting`
 * (`SessionMeta.permissionRequest`) and sent as `permissionRequest`. A request dies with its turn and
 * with the daemon: after a restart the session is `stopped` and the request is gone.
 */
export interface PermissionRequest {
  /** Unique id; `permissionReply` names it. */
  id: string;
  toolCallId: string;
  /** Tool name: `bash`, `write`, `edit`, `read`, ... */
  tool: string;
  /** The tool's arguments as the model gave them (`{ command }` for bash, `{ path, ... }` for files). */
  args: unknown;
  /** The red card: a denylist command or an action outside the worktree. No «Всегда». */
  dangerous: boolean;
  /** Why it is asked, the most serious first; never empty. */
  reasons: PermissionReason[];
  /**
   * The rules «Всегда» would add to the project (the card may show them). Absent: «Всегда» is not
   * offered (a dangerous call, or a part no rule can describe, e.g. a substitution).
   */
  alwaysRules?: PermissionRule[];
  /** The project the rules go to: the repository's main folder, shared by all its worktrees. */
  project: string;
  /** When it was asked (ms since epoch). */
  at: number;
  /** A call of an MCP tool (MCP-048): its server and the tool's own name; `tool` is `mcp__<server>__<tool>`. */
  mcp?: McpCallRef;
  /**
   * A call made by a `script` (Code Mode, MCP-050): the id of that `script` call. `toolCallId` is then
   * `<parentToolCallId>.<n>`, and the call is not in the transcript by itself (see `NestedToolCall`).
   */
  parentToolCallId?: string;
  /**
   * A browser action bound to a page (BRW-164): the address of the tab it will act on, as that tab showed it when the
   * card was made (the agent's call may name no tab, and the user may have switched tabs since).
   */
  browserPage?: string;
  /**
   * The call of one of the session's subagents (protocol 52, CHIP-217), not of the session itself: the card shows in the
   * session (it is `waiting` while the card is there) and names the subagent; `permissionReply` with the session's id
   * answers it. `toolCallId` is the subagent's call, not in the session's transcript.
   */
  subagent?: { id: string; name: string };
}

/**
 * How a subagent stands (protocol 52, CHIP-217): `queued` waits for a run slot, `running` works (a permission card
 * included), `done` finished and reported, `error` failed and reported, `interrupted` stopped with its parent or by a
 * daemon restart (no report). A client treats an unknown status like `interrupted`.
 */
export type SubagentStatus = "queued" | "running" | "done" | "error" | "interrupted";

/**
 * A background subagent of a session (protocol 52, CHIP-217): a helper the session's agent started with
 * `start_subagent`. It works in the session's folder, with no worktree, branch or session of its own, and its result
 * comes back to the session as a message.
 */
export interface SubagentInfo {
  id: string;
  /** Short name, unique in the session (for example «Puffer»). */
  name: string;
  status: SubagentStatus;
  /** When it was started (ms since epoch). */
  startedAt: number;
  /** When it ended (`done`, `error`, `interrupted`). */
  endedAt?: number;
}

/** The server and tool behind an MCP tool name `mcp__<server>__<tool>` (MCP-048). */
export interface McpCallRef {
  server: string;
  scope: McpScope;
  /** The tool's name on its server. */
  tool: string;
  /** The server's entry as listed for the turn (opaque): «Всегда» is refused once the server is another. */
  revision?: string;
}

/** The rules of Auto and of the projects (`permissionRules`, settings «Правила Авто»). */
export interface PermissionRulesState {
  /** Mode of new root sessions when `create` names none. */
  defaultMode: PermissionMode;
  auto: {
    /** Commands Auto runs without asking (patterns of words). */
    allow: string[];
    /** Dangerous commands: always asked, with a red card. */
    deny: string[];
    /**
     * The built-in lists (protocol 19, POLISH-119): a pattern of `allow`/`deny` that is in its list here
     * is built in, the rest the user added; `permissions.resetAutoRules` puts a list back to these.
     * Absent from older daemons.
     */
    defaults?: { allow: string[]; deny: string[] };
  };
  /** Rules from «Всегда», per project (repository main folder), projects in name order. */
  projects: { project: string; rules: ProjectRule[] }[];
}

export interface SessionModelRef {
  connectionId: string;
  modelId: string;
}

/**
 * Why a `queued` session waits (SPEC 4.4), localized by the client (the sidebar shows it as the recap).
 * - `connection_busy`: every run slot of the session's connection is taken ("В очереди").
 *   params: { connectionId, connection (display name), limit }
 * - `connection_offline`: the connection's model server does not answer ("Ждёт <connection>"); the
 *   session starts (or continues its turn) by itself once the server is back.
 *   params: { connectionId, connection (display name), url }
 */
export type QueueReasonCode = "connection_busy" | "connection_offline";

export interface QueueReason {
  code: QueueReasonCode;
  params: Params;
}

/**
 * Who stopped a session (CHIP-030), for the client's text («остановлен вами», «остановлен при
 * перезапуске»). New codes may come; a client treats an unknown one as an unknown stop.
 * - `user`: the `abort` command (the user stopped the run, or took the session out of the queue);
 *   a chip's parent was notified.
 * - `restart`: the daemon stopped (shutdown) or died with the session running or queued; nobody was notified.
 * - `delete`: a `delete` of the session (or of its parent) stopped it and then failed; the session stays.
 */
export type StopReasonCode = "user" | "restart" | "delete";

export interface StopInfo {
  reason: StopReasonCode;
  /** When it stopped (ms since epoch). After a crash: when the daemon found the session at start. */
  at: number;
}

/** Session metadata as the sidebar sees it (SPEC 5.1). */
export interface SessionMeta {
  id: string;
  /** null = root session. */
  parentId: string | null;
  title: string;
  /** Project folder the user picked. */
  repoRoot: string;
  /** Where the agent actually works (worktree or repoRoot). */
  cwd: string;
  /**
   * Worktree branch, null for in-place sessions. A root worktree session is made on a detached HEAD and gets its
   * branch `agent/<slug>` with its first change of files (CHIP-112): before its first `write`/`edit`, at the end of a
   * turn that changed files another way, before a commit or a merge into it. Until then null; a `session` event
   * carries the new name.
   */
  branch: string | null;
  isolation: Isolation;
  /**
   * Root folder of the session's git worktree (`<GREMLIN_HOME>/worktrees/<repo>/<session-id>`).
   * Absent for in-place sessions. `cwd` is this folder, or the picked subfolder inside it.
   */
  worktree?: string;
  /**
   * A session without a folder (POLISH-078): it works in its own empty folder
   * `<GREMLIN_HOME>/scratch/<session-id>` (`repoRoot` and `cwd`, not git, `isolation` `in-place`), which
   * goes with the session's delete. No chips and no project MCP servers; its folder never changes (a
   * folder picked later is a new session). Absent for every other session and from older daemons.
   */
  scratch?: true;
  /**
   * A chat session (POLISH-113): no folder at all (`repoRoot` and `cwd` are `""`, `isolation` `in-place`), no file
   * tools (`read`, `write`, `edit`, `bash`) and no chip tools, only the global MCP servers and connectors. Never a
   * chip. Absent for every other session and from daemons before protocol 18.
   */
  chat?: true;
  /**
   * Who made the session (CLI-234): `cli` for a root session the command line created; the sidebar marks it «CLI».
   * Saved with the session. Absent for sessions made in the app, for chips and from daemons before protocol 55.
   */
  origin?: SessionOrigin;
  /**
   * The session may only run on a connection on this Mac, a loopback address (REL-240, CONN-252: `gremlin review`
   * without `--connection`): a run whose connection is elsewhere at its start fails with `cloud_needs_connection` and sends nothing. Saved with the session; its
   * chips and subagents carry it too. Absent: any connection.
   */
  localOnly?: true;
  /**
   * The session may only run on a local connection, on this Mac or on the local network (protocol 61, CONN-252: a review
   * whose `--connection` names a server there): a run on a cloud one fails with `cloud_needs_connection` and sends
   * nothing. Saved with the session; its chips and subagents carry it too.
   */
  ownServersOnly?: true;
  /**
   * A read-only code review (REL-241: `gremlin review`): every run of the session gets only its review tools (`read`,
   * `skill_read`, `memory_read`, `update_plan`, `chapter`, `turn_summary`), no MCP tools and no web tools; any other call is
   * denied. Saved with the session. Absent: the session's usual tools. Absent from daemons before protocol 57.
   */
  review?: true;
  /**
   * Where a worktree session forked from (PANEL-093): `branch` checked out in the picked folder (the parent's
   * branch for a chip; null on a detached HEAD) and the `commit` its worktree was made from. The changes view
   * compares the session with it. Absent for in-place sessions and those made by daemons before protocol 8.
   */
  base?: { branch: string | null; commit: string };
  model: SessionModelRef;
  /**
   * The model `setModel` chose while a turn was under way (POLISH-085): the session runs on it from its next
   * turn, then `model` is this and the field goes. Absent: no change waits. Absent from daemons before protocol 6.
   */
  pendingModel?: SessionModelRef;
  /**
   * The session's role (protocol 46, ROLE-186): `companion` in a chat, `coder` elsewhere unless chosen (`create`,
   * `setRole`, a chip's role from `start_task`). Saved with the session. Absent only from daemons before protocol 46.
   */
  role?: RoleId;
  /**
   * The role `setRole` chose while a turn was under way (ROLE-186): it applies when that turn ends, then `role` is this
   * and the field goes. Absent: no change waits.
   */
  pendingRole?: RoleId;
  /**
   * With `pendingRole` (protocol 47, ROLE-197): the agent chose it with `role_switch`, for this reason; its `roleChange`
   * then has reason `agent`. Absent: the user chose it (`setRole`).
   */
  pendingRoleReason?: string;
  /**
   * Model for this session's chips when `start_task` names none (the "Модель для чипов" field of the
   * new session form). Absent: chips run on `model`. Root sessions only.
   */
  chipModel?: SessionModelRef;
  /**
   * Chips start with their parent's mode; changing a root session's mode changes its chips' too
   * (`setPermissionMode`).
   */
  permissionMode: PermissionMode;
  status: SessionStatus;
  /** The tool call waiting for the user's answer; set only while status is `waiting` (CONN-037). */
  permissionRequest?: PermissionRequest;
  /** The agent's question waiting for the user's answer; set only while status is `waiting` (CHAT-097). */
  questionRequest?: QuestionRequest;
  /**
   * The agent's ask to work as a role with more rights (protocol 47, ROLE-197); set only while status is `waiting`.
   */
  roleSwitchRequest?: RoleSwitchRequest;
  /**
   * A chip's latest progress note to its parent (`notify_parent`, protocol 24, TALK-122): the parent's chip card
   * shows it. Saved with the chip. Absent: none yet.
   */
  parentNote?: { text: string; at: number };
  /**
   * Web data in the session's context (protocol 31, WEB-137, SPEC 6.9 layer 3): what was read, oldest first, at most
   * `MAX_WEB_TAINT`. While it is set, risky calls ask (`web_tainted`). Saved with the session; it goes when a
   * compaction leaves no web result and no message marked `ChatMessage.web` in the context. Absent: clean.
   */
  webTaint?: WebTaintSource[];
  /**
   * The tool groups turned on in this session (protocol 39, TOOL-173), in the order they came on: by `tools_enable`,
   * the start settings, the parent (`start_task`) or the daemon's rules for the user's messages. They stay on until the
   * session ends (a restart and a compaction keep them). Absent: the core only, or a daemon that gives every tool at once.
   */
  toolGroups?: ToolGroupName[];
  /**
   * MCP servers turned off for this session (protocol 63, MCP-184), as `mcpServerKey` keys (`global:<name>`,
   * `project:<name>`): their tools are not in its turns and they are not started for it. Set by `create` and `setMcpOff`,
   * a chip gets its parent's. Applies from the next turn. Saved with the session. Absent: every server is on.
   */
  mcpOff?: string[];
  /**
   * The threshold of this session's automatic compaction (protocol 64), percent of the window, from `COMPACT_AT_MIN` to
   * `COMPACT_AT_MAX`. Set by `setCompactAt`; a chip does not get its parent's. Saved with the session. Absent: the threshold
   * of the settings.
   */
  compactAt?: number;
  /**
   * The chapters of the session (PANEL-092), oldest first: stages of the agent's work the model marked with
   * `chapter`. Saved with the session; every new one comes in a `session` event. Absent: none yet, or a daemon
   * before protocol 10.
   */
  chapters?: Chapter[];
  /**
   * The agent's plan of the current (or last) turn (CHAT-098, protocol 11): set by `update_plan`, cleared when
   * the next turn with a new message starts (a resume keeps it). Survives a restart.
   */
  plan?: TaskPlan;
  /**
   * The chips the agent proposed (CHAT-099, protocol 12), oldest first, with where each stands. Survives a restart.
   * Absent until the first proposal.
   */
  chipProposals?: ChipProposal[];
  /**
   * The session's background subagents (protocol 52, CHIP-217), oldest first: the active ones and the latest finished
   * ones (`MAX_LISTED_SUBAGENTS` in all). Every change comes in a `session` event; saved with the session, and after a
   * restart a `queued` or `running` one is `interrupted`. Absent until the first one.
   */
  subagents?: SubagentInfo[];
  /**
   * First lines of the last assistant reply, shown under the title in the sidebar. From protocol 13 (CHAT-100), once
   * a turn has a `turn_summary`, the first lines of its `changed` instead (later replies of that run keep it).
   */
  recap: string;
  /** Last run error, set when status is `error`. */
  error?: UserError;
  /** Who stopped the session and when; set only while status is `stopped` (absent: not known). */
  stop?: StopInfo;
  /**
   * The last turn ended on a reply cut by the reply length limit (protocol 58, POLISH-243); set only while status is
   * `done`. Saved with the session. Absent: the turn ended normally.
   */
  lengthCut?: LengthCut;
  /**
   * Set only while status is `queued` and the session waits for its connection: a free run slot or the
   * model server coming back. Absent for a short wait of another kind (a merge, an aborted run settling).
   */
  queueReason?: QueueReason;
  /**
   * Tokens of every reply of this session so far (its chips count their own), prompt cache reads and
   * writes included (CONN-044), the summaries of its compactions too (M6). Absent from older daemons; all
   * zeros before the first reply.
   */
  usage?: TokenUsage;
  /** Set while a compaction of the session's context runs (M6, `compactionStart`); never saved. */
  compacting?: {
    trigger: CompactionTrigger;
    /** The method at work now: `summary` once a `jev` compaction fell back (then `fallback` says why). */
    method: CompactionMethodId;
    startedAt: number;
    fallback?: CompactionFallback;
    /**
     * A manual compaction of an idle session waits for a run slot of its connection (POLISH-069): set until it
     * gets one, then `startedAt` is the moment it did. Absent from older daemons.
     */
    queued?: boolean;
  };
  /**
   * How full the model's window is, by category (PANEL-090). Absent before the daemon has measured it and from
   * daemons before protocol 7. Never saved: measured again when the daemon starts.
   */
  context?: ContextUsage;
  createdAt: number;
  updatedAt: number;
}

/**
 * Tokens of the next request to the model by category (PANEL-090). The used parts add up to `tokens`; with
 * `buffer` and `free` the parts add up to `window` (more when the request is over the window: then `buffer`
 * and `free` are 0).
 */
export interface ContextCategories {
  /** User and assistant messages, compaction summaries included. */
  messages: number;
  /** Tool results (as cut, COMPACT-063). */
  toolOutput: number;
  /** Definitions of the session's own tools. */
  tools: number;
  /** Definitions of MCP tools (Code Mode: `mcp_search`, `mcp_describe` and `script`). */
  mcpTools: number;
  systemPrompt: number;
  /** What the threshold of the automatic compaction keeps back (window less threshold), less what is used of it. */
  buffer: number;
  /** The rest of the window. */
  free: number;
}

/**
 * How full a session's context is (PANEL-090): `tokens` is the fill the automatic compaction goes by (the
 * server's count of the last reply plus an estimate of what came since), the split of it an estimate. Measured
 * after every request to the model, every compaction or cut result, and a change of the model or its tools.
 */
export interface ContextUsage {
  /** The model's window, tokens. */
  window: number;
  /** Tokens the next request has. */
  tokens: number;
  /** Threshold of the automatic compaction, percent of the window. */
  threshold: number;
  /** Fill at which the automatic compaction runs, tokens (`window` * `threshold` / 100). */
  autoCompactAt: number;
  categories: ContextCategories;
  /**
   * Tokens of the memory digest (protocol 26, MEM-128): a part of `categories.systemPrompt`, not counted again in
   * the sum. Absent when the session's prompt has none and from older daemons.
   */
  memory?: number;
  /**
   * The tool groups turned on (protocol 39, TOOL-173), each with its tool definitions and rules in tokens (a part of
   * `categories.tools` and `categories.systemPrompt` or of the messages, not counted again). Absent when none is on.
   */
  groups?: ToolGroupUsage[];
}

/**
 * What a `memory_write` call saved (protocol 26, MEM-128): the file, how, and the text it wrote (whitespace folded,
 * at most 300 characters). The GUI shows it as «Запомнил: <text>».
 */
export interface MemoryWrite {
  file: "owner.md" | "projects.md";
  /** `project` (protocol 27, MEM-129): the current project's line of `projects.md`, its description replaced. */
  mode: "append" | "replace" | "project";
  text: string;
}

/** A piece of a past chat a `chats_search` call found (protocol 27, MEM-129). */
export interface ChatHit {
  /** The chat's session id: a click opens it. */
  chatId: string;
  /** The chat's title as of the search. */
  title: string;
  /** The message's time, ms since epoch. */
  at: number;
  /** The message's number in its chat (1-based). */
  message: number;
  role: "user" | "assistant";
  /** The piece's text (at most 800 characters). */
  text: string;
}

/** A memory file's name (MEM-128). */
export type MemoryFileName = "owner.md" | "projects.md";

/** A memory file as the daemon has it (protocol 28, MEM-130). */
export interface MemoryFileState {
  file: MemoryFileName;
  /** Its text ("" when there is none yet; a file over its limit is cut with a note). */
  text: string;
  /** Changes with any change of the file; "" when it is missing. Sent back with a write to refuse one over a newer file. */
  revision: string;
  /** Longest text, characters. */
  limit: number;
  /** Absolute path of the memory folder («Открыть в Finder»). */
  dir: string;
}

/** Memory settings (`memory` in `config.json`, protocol 27, MEM-129). */
export interface MemorySettings {
  /**
   * The embedding model of the chat index: a connection and a model on its server (`/v1/embeddings`). `null`: none,
   * the search is by words alone.
   */
  embeddings: { connectionId: string; modelId: string } | null;
}

/**
 * Web settings (`web` in `config.json`, protocol 30, WEB-135): `web_search` and `web_fetch` are in every session when
 * `enabled` and `searxngUrl` is set.
 */
export interface WebSettings {
  enabled: boolean;
  /** The user's SearXNG (`http(s)://host[:port][/path]`), searched by `<url>/search?q=...&format=json`. null: none. */
  searxngUrl: string | null;
}

/** One result of a `web_search` (protocol 30). Title and snippet come from the web: data, cleaned and cut. */
export interface WebSearchHit {
  title: string;
  url: string;
  /** The URL's host, lowercase. */
  domain: string;
  /** A short excerpt (at most 300 characters); "" when none. */
  snippet: string;
}

/** A `web_search` result (`ChatMessage.webSearch`, protocol 30): the query and the results in their order. */
export interface WebSearchResult {
  query: string;
  results: WebSearchHit[];
}

/**
 * Design findings of a `.html` file a `write`, `edit` or `design_write` (DES-142) just wrote (`ChatMessage.htmlLint`, protocol 34, DES-143).
 * The findings themselves went to the model in the result text.
 */
export interface HtmlLintSummary {
  /** Number of findings (at least 1). */
  count: number;
  /** Of them, P0 (must fix). */
  p0: number;
  /** Rule ids of the findings, most severe first (`purple-gradient`, `external-resource`, ...). */
  rules: string[];
}

/** A `web_fetch` result (`ChatMessage.webFetch`, protocol 30). */
export interface WebFetchResult {
  /** The URL the model asked for. */
  url: string;
  /** The URL after redirects. */
  finalUrl: string;
  /** `finalUrl`'s host, lowercase. */
  domain: string;
  /** The page's title ("" when none). */
  title: string;
  /** The response's `Content-Type` without parameters. */
  contentType: string;
  /** Bytes of the response body read. */
  bytes: number;
  /** Characters of the cleaned text the model got. */
  chars: number;
  /** The text was cut at `maxChars`, or the body at the size limit. */
  truncated: boolean;
}

/** The chat index as it is now (protocol 27, MEM-129). */
export interface MemoryIndexState {
  /** Chats in the index. */
  chats: number;
  /** Pieces of their messages. */
  chunks: number;
  /** Pieces with a vector of the current embedding model (0 without one). */
  vectors: number;
}

/** A changed file of a session (PANEL-093): its path from the work tree's top (`/`), how it changed, its +/- lines. */
export interface ChangedFile {
  path: string;
  status: "added" | "modified" | "deleted";
  added: number;
  deleted: number;
  /** A binary file: no line counts and no diff. */
  binary?: true;
}

/**
 * The files one turn changed (CHAT-101, DESIGN-SPEC 5.5 element 05): the session's work tree when the turn ended
 * against the same tree when it started (commits made during the turn do not matter), new and deleted files
 * included, ignored ones not. Paths are from the same top as `SessionChanges.root`. Only for a session in git, and
 * only when some file changed.
 */
export interface TurnChanges {
  files: ChangedFile[];
  /** Sum of `added` over the files. */
  added: number;
  /** Sum of `deleted` over the files. */
  deleted: number;
}

/**
 * Answer to `changes` (PANEL-093, DESIGN-SPEC 8.2): the files of the session's work tree that differ from its base,
 * committed since, staged or not, and new untracked ones (ignored files are not changes).
 */
export interface SessionChanges {
  /** Top of the work tree: the worktree root, or the repository top of an in-place session. Paths are from here. */
  root: string;
  /** The branch checked out there; null on a detached HEAD. */
  branch: string | null;
  /** The commit compared with (the empty tree `4b825dc...` in a repository without commits). */
  base: string;
  /** The base branch of a worktree session, `HEAD` for an in-place one; null when not known. */
  baseLabel: string | null;
  /** Sorted by path. */
  files: ChangedFile[];
  added: number;
  deleted: number;
  /**
   * Whether a commit has something to take: the work tree or index differs from HEAD (untracked files count, ignored
   * ones not). Not the same as `files`: a worktree's files are against its base, a commit against HEAD (PANEL-095).
   * Absent from an older daemon: the client takes `files.length > 0`.
   */
  uncommitted?: boolean;
}

/** A line of a file's diff: `old` / `new` are its numbers in the base and in the work tree. */
export interface DiffLine {
  kind: "context" | "add" | "del";
  old?: number;
  new?: number;
  text: string;
}

export interface DiffHunk {
  /** The `@@ -a,b +c,d @@ ...` line as git wrote it. */
  header: string;
  lines: DiffLine[];
}

/** Answer to `changes.diff`: the unified diff of one file. No hunks: no difference (any more). */
export interface FileDiff {
  path: string;
  hunks: DiffHunk[];
  /** A binary file: no content. */
  binary?: true;
  /** The diff is longer than the daemon sends (4000 lines): only its head is here. */
  truncated?: true;
}

/** Answer to `branchStatus`: what removing a session's worktree and branch would lose. */
export interface BranchStatus {
  /** The session's branch; null for in-place sessions (then everything below is empty). */
  branch: string | null;
  branchExists: boolean;
  /**
   * Commits on the branch that no other branch, tag or remote branch has (lost if the branch is deleted).
   * In a `branchStatus` with `withChips`: that no branch outside the set (the session and its chips),
   * tag or remote branch has, so a commit the session and a chip share counts for both.
   */
  unmergedCommits: number;
  worktree: string | null;
  worktreeExists: boolean;
  /** The worktree has uncommitted changes or untracked files (lost if the worktree is removed). */
  dirty: boolean;
  /** The worktree holds files git ignores, e.g. `.env` or build output (also lost if it is removed). */
  ignored: boolean;
}

/**
 * Part of the `branchStatus` answer with `withChips`: deleting the session together with its chips
 * (CHIP-030). Each status counts against the branches, tags and remote branches that survive deleting
 * the whole set.
 */
export interface BranchSetStatus {
  /** Every chip of the session, oldest first, with its own status. */
  chips: { id: string; status: BranchStatus }[];
  /** Commits that deleting all the set's branches would lose, each counted once. */
  unmergedCommits: number;
}

export interface ModelInfo {
  id: string;
  /**
   * Context size a session gets: what the server gives requests now (CONN-178): LM Studio's loaded instance,
   * llama.app's `--ctx-size` per slot, oMLX's limit (`max_model_len`) no more than the model's own; other
   * servers' first reported size (`n_ctx`, `context_length`, `max_model_len`, `meta.n_ctx_train` and the like).
   * Unknown (an LM Studio model not loaded, llama.app without a size, oMLX without a limit, nothing reported):
   * 32768, or the model's own size when smaller (`contextKnown: false`).
   */
  contextWindow: number;
  /** The server reported `contextWindow`; `false`: it did not and the window is a guess. Absent from older daemons. */
  contextKnown?: boolean;
  /** The most the model takes (LM Studio `max_context_length`), when the server says. */
  maxContextWindow?: number;
  /**
   * Whether the server has the model in memory. Set only when the server reports it
   * (llama.app `status.value`, LM Studio `loaded_instances`); absent means unknown.
   */
  loaded?: boolean;
  /**
   * The server is loading the model into memory now (llama.app `status.value: loading`; `loaded` is then
   * `false`). Absent: not loading, or the server does not say (protocol 33, CONN-141).
   */
  loading?: boolean;
  /** Name to show (LM Studio `display_name`); absent: show the id. */
  name?: string;
  /** Model type as the server names it (LM Studio: `llm`, `vlm`, `embedding`). Embedding models cannot chat. */
  type?: string;
  /** Quantization name (`Q4_K_M`, `4bit`, `MXFP4`). */
  quantization?: string;
  bitsPerWeight?: number;
  /** Size on disk. */
  sizeBytes?: number;
  /** Parameter count as the server writes it (`27B`). */
  params?: string;
  /** Weights format (`gguf`, `mlx`). */
  format?: string;
  /** What the model can do, when the server says; an absent flag is unknown. */
  capabilities?: ModelCapabilities;
  /** Loaded copies (LM Studio `loaded_instances`): what `models.unload` takes. */
  instances?: ModelInstance[];
  /**
   * The server takes requests for this id now (it is in its `GET /v1/models`). `false`: downloaded only,
   * e.g. LM Studio with just-in-time loading off; load it first. Pickers offer only models without
   * `false`. Absent: not told (taken as yes).
   */
  servable?: boolean;
  /**
   * This entry is a loaded instance with its own identifier (`lms load --identifier`) of downloaded model
   * `instanceOf`; requests go to this id.
   */
  instanceOf?: string;
}

export interface ModelCapabilities {
  /** Takes images. */
  vision?: boolean;
  /** Trained for tool use. */
  tools?: boolean;
  /** Thinks before answering. */
  reasoning?: boolean;
}

/**
 * A load of a model the daemon started because the user picked it (CONN-120), or because a turn found the model
 * unloaded by its server (CONN-140):
 * - `loading`: under way; a turn of a session on the model waits for it to end (with `untilReply`: the server
 *   loads it on the turn's request, and the status lasts until the reply's first output);
 * - `failed`: it failed (`error`, e.g. `model_load_failed` with the server's text in `detail`); the choice stays,
 *   and picking the model again tries again;
 * - `done`: nothing to show any more (loaded, or the server loads on the first request after all).
 * `init.modelLoads` lists only `loading` and `failed` ones.
 */
export interface ModelLoadState {
  connectionId: string;
  modelId: string;
  status: "loading" | "failed" | "done";
  error?: UserError;
  /** When the load started (ms since epoch), for a `loading` one (protocol 32, CONN-140). */
  since?: number;
  /**
   * The daemon does not load it: the server does on the turn's request, the status ends with the reply's first
   * output (protocol 32, CONN-140).
   */
  untilReply?: boolean;
}

export interface ModelInstance {
  id: string;
  /** Context size it was loaded with. */
  contextLength?: number;
}

/**
 * A hint for the user about a server (SPEC 4.2), text by the client:
 * - `lmstudio_server_off`: LM Studio is installed but its server does not answer (turn it on in the app's
 *   Developer tab or with `lms server start`). params: { port }
 * - `llama_app_off`: Llama.app is installed but does not answer (start the app). params: { port }
 * - `auth_required`: the server wants a key the connection does not have or that it refuses (LM Studio's
 *   `LM_API_TOKEN`). params: { port }
 * A client shows an unknown code as "server not answering".
 */
export interface ServerHint {
  code: "lmstudio_server_off" | "llama_app_off" | "auth_required";
  params?: Params;
}

/**
 * Which program answers on a port (finer than `ConnectionType`: Ollama and llama-server are `openai-compatible`).
 * `omlx` (protocol 43, CONN-169): oMLX, known by its `GET /health` or `owned_by: "omlx"`, not by its port.
 */
export type ServerKind = "llama.app" | "lmstudio" | "ollama" | "llama-server" | "omlx" | "openai-compatible";

/** A model server found on `127.0.0.1` (SPEC 4.2). */
export interface DiscoveredServer {
  /** Base URL as `connections.add` takes it (`http://127.0.0.1:1234/v1`). */
  url: string;
  port: number;
  /** Type for `connections.add`. */
  type: ConnectionType;
  server: ServerKind;
  /** Models it lists; absent when it would not list them (a key is needed). */
  modelCount?: number;
  /** It refused to list models without a key. */
  authRequired?: boolean;
  /**
   * A connection already points at this server (same scheme, port and a loopback host). Clients show
   * servers without one apart from the connections, with an "add" action.
   */
  connectionId?: string;
}

/**
 * The search for model servers on the local network (protocol 61, CONN-252): under way, or the last one. Only on
 * `discovery.lan`. The devices are unknown ones: nothing they wrote is here, only addresses, our own names and counts.
 */
export interface LanScan {
  /** `cancelled`: ended early; `servers` is what it had found. */
  state: "running" | "done" | "cancelled";
  /** With `cancelled` (WIN-245): not by the user, the search itself failed, such as the system not telling its networks. */
  failed?: true;
  /** Addresses asked so far, of `total`. */
  checked: number;
  total: number;
  /** The networks asked (`192.168.1.0/24`). Empty: the Mac is on no private IPv4 network. */
  networks: string[];
  /** Found servers by address and port, `connectionId` as in `discovery`. */
  servers: DiscoveredServer[];
}

/** Model list of one connection (SPEC 4.2 scan). */
export interface ConnectionModels {
  id: string;
  /** The server listed its models. */
  online: boolean;
  /** The server answered at all. */
  reachable: boolean;
  models: ModelInfo[];
  /** Why it does not answer and what helps, when the daemon can tell. */
  hint?: ServerHint;
  /** `models.load` and `models.unload` work on this connection (LM Studio with its native API). */
  canLoad: boolean;
}

/**
 * Kind of model server or provider behind a connection (SPEC 4.1). `omlx` (protocol 43, CONN-169): oMLX, an
 * OpenAI-compatible MLX server with a key, its load state (`GET /v1/models/status`) and load on a pick.
 */
export type ConnectionType = "llama.app" | "lmstudio" | "omlx" | "openai-compatible" | "anthropic" | "openai";

/**
 * Conversation format of the agent loop (SPEC 4.1): OpenAI Chat Completions, OpenAI Responses or
 * Anthropic Messages (pi APIs `openai-completions`, `openai-responses`, `anthropic-messages`).
 */
export type ConversationFormat = "chat" | "responses" | "messages";

/** A provider connection as clients see it. The API key never leaves the daemon: only `hasKey`. */
export interface ConnectionInfo {
  id: string;
  type: ConnectionType;
  /** The user's own name; absent: none set. */
  name?: string;
  /** The name to show: `name`, else host and port of `url`, else the id. */
  displayName: string;
  /** Base URL in effect (for a cloud connection without its own: the provider's). */
  url: string;
  /** Format in effect (its own, else the type's default). */
  format: ConversationFormat;
  /** Formats the type allows, for the format switch. */
  formats: ConversationFormat[];
  /**
   * Local server or cloud, in effect: decides the default run limit, whether a run waits for the
   * server, the cloud prompt cache and usage in streaming (SPEC 4.3, 4.4).
   */
  kind: "local" | "cloud";
  /**
   * The kind set in the connection (POLISH-066: chosen for an OpenAI-compatible server, or kept from an
   * entry before M4); absent: by type and address (an OpenAI-compatible server is local at a
   * loopback or private address and a `*.local` name).
   */
  ownKind?: "local" | "cloud";
  /** The user's own run limit; absent: the default. */
  maxConcurrent?: number;
  /** Run limit in effect (SPEC 4.4). */
  limit: number;
  /** An API key is stored for this connection (in the daemon's `secrets.json`). */
  hasKey: boolean;
}

/**
 * Fields of `connections.add` and `connections.update`. Absent: unchanged (add: the default). `null` or
 * `""` clears an optional field. `apiKey`: a string stores it in `secrets.json`, `null` deletes it.
 */
export interface ConnectionInput {
  type?: ConnectionType;
  name?: string | null;
  url?: string | null;
  format?: ConversationFormat | null;
  maxConcurrent?: number | null;
  /**
   * Local server or cloud (POLISH-066), only for `openai-compatible` (else `connection_invalid` with
   * `field: "kind"` and the type). `null`: by address again. A change of type or URL without it drops it.
   */
  kind?: "local" | "cloud" | null;
  apiKey?: string | null;
}

/**
 * Result of `connections.test`: cheap requests that generate nothing (SPEC 4.1).
 * - `reachable`: the server answered at all.
 * - `auth`: `ok` the key (or no key) was accepted, `failed` the server refused it (401/403), `unknown` not told.
 * - `formats`: per format, `true` the server has the endpoint, `false` it has not, `null` not checked or
 *   not told (another type's format, the server did not answer, or the answer says nothing).
 * - `error`: why the server could not be asked (e.g. `llm_unreachable`, `keychain_failed`).
 */
export interface ConnectionTestResult {
  reachable: boolean;
  auth: "ok" | "failed" | "unknown";
  formats: Record<ConversationFormat, boolean | null>;
  error?: UserError;
}

/** How a model changes files (SPEC 6.3): `edit` pieces of a file, or only `write` whole files (weak models). */
export type EditMode = "edit" | "write";

/** pi compat flags of the Chat format (`openai-completions`) a profile may set. */
export interface ChatCompat {
  supportsStore?: boolean;
  supportsDeveloperRole?: boolean;
  supportsReasoningEffort?: boolean;
  supportsUsageInStreaming?: boolean;
  supportsStrictMode?: boolean;
  requiresToolResultName?: boolean;
  requiresAssistantAfterToolResult?: boolean;
  requiresThinkingAsText?: boolean;
  requiresReasoningContentOnAssistantMessages?: boolean;
  sendSessionAffinityHeaders?: boolean;
  supportsLongCacheRetention?: boolean;
  /**
   * Send the OpenAI `prompt_cache_key` (POLISH-072). Default: on for a cloud connection to OpenAI
   * (`api.openai.com`) or OpenRouter, or with long retention the server supports; off elsewhere (Groq
   * refuses the field). A profile turns it on for another cloud connection (a proxy to OpenAI), never for a
   * local one.
   */
  sendPromptCacheKey?: boolean;
  maxTokensField?: "max_tokens" | "max_completion_tokens";
  /** How reasoning on or off is asked for (`qwen-chat-template`: `chat_template_kwargs.enable_thinking`). */
  thinkingFormat?: "openai" | "openrouter" | "deepseek" | "zai" | "qwen" | "qwen-chat-template";
}

/** pi compat flags of the Responses format (`openai-responses`). */
export interface ResponsesCompat {
  sendSessionIdHeader?: boolean;
  supportsLongCacheRetention?: boolean;
}

/** pi compat flags of the Messages format (`anthropic-messages`). */
export interface MessagesCompat {
  supportsEagerToolInputStreaming?: boolean;
  supportsLongCacheRetention?: boolean;
}

/** Any format's compat flags: a profile keeps them all, only the ones of the format in effect apply. */
export type ProfileCompat = ChatCompat & ResponsesCompat & MessagesCompat;

/**
 * The user's own settings of one model on one connection (SPEC 4.3), as `config.json` keeps them.
 * An absent field takes its default (`ModelProfileDefaults`).
 */
export interface ModelProfile {
  /** Context size in tokens. */
  contextWindow?: number;
  /** Most tokens of one reply. */
  maxTokens?: number;
  /** Sampling temperature, 0 to 2. Absent: not sent (the server's own). */
  temperature?: number;
  /**
   * Repeat penalty, 1 to 2 (POLISH-088): sent as `repeat_penalty` to local Chat connections only (llama.cpp,
   * LM Studio, Ollama take it); elsewhere kept but not sent. Absent: not sent (the server's own).
   */
  repeatPenalty?: number;
  /** pi compat flags; only the format in effect's flags apply. */
  compat?: ProfileCompat;
  /** Ask the model to reason (pi thinking level `medium`) or not (`off`). */
  reasoning?: boolean;
  editMode?: EditMode;
  /** Conversation format for this model instead of its connection's (one of the connection type's formats). */
  format?: ConversationFormat;
  /**
   * Prompt cache of a cloud connection (CONN-044): how long the provider keeps the prompt's start.
   * Local connections take only `none` (they never get cloud cache parameters).
   */
  cacheRetention?: CacheRetention;
}

/**
 * Prompt cache retention (pi-ai `cacheRetention`). `short`: Anthropic's 5 minute cache; OpenAI gets the
 * session's `prompt_cache_key` without `prompt_cache_retention` (the provider's default retention). `long`:
 * Anthropic 1 hour, OpenAI 24 hours, where the format's `supportsLongCacheRetention` flag allows it (else as
 * `short`; not every OpenAI model takes 24 hours, the flag turns it off). `none`: no cache parameters.
 * Anthropic bills a 1 hour write at twice the input price (5 minutes: 1.25 times).
 */
export type CacheRetention = "none" | "short" | "long";

/**
 * Token counts of one reply (pi-ai usage), or their sum over a session. `input` is the prompt tokens read
 * fresh, without `cacheRead` (taken from the provider's cache) and `cacheWrite` (written to it).
 */
export interface TokenUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** `input + output + cacheRead + cacheWrite` as the provider counts them. */
  totalTokens: number;
}

/**
 * How long a finished turn took and how fast the model wrote (POLISH-083), on the turn's last reply. A turn is
 * one run: from the message that started it to the end of its last reply, every request to the model in it
 * (one after each tool call, follow-ups included). Only a turn that ended `done` with output has them.
 */
/**
 * A reply the model ended because it reached the reply length limit (POLISH-243): stop reason `length` that is not a
 * context overflow (an overflow ends the turn with `context_overflow`). The turn ends `done`, but the reply is cut.
 */
export interface LengthCut {
  /**
   * Tokens of the cut reply: the server's count of its output, else the reply length the request asked for. Absent when
   * neither is known.
   */
  tokens?: number;
  /** The whole limit went to reasoning: the reply has thinking and no or almost no visible text, and no tool call. */
  reasoning?: true;
}

export interface TurnStats {
  /** From the message that started the turn (its timestamp) to the end of the last reply, ms. */
  durationMs: number;
  /** Output tokens of every request: the server's count, else the daemon's estimate (`estimated`). */
  outputTokens: number;
  /** Sum over the requests of the time from the first token to the end, ms (no waiting for the first token). */
  generationMs: number;
  /**
   * From the send of the turn's first request that wrote something to its first token (text, reasoning or a tool
   * call), ms. A request that failed before any output (its server gone) does not count.
   */
  firstTokenMs: number;
  /** Requests to the model in the turn. */
  requests: number;
  /** Some request's output tokens are the daemon's estimate: the server sent no count. */
  estimated: boolean;
}

/** What a model uses where its profile sets nothing, so the GUI can show it. */
export interface ModelProfileDefaults {
  /** What the server reported for the model, else the catalog's, else 32768. */
  contextWindow: number;
  maxTokens: number;
  /** Most `maxTokens` a profile may set: the catalog model's output ceiling. Absent: no known ceiling (local). */
  maxTokensLimit?: number;
  /** null: not sent, the server decides. */
  temperature: number | null;
  /** null: not sent, the server decides (POLISH-088). Absent from daemons before it. */
  repeatPenalty?: number | null;
  /** Every compat flag with its default, per format the connection allows (local servers: off). */
  compat: Partial<{ chat: Required<ChatCompat>; responses: Required<ResponsesCompat>; messages: Required<MessagesCompat> }>;
  reasoning: boolean;
  editMode: EditMode;
  /** The connection's format. */
  format: ConversationFormat;
  /** Formats the profile may pick (the connection type's). */
  formats: ConversationFormat[];
  /** Prompt cache retention (CONN-044): `short` on a cloud connection, `none` on a local one. */
  cacheRetention: CacheRetention;
}

/** A stored profile with its key. */
export interface ModelProfileEntry {
  connectionId: string;
  modelId: string;
  profile: ModelProfile;
}

/**
 * Fields of `profiles.set`. Absent: unchanged; `null` clears the field (back to the default). In `compat`,
 * a flag set to `null` clears that flag; `compat: null` clears them all.
 */
export interface ModelProfileInput {
  contextWindow?: number | null;
  maxTokens?: number | null;
  temperature?: number | null;
  repeatPenalty?: number | null;
  compat?: { [K in keyof ProfileCompat]?: ProfileCompat[K] | null } | null;
  reasoning?: boolean | null;
  editMode?: EditMode | null;
  format?: ConversationFormat | null;
  /** On a local connection only `none` (else `profile_invalid` with `kind: "local"`). */
  cacheRetention?: CacheRetention | null;
}

/**
 * Who wrote a user message that did not come from the user (CHIP-023). The text is model-facing
 * English; the GUI shows these as cards from the fields here.
 */
export type MessageOrigin =
  /**
   * In a chip: the parent session wrote it, the `brief` of `start_task` (the chip's first message,
   * "Задание от «родитель»") or a `message_task`.
   */
  | { kind: "parent"; parentId: string }
  /**
   * In a parent: one of its chips ended a turn (SPEC 5.3). `status` is how the turn ended; `deleted`
   * (CHIP-030): the user deleted the chip, running or idle, and `recap` is its last result. A client
   * treats an unknown status like `stopped`.
   */
  | {
      kind: "taskReport";
      taskId: string;
      title: string;
      status: "done" | "error" | "stopped" | "deleted";
      /** The chip's branch; null for an in-place chip, and for `deleted` when its branch was deleted too. */
      branch: string | null;
      recap: string;
      /** Set when `status` is `error`. */
      error?: UserError;
      /** With `status` `done` (protocol 58, POLISH-243): the turn ended on a reply cut by the reply length limit. */
      lengthCut?: LengthCut;
      /**
       * The report of a subagent (protocol 52, CHIP-217), not of a chip: `title` is its name, `taskId` its id (no session
       * of that id is listed), `branch` null, `recap` its whole final reply. Status `done` or `error` only.
       */
      subagent?: true;
    }
  /**
   * In a parent (protocol 23, TALK-121): one of its chips asks it a question (`ask_parent`) and waits. The parent
   * answers with `message_task`. `options` may be empty.
   */
  | { kind: "taskQuestion"; taskId: string; title: string; requestId: string; question: string; options: string[] }
  /**
   * In a parent (protocol 24, TALK-122): a progress note of one of its chips (`notify_parent`). It did not wake
   * the parent: the notes wait and come at the start of its next turn (or with the next message it gets).
   */
  | { kind: "taskNote"; taskId: string; title: string; text: string }
  /** The `resume` command: continue a stopped session. */
  | { kind: "resume" };

/**
 * How a compaction (M6) made the context smaller. `summary`: the session's own model retold the older
 * turns; the latest ones went as they are. `jev` (COMPACT-058): Jev through OpenRouter removed stale tool
 * calls and their results (or cut the results); all text stays verbatim. A client shows an unknown one by its id.
 */
export type CompactionMethodId = "summary" | "jev";

/**
 * Why a compaction did not use the method in the settings and made a summary instead (COMPACT-058). `error`:
 * `openrouter_no_key`, `openrouter_unauthorized`, `openrouter_error`, `openrouter_unreachable`,
 * `openrouter_invalid_answer`, `jev_history_too_long`, `jev_low_gain` with `{ reduction, reason: "no_calls" | "low" |
 * "window" }` (no older tool call to judge, under 25% removed, the view still over the window), or `compaction_failed` with
 * `{ method: "jev", reason: "invalid_view" | "no_gain" }`. `detail` (when present) is diagnostics only.
 */
export interface CompactionFallback {
  from: "jev";
  error: UserError;
}

/** What a `jev` compaction removed (COMPACT-058), for the transcript bar. */
export interface JevCompactionStats {
  /** Tool calls with a result in the context it looked at. */
  calls: number;
  /** Calls it kept with their results, including the pinned ones (first and newest messages). */
  kept: number;
  /** Calls it kept with the result cut to its start and a note. */
  resultsDropped: number;
  /** Calls it removed together with their results. */
  callsDropped: number;
  /** Share of the characters of the context it removed, percent (0..100, rounded down). */
  reduction: number;
  /** Requests to OpenRouter. */
  requests: number;
  /** Tokens of those requests, as OpenRouter counted them (absent when it did not say). */
  usage?: { input: number; output: number };
  /** The calls it removed or cut, oldest first: tool name and a one-line start of its arguments. */
  dropped: { tool: string; action: "call" | "result"; input: string }[];
}

/**
 * What started a compaction: `auto` (the context filled up to the threshold before a request to the model),
 * `manual` (the `compact` command), `overflow` (the server refused a request as too long: compacted and repeated once).
 */
export type CompactionTrigger = "auto" | "manual" | "overflow";

/**
 * One compaction of a session's context (M6). The transcript keeps every message; from this point on the
 * model gets `summary` (for the `summary` method) in place of the older messages, then the last `kept`
 * transcript messages before this point as they are, then everything after it.
 */
export interface CompactionInfo {
  id: string;
  method: CompactionMethodId;
  trigger: CompactionTrigger;
  /** Context the model got before, tokens (system prompt and tools included; the server's count where known). */
  tokensBefore: number;
  /** Context the model gets after, tokens (an estimate until the next reply counts it). */
  tokensAfter: number;
  /** The model's context window, tokens. */
  window: number;
  /** What replaced the older messages (the `summary` method): model-facing text, shown as is. */
  summary?: string;
  /** Transcript messages (user, assistant, tool results) before this point that the model still gets verbatim. */
  kept: number;
  /** Transcript messages before this point that the model no longer gets as they are. */
  summarized: number;
  /** Tokens of the compaction's own requests to the model (the summary), when the server counted them. */
  usage?: TokenUsage;
  /** The `jev` method: what it removed (COMPACT-058). */
  jev?: JevCompactionStats;
  /** The settings asked for `jev`, but this compaction is a summary: why (COMPACT-058). `method` is then `summary`. */
  fallback?: CompactionFallback;
  /** When it ended (ms since epoch). */
  at: number;
}

/**
 * A tool result the model got cut (COMPACT-063): the results of its step together did not fit the model's
 * window even after a compaction, so the model got the head and the tail of this one with a note on what was
 * cut and how to read it in parts. The transcript keeps the whole result.
 */
export interface ToolResultTruncation {
  /** Characters of the result's text. */
  totalChars: number;
  /** Characters of it the model did not get. */
  removedChars: number;
  /** Lines of it the model did not get (those the cut touches). */
  removedLines: number;
  /** Images of the result the model did not get. */
  removedImages: number;
  /** The model's context window, tokens. */
  window: number;
}

/** Compaction settings (`compaction` in `config.json`, M6). */
export interface CompactionSettings {
  /** Context fill, percent of the model's window (10..100), at which a session compacts before a request. Default 80. */
  threshold: number;
  /**
   * The method of every compaction (one for the whole app). Default `summary`. `jev` sends the context
   * (paths, commands, diffs) to OpenRouter; without a key, on its error or with less than 25% gain the
   * compaction is a summary (`CompactionInfo.fallback`). Absent from daemons before COMPACT-058 (`summary`).
   */
  method: CompactionMethodId;
}

/**
 * The session a message between sessions came from (protocol 22, TALK-120): `parent` in a chip (its brief and
 * `message_task`), `chip` in a parent (a chip's report). `title` is that session's title when the message was
 * sent. The model reads the same source as a first line `[from parent "Title" (id X)]` or
 * `[from task "Title" (id X)]`; `text` comes without that line. Absent from older messages.
 */
export interface MessageSource {
  kind: "parent" | "chip";
  sessionId: string;
  title: string;
  /**
   * A subagent's report (protocol 52, CHIP-217): `kind` is `chip`, `title` is the subagent's name and `sessionId` its
   * id (no session of that id is listed). The model reads `[from subagent "Name" (id X)]`.
   */
  subagent?: true;
}

/**
 * A web read whose text is in a session's context (protocol 31, WEB-137): a page of `domain`, or results of a search
 * for `query`. `via`: the other session that read it and sent a message with it (a chip's report, note or question,
 * the parent's brief or `message_task`); absent: the session read it itself.
 */
export type WebTaintSource = ({ kind: "fetch"; domain: string } | { kind: "search"; query: string }) & { via?: MessageSource };

/** Most entries of `SessionMeta.webTaint` and `ChatMessage.web`. */
export const MAX_WEB_TAINT = 20;

/** Most entries of `SessionMeta.subagents` (CHIP-217): active ones always stay, the oldest finished ones go first. */
export const MAX_LISTED_SUBAGENTS = 20;

/** A transcript entry as the GUI sees it (simplified pi message). */
export type ChatMessage =
  /**
   * `origin` is set when the daemon wrote the message on someone else's behalf (see `MessageOrigin`);
   * `source` when another session sent it (see `MessageSource`).
   */
  | {
      role: "user";
      text: string;
      timestamp: number;
      origin?: MessageOrigin;
      source?: MessageSource;
      /** A message from another session (`source`) that had web data in its context (protocol 31, WEB-137): what. */
      web?: WebTaintSource[];
      /**
       * The user's pictures with the message (protocol 42, POLISH-176), in order. In a `snapshot` their data share
       * `MAX_SNAPSHOT_IMAGES_BASE64` with the tool results' images (newest first): one without `data` is read with
       * `image.read`. Absent when none.
       */
      images?: UserImage[];
      /**
       * Protocol 59 (POLISH-244): set only on a message of a waiting list (`snapshot.waiting`, the `waiting` event) that
       * the user may take back with `waiting.remove`: the user's own message (no `origin`, no `source`) the model has not
       * taken yet. Unique in the daemon's run; a restart forgets it. Absent: not removable (a parent's message, a report).
       */
      waitingId?: string;
    }
  | {
      role: "assistant";
      text: string;
      thinking: string;
      /** `mcp` (MCP-055): the server and the tool's own name of an MCP tool call (absent in older transcripts). */
      toolCalls: { id: string; name: string; args: unknown; mcp?: McpToolRef }[];
      /** Set when the reply failed or was stopped. */
      error?: UserError;
      /** A stopped reply (`error.code` `aborted`): who stopped it, when the daemon knows (CHIP-030). */
      stop?: StopInfo;
      /**
       * Tokens of this reply as the server counted them, prompt cache included (CONN-044). Zeros when the
       * server reported none (local servers without usage in streaming); absent from older daemons.
       */
      usage?: TokenUsage;
      /** The last reply of a finished turn: how long the turn took and how fast the model wrote (POLISH-083). */
      turnStats?: TurnStats;
      /** The last reply of a turn that changed files in the session's git work tree (CHAT-101, protocol 14). */
      turnChanges?: TurnChanges;
      /**
       * The reply hit the reply length limit and ended the turn's step there (protocol 58, POLISH-243): the transcript
       * shows a line under it. Saved with the transcript. Absent: not cut (or a daemon before protocol 58).
       */
      lengthCut?: LengthCut;
      timestamp: number;
    }
  | {
      role: "toolResult";
      toolCallId: string;
      toolName: string;
      text: string;
      isError: boolean;
      timestamp: number;
      /** A `script` result (Code Mode, MCP-050): the calls the script made, in order; absent when none. */
      calls?: NestedToolCall[];
      /** An MCP tool's result (MCP-055): its server and the tool's own name. */
      mcp?: McpToolRef;
      /**
       * Images of the result (MCP-055), in order, at most `MAX_RESULT_IMAGES`: `data` only for a raster image
       * (png, jpeg, gif, webp) within `MAX_RESULT_IMAGE_BASE64` while the message's images stay within
       * `MAX_RESULT_IMAGES_BASE64`; others carry their type and size only. In a `snapshot` the images of all
       * results stay within `MAX_SNAPSHOT_IMAGES_BASE64` (newest first). Absent when none.
       */
      images?: ToolResultImage[];
      /** The model got this result cut (COMPACT-063); absent when it got it whole. */
      truncated?: ToolResultTruncation;
      /** An `ask_user` result (CHAT-097): the user's answer; absent when the question got none (stopped, bad arguments). */
      answer?: QuestionAnswer;
      /** With `answer`: the question as the daemon asked it (checked and trimmed), for the answered card. */
      asked?: AskedQuestion;
      /** An `ask_parent` result with `answer` (protocol 23, TALK-121): who answered. */
      answeredBy?: QuestionAnsweredBy;
      /** An `update_plan` result (CHAT-098): the plan it set (checked); absent when the call failed. */
      plan?: PlanStep[];
      /** A `propose_chip` result (CHAT-099): the id of the proposal it made (`SessionMeta.chipProposals`). */
      chipProposal?: string;
      /** A `turn_summary` result (CHAT-100, protocol 13): the summary as the daemon checked it; absent when the call failed. */
      summary?: TurnSummary;
      /** A `memory_write` result (protocol 26, MEM-128): what was saved, for the «Запомнил: …» line; absent when it failed. */
      memory?: MemoryWrite;
      /** A `chats_search` result (protocol 27, MEM-129): the pieces found, best first; absent when the call failed. */
      chatHits?: ChatHit[];
      /** A `chat_read` result (protocol 27, MEM-129): the chat it read; absent when the call failed. */
      chatRead?: { chatId: string; title: string };
      /** A `web_search` result (protocol 30, WEB-135): the query and its results; absent when the call failed. */
      webSearch?: WebSearchResult;
      /** A `web_fetch` result (protocol 30, WEB-135): what was read; absent when the call failed. */
      webFetch?: WebFetchResult;
      /** A `browser_*` result (protocol 37, BRW-157): what the call did and on which page; absent when it failed. */
      browser?: BrowserCallInfo;
      /** A `write`/`edit` result of a `.html` file (protocol 34, DES-143): its design findings; absent when clean. */
      htmlLint?: HtmlLintSummary;
    }
  /**
   * A compaction of the context (M6), where it happened: the GUI draws the bar here. `timestamp` is its end.
   * A client that does not know the role skips it.
   */
  | { role: "compaction"; compaction: CompactionInfo; timestamp: number }
  /**
   * The session's model changed here (POLISH-085, `setModel`): from this point on it runs on `to`. The GUI
   * draws a thin bar «Модель: A → B». A client that does not know the role skips it.
   */
  | { role: "modelChange"; from: SessionModelRef; to: SessionModelRef; timestamp: number }
  /**
   * The session's role changed here (protocol 46, ROLE-186): from this point on it works as `to`. The GUI draws a thin
   * line «Роль: <name>». `reason` `small_model`: the model changed to one too small for `from`, the base role took its
   * place. `reason` `agent` (protocol 47, ROLE-197): the agent's `role_switch`, `agentReason` its reason (the GUI draws
   * «Роль: <name> (агент: <reason>)»). `reason` `words` (protocol 48, ROLE-204): the user's message asked for the role's
   * work, the change stands before the turn of that message («Роль: <name> (по вашей просьбе)»). A client that does
   * not know the role skips it.
   */
  | { role: "roleChange"; from: RoleId; to: RoleId; reason: RoleChangeReason; agentReason?: string; timestamp: number }
  /** Daemon notice in the transcript (none produced in M1), localized by the client. */
  | { role: "notice"; code: string; params?: Params; timestamp: number };

/**
 * A call made by a `script` (Code Mode, MCP-050), nested in the `script` call: in its result
 * (`ChatMessage.calls`), live as `toolStart`/`toolEnd` with `parentToolCallId`, and on its permission card.
 */
export interface NestedToolCall {
  /** `<script call id>.<n>`. */
  id: string;
  /** The tool's name as a direct call has it: `read`, `bash`, ..., `mcp__<server>__<tool>`. */
  name: string;
  /** Its arguments as short JSON text (long strings cut). */
  args: string;
  ok: boolean;
  /** First line of the error of a failed call (English, from the tool). */
  error?: string;
  /** An MCP tool: its server and the tool's own name. */
  mcp?: McpToolRef;
  /**
   * What the call gave the script (MCP-055), as text (JSON for a value that is not a string), cut at
   * `MAX_NESTED_RESULT_BYTES`; absent for a failed call, and once the script's calls have used up
   * `MAX_NESTED_RESULTS_BYTES`.
   */
  result?: string;
  /** Bytes of the whole result text when `result` is cut or left out (MCP-055). */
  resultBytes?: number;
}

/** The server and the tool's own name of an MCP tool call (MCP-055); the call's `name` is `mcp__<server>__<tool>`. */
export interface McpToolRef {
  server: string;
  tool: string;
}

/** An image of a tool result (MCP-055). */
export interface ToolResultImage {
  /**
   * An image saved in the session's images folder (protocol 49, IMG-202: an `image_generate` result): its file name,
   * read with `image.read` when `data` is absent. Such an image carries `data` up to `MAX_PROMPT_IMAGE_BASE64`.
   */
  name?: string;
  mimeType: string;
  /** Base64; absent when the image is not shown (too large, too many bytes in the message, not a raster type). */
  data?: string;
  /** Bytes of the image. */
  bytes: number;
}

/** An image the user sends with a message (`prompt`, `create`; protocol 42, POLISH-176). */
export interface PromptImage {
  /** The file name it came with (a pasted one: `image.png`); the daemon makes it a plain name of its own. */
  name: string;
  /** `image/png`, `image/jpeg`, `image/gif` or `image/webp`. */
  mimeType: string;
  /** Base64, at most `MAX_PROMPT_IMAGE_BASE64` characters. */
  data: string;
}

/** An image of a user message (protocol 42, POLISH-176). */
export interface UserImage {
  /** File name in the session's images folder, unique in the session (`image.read`). */
  name: string;
  mimeType: string;
  /** Bytes of the image. */
  bytes: number;
  /** Base64; absent in a `snapshot` over its images budget (read it with `image.read`). */
  data?: string;
}

/** Images of one user message (POLISH-176). */
export const MAX_PROMPT_IMAGES = 4;

/** How long a confirmed `drain` (REL-240) holds at most when its socket stays open: the app crashed between drain and stop. */
export const DRAIN_LEASE_MS = 120_000;
/** Base64 length of one image of a user message (about 2.25 MB of image; the app downscales to 1280 px first). */
export const MAX_PROMPT_IMAGE_BASE64 = 3 * 1024 * 1024;
/** Image types a user message takes (POLISH-176). */
export const PROMPT_IMAGE_TYPES: readonly string[] = ["image/png", "image/jpeg", "image/gif", "image/webp"];

/** Images of one tool result a client gets (MCP-055). */
export const MAX_RESULT_IMAGES = 4;
/** Base64 length of one image a client gets (about 750 KB of image). */
export const MAX_RESULT_IMAGE_BASE64 = 1024 * 1024;
/** Base64 length of all images of one tool result a client gets. */
export const MAX_RESULT_IMAGES_BASE64 = 2 * 1024 * 1024;
/**
 * Base64 length of the images of a whole transcript (`snapshot`, one frame): the newest results keep their data,
 * older ones their type and size only.
 */
export const MAX_SNAPSHOT_IMAGES_BASE64 = 6 * 1024 * 1024;
/** Bytes of one nested call's result text clients get (MCP-055). */
export const MAX_NESTED_RESULT_BYTES = 2048;
/** Bytes of the result texts of all calls of one script clients get (MCP-055). */
export const MAX_NESTED_RESULTS_BYTES = 64 * 1024;

// ---- MCP (M5, MCP-047) ----

/** How the daemon talks to an MCP server: a local process (stdio), Streamable HTTP, or the old HTTP+SSE. */
export type McpTransport = "stdio" | "http" | "sse";

/** `global`: in the daemon's `config.json`; `project`: from `.mcp.json` in the project's folder. */
export type McpScope = "global" | "project";

/**
 * How MCP tools reach the model (Decisions, MCP-048): `direct`, each tool as `mcp__<server>__<tool>`;
 * `code`, through Code Mode (MCP-050: the model gets `mcp_search`, `mcp_describe` and `script`, and calls
 * the tools from a script); `auto`, direct up to `threshold` tools, Code Mode above. With no MCP tools at
 * all there is no Code Mode.
 */
export type McpToolMode = "auto" | "direct" | "code";

/** The settings of `mcp.settings` (`config.json` key `mcpTools`). */
export interface McpToolSettings {
  mode: McpToolMode;
  /** `auto`: the most tools given directly; default 20. Integer, 1 to 1000. */
  threshold: number;
}

/**
 * Where an MCP server is:
 * - `idle`: not started (servers start when first needed: a session, `mcp.tools`, `mcp.restart`);
 * - `starting`: the process or link is being set up (`initialize`, first `tools/list`);
 * - `ready`: it answers; `toolCount` tools;
 * - `error`: it failed (`error.code`: `mcp_start_failed`, `mcp_server_exited`, `mcp_timeout`, ...); the daemon
 *   starts it again after a pause when it was in use (`mcp_unavailable` until then);
 * - `needs_approval`: a project server not approved for this project (or changed since);
 * - `needs_auth`: an HTTP server answered 401, or its tokens could not be refreshed: `mcp.login` (MCP-049).
 */
export type McpStatus = "idle" | "starting" | "ready" | "error" | "needs_approval" | "needs_auth";

export interface McpServerState {
  status: McpStatus;
  /** With `error` and `needs_auth`; with `needs_approval` the `mcp_needs_approval` error. */
  error?: UserError;
  /** With `ready`: how many tools the server lists. */
  toolCount?: number;
}

/**
 * An MCP server as clients see it. Secret values (`secretEnv`, `secretHeaders`) never leave the daemon:
 * only their names. A project server's `env` is sent in full (its variables change what runs, the user
 * sees them before approving); its `headers` may hold tokens and only their names are sent (`headerKeys`).
 */
export interface McpServerInfo {
  name: string;
  scope: McpScope;
  transport: McpTransport;
  /** stdio */
  command?: string;
  args?: string[];
  /** stdio: plain variables (a project server's: as `.mcp.json` has them). */
  env?: Record<string, string>;
  /** stdio, global: names of the variables whose values are in `secrets.json`. */
  secretEnv?: string[];
  /** http / sse */
  url?: string;
  /** http / sse, global: plain headers. */
  headers?: Record<string, string>;
  /** http / sse, project: names of the `.mcp.json` headers. */
  headerKeys?: string[];
  /**
   * Project servers (MCP-048): the environment variables the entry takes (`${VAR}` in `command`, `args`,
   * `env`, `url`, `headers`), by name: their values reach the server, so the user sees them before approving.
   */
  variables?: string[];
  /** http / sse, global: names of the headers whose values are in `secrets.json` (a token). */
  secretHeaders?: string[];
  /** The user's own timeout of one tool call; absent: the default (60 s). */
  timeoutMs?: number;
  /**
   * http / sse: OAuth tokens of this server are stored (MCP-049; the tokens themselves never leave the
   * daemon). Absent: unknown or stdio.
   */
  signedIn?: boolean;
  /**
   * Global servers a connector made (LINK-104): the connector's id (`github`, `linear`). The GUI shows them in
   * «Коннекторы», not in the MCP list; sessions use them as any global server.
   */
  connector?: string;
  /**
   * Global servers limited to some projects (MCP-181): their main folders. Absent: global (every session). A session
   * of another project, a chat and a session without a folder do not get it; the settings list it anyway.
   */
  projects?: string[];
  /** Global servers (MCP-183, protocol 62): the model gets its tools as its own tools, also when the rest go through Code Mode. */
  direct?: boolean;
  /** Project servers: approved for this project with exactly this entry (any other version needs its own approval). */
  approved?: boolean;
  /** Project servers: hash of the entry as `.mcp.json` has it now; `mcp.approveProject` passes it back. */
  configHash?: string;
  /**
   * Project servers: a global server of the same name, hidden for this project's sessions by this one
   * (the project's entry wins).
   */
  shadowsGlobal?: boolean;
  /**
   * A list asked for a folder (protocol 63, MCP-184): sessions in that folder get this server (it is for their project, and a
   * project server is approved and readable). The composer's MCP list shows these. Absent: they do not, or no folder was given.
   */
  inSession?: boolean;
  /** State of the server for the folder the list was asked for) (a stdio server runs once per folder). */
  state: McpServerState;
}

/**
 * A connector's state (LINK-104): `not_connected` (no server), `connecting` (it starts), `connected` (signed in
 * by OAuth or with a token; `toolCount` once it answered), `needs_auth` (no credentials, or the service refused
 * them: connect again or set a token), `error` (it failed: `error`).
 */
export type ConnectorStatus = "not_connected" | "connecting" | "connected" | "needs_auth" | "error";

/** How a connector signs in: OAuth in the browser, or a personal token sent as a header. */
export type ConnectorAuth = "oauth" | "token";

/** The code of a device flow sign-in (LINK-107): entered by the user at `verificationUri` before `expiresAt`. */
export interface ConnectorDeviceCode {
  userCode: string;
  verificationUri: string;
  /** ms since epoch. */
  expiresAt: number;
}

/**
 * One connector of the catalog with its state (LINK-104). The token itself never leaves the daemon: only
 * `hasToken`.
 */
export interface ConnectorInfo {
  /** `github`, `linear`; also the name of the global MCP server it makes. */
  id: string;
  /** The service's name (not translated). */
  name: string;
  /** The remote MCP server's URL. */
  url: string;
  /** The service's documentation of its MCP server. */
  docs: string;
  /** Where the user makes a personal token. */
  tokenDocs: string;
  /** The way the daemon offers first: `oauth`, or `token` when OAuth does not let this app in. */
  auth: ConnectorAuth;
  /**
   * Whether OAuth lets this app in: `available: false` with `code: "oauth_unavailable"` and `reason`
   * (`no_dynamic_registration`), known from the catalog or learned at a `connectors.connect`.
   */
  oauth: { available: true } | { available: false; code: "oauth_unavailable"; reason: string };
  /**
   * How its OAuth sign-in goes (LINK-107): `browser` (the service's page signs in and comes back to the daemon)
   * or `device` (the user enters a code shown by the app on the service's page: `connectorLogin.device`).
   */
  signIn?: "browser" | "device";
  status: ConnectorStatus;
  /** With `connected`: how it is signed in. */
  signedInWith?: ConnectorAuth;
  /** A token is stored in `secrets.json`. */
  hasToken: boolean;
  /** With `connected`, once the server answered. */
  toolCount?: number;
  /** With `error` and `needs_auth` (the server's 401: `mcp_unauthorized`). */
  error?: UserError;
  /** The projects its server is limited to (MCP-181, `McpServerInfo.projects`); absent: global. */
  projects?: string[];
}

/**
 * Fields of `mcp.add` and `mcp.update`. Absent: unchanged (add: none). `null` clears an optional field.
 * `env` and `headers` replace the whole map. `secretEnv` / `secretHeaders` change single entries: a string
 * stores the value in `secrets.json`, `null` deletes it; others stay. A name cannot be both plain and
 * secret. Changing the transport between stdio and http/sse drops the other kind's fields.
 */
export interface McpServerInput {
  type?: McpTransport;
  command?: string;
  args?: string[] | null;
  env?: Record<string, string> | null;
  secretEnv?: Record<string, string | null>;
  url?: string;
  headers?: Record<string, string> | null;
  secretHeaders?: Record<string, string | null>;
  timeoutMs?: number | null;
  /**
   * Who gets the server (MCP-181, protocol 44): the projects (absolute paths) whose sessions use it; `null` makes it
   * global again (available in every session). The daemon stores each path as its repository's main folder (a
   * folder outside git: as it is). An empty list is refused (`mcp_server_invalid`, field `projects`). The only
   * field `mcp.update` takes for a connector's entry.
   */
  projects?: string[] | null;
  /**
   * Global servers (MCP-183, protocol 62): `true` gives the model this server's tools as its own tools, never through
   * Code Mode, and they do not count toward its threshold; `false` or `null` clears it. Restarts nothing.
   */
  direct?: boolean | null;
}

/** MCP tool annotations (hints from the server, not guarantees). */
export interface McpToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

/** A tool of an MCP server, as `tools/list` gave it. */
export interface McpToolInfo {
  name: string;
  title?: string;
  description?: string;
  /** JSON Schema of the arguments. */
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  annotations?: McpToolAnnotations;
}

export type ClientMessage =
  /** First message of every connection. `token` comes from `GREMLIN_HOME/daemon.json` (or `GREMLIN_TOKEN`). */
  | { t: "hello"; token: string }
  /**
   * New root session. By default it works in its own worktree on a new branch `agent/<slug>` from the
   * folder's current HEAD (errors: `cwd_not_found`, `not_git_repo`, `no_commits`, `git_failed`).
   * `inPlace: true` works right in `cwd` on its current branch, git or not. `chipModel` is the model
   * for the session's chips when `start_task` names none (`SessionMeta.chipModel`); absent or blank:
   * the session's model. `permissionMode` (CONN-037): absent, the default of `permissionRules`.
   * `scratch: true` (POLISH-078, protocol 3): a session without a folder (`SessionMeta.scratch`); `cwd`,
   * `inPlace` and `chipModel` are ignored (send `cwd: ""`). Error: `scratch_failed`.
   * `chat: true` (POLISH-113, protocol 18): a chat session (`SessionMeta.chat`), no folder is made; `cwd`, `inPlace`,
   * `scratch` and `chipModel` are ignored (send `cwd: ""`).
   */
  | {
      t: "create";
      reqId: string;
      cwd: string;
      scratch?: boolean;
      chat?: boolean;
      prompt: string;
      model?: string;
      inPlace?: boolean;
      chipModel?: string;
      /** Connection of `model`; absent: the default connection (`init.defaultConnectionId`). Unknown: `unknown_connection`. */
      connectionId?: string;
      /** Connection of `chipModel`; absent: `connectionId`. */
      chipConnectionId?: string;
      permissionMode?: PermissionMode;
      /**
       * The session's role (protocol 46, ROLE-186); absent: the kind's default (`companion` in a chat, else `coder`).
       * Errors: `unknown_role`, `role_unavailable`.
       */
      role?: RoleId;
      /** MCP servers off for the session (protocol 63, MCP-184): see `SessionMeta.mcpOff`. Absent: every server is on. */
      mcpOff?: string[];
      /** Images of the first message (protocol 42, POLISH-176); `prompt` may then be blank. See `PromptImage`. */
      images?: PromptImage[];
      /** Who asks (protocol 55, CLI-234): `cli` marks the session as the command line's. Any other value is ignored. */
      origin?: SessionOrigin;
      /**
       * Milliseconds from now within which the session must be made (protocol 56, REL-240): the CLI's `--timeout`. Made
       * later, no turn starts: the request fails with `start_deadline_passed` and nothing is left behind. Absent: no limit.
       */
      startWithinMs?: number;
      /**
       * The same deadline as a time, `Date.now()` milliseconds (protocol 56, REL-240): the CLI and the daemon share the
       * machine's clock, so a create that waited in the daemon's queue past it starts no turn. The earlier of the two counts.
       */
      startBy?: number;
      /** Protocol 56 (REL-240): the session runs only on a connection on this Mac (`SessionMeta.localOnly`). */
      localOnly?: boolean;
      /** Protocol 61 (CONN-252): the session runs only on a local connection (`SessionMeta.ownServersOnly`). */
      ownServersOnly?: boolean;
      /** Protocol 57 (REL-241): a read-only review session, only its review tools at every run (`SessionMeta.review`). */
      review?: boolean;
    }
  /**
   * The app is about to replace this daemon (protocol 56, REL-240): in one step the daemon checks that no turn, chip,
   * subagent or compaction is under way and that no request is still being handled, and if so stops taking requests
   * (`daemon_draining` to every one but `hello`) until this socket closes or `DRAIN_LEASE_MS` pass. Answered by
   * `drained` with `ok`: false when it was busy (nothing changes).
   */
  | { t: "drain"; reqId: string }
  | { t: "open"; id: string }
  /**
   * A user message. `images` (protocol 42, POLISH-176): pictures with it, at most `MAX_PROMPT_IMAGES`; `text` may then
   * be blank. Each is saved in the session's images folder (`<GREMLIN_HOME>/images/<id>`, a chat's
   * `<GREMLIN_HOME>/designs/<id>/images`) under a name of its own in that folder (`ChatMessage.images`). A model that
   * does not see images gets the line `[картинка <name>: модель не видит изображения]` in place of each.
   * Errors: `image_invalid`, `image_failed`.
   */
  | { t: "prompt"; id: string; text: string; images?: PromptImage[] }
  /**
   * The data of an image of the session's user messages (protocol 42, POLISH-176), by its `UserImage.name`, or of an
   * image a tool saved in the session's images (protocol 49, IMG-202), by its `ToolResultImage.name`: for one a
   * `snapshot` sent without data. Answered by `image`. Errors: `unknown_session`, `image_not_found`.
   */
  | { t: "image.read"; reqId: string; id: string; name: string }
  /**
   * Takes back a waiting message of session `id` (protocol 59, POLISH-244) by its `ChatMessage.waitingId`: the model
   * never reads it, the saved record drops it, the `waiting` event tells every client. Answered by `waitingRemoved` with
   * the message's text and pictures once the session is saved without it. Errors: `unknown_session`, `waiting_gone` (the
   * model took it, the turn ended, or the id is unknown: nothing changed).
   */
  | { t: "waiting.remove"; reqId: string; id: string; waitingId: string }
  /**
   * Stops the run, or takes the session out of the queue (`stopped`, `stop.reason` `user`). For a chip
   * the parent is notified.
   */
  | { t: "abort"; id: string }
  /**
   * Continues a `stopped` (or failed, `error`) session, a chip or not: a new turn with a short "continue"
   * message (`origin: { kind: "resume" }`). Other statuses: `not_resumable`. A chip notifies its parent
   * again when the turn ends. With `reqId` (protocol 57, REL-241) a taken resume is answered by `resumed`, a refused one by
   * an `error` with that reqId; one a stop dropped while it waited behind a model change by `aborted` (REL-242).
   */
  | { t: "resume"; reqId?: string; id: string }
  /**
   * Stops and removes a session. A session with chips needs `withChips: true` (else `has_chips`): its
   * chips go first (`sessionDeleted` for each, then for the session), with the same options. For a worktree session `removeWorktree` (default true) removes its
   * worktree with any uncommitted changes, `removeBranch` (default false) deletes its branch even when
   * unmerged. Ask `branchStatus` first to warn the user. In-place sessions ignore both. A deleted chip,
   * running or idle, reports to its parent (`taskReport` with status `deleted` and its last recap),
   * unless the parent goes in the same delete. `chipIds` (with `withChips`): the chips the user saw in
   * the dialog; when the session's chips are not exactly these (one started or went meanwhile) the
   * delete is refused with `has_chips {id, count}` and nothing is deleted. Without it, all its chips go.
   * A session without a folder (POLISH-078): `removeScratch: true` removes its own folder with its files (the
   * client warned about them); without it (a client from before protocol 3) the folder stays.
   */
  | { t: "delete"; id: string; removeWorktree?: boolean; removeBranch?: boolean; withChips?: boolean; chipIds?: string[]; removeScratch?: boolean }
  /**
   * What deleting the session's worktree and branch would lose. Answered by `branchStatus`. With
   * `withChips: true` (the delete of a session with its chips) the answer also has `set`, and every
   * count is against what survives deleting the whole set.
   */
  | { t: "branchStatus"; reqId: string; id: string; withChips?: boolean }
  /**
   * Merges the branch of chip `id` into its parent's branch, in the parent's worktree (`git merge`).
   * Refused while either runs or is queued (`session_busy`). Answered by `merged`; a conflict is
   * aborted and reported as `merge_conflict`.
   */
  | { t: "merge"; reqId: string; id: string }
  /**
   * Only on the user's explicit request: `git init` in `cwd`, `git add -A` (`.gitignore` applies) and a
   * first commit "Initial commit" with all the folder's files; worktree sessions then see the project.
   * The client says so in its dialog. Answered by `gitInitialized`; a folder already in a repository is
   * `already_git_repo`, a failed step (e.g. no git user identity) `git_failed` and leaves no `.git` behind.
   */
  | { t: "gitInit"; reqId: string; cwd: string }
  /**
   * The user starts a chip of root session `id` by hand (POLISH-080, protocol 4), from text selected in its
   * transcript: what `start_task` does (its own worktree from the session's HEAD, the session's chip model,
   * at most 4 active chips, the run queue, its report to the session when its turn ends). Its brief is
   * `quote` as a markdown quote, then `text` (blank: a short note that the quote is context from the user).
   * Its title comes from a short request to the session's model; on an error or a timeout, the first words
   * of the text (or the quote). Answered by `created` (the chip's id) before the chip's `session` event.
   * Errors: `unknown_session`, `nested_chip`, `scratch_chip`, `chip_limit`, `prompt_required` (both blank),
   * `not_git_repo`, `no_commits`, `worktree_missing`, `git_failed`, `shutting_down`.
   */
  | { t: "startChip"; reqId: string; id: string; quote: string; text?: string }
  /**
   * Changes the model (and with it maybe the connection) of session `id`, a root session or a chip (POLISH-085,
   * protocol 6); the parent and other chips keep theirs. Between turns it applies at once; while a turn is
   * under way (running, waiting for a permission, a compaction) from the next turn (`SessionMeta.pendingModel`
   * until then). A queued session moves to the new connection's queue. The transcript gets a `modelChange`
   * entry; the model is built from the new connection's format and the model's profile; the cloud prompt cache
   * starts anew; a history over the new model's window is compacted before the next request (as on an
   * overflow). The same model as now (or as the pending one) changes nothing; the current one while another is
   * pending takes the pending one back. Answered by `modelSet` once saved. Errors: `unknown_session`,
   * `unknown_connection`, `api_key_required` (a cloud connection without a key), `keychain_failed`,
   * `unknown_model` (a cloud model the catalog does not have), `model_not_found` (the server answers and does
   * not list the model), `save_failed` (the change holds in memory), `shutting_down`.
   */
  | { t: "setModel"; reqId: string; id: string; connectionId: string; modelId: string }
  /**
   * Changes the role of session `id` (protocol 46, ROLE-186), a root session or a chip. Between turns it applies at
   * once; while a turn is under way (a run, a permission wait, a compaction) from the next turn (`SessionMeta.pendingRole`
   * until then). The transcript gets a `roleChange` entry; the role's tool groups turn on; its text and skills are in the
   * next request's prompt. The role it has (or the pending one) changes nothing; the current one while another is pending
   * takes the pending one back. Answered by `roleSet` once saved. Errors: `unknown_session`, `unknown_role`,
   * `role_unavailable`, `save_failed` (the change holds in memory), `shutting_down`.
   */
  | { t: "setRole"; reqId: string; id: string; role: RoleId }
  /**
   * Sets the MCP servers turned off for session `id` (protocol 63, MCP-184), a root session or a chip: `off` replaces
   * `SessionMeta.mcpOff` and applies from the next turn. Keys of servers the session does not have are kept (a server may
   * come back). Answered by `mcpOffSet` once saved. Errors: `unknown_session`, `invalid_message`, `save_failed` (the change
   * holds in memory), `shutting_down`.
   */
  | { t: "setMcpOff"; reqId: string; id: string; off: string[] }
  /**
   * Sets the threshold of the automatic compaction of session `id` (protocol 64), a root session or a chip: a whole number
   * of percent from `COMPACT_AT_MIN` to `COMPACT_AT_MAX`, from the next request to the model on, also of a turn under way.
   * Answered by `compactAtSet` once saved. Errors: `unknown_session`, `invalid_message`, `save_failed` (the change holds in
   * memory), `shutting_down`.
   */
  | { t: "setCompactAt"; reqId: string; id: string; percent: number }
  /**
   * The changes of session `id` (PANEL-093, protocol 8): a worktree session against where it forked from its base
   * branch (`SessionMeta.base`), an in-place one against HEAD, uncommitted and untracked files included. Answered by
   * `changes`. Errors: `unknown_session`, `scratch_changes` (a session without a folder), `not_git_repo` (an
   * in-place folder outside git), `worktree_missing`, `git_failed`.
   */
  | { t: "changes"; reqId: string; id: string }
  /** The unified diff of `path` (a path of `changes`). Answered by `fileDiff`. Errors as `changes`, and `invalid_message`. */
  | { t: "changes.diff"; reqId: string; id: string; path: string }
  /**
   * «Отменить всё», only on the user's explicit request: the work tree back to the base (`git reset --hard <base>`,
   * so a worktree's commits since its base go too; `git clean -fd` removes untracked files, ignored ones stay).
   * Refused while the session runs, waits or is queued (`session_busy`). Answered by `changes` (now empty).
   */
  | {
      t: "changes.revert";
      reqId: string;
      id: string;
      /**
       * What the user saw when confirming (PANEL-095): the base and branch of the `changes` shown. When given and the
       * checkout no longer matches (a commit or a branch switch since), refused (`git_failed`) and nothing changes.
       */
      shown?: { base: string; branch: string | null };
    }
  /**
   * Commits every change (`git add -A`) with `message` on the branch checked out. Errors: `commit_message_required`,
   * `nothing_to_commit`, `session_busy`, `git_failed` (a hook or a missing identity), and those of `changes`.
   * Answered by `committed`.
   */
  | { t: "changes.commit"; reqId: string; id: string; message: string }
  /**
   * A commit message for the changes, from a short request to the session's model (no tools, outside the run
   * queue). On any failure or after 30 s the message is empty. Answered by `commitMessage`.
   */
  | { t: "changes.suggestMessage"; reqId: string; id: string }
  /** Renames a session. `title` is trimmed; line breaks become spaces. Answered by a `session` broadcast. */
  | { t: "rename"; id: string; title: string }
  /** Asks the model server again now. Answered by `models` to this client. */
  | { t: "refreshModels" }
  /** The connections. Answered by `connections` with this `reqId`. */
  | { t: "connections.list"; reqId: string }
  /**
   * Adds a connection (`type` and, for a local server, `url` required). `id`: absent, made from the type
   * (`lmstudio`, `lmstudio-2`); taken: `connection_exists`. Answered by `connectionSaved`; every client
   * gets `connections`.
   */
  | { t: "connections.add"; reqId: string; id?: string; connection: ConnectionInput }
  /** Changes a connection; sessions on it use the change from their next turn. Answered like `add`. */
  | { t: "connections.update"; reqId: string; id: string; changes: ConnectionInput }
  /**
   * Removes a connection and its key. Refused with `connection_in_use` while sessions use it. Answered by
   * `connectionRemoved`; every client gets `connections`.
   */
  | { t: "connections.remove"; reqId: string; id: string }
  /**
   * Checks a connection without generating anything. `id`: a saved one (with its key); `connection`: a
   * draft (with `id`, the draft's changes over the saved one, so a stored key is reused). Answered by
   * `connectionTest`.
   */
  | { t: "connections.test"; reqId: string; id?: string; connection?: ConnectionInput }
  /**
   * Answers the pending `permissionRequest` `requestId` of session `id` (CONN-037): `once` runs the call,
   * `always` also adds `alwaysRules` to the project (then runs it), `deny` gives the model an error
   * result instead. Answered by the `permissionResolved` broadcast; an `always` with a `reqId` also by
   * `permissionRules` with that `reqId` once the rule is saved. Errors: `permission_request_gone`
   * (nothing pending under that id any more, or the request was replaced by a new one after the rules
   * changed), `always_not_offered`, `config_write_failed` (the call ran and the rule holds until restart).
   */
  | { t: "permissionReply"; reqId?: string; id: string; requestId: string; decision: PermissionDecision }
  /**
   * Answers the pending `questionRequest` `requestId` of session `id` (CHAT-097, protocol 9): an option by
   * its 1-based number, or the user's own text; the model gets it as the `ask_user` result. Answered by the
   * `questionResolved` broadcast. Errors: `question_request_gone`, `invalid_answer`.
   */
  | { t: "questionReply"; reqId?: string; id: string; requestId: string; answer: QuestionAnswer }
  /**
   * Answers the pending `roleSwitchRequest` `requestId` of session `id` (protocol 47, ROLE-197): `yes` lets the agent
   * work as the role from the next turn, `no` refuses (the model reads the refusal). Answered by the
   * `roleSwitchResolved` broadcast. Errors: `role_switch_request_gone`, `invalid_message` (a decision other than
   * `yes` or `no`).
   */
  | { t: "roleSwitchReply"; reqId?: string; id: string; requestId: string; decision: RoleSwitchDecision }
  /**
   * The user's answer to chip proposal `proposalId` of root session `id` (CHAT-099, protocol 12). `start` starts the
   * chip as `startChip` does (the 4-chip limit, its own worktree, the run queue, its report to the session), with the
   * proposal's brief as its task and its title as its name; `dismiss` only marks it. Answered by
   * `chipProposalReplied` (after the chip's `session` event for `start`). Errors: `unknown_session`,
   * `chip_proposal_gone`, `invalid_message` (another action), and for `start` those of `startChip` (`chip_limit`,
   * `not_git_repo`, `no_commits`, `worktree_missing`, `git_failed`, `shutting_down`); the proposal then stays pending;
   * `save_failed`: the decision holds in memory (no second start) but did not reach the disk.
   */
  | { t: "chipProposalReply"; reqId: string; id: string; proposalId: string; action: "start" | "dismiss" }
  /**
   * Changes the permission mode of session `id` at any time, also while it runs; a root session's chips
   * get the same mode. A waiting call the new mode lets through runs (`permissionResolved` `mode`).
   * Answered by `session` broadcasts, and with a `reqId` by `permissionModeSet` once saved;
   * `save_failed` when it did not reach the disk (the mode holds until restart). A chip follows its
   * parent: `mode_follows_parent`.
   */
  | { t: "setPermissionMode"; reqId?: string; id: string; mode: PermissionMode }
  /** Reads the rules. Answered by `permissionRules` with this `reqId`. */
  | { t: "permissions.get"; reqId: string }
  /** Removes a project rule. Answered by `permissionRules` (to every client; this one with `reqId`). */
  | { t: "permissions.removeProjectRule"; reqId: string; project: string; ruleId: string }
  /** Adds a pattern to Auto's allowlist or denylist (no-op when present). Answered like `permissions.removeProjectRule`. */
  | { t: "permissions.addAutoRule"; reqId: string; list: "allow" | "deny"; pattern: string }
  /** Removes a pattern from Auto's allowlist or denylist. Answered like `permissions.removeProjectRule`. */
  | { t: "permissions.removeAutoRule"; reqId: string; list: "allow" | "deny"; pattern: string }
  /**
   * Puts Auto's allowlist or denylist back to its built-in patterns (protocol 19, POLISH-119): the user's
   * own are removed, removed built-in ones return. Answered like `permissions.removeProjectRule`.
   */
  | { t: "permissions.resetAutoRules"; reqId: string; list: "allow" | "deny" }
  /** Sets the mode of new root sessions. Answered like `permissions.removeProjectRule`. */
  | { t: "permissions.setDefaultMode"; reqId: string; mode: PermissionMode }
  /** Every stored model profile (SPEC 4.3). Answered by `profiles` with this `reqId`. */
  | { t: "profiles.list"; reqId: string }
  /**
   * One model's profile and its defaults (also when it has none). Answered by `profile`. Errors:
   * `unknown_connection`, `unknown_model` (a cloud model pi-ai's catalog does not have).
   */
  | { t: "profiles.get"; reqId: string; connectionId: string; modelId: string }
  /**
   * Changes a model's profile; sessions and chips on the model use it from their next turn. Answered by
   * `profile`; every client gets `profiles`. Errors: `profile_invalid`, `unknown_connection`,
   * `unknown_model`, `config_write_failed`.
   */
  | { t: "profiles.set"; reqId: string; connectionId: string; modelId: string; changes: ModelProfileInput }
  /** Drops a model's profile: back to the defaults from its next turn. Answered like `profiles.set`. */
  | { t: "profiles.reset"; reqId: string; connectionId: string; modelId: string }
  /**
   * Scans connection `id`'s models now (SPEC 4.2 "Обновить"): LM Studio's native list, else `GET /models`;
   * Anthropic and OpenAI: pi-ai's catalog. Answered by `connectionModels` with this `reqId`.
   */
  | { t: "connections.models"; reqId: string; id: string }
  /** Looks for model servers on `127.0.0.1` again ("find again"). Answered by `discovery` with this `reqId`. */
  | { t: "discovery.scan"; reqId: string }
  /**
   * Looks for model servers on the Mac's own private IPv4 networks (protocol 61, CONN-252): the known ports, at most
   * 256 addresses per network, no keys. Only when the user asks. No answer: `lanScan` goes to every client, at the
   * start, as it goes on and at the end. With one under way nothing new starts.
   */
  | { t: "discovery.lan" }
  /** Ends the search under way (`lanScan` with `cancelled`). */
  | { t: "discovery.lanCancel" }
  /**
   * The model menu or the new session form opened (CONN-134): the daemon looks at once whether a server on a
   * known port (or of a local connection) that did not answer answers now, or one that answered went away, as
   * it does every 12 s while a client is connected. No answer: `discovery` and `connectionModels` follow when
   * something changed.
   */
  | { t: "servers.recheck" }
  /**
   * Loads a model on an LM Studio connection (`POST /api/v1/models/load`), with `contextLength` when given
   * (the GUI sends the model profile's `contextWindow` when it sets one, POLISH-066), else the server's default.
   * May take minutes. Answered by `modelLoaded`; every client gets `connectionModels` with the change.
   * Other servers: `model_control_unsupported`.
   */
  | { t: "models.load"; reqId: string; connectionId: string; modelId: string; contextLength?: number }
  /**
   * Unloads from an LM Studio connection: instance `instanceId`, or every loaded instance of `modelId`.
   * Answered by `modelUnloaded`; every client gets `connectionModels`.
   */
  | { t: "models.unload"; reqId: string; connectionId: string; modelId?: string; instanceId?: string }
  /**
   * The user picked model `modelId` of connection `connectionId` (CONN-120, protocol 21): the daemon starts
   * loading it now when it is not in memory and the server can load (LM Studio, llama.app with
   * `POST /models/load`), once however often it is picked. No answer: every client follows the load by
   * `modelLoad` events. `create` and `setModel` with a model do the same on their own.
   */
  | { t: "models.autoload"; connectionId: string; modelId: string }
  /**
   * MCP servers (MCP-047): the global ones and, with `cwd` (any folder of a project), the project's
   * `.mcp.json` ones, with their state for that folder. `configCwd` (MCP-055, with `cwd`): the folder whose
   * `.mcp.json` is read, the servers running in `cwd`'s folder, as for a chip (its parent's folder; ignored
   * when it is gone, another project or the same folder, as the session does). Answered by `mcpServers` with
   * this `reqId`. Errors: `cwd_not_found` (of `cwd`), `invalid_message` (`configCwd` without `cwd`).
   */
  | { t: "mcp.list"; reqId: string; cwd?: string; configCwd?: string }
  /**
   * Adds a global MCP server. Answered by `mcpServerSaved`; every client gets `mcpServers` (global).
   * Errors: `mcp_server_invalid`, `mcp_server_exists`, `keychain_failed`, `config_write_failed`.
   */
  | { t: "mcp.add"; reqId: string; name: string; server: McpServerInput }
  /** Changes a global MCP server; its running instances stop and start again when next needed. Answered like `mcp.add`. */
  | { t: "mcp.update"; reqId: string; name: string; changes: McpServerInput }
  /**
   * Removes a global MCP server, its secrets and its running instances. Answered by `mcpServerRemoved`. A
   * connector's own entry is removed as `connectors.disconnect` does (LINK-106: signed out first, its errors).
   */
  | { t: "mcp.remove"; reqId: string; name: string }
  /**
   * Stops the server and starts it now (also after it gave up restarting, or to pick up a login). `cwd`:
   * the instance of that folder (a project server needs it); absent for a global server: every running
   * instance, or the folder-less one when none runs. `configCwd`: as in `mcp.list`. Answered by `mcpServer`
   * with the state after the start.
   */
  | { t: "mcp.restart"; reqId: string; name: string; cwd?: string; configCwd?: string }
  /**
   * Approves project server `name` of `cwd`'s project as the client showed it: `configHash` from its
   * `McpServerInfo` (the entry changed since: `mcp_config_changed`, nothing approved). Stored per project in
   * `config.json` (every approved version of the entry); a changed entry needs a new approval. Answered by
   * `mcpServers` for `cwd`; every client gets `mcpStatus`. A broken entry: its `mcp_server_invalid`.
   * `configCwd` (MCP-055): as in `mcp.list` (a chip approves its parent's entry).
   */
  | { t: "mcp.approveProject"; reqId: string; cwd: string; name: string; configHash: string; configCwd?: string }
  /**
   * Withdraws every approval of the server in that project (also of an entry gone from the file) and stops
   * its instances there. Answered like `mcp.approveProject`.
   */
  | { t: "mcp.revokeProject"; reqId: string; cwd: string; name: string; configCwd?: string }
  /**
   * The tools of server `name` (started if needed), for `cwd`'s folder (a project server needs it).
   * `configCwd`: as in `mcp.list`. Answered by `mcpTools`. Errors: `unknown_mcp_server`, `mcp_needs_approval`,
   * the start's errors.
   */
  | { t: "mcp.tools"; reqId: string; name: string; cwd?: string; configCwd?: string }
  /**
   * How MCP tools reach the model (MCP-048): `changes` absent reads the settings, else changes the fields
   * given (from the next turn of each session). Answer `mcpSettings`; a change also goes to every client.
   * Errors: `mcp_settings_invalid`, `config_write_failed`.
   */
  | { t: "mcp.settings"; reqId: string; changes?: Partial<McpToolSettings> }
  /**
   * The settings MCP servers as one JSON text (MCP-182, protocol 46), in the format of Claude Code and LM Studio
   * (`{"mcpServers": {...}}`: `command`/`args`/`env`, `type`/`url`/`headers`, plus `timeoutMs` and `projects`).
   * A stored secret shows as a placeholder `<secret:SERVER/NAME>`, never its value. Connectors' entries are left
   * out (their cards manage them). Answered by `mcpJson`.
   */
  | { t: "mcp.json"; reqId: string }
  /**
   * Makes the settings MCP servers what `text` says (MCP-182), as `mcp.add`, `mcp.update` and `mcp.remove` would,
   * in one write: servers the text lacks are removed, changed ones start again when next needed, unchanged ones
   * keep running. `version`: the one `mcpJson` gave with the text. A placeholder left in place (under any server
   * or name) keeps its stored secret; other `env` / `headers` values are stored as typed. `dryRun`: only checks and
   * answers what would change. Answered by `mcpJsonSaved`. Errors: `mcp_json_invalid`, `mcp_json_stale`,
   * `keychain_failed`, `config_write_failed`.
   */
  | { t: "mcp.saveJson"; reqId: string; text: string; version: string; dryRun?: boolean }
  /**
   * Starts an OAuth login of an HTTP server (MCP-049; a project server with `cwd`): answered by `mcpLogin`
   * with the URL the client opens in the browser. The browser comes back to the daemon's own page; then
   * every client gets `mcpLoginResult` (same `loginId`) and the server starts again by itself. A new login
   * of the server cancels the one in flight. Errors: `unknown_mcp_server`, `mcp_needs_approval`,
   * `mcp_oauth_unsupported`, `mcp_oauth_unreachable`, `mcp_oauth_failed`.
   */
  | { t: "mcp.login"; reqId: string; name: string; cwd?: string; configCwd?: string }
  /**
   * Signs out of an HTTP server: revokes its tokens at the authorization server when it can, deletes them
   * and the client registration from `secrets.json`; a running instance starts again (and shows
   * `needs_auth` if the server wants a login). Answered by `mcpServer`.
   */
  | { t: "mcp.logout"; reqId: string; name: string; cwd?: string; configCwd?: string }
  /**
   * Cancels one login by its `loginId` (LINK-106; a connector's too): it ends with `mcpLoginResult`
   * `mcp_oauth_cancelled`, and its page in the browser no longer signs in. The server and its stored
   * credentials stay as they were. Answered by `mcpLoginCancel` (`cancelled: false`: it had ended already).
   */
  | { t: "mcp.cancelLogin"; reqId: string; loginId: string }
  /**
   * The connectors of the catalog with their states (LINK-104). Answered by `connectors`; idle connected
   * ones start in the background (their tool counts come with the next `connectors` broadcast).
   */
  | { t: "connectors.list"; reqId: string }
  /**
   * Connects by OAuth (LINK-104): makes the global MCP server (marked `connector`) if there is none and starts
   * its login as `mcp.login` does, or by the device flow (LINK-107, `signIn: "device"`: GitHub): the daemon asks
   * for a code and polls until the user entered it at `device.verificationUri` (or refused, or the code ended:
   * `mcp_oauth_denied`, `mcp_oauth_timeout`; `mcp.cancelLogin` stops it). Answered by `connectorLogin` (open
   * `url`, show `device.userCode` when there is one); the end comes as `mcpLoginResult`
   * (`name`: the connector's id) and a `connectors` broadcast. A stored token is deleted once the login
   * worked. Errors: `unknown_connector`, `connector_oauth_unavailable` (the server it made is removed again),
   * `connector_name_taken`, `mcp_oauth_unreachable`, `mcp_oauth_failed`.
   */
  | { t: "connectors.connect"; reqId: string; id: string }
  /**
   * Connects with a personal token (LINK-104, the fallback): stored in `secrets.json`, sent as the header the
   * service documents (`Authorization: Bearer <token>`; a pasted `Bearer ` prefix is dropped). OAuth tokens of
   * the connector are signed out first. Answered by `connector` once the server answered (or failed).
   * Errors: `unknown_connector`, `connector_token_invalid`, `connector_name_taken`, `keychain_failed`.
   */
  | { t: "connectors.setToken"; reqId: string; id: string; token: string }
  /**
   * Disconnects (LINK-104): signs out of OAuth (tokens revoked when the service can), removes the server and
   * its secrets. A personal token is only deleted here: the user revokes it at the service. Answered by
   * `connector` (`not_connected`). Errors: `unknown_connector`.
   */
  | { t: "connectors.disconnect"; reqId: string; id: string }
  /**
   * Compacts a session's context now (M6), whatever its fill. A running session compacts before its next
   * request to the model (or right after the turn when none comes); a queued one when its turn starts; an
   * idle one at once (it takes a run slot of its connection meanwhile; its status does not change).
   * Answered by `compacted`, or `error` with the reqId: `nothing_to_compact`, `compaction_failed`,
   * `aborted` (the session was stopped first), `unknown_session`.
   */
  | { t: "compact"; reqId: string; id: string }
  /** Reads the compaction settings, or with `changes` changes them (from the next request on). Answered by `compactionSettings`. */
  | { t: "compaction.settings"; reqId: string; changes?: Partial<CompactionSettings> }
  /**
   * Reads the memory settings and the chat index's state, or with `changes` changes the settings (protocol 27,
   * MEM-129). Answered by `memorySettings`. Errors: `memory_settings_invalid`, `config_write_failed`.
   */
  | { t: "memory.settings"; reqId: string; changes?: Partial<MemorySettings> }
  /**
   * Makes the chat index again from the chat sessions (protocol 27, MEM-129): pieces and vectors; the vectors are
   * made again in the background. Answered by `memorySettings`.
   */
  | { t: "memory.reindex"; reqId: string }
  /**
   * Reads a memory file, or with `content` replaces it whole (protocol 28, MEM-130: «Память» of the settings). With
   * `revision` (of the last `memoryFile`) the write is refused with `memory_file_conflict` when the file changed
   * since. Answered by `memoryFile` with the file as it is now. Errors: `memory_file_invalid`, `memory_file_conflict`,
   * `memory_file_too_long`, `memory_file_failed`, `memory_unavailable`.
   */
  | { t: "memory.file"; reqId: string; file: MemoryFileName; content?: string; revision?: string }
  /**
   * The canvas files (`<name>.canvas.json`) of session `id`'s drawings root (CNV-169, protocol 38): its working folder,
   * a chat's drawings folder; at most 4 folders deep, hidden folders and `node_modules` skipped, symlinks not followed.
   * Answered by `canvasList`. Errors: `unknown_session`, `canvas_path`.
   */
  | { t: "canvas.list"; reqId: string; id: string }
  /** The canvas at `path` (relative to the root, or absolute inside it). Answered by `canvas`. Errors: `canvas_*`. */
  | { t: "canvas.read"; reqId: string; id: string; path: string }
  /**
   * The user's edits on «Холст» (CNV-169): `ops` applied in order to the canvas as it is now and written; a node or edge
   * gone meanwhile is skipped. `create`: a canvas not there yet starts empty. Answered by `canvas` with the canvas after
   * the change; every client also gets `canvasChanged`. Errors: `canvas_*`, `unknown_session`.
   */
  | { t: "canvas.update"; reqId: string; id: string; path: string; ops: CanvasOp[]; create?: boolean }
  /**
   * Reads the web settings, or with `changes` changes them (protocol 30, WEB-135); sessions get the tools (or lose them)
   * from their next turn. Answered by `webSettings`. Errors: `web_settings_invalid`, `config_write_failed`.
   */
  | { t: "web.settings"; reqId: string; changes?: Partial<WebSettings> }
  /**
   * Reads the tool group settings, or with `changes` changes them (protocol 39, TOOL-173); new sessions start with the
   * groups from then on. Answered by `toolGroupsSettings`. Errors: `tool_groups_settings_invalid`, `config_write_failed`.
   */
  | { t: "toolGroups.settings"; reqId: string; changes?: Partial<ToolGroupsSettings> }
  /**
   * Reads the image generation settings, or with `changes` changes them (protocol 50, IMG-203). Answered by
   * `imageGenSettings`. Errors: `image_gen_settings_invalid`, `config_write_failed`.
   */
  | { t: "imageGen.settings"; reqId: string; changes?: Partial<ImageGenSettings> }
  /** The image servers now (protocol 50, IMG-203): every install with its state, every server that answers. Answered by `imageServers`. */
  | { t: "imageServers.list"; reqId: string }
  /**
   * Starts install `id` (the user's click, no permission asked) and waits until its server answers (minutes for a
   * ComfyUI). Every client gets `imageServers` when the start begins and when it ends; the requester then gets
   * `imageServers` with its `reqId`. Errors: `image_server_failed`.
   */
  | { t: "imageServers.start"; reqId: string; id: string }
  /** Stops install `id` when Code Gremlin started it. Answered like `imageServers.start`. Errors: `image_server_failed`. */
  | { t: "imageServers.stop"; reqId: string; id: string }
  /**
   * Checks a SearXNG address with one search (protocol 30): `url` when given (before saving it), else the one in the
   * settings. Answered by `webTest`.
   */
  | { t: "web.test"; reqId: string; url?: string }
  /**
   * This client runs the built-in browser of an app window (BRW-157, protocol 37): `on: true` makes it a target of
   * `browserAction`, `false` (or closing the socket) ends that, and actions sent to it and not answered yet then fail.
   * The client that last opened (`open`) a session gets that session's actions. No answer.
   */
  | { t: "browser.host"; on: boolean }
  /** The answer to `browserAction` `requestId` (protocol 37), as `window.agent.browser.act` gave it. No answer. */
  | { t: "browser.result"; requestId: string; result: BrowserActionResult }
  /** Whether an OpenRouter key (for `jev` compactions) is stored. Answered by `openRouterKey`. The value never leaves the daemon. */
  | { t: "openrouter.key"; reqId: string }
  /**
   * Stores (or replaces) the OpenRouter key in `secrets.json`. Answered by `openRouterKey`; every client gets
   * `openRouterKey` too. Errors: `openrouter_key_invalid`, `keychain_failed`.
   */
  | { t: "openrouter.key.set"; reqId: string; key: string }
  /** Deletes the OpenRouter key. Answered by `openRouterKey`; every client gets it too. Error: `keychain_failed`. */
  | { t: "openrouter.key.delete"; reqId: string }
  /**
   * Checks an OpenRouter key with one small Jev request (one question, the same provider block as every
   * compaction request): `key` when given (before storing it), else the stored one. Answered by `openRouterKeyTest`.
   */
  | { t: "openrouter.key.test"; reqId: string; key?: string };

export type ServerMessage =
  | {
      t: "init";
      /** `PROTOCOL_VERSION` of the daemon (POLISH-065); absent from older daemons. */
      protocolVersion?: number;
      sessions: SessionMeta[];
      models: ModelInfo[];
      defaultModel: string | null;
      llmUrl: string;
      /** The model server at `llmUrl` answers (the dot next to the model, DESIGN-SPEC 7.5, 9.2). */
      llmOnline: boolean;
      /**
       * Every connection (M4 daemons always send it; absent from older ones). `models`, `defaultModel`,
       * `llmUrl` and `llmOnline` are about the default one.
       */
      connections?: ConnectionInfo[];
      /** Used by `create` without `connectionId`: `local` when there is one, else the first. Sent with `connections`. */
      defaultConnectionId?: string;
      /** Permission rules (CONN-037); absent from older daemons. */
      permissionRules?: PermissionRulesState;
      /** Every stored model profile (absent from daemons before CONN-036). */
      profiles?: ModelProfileEntry[];
      /** Compaction settings (M6); absent from older daemons. */
      compactionSettings?: CompactionSettings;
      /** An OpenRouter key is stored (COMPACT-058); absent from older daemons. */
      openRouterKey?: boolean;
      /** Memory settings (protocol 27, MEM-129); absent from older daemons and from a daemon without the chat index. */
      memorySettings?: MemorySettings;
      /** Loads started on a pick that are under way or failed (CONN-120); absent from older daemons. */
      modelLoads?: ModelLoadState[];
      /** Web settings (protocol 30, WEB-135); absent from older daemons. */
      webSettings?: WebSettings;
      /** Tool group settings (protocol 39, TOOL-173); absent from older daemons. */
      toolGroupsSettings?: ToolGroupsSettings;
      /** Image generation settings (protocol 50, IMG-203); absent from older daemons. */
      imageGenSettings?: ImageGenSettings;
      /** The built-in roles (protocol 46, ROLE-186), in picker order; absent from older daemons. */
      roles?: RoleInfo[];
    }
  /**
   * The connections: to every client when they change (`reqId` absent), and to the requester of
   * `connections.list`. When the default connection changes, a `models` about the new one follows.
   */
  | { t: "connections"; reqId?: string; connections: ConnectionInfo[]; defaultConnectionId: string }
  | { t: "connectionSaved"; reqId: string; connection: ConnectionInfo }
  | { t: "connectionRemoved"; reqId: string; id: string }
  | { t: "connectionTest"; reqId: string; result: ConnectionTestResult }
  /**
   * Every stored model profile: to every client when one changes (`reqId` absent; also when a removed
   * connection takes its profiles along), and to the requester of `profiles.list`.
   */
  | { t: "profiles"; reqId?: string; profiles: ModelProfileEntry[] }
  /**
   * Answer to `profiles.get`, `profiles.set` and `profiles.reset`: the profile (`{}`: none) and its
   * defaults. `defaults` is absent only after a `reset` of a model its connection no longer knows (a
   * profile left from before the connection became Anthropic or OpenAI): the reset itself succeeded.
   */
  | { t: "profile"; reqId: string; connectionId: string; modelId: string; profile: ModelProfile; defaults?: ModelProfileDefaults }
  /**
   * Model server state. Sent to every client when it changes (server up or down, models listed,
   * loaded or unloaded), and to the requester after `refreshModels`. The daemon polls the server
   * while a client is connected.
   */
  | { t: "models"; models: ModelInfo[]; defaultModel: string | null; llmOnline: boolean }
  /**
   * One connection's models: to every client when they change (any connection, polled while a client is
   * connected for local ones), and to the requester of `connections.models`.
   */
  | ({ t: "connectionModels"; reqId?: string } & ConnectionModels)
  /**
   * Model servers found on `127.0.0.1` and hints for installed servers that are off: after `hello` when the
   * daemon has looked, to every client when the result changes, and to the requester of `discovery.scan`.
   */
  | { t: "discovery"; reqId?: string; servers: DiscoveredServer[]; hints: ServerHint[] }
  /** The search on the local network (protocol 61, CONN-252): to every client as it goes on, and after `hello` when there was one. */
  | ({ t: "lanScan" } & LanScan)
  | { t: "modelLoaded"; reqId: string; connectionId: string; modelId: string; instanceId: string; contextLength?: number }
  | { t: "modelUnloaded"; reqId: string; connectionId: string; instanceIds: string[] }
  /** A load the daemon started on a pick (CONN-120, protocol 21): to every client when its state changes. */
  | ({ t: "modelLoad" } & ModelLoadState)
  | { t: "session"; session: SessionMeta }
  | { t: "sessionDeleted"; id: string }
  /** Answer to `create`, and to `startChip` (POLISH-080) with the new chip's id. */
  | { t: "created"; reqId: string; id: string }
  /** The answer to `drain` (protocol 56, REL-240): `ok` true, the daemon takes no more requests; false, it was busy. */
  | { t: "drained"; reqId: string; ok: boolean }
  /** The answer to a `resume` with `reqId` (protocol 57, REL-241): this resume was taken, the session's new turn is queued. */
  | { t: "resumed"; reqId: string; id: string }
  /**
   * The answer to `waiting.remove` (protocol 59, POLISH-244): the message is out of the queue. Its `text` and its
   * pictures with their data (`images`, absent when none), for the client to give back to the input field. `saveFailed`:
   * the session could not be saved now (the message is still out of the queue; the next save of the session writes it).
   */
  | { t: "waitingRemoved"; reqId: string; id: string; waitingId: string; text: string; images?: PromptImage[]; saveFailed?: true }
  | { t: "branchStatus"; reqId: string; id: string; status: BranchStatus; /** Only for `withChips`. */ set?: BranchSetStatus }
  | {
      t: "merged";
      reqId: string;
      /** The chip whose branch was merged. */
      id: string;
      branch: string;
      /** Parent branch it went into; null when the parent's folder is on a detached HEAD. */
      into: string | null;
      /** HEAD of the parent's worktree after the merge. */
      commit: string;
      /** Nothing to merge: the parent already had every commit. */
      upToDate: boolean;
    }
  | { t: "gitInitialized"; reqId: string; cwd: string; /** The "Initial commit". */ commit: string }
  /** Answer to `changes` and `changes.revert` (PANEL-093). */
  | { t: "changes"; reqId: string; id: string; changes: SessionChanges }
  /** Answer to `changes.diff`. */
  | { t: "fileDiff"; reqId: string; id: string; diff: FileDiff }
  /** Answer to `changes.commit`: the new commit and the changes after it. */
  | { t: "committed"; reqId: string; id: string; commit: string; changes: SessionChanges }
  /** Answer to `changes.suggestMessage`: empty when the model gave none. */
  | { t: "commitMessage"; reqId: string; id: string; message: string }
  /**
   * `waiting` (POLISH-121, protocol 20): messages sent to the session that the model has not read yet, in the
   * order it reads them (follow-ups sent during a turn, a parent's message, a chip's report); absent when none.
   * They are not in `messages`: a client shows them after the transcript, muted, until they arrive as `message`.
   * `devServers` (BRW-155, protocol 36): the session's dev servers (`dev_server`) as they are now; absent when none.
   */
  | { t: "snapshot"; id: string; messages: ChatMessage[]; waiting?: ChatMessage[]; devServers?: DevServerInfo[] }
  /**
   * The waiting messages of session `id` changed (POLISH-121, protocol 20): the whole list from now on (empty:
   * none). A message the agent took comes as `message` first, then this event without it.
   * `removed` (protocol 60, REL-242): the list changed because a client took this message back (`waiting.remove`); its
   * pictures without their data. Every client gets the event, so the one that sent the message learns it also while
   * another session is open there.
   */
  | { t: "waiting"; id: string; messages: ChatMessage[]; removed?: ChatMessage }
  | { t: "streamStart"; id: string }
  | { t: "delta"; id: string; kind: "text" | "thinking"; delta: string }
  /**
   * The reply being streamed in session `id` is writing a tool call (POLISH-175): at its start, then at most about four
   * times a second while its arguments grow, and once more with `done` when the call is whole. The call itself comes
   * with the assistant `message`. A client that does not know the event shows nothing until then.
   */
  | ({ t: "toolCallProgress"; id: string } & ToolCallProgress)
  | { t: "message"; id: string; message: ChatMessage }
  /**
   * A turn of session `id` ended `done` with output (POLISH-083): `stats` belong to its last reply, the
   * assistant `message` with this `timestamp` sent before. Comes before the session's `done`. A client that
   * does not know the event gets the field with the next snapshot.
   */
  | { t: "turnStats"; id: string; timestamp: number; stats: TurnStats }
  /**
   * A turn of session `id` changed files (CHAT-101, protocol 14): `changes` belong to its last reply, the assistant
   * `message` with this `timestamp` sent before. Comes before the session's `done`. A client that does not know the
   * event gets the field with the next snapshot.
   */
  | { t: "turnChanges"; id: string; timestamp: number; changes: TurnChanges }
  /**
   * The fill of session `id`'s context changed (PANEL-090): its `SessionMeta.context` from now on. Also in the
   * next `session` event of it. Absent from daemons before protocol 7.
   */
  | { t: "contextUsage"; id: string; context: ContextUsage }
  /**
   * A tool call starts. `parentToolCallId` (Code Mode, MCP-050): a call made by the `script` call with that
   * id; it ends with `toolEnd` (a direct call ends with its `toolResult` message). A nested call's `args`
   * (MCP-054) are whole while small; longer ones come as text: the head of their JSON, or the journal's short form.
   */
  | {
      t: "toolStart";
      id: string;
      toolCallId: string;
      name: string;
      args: unknown;
      parentToolCallId?: string;
      /** An MCP tool (MCP-055): its server and the tool's own name. */
      mcp?: McpToolRef;
    }
  /**
   * A call made by a `script` ended (MCP-050); its outcome is also in the script's result (`ChatMessage.calls`).
   * `result` / `resultBytes` (MCP-055): as in `NestedToolCall`.
   */
  | {
      t: "toolEnd";
      id: string;
      toolCallId: string;
      parentToolCallId: string;
      name: string;
      ok: boolean;
      error?: string;
      mcp?: McpToolRef;
      result?: string;
      resultBytes?: number;
    }
  /**
   * Session `id` asks for permission and is `waiting` (its `session` event carries the same request).
   * Also when the rules changed and the waiting call's card changed with them: the new request
   * replaces the old one (whose id is then gone).
   */
  | { t: "permissionRequest"; id: string; request: PermissionRequest }
  /** Session `id` asks the user a question (CHAT-097) and is `waiting`; its `session` event carries the same request. */
  | { t: "questionRequest"; id: string; request: QuestionRequest }
  /** The question `requestId` of session `id` ended (CHAT-097). Broadcast. `answer`: with `answered`. */
  /** `by` (protocol 23): with `answered` of a question to the parent, who answered it. */
  | { t: "questionResolved"; id: string; requestId: string; outcome: QuestionOutcome; answer?: QuestionAnswer; by?: QuestionAnsweredBy }
  /**
   * Session `id`'s agent asks to work as a role with more rights (protocol 47, ROLE-197) and is `waiting`; its `session`
   * event carries the same request.
   */
  | { t: "roleSwitchRequest"; id: string; request: RoleSwitchRequest }
  /**
   * The role switch request `requestId` of session `id` ended (protocol 47, ROLE-197). Broadcast. `unavailable` (ROLE-199)
   * with `yes`: the yes was taken but not applied, the role became unavailable meanwhile (see `RoleSwitchUnavailable`).
   */
  | { t: "roleSwitchResolved"; id: string; requestId: string; outcome: RoleSwitchOutcome; unavailable?: RoleSwitchUnavailable }
  /**
   * The plan of session `id` changed (CHAT-098, protocol 11): `update_plan` replaced it, or a new turn cleared it
   * (`null`). Broadcast; the `session` event carries the same `SessionMeta.plan`.
   */
  | { t: "plan"; id: string; plan: TaskPlan | null }
  /**
   * Session `id` asks the clients to show a drawing (DES-144, protocol 35): `design_show` checked `path` (the real path
   * of a `.html` / `.htm` file inside the session's drawings root) and the GUI opens the right panel's preview of it.
   * Broadcast, live only (not replayed on a reconnect).
   */
  | { t: "designShow"; id: string; path: string }
  /**
   * A canvas of session `id` changed (CNV-169, protocol 38): `path` relative to the session's drawings root, the new
   * `rev` and the whole canvas. Broadcast after every write (the user's edits, later the agent's), live only.
   */
  | { t: "canvasChanged"; id: string; path: string; rev: string; doc: CanvasDoc }
  /**
   * Session `id` asks the clients to show a canvas (CNV-171, protocol 40): `canvas_show` read `path` (relative to the
   * session's drawings root, as `canvasChanged` names it) and the GUI opens the right panel's «Холст» on it. Broadcast,
   * live only (not replayed on a reconnect).
   */
  | { t: "canvasShow"; id: string; path: string }
  /**
   * The dev servers of session `id` changed (BRW-155, protocol 36): the whole list from now on (empty: none). Broadcast;
   * a client that opens the session later gets the list in `snapshot`.
   */
  | { t: "devServers"; id: string; servers: DevServerInfo[] }
  /**
   * A `browser_*` tool of session `id` asks this client's window to run `request` on its built-in browser (BRW-157,
   * protocol 37). Sent to one `browser.host` client only: the one that last opened the session, else the one that most
   * recently said `browser.host`. Answer with `browser.result` and the same `requestId`; the daemon gives up after
   * 100 s.
   */
  | { t: "browserAction"; id: string; requestId: string; request: BrowserActionRequest }
  /**
   * The `browserAction` `requestId` is over for the daemon (its session stopped, or it timed out): the window must not
   * run it if it still waits (protocol 37). No answer.
   */
  | { t: "browserCancel"; requestId: string }
  /** `chipProposalReply` with this `reqId` is done (CHAT-099, to the requester only): the proposal as it is now. */
  | { t: "chipProposalReplied"; reqId: string; id: string; proposal: ChipProposal }
  /** `setPermissionMode` with this `reqId` is done and saved (to the requester only). */
  | { t: "permissionModeSet"; reqId: string; id: string; mode: PermissionMode }
  /**
   * `setModel` with this `reqId` is done and saved (to the requester only; every client gets the `session`
   * event): `model` is the session's model now, `pending` whether the change waits for the turn under way.
   */
  | { t: "modelSet"; reqId: string; id: string; model: SessionModelRef; pending: boolean }
  /** `setRole` saved (ROLE-186): the session's role now, and whether the chosen one waits for the turn under way. */
  | { t: "roleSet"; reqId: string; id: string; role: RoleId; pending: boolean }
  /** `setMcpOff` saved (MCP-184): the servers off for the session now. */
  | { t: "mcpOffSet"; reqId: string; id: string; off: string[] }
  /** `setCompactAt` saved: the session's compaction threshold, percent of the window. */
  | { t: "compactAtSet"; reqId: string; id: string; percent: number }
  /** The request `requestId` of session `id` ended. Broadcast. */
  | { t: "permissionResolved"; id: string; requestId: string; outcome: PermissionOutcome }
  /**
   * The rules changed (broadcast, no `reqId`), or the answer to a `permissions.*` command of this
   * client (with its `reqId`).
   */
  | { t: "permissionRules"; reqId?: string; rules: PermissionRulesState }
  /**
   * MCP servers: the answer to `mcp.list`, `mcp.approveProject` and `mcp.revokeProject` (with `reqId`, and
   * `project` / `root` when asked for a folder), and to every client when the global list changes (no
   * `reqId`, global servers only, their state for no folder).
   */
  | {
      t: "mcpServers";
      reqId?: string;
      project?: string;
      root?: string;
      /** Where the project's `.mcp.json` was read when not in `root` (MCP-055, `configCwd`). */
      configRoot?: string;
      servers: McpServerInfo[];
      /** The folder's `.mcp.json` could not be read (`mcp_project_config_invalid`): only global servers are listed. */
      projectError?: UserError;
    }
  | { t: "mcpServerSaved"; reqId: string; server: McpServerInfo }
  | { t: "mcpServerRemoved"; reqId: string; name: string }
  /** Answer to `mcp.json` (MCP-182): the text, its version, and the names of connectors' entries it leaves out. */
  | { t: "mcpJson"; reqId: string; text: string; version: string; connectors: string[] }
  /** Answer to `mcp.saveJson` (MCP-182): server names added, changed and removed (with `dryRun`: that would be). */
  | { t: "mcpJsonSaved"; reqId: string; dryRun?: boolean; added: string[]; changed: string[]; removed: string[] }
  /**
   * Answer to `mcp.restart`: the server with its state after the start (which may be an error); for several
   * restarted instances (a global stdio server without `cwd`), the one that needs attention most.
   */
  | { t: "mcpServer"; reqId: string; root?: string; server: McpServerInfo }
  | { t: "mcpTools"; reqId: string; name: string; scope: McpScope; root?: string; tools: McpToolInfo[] }
  /**
   * The state of an MCP server changed (broadcast). `root`: the folder of the instance (a stdio server runs
   * once per folder, a project server per folder too); `null` for a global HTTP server and the folder-less
   * instance of a global stdio one.
   */
  | { t: "mcpStatus"; name: string; scope: McpScope; root: string | null; state: McpServerState }
  /** The MCP tool settings: the answer to `mcp.settings` (`reqId`), or a change broadcast (no `reqId`). */
  | { t: "mcpSettings"; reqId?: string; settings: McpToolSettings }
  /** Answer to `mcp.login`: open `url` in the browser; the end comes as `mcpLoginResult` with this `loginId`. */
  | { t: "mcpLogin"; reqId: string; loginId: string; name: string; scope: McpScope; url: string }
  /** Answer to `mcp.cancelLogin`: whether the login was still under way (its end comes as `mcpLoginResult`). */
  | { t: "mcpLoginCancel"; reqId: string; loginId: string; cancelled: boolean }
  /**
   * A login ended (broadcast): signed in (`ok`), or `error` (`mcp_oauth_denied`, `mcp_oauth_failed`,
   * `mcp_oauth_unreachable`, `mcp_oauth_timeout`, `mcp_oauth_cancelled`). `project`: of a project server.
   */
  | { t: "mcpLoginResult"; loginId: string; name: string; scope: McpScope; project: string | null; ok: boolean; error?: UserError }
  /** The connectors (LINK-104): the answer to `connectors.list`, and a broadcast (no `reqId`) on every change. */
  | { t: "connectors"; reqId?: string; connectors: ConnectorInfo[] }
  /**
   * Answer to `connectors.connect`: open `url`; the end comes as `mcpLoginResult` with this `loginId`. A device
   * flow (LINK-107) also has `device`: the code the user enters at `verificationUri` (also `url`) before
   * `expiresAt` (ms since epoch).
   */
  | { t: "connectorLogin"; reqId: string; id: string; loginId: string; url: string; device?: ConnectorDeviceCode }
  /** Answer to `connectors.setToken` and `connectors.disconnect`: the connector after it. */
  | { t: "connector"; reqId: string; connector: ConnectorInfo }
  /** A compaction of the session's context began (M6). `tokensBefore`: the fill it started from. */
  | { t: "compactionStart"; id: string; trigger: CompactionTrigger; method: CompactionMethodId; tokensBefore: number; window: number }
  /**
   * The compaction ended: `compaction` when it worked (its transcript entry, a `message` with role
   * `compaction`, follows), else `error` (`compaction_failed`, `nothing_to_compact`, `aborted`); the context
   * the model gets is then as before. `method` is the one of `compactionStart`. `fallback`: it started as
   * `jev` and went on as a summary, why (COMPACT-058); with `compaction` too, and with `error` when the
   * summary failed as well.
   */
  | {
      t: "compactionEnd";
      id: string;
      trigger: CompactionTrigger;
      method: CompactionMethodId;
      compaction?: CompactionInfo;
      error?: UserError;
      fallback?: CompactionFallback;
    }
  /**
   * A tool result of the session's transcript goes to the model cut from now on (COMPACT-063): `truncated` of
   * its `toolResult` message. `resultIndex`: its place among the transcript's `toolResult` messages (0-based;
   * call ids may repeat or be ""); `toolCallId` is its call's id. A client that does not know the event
   * gets the field with the next snapshot.
   */
  | { t: "toolResultTruncated"; id: string; toolCallId: string; resultIndex: number; truncation: ToolResultTruncation }
  /** Answer to `compact`. */
  | { t: "compacted"; reqId: string; id: string; compaction: CompactionInfo }
  /** The compaction settings: to every client when they change (`reqId` absent), and to the requester of `compaction.settings`. */
  | { t: "compactionSettings"; reqId?: string; settings: CompactionSettings }
  /**
   * The memory settings and the chat index's state (protocol 27, MEM-129): to every client when the settings change
   * (`reqId` absent), and to the requester of `memory.settings` and `memory.reindex`. `index` absent: the daemon runs
   * without the chat index.
   */
  | { t: "memorySettings"; reqId?: string; settings: MemorySettings; index?: MemoryIndexState }
  /** The web settings (protocol 30, WEB-135): to every client when they change (`reqId` absent), and to the requester of `web.settings`. */
  | { t: "webSettings"; reqId?: string; settings: WebSettings }
  /** The tool group settings (protocol 39, TOOL-173): to every client when they change (`reqId` absent), and to the requester of `toolGroups.settings`. */
  | { t: "toolGroupsSettings"; reqId?: string; settings: ToolGroupsSettings }
  /** The image generation settings (protocol 50, IMG-203): to every client when they change (`reqId` absent), and to the requester of `imageGen.settings`. */
  | { t: "imageGenSettings"; reqId?: string; settings: ImageGenSettings }
  /**
   * The image servers (protocol 50, IMG-203): to the requester of `imageServers.list`, `.start` and `.stop`, and to
   * every client (`reqId` absent) when a start or stop begins or ends.
   */
  | { t: "imageServers"; reqId?: string; state: ImageServersState }
  /**
   * Answer to `web.test` (protocol 30): `ok` with the number of results, else `error` (`web_search_not_configured`,
   * `web_settings_invalid`, `web_search_unreachable`, `web_search_no_json`, `web_search_error`).
   */
  | { t: "webTest"; reqId: string; ok: boolean; results?: number; error?: UserError }
  /** Answer to `memory.file` (protocol 28, MEM-130). */
  | { t: "memoryFile"; reqId: string; memory: MemoryFileState }
  /** Answer to `image.read` (protocol 42, POLISH-176): an image of the session's user messages. */
  | { t: "image"; reqId: string; id: string; name: string; mimeType: string; data: string }
  /** Answer to `canvas.list` (CNV-169): the canvas files of the session's root, by path. */
  | { t: "canvasList"; reqId: string; id: string; canvases: CanvasFileInfo[] }
  /** Answer to `canvas.read` and `canvas.update` (CNV-169): the canvas as it is now. */
  | { t: "canvas"; reqId: string; id: string; path: string; rev: string; doc: CanvasDoc }
  /** Whether an OpenRouter key is stored: to every client when it changes (`reqId` absent), and to the requester. Never the value. */
  | { t: "openRouterKey"; reqId?: string; hasKey: boolean }
  /**
   * Answer to `openrouter.key.test`: `ok`, else `error` (`openrouter_no_key`, `openrouter_key_invalid`,
   * `openrouter_unauthorized`, `openrouter_error`, `openrouter_unreachable`, `openrouter_invalid_answer`).
   */
  | { t: "openRouterKeyTest"; reqId: string; ok: boolean; error?: UserError }
  | ({ t: "error"; reqId?: string } & UserError);
