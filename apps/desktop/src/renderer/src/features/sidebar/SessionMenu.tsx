// Session row menu (DESIGN-SPEC 3.4, screen 10). The items that have logic: rename, show in Finder,
// copy branch (CHAT-096: inactive for a session without a branch), stop (CHIP-025: inactive while the
// session does not work), delete. Archive comes with its feature.
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { FoldVertical, FolderOpen, GitBranch, Pencil, Square, Trash2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { modKey, SHORTCUTS } from "@/app/shortcuts";
import { Menu, type MenuEntry } from "@/ui";
import type { MenuAnchor } from "./SessionTree";
import { useToLayer } from "./WindowLayer";
import s from "./SessionMenu.module.css";

export type SessionMenuAction = "rename" | "reveal" | "copyBranch" | "stop" | "compact" | "delete";

/** Menu width in design.pen. */
const WIDTH = 236;
/** The menu's left edge is 2 left of the «…» button (screen 10). */
const BUTTON_DX = -2;
/** Distance from the bottom of the «…» button to the top of the menu. */
export const BUTTON_DY = 4;
/** Room kept between the menu and the window edge when it would not fit. */
const EDGE = 8;

export interface SessionMenuProps {
  anchor: MenuAnchor;
  /** «Остановить» is active: the session or chip works or waits in the queue. */
  canStop?: boolean;
  /** «Сжать контекст» is active (COMPACT-059): connected and no compaction of the session under way. */
  canCompact?: boolean;
  /** «Копировать ветку» is active: the session has a branch (CHAT-096). */
  canCopyBranch?: boolean;
  /** A chat (POLISH-113): no folder to show and no branch, so neither item. */
  chat?: boolean;
  onSelect(action: SessionMenuAction): void;
  onClose(): void;
}

export function SessionMenu({ anchor, canStop = false, canCompact = false, canCopyBranch = false, chat = false, onSelect, onClose }: SessionMenuProps) {
  const { t } = useTranslation();
  const toLayer = useToLayer();
  const box = useRef<HTMLDivElement>(null);
  // Escape gives focus back to the «…» that opened the menu; an action moves it on by itself.
  const opener = useRef(document.activeElement instanceof HTMLElement ? document.activeElement : null);
  const onEscape = () => {
    const el = opener.current;
    onClose();
    if (el?.isConnected) el.focus();
  };
  const start =
    anchor.kind === "button"
      ? toLayer(anchor.rect.left + BUTTON_DX, anchor.rect.bottom + BUTTON_DY)
      : toLayer(anchor.x, anchor.y);
  const [pos, setPos] = useState(start);

  // Keep the menu inside the window: shift it left or up when it would cross the edge.
  useLayoutEffect(() => {
    const el = box.current;
    const parent = el?.offsetParent as HTMLElement | null;
    if (!el || !parent) return;
    const maxX = parent.clientWidth - el.offsetWidth - EDGE;
    const maxY = parent.clientHeight - el.offsetHeight - EDGE;
    const x = Math.max(EDGE, Math.min(start.x, maxX));
    const y = start.y > maxY ? Math.max(EDGE, maxY) : start.y;
    if (x !== pos.x || y !== pos.y) setPos({ x, y });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // A press outside closes the menu; so does the window losing focus or resizing.
  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      if (box.current && !box.current.contains(e.target as Node)) onClose();
    };
    window.addEventListener("pointerdown", onDown, true);
    window.addEventListener("blur", onClose);
    window.addEventListener("resize", onClose);
    return () => {
      window.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("blur", onClose);
      window.removeEventListener("resize", onClose);
    };
  }, [onClose]);

  const items: MenuEntry[] = [
    { id: "rename", label: t("sessionMenu.rename"), icon: Pencil, shortcut: SHORTCUTS.enter },
    ...(chat
      ? []
      : ([
          { id: "reveal", label: t("sessionMenu.reveal"), icon: FolderOpen },
          { id: "copyBranch", label: t("chat096.copyBranch"), icon: GitBranch, disabled: !canCopyBranch },
        ] satisfies MenuEntry[])),
    { id: "stop", label: t("chipHeader.stop"), icon: Square, disabled: !canStop },
    { id: "compact", label: t("sessionMenuCompact.compact"), icon: FoldVertical, disabled: !canCompact },
    { kind: "separator", id: "sep" },
    { id: "delete", label: t("sessionMenu.delete"), icon: Trash2, shortcut: SHORTCUTS.deleteSession, danger: true },
  ];

  const onKeyDown = (e: KeyboardEvent) => {
    if (modKey(e) && e.key === "Backspace") {
      e.preventDefault();
      onSelect("delete");
    }
  };

  return (
    <div ref={box} className={s.place} style={{ left: pos.x, top: pos.y }} onKeyDown={onKeyDown}>
      <Menu items={items} width={WIDTH} initialHighlight="rename" onSelect={(id) => onSelect(id as SessionMenuAction)} onClose={onEscape} />
    </div>
  );
}
