// Chat header row (DESIGN-SPEC 4, 2.1; screens 1, 2): the session title and its «…» menu. With the
// sidebar collapsed the «sidebar», «search», «new session» icons come here after the room of the
// traffic lights, followed by a divider; the lead unfolds as the sidebar folds (GUI-017). An open
// chip shows the path «Parent / Chip» with the parent as a muted link and «Остановить» or
// «Продолжить» on the right (CHIP-025, screens 17, 18). A worktree session shows its branch pill and the mono
// note «worktree» on the right, the first to give way when the row is short (CHAT-096). The right panel button is GUI-015's.
import type { MouseEvent } from "react";
import { Ellipsis, Folder, PanelLeft, PanelRight, Play, Search, SquarePen } from "lucide-react";
import { useTranslation } from "react-i18next";
import { ChatTitle } from "@/features/chat/ChatCard";
import { TrafficLights } from "@/shell/chrome";
import { whenLayoutSettles } from "@/shell/motion";
import { BranchPill, Button, Icon, IconButton } from "@/ui";
import s from "./ChatHeader.module.css";

export interface ChatHeaderProps {
  /** Session title; null for the new session state. */
  title: string | null;
  /** Sidebar collapsed: the window controls live in the header (the lead unfolds, animated). */
  collapsed?: boolean;
  /** Opens the session menu under the «…» button; absent when no session is open. */
  onMenu?(rect: DOMRect): void;
  onToggleSidebar?(): void;
  /**
   * The pointer comes onto the «sidebar» icon of the collapsed header (`over`) or leaves it for
   * `to`: the floating sidebar shows while it is there (GUI-017, Decisions).
   */
  onSidebarIconHover?(over: boolean, to: EventTarget | null): void;
  onSearch?(): void;
  onNewSession?(): void;
  /** «Правая панель» at the right end of the row (DESIGN-SPEC 8): opens and closes the panel. */
  onTogglePanel?(): void;
  panelOpen?: boolean;
  /** Branch of the open session (worktree); null or absent for an in-place session: no pill. */
  branch?: string | null;
  /** The open session has no folder (POLISH-078): the pill says «Без папки» where a branch would be. */
  noFolder?: boolean;
  /** The title without an open session: «Новая сессия» by default, «Новый чат» in the «Чат» mode (POLISH-113). */
  newTitle?: string;
  /** The open session works in its own git worktree: the note on the right (DESIGN-SPEC 4). */
  worktree?: boolean;
  /** An open chip: its parent session, shown before the title as a link to it. */
  parent?: { title: string; onOpen?(): void };
  /** An open chip's run control: «Остановить» while it works, «Продолжить» once stopped. */
  chipAction?: { kind: "stop" | "resume"; onClick?(): void; disabled?: boolean };
}

export function ChatHeader({
  title,
  collapsed,
  onMenu,
  onToggleSidebar,
  onSidebarIconHover,
  onSearch,
  onNewSession,
  onTogglePanel,
  panelOpen,
  parent,
  chipAction,
  branch,
  noFolder,
  newTitle,
  worktree,
}: ChatHeaderProps) {
  const { t } = useTranslation();
  // The button moves while the sidebar folds: the menu is placed where it comes to rest (GUI-017).
  const open = (e: MouseEvent<HTMLButtonElement>) => {
    const button = e.currentTarget;
    whenLayoutSettles(() => {
      if (button.isConnected) onMenu?.(button.getBoundingClientRect());
    });
  };
  return (
    <>
      <div className={s.leadFold} data-shown={collapsed || undefined} inert={!collapsed} aria-hidden={!collapsed || undefined}>
        <div className={s.lead}>
          <div className={s.lights}>
            <TrafficLights />
          </div>
          <IconButton
            icon={PanelLeft}
            label={t("sidebar.pin")}
            onClick={onToggleSidebar}
            onPointerEnter={(e) => onSidebarIconHover?.(true, e.relatedTarget)}
            onPointerLeave={(e) => onSidebarIconHover?.(false, e.relatedTarget)}
          />
          <IconButton icon={Search} label={t("sidebar.search")} onClick={onSearch} />
          <IconButton icon={SquarePen} label={newTitle ?? t("sidebar.newSession")} onClick={onNewSession} />
          <span className={s.divider} />
        </div>
      </div>
      {parent && title !== null && (
        <span className={s.crumb}>
          <button type="button" className={s.parent} aria-label={t("chipHeader.openParent", { title: parent.title })} onClick={parent.onOpen}>
            {parent.title}
          </button>
          <span className={s.slash} aria-hidden>
            /
          </span>
        </span>
      )}
      <ChatTitle>{title ?? newTitle ?? t("chat.newSessionTitle")}</ChatTitle>
      {title !== null && branch && <BranchPill branch={branch} className={s.branch} />}
      {title !== null && !branch && noFolder && <BranchPill branch={t("chatHeader.noFolder")} icon={Folder} className={s.branch} />}
      {title !== null && onMenu && (
        <button type="button" className={s.menu} aria-label={t("chatHeader.sessionActions")} aria-haspopup="menu" onClick={open}>
          <Icon icon={Ellipsis} size={16} />
        </button>
      )}
      {(onTogglePanel || chipAction || worktree) && <span className={s.spacer} />}
      {title !== null && worktree && (
        <span className={s.worktree}>
          <span>{t("chat096.worktree")}</span>
        </span>
      )}
      {chipAction && title !== null && (
        <Button
          variant="secondary"
          size="xs"
          disabled={chipAction.disabled}
          // A held key repeats: the button may already have turned from «Остановить» into «Продолжить».
          onKeyDown={(e) => {
            if (e.repeat && (e.key === "Enter" || e.key === " ")) e.preventDefault();
          }}
          onClick={chipAction.onClick}
        >
          {chipAction.kind === "stop" ? <span className={s.stopMark} aria-hidden /> : <Icon icon={Play} size={12} className={s.playMark} />}
          {t(chipAction.kind === "stop" ? "chipHeader.stop" : "chipHeader.resume")}
        </Button>
      )}
      {onTogglePanel && <IconButton icon={PanelRight} label={t("rightPanel.toggle")} aria-expanded={!!panelOpen} onClick={onTogglePanel} />}
    </>
  );
}
