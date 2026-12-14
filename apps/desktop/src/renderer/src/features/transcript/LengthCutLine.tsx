// The quiet line under a reply the model ended at the reply length limit (POLISH-243, no design): «Ответ упёрся в
// лимит длины (N токенов)», or «Модель потратила весь лимит ответа на размышления» when no answer came out of it,
// then «Настройки модели» (the model's profile, where the reply length is set) and, under the transcript's last reply,
// «Продолжить», which sends «продолжай» to the session. Nothing goes on by itself.
import { createContext, useContext } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import type { LengthCut } from "@code-gremlin/client";
import { useFormat, type Formatters } from "@/i18n/format";
import { Button } from "@/ui";
import s from "./Transcript.module.css";

/** What the line can do, given by the connected transcript. */
export interface LengthCutActions {
  /** Opens the profile of the session's model. Absent: no link. */
  onOpenSettings?(): void;
  /** The line with «Продолжить»: the transcript's last reply. Null: none has it. */
  continueKey: string | null;
  /** Sends the continue message; absent while it cannot (a turn is under way, no link to the daemon). */
  onContinue?(): void;
}

export const LengthCutContext = createContext<LengthCutActions | null>(null);

/** The line's text for `cut`. */
export function lengthCutText(t: TFunction, f: Formatters, cut: LengthCut): string {
  if (cut.tokens === undefined) return t(cut.reasoning ? "lengthCut.reasoningNoCount" : "lengthCut.lineNoCount");
  return t(cut.reasoning ? "lengthCut.reasoning" : "lengthCut.line", { count: cut.tokens, tokens: f.number(cut.tokens) });
}

export function LengthCutLine({ cut, itemKey }: { cut: LengthCut; itemKey: string }) {
  const { t } = useTranslation();
  const f = useFormat();
  const actions = useContext(LengthCutContext);
  const last = actions !== null && actions.continueKey === itemKey;
  return (
    <div className={s.lengthCut} data-length-cut={cut.reasoning ? "reasoning" : ""}>
      <span className={s.lengthCutText}>{lengthCutText(t, f, cut)}</span>
      {actions?.onOpenSettings && (
        <button type="button" className={s.lengthCutLink} onClick={actions.onOpenSettings}>
          {t("lengthCut.settings")}
        </button>
      )}
      {last && (
        <Button variant="secondary" size="xs" disabled={!actions.onContinue} onClick={actions.onContinue}>
          {t("lengthCut.continue")}
        </Button>
      )}
    </div>
  );
}
