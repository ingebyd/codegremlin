// From the client's transcript state to the list of things the transcript draws (DESIGN-SPEC 5.1,
// 5.5 element 06, 5.6). Pure functions: the view and the stand fixtures use the same items.
import type { ReactNode } from "react";
import {
  toolCallKeys,
  type ChatMessage,
  type NestedCallState,
  type ClientError,
  type CompactionInfo,
  type CompactionFallback,
  type CompactionMethodId,
  type CompactionTrigger,
  type MessageOrigin,
  type MessageSource,
  type ModelLoadState,
  type PermissionRequest,
  type PlanStep,
  type QuestionAnswer,
  type QuestionAnsweredBy,
  type SessionMeta,
  type SessionModelRef,
  type RoleChangeReason,
  type RoleId,
  type RoleSwitchRequest,
  type StopInfo,
  type ToolCallProgress,
  type ToolCallState,
  type ToolResultImage,
  type ToolResultTruncation,
  type TranscriptState,
  type TurnStats,
  type LengthCut,
  type TurnSummary,
  type TurnChanges,
  type ChatHit,
  type MemoryWrite,
  type WebFetchResult,
  type WebSearchResult,
  type BrowserCallInfo,
  type UserImage,
} from "@code-gremlin/client";
import type { SentMessage } from "@/features/composer/sent";

export type ToolStatus = "running" | "done" | "error";

/** One tool call row: what the row and its expanded part show. */
export interface ToolCallView {
  name: string;
  /** The argument the row shows after the name: the command, the path. */
  subject: string;
  status: ToolStatus;
  /** Arguments the row does not show in full, for the expanded part (write content, edit texts). */
  details: readonly ToolDetail[];
  /** The whole argument behind `subject`: the expanded part shows it when the row cuts the subject. */
  subjectArg: ToolDetail;
  /** Tool output, once finished. Absent when the call never finished. */
  output?: string;
  /** Exit code of a failed bash command, when the output names it. */
  exitCode?: number;
  /**
   * The user stopped the chip while the call ran (DESIGN-SPEC 5.2, screen 18): «прерван» with the
   * stopped square instead of the red cross.
   */
  interrupted?: boolean;
  /** An MCP tool: its server and the tool's own name from the daemon (MCP-055), shown instead of the name. */
  mcp?: McpRef;
  /** `mcp_search`: how many tools matched, from its result. */
  found?: number;
  /** Images of the result (MCP-055); one without `data` is named only. */
  images?: readonly ToolResultImage[];
  /** The model got the result cut (COMPACT-063); `output` is still the whole result. */
  truncated?: ToolResultTruncation;
  /** `dev_server start` that answered (BRW-158): the server's address, which the row opens in «Браузер». */
  devServerUrl?: string;
  /** With `devServerUrl`: the server's id in its session (`dev-1`). */
  devServerId?: string;
}

/** Server and tool of an MCP call. */
export interface McpRef {
  server: string;
  tool: string;
}

/** Tool names of Code Mode (MCP-050, packages/daemon/src/tools/script.ts and mcp/codemode.ts). */
export const SCRIPT = "script";
export const MCP_SEARCH = "mcp_search";
export const MCP_DESCRIBE = "mcp_describe";

/** A call a `script` made (MCP-050): one line of the script block. */
export interface NestedCallView {
  id: string;
  name: string;
  mcp?: McpRef;
  /** The arguments on one line. */
  subject: string;
  /** The arguments as JSON text (the expanded part indents them when they are whole JSON). */
  args: string;
  status: ToolStatus;
  /** First line of the error of a failed call. */
  error?: string;
  /** What the call gave the script, cut by the daemon (MCP-055). */
  result?: string;
  /** Size of the whole result when `result` is cut or left out. */
  resultBytes?: number;
}

/** A chip a `start_task` call launched (a row of the chips table, DESIGN-SPEC 5.2). */
export interface ChipLaunch {
  /** Key of the `start_task` call. */
  key: string;
  /** The chip's session id, from the call's result; absent while the call runs. */
  id?: string;
  /** Title from the call's arguments (the row's fallback until the session is known). */
  title: string;
}

export interface ToolDetail {
  /** Argument name as the tool calls it (`content`, `old`, `new`, `command`). */
  name: string;
  text: string;
}

/** What an HTML file card says was done (DES-144, DES-150): created, edited, overwritten, or saved (not known which). */
export type HtmlFileOp = "write" | "edit" | "overwrite" | "save";

export type TranscriptItem =
  /** `images` (POLISH-176): the user's pictures with the message, absent when none. */
  | { kind: "user"; key: string; text: string; images?: readonly UserImage[] }
  /** Reasoning of a reply. `live` while it is being streamed. */
  | { kind: "thinking"; key: string; text: string; live: boolean }
  /** Markdown text of a reply. `live`: the reply is being streamed, the caret ends it. */
  | { kind: "text"; key: string; text: string; live: boolean }
  /** `summary`: result text from elsewhere instead of the derived one (the stand's design text). */
  | { kind: "tool"; key: string; call: ToolCallView; summary?: string }
  /**
   * A `script` call (Code Mode, MCP-052): its code and the calls it made, in one block. `permission`: the
   * pending request of one of its calls, drawn in the block under that call.
   */
  | { kind: "script"; key: string; call: ToolCallView; code: string; calls: readonly NestedCallView[]; permission?: PermissionRequest }
  /** The reply failed: the turn error block. */
  | { kind: "turnError"; key: string; error: ClientError }
  /** The daemon refused to open the session (`open` failed with this error). */
  | { kind: "openError"; key: string; error: ClientError }
  /** The user stopped the reply. */
  | { kind: "stopped"; key: string }
  /** Under a finished turn's last reply (POLISH-083): «4,2 с · 38 т/с». */
  | { kind: "turnStats"; key: string; stats: TurnStats }
  /**
   * Under a reply the model ended at the reply length limit (POLISH-243): «Ответ упёрся в лимит длины (N токенов)»,
   * the model's settings and, on the transcript's last reply, «Продолжить».
   */
  | { kind: "lengthCut"; key: string; cut: LengthCut }
  /** At the end of a turn that changed files (CHAT-101, DESIGN-SPEC 5.5 element 05): which ones, with +/-. */
  | { kind: "turnChanges"; key: string; changes: TurnChanges }
  /** «Запустил N чипов» and the table of the chips (DESIGN-SPEC 5.2): consecutive `start_task` calls. */
  | { kind: "chips"; key: string; chips: readonly ChipLaunch[] }
  /**
   * In a chip, a message its parent wrote (`origin: parent`): the brief («Задание от «родитель»»,
   * `first`) or a later `message_task`. `at` is the message time.
   */
  | { kind: "brief"; key: string; text: string; parentId: string; at: number; first: boolean; source?: MessageSource }
  /**
   * In a parent, one of its chips ended a turn (`origin: taskReport`). `source` (protocol 22, TALK-120): the
   * message names the session it came from; older messages have none and show as before.
   */
  | { kind: "taskReport"; key: string; report: Extract<MessageOrigin, { kind: "taskReport" }>; at: number; source?: MessageSource }
  /**
   * In a parent, one of its chips asks it a question and waits (`origin: taskQuestion`, protocol 23, TALK-121):
   * «Чип спрашивает: …» with the chip's source. Like a report, it starts a turn of the parent.
   */
  | { kind: "taskQuestion"; key: string; question: Extract<MessageOrigin, { kind: "taskQuestion" }>; at: number; source?: MessageSource }
  /**
   * In a parent, a progress note of one of its chips (`origin: taskNote`, protocol 24, TALK-122): «Чип сообщает: …»
   * with the chip's source. It woke nobody: it came with the parent's next message.
   */
  | { kind: "taskNote"; key: string; note: Extract<MessageOrigin, { kind: "taskNote" }>; at: number; source?: MessageSource }
  /** The session was continued with `resume` (`origin: resume`). */
  | { kind: "resumed"; key: string; at: number }
  /**
   * A stopped chip (DESIGN-SPEC 5.2, screen 18): «остановлен вами · время · родитель уведомлён» when the
   * user stopped it, else by `stop.reason` (CHIP-030); without `stop` who stopped it is not known.
   */
  | { kind: "chipStopped"; key: string; at: number; stop?: StopInfo }
  /** End of a chip's running turn: «Итог хода уйдёт в «родитель»» (screen 17). */
  | { kind: "parentNote"; key: string; parentId: string }
  /** The session waits for the user's answer to this request (DESIGN-SPEC 5.3, CONN-038). */
  | { kind: "permission"; key: string; request: PermissionRequest }
  /** The session waits for the user's answer to the agent's role switch (ROLE-198): «Агент предлагает стать …». */
  | { kind: "roleSwitch"; key: string; request: RoleSwitchRequest }
  /**
   * An `ask_user` call (CHAT-097, DESIGN-SPEC 5.4): the question card. `answer` once answered; `requestId` while
   * the session waits for this window's answer (`withQuestion`).
   */
  | {
      kind: "question";
      key: string;
      callId: string;
      status: ToolStatus;
      question: string;
      options: readonly string[];
      recommended?: number;
      answer?: QuestionAnswer;
      requestId?: string;
      /** `parent` (TALK-121): a chip's `ask_parent`; `answeredBy` once answered (from protocol 23). */
      to?: "parent";
      answeredBy?: QuestionAnsweredBy;
    }
  /**
   * An `update_plan` call that did not fail (CHAT-098): no row of its own. `withPlans` takes it out and puts the
   * turn's plan card at the turn's end. `steps`: the plan it set, once its result is in.
   */
  | { kind: "planUpdate"; key: string; callId: string; steps?: readonly PlanStep[] }
  /**
   * A `propose_chip` call that did not fail (CHAT-099, DESIGN-SPEC 5.5 element 04): the proposal card. `title` and
   * `brief` from the call's arguments; `proposalId` once its result is in (the card then reads the proposal's status
   * from `SessionMeta.chipProposals`).
   */
  | { kind: "chipProposal"; key: string; callId: string; title: string; brief: string; proposalId?: string }
  /**
   * A `turn_summary` call that did not fail (CHAT-100): no row of its own. `withSummaries` takes it out and puts the
   * turn's summary block at the turn's end. `summary`: the summary as the daemon checked it, once its result is in.
   */
  | { kind: "summaryCall"; key: string; callId: string; summary?: TurnSummary }
  /**
   * The summary of a turn (CHAT-100, DESIGN-SPEC 5.5 element 02), at its end: what changed, what was not verified,
   * and the decision's buttons. `answer`: the text of the user's message that started the next turn (the buttons are
   * inactive then, the one it matches marked); `open`: the decision can still be answered (the last turn, no
   * message after it).
   * `call`: the key of the `turn_summary` call it shows (a turn may call it again: another question, POLISH-221).
   */
  | { kind: "turnSummary"; key: string; call: string; summary: TurnSummary; answer?: string; open: boolean }
  /**
   * The plan of a turn (CHAT-098, DESIGN-SPEC 5.5 element 01), under its last reply. `live`: the turn is under way,
   * the whole card; else the collapsed line «План: N из M» that opens the card.
   */
  | { kind: "plan"; key: string; steps: readonly PlanStep[]; live: boolean }
  /**
   * A `memory_write` call that saved (MEM-130): the quiet line «Запомнил: …»; a click opens «Память» of the settings.
   * A running or failed call stays a tool row.
   */
  | { kind: "memoryNote"; key: string; callId: string; memory: MemoryWrite }
  /**
   * A `chats_search` call with its result (`hits`, maybe none) or a `chat_read` call that read a chat (`read`)
   * (MEM-130): the pieces found with their dates and chats' titles, compact; a click opens that chat.
   */
  | { kind: "chatFinds"; key: string; callId: string; query?: string; hits?: readonly ChatHit[]; read?: { chatId: string; title: string } }
  /**
   * A `web_search` call with its results (WEB-136): the compact line «Искал «…»: N результатов» that opens the list
   * with domains; a click on a result opens it in the browser. A running or failed call stays a tool row.
   */
  | { kind: "webSearch"; key: string; callId: string; search: WebSearchResult }
  /** A `web_fetch` call that read a page (WEB-136): domain, title, size, «обрезано»; a click opens the URL in the browser. */
  | { kind: "webFetch"; key: string; callId: string; fetch: WebFetchResult }
  /**
   * A `browser_*` call that did its action (BRW-157): what it did, the page's host and title; a click opens the
   * «Браузер» tab. `target`: what the call named (a ref, the keys, the query), from its arguments. A running or failed
   * call, and a screenshot (its picture is in the row), stay tool rows.
   */
  | { kind: "browserCall"; key: string; callId: string; browser: BrowserCallInfo; target?: string }
  /**
   * A `write` or `edit` of a `.html` file that did not fail (DES-144): the compact card (file name, size, the linter's
   * finding count when the result carries one); a click opens «Просмотр» in the right panel. `bytes`: the size a
   * `write` wrote (an `edit` has none: the card asks main). A running or failed call stays a tool row.
   */
  | { kind: "htmlFile"; key: string; callId: string; op: HtmlFileOp; path: string; bytes?: number; lint?: number }
  /** The context was compacted here (M6, COMPACT-059): the strip «Контекст сжат: было N, стало M, способ». */
  | { kind: "compaction"; key: string; info: CompactionInfo }
  /** The session's model changed here (POLISH-085): the thin bar «Модель: A → B». */
  | { kind: "modelChange"; key: string; from: SessionModelRef; to: SessionModelRef; at: number }
  /** The session's role changed here (ROLE-187): the thin bar «Роль: <name>». */
  | { kind: "roleChange"; key: string; from: RoleId; to: RoleId; reason: RoleChangeReason; agentReason?: string; at: number }
  /** A compaction of the session's context is under way (`SessionMeta.compacting`). */
  | { kind: "compacting"; key: string; trigger: CompactionTrigger; method: CompactionMethodId; startedAt: number; queued?: boolean }
  /** The last compaction of the session failed (or the `compact` command did), until the next one starts. */
  | { kind: "compactionFailed"; key: string; failure: CompactionFailureView }
  /** Something another feature draws in the column (the stand puts later tasks' blocks here). */
  | { kind: "custom"; key: string; node: ReactNode }
  /** A removal of a waiting message the daemon refused (POLISH-244): a short line at the end for a few seconds. */
  | { kind: "waitingRemoveNotice"; key: string; code: "taken" | "failed" | "unsaved" }
  /**
   * A message the model has not read yet (POLISH-121): after everything else, muted, with «the model sees it
   * after the current reply». `item` is the message as it shows once read (a user message, a brief, a chip's report,
   * question or note), with its `source` (TALK-120).
   */
  | {
      kind: "waiting";
      key: string;
      item: Extract<TranscriptItem, { kind: "user" | "brief" | "taskReport" | "taskQuestion" | "taskNote" }>;
      /** The user's own message the daemon lets them take back (POLISH-244, `ChatMessage.waitingId`): its «×». */
      remove?: { sessionId: string; waitingId: string };
    }
  /**
   * The session's model is loading (or its load failed) while the turn waits for the reply (CONN-140): «Загрузка
   * модели… 12 с» in place of the reply's caret. `since`: when the load started (the daemon's, else first seen).
   */
  | { kind: "modelLoad"; key: string; modelId: string; status: "loading" | "failed"; since: number; error?: ModelLoadState["error"] }
  /**
   * The tool call the streamed reply is writing (POLISH-175): «Пишет diagram.html… 4,2 КБ» where its card will be.
   * The reply's message replaces it with the card.
   */
  | { kind: "toolProgress"; key: string; call: ToolCallProgress };

