// Chip tools of a root session (SPEC 5.2): start_task, message_task, list_tasks.
import type { AgentTool } from "@mariozechner/pi-agent-core";
import { Type } from "typebox";
import { DaemonError } from "../errors.ts";
import { ROLES } from "../roles.ts";
import type { SessionMeta, WebTaintSource } from "../protocol.ts";
import { textResult, throwIfAborted } from "./common.ts";

/** Active chips (queued, running, waiting) a session may have at once (SPEC 5.2). */
export const MAX_ACTIVE_TASKS = 4;

/** What the chip tools need from the session manager. `parentId` is the calling session. */
export interface TaskHost {
  /** `signal`: the parent's turn stopped while the chip is being created cancels it (an error, nothing left). */
  startTask(parentId: string, input: { title: string; brief: string; model?: string; groups?: readonly string[]; role?: string }, signal?: AbortSignal): Promise<SessionMeta>;
  /**
   * `steered`: the chip was running and reads the message after its current step; else a new turn. `answered`:
   * the chip was waiting for this session's answer (`ask_parent`, TALK-121) and got the message as that answer.
   */
  messageTask(parentId: string, id: string, text: string): { task: SessionMeta; steered: boolean; answered?: boolean };
  listTasks(parentId: string): SessionMeta[];
  /** `list_tasks` showed these chips' results (WEB-137): the web data they carry, now in the caller's context. */
  tasksListed?(parentId: string, ids: readonly string[]): WebTaintSource[] | undefined;
}

const startParams = Type.Object({
  title: Type.String({ description: "Short name of the task, a few words" }),
  brief: Type.String({
    description:
      "Self-contained description of the task: goal, files, constraints, how to check. The task does not see this conversation.",
  }),
  model: Type.Optional(Type.String({ description: "Model id for the task. Default: the model the user picked for tasks (usually this session's model)" })),
  groups: Type.Optional(Type.Array(Type.String(), { description: "Tool groups the task needs from its start, e.g. [\"browser\"]" })),
  role: Type.Optional(
    Type.String({
      description: `The task's role: ${ROLES.filter((r) => r.kinds.includes("chip"))
        .map((r) => `${r.id}${r.defaultFor.includes("chip") ? " (default)" : ""}`)
        .join(", ")}`,
    }),
  ),
});

const messageParams = Type.Object({
  id: Type.String({ description: "Task id from start_task or list_tasks" }),
  text: Type.String({ description: "Message to the task" }),
});

const listParams = Type.Object({});

/** The three chip tools bound to session `sessionId`. Chips never get them (one level of nesting). */
export function createTaskTools(host: TaskHost, sessionId: string): AgentTool<any>[] {
  const start: AgentTool<typeof startParams, { id: string; branch: string | null }> = {
    name: "start_task",
    label: "Start task",
    description:
      "Start a background task (a chip): a separate agent in its own git worktree and branch, from this session's HEAD (in a folder without git commits it works right in this session's folder). " +
      "Returns its id at once; when its turn ends you get a message with its result. The task does not see this conversation.",
    parameters: startParams,
    executionMode: "sequential",
    async execute(_id, { title, brief, model, groups, role }, signal) {
      throwIfAborted(signal);
      const meta = await call(() => host.startTask(sessionId, { title, brief, model, ...(groups ? { groups } : {}), ...(role !== undefined ? { role } : {}) }, signal));
      const where = meta.branch ? `branch ${meta.branch}, worktree ${meta.worktree ?? meta.cwd}` : `folder ${meta.cwd}`;
      return textResult(
        `Started task "${meta.title}" (id ${meta.id}) on ${where}. It runs on its own: do not wait or poll, ` +
          `you will get a message when its turn ends.`,
        { id: meta.id, branch: meta.branch },
      );
    },
  };
  const message: AgentTool<typeof messageParams, { id: string }> = {
    name: "message_task",
    label: "Message task",
    description:
      "Send a message to one of your tasks. A running task reads it after its current step; a finished one starts a new turn. " +
      "When the task asked you a question (it waits for your answer), your message is the answer.",
    parameters: messageParams,
    async execute(_id, { id, text }, signal) {
      throwIfAborted(signal);
      const { task, steered, answered } = call(() => host.messageTask(sessionId, id, text));
      if (answered) return textResult(`Answered the question of task "${task.title}". It goes on with your answer; you will get a message when its turn ends.`, { id: task.id });
      const what = steered ? "It reads it after its current step." : "It starts a new turn.";
      return textResult(`Sent to task "${task.title}". ${what} You will get a message when its turn ends.`, { id: task.id });
    },
  };
  const list: AgentTool<typeof listParams, { count: number; web?: WebTaintSource[] }> = {
    name: "list_tasks",
    label: "List tasks",
    description: "List your tasks with their status, branch and latest result.",
    parameters: listParams,
    async execute(_id, _params, signal) {
      throwIfAborted(signal);
      const tasks = host.listTasks(sessionId);
      if (tasks.length === 0) return textResult("No tasks yet.", { count: 0 });
      const lines = tasks.map((t) => {
        const head = `- ${t.id} "${t.title}": ${t.status}${t.status === "waiting" ? (t.questionRequest?.to === "parent" ? " (for your answer to its question)" : t.questionRequest ? " (for the user's answer)" : " (for the user's permission)") : ""}${t.branch ? `, branch ${t.branch}` : ""}`;
        const error = t.status === "error" && t.error ? `\n  error: ${t.error.code}${t.error.detail ? ` (${t.error.detail})` : ""}` : "";
        const recap = t.recap ? `\n  result: ${t.recap.replace(/\n/g, "\n    ")}` : "";
        return head + error + recap;
      });
      // Results of chips with web data bring it along (WEB-137): kept in the details, found again after a compaction.
      const web = host.tasksListed?.(sessionId, tasks.filter((t) => t.recap).map((t) => t.id));
      return textResult(lines.join("\n"), { count: tasks.length, ...(web ? { web } : {}) });
    },
  };
  return [start, message, list];
}

/** Runs a host call; daemon errors become text the model understands. */
function call<T>(fn: () => T): T {
  try {
    const out = fn();
    if (out instanceof Promise) return out.catch((err: unknown) => Promise.reject(explain(err))) as T;
    return out;
  } catch (err) {
    throw explain(err);
  }
}

function explain(err: unknown): Error {
  if (!(err instanceof DaemonError)) return err instanceof Error ? err : new Error(String(err));
  const p = err.params ?? {};
  switch (err.code) {
    case "not_git_repo":
      return new Error(`Cannot start a task: ${p.path} is not in a git repository (tasks work in their own git worktree).`);
    case "no_commits":
      return new Error(`Cannot start a task: the repository at ${p.path} has no commits to branch from.`);
    case "worktree_missing":
      return new Error(`The worktree ${p.path} is gone.`);
    case "shutting_down":
      return new Error("The daemon is stopping and takes no new work.");
    case "text_required":
      return new Error("The message is empty.");
    case "prompt_required":
      return new Error("The brief is empty: describe the task.");
    case "unknown_session":
      return new Error(`Unknown session ${p.id}.`);
    default:
      return new Error(err.detail ? `${err.code}: ${err.detail}` : err.code);
  }
}
