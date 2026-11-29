// A value with a chevron that opens a menu under it (screen 5: run limit, defaults). The menu closes
// on a pick, Escape or a click outside.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { ChevronDown } from "lucide-react";
import { Icon, Menu, type MenuEntry } from "@/ui";
import s from "./Dropdown.module.css";

/** Height of the list (inside the menu's padding) past which it scrolls: 11 rows of 28 with their gaps. */
const MENU_LIST_MAX = 318;

export interface DropdownProps {
  /** The value shown before the chevron. */
  children: ReactNode;
  items: readonly MenuEntry[];
  onSelect(id: string): void;
  label: string;
  /** Item highlighted on open. */
  selected?: string;
  disabled?: boolean;
  /** Menu edge: under the left edge (default) or the right one. */
  align?: "left" | "right";
  menuWidth?: number;
  className?: string;
}

export function Dropdown({ children, items, onSelect, label, selected, disabled, align = "left", menuWidth = 200, className }: DropdownProps) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener("pointerdown", onDown);
    return () => window.removeEventListener("pointerdown", onDown);
  }, [open]);
  return (
    <div
      ref={ref}
      className={[s.wrap, className].filter(Boolean).join(" ")}
      // Focus that leaves the value and its menu (Tab) closes the menu.
      onBlur={(e) => {
        if (open && !ref.current?.contains(e.relatedTarget as Node | null)) setOpen(false);
      }}
    >
      <button
        ref={trigger}
        type="button"
        className={s.trigger}
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => setOpen((o) => !o)}
      >
        {children}
        <Icon icon={ChevronDown} size={13} className={s.chevron} />
      </button>
      {open && (
        <Menu
          items={items}
          width={menuWidth}
          maxHeight={MENU_LIST_MAX}
          initialHighlight={selected}
          className={align === "right" ? `${s.menu} ${s.right}` : s.menu}
          onSelect={(id) => {
            setOpen(false);
            trigger.current?.focus();
            onSelect(id);
          }}
          onClose={() => {
            setOpen(false);
            trigger.current?.focus();
          }}
        />
      )}
    </div>
  );
}
