// `role_switch` (ROLE-197, SPEC 6.18): the agent changes its session's role when the conversation turns to another
// role's work. A role with no more rights (`roleWider`) applies from the next turn at once; one with more asks the user
// first (`RoleSwitchRequest`), in every permission mode. Only a root session with two or more roles it can have gets
// the tool; chips keep the role their parent gave them.
import type { AgentTool } from "@mariozechner/pi-agent-core";
import { Type } from "typebox";
import type { RoleId } from "../protocol.ts";
import { roleDef, ROLE_SWITCH_TOOL } from "../roles.ts";
import { textResult, throwIfAborted } from "./common.ts";

/** What a `role_switch` did: the role the next turn works as, and whether the user was asked. */
export interface RoleSwitchDetails {
  from: RoleId;
  to: RoleId;
  /**
   * `asked`: the user said yes on the card; `applied`: no ask (no more rights); `same`: nothing to change; `user`: the
   * user said yes, then chose `to` themselves before the turn went on; `replaced`: no ask, but the user chose `to`
   * themselves, or a model that drops it, while the switch was being saved (ROLE-199).
   */
  how: "asked" | "applied" | "same" | "user" | "replaced";
}

export interface RoleSwitchHost {
  /**
   * Switches session `sessionId` to `role` from the next turn, asking the user first when the role has more rights.
   * Resolves with what it did; throws an error the model reads for an unknown or unfit role, an empty reason, the
   * user's no, a stopped turn.
   */
  switchRole(sessionId: string, toolCallId: string, role: string, reason: unknown, signal?: AbortSignal): Promise<RoleSwitchDetails>;
}

const params = Type.Object({
  role: Type.String(),
  reason: Type.String({ description: "Why, one sentence for the user" }),
});

/** The tool bound to session `sessionId`; `roles`: the roles it can have now, listed in the description. */
export function createRoleSwitchTool(host: RoleSwitchHost, sessionId: string, roles: readonly RoleId[]): AgentTool<typeof params, RoleSwitchDetails> {
  const list = roles.map((r) => `${r} (${roleDef(r).brief})`).join(", ");
  return {
    name: ROLE_SWITCH_TOOL,
    label: "Switch role",
    description:
      `Switch your role when the work turns to another role's. Roles: ${list}. From the next turn; more rights ask the user.`,
    parameters: params,
    executionMode: "sequential",
    async execute(toolCallId, args, signal) {
      throwIfAborted(signal);
      const role = typeof args.role === "string" ? args.role.trim() : "";
      const d = await host.switchRole(sessionId, toolCallId, role, args.reason, signal);
      const name = roleDef(d.to).name.en;
      if (d.how === "same") return textResult(`You already work as ${name} (${d.to}) from the next turn; nothing changed.`, d);
      if (d.how === "user") return textResult(`The user agreed, then chose ${name} (${d.to}) themselves: from the next turn you work as ${name}.`, d);
      if (d.how === "replaced") return textResult(`The user changed the role or the model meanwhile: from the next turn you work as ${name} (${d.to}).`, d);
      const asked = d.how === "asked" ? "The user agreed. " : "";
      return textResult(`${asked}From the next turn you work as ${name} (${d.to}). Finish this reply in your current role.`, d);
    },
  };
}