/**
 * A failed compaction as the transcript shows it: from the daemon's `compactionEnd` (the client's
 * `compaction.failed`, trigger and method known) or from a refused `compact` command (neither known).
 */
export interface CompactionFailureView {
  trigger?: CompactionTrigger;
  method?: CompactionMethodId;
  error: ClientError;
  /** It started as Jev and the summary failed too: why Jev was not used (COMPACT-062). */
  fallback?: CompactionFallback;
  /** Only the fallback's reason is shown: the step's results were cut after «nothing to compact» (POLISH-070). */
  onlyFallback?: boolean;
  /** When the window heard of it (`Date.now()`): the line goes after the messages written before it. */
  at: number;
}

export interface ItemOptions {
  /** The transcript is a chip's (`parentId` set): a stopped reply ends with the chip's divider. */
  chip?: boolean;
  /** The session's last failed compaction: a line after the messages written before it. */
  compactionFailure?: CompactionFailureView;
  /**
   * The `role_switch` call waiting for the user's answer (ROLE-199, `SessionMeta.roleSwitchRequest.toolCallId`): the
   * later calls of its reply that have not run yet are left out here, before they become chips or proposal cards; the
   * daemon runs them only after the answer (`withRoleSwitch` puts the card in place of the call itself).
   */
  roleSwitchCall?: string;
  /**
   * The transcript is a chat's (POLISH-222): its `write` / `edit` of a `.html` file anywhere on the disk is a tool row,
   * not an HTML card (the preview opens only the chat's own drawings).
   */
  chat?: boolean;
}

/** Items of a transcript, in order. Tool results are folded into their calls. */
export function transcriptItems(t: Pick<TranscriptState, "messages" | "streaming" | "toolCalls">, options: ItemOptions = {}): TranscriptItem[] {
  const items: TranscriptItem[] = [];
  let briefs = 0;
  const failure = options.compactionFailure;
  let failurePlaced = !failure;
  const placeFailure = () => {
    if (failurePlaced || !failure) return;
    failurePlaced = true;
    items.push({ kind: "compactionFailed", key: "compaction-failed", failure });
  };
  const asking = options.roleSwitchCall === undefined ? null : roleSwitchCallAt(t, options.roleSwitchCall);
  t.messages.forEach((m, i) => {
    if (!failurePlaced && failure && m.timestamp > failure.at) placeFailure();
    if (m.role === "compaction") items.push({ kind: "compaction", key: `m${i}`, info: m.compaction });
    else if (m.role === "modelChange") items.push({ kind: "modelChange", key: `m${i}`, from: m.from, to: m.to, at: m.timestamp });
    else if (m.role === "roleChange") items.push({ kind: "roleChange", key: `m${i}`, from: m.from, to: m.to, reason: m.reason, ...(m.reason === "agent" && m.agentReason ? { agentReason: m.agentReason } : {}), at: m.timestamp });
    else if (m.role === "user") {
      const origin = m.origin;
      const source = m.source ? { source: m.source } : {};
      if (origin?.kind === "parent") items.push({ kind: "brief", key: `m${i}`, text: m.text, parentId: origin.parentId, at: m.timestamp, first: briefs++ === 0, ...source });
      else if (origin?.kind === "taskReport") items.push({ kind: "taskReport", key: `m${i}`, report: origin, at: m.timestamp, ...source });
      else if (origin?.kind === "taskQuestion") items.push({ kind: "taskQuestion", key: `m${i}`, question: origin, at: m.timestamp, ...source });
      else if (origin?.kind === "taskNote") items.push({ kind: "taskNote", key: `m${i}`, note: origin, at: m.timestamp, ...source });
      else if (origin?.kind === "resume") items.push({ kind: "resumed", key: `m${i}`, at: m.timestamp });
      else items.push({ kind: "user", key: `m${i}`, text: m.text, ...(m.images?.length ? { images: m.images } : {}) });
    } else if (m.role === "assistant") pushAssistant(items, m, i, t.toolCalls, options, asking?.message === i ? asking.at : -1);
    // toolResult: shown in its call. notice: the daemon produces none in M2, and there is no text
    // for unknown codes; GUI tasks that add notices add their items here.
  });
  placeFailure();
  return [...groupChips(options.chip ? markInterrupted(items) : items, t.toolCalls), ...streamingItems(t.messages.length, t.streaming)];
}

/**
 * In a stopped chip's turn, the calls the stop cut off are «прерван», not failed. The stop lands on
 * the reply after the cut call's result (the daemon answers the call with the abort, then the next
 * reply ends with `aborted`), so every call of the turn before the divider is looked at.
 */
function markInterrupted(items: TranscriptItem[]): TranscriptItem[] {
  const out = [...items];
  let turnStart = 0;
  out.forEach((item, i) => {
    if (item.kind === "user" || item.kind === "brief" || item.kind === "resumed" || item.kind === "taskReport" || item.kind === "taskQuestion" || item.kind === "taskNote") turnStart = i + 1;
    if (item.kind !== "chipStopped") return;
    for (let j = turnStart; j < i; j++) {
      const it = out[j]!;
      if ((it.kind === "tool" || it.kind === "script") && it.call.status === "error" && cutByStop(it.call.output)) out[j] = { ...it, call: { ...it.call, interrupted: true } };
    }
  });
  return out;
}

