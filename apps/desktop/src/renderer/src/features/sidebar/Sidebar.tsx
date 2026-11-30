// Sidebar (DESIGN-SPEC 3). GUI-009 lays out the frame: title bar, «Новая сессия», the tree slot and
// the footer with «Настройки». GUI-012 fills the tree and adds the floating variant (screen 3).
// «Новая сессия» and «Настройки» show no key hints (⌘N, ⌘,): the user's decision 2026-11-20; the
// shortcuts themselves still work (app/windowBehaviour.ts).
import { useState, type ReactNode } from "react";
import { ArrowDown, FolderCode, MessageSquare, PanelLeft, Search, Settings, SquarePen } from "lucide-react";
import { useTranslation } from "react-i18next";
import { SHORTCUTS } from "@/app/shortcuts";
import { DaemonDownRow } from "@/features/connection/DaemonBanner";
import { TrafficLights } from "@/shell/chrome";
import { Icon, IconButton, Tooltip } from "@/ui";
import type { SidebarMode } from "../../../../shared/api";
import s from "./Sidebar.module.css";

export interface SidebarProps {
  /** Session tree or its empty state. */
  tree?: ReactNode;
  /** Rows above «Настройки» in the footer (archive, daemon status). */
  footerExtra?: ReactNode;
  onNewSession?(): void;
  onOpenSettings?(): void;
  onToggleSidebar?(): void;
  onSearch?(): void;
  /**
   * Floating over the collapsed window (DESIGN-SPEC 2.1, screen 3): the docked geometry (GUI-017),
   * own fill, stroke, shadow, radius 14; the «sidebar» icon pins it back, with the tooltip «Закрепить сайдбар ⌘B».
   */
  overlay?: boolean;
  /** Stand only: the «sidebar» icon as under the pointer, with its tooltip. */
  forceToggleHover?: boolean;
  /** No connection to the daemon (DESIGN-SPEC 3.5, 9.3): the tree at 0.45 and «демон не отвечает» in the footer. */
  offline?: boolean;
  /** «Чат / Проекты» (POLISH-113): the switch in the title bar shows with `onMode`. */
  mode?: SidebarMode;
  onMode?(mode: SidebarMode): void;
  /** A downloaded update (REL-129): the badge at the right of «Настройки»; a click installs it and restarts. */
  update?: { version: string; onInstall(): void };
  /** Stand only: the update badge as under the pointer, with its tooltip. */
  forceUpdateHover?: boolean;
  /**
   * The app's version (POLISH-138): quiet text at the right of «Настройки», where the update badge stands, while
   * no update is ready; `dev` marks a dev run.
   */
  appVersion?: { version: string; dev?: boolean };
}

/** Title bar of the sidebar: room for the traffic lights, «sidebar» and «search». Also the settings menu's (CONN-039). */
export function SidebarTitlebar({
  overlay,
  onToggleSidebar,
  onSearch,
  onToggleHover,
  forceToggleHover,
  mode,
  onMode,
}: Pick<SidebarProps, "overlay" | "onToggleSidebar" | "onSearch" | "forceToggleHover" | "mode" | "onMode"> & { onToggleHover?(hover: boolean): void }) {
  const { t } = useTranslation();
  return (
    <div className={s.titlebar}>
      <TrafficLights />
      <span className={s.titlebarSpacer} />
      <IconButton
        icon={PanelLeft}
        label={t(overlay ? "sidebar.pin" : "sidebar.toggle")}
        className={overlay ? s.pinHit : undefined}
        onClick={onToggleSidebar}
        onPointerEnter={() => onToggleHover?.(true)}
        onPointerLeave={() => onToggleHover?.(false)}
        data-force-state={forceToggleHover ? "hover" : undefined}
      />
      <IconButton icon={Search} label={t("sidebar.search")} onClick={onSearch} />
      {onMode && <ModeSwitch mode={mode ?? "projects"} onMode={onMode} />}
    </div>
  );
}

/**
 * «Чат / Проекты» (POLISH-113): two icon buttons on one plate, the picked one on a raised fill (as in Claude Code,
 * with icons of its own). Its buttons do not drag the window (`.titlebar button`); the plate between them does.
 */
