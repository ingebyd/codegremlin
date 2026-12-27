// The chip proposal tool of a root session (CHAT-099, DESIGN-SPEC 5.5 element 04): propose_chip. The model
// suggests moving a piece of work into a chip without starting it; the user starts it or dismisses it from the
// card (`chipProposalReply`). The call returns at once: the turn does not wait for the decision.
import type { AgentTool } from "@mariozechner/pi-agent-core";
import { Type } from "typebox";
import type { ChipProposal } from "../protocol.ts";
import { textResult, throwIfAborted } from "./common.ts";

export const PROPOSE_CHIP_TOOL = "propose_chip";
/** Longest title, in characters (code points): it names the chip and is one line of the card. */
export const MAX_PROPOSAL_TITLE = 80;
/** Longest brief, in characters: the chip's whole task. */
export const MAX_PROPOSAL_BRIEF = 20_000;

/** What the proposal tool needs from the session manager. */
export interface ChipProposalHost {
  /** Keeps a pending proposal of session `sessionId`, made by the call `toolCallId`, and tells the clients. */
  proposeChip(sessionId: string, toolCallId: string, title: string, brief: string): ChipProposal;
}

const params = Type.Object({
  title: Type.String({ description: `Short name of the task, a few words, at most ${MAX_PROPOSAL_TITLE} characters` }),
  brief: Type.String({ description: "The task for the chip, standing alone: goal, files, constraints, how to check, what to report" }),
});

/** The title and brief as the daemon keeps them. Throws an error the model reads (as the tool's error result). */
export function checkProposal(args: { title: unknown; brief: unknown }): { title: string; brief: string } {
  const title = typeof args.title === "string" ? args.title.replace(/\s+/g, " ").trim() : "";
  if (!title) throw new Error("propose_chip: `title` must not be empty");
  const length = [...title].length;
  if (length > MAX_PROPOSAL_TITLE) throw new Error(`propose_chip: \`title\` is ${length} characters, keep it within ${MAX_PROPOSAL_TITLE}`);
  const brief = typeof args.brief === "string" ? args.brief.trim() : "";
  if (!brief) throw new Error("propose_chip: `brief` must not be empty");
  if (brief.length > MAX_PROPOSAL_BRIEF) throw new Error(`propose_chip: \`brief\` is longer than ${MAX_PROPOSAL_BRIEF} characters`);
  return { title, brief };
}

/** The `propose_chip` tool bound to session `sessionId`. */
export function createProposeChipTool(host: ChipProposalHost, sessionId: string): AgentTool<typeof params, { proposalId: string }> {
  return {
    name: PROPOSE_CHIP_TOOL,
    label: "Propose chip",
    description:
      "Suggest to the user that a separate piece of work runs as a background task (a chip: another agent in its own " +
      "git worktree, or right in your folder without git commits) without starting it. The user sees a card and starts it or not; you do not wait for the answer. " +
      "The brief must stand alone, the chip does not see this conversation.",
    parameters: params,
    executionMode: "sequential",
    async execute(toolCallId, args, signal) {
      throwIfAborted(signal);
      const { title, brief } = checkProposal(args);
      const proposal = host.proposeChip(sessionId, toolCallId, title, brief);
      return textResult(
        `Proposed to the user as a background task: «${proposal.title}». They decide whether to start it; ` +
          "do not start it yourself and do not wait for the answer.",
        { proposalId: proposal.id },
      );
    },
  };
}
