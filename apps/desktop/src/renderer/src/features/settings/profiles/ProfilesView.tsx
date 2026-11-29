// «Профили моделей» (SPEC 4.3, CONN-040; not drawn in design.pen, built from screen 5's rows by the
// user's decision): the connection and the model, then the profile's fields with their defaults. A
// field the profile sets shows «Сбросить»; an empty number field is the default (its placeholder).
// Presentational: data and actions through props (connected.tsx, the stand).
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { ClientError, ConversationFormat, ModelProfile, ModelProfileDefaults, ModelProfileInput, ProfileCompat } from "@code-gremlin/client";
import { useFormat } from "@/i18n/format";
import { Button, Toggle, type MenuEntry } from "@/ui";
import { Dropdown } from "../Dropdown";
import { ModelValue, SettingsBlock, SettingsError, SettingsInput, SettingsLink, SettingsPage, SettingsRow, TextValue } from "../SettingsRows";
import { profileErrorText } from "./errors";
import s from "./Profiles.module.css";

export interface ProfileConnection {
  id: string;
  name: string;
  kind: "local" | "cloud";
  /** Models one can set a profile for: what the server lists now and those with a stored profile. */
  models: readonly string[];
}

export interface ProfilesViewProps {
  connections: readonly ProfileConnection[];
  /** The connection and model shown (`modelId` null: the connection lists none); null: no connections. */
  target: { connectionId: string; modelId: string | null } | null;
  onTarget(target: { connectionId: string; modelId?: string }): void;
  /** The stored profile (`{}`: none). */
  profile: ModelProfile;
  /** What the model uses where the profile sets nothing; null while it loads or when it failed. */
  defaults: ModelProfileDefaults | null;
  /** `getProfile` failed (e.g. `unknown_model`). */
  loadError?: ClientError | null;
  /** The last change or reset failed, not because of one field. */
  error?: ClientError | null;
  /** A refused field, by `params.field` (`contextWindow`, `compat.supportsStore`). */
  fieldErrors?: Readonly<Record<string, ClientError>>;
  onChange(changes: ModelProfileInput): void;
  onResetAll(): void;
  /** A field went back to what is stored (emptied or Escape): its error no longer applies. */
  onDismissError?(field: string): void;
  /** Changes when the profile was reset: the fields start over. */
  formKey?: number;
}

const NUMBER_FIELDS = ["contextWindow", "maxTokens", "temperature", "repeatPenalty"] as const;
/** Fields that take a fraction. */
const DECIMAL: readonly NumberField[] = ["temperature", "repeatPenalty"];
type NumberField = (typeof NUMBER_FIELDS)[number];
const EDIT_MODES = ["edit", "write"] as const;
const CACHE = ["none", "short", "long"] as const;
const MAX_TOKENS_FIELDS = ["max_tokens", "max_completion_tokens"] as const;
const THINKING_FORMATS = ["openai", "openrouter", "deepseek", "zai", "qwen", "qwen-chat-template"] as const;

