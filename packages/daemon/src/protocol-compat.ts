// What an older (or newer) daemon understands, judged from its `init`. Shared by the GUI client
// (`packages/client`) and the CLI (`cli.ts`), which talk to the daemon on their own sockets: one place
// decides when a field must not be sent (POLISH-065, POLISH-066, POLISH-073).
import { PROTOCOL_VERSION } from "./protocol.ts";

/**
 * How the daemon's protocol version compares with the one a client was built for (POLISH-065):
 * `daemon_outdated` (older, or no version: a daemon from before POLISH-065), `app_outdated` (newer).
 */
export type ProtocolMatch = "match" | "daemon_outdated" | "app_outdated";

export interface ProtocolState {
  /** `protocolVersion` from the daemon's `init`; null: it sent none (or not a whole number). */
  daemon: number | null;
  /** `PROTOCOL_VERSION` this client was built for. */
  client: number;
  match: ProtocolMatch;
}

/** The protocol version from which the daemon takes a connection's `kind` (POLISH-066). */
export const KIND_PROTOCOL = 2;
/** The protocol version from which the daemon makes sessions without a folder (`create` with `scratch`, POLISH-078). */
export const SCRATCH_PROTOCOL = 3;
/** The protocol version from which the daemon makes chat sessions (`create` with `chat`, POLISH-113). */
export const CHAT_PROTOCOL = 18;
/** The protocol version from which the daemon starts a chip the user asks for (`startChip`, POLISH-080). */
export const START_CHIP_PROTOCOL = 4;

/** The protocol version from which the daemon sends how long a turn took and how fast the model wrote (`turnStats`, POLISH-083). */
export const TURN_STATS_PROTOCOL = 5;

/** The protocol version from which the daemon changes the model of an open session (`setModel`, POLISH-085). */
export const SET_MODEL_PROTOCOL = 6;

/**
 * Compares the daemon's `protocolVersion` with the client's (POLISH-065). A daemon without one (from before
 * POLISH-065), or with something that is not a whole number, counts as older.
 */
export function compareProtocol(daemon: unknown, client: number = PROTOCOL_VERSION): ProtocolState {
  const version = typeof daemon === "number" && Number.isSafeInteger(daemon) ? daemon : null;
  const match: ProtocolMatch = version === null || version < client ? "daemon_outdated" : version > client ? "app_outdated" : "match";
  return { daemon: version, client, match };
}

/** Whether a daemon of this protocol version takes a connection's `kind` (POLISH-066). */
export function supportsConnectionKind(protocol: ProtocolState | null): boolean {
  return (protocol?.daemon ?? 0) >= KIND_PROTOCOL;
}

/**
 * Whether a daemon of this protocol version makes sessions without a folder (POLISH-078). An older one would
 * refuse the empty folder (`cwd_required`): the client asks for a folder as before.
 */
export function supportsScratch(protocol: ProtocolState | null): boolean {
  return (protocol?.daemon ?? 0) >= SCRATCH_PROTOCOL;
}

/**
 * Whether a daemon of this protocol version makes chat sessions (POLISH-113). An older one would ignore `chat` and
 * make a session in a folder: the client does not offer a new chat.
 */
export function supportsChat(protocol: ProtocolState | null): boolean {
  return (protocol?.daemon ?? 0) >= CHAT_PROTOCOL;
}

/**
 * Whether a daemon of this protocol version starts a chip the user asks for (POLISH-080). An older one answers
 * `startChip` with `unknown_message_type`: the client shows no chip button.
 */
export function supportsStartChip(protocol: ProtocolState | null): boolean {
  return (protocol?.daemon ?? 0) >= START_CHIP_PROTOCOL;
}

/** What the daemon's `init` carried that tells its age. */
export interface DaemonFeatures {
  /** `init` had `connections` (M4 daemons always send it). */
  connections: boolean;
  /** `init` had `permissionRules` (CONN-037: the daemon knows permission modes). */
  permissionModes: boolean;
  /** Protocol 3 or newer: sessions without a folder (POLISH-078). Absent: not known, counts as no. */
  scratch?: boolean;
  /** Protocol 18 or newer: chat sessions (POLISH-113). Absent: not known, counts as no. */
  chat?: boolean;
}

