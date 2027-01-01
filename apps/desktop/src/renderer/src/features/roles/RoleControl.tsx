// The role dropdown (ROLE-187, SPEC 6.18): next to the permission mode under the composer of an open session and of
// the new session screen (20), a field of the new session form (screen 4). Not drawn in design.pen: it follows the
// mode dropdown (DESIGN-SPEC 7.4): the same button in the row, the same menu panel, with a second line per role (what
// it does, or why it is off for a small model).
import { forwardRef, useCallback, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ChevronDown, UserRound } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { RoleId, RoleInfo } from "@code-gremlin/client";
import { clippingAncestor, EDGE_GAP, fitSideways } from "@/features/composer/ModelMenu";
import { useDismiss } from "@/features/composer/models";
import { Icon, Menu } from "@/ui";
import cs from "@/features/composer/Composer.module.css";
import fs from "@/features/composer/NewSessionForm.module.css";
import ms from "@/features/permissions/ModeMenu.module.css";
import { offForWindow, useRoleText } from "./roles";

const cx = (...c: (string | false | undefined)[]) => c.filter(Boolean).join(" ");

export interface RoleControl {
  button: ReactNode;
  /** The open menu, for the overlay of `ComposerColumn` (or a positioned wrapper). */
  menu: ReactNode;
}

export interface RoleControlOptions {
  /** The roles to pick from (those of the session's kind). */
  roles: readonly RoleInfo[];
  /** The role shown (a pending one when there is one). */
  role: RoleId;
  /** The model's window, tokens: roles for large models are off below 32K; undefined: none is off. */
  window: number | undefined;
  /** Absent: the role only shows. */
  onChange?: (role: RoleId) => void;
  disabled?: boolean;
  placement?: "above" | "below";
  title?: string;
  /** A field of the new session form (screen 4) instead of the button in the row. */
  field?: boolean;
}

/** A role button with its menu. */
export function useRoleControl({ roles, role, window, onChange, disabled, placement = "above", title, field }: RoleControlOptions): RoleControl {
  const [open, setOpen] = useState(false);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const close = useCallback(() => setOpen(false), []);
  useDismiss(open, menuRef, close, toggleRef);
  const text = useRoleText();
  const info = roles.find((r) => r.id === role);
  const name = info ? text(info).name : role;
  const active = !!onChange && !disabled;
  const toggle = active ? () => setOpen((o) => !o) : undefined;
  const Label = field ? RoleValue : RoleLabel;
  const button = <Label ref={toggleRef} name={name} open={open && active} onClick={toggle} disabled={disabled} title={title} />;
  const menu =
    open && active ? (
      <div
        ref={menuRef}
        // Keyboard focus leaving the menu closes it, as the mode menu does.
        onBlur={(e) => {
          const to = e.relatedTarget as Node | null;
          if (to && (menuRef.current?.contains(to) || toggleRef.current?.contains(to))) return;
          setOpen(false);
        }}
      >
        <RoleMenu
          roles={roles}
          role={role}
          window={window}
          placement={placement}
          onSelect={(r) => {
            setOpen(false);
            toggleRef.current?.focus();
            onChange(r);
          }}
          onClose={() => {
            setOpen(false);
            toggleRef.current?.focus();
          }}
        />
      </div>
    ) : null;
  return { button, menu };
}

export interface RoleMenuProps {
  roles: readonly RoleInfo[];
  role: RoleId;
  window: number | undefined;
  onSelect(role: RoleId): void;
  onClose(): void;
  placement?: "above" | "below";
}

/** The roles, each with its description; one for large models is off on a small model, with the reason in its place. */
export function RoleMenu({ roles, role, window, onSelect, onClose, placement = "above" }: RoleMenuProps) {
  const { t } = useTranslation();
  const text = useRoleText();
  // The list scrolls inside the space the card leaves it (a low window, a tall draft), as the model list does.
  const wrap = useRef<HTMLDivElement>(null);
  const [maxHeight, setMaxHeight] = useState<number | undefined>(undefined);
  useLayoutEffect(() => {
    const el = wrap.current?.firstElementChild as HTMLElement | null | undefined;
    const clip = el && clippingAncestor(el);
    if (!el || !clip) return;
    const measure = () => {
      fitSideways(el, clip);
      const r = el.getBoundingClientRect();
      const c = clip.getBoundingClientRect();
      const room = (placement === "above" ? r.bottom - c.top : c.bottom - r.top) - EDGE_GAP;
      // The panel's padding (4 on each side) is not the list's.
      setMaxHeight(room > 0 && room < el.scrollHeight ? Math.max(room - 8, 40) : undefined);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(clip);
    return () => ro.disconnect();
  }, [placement, roles]);
  return (
    <div ref={wrap} style={{ display: "contents" }}>
      <Menu
        className={placement === "above" ? ms.above : ms.below}
        width={300}
        initialHighlight={role}
        onSelect={(id) => onSelect(id as RoleId)}
        onClose={onClose}
        items={roles.map((r) => {
          const off = offForWindow(r, window);
          const { name, description } = text(r);
          return {
            id: r.id,
            label: name,
            description: off ? t("roles.smallModel") : description,
            ...(off ? { disabled: true, hint: t("roles.smallModel") } : {}),
            checked: r.id === role,
          };
        })}
        maxHeight={maxHeight}
      />
    </div>
  );
}

interface LabelProps {
  name: string;
  open?: boolean;
  onClick?(): void;
  disabled?: boolean;
  title?: string;
}

/** «👤 Кодер ⌄» in the row under the composer: the mode button's look (7.4). */
export const RoleLabel = forwardRef<HTMLButtonElement, LabelProps>(function RoleLabel({ name, open, onClick, disabled, title }, ref) {
  const { t } = useTranslation();
  return (
    <button
      ref={ref}
      type="button"
      className={cx(cs.btn, cs.mode, !onClick && !disabled && cs.static)}
      tabIndex={onClick ? undefined : -1}
      aria-haspopup={onClick ? "menu" : undefined}
      aria-expanded={onClick ? !!open : undefined}
      aria-label={t("roles.label", { role: name })}
      title={title}
      disabled={disabled}
      onClick={onClick}
    >
      <Icon icon={UserRound} size={14} />
      <span>{name}</span>
      <Icon icon={ChevronDown} size={12} className={cs.chevron} />
    </button>
  );
});

/** The «Роль» field's value on screen 4: icon 15, «Кодер ⌄» 14, like the mode's. */
export const RoleValue = forwardRef<HTMLButtonElement, LabelProps>(function RoleValue({ name, open, onClick, title }, ref) {
  const { t } = useTranslation();
  const label = (
    <>
      <span className={fs.mode}>{name}</span>
      <Icon icon={ChevronDown} size={13} className={fs.chevron} />
    </>
  );
  return (
    <>
      <span className={fs.icon}>
        <Icon icon={UserRound} size={15} />
      </span>
      {onClick ? (
        <button
          ref={ref}
          type="button"
          className={fs.dropdown}
          aria-haspopup="menu"
          aria-expanded={!!open}
          aria-label={t("roles.label", { role: name })}
          title={title}
          onClick={onClick}
        >
          {label}
        </button>
      ) : (
        <span className={[fs.dropdown, fs.static].join(" ")} title={title}>
          {label}
        </span>
      )}
    </>
  );
});
