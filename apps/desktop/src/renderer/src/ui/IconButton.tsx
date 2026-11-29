import type { ButtonHTMLAttributes } from "react";
import { Icon, type LucideIcon } from "./Icon";
import s from "./IconButton.module.css";

export interface IconButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  icon: LucideIcon;
  /** Accessible name; the button has no visible text. */
  label: string;
  size?: 28 | 22 | 20;
  /** Shown pressed in (raised fill), e.g. an open panel. */
  active?: boolean;
  /** text-1 instead of text-3, as the row «…». */
  strong?: boolean;
}

const ICON_SIZE = { 28: 16, 22: 14, 20: 14 } as const;

export function IconButton({ icon, label, size = 28, active, strong, className, type = "button", ...rest }: IconButtonProps) {
  return (
    <button
      type={type}
      aria-label={label}
      aria-pressed={active}
      data-stroke=""
      className={[s.button, s[`s${size}`], active && s.active, strong && s.strong, className].filter(Boolean).join(" ")}
      {...rest}
    >
      <Icon icon={icon} size={ICON_SIZE[size]} />
    </button>
  );
}
