// `tools_enable` (TOOL-173, SPEC 6.15): the model turns on a tool group of its session. The result is the group's
// rules; its tools are in the request from the model's next step and stay until the session ends. It grants nothing:
// each call of a group's tool passes the permission check of the session's mode like any other.
import type { AgentTool } from "@mariozechner/pi-agent-core";
import { Type } from "typebox";
import type { ToolGroupName } from "../protocol.ts";
import { TOOLS_ENABLE_TOOL } from "../tool-groups.ts";
import { textResult, throwIfAborted } from "./common.ts";

export interface ToolsEnableHost {
  /**
   * Turns on group `name` of session `sessionId`. Returns the group's rules, or `already` when it was on. Throws an
   * error the model reads for an unknown group or one the session does not have.
   */
  enableToolGroup(sessionId: string, name: string): { group: ToolGroupName; doc: string; already: boolean };
}

/**
 * What a `tools_enable` result keeps: the group, and whether its rules are in the result (the prompt then has none).
 * `chars`: the length of the result's text as given, so a result a cut or a compaction shortened no longer counts.
 */
export interface ToolsEnableDetails {
  group: ToolGroupName;
  doc: boolean;
  chars?: number;
}

const params = Type.Object({ name: Type.String({ description: "The group's name" }) });

/** The tool bound to session `sessionId`; `groups`: the session's groups now, named in the description. */
export function createToolsEnableTool(host: ToolsEnableHost, sessionId: string, groups: readonly string[]): AgentTool<typeof params, ToolsEnableDetails> {
  return {
    name: TOOLS_ENABLE_TOOL,
    label: "Enable tools",
    description: `Turn on a group of tools for the rest of the session: its tools come from your next step, the result gives its rules. Groups: ${groups.join(", ")}.`,
    parameters: params,
    executionMode: "sequential",
    async execute(_id, args, signal) {
      throwIfAborted(signal);
      const { group, doc, already } = host.enableToolGroup(sessionId, typeof args.name === "string" ? args.name.trim() : "");
      if (already) return textResult(`The group "${group}" is already on: its tools are there and its rules were given before.`, { group, doc: false });
      const text = `The group "${group}" is on: its tools are there from your next step.\n\n${doc}`;
      return textResult(text, { group, doc: true, chars: text.length });
    },
  };
}
