import { forwardRef, type InputHTMLAttributes } from "react";
import { Icon, type LucideIcon } from "./Icon";
import s from "./TextField.module.css";

export interface TextFieldProps extends InputHTMLAttributes<HTMLInputElement> {
  variant?: "search" | "inline";
  icon?: LucideIcon;
  /** Accessible name when there is no visible label. */
  label?: string;
}

export const TextField = forwardRef<HTMLInputElement, TextFieldProps>(function TextField(
  { variant = "search", icon, label, className, style, ...rest },
  ref,
) {
  return (
    <label className={[s.field, s[variant], className].filter(Boolean).join(" ")} style={style} data-stroke={variant === "inline" ? "accent" : "line"}>
      {icon && <Icon icon={icon} size={14} />}
      <input ref={ref} className={s.input} aria-label={label} {...rest} />
    </label>
  );
});
