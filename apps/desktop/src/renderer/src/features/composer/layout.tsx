// Layout pieces of the composer slot and the empty first-launch chat (screens 1, 20).
import type { ReactNode } from "react";
import s from "./Composer.module.css";
import e from "./EmptyChat.module.css";

/**
 * Composer wrap under the transcript: padding [0, 12, 16, 12], the column centered (the transcript's
 * width and 20 on each side, POLISH-082; 760 at the 720 column). Children in order, gap 6: the queue bar, the composer column,
 * an error line.
 */
export function ComposerWrap({ children }: { children: ReactNode }) {
  return <div className={s.wrap}>{children}</div>;
}

/**
 * The composer column, 20 wider than the transcript on each side with the text 20 in (POLISH-082): the composer box, the row under it (gap 8) and the anchor of the model list, which
 * opens above the box (`overlay`).
 */
export function ComposerColumn({ children, overlay }: { children: ReactNode; overlay?: ReactNode }) {
  return (
    <div className={[s.column, s.anchor].join(" ")}>
      <div className={s.stack}>{children}</div>
      {overlay}
    </div>
  );
}

/**
 * Row under the composer box (GUI-031, Decisions 2026-11-24): permission mode left (after it «Выбрать
 * папку» on screen 20), model with its connection right. `dimmed`: no connection to the daemon, like
 * the box.
 */
export function ComposerBar({ left, right, dimmed }: { left?: ReactNode; right?: ReactNode; dimmed?: boolean }) {
  return (
    <div className={[s.bar, dimmed && s.barDimmed].filter(Boolean).join(" ")}>
      <div className={s.barLeft}>{left}</div>
      <span className={s.spacer} />
      {right}
    </div>
  );
}

/** Empty chat of the first launch: one line, 15 text-2, centered above the composer (screen 20). */
export function EmptyChat({ text }: { text: string }) {
  return (
    <div className={e.transcript}>
      <div className={e.empty}>{text}</div>
    </div>
  );
}