export function ProfilesView(p: ProfilesViewProps) {
  const { t } = useTranslation();
  const { target, profile, defaults } = p;
  const connection = p.connections.find((c) => c.id === target?.connectionId) ?? null;
  const own = Object.keys(profile).length > 0;
  const connectionItems: MenuEntry[] = p.connections.map((c) => ({ id: c.id, label: c.name }));
  const modelItems: MenuEntry[] = (connection?.models ?? []).map((m) => ({ id: m, label: m }));

  return (
    <SettingsPage
      title={t("settings.sections.profiles")}
      subtitle={t("settingsProfiles.subtitle")}
      actions={
        target?.modelId && (
          <Button disabled={!own} onClick={p.onResetAll}>
            {t("settingsProfiles.resetAll")}
          </Button>
        )
      }
    >
      {p.connections.length === 0 ? (
        <p className={s.empty}>{t("settingsProfiles.noConnections")}</p>
      ) : (
        <SettingsBlock>
          <SettingsRow label={t("settingsProfiles.connection")}>
            <Dropdown
              label={t("settingsProfiles.connection")}
              items={connectionItems}
              selected={connection?.id}
              menuWidth={260}
              onSelect={(id) => p.onTarget({ connectionId: id })}
            >
              <TextValue>{connection?.name ?? "-"}</TextValue>
            </Dropdown>
          </SettingsRow>
          <SettingsRow label={t("settingsProfiles.model")} hint={own ? t("settingsProfiles.hasProfile") : target?.modelId ? t("settingsProfiles.noProfile") : undefined}>
            {connection && connection.models.length > 0 ? (
              <Dropdown
                label={t("settingsProfiles.model")}
                items={modelItems}
                selected={target?.modelId ?? undefined}
                menuWidth={360}
                onSelect={(id) => p.onTarget({ connectionId: connection.id, modelId: id })}
              >
                <ModelValue model={target?.modelId ?? "-"} />
              </Dropdown>
            ) : (
              <span className={s.muted}>{t("settingsProfiles.noModels")}</span>
            )}
          </SettingsRow>
        </SettingsBlock>
      )}
      {target?.modelId && p.loadError && <SettingsError>{profileErrorText(t, p.loadError)}</SettingsError>}
      {target?.modelId && p.error && <SettingsError>{profileErrorText(t, p.error)}</SettingsError>}
      {target?.modelId && defaults && (
        // A new model or a reset profile starts the fields over (typed drafts and all).
        <ProfileFields key={`${target.connectionId}\n${target.modelId}\n${p.formKey ?? 0}`} {...p} defaults={defaults} cloud={connection?.kind === "cloud"} />
      )}
    </SettingsPage>
  );
}

