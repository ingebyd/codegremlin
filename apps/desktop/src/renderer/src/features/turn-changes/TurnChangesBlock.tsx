// The files one turn changed (CHAT-101, DESIGN-SPEC 5.5 element 05): one row at the end of a turn that changed files
// in the session's git work tree: «N файлов +A −D», then each file (its folder muted, its name, +/−) and «Дифф» on the
// right. A click on a file opens the «Изменения» tab on it, «Дифф» opens the tab. Presentational: the connected
// transcript gives the opening (TurnChangesContext); without it (the stand, a chip) the files are plain text.
import { createContext, useContext } from "react";
import { FileDiff } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { ChangedFile, TurnChanges } from "@code-gremlin/client";
import { splitChangePath } from "@/features/changes/store";
import { Icon } from "@/ui";
import s from "./TurnChangesBlock.module.css";

/** What the connected transcript gives the block: the «Изменения» tab of the session, on a file or as it is. */
export interface TurnChangesActions {
  open(path?: string): void;
}

export const TurnChangesContext = createContext<TurnChangesActions | null>(null);

export function TurnChangesBlock({ changes }: { changes: TurnChanges }) {
  const { t } = useTranslation();
  const actions = useContext(TurnChangesContext);
  return (
    <div className={s.block} role="group" aria-label={t("turnChanges.label")}>
      <Icon icon={FileDiff} size={14} className={s.icon} />
      <span className={s.totals}>
        <span className={s.count}>{t("changes.files", { count: changes.files.length })}</span>
        <span className={s.add}>+{changes.added}</span>
        <span className={s.del}>−{changes.deleted}</span>
      </span>
      <span className={s.files}>
        {changes.files.map((f) => (
          <File key={f.path} file={f} onOpen={actions ? () => actions.open(f.path) : undefined} />
        ))}
      </span>
      {actions && (
        <button type="button" className={s.link} onClick={() => actions.open()}>
          {t("turnChanges.diff")}
        </button>
      )}
    </div>
  );
}

function File({ file, onOpen }: { file: ChangedFile; onOpen: (() => void) | undefined }) {
  const { t } = useTranslation();
  const { dir, name } = splitChangePath(file.path);
  const body = (
    <>
      <span className={s.path}>
        {dir && <span className={s.dir}>{dir}</span>}
        <span className={s.name} data-status={file.status}>
          {name}
        </span>
      </span>
      {!file.binary && file.added > 0 && <span className={s.add}>+{file.added}</span>}
      {!file.binary && file.deleted > 0 && <span className={s.del}>−{file.deleted}</span>}
    </>
  );
  const title = t(`turnChanges.status.${file.status}`, { path: file.path });
  return onOpen ? (
    <button type="button" className={s.file} title={title} onClick={onOpen}>
      {body}
    </button>
  ) : (
    <span className={s.file} title={title}>
      {body}
    </span>
  );
}