/** The fields of `create` an older daemon would ignore. */
export type CreateField = "connectionId" | "chipConnectionId" | "permissionMode" | "scratch" | "chat";

/**
 * The fields of a `create` this daemon does not know, in a fixed order. A daemon from before M4 ignores
 * `connectionId` (and `chipConnectionId`) and runs on its own server; one from before CONN-037 ignores
 * `permissionMode` and runs in Bypass; one from before POLISH-078 refuses `scratch` (no folder); one from before POLISH-113 ignores `chat`. Non-empty:
 * the client must not send the `create`.
 */
export function unsupportedCreateFields(
  daemon: DaemonFeatures,
  input: { connectionId?: string; chipConnectionId?: string; permissionMode?: string; scratch?: boolean; chat?: boolean },
): CreateField[] {
  const fields: CreateField[] = [];
  if (!daemon.connections) {
    if (input.connectionId !== undefined) fields.push("connectionId");
    if (input.chipConnectionId !== undefined) fields.push("chipConnectionId");
  }
  if (!daemon.permissionModes && input.permissionMode !== undefined) fields.push("permissionMode");
  if (!daemon.scratch && input.scratch === true) fields.push("scratch");
  if (!daemon.chat && input.chat === true) fields.push("chat");
  return fields;
}

/**
 * Whether a daemon of this protocol version sends `turnStats` (POLISH-083). An older one sends none: the GUI
 * shows no speed line.
 */
export function supportsTurnStats(protocol: ProtocolState | null): boolean {
  return (protocol?.daemon ?? 0) >= TURN_STATS_PROTOCOL;
}

/**
 * Whether a daemon of this protocol version changes the model of an open session (POLISH-085). An older one
 * answers `setModel` with `unknown_message_type`: the GUI's model menu of an open session only shows the model.
 */
export function supportsSetModel(protocol: ProtocolState | null): boolean {
  return (protocol?.daemon ?? 0) >= SET_MODEL_PROTOCOL;
}

/** The protocol version from which the daemon sends how full a session's context is (`SessionMeta.context`, `contextUsage`, PANEL-090). */
export const CONTEXT_USAGE_PROTOCOL = 7;

/**
 * Whether a daemon of this protocol version sends how full a session's context is (PANEL-090). An older one
 * sends none: the GUI shows no «Контекст» block.
 */
export function supportsContextUsage(protocol: ProtocolState | null): boolean {
  return (protocol?.daemon ?? 0) >= CONTEXT_USAGE_PROTOCOL;
}

/** The protocol version from which the daemon shows a session's changes (`changes`, `changes.*`, PANEL-093). */
export const CHANGES_PROTOCOL = 8;

/**
 * Whether a daemon of this protocol version shows a session's changes (PANEL-093). An older one answers
 * `changes` with `unknown_message_type`: the GUI shows no «Изменения» block or tab.
 */
export function supportsChanges(protocol: ProtocolState | null): boolean {
  return (protocol?.daemon ?? 0) >= CHANGES_PROTOCOL;
}

/** The protocol version from which the daemon's agent asks the user questions (`ask_user`, `questionReply`, CHAT-097). */
export const QUESTION_PROTOCOL = 9;

/**
 * Whether a daemon of this protocol version asks questions (CHAT-097). An older one never sends a
 * `questionRequest` and answers `questionReply` with `unknown_message_type`.
 */
export function supportsQuestions(protocol: ProtocolState | null): boolean {
  return (protocol?.daemon ?? 0) >= QUESTION_PROTOCOL;
}

/** The protocol version from which the daemon keeps the chapters of a session (`SessionMeta.chapters`, PANEL-092). */
export const CHAPTERS_PROTOCOL = 10;

/**
 * Whether a daemon of this protocol version keeps chapters (PANEL-092). An older one sends no `chapters` and its
 * model has no `chapter` tool: the client shows no «Главы» block.
 */
export function supportsChapters(protocol: ProtocolState | null): boolean {
  return (protocol?.daemon ?? 0) >= CHAPTERS_PROTOCOL;
}