/** Finished messages only: they change when a message or a call changes, not with every delta. */
export function historyItems(t: Pick<TranscriptState, "messages" | "toolCalls">, options: ItemOptions = {}): TranscriptItem[] {
  return transcriptItems({ ...t, streaming: null }, options);
}

/** Tool name of the parent's chip launcher (packages/daemon/src/tools/tasks.ts). */
export const START_TASK = "start_task";

/**
 * Consecutive `start_task` calls that did not fail become one chips table, in the place of the
 * first. A failed call stays a tool row: its error explains why no chip started.
 */
function groupChips(items: TranscriptItem[], toolCalls: TranscriptState["toolCalls"]): TranscriptItem[] {
  const out: TranscriptItem[] = [];
  for (const item of items) {
    const launch = item.kind === "tool" && item.call.name === START_TASK && item.call.status !== "error" ? chipLaunch(item.key, toolCalls[item.key]) : null;
    if (!launch) {
      out.push(item);
      continue;
    }
    const last = out.at(-1);
    if (last?.kind === "chips") out[out.length - 1] = { ...last, chips: [...last.chips, launch] };
    else out.push({ kind: "chips", key: `chips-${item.key}`, chips: [launch] });
  }
  return out;
}

/**
 * The chip of a `start_task` call: the id from its result («Started task "T" (id X) on …», the
 * daemon's text in tools/tasks.ts; the wire has no structured details), the title from its arguments.
 */
export function chipLaunch(key: string, call: Pick<ToolCallState, "args" | "result"> | undefined): ChipLaunch {
  const args = call && isRecord(call.args) ? call.args : {};
  const launch: ChipLaunch = { key, title: typeof args.title === "string" ? args.title : "" };
  // The title may hold «(id …)» itself: the daemon's id is the last one before « on ».
  const id = call?.result ? [...call.result.matchAll(/\(id ([^)\s]+)\) on /g)].at(-1)?.[1] : undefined;
  if (id) launch.id = id;
  return launch;
}

/**
 * The stop cut the call off: it never got a result, or the tool reported the abort (the daemon's
 * texts: bash «…Command aborted», other tools «Aborted: the session was stopped»).
 */
function cutByStop(output: string | undefined): boolean {
  if (output === undefined) return true;
  // A script's stopped run (packages/daemon/src/tools/script.ts: `Script failed (aborted): …`).
  return /(^|\n)Command aborted$/.test(output) || output.startsWith("Aborted: the session was stopped") || output.startsWith("Script failed (aborted)");
}

/** A compaction under way ends the items (after the streamed reply, before a permission card). */
export function withCompacting(items: TranscriptItem[], session: Pick<SessionMeta, "compacting"> | undefined): TranscriptItem[] {
  const c = session?.compacting;
  if (!c) return items;
  return [...items, { kind: "compacting", key: "compacting", trigger: c.trigger, method: c.method, startedAt: c.startedAt, ...(c.queued ? { queued: true } : {}) }];
}

/** The chip's turn under way ends with «Итог хода уйдёт в «родитель»» (screen 17). */
export function withParentNote(items: TranscriptItem[], session: Pick<SessionMeta, "parentId" | "status"> | undefined): TranscriptItem[] {
  if (!session?.parentId || !BUSY.includes(session.status)) return items;
  return [...items, { kind: "parentNote", key: "parent-note", parentId: session.parentId }];
}

const BUSY: readonly SessionMeta["status"][] = ["queued", "running", "waiting"];

/**
 * The pending permission request ends the turn's items (screen 1: under the streamed text), before the
 * chip's «Итог хода уйдёт в «родитель»». Keyed by its id: a new request of the same call is a new card.
 * The card stands for its call: the call's own row (running, «идёт») is left out until it is answered.
 */
export function withPermission(items: TranscriptItem[], session: Pick<SessionMeta, "status" | "permissionRequest"> | undefined): TranscriptItem[] {
  const request = session?.status === "waiting" ? session.permissionRequest : undefined;
  if (!request) return items;
  // A subagent's call (CHIP-217) is in its own history, not this one (REL-220): its card ends the items by itself, and
  // no call of the session with the same id is hidden or given the card.
  if (request.subagent) return [...items, { kind: "permission", key: `permission-${request.id}`, request }];
  // A call of a script: the card goes into the script's block, in the place of the call's row.
  if (request.parentToolCallId !== undefined) {
    const i = runningCall(items, "script", request.parentToolCallId);
    const it = items[i];
    if (it?.kind === "script") return items.map((x, j) => (j === i ? { ...it, permission: request } : x));
  }
  const call = runningCall(items, "tool", request.toolCallId);
  const rest = call === -1 ? items : [...items.slice(0, call), ...items.slice(call + 1)];
  return [...rest, { kind: "permission", key: `permission-${request.id}`, request }];
}

/**
 * The pending role switch request of the agent (ROLE-198) ends the turn's items like a permission card: the card stands
 * for its `role_switch` call, whose running row is left out until it is answered, with the later calls of its reply.
 * Keyed by its id.
 */
export function withRoleSwitch(items: TranscriptItem[], session: Pick<SessionMeta, "status" | "roleSwitchRequest"> | undefined): TranscriptItem[] {
  const request = session?.status === "waiting" ? session.roleSwitchRequest : undefined;
  if (!request) return items;
  // An ask from the user's words before the turn (ROLE-204) has no call: the card ends the items.
  const call = request.source === "words" ? -1 : runningCall(items, "tool", request.toolCallId);
  if (call === -1) return [...items, { kind: "roleSwitch", key: `role-switch-${request.id}`, request }];
  // The reply's later calls are «running» to the client before the daemon runs them, which it does only after the
  // answer: they wait with the card, or the steps would say the agent already works on them (codex round 1).
  const reply = /^\d+/.exec(items[call]!.key)?.[0];
  const later = (it: TranscriptItem) =>
    (((it.kind === "tool" || it.kind === "script") && it.call.status === "running") || (it.kind === "question" && it.status === "running")) &&
    /^\d+/.exec(it.key)?.[0] === reply;
  const rest = [...items.slice(0, call), ...items.slice(call + 1).filter((it) => !later(it))];
  return [...rest, { kind: "roleSwitch", key: `role-switch-${request.id}`, request }];
}

/** Tool name of the agent's role switch (packages/daemon/src/tools/role-switch.ts, ROLE-197). */
export const ROLE_SWITCH = "role_switch";

/**
 * The reply and place of the running `role_switch` call `id` (ROLE-199): the last reply that has it, so an id a model
 * used again in an older reply (or the blank id some servers send) does not hide that reply's calls.
 */
function roleSwitchCallAt(t: Pick<TranscriptState, "messages" | "toolCalls">, id: string): { message: number; at: number } | null {
  for (let i = t.messages.length - 1; i >= 0; i--) {
    const m = t.messages[i]!;
    if (m.role !== "assistant") continue;
    const keys = toolCallKeys(i, m.toolCalls);
    const at = m.toolCalls.findIndex((c, j) => c.id === id && c.name === ROLE_SWITCH && t.toolCalls[keys[j]!]?.status === "running");
    if (at !== -1) return { message: i, at };
  }
  return null;
}

/** Tool name of the chapter tool (packages/daemon/src/tools/chapter.ts, PANEL-092): its calls have no item. */
export const CHAPTER = "chapter";

/** Tool name of the question tool (packages/daemon/src/tools/ask.ts). */
export const ASK_USER = "ask_user";

/** Tool name of a chip's question to its parent (packages/daemon/src/tools/ask-parent.ts, TALK-121). */
export const ASK_PARENT = "ask_parent";

/** Tool name of the plan tool (packages/daemon/src/tools/plan.ts). */
export const UPDATE_PLAN = "update_plan";

/** Tool name of the chip proposal tool (packages/daemon/src/tools/propose-chip.ts). */
export const PROPOSE_CHIP = "propose_chip";

/** Tool name of the end-of-turn summary tool (packages/daemon/src/tools/turn-summary.ts). */
export const TURN_SUMMARY = "turn_summary";

/** Tool names of the memory (packages/daemon/src/tools/memory.ts, chats.ts; MEM-128, MEM-129). */
export const MEMORY_WRITE = "memory_write";
export const CHATS_SEARCH = "chats_search";
export const CHAT_READ = "chat_read";

/** The item of a memory call that has its result (MEM-130); null: a tool row (running, failed, an older daemon). */
function memoryItem(key: string, state: ToolCallState): TranscriptItem | null {
  // A result the model got cut (COMPACT-063) stays a tool row: it says so and has the whole result.
  if (state.status !== "done" || state.truncated) return null;
  if (state.name === MEMORY_WRITE && state.memory) return { kind: "memoryNote", key, callId: state.id, memory: state.memory };
  if (state.name === CHATS_SEARCH && state.chatHits) {
    const q = (state.args as { query?: unknown } | null | undefined)?.query;
    // As the tool takes it (packages/daemon/src/tools/chats.ts: trimmed, at most 500 characters).
    const query = typeof q === "string" ? q.trim().slice(0, 500) : "";
    return { kind: "chatFinds", key, callId: state.id, hits: state.chatHits, ...(query ? { query } : {}) };
  }
  if (state.name === CHAT_READ && state.chatRead) return { kind: "chatFinds", key, callId: state.id, read: state.chatRead };
  return null;
}

/** Tool names of the web tools (packages/daemon/src/web/tools.ts; WEB-135). */
export const WEB_SEARCH = "web_search";
export const WEB_FETCH = "web_fetch";

/** The item of a web call that has its result (WEB-136); null: a tool row (running, failed, cut, an older daemon). */
function webItem(key: string, state: ToolCallState): TranscriptItem | null {
  if (state.status !== "done" || state.truncated) return null;
  if (state.name === WEB_SEARCH && state.webSearch) return { kind: "webSearch", key, callId: state.id, search: state.webSearch };
  if (state.name === WEB_FETCH && state.webFetch) return { kind: "webFetch", key, callId: state.id, fetch: state.webFetch };
  return null;
}

/** Whether `name` is a tool of the built-in browser (packages/daemon/src/browser/tools.ts; BRW-157). */
export function isBrowserTool(name: string): boolean {
  return /^browser_(navigate|read|find|click|type|key|scroll|screenshot|console|network|tabs)$/.test(name);
}

