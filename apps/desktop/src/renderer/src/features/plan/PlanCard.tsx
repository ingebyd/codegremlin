// The agent's plan (CHAT-098, DESIGN-SPEC 5.5 element 01): a card under the turn's last reply. While the turn
// runs, the whole card, updated in place: «План» and «2 из 5», then the steps with their status (done: a check,
// dim; under way: the accent ring turning, the text bright; pending: a grey ring). Once the turn ended, the
// collapsed line «План: N из M» (the design has no finished state); a click opens the card as it was.
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Check, ChevronDown, ChevronRight } from "lucide-react";
import type { PlanStep } from "@code-gremlin/client";
import { Icon } from "@/ui";
import { Spinner } from "@/features/transcript/ToolCallRow";
import s from "./PlanCard.module.css";

export interface PlanCardProps {
  steps: readonly PlanStep[];
  /** The turn is under way: the whole card with the turning ring; else the collapsed line. */
  live: boolean;
}

export function PlanCard({ steps, live }: PlanCardProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const done = steps.filter((x) => x.status === "done").length;
  const total = steps.length;
  if (live) return <Card steps={steps} live done={done} />;
  return (
    <div className={s.plan}>
      <button type="button" className={s.line} aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className={s.sign}>
          <Icon icon={open ? ChevronDown : ChevronRight} size={14} />
        </span>
        <span>{t("plan.collapsed", { done, total })}</span>
      </button>
      {open && <Card steps={steps} live={false} done={done} />}
    </div>
  );
}

function Card({ steps, live, done }: { steps: readonly PlanStep[]; live: boolean; done: number }) {
  const { t } = useTranslation();
  return (
    <section className={s.card} data-stroke="line" aria-label={t("plan.title")} data-live={live || undefined}>
      <div className={s.head}>
        <span className={s.title}>{t("plan.title")}</span>
        <span className={s.meta}>{t("plan.progress", { done, total: steps.length })}</span>
      </div>
      <ol className={s.steps}>
        {steps.map((step, i) => (
          <li key={i} className={s.step} data-status={step.status}>
            <span className={s.mark} role="img" aria-label={t(`plan.status.${step.status}`)}>
              <Mark status={step.status} live={live} />
            </span>
            <span className={s.label}>{step.text}</span>
          </li>
        ))}
      </ol>
    </section>
  );
}

/** design.pen: done a check 14 (text-3); under way the accent ring 12 with a 260° arc; pending a ring 10 (st-queued, 1.5). */
function Mark({ status, live }: { status: PlanStep["status"]; live: boolean }) {
  if (status === "done") return <Icon icon={Check} size={14} />;
  if (status === "in_progress") return live ? <Spinner /> : <StillRing />;
  return (
    <svg width={10} height={10} viewBox="0 0 10 10" overflow="visible" aria-hidden className={s.pending}>
      <circle cx={5} cy={5} r={5} fill="none" stroke="currentColor" strokeWidth={1.5} />
    </svg>
  );
}

/** The ring of a step under way in a finished turn: the same arc, not turning. */
function StillRing() {
  const c = 2 * Math.PI * 6;
  return (
    <svg width={12} height={12} viewBox="0 0 12 12" overflow="visible" aria-hidden className={s.current}>
      <circle cx={6} cy={6} r={6} fill="none" stroke="currentColor" strokeWidth={2} strokeDasharray={`${(c * 260) / 360} ${c}`} transform="rotate(-90 6 6)" />
    </svg>
  );
}