/** The protocol version from which the daemon's agent keeps a plan (`update_plan`, `SessionMeta.plan`, CHAT-098). */
export const PLAN_PROTOCOL = 11;

/** Whether a daemon of this protocol version keeps the agent's plan (CHAT-098). An older one never sends it. */
export function supportsPlan(protocol: ProtocolState | null): boolean {
  return (protocol?.daemon ?? 0) >= PLAN_PROTOCOL;
}

/** The protocol version from which the daemon's agent proposes chips (`propose_chip`, `chipProposalReply`, CHAT-099). */
export const CHIP_PROPOSAL_PROTOCOL = 12;

/**
 * Whether a daemon of this protocol version proposes chips (CHAT-099). An older one sends no `chipProposals` and
 * answers `chipProposalReply` with `unknown_message_type`.
 */
export function supportsChipProposals(protocol: ProtocolState | null): boolean {
  return (protocol?.daemon ?? 0) >= CHIP_PROPOSAL_PROTOCOL;
}

/** The protocol version from which the daemon's agent ends a turn with a summary (`turn_summary`, CHAT-100). */
export const TURN_SUMMARY_PROTOCOL = 13;

/**
 * Whether a daemon of this protocol version gives the agent `turn_summary` (CHAT-100). An older one never sends a
 * tool result with `summary`, and its recap is always the last reply.
 */
export function supportsTurnSummary(protocol: ProtocolState | null): boolean {
  return (protocol?.daemon ?? 0) >= TURN_SUMMARY_PROTOCOL;
}

/** The protocol version from which the daemon tells which files a turn changed (`turnChanges`, CHAT-101). */
export const TURN_CHANGES_PROTOCOL = 14;

/**
 * Whether a daemon of this protocol version sends a turn's changed files (CHAT-101). An older one never sends
 * `turnChanges`: no block of the turn's changes.
 */
export function supportsTurnChanges(protocol: ProtocolState | null): boolean {
  return (protocol?.daemon ?? 0) >= TURN_CHANGES_PROTOCOL;
}

/** The protocol version from which the daemon has connectors (`connectors.*`, LINK-104). */
export const CONNECTORS_PROTOCOL = 15;

/**
 * Whether a daemon of this protocol version has connectors (LINK-104). An older one answers `connectors.*`
 * with `unknown_message_type`: the GUI shows no «Коннекторы» section.
 */
export function supportsConnectors(protocol: ProtocolState | null): boolean {
  return (protocol?.daemon ?? 0) >= CONNECTORS_PROTOCOL;
}

/** The protocol version from which the daemon cancels one login by its id (`mcp.cancelLogin`, LINK-106). */
export const CANCEL_LOGIN_PROTOCOL = 16;

/**
 * Whether a daemon of this protocol version cancels one login (LINK-106). An older one answers
 * `mcp.cancelLogin` with `unknown_message_type`: only the wait in the GUI ends, the browser page stays valid.
 */
export function supportsCancelLogin(protocol: ProtocolState | null): boolean {
  return (protocol?.daemon ?? 0) >= CANCEL_LOGIN_PROTOCOL;
}

/** The protocol version from which the daemon loads a model on a pick (`models.autoload`, `modelLoad`, CONN-120). */
export const MODEL_AUTOLOAD_PROTOCOL = 21;

/**
 * Whether a daemon of this protocol version loads a picked model on its own (CONN-120). An older one answers
 * `models.autoload` with `unknown_message_type`: the client does not send it.
 */
export function supportsModelAutoload(protocol: ProtocolState | null): boolean {
  return (protocol?.daemon ?? 0) >= MODEL_AUTOLOAD_PROTOCOL;
}

/** First protocol with the chat index: `memory.settings`, `memory.reindex` (MEM-129). */
export const MEMORY_SEARCH_PROTOCOL = 27;

/**
 * Whether a daemon of this protocol version has the memory settings and the chat index (MEM-129). An older one
 * answers `memory.settings` with `unknown_message_type`: the client does not send it.
 */
export function supportsMemorySearch(protocol: ProtocolState | null): boolean {
  return (protocol?.daemon ?? 0) >= MEMORY_SEARCH_PROTOCOL;
}

