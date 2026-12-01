// The card of an HTML file in the transcript (DES-144): a `write` or `edit` of a `.html` file, compact: «Создан» or
// «Изменён» («Перезаписан» or «Сохранён» for a `design_write`, DES-150), the file name, its size, the linter's finding count when the result carries one (DES-143). A click opens
// «Просмотр» of the file in the right panel.
import { useEffect, useState } from "react";
import { FileCode2, PanelRight } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useOpenSessionId } from "@/app/openSession";
import { useChipData } from "@/features/chips/context";
import { panelActions, usePanelStore } from "@/features/right-panel/panelStore";
import type { HtmlFileOp } from "@/features/transcript/model";
import { useBytes } from "@/features/transcript/ToolCallRow";
import { Icon } from "@/ui";
import { fileName } from "./path";
import s from "./HtmlPreview.module.css";

export interface HtmlFileCardProps {
  op: HtmlFileOp;
  path: string;
  /** Bytes a `write` wrote; an `edit` asks main for the file's size. */
  bytes?: number;
  lint?: number;
  /** The session the call belongs to; by default the transcript's, else the open one. */
  sessionId?: string;
}

const VERB = { write: "htmlFile.written", edit: "htmlFile.edited", overwrite: "htmlFile.overwritten", save: "htmlFile.saved" } as const;

export function HtmlFileCard({ op, path, bytes, lint, sessionId }: HtmlFileCardProps) {
  const { t } = useTranslation();
  const format = useBytes();
  const openId = useOpenSessionId();
  // The transcript's own session (its context), else the open one.
  const transcriptId = useChipData().sessionId;
  const session = sessionId ?? transcriptId ?? openId;
  const size = useFileSize(session, path, bytes);
  const name = fileName(path);
  const shown = usePanelStore((x) => x.open && x.tab === "preview" && x.preview?.sessionId === session && x.preview.path === path);
  return (
    <button
      type="button"
      className={s.card}
      data-html-file=""
      data-active={shown || undefined}
      title={path}
      aria-label={t("htmlFile.open", { name })}
      disabled={!session}
      onClick={() => session && panelActions.showPreview({ sessionId: session, path })}
    >
      <Icon icon={FileCode2} size={15} className={s.cardIcon} />
      <span className={s.cardVerb}>{t(VERB[op])}</span>
      <span className={s.cardName}>{name}</span>
      {size !== undefined && <span className={s.cardMeta}>{format(size)}</span>}
      {lint !== undefined && lint > 0 && (
        <span className={s.cardLint} title={t("htmlFile.lintHint")} data-lint={lint}>
          {t("htmlFile.lint", { count: lint })}
        </span>
      )}
      <Icon icon={PanelRight} size={14} className={s.cardOpen} />
    </button>
  );
}

/** The size to show: the bytes a `write` wrote, else the file's current size from main (an `edit`). */
function useFileSize(sessionId: string | null, path: string, bytes: number | undefined): number | undefined {
  const [size, setSize] = useState<number | undefined>(undefined);
  useEffect(() => {
    if (bytes !== undefined || !sessionId) return;
    const api = window.agent?.htmlPreview;
    if (!api) return;
    let live = true;
    api.stat(sessionId, path).then(
      (r) => {
        if (live && r.ok) setSize(r.size);
      },
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [sessionId, path, bytes]);
  return bytes ?? size;
}
