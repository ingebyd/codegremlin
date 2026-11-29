// «По умолчанию для новых сессий» (screen 5): main model, chips' model, permission mode.
import { useTranslation } from "react-i18next";
import type { ClientError, PermissionMode } from "@code-gremlin/client";
import { errorText } from "../connections/errors";
import s from "../connections/Connections.module.css";
import type { MenuEntry } from "@/ui";
import { Dropdown } from "../Dropdown";
import { ModelValue, SettingsBlock, SettingsRow, TextValue } from "../SettingsRows";
import type { ModelRef } from "./defaultsStore";

/** Models one can pick, by connection. */
export interface ModelChoice {
  connectionId: string;
  connectionName: string;
  models: readonly string[];
}

export interface DefaultsViewProps {
  choices: readonly ModelChoice[];
  model: ModelRef | null;
  chipModel: ModelRef | null;
  /** Null while the daemon has not said. */
  mode: PermissionMode | null;
  onModel(ref: ModelRef | null): void;
  onChipModel(ref: ModelRef | null): void;
  onMode(mode: PermissionMode): void;
  /** Setting the mode failed (e.g. `config_write_failed`): said under it. */
  modeError?: ClientError | null;
  /** Name of a connection the choices do not list (its server is off now). */
  connectionName?(id: string): string;
}

const refId = (r: ModelRef) => `${r.connectionId}\n${r.modelId}`;
const fromId = (id: string): ModelRef => {
  const i = id.indexOf("\n");
  return { connectionId: id.slice(0, i), modelId: id.slice(i + 1) };
};
const NONE = "none";
/** The block's element id: «Правила Авто» scrolls to it (CONN-040). */
export const DEFAULTS_BLOCK_ID = "settings-defaults";

export function DefaultsView({ choices, model, chipModel, mode, onModel, onChipModel, onMode, modeError, connectionName }: DefaultsViewProps) {
  const { t } = useTranslation();
  const nameOf = (id: string) => choices.find((c) => c.connectionId === id)?.connectionName ?? connectionName?.(id) ?? id;
  const items = (none: string): MenuEntry[] => [
    { id: NONE, label: none },
    ...choices.flatMap((c): MenuEntry[] => [
      { kind: "separator", id: `sep-${c.connectionId}` },
      ...c.models.map((m) => ({ id: refId({ connectionId: c.connectionId, modelId: m }), label: `${m} · ${c.connectionName}` })),
    ]),
  ];
  const value = (ref: ModelRef | null, none: string) => (ref ? <ModelValue model={ref.modelId} connection={nameOf(ref.connectionId)} /> : <TextValue>{none}</TextValue>);
  // SPEC 7: all three modes can be the default.
  const modes: PermissionMode[] = ["ask", "auto", "bypass"];
  const lastUsed = t("settingsDefaults.lastUsed");
  const asSession = t("settingsDefaults.asSession");
  return (
    <SettingsBlock title={t("settingsDefaults.title")} id={DEFAULTS_BLOCK_ID}>
      <SettingsRow label={t("settingsDefaults.mainModel")}>
        <Dropdown
          label={t("settingsDefaults.mainModel")}
          items={items(lastUsed)}
          selected={model ? refId(model) : NONE}
          menuWidth={320}
          onSelect={(id) => onModel(id === NONE ? null : fromId(id))}
        >
          {value(model, lastUsed)}
        </Dropdown>
      </SettingsRow>
      <SettingsRow label={t("settingsDefaults.chipModel")} hint={t("settingsDefaults.chipHint")}>
        <Dropdown
          label={t("settingsDefaults.chipModel")}
          items={items(asSession)}
          selected={chipModel ? refId(chipModel) : NONE}
          menuWidth={320}
          onSelect={(id) => onChipModel(id === NONE ? null : fromId(id))}
        >
          {value(chipModel, asSession)}
        </Dropdown>
      </SettingsRow>
      <SettingsRow
        label={t("settingsDefaults.mode")}
        hint={t("settingsDefaults.modeHint")}
        error={
          modeError ? (
            <span className={s.error} role="alert">
              {errorText(t, modeError)}
            </span>
          ) : undefined
        }
      >
        <Dropdown
          label={t("settingsDefaults.mode")}
          items={modes.map((m) => ({ id: m, label: t(`settingsDefaults.modes.${m}`) }))}
          selected={mode ?? undefined}
          disabled={mode === null}
          menuWidth={160}
          onSelect={(id) => onMode(id as PermissionMode)}
        >
          <TextValue>{mode ? t(`settingsDefaults.modes.${mode}`) : "-"}</TextValue>
        </Dropdown>
      </SettingsRow>
    </SettingsBlock>
  );
}
