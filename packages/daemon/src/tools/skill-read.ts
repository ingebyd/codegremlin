// `skill_read` (ROLE-186, SPEC 6.18): the model reads a skill of its session's role, a document embedded in the daemon.
// Only a role with skills has the tool; the role's prompt lists the skills. It only reads: never asked about.
import type { AgentTool } from "@mariozechner/pi-agent-core";
import { Type } from "typebox";
import type { RoleId } from "../protocol.ts";
import { SKILL_READ_TOOL } from "../roles.ts";
import { textResult, throwIfAborted } from "./common.ts";

export interface SkillReadHost {
  /** The skill `name` of session `sessionId`'s role now. Throws an error the model reads for one the role has not. */
  readRoleSkill(sessionId: string, name: string): { role: RoleId; skill: string; doc: string };
}

export interface SkillReadDetails {
  role: RoleId;
  skill: string;
}

const params = Type.Object({ name: Type.String({ description: "The skill's name" }) });

/** The tool bound to session `sessionId`; `skills`: its role's skills, named in the description. */
export function createSkillReadTool(host: SkillReadHost, sessionId: string, skills: readonly string[]): AgentTool<typeof params, SkillReadDetails> {
  return {
    name: SKILL_READ_TOOL,
    label: "Read skill",
    description: `Read a skill of your role: how to do a part of its work. Skills: ${skills.join(", ")}.`,
    parameters: params,
    executionMode: "sequential",
    async execute(_id, args, signal) {
      throwIfAborted(signal);
      const { role, skill, doc } = host.readRoleSkill(sessionId, typeof args.name === "string" ? args.name.trim() : "");
      return textResult(doc.trim(), { role, skill });
    },
  };
}