/** What a browser call names, shown after its action: a ref, the keys, the query; never the text it types. */
function browserTarget(name: string, args: Record<string, unknown>): string {
  const s = (k: string) => (typeof args[k] === "string" ? (args[k] as string) : "");
  switch (name) {
    case "browser_click":
      return s("ref") || (typeof args.x === "number" && typeof args.y === "number" ? `${args.x}, ${args.y}` : "");
    case "browser_type":
    case "browser_scroll":
      return s("ref") || s("direction");
    case "browser_key":
      return s("keys");
    case "browser_find":
      return s("query") ? `«${s("query")}»` : "";
    default:
      return "";
  }
}

/** The item of a browser call that has its result (BRW-157); null: a tool row (running, failed, cut, a screenshot). */
function browserItem(key: string, state: ToolCallState): TranscriptItem | null {
  if (state.status !== "done" || state.truncated || !state.browser || !isBrowserTool(state.name)) return null;
  if (state.images?.length) return null;
  const target = browserTarget(state.name, isRecord(state.args) ? state.args : {});
  return { kind: "browserCall", key, callId: state.id, browser: state.browser, ...(target ? { target } : {}) };
}

/** Whether a path names an HTML file the preview shows (DES-144). */
export function isHtmlPath(path: string): boolean {
  return /\.html?$/i.test(path);
}

/**
 * The linter's finding count of a `write` / `edit` result (DES-143, `ChatMessage.htmlLint`, protocol 34). Absent (a
 * clean file, an older daemon): no count on the card.
 */
export function lintCount(state: ToolCallState): number | undefined {
  const count = state.htmlLint?.count;
  return typeof count === "number" && Number.isFinite(count) && count > 0 ? Math.floor(count) : undefined;
}

/** Bytes of `text` in UTF-8, without encoding it (this runs on every streamed delta). */
export function utf8Length(text: string): number {
  let n = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length && (text.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
      n += 4;
      i++;
    } else n += 3;
  }
  return n;
}

/** Tool name of DES-142's drawing tool of a chat (`design_write(name, html)`, into the chat's drawings folder). */
export const DESIGN_WRITE = "design_write";

/** The file a `design_write` wrote: its `name`, with `.html` when it has no HTML extension. */
export function designWritePath(name: string): string {
  return isHtmlPath(name) ? name : `${name}.html`;
}

/**
 * What a `design_write` did, by its result's first word (DES-150): `Wrote` a new file, `Overwrote` one; anything else
 * (an older or another daemon) is the neutral «Сохранён».
 */
export function designWriteOp(result: string | undefined): HtmlFileOp {
  if (result?.startsWith("Wrote ")) return "write";
  if (result?.startsWith("Overwrote ")) return "overwrite";
  return "save";
}

/** Point edits of a drawing (CNV-170): `design_edit`, `design_insert`, `design_remove`, each with a `file` argument. */
export const DESIGN_EDIT_TOOLS: ReadonlySet<string> = new Set(["design_edit", "design_insert", "design_remove"]);

/**
 * The card of a `write` / `edit` of a `.html` file, of a `design_write`, or of a point edit of a drawing (CNV-170, an
 * «Изменён» card like `edit`), that did not fail (DES-144); null: a tool row.
 */
function htmlFileItem(key: string, state: ToolCallState, chat = false): TranscriptItem | null {
  // A chat's `write` / `edit` (POLISH-222) reach files outside its drawings, which the preview does not open.
  if (chat && (state.name === "write" || state.name === "edit")) return null;
  const known = state.name === "write" || state.name === "edit" || state.name === DESIGN_WRITE || DESIGN_EDIT_TOOLS.has(state.name);
  if (!known || state.status !== "done" || state.truncated) return null;
  const args = isRecord(state.args) ? state.args : {};
  if (DESIGN_EDIT_TOOLS.has(state.name)) {
    const file = typeof args.file === "string" ? args.file.trim() : "";
    // A chat names a drawing like `design_write` (`card` is `card.html`); a path of another kind is no card.
    const path = file && !/[/\\]/.test(file) && !/\.[^.\s]+$/u.test(file) ? `${file}.html` : file;
    if (!path || !isHtmlPath(path)) return null;
    const lint = lintCount(state);
    return { kind: "htmlFile", key, callId: state.id, op: "edit", path, ...(lint !== undefined ? { lint } : {}) };
  }
  if (state.name === DESIGN_WRITE) {
    const name = typeof args.name === "string" ? args.name.trim() : "";
    if (!name) return null;
    const lint = lintCount(state);
    return {
      kind: "htmlFile",
      key,
      callId: state.id,
      op: designWriteOp(state.result),
      path: designWritePath(name),
      ...(typeof args.html === "string" ? { bytes: utf8Length(args.html) } : {}),
      ...(lint !== undefined ? { lint } : {}),
    };
  }
  const path = typeof args.path === "string" ? args.path : "";
  if (!path || !isHtmlPath(path)) return null;
  const content = state.name === "write" && typeof args.content === "string" ? args.content : undefined;
  const lint = lintCount(state);
  return {
    kind: "htmlFile",
    key,
    callId: state.id,
    op: state.name === "write" ? "write" : "edit",
    path,
    ...(content !== undefined ? { bytes: utf8Length(content) } : {}),
    ...(lint !== undefined ? { lint } : {}),
  };
}

/** The item of a tool call: a script's block, a question card, a plan update, a chip proposal, a summary, or a tool row. */
function callItem(key: string, state: ToolCallState, chat = false): TranscriptItem {
  if (state.name === SCRIPT) return scriptItem(key, state);
  const memory = memoryItem(key, state);
  if (memory) return memory;
  const web = webItem(key, state);
  if (web) return web;
  const browser = browserItem(key, state);
  if (browser) return browser;
  const html = htmlFileItem(key, state, chat);
  if (html) return html;
  // A failed `turn_summary` (bad arguments, a stop) stays a row: it says why no summary is shown.
  if (state.name === TURN_SUMMARY && state.status !== "error") return { kind: "summaryCall", key, callId: state.id, ...(state.summary ? { summary: state.summary } : {}) };
  // A failed `update_plan` (bad arguments, a stop) stays a row: it says why the plan did not change.
  if (state.name === UPDATE_PLAN && state.status !== "error") return { kind: "planUpdate", key, callId: state.id, ...(state.plan ? { steps: state.plan } : {}) };
  if (state.name === PROPOSE_CHIP) {
    const card = chipProposalItem(key, state);
    if (card) return card;
  }
  return (state.name === ASK_USER || state.name === ASK_PARENT ? questionItem(key, state) : null) ?? { kind: "tool", key, call: toolCallView(state) };
}

/**
 * The card of a `propose_chip` call (CHAT-099). Null (a tool row instead) when the call failed (bad arguments, a
 * stop: the row shows why) or its arguments are not a proposal the daemon would keep.
 */
export function chipProposalItem(key: string, state: Pick<ToolCallState, "id" | "args" | "status" | "chipProposal">): Extract<TranscriptItem, { kind: "chipProposal" }> | null {
  if (state.status === "error") return null;
  const args: Record<string, unknown> = isRecord(state.args) ? state.args : {};
  // pi's argument check turns numbers and booleans into strings for the call the daemon runs: the card does the same.
  const asText = (v: unknown) => (typeof v === "string" ? v : typeof v === "number" || typeof v === "boolean" ? String(v) : "");
  const title = asText(args.title).replace(/\s+/g, " ").trim();
  const brief = asText(args.brief).trim();
  // A proposal the daemon kept is a card whatever the arguments: it shows the proposal's own title and brief.
  if ((!title || !brief) && !state.chipProposal) return null;
  return { kind: "chipProposal", key, callId: state.id, title, brief, ...(state.chipProposal ? { proposalId: state.chipProposal } : {}) };
}

/**
 * The card of an `ask_user` call, from its arguments and answer. Null (a tool row instead) when the arguments
 * are not a question the daemon would ask, or when the call failed without an answer (bad arguments, a stop):
 * the row shows why.
 */
export function questionItem(
  key: string,
  state: Pick<ToolCallState, "id" | "args" | "status" | "answer" | "asked" | "answeredBy"> & { name?: string },
): Extract<TranscriptItem, { kind: "question" }> | null {
  if (state.status === "error" && !state.answer) return null;
  // The question as the daemon asked it, when the result carries it; else the model's arguments.
  const args: Record<string, unknown> = state.asked ? { ...state.asked } : isRecord(state.args) ? state.args : {};
  // pi's argument check turns numbers and booleans into strings for the call the daemon runs: the card does the same.
  const asText = (o: unknown) => (typeof o === "string" ? o.trim() : typeof o === "number" || typeof o === "boolean" ? String(o) : "");
  const question = asText(args.question);
  const options = Array.isArray(args.options) ? args.options.map(asText) : [];
  // A question to the parent (TALK-121) may have no options.
  const toParent = state.name === ASK_PARENT || state.asked?.to === "parent";
  if (!question || (options.length < 2 && !(toParent && options.length === 0)) || options.length > 4 || options.some((o) => !o)) return null;
  const r = args.recommended;
  const recommended = typeof r === "number" && Number.isInteger(r) && r >= 1 && r <= options.length ? r : undefined;
  return {
    kind: "question",
    key,
    callId: state.id,
    status: state.status,
    question,
    options,
    ...(recommended !== undefined ? { recommended } : {}),
    ...(state.answer ? { answer: state.answer } : {}),
    ...(toParent ? { to: "parent" as const } : {}),
    ...(state.answeredBy ? { answeredBy: state.answeredBy } : {}),
  };
}

/**
 * The pending question (CHAT-097) on its call's card: the daemon's checked text, and the request the card answers.
 * A question whose call is not in the items (the transcript is still loading its tail) gets a card at the end.
 */
