// The threshold of «Подача инструментов модели»: a number field saved on Enter or when it loses focus.
// What is not a whole number from 1 to 1000 is not sent: `onCommit(null)` lets the section say why. The
// stored value committed again (or esc) comes as itself: the section clears its error and sends nothing.
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { ClientError } from "@code-gremlin/client";
import { SettingsInput } from "../SettingsRows";

export function ThresholdField({ value, disabled, error, onCommit }: { value: number; disabled?: boolean; error?: ClientError | null; onCommit(value: number | null): void }) {
  const { t } = useTranslation();
  const [text, setText] = useState(String(value));
  // A change from elsewhere (another client, the answer) shows unless the field is being edited.
  const [editing, setEditing] = useState(false);
  useEffect(() => {
    if (!editing) setText(String(value));
  }, [value, editing]);
  const commit = () => {
    setEditing(false);
    const trimmed = text.trim();
    const n = Number(trimmed);
    onCommit(/^\d+$/.test(trimmed) && n >= 1 && n <= 1000 ? n : null);
  };
  return (
    <SettingsInput
      mono
      width={80}
      inputMode="numeric"
      aria-label={t("settingsMcp.delivery.threshold")}
      value={text}
      disabled={disabled}
      invalid={!!error}
      onFocus={() => setEditing(true)}
      onChange={(e) => {
        setEditing(true);
        setText(e.target.value);
      }}
      onBlur={commit}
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