function ProfileFields({ profile, defaults, cloud, fieldErrors, onChange, onDismissError }: ProfilesViewProps & { defaults: ModelProfileDefaults; cloud: boolean }) {
  const { t } = useTranslation();
  const f = useFormat();
  const fieldError = (field: string) => fieldErrors?.[field];
  // An override the connection no longer allows is ignored by the daemon: show what it uses (the override
  // keeps its «Сбросить»).
  const format = profile.format && defaults.formats.includes(profile.format) ? profile.format : defaults.format;
  const reset = (field: keyof ModelProfileInput, set: boolean) =>
    set ? (
      <SettingsLink quiet onClick={() => onChange({ [field]: null })}>
        {t("settingsProfiles.reset")}
      </SettingsLink>
    ) : null;
  // The hint goes in the row's tooltip; a refused value stays visible under the field (POLISH-117).
  const rowHint = (field: string, text: ReactNode) => {
    const err = fieldError(field);
    return {
      hint: text,
      error: err ? (
        <span className={s.error} role="alert">
          {profileErrorText(t, err)}
        </span>
      ) : undefined,
    };
  };
  const defaultHint = (value: string) => t("settingsProfiles.default", { value });
  const tokens = (n: number) => f.number(n);

  const numberRow = (field: NumberField, label: string, def: number | null, extra?: string) => (
    <SettingsRow
      label={label}
      {...rowHint(
        field,
        [def === null ? t("settingsProfiles.temperatureDefault") : defaultHint(DECIMAL.includes(field) ? String(def) : tokens(def)), extra].filter(Boolean).join(" · "),
      )}
    >
      <NumberInput
        field={field}
        label={label}
        value={profile[field]}
        placeholder={def === null ? t("settingsProfiles.serverDecides") : String(def)}
        invalid={!!fieldError(field)}
        onCommit={(v) => onChange({ [field]: v })}
        onRevert={() => fieldError(field) && onDismissError?.(field)}
      />
      {reset(field, profile[field] !== undefined)}
    </SettingsRow>
  );

  const enumRow = <T extends string>(field: "editMode" | "format" | "cacheRetention", label: string, values: readonly T[], value: T, def: T, labelOf: (v: T) => string, note?: string) => (
    <SettingsRow label={label} {...rowHint(field, [defaultHint(labelOf(def)), note].filter(Boolean).join(" · "))}>
      <Dropdown
        label={label}
        items={values.map((v) => ({ id: v, label: labelOf(v) }))}
        selected={value}
        disabled={values.length < 2}
        menuWidth={240}
        onSelect={(id) => onChange({ [field]: id })}
      >
        <TextValue>{labelOf(value)}</TextValue>
      </Dropdown>
      {reset(field, profile[field] !== undefined)}
    </SettingsRow>
  );

  const reasoning = profile.reasoning ?? defaults.reasoning;
  const compatDefaults = defaults.compat[format === "chat" ? "chat" : format === "responses" ? "responses" : "messages"] as Record<string, unknown> | undefined;
  const compat = (profile.compat ?? {}) as Record<string, unknown>;
  // As the daemon decides it: long retention in effect and a server that keeps it (POLISH-072).
  const longCache =
    format === "chat" && (profile.cacheRetention ?? defaults.cacheRetention) === "long" && (compat.supportsLongCacheRetention ?? compatDefaults?.supportsLongCacheRetention) === true;

  return (
    <>
      <SettingsBlock title={t("settingsProfiles.blocks.model")}>
        {numberRow("contextWindow", t("settingsProfiles.fields.contextWindow"), defaults.contextWindow)}
        {numberRow(
          "maxTokens",
          t("settingsProfiles.fields.maxTokens"),
          defaults.maxTokens,
          defaults.maxTokensLimit !== undefined ? t("settingsProfiles.maxTokensLimit", { value: tokens(defaults.maxTokensLimit) }) : undefined,
        )}
        {numberRow("temperature", t("settingsProfiles.fields.temperature"), defaults.temperature, t("settingsProfiles.temperatureRange"))}
        {/* POLISH-088: only a local Chat server gets it; a daemon before it has no such field (no default). */}
        {!cloud &&
          format === "chat" &&
          defaults.repeatPenalty !== undefined &&
          numberRow("repeatPenalty", t("settingsProfiles.fields.repeatPenalty"), defaults.repeatPenalty, t("settingsProfiles.repeatPenaltyHint"))}
        <SettingsRow label={t("settingsProfiles.fields.reasoning")} {...rowHint("reasoning", defaultHint(t(defaults.reasoning ? "settingsProfiles.on" : "settingsProfiles.off")))}>
          <Toggle checked={reasoning} label={t("settingsProfiles.fields.reasoning")} onChange={(v) => onChange({ reasoning: v })} />
          <TextValue>{t(reasoning ? "settingsProfiles.on" : "settingsProfiles.off")}</TextValue>
          {reset("reasoning", profile.reasoning !== undefined)}
        </SettingsRow>
        {enumRow(
          "editMode",
          t("settingsProfiles.fields.editMode"),
          EDIT_MODES,
          profile.editMode ?? defaults.editMode,
          defaults.editMode,
          (v) => t(`settingsProfiles.editModes.${v}`),
          t("settingsProfiles.editModeHint"),
        )}
        {enumRow(
          "format",
          t("settingsProfiles.fields.format"),
          defaults.formats,
          format,
          defaults.format,
          (v: ConversationFormat) => t(`settingsConnections.form.formats.${v}`),
        )}
        {cloud &&
          enumRow(
            "cacheRetention",
            t("settingsProfiles.fields.cacheRetention"),
            CACHE,
            profile.cacheRetention ?? defaults.cacheRetention,
            defaults.cacheRetention,
            (v) => t(`settingsProfiles.cache.${v}`),
            t("settingsProfiles.cacheHint"),
          )}
      </SettingsBlock>
      {compatDefaults && (
        <SettingsBlock title={t("settingsProfiles.blocks.compat", { format: t(`settingsConnections.form.formats.${format}`) })}>
          {Object.keys(compatDefaults).map((flag) => {
            const def = compatDefaults[flag];
            const set = compat[flag] !== undefined;
            const value = set ? compat[flag] : def;
            const field = `compat.${flag}`;
            const resetFlag = set ? (
              <SettingsLink quiet onClick={() => onChange({ compat: { [flag]: null } })}>
                {t("settingsProfiles.reset")}
              </SettingsLink>
            ) : null;
            const label = <span className={s.flag}>{flag}</span>;
            const note = t(`settingsProfiles.compat.${flag}`, { defaultValue: "" });
            if (typeof def === "boolean") {
              // A local connection never sends the cloud cache key (POLISH-072), whatever the profile says:
              // the switch is off and locked, with why.
              const locked = flag === "sendPromptCacheKey" && !cloud;
              // A cloud profile with the long cache its server supports sends the key though the flag is
              // unset (the daemon's `profiledModel`): shown on, so the first click turns it off.
              const byLongCache = flag === "sendPromptCacheKey" && cloud && !set && def !== true && longCache;
              const on = !locked && (value === true || byLongCache);
              const notes = [
                defaultHint(t(def ? "settingsProfiles.on" : "settingsProfiles.off")),
                note,
                locked ? t("settingsProfiles.localCacheKey") : byLongCache ? t("settingsProfiles.longCacheKey") : "",
              ];
              return (
                <SettingsRow key={flag} label={label} {...rowHint(field, notes.filter(Boolean).join(" · "))}>
                  <Toggle checked={on} disabled={locked} label={flag} onChange={(v) => onChange({ compat: { [flag]: v } as ProfileCompat })} />
                  <TextValue>{t(on ? "settingsProfiles.on" : "settingsProfiles.off")}</TextValue>
                  {resetFlag}
                </SettingsRow>
              );
            }
            const values: readonly string[] = flag === "maxTokensField" ? MAX_TOKENS_FIELDS : flag === "thinkingFormat" ? THINKING_FORMATS : [String(def)];
            return (
              <SettingsRow key={flag} label={label} {...rowHint(field, [defaultHint(String(def)), note].filter(Boolean).join(" · "))}>
                <Dropdown label={flag} items={values.map((v) => ({ id: v, label: v }))} selected={String(value)} menuWidth={240} onSelect={(id) => onChange({ compat: { [flag]: id } as ProfileCompat })}>
                  <span className={s.mono}>{String(value)}</span>
                </Dropdown>
                {resetFlag}
              </SettingsRow>
            );
          })}
        </SettingsBlock>
      )}
    </>
  );
}

