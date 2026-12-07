// Tool groups on demand (TOOL-173): the groups the daemon knows, in its order (`TOOL_GROUP_NAMES` of the protocol,
// which the client does not export as a value). The record makes the compiler name a group the daemon adds.
import { supportsCanvasTools, supportsImageGen, type ContextUsage, type ProtocolState, type ToolGroupName } from "@code-gremlin/client";

const GROUPS = { browser: true, web: true, drawing: true, canvas: true, tasks: true, memory: true, dev_server: true, image_gen: true } as const satisfies Record<ToolGroupName, true>;

/** Every group, in the protocol's order. */
export const TOOL_GROUPS = Object.keys(GROUPS) as ToolGroupName[];

/**
 * The groups a daemon of protocol `protocol` knows: `canvas` from protocol 40 (CNV-171), `image_gen` from 49 (IMG-202);
 * an older one refuses them.
 */
export function toolGroupsOf(protocol: ProtocolState | null): ToolGroupName[] {
  return TOOL_GROUPS.filter((g) => (g !== "canvas" || supportsCanvasTools(protocol)) && (g !== "image_gen" || supportsImageGen(protocol)));
}

/** A group of the session in «Среда»: its tokens when the daemon measured them. */
export interface SessionToolGroup {
  name: ToolGroupName;
  tokens?: number;
}

/**
 * The session's enabled groups: from the daemon's measurement (`context.groups`, none in it when no group that is on has
 * its tools now, such as web while it is off), else (no measurement yet) the names of `toolGroups` without tokens.
 */
export function sessionToolGroups(toolGroups: readonly ToolGroupName[] | undefined, context: ContextUsage | undefined): SessionToolGroup[] {
  if (context) return (context.groups ?? []).map((g) => ({ name: g.name, tokens: g.tokens }));
  return (toolGroups ?? []).map((name) => ({ name }));
}
