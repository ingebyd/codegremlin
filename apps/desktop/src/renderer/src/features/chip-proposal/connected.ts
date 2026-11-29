// The open session's chip proposals, connected to the daemon client (CHAT-099).
import { useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { CommandError } from "@code-gremlin/client";
import { useDaemonClient, useSession } from "@code-gremlin/client/react";
import { chipStartError } from "@/features/chips/startChip";
import type { ChipProposalActions } from "./ChipProposalCard";

const NONE: never[] = [];

/** The proposals of session `sessionId` and the answer to one, for the cards of its transcript. */
export function useChipProposalActions(sessionId: string): ChipProposalActions {
  const { t } = useTranslation();
  const client = useDaemonClient();
  const proposals = useSession(sessionId)?.chipProposals ?? NONE;
  const reply = useCallback(
    async (proposalId: string, action: "start" | "dismiss"): Promise<true | string> => {
      try {
        await client.chipProposalReply(sessionId, proposalId, action);
        return true;
      } catch (err) {
        return chipProposalError(err, t);
      }
    },
    [client, sessionId, t],
  );
  return useMemo(() => ({ proposals, reply }), [proposals, reply]);
}

/** The text of a failed answer: «already answered», else what a failed chip start says. */
export function chipProposalError(err: unknown, t: TFunction): string {
  if (err instanceof CommandError && err.error.code === "chip_proposal_gone") return t("chipProposal.errors.gone");
  if (err instanceof CommandError && err.error.code === "save_failed") return t("chipProposal.errors.saveFailed");
  return chipStartError(err, t);
}
