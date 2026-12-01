import { useEffect, useId, useRef, type KeyboardEvent, type ReactNode } from "react";
import { useOverlay } from "./overlays";
import s from "./Dialog.module.css";

export interface DialogProps {
  title: ReactNode;
  /** Explanation under the title. */
  description?: ReactNode;
  /** Extra content between the description and the actions (options, fields). */
  children?: ReactNode;
  /** Left side of the action row, e.g. the «В архив» link. */
  secondaryAction?: ReactNode;
  /** Right side of the action row: buttons, the main one last. */
  actions: ReactNode;
  onClose(): void;
  width?: number;
  /**
   * Distance of the panel from the top of the window, as design.pen places each dialog (not
   * centered, decided 2026-11-20): 250 for the session delete dialog (screen 12), 270 for the chip
   * delete dialog (screen 19). Defaults to 250.
   */
  top?: number;
}

const FOCUSABLE = 'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';

/**
 * Tab stops a user can reach: not hidden by an attribute or `display: none` on the way up, and
 * visible itself (`visibility` inherits, and a child may turn it back on, so only the element's
 * own computed value counts).
 */
function tabbable(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => {
    if (el.closest("[hidden], [inert], [aria-hidden='true']")) return false;
    if (getComputedStyle(el).visibility === "hidden") return false;
    for (let n: HTMLElement | null = el; n && n !== root; n = n.parentElement) {
      if (getComputedStyle(n).display === "none") return false;
    }
    return true;
  });
}

/**
 * Modal dialog with a scrim. Escape and a click on the scrim close it. Tab stays inside the panel,
 * and focus goes back to where it was when the dialog closes.
 */
/** Panel top of the session delete dialog in design.pen (screen 12). */
export const DIALOG_TOP = 250;

export function Dialog({ title, description, children, secondaryAction, actions, onClose, width = 480, top = DIALOG_TOP }: DialogProps) {
  const panel = useRef<HTMLDivElement>(null);
  const titleId = useId();
  // The built-in browser's page, a native view over the window, hides while the dialog is open (BRW-154).
  useOverlay();
  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    panel.current?.focus();
    return () => opener?.focus();
  }, []);

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      onClose();
      return;
    }
    if (e.key !== "Tab" || !panel.current) return;
    const items = tabbable(panel.current);
    if (items.length === 0) {
      e.preventDefault();
      return;
    }
    const first = items[0]!;
    const last = items[items.length - 1]!;
    const active = document.activeElement;
    if (e.shiftKey && (active === first || active === panel.current)) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && (active === last || !panel.current.contains(active))) {
      e.preventDefault();
      first.focus();
    }
  };
  return (
    <div className={s.scrim} onPointerDown={(e) => e.target === e.currentTarget && onClose()}>
      <div
        ref={panel}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        data-stroke="line-strong"
        className={s.panel}
        style={{ width, top }}
        onKeyDown={onKeyDown}
      >
        <h2 id={titleId} className={s.title}>
          {title}
        </h2>
        {description && <p className={s.body}>{description}</p>}
        {children}
        <div className={s.actions}>
          {secondaryAction}
          <span className={s.spacer} />
          {actions}
        </div>
      </div>
    </div>
  );
}