/**
 * A number of the profile: the field holds the profile's own value, empty is the default (its
 * placeholder). Enter or leaving the field saves a change; Escape puts the value back; an empty field
 * goes back to the default.
 */
function NumberInput({
  field,
  label,
  value,
  placeholder,
  invalid,
  onCommit,
  onRevert,
}: {
  field: NumberField;
  label: string;
  value: number | undefined;
  placeholder: string;
  invalid?: boolean;
  onCommit(value: number | null): void;
  /** The field holds the stored value again. */
  onRevert?(): void;
}) {
  const shown = value === undefined ? "" : String(value);
  const [text, setText] = useState(shown);
  // A new value from the daemon (saved, reset, another window) replaces the text, unless it was edited
  // since the last save went out (that edit is newer than the value coming back).
  const prevShown = useRef(shown);
  const submitted = useRef<string | null>(null);
  useEffect(() => {
    setText((cur) => (cur === prevShown.current || cur.trim() === submitted.current ? shown : cur));
    prevShown.current = shown;
    submitted.current = null;
  }, [shown]);
  const commit = () => {
    const trimmed = text.trim().replace(",", ".");
    if (trimmed === shown) return onRevert?.();
    if (trimmed === "") {
      if (value !== undefined) onCommit(null);
      else onRevert?.();
      return;
    }
    submitted.current = text.trim();
    const n = Number(trimmed);
    // The daemon checks ranges (`profile_invalid`); a word is not a number to send.
    onCommit(Number.isFinite(n) ? n : NaN);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") {
      e.preventDefault();
      commit();
    } else if (e.key === "Escape" && (text !== shown || invalid)) {
      e.preventDefault();
      e.stopPropagation();
      setText(shown);
      onRevert?.();
    }
  };
  return (
    <SettingsInput
      mono
      width={160}
      inputMode={DECIMAL.includes(field) ? "decimal" : "numeric"}
      aria-label={label}
      value={text}
      placeholder={placeholder}
      invalid={invalid}
      onChange={(e) => setText(e.target.value)}
      onBlur={commit}
      onKeyDown={onKeyDown}
    />
  );
}
