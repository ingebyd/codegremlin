/// <reference path="./embedded.d.ts" />
// Session roles (ROLE-186, SPEC 6.18): the built-in roles a session works as. A role adds a short text to the system
// prompt, turns on tool groups (TOOL-173) when it starts, may limit what runs without asking, and has skills: documents
// the model reads on demand with `skill_read`, a tool only a role with skills has. The base roles (Собеседник in a chat,
// Кодер elsewhere) add nothing to the prompt. Ревьюер and PM do not write code (`writes`).
import { DaemonError } from "./errors.ts";
import { DEFAULT_CONTEXT_WINDOW } from "./models.ts";
import orchestratorText from "./prompts/roles/orchestrator.md" with { type: "text" };
import reviewerText from "./prompts/roles/reviewer.md" with { type: "text" };
import pmText from "./prompts/roles/pm.md" with { type: "text" };
import designerText from "./prompts/roles/designer.md" with { type: "text" };
import orchestratorPlan from "./prompts/roles/skills/orchestrator-plan.md" with { type: "text" };
import orchestratorAccept from "./prompts/roles/skills/orchestrator-accept.md" with { type: "text" };
import orchestratorAssemble from "./prompts/roles/skills/orchestrator-assemble.md" with { type: "text" };
import reviewerChecklist from "./prompts/roles/skills/reviewer-checklist.md" with { type: "text" };
import reviewerReport from "./prompts/roles/skills/reviewer-report.md" with { type: "text" };
import pmClarify from "./prompts/roles/skills/pm-clarify.md" with { type: "text" };
import pmWriteSpec from "./prompts/roles/skills/pm-write-spec.md" with { type: "text" };
import pmTaskBreakdown from "./prompts/roles/skills/pm-task-breakdown.md" with { type: "text" };
import designerWorkflow from "./prompts/roles/skills/designer-design-workflow.md" with { type: "text" };
import designerUiChecklist from "./prompts/roles/skills/designer-ui-checklist.md" with { type: "text" };
import designerA11yCheck from "./prompts/roles/skills/designer-a11y-check.md" with { type: "text" };
import reviewerSecurity from "./prompts/roles/skills/reviewer-security.md" with { type: "text" };
import reviewerSecurityAgents from "./prompts/roles/skills/reviewer-security-agents.md" with { type: "text" };
import { ROLE_IDS, ROLE_MIN_WINDOW, ROLE_SWITCH_REASON_MAX, type ChatMessage, type RoleChangeReason, type RoleId, type RoleInfo, type RoleSessionKind, type RoleSwitchUnavailable, type RoleWrites, type ToolGroupName } from "./protocol.ts";

/** A document of a role (ROLE-186): `skill_read` gives `doc`; the prompt lists `name` with `line`. */
export interface RoleSkill {
  name: string;
  /** What the skill is about, 5-10 words: the prompt's line for it. */
  line: string;
  doc: string;
}

export interface RoleDef {
  id: RoleId;
  name: { ru: string; en: string };
  description: { ru: string; en: string };
  /** The role's text for the system prompt; "" for a base role (the prompt does not grow). */
  text: string;
  /** The text in a read-only review session (`SessionMeta.review`, REL-242); absent: `text`. */
  reviewText?: string;
  /**
   * Tool groups turned on when the role starts (those the session has), as the start groups are (TOOL-173): only when
   * the model's window is over `SMALL_WINDOW`; else they come on demand.
   */
  groups: ToolGroupName[];
  /** What it writes without the `role_limit` reason. */
  writes: RoleWrites;
  skills: RoleSkill[];
  /** Tools only this role has (ROLE-191), in the core while the session works as it; none for a base role. */
  tools: RoleToolName[];
  kinds: RoleSessionKind[];
  defaultFor: RoleSessionKind[];
  /** Refused for a model window below `ROLE_MIN_WINDOW`. */
  largeModel: boolean;
  /** What the role does in 1-2 words, for the list of roles in `role_switch` (ROLE-197). */
  brief: string;
  /**
   * When the agent working as this role should switch (ROLE-197): one line after the role's text, only in a session
   * that has `role_switch`. "" for a base role (its prompt does not grow; the tool's description says when).
   */
  switchHint: string;
}

export const SKILL_READ_TOOL = "skill_read";
export const ROLE_SWITCH_TOOL = "role_switch";

