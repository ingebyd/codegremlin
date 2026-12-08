// Background subagents of a session (CHIP-217): start_subagent, list_subagents. A subagent is a helper agent in the
// session's own folder (no worktree, branch or session of its own); its final reply comes back as a message.
import type { AgentTool } from "@mariozechner/pi-agent-core";
import { Type } from "typebox";
import { ROLES } from "../roles.ts";
import type { SubagentInfo } from "../protocol.ts";
import { textResult, throwIfAborted } from "./common.ts";

export const START_SUBAGENT_TOOL = "start_subagent";
export const LIST_SUBAGENTS_TOOL = "list_subagents";

/** Subagents of one session that run at once; more wait in its queue. */
export const MAX_RUNNING_SUBAGENTS = 4;
/** Active subagents (queued or running) of one session: one more is refused. */
export const MAX_ACTIVE_SUBAGENTS = 8;

/** The roles a subagent can work as: those of a chip. */
export const SUBAGENT_ROLES = ROLES.filter((r) => r.kinds.includes("chip")).map((r) => r.id);

/** What the tools need from the session manager. `parentId` is the calling session. */
export interface SubagentHost {
  /** Starts a subagent and returns it at once (queued or running). Errors are plain text for the model. */
  startSubagent(parentId: string, input: { brief: string; role?: string; groups?: readonly string[] }): SubagentInfo;
  /** The session's subagents, oldest first (the latest finished ones and every active one). */
  listSubagents(parentId: string): SubagentInfo[];
}

const startParams = Type.Object({
  brief: Type.String({
    description:
      "Self-contained job for the subagent: goal, files to read or change, constraints, what to report. It does not see this conversation.",
  }),
  role: Type.Optional(Type.String({ description: `The subagent's role: ${SUBAGENT_ROLES.map((r) => (r === "coder" ? `${r} (default)` : r)).join(", ")}` })),
  groups: Type.Optional(Type.Array(Type.String(), { description: "Tool groups the subagent needs from its start, e.g. [\"web\"]" })),
});

const listParams = Type.Object({});

/** The two subagent tools bound to session `sessionId`. Chips and subagents never get them. */
export function createSubagentTools(host: SubagentHost, sessionId: string): AgentTool<any>[] {
  const start: AgentTool<typeof startParams, { id: string; name: string }> = {
    name: START_SUBAGENT_TOOL,
    label: "Start subagent",
    description:
      "Start a background subagent: a helper agent in this session's folder (no branch of its own) for a check, research, " +
      "a review lens or a small independent edit. Returns its name at once; when it finishes you get a message with its report. " +
      "It does not see this conversation. Never give two subagents the same files to edit: they share one folder.",
    parameters: startParams,
    executionMode: "sequential",
    async execute(_id, { brief, role, groups }, signal) {
      throwIfAborted(signal);
      const sub = host.startSubagent(sessionId, { brief, ...(role !== undefined ? { role } : {}), ...(groups ? { groups } : {}) });
      const when = sub.status === "queued" ? "It waits for a free slot, then works" : "It works";
      return textResult(
        `Started subagent "${sub.name}" (id ${sub.id}). ${when} on its own: do not wait or poll, ` +
          `you will get a message starting with [from subagent "${sub.name}" ...] with its report.`,
        { id: sub.id, name: sub.name },
      );
    },
  };
  const list: AgentTool<typeof listParams, { count: number }> = {
    name: LIST_SUBAGENTS_TOOL,
    label: "List subagents",
    description: "List your subagents with their status. Their reports come as messages, not here.",
    parameters: listParams,
    async execute(_id, _params, signal) {
      throwIfAborted(signal);
      const subs = host.listSubagents(sessionId);
      if (subs.length === 0) return textResult("No subagents yet.", { count: 0 });
      const lines = subs.map((s) => `- ${s.id} "${s.name}": ${s.status}`);
      return textResult(lines.join("\n"), { count: subs.length });
    },
  };
  return [start, list];
}