/** First protocol with `memory.file`: the memory files for the settings (MEM-130). */
export const MEMORY_FILE_PROTOCOL = 28;

/**
 * Whether a daemon of this protocol version reads and writes the memory files for the settings (MEM-130). An older
 * one answers `memory.file` with `unknown_message_type`: the client does not send it.
 */
export function supportsMemoryFiles(protocol: ProtocolState | null): boolean {
  return (protocol?.daemon ?? 0) >= MEMORY_FILE_PROTOCOL;
}

/** First protocol with the web tools and their settings (`web.settings`, `web.test`, WEB-135). */
export const WEB_PROTOCOL = 30;

/**
 * Whether a daemon of this protocol version has the web settings (WEB-135). An older one answers `web.settings` and
 * `web.test` with `unknown_message_type`: the client does not send them.
 */
export function supportsWeb(protocol: ProtocolState | null): boolean {
  return (protocol?.daemon ?? 0) >= WEB_PROTOCOL;
}

/** First protocol with tool groups on demand (`toolGroups.settings`, `SessionMeta.toolGroups`, TOOL-173). */
export const TOOL_GROUPS_PROTOCOL = 39;

/**
 * Whether a daemon of this protocol version has the tool group settings (TOOL-173). An older one answers
 * `toolGroups.settings` with `unknown_message_type`: the client does not send it.
 */
export function supportsToolGroups(protocol: ProtocolState | null): boolean {
  return (protocol?.daemon ?? 0) >= TOOL_GROUPS_PROTOCOL;
}

/** First protocol with session roles (`SessionMeta.role`, `setRole`, `init.roles`, `role` of `create`, ROLE-186). */
export const ROLES_PROTOCOL = 46;

/**
 * Whether a daemon of this protocol version has session roles (ROLE-186). An older one answers `setRole` with
 * `unknown_message_type` and ignores `role` of `create`: the client does not send them.
 */
export function supportsRoles(protocol: ProtocolState | null): boolean {
  return (protocol?.daemon ?? 0) >= ROLES_PROTOCOL;
}

/** The protocol version from which the agent can ask to switch roles (`roleSwitchRequest`, `roleSwitchReply`, ROLE-197). */
export const ROLE_SWITCH_PROTOCOL = 47;

/** Whether the daemon has the agent's `role_switch` (protocol 47): its request on the session and `roleSwitchReply`. */
export function supportsRoleSwitch(protocol: ProtocolState | null): boolean {
  return (protocol?.daemon ?? 0) >= ROLE_SWITCH_PROTOCOL;
}

/** The protocol version from which the daemon has the image tools (tool group `image_gen`, `ToolResultImage.name`, IMG-202). */
export const IMAGE_GEN_PROTOCOL = 49;

/** Whether a daemon of this protocol version knows tool group `image_gen` (IMG-202): an older one refuses the name. */
export function supportsImageGen(protocol: ProtocolState | null): boolean {
  return (protocol?.daemon ?? 0) >= IMAGE_GEN_PROTOCOL;
}

/** First protocol with the image servers in the settings (`imageGen.settings`, `imageServers.*`, IMG-203). */
export const IMAGE_SERVERS_PROTOCOL = 50;

/**
 * Whether a daemon of this protocol version has the image servers of the settings (IMG-203). An older one answers
 * `imageGen.settings` and `imageServers.*` with `unknown_message_type`: the client does not send them.
 */
export function supportsImageServers(protocol: ProtocolState | null): boolean {
  return (protocol?.daemon ?? 0) >= IMAGE_SERVERS_PROTOCOL;
}

/** First protocol with background subagents (`SessionMeta.subagents`, `PermissionRequest.subagent`, CHIP-217). */
export const SUBAGENTS_PROTOCOL = 52;

/**
 * Whether a daemon of this protocol version runs background subagents (CHIP-217): sessions carry `subagents`, and a
 * subagent's permission card shows in its session with `subagent`. An older one sends neither.
 */
export function supportsSubagents(protocol: ProtocolState | null): boolean {
  return (protocol?.daemon ?? 0) >= SUBAGENTS_PROTOCOL;
}

