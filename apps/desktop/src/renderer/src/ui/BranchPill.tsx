import { GitBranch } from "lucide-react";
import { Icon, type LucideIcon } from "./Icon";
import s from "./BranchPill.module.css";

/** `icon`: another glyph for another kind of place (the folder of a session without one, POLISH-078). */
export function BranchPill({ branch, className, icon = GitBranch }: { branch: string; className?: string; icon?: LucideIcon }) {
  return (
    <span className={className ? `${s.pill} ${className}` : s.pill} data-stroke="line" title={branch}>
      <Icon icon={icon} size={12} />
      <span className={s.name}>{branch}</span>
    </span>
  );
}
