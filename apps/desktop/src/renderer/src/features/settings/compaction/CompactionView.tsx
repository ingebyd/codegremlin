// «Сжатие контекста» (COMPACT-060; not drawn in design.pen, built from screen 5's rows like «MCP»): the
// method (summary or Jev through OpenRouter) with the note that Jev sends the conversation to the cloud,
// the fill threshold, and the OpenRouter key (enter, check, delete; only «ключ задан» is ever shown).
// Presentational: data and actions come through props (connected.tsx, the stand).
import { useEffect, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import type { ClientError, CompactionMethodId, CompactionSettings, OpenRouterKeyTest } from "@code-gremlin/client";
import { Button, type MenuEntry } from "@/ui";
import { Dropdown } from "../Dropdown";
import { SettingsBlock, SettingsError, SettingsInput, SettingsLink, SettingsPage, SettingsRow, TextValue } from "../SettingsRows";
import { compactionSettingsErrorText } from "./errors";
import s from "./Compaction.module.css";

export type KeyBusy = "save" | "test" | "delete";

export interface CompactionViewProps {
  /** Null until the daemon sent them (or a daemon from before M6). */
  settings: CompactionSettings | null;
  /** Whether the daemon has an OpenRouter key; null: it does not say (before COMPACT-058). */
  hasKey: boolean | null;
  /** The last refused change of the method or the threshold (or a threshold not sent). */
  settingsError?: ClientError | null;
  /** A key command under way. */
  keyBusy?: KeyBusy | null;
  /** The last key check; `draft`: of a key typed here, not stored yet. */
  keyTest?: (OpenRouterKeyTest & { draft?: boolean }) | null;
  /** The last failed save or delete of the key. */
  keyError?: ClientError | null;
  onMethod(method: CompactionMethodId): void;
  /** A new threshold; null: what was typed is not a whole number from 10 to 100 (not sent). */
  onThreshold(value: number | null): void;
  /** Resolves true when the key is stored (the field then clears). */
  onSaveKey(key: string): Promise<boolean> | void;
  /** Checks `key` before storing it, or the stored key without one. */
  onTestKey(key?: string): void;
  onDeleteKey(): void;
  /** The draft key changed, or its editor opened or closed: a check of another key no longer applies. */
  onKeyDraft?(): void;
}

const METHODS: readonly CompactionMethodId[] = ["summary", "jev"];

export function CompactionView(p: CompactionViewProps) {
  const { t } = useTranslation();
  return (
    <SettingsPage title={t("settings.sections.compaction")} subtitle={t("settingsCompaction.subtitle")}>
      <MethodBlock {...p} />
      <KeyBlock {...p} />
    </SettingsPage>
  );
}

function MethodBlock({ settings, hasKey, settingsError, onMethod, onThreshold }: CompactionViewProps) {
  const { t } = useTranslation();
  const items: MenuEntry[] = METHODS.map((m) => ({ id: m, label: t(`settingsCompaction.methods.${m}`) }));
  if (!settings) {
    return (
      <SettingsBlock>
        <p className={s.emptyRow}>{t("settingsCompaction.loading")}</p>
        {settingsError && <SettingsError>{compactionSettingsErrorText(t, settingsError)}</SettingsError>}
      </SettingsBlock>
    );
  }
  const method = settings.method;
  return (
    <SettingsBlock>
      <SettingsRow
        label={t("settingsCompaction.method")}
        hint={
          <span className={s.hints}>
            <span>{t(`settingsCompaction.methodHints.${method === "jev" ? "jev" : "summary"}`)}</span>
            <span className={s.cloud}>{t("settingsCompaction.cloud")}</span>
          </span>
        }
        error={
          method === "jev" &&
          hasKey === false && (
            <span className={s.warn} role="status">
              {t("settingsCompaction.noKey")}
            </span>
          )
        }
      >
        <Dropdown label={t("settingsCompaction.method")} items={items} selected={method} onSelect={(id) => onMethod(id as CompactionMethodId)} menuWidth={220}>
          <TextValue>{t(`settingsCompaction.methods.${method}`, { defaultValue: method })}</TextValue>
        </Dropdown>
      </SettingsRow>
      <SettingsRow label={t("settingsCompaction.threshold")} hint={t("settingsCompaction.thresholdHint")}>
        <span className={s.fieldLine}>
          <PercentField value={settings.threshold} invalid={settingsError?.code === "compaction_settings_invalid" && settingsError.params?.field !== "method"} onCommit={onThreshold} />
          <span className={s.unit}>{t("settingsCompaction.percent")}</span>
        </span>
      </SettingsRow>
      {settingsError && <SettingsError>{compactionSettingsErrorText(t, settingsError)}</SettingsError>}
    </SettingsBlock>
  );
}

/**
 * The threshold: saved on Enter or when the field loses focus. What is not a whole number from 10 to 100
 * goes as null (the section says why); the stored value again (or esc) goes as itself, which clears the error.
 * Only an edit is committed: a blur after Enter does not send the confirmed value back over the one just sent.
 */
function PercentField({ value, invalid, onCommit }: { value: number; invalid?: boolean; onCommit(value: number | null): void }) {
  const { t } = useTranslation();
  const [text, setText] = useState(String(value));
  const [editing, setEditing] = useState(false);
  useEffect(() => {
    if (!editing) setText(String(value));
  }, [value, editing]);
  const commit = () => {
    setEditing(false);
    const trimmed = text.trim();
    const n = Number(trimmed);
    onCommit(/^\d+$/.test(trimmed) && n >= 10 && n <= 100 ? n : null);
  };
  return (
    <SettingsInput
      mono
      width={64}
      inputMode="numeric"
      aria-label={t("settingsCompaction.threshold")}
      value={text}
      invalid={invalid}
      onChange={(e) => {
        setEditing(true);
        setText(e.target.value);
      }}
      onBlur={() => {
        if (editing) commit();
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          commit();
        }
        if (e.key === "Escape") {
          e.preventDefault();
          setEditing(false);
          setText(String(value));
          onCommit(value);
        }
      }}
    />
  );
}

