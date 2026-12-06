// «Редактировать JSON» (MCP-182): the settings MCP servers as one `{"mcpServers": {...}}` text, in the format of
// Claude Code and LM Studio. The daemon makes the text (stored secrets as `<secret:SERVER/NAME>` placeholders,
// connectors left out) and checks it on save; an error names its line, which is selected in the editor. Servers
// the text no longer has are named for a confirmation before anything is saved. Presentational: connected.tsx
// holds the state.
import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import type { ClientError } from "@code-gremlin/client";
import { Button, Dialog } from "@/ui";
import { mcpErrorText } from "./errors";
import s from "./Mcp.module.css";

export interface McpJsonDialogProps {
  /** The text being edited; null while it is read. */
  text: string | null;
  /** Connectors' servers the text leaves out (shown in the note). */
  connectors: readonly string[];
  busy: boolean;
  /** The read or the save failed. */
  error: ClientError | null;
  /** The servers a save would remove: the confirmation step; null: editing. */
  removing: readonly string[] | null;
  onChange(text: string): void;
  onSave(): void;
  /** «Удалить и сохранить» of the confirmation. */
  onConfirm(): void;
  /** «Назад» of the confirmation: editing again. */
  onBack(): void;
  onClose(): void;
}

/** Start and end of 1-based line `line` in `text` (the end without its line break). */
export function lineRange(text: string, line: number): [number, number] {
  let start = 0;
  for (let n = 1; n < line; n++) {
    const next = text.indexOf("\n", start);
    if (next < 0) return [text.length, text.length];
    start = next + 1;
  }
  const end = text.indexOf("\n", start);
  return [start, end < 0 ? text.length : end];
}

export function McpJsonDialog(p: McpJsonDialogProps) {
  const { t } = useTranslation();
  const area = useRef<HTMLTextAreaElement>(null);
  // An error with a line: that line selected, so the reader sees where.
  const line = Number(p.error?.params?.line);
  useEffect(() => {
    const el = area.current;
    if (!el || p.error?.code !== "mcp_json_invalid" || !Number.isInteger(line) || line < 1) return;
    const [start, end] = lineRange(el.value, line);
    el.focus();
    el.setSelectionRange(start, end);
    // Scrolls the line into view: about its share of the text's height.
    const lines = el.value.split("\n").length;
    el.scrollTop = Math.max(0, ((line - 3) / Math.max(1, lines)) * el.scrollHeight);
  }, [p.error, line]);

  const confirming = p.removing !== null && p.removing.length > 0;
  const actions = confirming ? (
    <>
      <Button aria-disabled={p.busy || undefined} onClick={() => !p.busy && p.onBack()}>
        {t("mcpJson.back")}
      </Button>
      <Button variant="danger" aria-disabled={p.busy || undefined} onClick={() => !p.busy && p.onConfirm()}>
        {t("mcpJson.confirmRemove")}
      </Button>
    </>
  ) : (
    <>
      <Button aria-disabled={p.busy || undefined} onClick={() => !p.busy && p.onClose()}>
        {t("mcpJson.cancel")}
      </Button>
      {/* Not `disabled` while busy: the focus stays in the dialog, so esc still closes it. */}
      <Button variant="primary" aria-disabled={p.busy || p.text === null || undefined} onClick={() => !p.busy && p.text !== null && p.onSave()}>
        {t(p.busy ? "mcpJson.saving" : "mcpJson.save")}
      </Button>
    </>
  );
  return (
    <Dialog title={t("mcpJson.title")} description={t("mcpJson.description")} onClose={p.onClose} width={720} top={80} actions={actions}>
      <div className={s.jsonBody}>
        {p.text === null ? (
          !p.error && <p className={s.note}>{t("mcpJson.loading")}</p>
        ) : (
          <textarea
            ref={area}
            className={s.jsonArea}
            aria-label={t("mcpJson.editor")}
            aria-invalid={p.error?.code === "mcp_json_invalid" || undefined}
            value={p.text}
            // Frozen while a save runs and while removals wait: what is confirmed and saved is the text checked.
            readOnly={confirming || p.busy}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            onChange={(e) => p.onChange(e.target.value)}
          />
        )}
        {confirming && (
          <p className={`${s.error} ${s.jsonRemoving}`} role="alert">
            {t("mcpJson.removing", { count: p.removing!.length, names: p.removing!.join(", ") })}
          </p>
        )}
        {p.error && (
          <p className={s.error} role="alert">
            {mcpErrorText(t, p.error)}
          </p>
        )}
        <p className={s.formNote}>{t("mcpJson.secretsNote")}</p>
        {p.connectors.length > 0 && <p className={s.formNote}>{t("mcpJson.connectorsNote", { count: p.connectors.length, names: p.connectors.join(", ") })}</p>}
      </div>
    </Dialog>
  );
}