export function ModeSwitch({ mode, onMode }: { mode: SidebarMode; onMode(mode: SidebarMode): void }) {
  const { t } = useTranslation();
  const item = (value: SidebarMode, icon: typeof MessageSquare, label: string, tip: string) => (
    <button
      type="button"
      aria-pressed={mode === value}
      aria-label={label}
      title={tip}
      className={mode === value ? `${s.modeItem} ${s.modeItemActive}` : s.modeItem}
      data-mode={value}
      onClick={() => onMode(value)}
    >
      <Icon icon={icon} size={16} />
    </button>
  );
  return (
    <div className={s.modeSwitch} role="group" aria-label={t("chatMode.switchLabel")} data-mode-switch="">
      {item("chat", MessageSquare, t("chatMode.chat"), t("chatMode.chatTip"))}
      {item("projects", FolderCode, t("chatMode.projects"), t("chatMode.projectsTip"))}
    </div>
  );
}

/**
 * The update badge (REL-129, the user's decision): a circle in the accent colour with an arrow down at the right
 * of the «Настройки» row, as in Claude Code in our colours. Hover and keyboard focus show «Обновить до X.Y.Z и
 * перезапустить» above it; a click installs at once, without a question.
 */
export function UpdateBadge({ version, onInstall, forceHover }: { version: string; onInstall(): void; forceHover?: boolean }) {
  const { t } = useTranslation();
  const [hover, setHover] = useState(false);
  const [focus, setFocus] = useState(false);
  const label = t("updates.badge", { version });
  return (
    <>
      <button
        type="button"
        className={s.updateBadge}
        aria-label={label}
        data-update-badge=""
        data-force-state={forceHover ? "hover" : undefined}
        onClick={onInstall}
        onPointerEnter={() => setHover(true)}
        onPointerLeave={() => setHover(false)}
        onFocus={() => setFocus(true)}
        onBlur={() => setFocus(false)}
      >
        <Icon icon={ArrowDown} size={12} />
      </button>
      {(hover || focus || forceHover) && <Tooltip className={s.updateTip}>{label}</Tooltip>}
    </>
  );
}

export function Sidebar({
  tree,
  footerExtra,
  onNewSession,
  onOpenSettings,
  onToggleSidebar,
  onSearch,
  overlay,
  forceToggleHover,
  offline,
  mode,
  onMode,
  update,
  forceUpdateHover,
  appVersion,
}: SidebarProps) {
  const { t } = useTranslation();
  const [toggleHover, setToggleHover] = useState(false);
  const showTip = overlay && (toggleHover || forceToggleHover);
  return (
    <nav className={overlay ? `${s.sidebar} ${s.overlay}` : s.sidebar} data-stroke={overlay ? "line-strong" : undefined}>
      <SidebarTitlebar
        overlay={overlay}
        onToggleSidebar={onToggleSidebar}
        onSearch={onSearch}
        onToggleHover={setToggleHover}
        forceToggleHover={forceToggleHover}
        mode={mode}
        onMode={onMode}
      />
      <button type="button" className={s.newSession} data-stroke="line" onClick={onNewSession}>
        <Icon icon={SquarePen} size={16} />
        <span className={s.newSessionLabel}>{t(mode === "chat" ? "chatMode.newChat" : "sidebar.newSession")}</span>
      </button>
      <div className={s.tree} data-offline={offline || undefined}>
        {tree}
      </div>
      <div className={s.footer} data-stroke="line" data-edge="top">
        {offline && <DaemonDownRow />}
        {footerExtra}
        <div className={s.settingsRow}>
          <button type="button" className={s.footerItem} onClick={onOpenSettings}>
            <Icon icon={Settings} size={16} />
            <span className={s.footerLabel}>{t("sidebar.settings")}</span>
          </button>
          {update ? (
            <UpdateBadge version={update.version} onInstall={update.onInstall} forceHover={forceUpdateHover} />
          ) : (
            appVersion && (
              <span className={s.appVersion} data-app-version="">
                {t(appVersion.dev ? "updates.appVersionDev" : "updates.appVersion", { version: appVersion.version })}
              </span>
            )
          )}
        </div>
      </div>
      {showTip && (
        <Tooltip className={s.pinTip} shortcut={SHORTCUTS.toggleSidebar}>
          {t("sidebar.pin")}
        </Tooltip>
      )}
    </nav>
  );
}
