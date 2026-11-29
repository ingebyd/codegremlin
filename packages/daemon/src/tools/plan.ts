// The plan tool of a session (CHAT-098, DESIGN-SPEC 5.5 element 01): update_plan.
import type { AgentTool } from "@mariozechner/pi-agent-core";
import { Type } from "typebox";
import type { PlanStep, PlanStepStatus } from "../protocol.ts";
import { textResult, throwIfAborted } from "./common.ts";

export const UPDATE_PLAN_TOOL = "update_plan";
/** At most this many steps: a plan is a short list the user reads at a glance. */
export const MAX_PLAN_STEPS = 12;
/** A step's text, at most this many characters. */
export const MAX_STEP_TEXT = 200;

const STATUSES: readonly PlanStepStatus[] = ["pending", "in_progress", "done"];

/** What the plan tool needs from the session manager. */
export interface PlanHost {
  /** Replaces the session's plan with `steps` (checked) and tells the clients. */
  setPlan(sessionId: string, toolCallId: string, steps: PlanStep[]): void;
}

const params = Type.Object({
  steps: Type.Array(
    Type.Object({
      text: Type.String({ description: "The step, a few words" }),
      status: Type.Union([Type.Literal("pending"), Type.Literal("in_progress"), Type.Literal("done")]),
    }),
    { minItems: 1, maxItems: MAX_PLAN_STEPS, description: `The whole plan, 1-${MAX_PLAN_STEPS} steps in order` },
  ),
});

/**
 * Checks the arguments beyond the schema: 1-12 steps, each with a text that is not blank (trimmed, at most 200
 * characters) and a known status. Throws an error the model reads (as the tool's error result).
 */
export function checkPlan(args: { steps: unknown }): PlanStep[] {
  if (!Array.isArray(args.steps)) throw new Error(`update_plan: \`steps\` must be a list of 1-${MAX_PLAN_STEPS} steps`);
  const n = args.steps.length;
  if (n < 1 || n > MAX_PLAN_STEPS) throw new Error(`update_plan: give 1-${MAX_PLAN_STEPS} steps, got ${n}`);
  return args.steps.map((raw, i) => {
    const step = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
    const text = typeof step.text === "string" ? step.text.replace(/\s+/g, " ").trim() : "";
    if (!text) throw new Error(`update_plan: step ${i + 1} has no text`);
    if (text.length > MAX_STEP_TEXT) throw new Error(`update_plan: step ${i + 1} is longer than ${MAX_STEP_TEXT} characters`);
    const status = step.status as PlanStepStatus;
    if (!STATUSES.includes(status)) throw new Error(`update_plan: step ${i + 1} needs status pending, in_progress or done`);
    return { text, status };
  });
}

/** What the model reads back: how far the plan is. */
export function planText(steps: readonly PlanStep[]): string {
  const done = steps.filter((s) => s.status === "done").length;
  const current = steps.find((s) => s.status === "in_progress");
  return `Plan updated: ${done} of ${steps.length} done${current ? `, now: ${current.text}` : ""}.`;
}

/** The `update_plan` tool bound to session `sessionId`. */
export function createPlanTool(host: PlanHost, sessionId: string): AgentTool<typeof params, { plan: PlanStep[] }> {
  return {
    name: UPDATE_PLAN_TOOL,
    label: "Update plan",
    description:
      "Show the user your plan for multi-step work as a list of steps with statuses (pending, in_progress, done). " +
      "Each call replaces the whole plan: send every step. Update it as you go (mark a step in_progress when you start it, " +
      "done when it is finished). Skip it for simple one-step work.",
    parameters: params,
    executionMode: "sequential",
    async execute(toolCallId, args, signal) {
      throwIfAborted(signal);
      const steps = checkPlan(args);
      host.setPlan(sessionId, toolCallId, steps);
      return textResult(planText(steps), { plan: steps });
    },
  };
}
