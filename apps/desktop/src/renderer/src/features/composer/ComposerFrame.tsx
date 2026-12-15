// The input box of the chat (DESIGN-SPEC 7.1): raised fill, radius 14, stroke line. Two layouts:
// - `controls`: padding [14, 10, 10, 14], gap 12 between the text and a row of controls (screen 4);
// - `send`: the send button in the text's row, at the bottom right, padding [10, 10, 10, 14]: 48 tall
//   for one line (GUI-031, Decisions 2026-11-24: mode and model moved to `ComposerBar` under the box).
// The text grows with its lines.
import { forwardRef, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useRef, type ClipboardEvent, type DragEvent, type KeyboardEvent, type ReactNode } from "react";
import s from "./Composer.module.css";

export interface ComposerFrameProps {
  value: string;
  onChange(value: string): void;
  placeholder: string;
  onKeyDown?(e: KeyboardEvent<HTMLTextAreaElement>): void;
  /** Height of the empty text box: one line (21) in the chat, 60 on the new session screen. */
  minTextHeight?: number;
  /** The row under the text (screen 4: «⌘↵ Начать»). */
  controls?: ReactNode;
  /** The send button in the text's row, right (open session, chip, screen 20). Wins over `controls`. */
  send?: ReactNode;
  /** Before the text in the send layout (the hidden «+» of attachments, M4). */
  leading?: ReactNode;
  /** No connection to the daemon (DESIGN-SPEC 9.3): the whole box at half opacity, no typing. */
  dimmed?: boolean;
  /** The text is being submitted: no edits that would not be part of it. */
  readOnly?: boolean;
  className?: string;
  autoFocus?: boolean;
  /** Over the text, the box's whole width: the pictures of the draft (POLISH-176). */
  top?: ReactNode;
  /** ⌘V into the text (POLISH-176: a pasted picture). */
  onPaste?(e: ClipboardEvent<HTMLTextAreaElement>): void;
  /** Files dropped onto the box (POLISH-176). */
  dropHandlers?: {
    onDragEnter(e: DragEvent<HTMLElement>): void;
    onDragOver(e: DragEvent<HTMLElement>): void;
    onDragLeave(e: DragEvent<HTMLElement>): void;
    onDrop(e: DragEvent<HTMLElement>): void;
  };
  /** Files are dragged over the box: it is marked as the place to drop them. */
  dragging?: boolean;
}

export interface ComposerFrameHandle {
  focus(): void;
}

export const ComposerFrame = forwardRef<ComposerFrameHandle, ComposerFrameProps>(function ComposerFrame(
  { value, onChange, placeholder, onKeyDown, minTextHeight, controls, send, leading, dimmed, readOnly, className, autoFocus, top, onPaste, dropHandlers, dragging },
  ref,
) {
  const area = useRef<HTMLTextAreaElement>(null);
  useImperativeHandle(ref, () => ({ focus: () => area.current?.focus() }), []);

  // Grow with the text: reset to the minimum, then take the scroll height (capped by CSS max-height).
  // The scrollbar is hidden while measuring: at height 0 the text overflows, and the bar (POLISH-089)
  // would take its width from the text, wrap it earlier and leave an empty line once it is gone.
  const fit = useCallback(() => {
    const el = area.current;
    if (!el) return;
    el.style.overflowY = "hidden";
    el.style.height = "0px";
    const height = el.scrollHeight;
    el.style.overflowY = "";
    el.style.height = `${height}px`;
  }, []);
  useLayoutEffect(fit, [value, minTextHeight, fit]);
  // A draft brought back (another session, a restart): the caret goes after its last character.
  useLayoutEffect(() => {
    const el = area.current;
    if (el) el.setSelectionRange(el.value.length, el.value.length);
  }, []);
  // A new width wraps the text differently (window resize, side panel).
  useEffect(() => {
    const el = area.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    let width = el.clientWidth;
    const ro = new ResizeObserver(() => {
      if (el.clientWidth === width) return;
      width = el.clientWidth;
      fit();
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [fit]);

  const inline = send !== undefined;
  const hint = keyHint(placeholder);
  return (
    <div
      className={[s.frame, inline && s.inline, dimmed && s.dimmed, dragging && s.dropTarget, className].filter(Boolean).join(" ")}
      data-stroke="line"
      data-testid="composer-frame"
      {...(dimmed ? {} : dropHandlers)}
    >
      {top}
      {inline && leading}
      <div className={s.textWrap}>
        <textarea
          ref={area}
          className={hint ? `${s.text} ${s.hinted}` : s.text}
          style={minTextHeight ? { minHeight: minTextHeight } : undefined}
          rows={1}
          value={value}
          placeholder={placeholder}
          disabled={dimmed}
          readOnly={readOnly}
          autoFocus={autoFocus}
          spellCheck={false}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={onKeyDown}
          onPaste={onPaste}
        />
        {hint && value === "" && (
          <div className={s.hint} aria-hidden="true" data-testid="composer-hint">
            {hint}
          </div>
        )}
      </div>
      {inline ? send : <div className={s.controls}>{controls}</div>}
    </div>
  );
});

// Key glyphs in a placeholder («↵ отправить, ⌘↵ в очередь», POLISH-111). A native placeholder draws
// them in the fallback font, above the text's line; the same words are drawn over the empty box instead,
// each key in its own element lowered onto the line and a wider space after a comma. The native
// placeholder stays (screen readers, tests) but is transparent.
const KEYS = /((?:Ctrl\+)?[⌘⇧⌥⌃↵⎋⇥]+)/;

function keyHint(placeholder: string): ReactNode[] | null {
  if (!KEYS.test(placeholder)) return null;
  const out: ReactNode[] = [];
  placeholder.split(KEYS).forEach((part, i) => {
    if (part === "") return;
    if (i % 2 === 1) {
      out.push(
        <kbd key={i} className={s.hintKey}>
          {part}
        </kbd>,
      );
      return;
    }
    part.split(/,\s+/).forEach((words, j) => {
      if (j > 0) out.push(<span key={`${i}.${j}`} className={s.hintComma}>,</span>);
      if (words !== "") out.push(words);
    });
  });
  return out;
}

/** Flexible space in the controls row. */
export function Spacer() {
  return <span className={s.spacer} />;
}
