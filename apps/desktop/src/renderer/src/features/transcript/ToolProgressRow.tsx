// The tool call the model is still writing (POLISH-175): «Пишет diagram.html… 4,2 КБ» with a spinner where the call's
// card will be, or «Готовит вызов design_write…» while the call names no file yet (and for a tool that does not write
// files). A whole call keeps its row, without the spinner, until the reply's message brings its card.
import { useTranslation } from "react-i18next";
import { useFormat } from "@/i18n/format";
import type { TranscriptItem } from "./model";
import { Spinner } from "./ToolCallRow";
import s from "./Transcript.module.css";

/** Tools that write the file their call names: only they are «writing» it (codex round 1: a `read` is not). */
const WRITERS = new Set(["write", "edit", "design_write", "design_edit", "design_insert", "design_remove"]);

/** The last part of a path, either slash. */
function fileName(path: string): string {
  const parts = path.split(/[\\/]/u).filter(Boolean);
  return parts.at(-1) ?? path;
}

export function ToolProgressRow({ item }: { item: Extract<TranscriptItem, { kind: "toolProgress" }> }) {
  const { t } = useTranslation();
  const { number } = useFormat();
  const { name, path, bytes } = item.call;
  const label = path && WRITERS.has(name) ? t("toolProgress.writing", { file: fileName(path) }) : name ? t("toolProgress.preparing", { tool: name }) : t("toolProgress.preparingAny");
  let size: string | null = null;
  if (bytes > 0) {
    if (bytes < 1024) size = t("bytes.b", { value: number(bytes) });
    else if (bytes < 1024 * 1024) size = t("bytes.kb", { value: number(bytes / 1024, { maximumFractionDigits: 1 }) });
    else size = t("bytes.mb", { value: number(bytes / (1024 * 1024), { maximumFractionDigits: 1 }) });
  }
  return (
    <div className={s.toolProgress} data-tool-progress={name || ""} {...(path ? { title: path } : {})}>
      {!item.call.done && <Spinner />}
      <span role="status">{label}</span>
      {size && <span className={s.toolProgressSize}>{size}</span>}
    </div>
  );
}
