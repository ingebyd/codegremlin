// Tool calls of a session by tool (PANEL-091, the «Инструменты» block), counted from the session's transcript
// on the client. Counted as the transcript shows them: every call row is one call, a failed or stopped one too.
// A `script` call is one call of `script`, and each call the script made counts under its own tool as well
// (the script's block lists them as rows of their own). An MCP tool goes by `server/tool`. A `chapter` call
// (PANEL-092) is not counted: the transcript draws no row for it.
import type { McpToolRef, ToolCallState } from "@code-gremlin/client";

export interface ToolCount {
  name: string;
  count: number;
}

export interface ToolCounts {
  total: number;
  /** Most called first; equal counts by name. */
  tools: ToolCount[];
}

/** «github/list_issues» for an MCP tool, the tool's own name otherwise. */
export function toolLabel(name: string, mcp?: McpToolRef): string {
  return mcp ? `${mcp.server}/${mcp.tool}` : name;
}

export function countToolCalls(toolCalls: Readonly<Record<string, ToolCallState>>): ToolCounts {
  const counts = new Map<string, number>();
  const add = (name: string) => counts.set(name, (counts.get(name) ?? 0) + 1);
  for (const call of Object.values(toolCalls)) {
    if (call.name === "chapter" && !call.mcp) continue;
    add(toolLabel(call.name, call.mcp));
    for (const nested of call.calls ?? []) add(toolLabel(nested.name, nested.mcp));
  }
  const tools = [...counts].map(([name, count]) => ({ name, count }));
  tools.sort((a, b) => b.count - a.count || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { total: tools.reduce((n, x) => n + x.count, 0), tools };
}