export function withQuestion(items: TranscriptItem[], session: Pick<SessionMeta, "status" | "questionRequest"> | undefined): TranscriptItem[] {
  const request = session?.status === "waiting" ? session.questionRequest : undefined;
  if (!request) return items;
  const live = {
    question: request.question,
    options: request.options,
    ...(request.recommended !== undefined ? { recommended: request.recommended } : {}),
    requestId: request.id,
    ...(request.to === "parent" ? { to: "parent" as const } : {}),
  };
  // The first running `ask_user` call with that id in the latest reply that has one (a reply may repeat an id; the
  // daemon runs its calls in order), as `runningCall` finds a permission's call.
  const suffix = `:${request.toolCallId}`;
  let found = -1;
  let reply: string | undefined;
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]!;
    const asking =
      (it.kind === "question" && it.status === "running") || (it.kind === "tool" && it.call.status === "running" && (it.call.name === ASK_USER || it.call.name === ASK_PARENT));
    if (!asking || !it.key.endsWith(suffix)) continue;
    const at = /^\d+/.exec(it.key)?.[0];
    if (reply !== undefined && at !== reply) break;
    reply = at;
    found = i;
  }
  if (found >= 0) {
    const it = items[found]!;
    // A card keeps its key; a row (arguments the client could not read) gives its place to the card.
    const card: TranscriptItem = { kind: "question", key: it.key, callId: request.toolCallId, status: "running", ...live };
    return items.map((x, j) => (j === found ? card : x));
  }
  return [...items, { kind: "question", key: `question-${request.id}`, callId: request.toolCallId, status: "running", ...live }];
}

/** Items that start a turn: the user's message, a parent's brief or message, a chip's report. A resume goes on with the turn. */
const TURN_START: readonly TranscriptItem["kind"][] = ["user", "brief", "taskReport", "taskQuestion", "taskNote"];

/** Items that end a run: its last reply's time line, error or stop. */
const RUN_END: readonly TranscriptItem["kind"][] = ["turnStats", "turnError", "stopped", "chipStopped"];

/** What the agent did in a turn. */
const AGENT_WORK: readonly TranscriptItem["kind"][] = ["text", "thinking", "tool", "script", "planUpdate", "summaryCall", "question", "chipProposal", "chips", "memoryNote", "chatFinds", "webSearch", "webFetch", "browserCall", "htmlFile"];

/** Items that close a turn after its last reply: the plan and the summary go before them (the plan before the summary). */
const TURN_TAIL: readonly TranscriptItem["kind"][] = ["turnSummary", "turnChanges", "lengthCut", "turnStats", "turnError", "stopped", "chipStopped", "openError", "taskReport", "taskQuestion", "taskNote", "compaction", "compacting", "compactionFailed", "modelChange", "roleChange"];

/**
 * The turns' plans (CHAT-098): the `update_plan` calls leave the items, and each turn that set a plan gets its
 * card under its last reply, with the plan of its last call. The turn under way (the session is busy) shows the
 * whole card, live, with the session's plan when the daemon sent one (it is the newest, and may come before the
 * call's result); finished turns show the collapsed line.
 */
export function withPlans(items: TranscriptItem[], session: Pick<SessionMeta, "status" | "plan"> | undefined): TranscriptItem[] {
  if (!items.some((it) => it.kind === "planUpdate") && !session?.plan) return items;
  const busy = session ? BUSY.includes(session.status) : false;
  const live = busy ? session?.plan : undefined;
  const starts = turnStarts(items);
  const out: TranscriptItem[] = [];
  starts.forEach((start, n) => {
    const turn = items.slice(start, starts[n + 1] ?? items.length);
    const last = n === starts.length - 1;
    let plan: { steps: readonly PlanStep[] } | undefined;
    for (const it of turn) if (it.kind === "planUpdate" && it.steps) plan = { steps: it.steps };
    const rest = turn.filter((it) => it.kind !== "planUpdate");
    // One card per turn, keyed by the turn: it is updated in place, live or not.
    const key = `plan-${turn[0]?.key ?? n}`;
    let card: TranscriptItem | undefined;
    // The turn's own plan is live only while its run goes on: a new message waiting in the queue (not in the
    // transcript yet) has no plan, and the last turn's stays collapsed.
    const steps = live?.steps ?? (runEnded(turn) ? undefined : plan?.steps);
    if (last && busy && steps) card = { kind: "plan", key, steps, live: true };
    else if (plan) card = { kind: "plan", key, steps: plan.steps, live: false };
    if (!card) {
      out.push(...rest);
      return;
    }
    out.push(...atTurnEnd(rest, card));
  });
  return out;
}

/**
 * Where each turn starts: from a turn's start up to the next one. A message that came while the run went on (the
 * agent had worked, and nothing ended the run yet) is read in the same run, where the daemon keeps the plan: same turn.
 */
function turnStarts(items: readonly TranscriptItem[]): number[] {
  const starts: number[] = [0];
  let worked = false;
  let ended = false;
  items.forEach((it, i) => {
    if (i > 0 && TURN_START.includes(it.kind) && (ended || !worked)) {
      starts.push(i);
      worked = false;
      ended = false;
      return;
    }
    if (AGENT_WORK.includes(it.kind)) worked = true;
    if (RUN_END.includes(it.kind)) ended = true;
    // «Продолжить» runs the stopped turn again.
    if (it.kind === "resumed") ended = false;
  });
  return starts;
}

/** `turn` with `card` under its last reply, before the items that close the turn. */
function atTurnEnd(turn: readonly TranscriptItem[], card: TranscriptItem): TranscriptItem[] {
  let at = turn.length;
  while (at > 0 && TURN_TAIL.includes(turn[at - 1]!.kind)) at--;
  // A turn with nothing before its tail yet (just started): the card goes at its end.
  if (at === 0 && turn.length > 0 && !TURN_START.includes(turn[0]!.kind)) at = turn.length;
  return [...turn.slice(0, at), card, ...turn.slice(at)];
}

/**
 * The turns' summaries (CHAT-100): the `turn_summary` calls leave the items, and each turn whose call has a result
 * gets the summary block at its end, with the summary of its last call. A decision is answered by the user's message
 * that starts the next turn; it can be answered only in the last turn.
 */
export function withSummaries(items: TranscriptItem[]): TranscriptItem[] {
  if (!items.some((it) => it.kind === "summaryCall")) return items;
  const starts = turnStarts(items);
  const out: TranscriptItem[] = [];
  starts.forEach((start, n) => {
    const end = starts[n + 1] ?? items.length;
    const turn = items.slice(start, end);
    let summary: TurnSummary | undefined;
    let call = "";
    for (const it of turn)
      if (it.kind === "summaryCall" && it.summary) {
        summary = it.summary;
        call = it.key;
      }
    const rest = turn.filter((it) => it.kind !== "summaryCall");
    if (!summary) {
      out.push(...rest);
      return;
    }
    // Chips' notes (TALK-122) come before the message that started the next turn: the answer is after them.
    let after = end;
    while (items[after]?.kind === "taskNote") after++;
    const next = items[after];
    const card: TranscriptItem = {
      kind: "turnSummary",
      key: `summary-${turn[0]?.key ?? n}`,
      call,
      summary,
      ...(next?.kind === "user" ? { answer: next.text } : {}),
      open: next === undefined,
    };
    out.push(...atTurnEnd(rest, card));
  });
  return out;
}

/** The turn's run ended (its last reply's time line, error or stop), and no «Продолжить» ran it again. */
function runEnded(turn: readonly TranscriptItem[]): boolean {
  for (let i = turn.length - 1; i >= 0; i--) {
    const kind = turn[i]!.kind;
    if (kind === "resumed") return false;
    if (RUN_END.includes(kind)) return true;
  }
  return false;
}

/**
 * The item of the call with id `id` that is executing: in the latest reply with a running call with that id,
 * the first such call (a reply may repeat an id; the daemon runs its calls in order). -1 when there is none.
 */
function runningCall(items: readonly TranscriptItem[], kind: "tool" | "script", id: string): number {
  const suffix = `:${id}`;
  let found = -1;
  let reply: string | undefined;
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]!;
    if (it.kind !== kind || it.call.status !== "running" || !it.key.endsWith(suffix)) continue;
    // `<messageIndex>:<id>` or `<messageIndex>.<nth>:<id>` (client `toolCallKey`).
    const at = /^\d+/.exec(it.key)?.[0];
    if (reply !== undefined && at !== reply) break;
    reply = at;
    found = i;
  }
  return found;
}

/**
 * A stopped chip whose last turn has no stopped reply (stopped in the queue, between replies, or the
 * daemon died with it) still ends with the divider, from the session's `stop` (CHIP-030).
 */
export function withChipStop(items: TranscriptItem[], session: Pick<SessionMeta, "parentId" | "status" | "stop"> | undefined): TranscriptItem[] {
  const stop = session?.stop;
  if (!session?.parentId || session.status !== "stopped" || !stop) return items;
  // This stop's divider is there already (prompts it left unread may follow it).
  if (items.some((it) => it.kind === "chipStopped" && it.stop?.at === stop.at && it.stop.reason === stop.reason)) return items;
  for (let i = items.length - 1; i >= 0; i--) {
    const kind = items[i]!.kind;
    if (kind === "chipStopped") return items;
    if (kind === "user" || kind === "brief" || kind === "resumed" || kind === "taskReport" || kind === "taskQuestion" || kind === "taskNote") break;
  }
  // Compactions after the stop come after its divider.
  let at = items.length;
  while (at > 0 && compactedAfter(items[at - 1]!, stop.at)) at--;
  return markInterrupted([...items.slice(0, at), { kind: "chipStopped", key: "chip-stop", at: stop.at, stop }, ...items.slice(at)]);
}

/** A compaction row of a moment later than `t`. */
function compactedAfter(item: TranscriptItem, t: number): boolean {
  if (item.kind === "compaction") return item.info.at > t;
  if (item.kind === "modelChange" || item.kind === "roleChange") return item.at > t;
  if (item.kind === "compactionFailed") return item.failure.at > t;
  return item.kind === "compacting" && item.startedAt > t;
}

/** The reply being streamed after `count` finished messages. */
export function streamingItems(count: number, streaming: TranscriptState["streaming"]): TranscriptItem[] {
  if (!streaming) return [];
  const items: TranscriptItem[] = [];
  if (streaming.thinking.trim()) items.push({ kind: "thinking", key: `m${count}-thinking`, text: streaming.thinking, live: true });
  // Tool calls under way (POLISH-175): their rows in place of the caret, after the reply's text if it has some. A
  // `chapter` call is never drawn (PANEL-092), so it has no row either.
  const calls = (streaming.toolCalls ?? []).filter((c) => c.name !== CHAPTER);
  if (calls.length > 0) {
    if (streaming.text.trim()) items.push({ kind: "text", key: `m${count}-text`, text: streaming.text, live: false });
    for (const call of calls) items.push({ kind: "toolProgress", key: `m${count}-tool-${call.index}`, call });
    return items;
  }
  items.push({ kind: "text", key: `m${count}-text`, text: streaming.text, live: true });
  return items;
}

