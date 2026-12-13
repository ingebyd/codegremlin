// Settings menu (DESIGN-SPEC 11.2, screen 5): it takes the place of the session tree in the sidebar.
// «Назад к сессиям esc», the sections and the daemon status at the bottom.
import { ArrowLeft, Bell, Blocks, Brain, Cable, Cpu, Globe, Image, Plug, ShieldCheck, Shrink, SlidersHorizontal, SquareTerminal, type LucideIcon } from "lucide-react";
import { useTranslation } from "react-i18next";
import { SHORTCUTS } from "@/app/shortcuts";
import { SidebarTitlebar } from "@/features/sidebar/Sidebar";
import { Icon, Keycap } from "@/ui";
import { SETTINGS_SECTIONS, type SettingsSection } from "./settingsStore";
import s from "./SettingsSidebar.module.css";

const ICONS: Record<SettingsSection, LucideIcon> = {
  general: SlidersHorizontal,
  connections: Plug,
  profiles: Cpu,
  autoRules: ShieldCheck,
  mcp: Blocks,
  connectors: Cable,
  compaction: Shrink,
  memory: Brain,
  web: Globe,
  images: Image,
  cli: SquareTerminal,
  notifications: Bell,
};

export interface SettingsSidebarProps {
  section: SettingsSection;
  onSelect(section: SettingsSection): void;
  onBack(): void;
  /** The daemon's version and pid; absent while unknown. */
  daemon?: { version: string; pid: number } | null;
  /** No link to the daemon: the status says so in red. */
  offline?: boolean;
  /** Sections the daemon does not have (LINK-105: «Коннекторы» before protocol 15). */
  hidden?: readonly SettingsSection[];
  onToggleSidebar?(): void;
  onSearch?(): void;
}

export function SettingsSidebar({ section, onSelect, onBack, daemon, offline, onToggleSidebar, onSearch, hidden }: SettingsSidebarProps) {
  const { t } = useTranslation();
  return (
    <nav className={s.sidebar} aria-label={t("settings.title")}>
      <SidebarTitlebar onToggleSidebar={onToggleSidebar} onSearch={onSearch} />
      <button type="button" className={s.back} onClick={onBack}>
        <Icon icon={ArrowLeft} size={15} />
        <span className={s.backLabel}>{t("settings.back")}</span>
        <Keycap>{SHORTCUTS.escape}</Keycap>
      </button>
      <div className={s.sectionTitle}>{t("settings.title")}</div>
      {SETTINGS_SECTIONS.filter((id) => !hidden?.includes(id)).map((id) => (
        <button
          key={id}
          type="button"
          className={s.item}
          aria-current={id === section ? "page" : undefined}
          data-stroke={id === section ? "" : undefined}
          onClick={() => onSelect(id)}
        >
          <Icon icon={ICONS[id]} size={16} />
          <span className={s.itemLabel}>{t(`settings.sections.${id}`)}</span>
        </button>
      ))}
      <span className={s.spacer} />
      <div className={s.daemon} data-stroke="line" data-edge="top" role="status">
        <span className={s.dot} data-offline={offline || undefined} />
        <span className={s.daemonText} data-offline={offline || undefined}>
          {offline ? t("connection.footer") : daemon ? t("settings.daemon", { version: daemon.version, pid: daemon.pid }) : ""}
        </span>
      </div>
    </nav>
  );
}
