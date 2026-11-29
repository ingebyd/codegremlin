import type { CSSProperties, ReactNode } from "react";
import { Keycap } from "./Keycap";
import s from "./Tooltip.module.css";

export interface TooltipProps {
  children: ReactNode;
  /** Shortcut shown in a compact keycap after the text, e.g. «⌘B». */
  shortcut?: string;
  className?: string;
  style?: CSSProperties;
}

/** The tooltip bubble. Positioning is the caller's: place it next to its anchor with `style`. */
export function Tooltip({ children, shortcut, className, style }: TooltipProps) {
  return (
    <div role="tooltip" data-stroke="line-strong" className={[s.tooltip, className].filter(Boolean).join(" ")} style={style}>
      {children}
      {shortcut && <Keycap compact>{shortcut}</Keycap>}
    </div>
  );
}
