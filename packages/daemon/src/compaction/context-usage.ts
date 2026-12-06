// How full a session's context window is, by category (PANEL-090): the «Контекст» block of the right panel.
// The total is the fill the automatic compaction goes by (`measureFill`: the server's count of the last reply
// plus an estimate of what came after it); the split of that total is an estimate of each part of the request
// the model gets (after compaction and cut results, Code Mode's tools as they go), scaled so the parts add up
// to the total.
import type { AgentMessage } from "@mariozechner/pi-agent-core";
import type { ContextCategories, ContextUsage, ToolGroupUsage } from "../protocol.ts";
import { estimateMessage, estimateOverhead, estimateText } from "./core.ts";

type ToolDef = { name: string; description?: string; parameters?: unknown };

export interface ContextUsageInput {
  /** What the model gets of the transcript (compactions and cut results applied). */
  view: readonly AgentMessage[];
  systemPrompt: string;
  /** The session's own tools as they go to the model. */
  tools: readonly ToolDef[];
  /** The MCP tools as they go to the model (Code Mode: `mcp_search`, `mcp_describe`, `script`). */
  mcpTools: readonly ToolDef[];
  /** Fill of the next request, tokens (`measureFill`). */
  tokens: number;
  /** The model's window, tokens. */
  window: number;
  /** Threshold of the automatic compaction, percent of the window. */
  threshold: number;
  /** Fill at which the automatic compaction runs, tokens, when not the threshold's (less: room for the reply). */
  autoCompactAt?: number;
  /** The memory digest inside `systemPrompt` (MEM-128): its part of the prompt's tokens is `memory`. */
  memory?: string;
  /** The tool groups that are on (TOOL-173), each with its estimate: passed on as they are. */
  groups?: ToolGroupUsage[];
}

/** The parts of the used tokens, in the order clients draw them. */
const USED: readonly (keyof ContextCategories)[] = ["messages", "toolOutput", "tools", "mcpTools", "systemPrompt"];

export function contextUsage(input: ContextUsageInput): ContextUsage {
  const used = Math.max(0, Math.round(input.tokens));
  const window = Math.max(0, Math.round(input.window));
  const estimates: Record<string, number> = { messages: 0, toolOutput: 0, tools: 0, mcpTools: 0, systemPrompt: 0 };
  for (const m of input.view) estimates[m.role === "toolResult" ? "toolOutput" : "messages"]! += estimateMessage(m);
  estimates.tools = input.tools.length > 0 ? estimateOverhead("", input.tools) : 0;
  estimates.mcpTools = input.mcpTools.length > 0 ? estimateOverhead("", input.mcpTools) : 0;
  estimates.systemPrompt = Math.ceil(estimateText(input.systemPrompt));
  const parts = share(
    USED.map((k) => estimates[k]!),
    used,
  );
  // The first whole fill the compaction runs at (`fill >= level`).
  const atThreshold = Math.ceil((window * input.threshold) / 100);
  const autoCompactAt = input.autoCompactAt !== undefined ? Math.max(0, Math.min(atThreshold, Math.ceil(input.autoCompactAt))) : atThreshold;
  // The buffer is what the threshold keeps back; what the used tokens took of it is no longer there.
  const buffer = Math.max(0, Math.min(window - autoCompactAt, window - used));
  const categories = Object.fromEntries(USED.map((k, i) => [k, parts[i]!])) as Omit<ContextCategories, "buffer" | "free">;
  const out: ContextUsage = {
    window,
    tokens: used,
    threshold: input.threshold,
    autoCompactAt,
    categories: { ...categories, buffer, free: Math.max(0, window - used - buffer) },
  };
  // The digest's part of the system prompt's share, in the same scale (MEM-128).
  if (input.memory && estimates.systemPrompt > 0) {
    out.memory = Math.min(categories.systemPrompt, Math.round((categories.systemPrompt * Math.ceil(estimateText(input.memory))) / estimates.systemPrompt));
  }
  if (input.groups && input.groups.length > 0) out.groups = input.groups.map((g) => ({ ...g }));
  return out;
}

/**
 * `total` split in proportion to `weights`, whole numbers that add up to it (largest remainder). All weights
 * zero: the whole total goes to the first part.
 */
export function share(weights: readonly number[], total: number): number[] {
  const sum = weights.reduce((a, b) => a + b, 0);
  if (weights.length === 0) return [];
  if (sum <= 0) return weights.map((_, i) => (i === 0 ? total : 0));
  const exact = weights.map((w) => (w * total) / sum);
  const out = exact.map(Math.floor);
  let left = total - out.reduce((a, b) => a + b, 0);
  const order = exact.map((x, i) => ({ i, r: x - Math.floor(x) })).sort((a, b) => b.r - a.r || a.i - b.i);
  for (let k = 0; left > 0; k = (k + 1) % order.length, left--) out[order[k]!.i]!++;
  return out;
}

/** Whether two usages are the same (no event for an update that changes nothing). */
export function sameContextUsage(a: ContextUsage | undefined, b: ContextUsage | undefined): boolean {
  if (!a || !b) return a === b;
  if (a.window !== b.window || a.tokens !== b.tokens || a.threshold !== b.threshold || a.autoCompactAt !== b.autoCompactAt) return false;
  if (a.memory !== b.memory) return false;
  return (Object.keys(a.categories) as (keyof ContextCategories)[]).every((k) => a.categories[k] === b.categories[k]);
}