function pushAssistant(
  items: TranscriptItem[],
  m: Extract<ChatMessage, { role: "assistant" }>,
  i: number,
  toolCalls: TranscriptState["toolCalls"],
  options: ItemOptions,
  /** Place of the `role_switch` call waiting for its answer in this reply (ROLE-199); -1: none. */
  asking: number,
) {
  const stoppedChip = options.chip && m.error?.code === "aborted";
  if (m.thinking.trim()) items.push({ kind: "thinking", key: `m${i}-thinking`, text: m.thinking, live: false });
  if (m.text.trim()) items.push({ kind: "text", key: `m${i}-text`, text: m.text, live: false });
  const keys = toolCallKeys(i, m.toolCalls);
  for (const [at, c] of m.toolCalls.entries()) {
    // A `chapter` call (PANEL-092) is not drawn: the chapter lives in the «Главы» block of the right panel.
    if (c.name === CHAPTER) continue;
    const key = keys[at]!;
    // A later call of a reply that waits for the role switch answer: not run yet, it waits with the card (ROLE-199).
    if (asking !== -1 && at > asking && toolCalls[key]?.status === "running") continue;
    const state: ToolCallState = toolCalls[key] ?? { key, id: c.id, messageIndex: i, name: c.name, args: c.args, status: "error" };
    items.push(callItem(key, state, options.chat === true));
  }
  // The turn's changed files (CHAT-101): after its summary, before how it ended.
  if (m.turnChanges && m.turnChanges.files.length > 0) items.push({ kind: "turnChanges", key: `m${i}-changes`, changes: m.turnChanges });
  if (stoppedChip) items.push({ kind: "chipStopped", key: `m${i}-stopped`, at: m.stop?.at ?? m.timestamp, ...(m.stop ? { stop: m.stop } : {}) });
  else if (m.error?.code === "aborted") items.push({ kind: "stopped", key: `m${i}-stopped` });
  else if (m.error) items.push({ kind: "turnError", key: `m${i}-error`, error: m.error });
  else {
    // A reply cut at the reply length limit (POLISH-243): the line right under it, before the turn's stats.
    if (m.lengthCut) items.push({ kind: "lengthCut", key: lengthCutKey(i), cut: m.lengthCut });
    // Only a turn that ended `done` has them; a failed or stopped reply never shows the line.
    if (m.turnStats) items.push({ kind: "turnStats", key: `m${i}-stats`, stats: m.turnStats });
  }
}

/** The key of the length cut line (POLISH-243) of the reply at `index` of the transcript. */
export function lengthCutKey(index: number): string {
  return `m${index}-cut`;
}

/**
 * Adds the session's error when no reply carries it: the daemon reports a reply it could not save
 * (`save_failed`) on the session only. Model errors are on the reply too and are not repeated.
 */
export function withSessionError(items: TranscriptItem[], session: Pick<SessionMeta, "status" | "error"> | undefined): TranscriptItem[] {
  const error = session?.status === "error" ? session.error : undefined;
  if (!error || error.code === "aborted") return items;
  // A deleted chip's report lands after the failed turn without a turn of its own (CHIP-028): the
  // error stays with the turn, before the reports.
  const end = turnEnd(items);
  const last = items[end - 1];
  if (last?.kind === "turnError" && last.error.code === error.code) return items;
  if (last?.kind === "text" && last.live) return items;
  return [...items.slice(0, end), { kind: "turnError", key: "session-error", error }, ...items.slice(end)];
}

/**
 * Items that come after a turn without a turn of their own: chip reports, questions and notes, compaction strips
 * and lines, model changes, messages the model has not read yet (POLISH-121) and a refused removal of one (POLISH-244).
 */
const AFTER_TURN: readonly TranscriptItem["kind"][] = ["taskReport", "taskQuestion", "taskNote", "compaction", "compacting", "compactionFailed", "modelChange", "roleChange", "waiting", "waitingRemoveNotice"];

/** Items up to the last turn's end: chip reports and compactions that came after it are left out. */
export function turnEnd(items: readonly TranscriptItem[]): number {
  let end = items.length;
  while (end > 0 && AFTER_TURN.includes(items[end - 1]!.kind)) end--;
  return end;
}

/**
 * The messages the model has not read yet (POLISH-121), after every other item. A daemon's «continue» is not
 * shown (it never waits); keyed by time and place, so the same message keeps its row while the list changes.
 */
export function withWaiting(items: TranscriptItem[], waiting: TranscriptState["waiting"], sessionId?: string): TranscriptItem[] {
  if (!waiting || waiting.length === 0) return items;
  const out = [...items];
  waiting.forEach((m, i) => {
    if (m.role !== "user") return;
    // A removable one by its handle (POLISH-244, codex round 2): its row, and the «×» on its way, stay when an earlier one goes.
    const key = m.waitingId !== undefined ? `waiting-id-${m.waitingId}` : `waiting-${m.timestamp}-${i}`;
    const origin = m.origin;
    const source = m.source ? { source: m.source } : {};
    const at = m.timestamp;
    if (origin?.kind === "parent") out.push({ kind: "waiting", key, item: { kind: "brief", key: `${key}-m`, text: m.text, parentId: origin.parentId, at, first: false, ...source } });
    else if (origin?.kind === "taskReport") out.push({ kind: "waiting", key, item: { kind: "taskReport", key: `${key}-m`, report: origin, at, ...source } });
    else if (origin?.kind === "taskQuestion") out.push({ kind: "waiting", key, item: { kind: "taskQuestion", key: `${key}-m`, question: origin, at, ...source } });
    else if (origin?.kind === "taskNote") out.push({ kind: "waiting", key, item: { kind: "taskNote", key: `${key}-m`, note: origin, at, ...source } });
    else if (origin?.kind !== "resume") {
      // Only the user's own words, and only with the daemon's handle (POLISH-244): a chip's parent's message has none.
      const remove = sessionId !== undefined && m.waitingId !== undefined && !m.source ? { remove: { sessionId, waitingId: m.waitingId } } : {};
      out.push({ kind: "waiting", key, item: { kind: "user", key: `${key}-m`, text: m.text, ...(m.images?.length ? { images: m.images } : {}) }, ...remove });
    }
  });
  return out;
}

/**
 * Messages just sent from the composer that the daemon has not shown back yet (POLISH-225), drawn at once: one sent
 * to an idle session as the user's message that opens the next turn (before the reply's live rows, if any), one sent
 * while a turn was under way among the waiting messages, last. Goes before `withModelLoad`; `followUps` after
 * `withWaiting`.
 */
export function withSent(items: TranscriptItem[], sent: readonly SentMessage[], followUps: boolean): TranscriptItem[] {
  const own = sent.filter((m) => m.followUp === followUps);
  if (own.length === 0) return items;
  const rows: TranscriptItem[] = own.map((m) => {
    // Its pictures with their own data: shown with no read from the daemon.
    const images: UserImage[] | undefined = m.images?.map((x) => ({ name: x.name, mimeType: x.mimeType, bytes: base64Bytes(x.data), data: x.data }));
    const item = { kind: "user" as const, key: `sent-${m.id}${followUps ? "-m" : ""}`, text: m.text, ...(images?.length ? { images } : {}) };
    return followUps ? { kind: "waiting", key: `sent-${m.id}`, item } : item;
  });
  if (followUps) return [...items, ...rows];
  let at = items.length;
  while (at > 0) {
    const it = items[at - 1]!;
    if (!((it.kind === "text" || it.kind === "thinking") && it.live)) break;
    at--;
  }
  return [...items.slice(0, at), ...rows, ...items.slice(at)];
}

/** Bytes that base64 `data` stands for. */
function base64Bytes(data: string): number {
  const pad = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((data.length * 3) / 4) - pad);
}

/**
 * The load of the session's model in place of the reply's empty caret (CONN-140), while a turn is under way and
 * the reply has said nothing yet: once text or reasoning streams, the line is gone. `since` stands for a load
 * whose start the daemon did not send (before protocol 32).
 */
export function withModelLoad(
  items: TranscriptItem[],
  load: ModelLoadState | undefined,
  busy: boolean,
  streaming: TranscriptState["streaming"],
  since: number,
  messages: readonly ChatMessage[] = [],
): TranscriptItem[] {
  if (!busy || !load || load.status === "done") return items;
  // The model answered since the load started (this turn's reply before its tool call): a status other turns
  // share is not this one's. The new prompt itself enters the transcript only after the load.
  const start = load.since ?? since;
  if (messages.some((m) => m.role === "assistant" && m.timestamp >= start)) return items;
  if (streaming && (streaming.text.trim() || streaming.thinking.trim() || streaming.toolCalls?.some((c) => c.name !== CHAPTER))) return items;
  const out = items.filter((it) => !(it.kind === "text" && it.live && !it.text.trim()));
  out.push({
    kind: "modelLoad",
    key: "model-load",
    modelId: load.modelId,
    status: load.status,
    since: load.since ?? since,
    ...(load.status === "failed" && load.error ? { error: load.error } : {}),
  });
  return out;
}

/** Adds the error of a refused `open` (the transcript then has no current messages). */
export function withOpenError(items: TranscriptItem[], t: Pick<TranscriptState, "status" | "error">): TranscriptItem[] {
  return t.status === "error" && t.error ? [...items, { kind: "openError", key: "open-error", error: t.error }] : items;
}

/**
 * `next` with every item that did not change replaced by its object from `prev`, so the memoized
 * rows of the history skip rendering while the next reply streams.
 */
export function reuseItems(prev: readonly TranscriptItem[], next: TranscriptItem[]): TranscriptItem[] {
  const old = new Map(prev.map((i) => [i.key, i]));
  return next.map((i) => {
    const o = old.get(i.key);
    return o && sameItem(o, i) ? o : i;
  });
}