/** The protocol version from which the daemon has the agent's canvas tools (tool group `canvas`, `canvasShow`, CNV-171). */
export const CANVAS_TOOLS_PROTOCOL = 40;

/** Whether a daemon of this protocol version knows tool group `canvas` (CNV-171): an older one refuses the name. */
export function supportsCanvasTools(protocol: ProtocolState | null): boolean {
  return (protocol?.daemon ?? 0) >= CANVAS_TOOLS_PROTOCOL;
}

/** The protocol version from which the daemon re-checks the model servers when the menu opens (`servers.recheck`, CONN-134). */
export const SERVER_RECHECK_PROTOCOL = 29;

/**
 * Whether a daemon of this protocol version takes `servers.recheck` (CONN-134). An older one would answer
 * `unknown_message_type`: the client does not send it.
 */
export function supportsServerRecheck(protocol: ProtocolState | null): boolean {
  return (protocol?.daemon ?? 0) >= SERVER_RECHECK_PROTOCOL;
}

/** The protocol version from which the daemon has the browser tools (`browser.host`, `browserAction`, BRW-157). */
export const BROWSER_PROTOCOL = 37;

/** Whether a daemon of this protocol version sends browser actions to a window that says `browser.host` (BRW-157). */
export function supportsBrowser(protocol: ProtocolState | null): boolean {
  return (protocol?.daemon ?? 0) >= BROWSER_PROTOCOL;
}

/** The protocol version from which the daemon keeps canvas files (`canvas.*`, `canvasChanged`, CNV-169). */
export const CANVAS_PROTOCOL = 38;

/** Whether a daemon of this protocol version has canvases (CNV-169): an older one has no «Холст». */
export function supportsCanvas(protocol: ProtocolState | null): boolean {
  return (protocol?.daemon ?? 0) >= CANVAS_PROTOCOL;
}

/** The protocol version from which the daemon takes images with a user message (`images` of `prompt`, `create`; POLISH-176). */
export const IMAGES_PROTOCOL = 42;

/** Whether a daemon of this protocol version takes images with a message (POLISH-176): an older one would drop them. */
export function supportsImages(protocol: ProtocolState | null): boolean {
  return (protocol?.daemon ?? 0) >= IMAGES_PROTOCOL;
}

/** First protocol with global MCP servers limited to projects (`projects` of `McpServerInput`, MCP-181). */
export const MCP_PROJECTS_PROTOCOL = 44;

/**
 * Whether a daemon of this protocol version limits a global MCP server to projects (MCP-181): an older one ignores
 * `projects` of `mcp.add` / `mcp.update`, so the server would be global.
 */
export function supportsMcpProjects(protocol: ProtocolState | null): boolean {
  return (protocol?.daemon ?? 0) >= MCP_PROJECTS_PROTOCOL;
}

/** First protocol whose stop keeps the user's prompts waiting for the next turn in the transcript (REL-228). */
export const KEPT_STOP_PROMPTS_PROTOCOL = 54;

/**
 * Whether a stop on a daemon of this protocol version keeps the prompts that waited for the next turn (REL-228): an
 * older one drops them with no word of it on a stop before an earlier one settled, so a client takes its own copies out.
 */
export function supportsKeptStopPrompts(protocol: ProtocolState | null): boolean {
  return (protocol?.daemon ?? 0) >= KEPT_STOP_PROMPTS_PROTOCOL;
}

/** First protocol with the settings MCP servers as one JSON text (`mcp.json`, `mcp.saveJson`, MCP-182). */
export const MCP_JSON_PROTOCOL = 45;

/** Whether a daemon of this protocol version reads and saves the MCP servers as JSON (MCP-182). */
export function supportsMcpJson(protocol: ProtocolState | null): boolean {
  return (protocol?.daemon ?? 0) >= MCP_JSON_PROTOCOL;
}

/** First protocol whose `create` takes a deadline (`startWithinMs`, REL-240) and whose daemon answers `drain`. */
export const DRAIN_PROTOCOL = 56;

/**
 * Whether a daemon of this protocol version starts no turn for a `create` that outlived `startWithinMs` (REL-240). An
 * older one ignores the field: a create finished after the CLI gave up would still start its turn.
 */
