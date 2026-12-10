// The end-of-turn summary (CHAT-100, DESIGN-SPEC 5.5 element 02): a block at the end of a turn whose agent called
// `turn_summary`. What changed, what was not verified (only when the agent said), and, with a decision, its question
// and 1-3 buttons (the first one primary). A click sends the option as the user's next message, or, while the turn is
// still under way, puts it into the composer's queue (POLISH-221); once the next turn started the buttons are inactive,
// the one the user's message matches marked. Presentational: the connected
// transcript gives the send (TurnSummaryContext), the tests render it with fixtures.
import { createContext, useContext, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { TurnSummary } from "@code-gremlin/client";
import { Button } from "@/ui";
import s from "./TurnSummaryBlock.module.css";

/** What the connected transcript gives the block: whether an option can be answered now, and the send. */
export interface TurnSummaryActions {
  /** False while the daemon is not connected. */
  canSend: boolean;
  /**
   * The option of the open summary that waits in the composer's queue or just left it for the daemon (POLISH-221):
   * marked as chosen, the buttons inactive. Gone when the user takes it out of the queue.
   */
  queued?: string | null;
  /**
   * Sends `option` as the user's message: false when it could not be sent. `onRejected` runs when the daemon refuses
   * the message (no next turn comes): the buttons are active again. "queued": a turn is under way, the option went
   * into the composer's queue instead (`queued` says so from then on).
   */
  send(option: string, onRejected: () => void): boolean | "queued";
}

export const TurnSummaryContext = createContext<TurnSummaryActions | null>(null);

export interface TurnSummaryBlockProps {
  summary: TurnSummary;
  /** The user's message that started the next turn, if any. */
  answer?: string | undefined;
  /** The decision can still be answered (the last turn, no message after it). */
  open: boolean;
}

/** The option `answer` picked, by text (case and spaces aside); -1 when it is none of them. */
export function chosenOption(options: readonly string[], answer: string | undefined): number {
  if (answer === undefined) return -1;
  const norm = (v: string) => v.replace(/\s+/g, " ").trim().toLowerCase();
  const a = norm(answer);
  return options.findIndex((o) => norm(o) === a);
}

export function TurnSummaryBlock({ summary, answer, open }: TurnSummaryBlockProps) {
  const { t } = useTranslation();
  const actions = useContext(TurnSummaryContext);
  // Sent from this block: no second click before the message reaches the transcript.
  const [sent, setSent] = useState<string | null>(null);
  useEffect(() => {
    if (!open) setSent(null);
  }, [open]);
  const decision = summary.decision;
  // Queued while the turn runs (POLISH-221): the open summary's only.
  const queued = open ? (actions?.queued ?? null) : null;
  const chosen = chosenOption(decision?.options ?? [], answer ?? sent ?? queued ?? undefined);
  const active = open && sent === null && queued === null && !!actions?.canSend;
  const choose = (option: string) => {
    if (!active || !actions) return;
    if (actions.send(option, () => setSent(null)) === true) setSent(option);
  };
  return (
    <section className={s.block} aria-label={t("turnSummary.label")}>
      <p className={s.text}>{summary.changed}</p>
      {summary.unverified && (
        <p className={s.text}>
          <span className={s.unverifiedLabel}>{t("turnSummary.unverified")}</span> {summary.unverified}
        </p>
      )}
      {decision && (
        <div className={s.ask}>
          <span className={s.question}>{decision.question}</span>
          <div className={s.options} role="group" aria-label={decision.question}>
            {decision.options.map((option, i) => (
              <Button
                key={option}
                size="sm"
                variant={i === 0 ? "primary" : "secondary"}
                disabled={!active}
                aria-pressed={chosen === i}
                title={chosen === i ? t("turnSummary.chosen") : undefined}
                onClick={() => choose(option)}
              >
                {option}
              </Button>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}
