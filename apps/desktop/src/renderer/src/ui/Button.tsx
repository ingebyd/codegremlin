import type { ButtonHTMLAttributes, ReactNode, Ref } from "react";
import { Icon, type LucideIcon } from "./Icon";
import s from "./Button.module.css";

export type ButtonVariant = "primary" | "secondary" | "ghost" | "soft" | "danger" | "inverse";
export type ButtonSize = "md" | "sm" | "xs" | "compact";

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  /** Leading icon, 14px. */
  icon?: LucideIcon;
  /** Trailing key hint in mono, as in «Разрешить ↵». */
  hint?: ReactNode;
  /**
   * The hint is there but not shown: it takes no room (the button is as wide as its text) and stays
   * measurable (`data-button-hint="hidden"`), so a row can keep room for it when it may come back.
   */
  hintHidden?: boolean;
  /** The button element (a prop in React 19), for measuring. */
  ref?: Ref<HTMLButtonElement>;
}

export function Button({ variant = "secondary", size = "md", icon, hint, hintHidden, className, children, type = "button", ...rest }: ButtonProps) {
  return (
    <button type={type} data-stroke={variant === "secondary" ? "line-strong" : undefined} className={[s.button, s[size], s[variant], className].filter(Boolean).join(" ")} {...rest}>
      {icon && <Icon icon={icon} size={14} />}
      {children}
      {hint != null && (
        <span className={hintHidden ? `${s.key} ${s.keyHidden}` : s.key} data-button-hint={hintHidden ? "hidden" : ""} aria-hidden={hintHidden || undefined}>
          {hint}
        </span>
      )}
    </button>
  );
}