export function supportsCreateDeadline(protocol: ProtocolState | null): boolean {
  return (protocol?.daemon ?? 0) >= DRAIN_PROTOCOL;
}

/**
 * Whether a daemon of this protocol version confirms in one step that it is idle and stops taking work (`drain`,
 * REL-240). An older one answers `unknown_message_type`.
 */
export function supportsDrain(protocol: ProtocolState | null): boolean {
  return (protocol?.daemon ?? 0) >= DRAIN_PROTOCOL;
}

/** First protocol whose `create` takes `review` (REL-241): the session gets only its read-only review tools. */
export const REVIEW_TOOLS_PROTOCOL = 57;

/**
 * Whether a daemon of this protocol version limits a `review` session to its read-only tools (REL-241). An older one
 * ignores the field: the review would have every tool of its role, `memory_write` among them.
 */
export function supportsReviewTools(protocol: ProtocolState | null): boolean {
  return (protocol?.daemon ?? 0) >= REVIEW_TOOLS_PROTOCOL;
}

/**
 * Whether a daemon of this protocol version answers a `resume` with `reqId` by `resumed` (REL-241, codex round 1): the client
 * knows its own resume was taken, not another client's.
 */
export function supportsResumeAck(protocol: ProtocolState | null): boolean {
  return (protocol?.daemon ?? 0) >= REVIEW_TOOLS_PROTOCOL;
}

/** Whether the daemon answers a resume that a stop dropped before it began (protocol 60, REL-242). */
export function supportsResumeDropped(protocol: ProtocolState | null): boolean {
  return (protocol?.daemon ?? 0) >= 60;
}

/** First protocol that takes back a waiting message (`waiting.remove`, `ChatMessage.waitingId`, POLISH-244). */
export const WAITING_REMOVE_PROTOCOL = 59;

/**
 * Whether a daemon of this protocol version takes back a waiting message (POLISH-244). An older one sends no
 * `waitingId` and answers `waiting.remove` with `unknown_message_type`.
 */
export function supportsWaitingRemove(protocol: ProtocolState | null): boolean {
  return (protocol?.daemon ?? 0) >= WAITING_REMOVE_PROTOCOL;
}

/** First protocol that looks for model servers on the local network and takes a private address for a local server (CONN-252). */
export const LAN_PROTOCOL = 61;

/**
 * Whether a daemon of this protocol version knows `discovery.lan` and gives an OpenAI-compatible server at a private
 * address the kind `local` by itself (CONN-252). An older one answers `unknown_message_type` and makes it a cloud one.
 */
export function supportsLan(protocol: ProtocolState | null): boolean {
  return (protocol?.daemon ?? 0) >= LAN_PROTOCOL;
}

/** First protocol whose daemon keeps `direct` of a global MCP server (MCP-183). */
export const MCP_DIRECT_PROTOCOL = 62;

/**
 * Whether a daemon of this protocol version keeps `direct` of an MCP server (MCP-183). An older one drops the field
 * without a word: the server would be saved without it.
 */
export function supportsMcpDirect(protocol: ProtocolState | null): boolean {
  return (protocol?.daemon ?? 0) >= MCP_DIRECT_PROTOCOL;
}

/** First protocol whose daemon turns MCP servers off for one session (MCP-184): `create.mcpOff`, `setMcpOff`. */
export const SESSION_MCP_PROTOCOL = 63;

/** Whether a daemon of this protocol version turns MCP servers off for one session (MCP-184). An older one ignores `mcpOff`. */
export function supportsSessionMcp(protocol: ProtocolState | null): boolean {
  return (protocol?.daemon ?? 0) >= SESSION_MCP_PROTOCOL;
}

/** First protocol whose daemon keeps a compaction threshold of one session: `setCompactAt`. */
export const COMPACT_AT_PROTOCOL = 64;

/** Whether a daemon of this protocol version takes `setCompactAt`. An older one answers `unknown_message_type`. */
export function supportsCompactAt(protocol: ProtocolState | null): boolean {
  return (protocol?.daemon ?? 0) >= COMPACT_AT_PROTOCOL;
}