function KeyBlock({ hasKey, keyBusy, keyTest, keyError, onSaveKey, onTestKey, onDeleteKey, onKeyDraft }: CompactionViewProps) {
  const { t } = useTranslation();
  const [text, setText] = useState("");
  const [replacing, setReplacing] = useState(false);
  // A key set or deleted elsewhere (another window) ends a replacement here.
  useEffect(() => {
    if (!hasKey) setReplacing(false);
  }, [hasKey]);
  const editing = hasKey === false || replacing;
  const key = text.trim();
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!key || keyBusy) return;
    if ((await onSaveKey(key)) !== false) {
      setText((cur) => (cur.trim() === key ? "" : cur));
      setReplacing(false);
    }
  };
  return (
    <SettingsBlock title={t("settingsCompaction.key.title")}>
      <p className={s.note}>{t("settingsCompaction.key.note")}</p>
      {hasKey === null ? (
        <p className={s.emptyRow}>{t("settingsCompaction.key.unknown")}</p>
      ) : (
        <SettingsRow label={t("settingsCompaction.key.label")} labelFor={editing ? "openrouter-key" : undefined}>
          {editing ? (
            <form className={s.keyForm} onSubmit={(e) => void submit(e)}>
              <SettingsInput
                id="openrouter-key"
                mono
                type="password"
                width={280}
                aria-label={t("settingsCompaction.key.input")}
                placeholder={t("settingsCompaction.key.placeholder")}
                value={text}
                invalid={!!keyError || keyTest?.ok === false}
                onChange={(e) => {
                  setText(e.target.value);
                  onKeyDraft?.();
                }}
              />
              <Button size="sm" type="submit" disabled={!key || !!keyBusy}>
                {t("settingsCompaction.key.save")}
              </Button>
              <Button size="sm" variant="ghost" disabled={!key || !!keyBusy} onClick={() => onTestKey(key)}>
                {t(keyBusy === "test" ? "settingsCompaction.key.testing" : "settingsCompaction.key.test")}
              </Button>
              {replacing && (
                <SettingsLink
                  quiet
                  // A save under way is not undone by closing the editor.
                  disabled={!!keyBusy}
                  onClick={() => {
                    setReplacing(false);
                    setText("");
                    onKeyDraft?.();
                  }}
                >
                  {t("settingsCompaction.key.cancel")}
                </SettingsLink>
              )}
            </form>
          ) : (
            <>
              <TextValue>{t("settingsCompaction.key.set")}</TextValue>
              <SettingsLink disabled={!!keyBusy} onClick={() => onTestKey()}>
                {t(keyBusy === "test" ? "settingsCompaction.key.testing" : "settingsCompaction.key.test")}
              </SettingsLink>
              <SettingsLink
                disabled={!!keyBusy}
                onClick={() => {
                  setReplacing(true);
                  onKeyDraft?.();
                }}
              >
                {t("settingsCompaction.key.replace")}
              </SettingsLink>
              <SettingsLink quiet disabled={!!keyBusy} onClick={onDeleteKey}>
                {t("settingsCompaction.key.delete")}
              </SettingsLink>
            </>
          )}
        </SettingsRow>
      )}
      {keyTest &&
        (keyTest.ok ? (
          <p className={s.ok} role="status">
            {t(keyTest.draft ? "settingsCompaction.key.okDraft" : "settingsCompaction.key.ok")}
          </p>
        ) : (
          <SettingsError>{keyTest.error ? compactionSettingsErrorText(t, keyTest.error) : t("jevReason.other", { code: "openrouter_error" })}</SettingsError>
        ))}
      {keyError && <SettingsError>{compactionSettingsErrorText(t, keyError)}</SettingsError>}
    </SettingsBlock>
  );
}
