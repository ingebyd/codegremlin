// «Группы с начала сессии» (TOOL-173; not in design.pen, built from screen 5's rows): a block of «Подключения» under
// «По умолчанию для новых сессий», a switch per tool group the daemon turns on at a new session's start, and the note
// that models with a small window start with the core only. Presentational: data and actions come through props
// (connected.tsx).
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import type { ClientError, ToolGroupName } from "@code-gremlin/client";
import { Toggle } from "@/ui";
import { TOOL_GROUPS } from "@/features/tool-groups/groups";
import { SettingsBlock, SettingsError, SettingsRow } from "../SettingsRows";
import s from "./ToolGroups.module.css";

export interface ToolGroupsViewProps {
  /** The groups on from the start, as the daemon has them (or as last asked for, while that is on its way). */
  startGroups: readonly ToolGroupName[];
  /** The groups the daemon knows, in the protocol's order (CNV-171: no `canvas` before protocol 40). Default: all. */
  groups?: readonly ToolGroupName[];
  /** A refused change. */
  error?: ClientError | null;
  /** The whole new list, in the protocol's order. */
  onChange(startGroups: ToolGroupName[]): void;
}

/** Text of a refused change. */
export function toolGroupsErrorText(t: TFunction, error: ClientError): string {
  switch (error.code) {
    case "tool_groups_settings_invalid":
    case "config_write_failed":
    case "unsupported_by_daemon":
    case "not_connected":
      return t(`toolGroups.settings.errors.${error.code}`);
    case "connection_lost":
      return t("toolGroups.settings.errors.not_connected");
    default:
      return t("toolGroups.settings.errors.other", { code: error.code });
  }
}

export function ToolGroupsView({ startGroups, groups = TOOL_GROUPS, error, onChange }: ToolGroupsViewProps) {
  const { t } = useTranslation();
  const toggle = (group: ToolGroupName, on: boolean) => onChange(groups.filter((g) => (g === group ? on : startGroups.includes(g))));
  return (
    <SettingsBlock title={t("toolGroups.settings.title")} id="settings-tool-groups">
      <p className={s.note}>{t("toolGroups.settings.hint")}</p>
      {groups.map((g) => {
        const label = t(`toolGroups.names.${g}`);
        return (
          <SettingsRow key={g} label={label}>
            <Toggle checked={startGroups.includes(g)} onChange={(on) => toggle(g, on)} label={label} />
          </SettingsRow>
        );
      })}
      {error && <SettingsError>{toolGroupsErrorText(t, error)}</SettingsError>}
    </SettingsBlock>
  );
}
