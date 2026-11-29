// The agent's chip proposal (CHAT-099, DESIGN-SPEC 5.5 element 04): a card at the place of its `propose_chip` call.
// Pending: the chip icon and title, the brief dimmed, «Запустить» and «Не сейчас». Answered: the outcome instead of
// the buttons, a link to the started chip (its branch in the head) or «Отклонено». A failed start (the chip limit,
// no repository) is a line of text in the card; the proposal stays pending. Presentational: the connected
// transcript gives the session's proposals and the reply (ChipProposalContext), the tests render it with fixtures.
import { createContext, useContext, useState } from "react";
import { useTranslation } from "react-i18next";
import { Split } from "lucide-react";
import type { ChipProposal } from "@code-gremlin/client";
import { Button, Icon } from "@/ui";
import { useChipData, useSessionMeta } from "@/features/chips/context";
import s from "./ChipProposalCard.module.css";

/** What the connected transcript gives the cards: the session's proposals and the answer to one. */
export interface ChipProposalActions {
  proposals: readonly ChipProposal[];
  /** Starts or dismisses a proposal: true once done, else the text of why not. */
  reply(proposalId: string, action: "start" | "dismiss"): Promise<true | string>;
}

export const ChipProposalContext = createContext<ChipProposalActions | null>(null);

export interface ChipProposalItemProps {
  title: string;
  brief: string;
  /** The proposal the call made; absent while its result is not in. */
  proposalId?: string;
}

/** The card of a `propose_chip` call, with the proposal's state from the session when it is known. */
export function ChipProposalItem({ title, brief, proposalId }: ChipProposalItemProps) {
  const actions = useContext(ChipProposalContext);
  const proposal = proposalId ? actions?.proposals.find((p) => p.id === proposalId) : undefined;
  return (
    <ChipProposalCard
      title={proposal?.title ?? title}
      brief={proposal?.brief ?? brief}
      status={proposal?.status}
      chipId={proposal?.chipId}
      {...(proposal && actions ? { onReply: (action: "start" | "dismiss") => actions.reply(proposal.id, action) } : {})}
    />
  );
}

export interface ChipProposalCardProps {
  title: string;
  brief: string;
  /** Absent: the daemon has not told where it stands (no buttons). */
  status?: ChipProposal["status"];
  /** With `started`: the chip. */
  chipId?: string | undefined;
  /** A pending proposal takes an answer. */
  onReply?(action: "start" | "dismiss"): Promise<true | string>;
}

export function ChipProposalCard({ title, brief, status, chipId, onReply }: ChipProposalCardProps) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const chip = useSessionMeta(chipId);
  const { onOpen } = useChipData();
  const answer = (action: "start" | "dismiss") => {
    if (!onReply || busy) return;
    setBusy(true);
    setError(null);
    void onReply(action).then((r) => {
      setBusy(false);
      if (r !== true) setError(r);
    });
  };
  return (
    <section className={s.card} data-stroke="line" data-status={status ?? "unknown"} aria-label={t("chipProposal.label", { title })}>
      <div className={s.head}>
        <span className={s.icon}>
          <Icon icon={Split} size={14} />
        </span>
        <span className={s.title}>{title}</span>
        {status === "started" && chip?.branch && <span className={s.branch}>{chip.branch}</span>}
      </div>
      <div className={s.brief}>{brief}</div>
      {status === "pending" && onReply && (
        <div className={s.actions}>
          <Button variant="primary" size="sm" disabled={busy} onClick={() => answer("start")}>
            {t("chipProposal.start")}
          </Button>
          <Button variant="ghost" size="sm" disabled={busy} onClick={() => answer("dismiss")}>
            {t("chipProposal.dismiss")}
          </Button>
        </div>
      )}
      {status === "started" && (
        <div className={s.outcome}>
          {chip && onOpen ? (
            <button type="button" className={s.link} onClick={() => onOpen(chip.id)}>
              {t("chipProposal.started", { title: chip.title })}
            </button>
          ) : (
            <span>{chipId && !chip ? t("chipProposal.startedDeleted") : t("chipProposal.startedPlain")}</span>
          )}
        </div>
      )}
      {status === "dismissed" && <div className={s.outcome}>{t("chipProposal.dismissed")}</div>}
      {error && (
        <div className={s.error} role="alert">
          {error}
        </div>
      )}
    </section>
  );
}
