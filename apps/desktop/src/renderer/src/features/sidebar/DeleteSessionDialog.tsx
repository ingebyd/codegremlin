// Delete dialogs (DESIGN-SPEC 11.4): a session (screen 12) and a chip (screen 19). What goes (the
// transcript, N chips), «Удалить worktree» and «Удалить ветки» with the branch warning, «Отмена» and
// «Удалить» in red. The options are absent for in-place sessions. The connected dialog
// (features/chips/ConnectedDeleteDialog.tsx) fills it; the stand passes the design's text.
import type { ReactNode } from "react";
import { Check } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button, Dialog, Icon } from "@/ui";
import s from "./DeleteSessionDialog.module.css";

export interface DeleteOption {
  label: string;
  /** Mono line under the label (path, branches, commits). */
  sub?: string;
  /** Warning line (unmerged branches). */
  warn?: string;
  checked: boolean;
  disabled?: boolean;
  onChange?(checked: boolean): void;
}

export interface DeleteSessionDialogProps {
  title: string;
  /** «Удалить чип «X»?» instead of «Удалить сессию «X»?». */
  chip?: boolean;
  /** What goes; the session text by default. */
  body?: string;
  worktree?: DeleteOption;
  branch?: DeleteOption;
  /** Left of the buttons (the stand's «В архив»). */
  secondaryAction?: ReactNode;
  /** The delete command is in flight: nothing closes the dialog until it settles. */
  pending?: boolean;
  /** «Удалить» waits (branches chosen while their check runs). */
  confirmDisabled?: boolean;
  /** Why the last try failed. */
  error?: string;
  onConfirm(): void;
  onCancel(): void;
}

/** Panel tops of the design (Dialog): 250 for a session, 270 for a chip. */
const TOP = { session: 250, chip: 270 } as const;

export function DeleteSessionDialog({ title, chip, body, worktree, branch, secondaryAction, pending, confirmDisabled, error, onConfirm, onCancel }: DeleteSessionDialogProps) {
  const { t } = useTranslation();
  return (
    <Dialog
      top={chip ? TOP.chip : TOP.session}
      title={<span className={s.title}>{t(chip ? "deleteDialog.chipTitle" : "deleteSession.title", { title })}</span>}
      description={body ?? t("deleteSession.body")}
      onClose={() => !pending && onCancel()}
      secondaryAction={secondaryAction}
      actions={
        <>
          <Button disabled={pending} onClick={onCancel}>
            {t("deleteSession.cancel")}
          </Button>
          <Button variant="danger" disabled={pending || confirmDisabled} onClick={onConfirm}>
            {t(chip ? "deleteDialog.confirmChip" : "deleteSession.confirm")}
          </Button>
        </>
      }
    >
      {(worktree || branch) && (
        <div className={s.options}>
          {worktree && <Option {...worktree} disabled={worktree.disabled || pending} />}
          {branch && <Option {...branch} disabled={branch.disabled || pending} />}
        </div>
      )}
      {error && (
        <div className={s.error} role="alert">
          {error}
        </div>
      )}
    </Dialog>
  );
}

/** A check: the 16 box (accent with a check, or a line-strong ring) and the texts. */
function Option({ label, sub, warn, checked, disabled, onChange }: DeleteOption) {
  return (
    <label className={s.option} data-disabled={disabled || undefined}>
      <input type="checkbox" className={s.input} checked={checked} disabled={disabled} onChange={(e) => onChange?.(e.target.checked)} />
      <span className={s.box} data-checked={checked || undefined} aria-hidden>
        {checked && <Icon icon={Check} size={12} />}
      </span>
      <span className={s.texts}>
        <span className={s.label}>{label}</span>
        {sub && <span className={s.sub}>{sub}</span>}
        {warn && (
          <span className={s.warn} title={warn}>
            {warn}
          </span>
        )}
      </span>
    </label>
  );
}