function sameItem(a: TranscriptItem, b: TranscriptItem): boolean {
  switch (a.kind) {
    case "user":
      // The images too: a snapshot over its images budget drops older rows' data, and the row kept must drop it as well.
      return b.kind === "user" && a.text === b.text && sameImages(a.images, b.images);
    case "thinking":
    case "text":
      return b.kind === a.kind && a.text === b.text && a.live === b.live;
    case "tool":
      return b.kind === "tool" && a.summary === b.summary && sameCall(a.call, b.call);
    case "script":
      return (
        b.kind === "script" &&
        a.code === b.code &&
        sameCall(a.call, b.call) &&
        sameNested(a.calls, b.calls) &&
        (a.permission === b.permission || JSON.stringify(a.permission) === JSON.stringify(b.permission))
      );
    case "turnError":
    case "openError":
      return b.kind === a.kind && JSON.stringify(a.error) === JSON.stringify(b.error);
    case "stopped":
      return b.kind === "stopped";
    case "toolProgress":
      return b.kind === "toolProgress" && a.call.index === b.call.index && a.call.name === b.call.name && a.call.bytes === b.call.bytes && a.call.path === b.call.path && !!a.call.done === !!b.call.done;
    case "modelLoad":
      return b.kind === "modelLoad" && a.modelId === b.modelId && a.status === b.status && a.since === b.since && JSON.stringify(a.error) === JSON.stringify(b.error);
    case "turnChanges":
      return b.kind === "turnChanges" && (a.changes === b.changes || JSON.stringify(a.changes) === JSON.stringify(b.changes));
    case "turnStats":
      return b.kind === "turnStats" && (a.stats === b.stats || JSON.stringify(a.stats) === JSON.stringify(b.stats));
    case "lengthCut":
      return b.kind === "lengthCut" && a.cut.tokens === b.cut.tokens && a.cut.reasoning === b.cut.reasoning;
    case "chips":
      return b.kind === "chips" && a.chips.length === b.chips.length && a.chips.every((c, i) => c.key === b.chips[i]?.key && c.id === b.chips[i]?.id && c.title === b.chips[i]?.title);
    case "brief":
      return b.kind === "brief" && a.text === b.text && a.parentId === b.parentId && a.at === b.at && a.first === b.first && sameSource(a.source, b.source);
    case "taskReport":
      return b.kind === "taskReport" && a.at === b.at && JSON.stringify(a.report) === JSON.stringify(b.report) && sameSource(a.source, b.source);
    case "taskQuestion":
      return b.kind === "taskQuestion" && a.at === b.at && JSON.stringify(a.question) === JSON.stringify(b.question) && sameSource(a.source, b.source);
    case "taskNote":
      return b.kind === "taskNote" && a.at === b.at && JSON.stringify(a.note) === JSON.stringify(b.note) && sameSource(a.source, b.source);
    case "resumed":
      return b.kind === a.kind && a.at === b.at;
    case "chipStopped":
      return b.kind === a.kind && a.at === b.at && a.stop?.reason === b.stop?.reason;
    case "parentNote":
      return b.kind === "parentNote" && a.parentId === b.parentId;
    case "permission":
      return b.kind === "permission" && JSON.stringify(a.request) === JSON.stringify(b.request);
    case "roleSwitch":
      return b.kind === "roleSwitch" && JSON.stringify(a.request) === JSON.stringify(b.request);
    case "question":
      return b.kind === "question" && JSON.stringify(a) === JSON.stringify(b);
    case "planUpdate":
    case "plan":
    case "chipProposal":
    case "memoryNote":
    case "chatFinds":
    case "webSearch":
      // The client keeps a finished result's object: the same one needs no deep look (this runs on every delta).
      return a.kind === "webSearch" && b.kind === "webSearch" && a.callId === b.callId && (a.search === b.search || JSON.stringify(a.search) === JSON.stringify(b.search));
    case "webFetch":
      return a.kind === "webFetch" && b.kind === "webFetch" && a.callId === b.callId && (a.fetch === b.fetch || JSON.stringify(a.fetch) === JSON.stringify(b.fetch));
    case "browserCall":
      return b.kind === "browserCall" && a.callId === b.callId && a.target === b.target && (a.browser === b.browser || JSON.stringify(a.browser) === JSON.stringify(b.browser));
    case "htmlFile":
      return b.kind === "htmlFile" && a.callId === b.callId && a.op === b.op && a.path === b.path && a.bytes === b.bytes && a.lint === b.lint;
    case "summaryCall":
    case "turnSummary":
      return b.kind === a.kind && JSON.stringify(a) === JSON.stringify(b);
    case "compaction":
      return b.kind === "compaction" && (a.info === b.info || JSON.stringify(a.info) === JSON.stringify(b.info));
    case "modelChange":
      return b.kind === "modelChange" && a.at === b.at && JSON.stringify([a.from, a.to]) === JSON.stringify([b.from, b.to]);
    case "roleChange":
      return b.kind === "roleChange" && a.at === b.at && a.from === b.from && a.to === b.to && a.reason === b.reason && a.agentReason === b.agentReason;
    case "compacting":
      return b.kind === "compacting" && a.trigger === b.trigger && a.method === b.method && a.startedAt === b.startedAt && a.queued === b.queued;
    case "compactionFailed":
      return b.kind === "compactionFailed" && (a.failure === b.failure || JSON.stringify(a.failure) === JSON.stringify(b.failure));
    case "custom":
      return b.kind === "custom" && a.node === b.node;
    case "waitingRemoveNotice":
      return b.kind === "waitingRemoveNotice" && a.code === b.code;
    case "waiting":
      return b.kind === "waiting" && sameItem(a.item, b.item) && a.remove?.sessionId === b.remove?.sessionId && a.remove?.waitingId === b.remove?.waitingId;
  }
}

/**
 * A user row's images: name (unique in the session), type, size and whether the data came. Never the base64 itself:
 * this runs on every streamed delta, and a queue snapshot decodes new strings of the same image.
 */
function sameImages(a: readonly UserImage[] | undefined, b: readonly UserImage[] | undefined): boolean {
  if (a === b) return true;
  if ((a?.length ?? 0) !== (b?.length ?? 0)) return false;
  return (a ?? []).every((x, i) => {
    const y = b![i]!;
    return x.name === y.name && x.mimeType === y.mimeType && x.bytes === y.bytes && (x.data === undefined) === (y.data === undefined);
  });
}

/** Field by field: a script's calls may hold large arguments, compared on every streamed delta. */
function sameNested(a: readonly NestedCallView[], b: readonly NestedCallView[]): boolean {
  return (
    a === b ||
    (a.length === b.length &&
      a.every((x, i) => {
        const y = b[i]!;
        return (
          x.id === y.id &&
          x.name === y.name &&
          x.status === y.status &&
          x.error === y.error &&
          x.subject === y.subject &&
          x.args === y.args &&
          x.result === y.result &&
          x.resultBytes === y.resultBytes &&
          x.mcp?.server === y.mcp?.server &&
          x.mcp?.tool === y.mcp?.tool
        );
      }))
  );
}

function sameCall(a: ToolCallView, b: ToolCallView): boolean {
  return (
    a.name === b.name &&
    a.subject === b.subject &&
    a.status === b.status &&
    a.output === b.output &&
    a.exitCode === b.exitCode &&
    a.interrupted === b.interrupted &&
    a.found === b.found &&
    a.images === b.images &&
    a.truncated === b.truncated &&
    a.mcp?.server === b.mcp?.server &&
    a.mcp?.tool === b.mcp?.tool &&
    a.subjectArg.name === b.subjectArg.name &&
    a.subjectArg.text === b.subjectArg.text &&
    a.details.length === b.details.length &&
    a.details.every((d, i) => d.name === b.details[i]?.name && d.text === b.details[i]?.text)
  );
}

/** The row view of a tool call. */
export function toolCallView(c: Pick<ToolCallState, "name" | "args" | "status" | "result" | "mcp" | "images" | "truncated">): ToolCallView {
  const args = isRecord(c.args) ? c.args : {};
  const view: ToolCallView = { name: c.name, ...describeArgs(c.name, args, c.args, c.mcp !== undefined), status: c.status };
  if (c.result !== undefined) view.output = c.result;
  if (c.mcp) view.mcp = { server: c.mcp.server, tool: c.mcp.tool };
  if (c.images?.length) view.images = c.images;
  if (c.truncated) view.truncated = c.truncated;
  if (c.name === MCP_SEARCH && c.status === "done" && c.result !== undefined) {
    const found = searchCount(c.result);
    if (found !== undefined) view.found = found;
  }
  if (c.name === "dev_server" && c.status === "done" && c.result && !c.mcp && args.action === "start") {
    // The daemon's start answer begins with this line (packages/daemon/src/tools/dev-server.ts).
    const m = /^(?:Started|Already running): (\S+) at (https?:\/\/\S+)$/m.exec(c.result);
    if (m) {
      view.devServerId = m[1];
      view.devServerUrl = m[2];
    }
  }
  if (c.name === "bash" && c.status === "error" && c.result) {
    // The daemon's bash tool ends a failed run's text with this line (packages/daemon/src/tools/bash.ts).
    const code = /\n\nCommand exited with code (\d+)$/.exec(c.result);
    if (code) view.exitCode = Number(code[1]);
  }
  return view;
}

