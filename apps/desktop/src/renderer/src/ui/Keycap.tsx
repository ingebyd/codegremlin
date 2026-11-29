import type { ReactNode } from "react";
import s from "./Keycap.module.css";

export function Keycap({ children, compact, className }: { children: ReactNode; compact?: boolean; className?: string }) {
  return <kbd data-stroke="line-strong" className={[s.keycap, compact && s.compact, className].filter(Boolean).join(" ")}>{children}</kbd>;
}
