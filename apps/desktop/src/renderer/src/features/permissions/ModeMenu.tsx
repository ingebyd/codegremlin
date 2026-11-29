// Permission mode menu (DESIGN-SPEC 7.4, CONN-038): Запрос, Авто, Bypass, the current one checked. Not
// drawn in design.pen: the session menu's panel (screen 10) with the composer's shield icons, opened
// above the composer like the model list.
import { ShieldCheck, ShieldOff } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { PermissionMode } from "@code-gremlin/client";
import { Menu } from "@/ui";
import s from "./ModeMenu.module.css";

export const PERMISSION_MODES: readonly PermissionMode[] = ["ask", "auto", "bypass"];

export interface ModeMenuProps {
  mode: PermissionMode;
  onSelect(mode: PermissionMode): void;
  onClose(): void;
  /** Where it opens: above the composer (default) or below a form field (screen 4). */
  placement?: "above" | "below";
}

export function ModeMenu({ mode, onSelect, onClose, placement = "above" }: ModeMenuProps) {
  const { t } = useTranslation();
  return (
    <Menu
      className={placement === "above" ? s.above : s.below}
      width={180}
      initialHighlight={mode}
      onSelect={(id) => onSelect(id as PermissionMode)}
      onClose={onClose}
      items={PERMISSION_MODES.map((m) => ({ id: m, label: t(`composer.mode.${m}`), icon: m === "bypass" ? ShieldOff : ShieldCheck, checked: m === mode }))}
    />
  );
}
