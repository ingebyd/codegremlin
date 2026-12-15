// Who gets a server from the settings (MCP-181): «Глобальный» (every session) or the projects picked in a
// multi-select (projects = the folders sessions were made in, plus «Выбрать папку…»). The label next to a server's
// name says which, with the projects in its tooltip. Presentational; used by the MCP form and the connector cards.
import { useEffect, useRef, useState } from "react";
import { ChevronDown } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Icon, Menu, Toggle, type MenuEntry } from "@/ui";
import { homeDir, tildePath } from "@/features/composer/models";
import { folderKey, trimFolder } from "@/paths";
import d from "../Dropdown.module.css";
import s from "./Mcp.module.css";

/** Id of «Выбрать папку…» in the menu (not a path: paths are full). */
const PICK = "pick-folder";

/** A folder path without a trailing slash: «/w/p» and «/w/p/» are one project. */
export const projectPath = (path: string) => trimFolder(path);

/** «Глобальный» or «N проектов» next to a server's name; the projects in the tooltip. */
export function AccessLabel({ projects }: { projects?: readonly string[] }) {
  const { t } = useTranslation();
  const home = homeDir();
  if (!projects) return <span className={s.access}>{t("mcpAccess.global")}</span>;
  return (
    <span className={s.access} title={projects.map((p) => tildePath(p, home)).join("\n")} data-limited="">
      {t("mcpAccess.projects", { count: projects.length })}
    </span>
  );
}

export interface AccessControlProps {
  /** null: global. */
  projects: readonly string[] | null;
  /** The projects to offer (sessions' folders); the chosen ones are offered too. */
  choices: readonly string[];
  onChange(projects: string[] | null): void;
  /** «Выбрать папку…»: the folder picked, null when cancelled. */
  onPickFolder(): Promise<string | null>;
  /** Off with no project chosen, and that was submitted. */
  invalid?: boolean;
  disabled?: boolean;
}

/** The switch «Глобальный» and, off, the multi-select of projects. */
export function AccessControl({ projects, choices, onChange, onPickFolder, invalid, disabled }: AccessControlProps) {
  const { t } = useTranslation();
  // The projects picked before the switch went on again: back when it goes off.
  const last = useRef<string[]>(projects ? [...projects] : []);
  if (projects) last.current = [...projects];
  return (
    <span className={s.accessLine}>
      <span className={s.accessSwitch}>
        <Toggle checked={projects === null} label={t("mcpAccess.globalSwitch")} disabled={disabled} onChange={(on) => onChange(on ? null : [...last.current])} />
        <span className={s.accessSwitchLabel} aria-hidden>
          {t("mcpAccess.globalSwitch")}
        </span>
      </span>
      {projects !== null && <ProjectsPicker projects={projects} choices={choices} onChange={onChange} onPickFolder={onPickFolder} invalid={invalid} disabled={disabled} />}
    </span>
  );
}

function ProjectsPicker({ projects, choices, onChange, onPickFolder, invalid, disabled }: Omit<AccessControlProps, "projects"> & { projects: readonly string[] }) {
  const { t } = useTranslation();
  const home = homeDir();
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

  const has = (path: string) => projects.some((x) => folderKey(x) === folderKey(path));
  const all = [...new Map([...choices.map(projectPath), ...projects].map((p) => [folderKey(p), p])).values()].sort((a, b) => a.localeCompare(b));
  const items: MenuEntry[] = [
    // No picks while a save is under way (a connector's: one change at a time, codex round 2).
    ...all.map((p) => ({ id: p, label: tildePath(p, home), checked: has(p), multi: true, ...(disabled ? { disabled: true } : {}) })),
    ...(all.length ? [{ kind: "separator" as const, id: "sep" }] : []),
    { id: PICK, label: t("mcpAccess.pickFolder"), ...(disabled ? { disabled: true } : {}) },
  ];
  const close = () => {
    setOpen(false);
    trigger.current?.focus();
  };
  const select = (id: string) => {
    if (id === PICK) {
      close();
      void onPickFolder().then((path) => {
        if (!path) return;
        const p = projectPath(path);
        if (!has(p)) onChange([...projects, p]);
      });
      return;
    }
    // A pick keeps the menu open: several projects in a row.
    onChange(has(id) ? projects.filter((x) => folderKey(x) !== folderKey(id)) : [...projects, id]);
  };
  return (
    <div
      ref={ref}
      className={d.wrap}
      onBlur={(e) => {
        if (open && !ref.current?.contains(e.relatedTarget as Node | null)) setOpen(false);
      }}
    >
      <button
        ref={trigger}
        type="button"
        className={d.trigger}
        aria-label={t("mcpAccess.projectsLabel")}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-invalid={invalid || undefined}
        disabled={disabled}
        title={projects.map((p) => tildePath(p, home)).join("\n") || undefined}
        onClick={() => setOpen((o) => !o)}
      >
        <span className={s.accessValue} data-invalid={invalid || undefined}>
          {projects.length ? t("mcpAccess.projects", { count: projects.length }) : t("mcpAccess.choose")}
        </span>
        <Icon icon={ChevronDown} size={13} className={d.chevron} />
      </button>
      {open && <Menu items={items} width={360} maxHeight={318} className={d.menu} onSelect={select} onClose={close} />}
    </div>
  );
}