function describeArgs(name: string, args: Record<string, unknown>, raw: unknown, mcp: boolean): Pick<ToolCallView, "subject" | "details" | "subjectArg"> {
  const str = (k: string) => (typeof args[k] === "string" ? (args[k] as string) : undefined);
  switch (name) {
    case "bash": {
      const command = str("command") ?? "";
      const [first = ""] = command.split("\n");
      // A multi-line command shows its first line; the whole command goes to the expanded part (the
      // row also adds it when the line is cut by its width).
      const details: ToolDetail[] = command.includes("\n") ? [{ name: "command", text: command }] : [];
      if (typeof args.timeout === "number") details.push({ name: "timeout", text: String(args.timeout) });
      return { subject: first, details, subjectArg: { name: "command", text: command } };
    }
    case "dev_server": {
      // BRW-155: `start pnpm dev`, `logs dev-1`, `stop dev-1`, `list`.
      const action = str("action") ?? "";
      const target = action === "start" ? (str("command") ?? "") : (str("id") ?? "");
      const details: ToolDetail[] = [];
      if (action === "start" && str("cwd")) details.push({ name: "cwd", text: str("cwd")! });
      if (typeof args.port === "number") details.push({ name: "port", text: String(args.port) });
      return { subject: target ? `${action} ${target}` : action, details, subjectArg: { name: action === "start" ? "command" : "id", text: target } };
    }
    case "read": {
      const path = str("path") ?? "";
      const offset = typeof args.offset === "number" ? args.offset : undefined;
      const limit = typeof args.limit === "number" ? args.limit : undefined;
      const subjectArg = { name: "path", text: path };
      if (offset === undefined && limit === undefined) return { subject: path, details: [], subjectArg };
      const from = offset ?? 1;
      const range: ToolDetail[] = [];
      if (offset !== undefined) range.push({ name: "offset", text: String(offset) });
      if (limit !== undefined) range.push({ name: "limit", text: String(limit) });
      return { subject: `${path}:${from}-${limit === undefined ? "" : from + limit - 1}`, details: range, subjectArg };
    }
    case "write":
      return { subject: str("path") ?? "", details: detailsOf(args, ["content"]), subjectArg: { name: "path", text: str("path") ?? "" } };
    case "edit":
      return { subject: str("path") ?? "", details: detailsOf(args, ["old", "new"]), subjectArg: { name: "path", text: str("path") ?? "" } };
    case SCRIPT: {
      // The first line of the code that says something; the block shows the code itself.
      const code = str("code") ?? "";
      const line = code.split("\n").find((l) => l.trim() !== "" && !/^\s*\/\//.test(l)) ?? "";
      return { subject: line.trim(), details: [], subjectArg: { name: "code", text: code } };
    }
    case MCP_SEARCH: {
      const query = str("query") ?? "";
      const server = str("server");
      const parts = [...(query.trim() ? [`«${query}»`] : []), ...(server ? [server] : [])];
      const details: ToolDetail[] = typeof args.limit === "number" ? [{ name: "limit", text: String(args.limit) }] : [];
      return { subject: parts.join(" · "), details, subjectArg: { name: "args", text: prettyJson(raw) } };
    }
    case MCP_DESCRIBE: {
      const tools = Array.isArray(args.tools) ? args.tools.filter((x): x is string => typeof x === "string") : [];
      return { subject: tools.length ? tools.join(", ") : compactJson(raw), details: [], subjectArg: { name: "args", text: prettyJson(raw) } };
    }
    case WEB_SEARCH: {
      // A row (running, failed) and a permission card show the query, not the JSON of the arguments (WEB-136).
      const query = str("query") ?? "";
      const details: ToolDetail[] = typeof args.count === "number" ? [{ name: "count", text: String(args.count) }] : [];
      return { subject: query.trim() ? `«${query.trim()}»` : compactJson(raw), details, subjectArg: { name: "query", text: query } };
    }
    case "browser_navigate": {
      // BRW-157: a row (running, failed) and a permission card show the address.
      const url = str("url") ?? "";
      return { subject: url || compactJson(raw), details: [], subjectArg: { name: "url", text: url } };
    }
    case "browser_type": {
      // The ref the text goes to, and «+ Enter» when it sends the form; the text itself in the expanded part (and on
      // the permission card: the user sees what they let the agent type).
      const ref = str("ref") ?? "";
      return { subject: args.submit === true ? `${ref} + Enter` : ref, details: detailsOf(args, ["text"]), subjectArg: { name: "ref", text: ref } };
    }
    case "browser_click": {
      // A click that sends a form says so (its card asks).
      const ref = str("ref") ?? (typeof args.x === "number" && typeof args.y === "number" ? `${args.x}, ${args.y}` : "");
      return { subject: args.submit === true ? `${ref} + submit` : ref || compactJson(raw), details: [], subjectArg: { name: "ref", text: ref } };
    }
    case "browser_key": {
      // How many times too: Backspace once and fifty times are different requests.
      const keys = str("keys") ?? "";
      const repeat = typeof args.repeat === "number" && args.repeat > 1 ? ` ×${Math.round(args.repeat)}` : "";
      return { subject: `${keys}${repeat}`, details: [], subjectArg: { name: "keys", text: keys } };
    }
    case "canvas_add_frame":
    case "canvas_add_node":
    case "canvas_connect":
    case "canvas_update":
    case "canvas_remove":
    case "canvas_read":
    case "canvas_layout":
    case "canvas_show": {
      // CNV-171: a short line of what the call does; the canvas file (when named) in the expanded part.
      const subject = canvasSubject(name, args);
      const details: ToolDetail[] = str("canvas") ? [{ name: "canvas", text: str("canvas")! }] : [];
      return { subject: subject || compactJson(raw), details, subjectArg: { name: "args", text: compactJson(raw) } };
    }
    case WEB_FETCH: {
      const url = str("url") ?? "";
      const details: ToolDetail[] = typeof args.maxChars === "number" ? [{ name: "maxChars", text: String(args.maxChars) }] : [];
      return { subject: url || compactJson(raw), details, subjectArg: { name: "url", text: url } };
    }
    default:
      if (mcp) return { subject: compactJson(raw), details: [], subjectArg: { name: "args", text: prettyJson(raw) } };
      return { subject: compactJson(raw), details: [], subjectArg: { name: "args", text: compactJson(raw) } };
  }
}

/**
 * The line of a canvas tool's row (CNV-171): `landing.html · phone`, `box «Login»`, `b1 → b2 «ok»`, `f1: label «A»`,
 * `f1, e2`, `TB`; the canvas tools that name nothing (`canvas_read`, `canvas_show`) show their canvas, else nothing.
 */
export function canvasSubject(name: string, args: Record<string, unknown>): string {
  const str = (k: string) => (typeof args[k] === "string" ? (args[k] as string).trim() : "");
  const quoted = (k: string) => (str(k) ? ` «${str(k)}»` : "");
  switch (name) {
    case "canvas_add_frame":
      return [str("file"), str("size")].filter(Boolean).join(" · ") + quoted("label");
    case "canvas_add_node":
      return `${str("kind")}${quoted("label")}`.trim();
    case "canvas_connect":
      return str("from") || str("to") ? `${str("from")} → ${str("to")}${quoted("label")}` : "";
    case "canvas_update": {
      const changes = [
        ...(typeof args.label === "string" ? [`label «${args.label}»`] : []),
        ...(str("size") ? [`size ${str("size")}`] : []),
        ...(str("file") ? [`file ${str("file")}`] : []),
        ...(str("kind") ? [`kind ${str("kind")}`] : []),
      ];
      return str("id") ? `${str("id")}${changes.length ? `: ${changes.join(", ")}` : ""}` : "";
    }
    case "canvas_remove":
      return Array.isArray(args.ids) ? args.ids.filter((x): x is string => typeof x === "string").join(", ") : "";
    case "canvas_layout":
      return str("direction").toUpperCase();
    default:
      return str("canvas");
  }
}

/** The block of a `script` call: its code and the calls it made. */
function scriptItem(key: string, state: ToolCallState): TranscriptItem {
  const args = isRecord(state.args) ? state.args : {};
  return {
    kind: "script",
    key,
    call: toolCallView(state),
    code: typeof args.code === "string" ? args.code : "",
    calls: (state.calls ?? []).map(nestedCallView),
  };
}

/**
 * Views of the calls the client still holds: a script's calls are rebuilt with every call that starts or ends,
 * and the client keeps the objects of the calls that did not change, so their (possibly large) arguments are
 * read once.
 */
const nestedViews = new WeakMap<NestedCallState, NestedCallView>();

/** One line of a script block. */
export function nestedCallView(c: NestedCallState): NestedCallView {
  let view = nestedViews.get(c);
  if (!view) nestedViews.set(c, (view = makeNestedView(c)));
  return view;
}

function makeNestedView(c: NestedCallState): NestedCallView {
  const view: NestedCallView = { id: c.id, name: c.name, subject: nestedSubject(c.name, c.args, c.mcp !== undefined), args: c.args, status: c.status };
  if (c.mcp) view.mcp = { server: c.mcp.server, tool: c.mcp.tool };
  if (c.error !== undefined) view.error = c.error;
  if (c.result !== undefined) view.result = c.result;
  if (c.resultBytes !== undefined) view.resultBytes = c.resultBytes;
  return view;
}

/**
 * The line of a nested call: what its direct call's row shows (the command, the path), else the JSON. The
 * arguments may be the daemon's short form, cut in the middle of the JSON: then the text as it is.
 */
function nestedSubject(name: string, args: string, mcp: boolean): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(args);
  } catch {
    return args;
  }
  return toolCallView({ name, args: parsed, status: "done", ...(mcp ? { mcp: { server: "", tool: "" } } : {}) }).subject;
}

/** Tools found by `mcp_search`, from its result's first line (packages/daemon/src/mcp/codemode.ts). */
function searchCount(result: string): number | undefined {
  const head = result.split("\n", 1)[0] ?? "";
  const match = /^(\d+) of \d+ MCP tools match/.exec(head);
  if (match) return Number(match[1]);
  const all = /^MCP tools(?: of .+)?: \d+ of (\d+):/.exec(head);
  if (all) return Number(all[1]);
  return /^No MCP tool /.test(head) ? 0 : undefined;
}

/** JSON on several lines, for the expanded part. */
function prettyJson(value: unknown): string {
  if (value === undefined) return "";
  try {
    return JSON.stringify(value, null, 2) ?? "";
  } catch {
    return String(value);
  }
}

/** JSON text indented when it is whole JSON, else as it is (formatted only when a row opens). */
export function prettyText(text: string): string {
  try {
    return prettyJson(JSON.parse(text));
  } catch {
    return text;
  }
}

function detailsOf(args: Record<string, unknown>, names: string[]): ToolDetail[] {
  return names.flatMap((name) => (typeof args[name] === "string" ? [{ name, text: args[name] as string }] : []));
}

function compactJson(value: unknown): string {
  if (value === undefined) return "";
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return String(value);
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Output lines of a failed call that the design paints red (screen 14: «error: …» lines red, the
 * hint dim). The daemon's own trailer («Command exited with code N») is left out: the row shows it.
 * Trailing blank lines are dropped (command output ends with a line break).
 */
export function outputLines(output: string, failed: boolean): { text: string; error: boolean }[] {
  const text = (failed ? output.replace(/\n\nCommand exited with code \d+$/, "") : output).replace(/\s+$/, "");
  return text.split("\n").map((line) => ({ text: line, error: failed && /^\s*error\b/i.test(line) }));
}

function sameSource(a: MessageSource | undefined, b: MessageSource | undefined): boolean {
  return a === b || (!!a && !!b && a.kind === b.kind && a.sessionId === b.sessionId && a.title === b.title);
}
