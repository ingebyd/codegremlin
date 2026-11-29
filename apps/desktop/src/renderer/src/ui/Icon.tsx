import type { LucideIcon } from "lucide-react";

export type { LucideIcon };

/** A lucide icon at a design size (13-16px, DESIGN-SPEC 1.4). Color comes from `color` of the parent. */
export function Icon({ icon: Glyph, size = 16, className }: { icon: LucideIcon; size?: number; className?: string }) {
  return <Glyph size={size} className={className} aria-hidden focusable={false} style={{ display: "block", flex: "none" }} />;
}