/** Tools a role can have of its own (ROLE-191): `color_contrast` measures WCAG contrast exactly. */
export type RoleToolName = "color_contrast";

/**
 * A role text or skill without its leading HTML comment: the attribution header of a skill adapted from an open source
 * (ROLE-189; the notices are in THIRD_PARTY_NOTICES) is for people, not sent to the model.
 */
export function withoutHeader(text: string): string {
  return text.replace(/^\s*<!--[\s\S]*?-->\s*/, "");
}

/**
 * A role text with `{{#commands}}` parts (ordinary sessions) or `{{#review}}` ones (a read-only review, REL-242: it runs no
 * commands and gets the diff in its task); the other parts go whole.
 */
function roleText(text: string, kind: "commands" | "review"): string {
  return withoutHeader(text).replace(/\{\{#(commands|review)\}\}([\s\S]*?)\{\{\/\1\}\}/g, (_m, k: string, body: string) => (k === kind ? body : ""));
}

/** The registry, in picker order (`ROLE_IDS`). */
export const ROLES: readonly RoleDef[] = [
  {
    id: "companion",
    name: { ru: "Собеседник", en: "Companion" },
    description: { ru: "Разговор, ответы на вопросы, тексты", en: "Conversation, answers, writing" },
    text: "",
    groups: [],
    writes: "any",
    skills: [],
    tools: [],
    kinds: ["chat"],
    defaultFor: ["chat"],
    largeModel: false,
    brief: "talk",
    switchHint: "",
  },
  {
    id: "coder",
    name: { ru: "Кодер", en: "Coder" },
    description: { ru: "Пишет и правит код в проекте", en: "Writes and changes code in the project" },
    text: "",
    groups: [],
    writes: "any",
    skills: [],
    tools: [],
    kinds: ["code", "scratch", "chip"],
    defaultFor: ["code", "scratch", "chip"],
    largeModel: false,
    brief: "code",
    switchHint: "",
  },
  {
    id: "orchestrator",
    name: { ru: "Оркестратор", en: "Orchestrator" },
    description: { ru: "Планирует и раздаёт работу чипам, сам код не пишет", en: "Plans and hands work to chips, writes no code" },
    text: withoutHeader(orchestratorText),
    groups: ["tasks"],
    writes: "any",
    skills: [
      { name: "plan", line: "break the work into tasks, write a chip's brief", doc: withoutHeader(orchestratorPlan) },
      { name: "accept", line: "check a chip's report before you accept it", doc: withoutHeader(orchestratorAccept) },
      { name: "assemble", line: "merge accepted branches, conflicts, the final report", doc: withoutHeader(orchestratorAssemble) },
    ],
    tools: [],
    kinds: ["code"],
    defaultFor: [],
    largeModel: true,
    brief: "runs chips",
    switchHint: "When the user wants you to write the code yourself, or only a review or a plan, switch with `role_switch`.",
  },
  {
    id: "reviewer",
    name: { ru: "Ревьюер", en: "Reviewer" },
    description: { ru: "Проверяет код и пишет отчёт, файлы не меняет", en: "Reviews code and reports, changes no files" },
    text: roleText(reviewerText, "commands"),
    reviewText: roleText(reviewerText, "review"),
    groups: [],
    writes: "none",
    skills: [
      { name: "checklist", line: "what to check in a change, by language", doc: withoutHeader(reviewerChecklist) },
      { name: "report", line: "the review report: findings by severity", doc: withoutHeader(reviewerReport) },
      { name: "security", line: "a security review: what to report, what not", doc: withoutHeader(reviewerSecurity) },
      { name: "security-agents", line: "security of agents, MCP, local daemons, desktop apps", doc: withoutHeader(reviewerSecurityAgents) },
    ],
    tools: ["color_contrast"],
    kinds: ["code", "scratch", "chip"],
    defaultFor: [],
    largeModel: true,
    brief: "review only",
    switchHint: "When the user asks you to fix what you found or to build something, switch with `role_switch`.",
  },
  {
    id: "pm",
    name: { ru: "PM", en: "PM" },
    description: { ru: "Уточняет задачу, пишет требования и план, код не пишет", en: "Clarifies the task, writes requirements and the plan, no code" },
    text: pmText,
    groups: [],
    writes: "plan",
    skills: [
      { name: "clarify", line: "questions before the plan, one at a time", doc: withoutHeader(pmClarify) },
      { name: "write-spec", line: "requirements, acceptance criteria, assumptions, out of scope", doc: withoutHeader(pmWriteSpec) },
      { name: "task-breakdown", line: "tasks sized for one agent, the plan as a file", doc: withoutHeader(pmTaskBreakdown) },
    ],
    tools: [],
    kinds: ["chat", "code", "scratch", "chip"],
    defaultFor: [],
    largeModel: false,
    brief: "plans only",
    switchHint: "When the plan is approved and the user wants it built, switch with `role_switch`.",
  },
  {
    id: "designer",
    name: { ru: "Дизайнер", en: "Designer" },
    description: { ru: "Рисует экраны и схемы по дизайн-системе проекта", en: "Draws screens and diagrams in the project's design system" },
    text: designerText,
    groups: ["drawing", "canvas", "image_gen"],
    writes: "any",
    skills: [
      { name: "design-workflow", line: "design system, plan, variants, self-check, show", doc: withoutHeader(designerWorkflow) },
      { name: "ui-checklist", line: "interface rules to check a screen against", doc: withoutHeader(designerUiChecklist) },
      { name: "a11y-check", line: "contrast, sizes, focus, screen states", doc: withoutHeader(designerA11yCheck) },
    ],
    tools: ["color_contrast"],
    kinds: ["chat", "code", "scratch", "chip"],
    defaultFor: [],
    largeModel: false,
    brief: "screens",
    switchHint: "When the user's request is no longer design work, switch with `role_switch`.",
  },
];

export function isRoleId(id: unknown): id is RoleId {
  return typeof id === "string" && (ROLE_IDS as readonly string[]).includes(id);
}

export function roleDef(id: RoleId): RoleDef {
  return ROLES.find((r) => r.id === id)!;
}

/** The kind of a session for its roles. */
export function sessionKindOf(meta: { chat?: true; scratch?: true; parentId: string | null }): RoleSessionKind {
  if (meta.chat) return "chat";
  if (meta.parentId !== null) return "chip";
  return meta.scratch ? "scratch" : "code";
}

/** The role a session of `kind` starts with and falls back to. */
export function baseRole(kind: RoleSessionKind): RoleId {
  return ROLES.find((r) => r.defaultFor.includes(kind))!.id;
}

/** The window a role check goes by: the model's, or the daemon's default when the model names none. */
export function roleWindow(contextWindow: number): number {
  return contextWindow > 0 ? contextWindow : DEFAULT_CONTEXT_WINDOW;
}

export type RoleRefusal = { reason: "session_kind"; kind: RoleSessionKind } | { reason: "small_model"; window: number; minWindow: number };

/** Why a session of `kind` on a model with `window` cannot work as `id`; null when it can. */
export function roleRefusal(id: RoleId, kind: RoleSessionKind, window: number): RoleRefusal | null {
  const def = roleDef(id);
  if (!def.kinds.includes(kind)) return { reason: "session_kind", kind };
  if (def.largeModel && window < ROLE_MIN_WINDOW) return { reason: "small_model", window, minWindow: ROLE_MIN_WINDOW };
  return null;
}

/** The refusal as text for the model (`start_task` with a role). */
export function roleRefusalText(id: RoleId, refusal: RoleRefusal): string {
  const name = roleDef(id).name.en;
  return refusal.reason === "session_kind"
    ? `The role "${id}" (${name}) is not for a ${refusal.kind} session.`
    : `The role "${id}" (${name}) needs a model with a context window of at least ${refusal.minWindow} tokens; this model has ${refusal.window}.`;
}

/** The role as clients see it (`init.roles`). */
export function roleInfo(def: RoleDef): RoleInfo {
  return {
    id: def.id,
    name: { ...def.name },
    description: { ...def.description },
    kinds: [...def.kinds],
    defaultFor: [...def.defaultFor],
    largeModel: def.largeModel,
    groups: [...def.groups],
    writes: def.writes,
    skills: def.skills.map((k) => k.name),
  };
}

export function roleInfos(): RoleInfo[] {
  return ROLES.map(roleInfo);
}

/**
 * The role's part of the system prompt: its text and the list of its skills; "" for a base role. `canSwitch`: the
 * session has `role_switch` (ROLE-197), so the text ends with the role's line on when to switch.
 */
export function rolePrompt(id: RoleId, canSwitch = false, review = false): string {
  const def = roleDef(id);
  const body = withoutHeader((review ? def.reviewText : undefined) ?? def.text).trim();
  const text = canSwitch && def.switchHint && body ? `${body}\n\n${def.switchHint}` : body;
  if (def.skills.length === 0) return text;
  const lines = def.skills.map((k) => `- \`${k.name}\`: ${k.line}`).join("\n");
  return `${text}\n\nSkills of the role: read one with \`${SKILL_READ_TOOL}\` when the work needs it.\n${lines}`.trim();
}

/** A change of a session's role (ROLE-186): where it stands in the transcript, from what to what, and why. */
export interface RoleChangeRecord {
  /** Transcript index the change stands before: the turns from here on worked as `to`. */
  at: number;
  from: RoleId;
  to: RoleId;
  reason: RoleChangeReason;
  /** With reason `agent` (ROLE-197): the agent's reason. */
  agentReason?: string;
  /** When it applied (ms since epoch). */
  timestamp: number;
}

/** The saved changes that still fit the transcript (`at` within it), in order; anything else is dropped. */
export function restoreRoleChanges(raw: unknown, transcriptLength: number): RoleChangeRecord[] {
  if (!Array.isArray(raw)) return [];
  const out: RoleChangeRecord[] = [];
  for (const r of raw as Record<string, unknown>[]) {
    if (!r || typeof r !== "object") continue;
    const { at, from, to, reason, timestamp, agentReason } = r;
    if (!isRoleId(from) || !isRoleId(to) || (reason !== "user" && reason !== "small_model" && reason !== "agent" && reason !== "words")) continue;
    if (typeof at !== "number" || !Number.isInteger(at) || at < 0 || at > transcriptLength) continue;
    if (typeof timestamp !== "number" || !Number.isFinite(timestamp)) continue;
    if (out.length > 0 && at < out.at(-1)!.at) continue;
    out.push({ at, from, to, reason, timestamp, ...(reason === "agent" && typeof agentReason === "string" ? { agentReason } : {}) });
  }
  return out;
}

/** A change as a transcript entry. */
export function roleChangeMessage(r: RoleChangeRecord): ChatMessage {
  return { role: "roleChange", from: r.from, to: r.to, reason: r.reason, ...(r.agentReason !== undefined ? { agentReason: r.agentReason } : {}), timestamp: r.timestamp };
}

/** The refusal as the error of `create` and `setRole` (`role_unavailable`). */
export function roleUnavailable(id: RoleId, refusal: RoleRefusal): DaemonError {
  return new DaemonError("role_unavailable", { role: id, ...refusal });
}

/** The params of `role_unavailable` as data (`roleSwitchResolved.unavailable`, ROLE-199). */
export function roleUnavailableParams(id: RoleId, refusal: RoleRefusal): RoleSwitchUnavailable {
  return { role: id, ...refusal };
}

/**
 * How many rights a role has (ROLE-197, SPEC 6.18), from the registry: by what it writes without asking (`writes`:
 * `none` 0 < `plan` 1 < `any` 2), and a role that starts chips (the `tasks` group: Оркестратор) one more, since its
 * chips write code of their own. Companion, Coder and Designer are equal.
 */
export function roleRank(id: RoleId): number {
  const def = roleDef(id);
  const writes = def.writes === "none" ? 0 : def.writes === "plan" ? 1 : 2;
  return writes + (def.groups.includes("tasks") ? 1 : 0);
}

/** Whether `to` has more rights than `from` (`roleRank`): the agent's switch to it asks the user (ROLE-197). */
export function roleWider(from: RoleId, to: RoleId): boolean {
  return roleRank(to) > roleRank(from);
}

/** The roles a session of `kind` on a model with `window` can work as (ROLE-197), in registry order. */
export function availableRoles(kind: RoleSessionKind, window: number): RoleId[] {
  return ROLES.filter((r) => roleRefusal(r.id, kind, window) === null).map((r) => r.id);
}

/**
 * A `role_switch` reason as the daemon keeps it: one line, trimmed, at most `ROLE_SWITCH_REASON_MAX` characters. Counted
 * and cut by code points (ROLE-200): a cut never splits a surrogate pair.
 */
export function roleSwitchReason(raw: unknown): string {
  const line = typeof raw === "string" ? raw.replace(/\s+/g, " ").trim() : "";
  const chars = Array.from(line);
  return chars.length > ROLE_SWITCH_REASON_MAX ? `${chars.slice(0, ROLE_SWITCH_REASON_MAX - 1).join("").trimEnd()}…` : line;
}
