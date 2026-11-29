// The agent's question in the transcript (CHAT-097, DESIGN-SPEC 5.4): the frame of a normal permission request,
// the question, 2-4 options numbered 1-4 (the recommended one highlighted), and «Свой ответ» last, a field for the
// user's own words. A digit picks an option while the card has the focus and the field is empty; ↵ in the field
// sends its text. Answered, the card stays in the transcript with the answer marked. Presentational: the
// connected transcript gives `onAnswer` (QuestionActionsContext), the stand renders it with fixtures.
import { createContext, useContext, useEffect, useRef, useState, type KeyboardEvent } from "react";
import { Check, Pencil } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { QuestionAnswer, QuestionAnsweredBy } from "@code-gremlin/client";
import { Icon } from "@/ui";
import s from "./QuestionCard.module.css";

export interface QuestionCardProps {
  question: string;
  options: readonly string[];
  /** 1-based. */
  recommended?: number;
  /** The answer given: the card is read-only and marks it. */
  answer?: QuestionAnswer;
  /** The question waits for this window's answer; absent: the card does not take answers. */
  onAnswer?(answer: QuestionAnswer): void;
  /** An answer is on its way: the card waits for the daemon. */
  busy?: boolean;
  /** Why the last answer failed. */
  error?: string;
  /** `parent` (TALK-121): a chip's question to its parent; the card says so, the user can answer it too. */
  to?: "parent";
  /** Who answered a question to the parent. */
  answeredBy?: QuestionAnsweredBy;
}

export function QuestionCard({ question, options, recommended, answer, onAnswer, busy, error, to, answeredBy }: QuestionCardProps) {
  const { t } = useTranslation();
  const [text, setText] = useState("");
  const card = useRef<HTMLDivElement>(null);
  const live = !answer && !!onAnswer;
  const enabled = live && !busy;
  const chosen = answer && "option" in answer ? answer.option : undefined;
  const own = answer && "text" in answer ? answer.text : undefined;

  // A question that just came gets the focus, so a digit answers it, unless the user is somewhere else.
  useEffect(() => {
    if (!live) return;
    const active = document.activeElement;
    if (!active || active === document.body) card.current?.focus({ preventScroll: true });
  }, [live]);

  const pick = (n: number) => {
    if (enabled) onAnswer!({ option: n });
  };
  const send = () => {
    const v = text.trim();
    if (enabled && v) onAnswer!({ text: v });
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!enabled || e.defaultPrevented || e.repeat || e.nativeEvent.isComposing) return;
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const inField = e.target instanceof HTMLInputElement;
    if (inField && e.key === "Enter") {
      e.preventDefault();
      send();
      return;
    }
    if (!/^[1-9]$/.test(e.key)) return;
    // A digit picks only while the own answer is empty (in the field it is then text; elsewhere a draft stays).
    if (text !== "") return;
    const n = Number(e.key);
    if (n > options.length) return;
    e.preventDefault();
    pick(n);
  };

  return (
    <div
      ref={card}
      className={[s.card, answer && s.answered].filter(Boolean).join(" ")}
      data-stroke=""
      data-question-card=""
      role="group"
      aria-label={t(to === "parent" ? "talkQuestion.label" : "question.label")}
      data-to={to}
      tabIndex={live ? 0 : undefined}
      onKeyDown={onKeyDown}
    >
      {to === "parent" && (
        <div className={s.toParent} data-to-parent="">
          {t(answer && answeredBy ? `talkQuestion.answeredBy.${answeredBy}` : live ? "talkQuestion.toParent" : "talkQuestion.label")}
        </div>
      )}
      <div className={s.head}>
        <span className={s.dot} />
        <span className={s.question}>{question}</span>
      </div>
      {options.map((label, i) => {
        const n = i + 1;
        const isChosen = chosen === n;
        const highlighted = answer ? isChosen : recommended === n;
        const className = [s.option, highlighted && (answer ? s.chosen : s.recommended)].filter(Boolean).join(" ");
        const body = (
          <>
            <span className={s.key} data-stroke="line-strong">
              {isChosen ? <Icon icon={Check} size={11} /> : n}
            </span>
            <span className={s.label}>
              {label}
              {recommended === n && <span className={s.hint}>{`  ${t("question.recommended")}`}</span>}
            </span>
          </>
        );
        return live ? (
          <button
            key={n}
            type="button"
            className={className}
            disabled={busy}
            data-option={n}
            data-recommended={recommended === n ? "" : undefined}
            onClick={() => pick(n)}
          >
            {body}
          </button>
        ) : (
          <div key={n} className={className} data-option={n} data-recommended={recommended === n ? "" : undefined} data-chosen={isChosen ? "" : undefined}>
            {body}
          </div>
        );
      })}
      <div className={[s.own, own !== undefined && s.chosen].filter(Boolean).join(" ")} data-chosen={own !== undefined ? "" : undefined}>
        <span className={s.key} data-stroke="line-strong">
          <Icon icon={own !== undefined ? Check : Pencil} size={11} />
        </span>
        {live ? (
          <input
            className={s.input}
            value={text}
            placeholder={t("question.own")}
            aria-label={t("question.own")}
            disabled={busy}
            data-own-keys=""
            onChange={(e) => setText(e.target.value)}
          />
        ) : (
          <span className={own !== undefined ? s.ownText : [s.ownText, s.hint].join(" ")}>{own ?? t("question.own")}</span>
        )}
      </div>
      {error && (
        <div className={s.error} role="alert">
          {error}
        </div>
      )}
    </div>
  );
}

/** What the connected transcript lets the open session's card do. */
export interface QuestionActions {
  /** The question the card shows (an older card of the same session is inert). */
  requestId: string;
  onAnswer(answer: QuestionAnswer): void;
  busy: boolean;
  error?: string;
}

export const QuestionActionsContext = createContext<QuestionActions | null>(null);

/** The card of a transcript item, wired to the context when it is the pending question. */
export function QuestionItem(props: Omit<QuestionCardProps, "onAnswer" | "busy" | "error"> & { requestId?: string }) {
  const actions = useContext(QuestionActionsContext);
  const live = props.requestId !== undefined && actions?.requestId === props.requestId ? actions : null;
  return (
    <QuestionCard
      question={props.question}
      options={props.options}
      {...(props.recommended !== undefined ? { recommended: props.recommended } : {})}
      {...(props.answer ? { answer: props.answer } : {})}
      {...(props.to ? { to: props.to } : {})}
      {...(props.answeredBy ? { answeredBy: props.answeredBy } : {})}
      {...(live ? { onAnswer: live.onAnswer, busy: live.busy, ...(live.error ? { error: live.error } : {}) } : {})}
    />
  );
}
