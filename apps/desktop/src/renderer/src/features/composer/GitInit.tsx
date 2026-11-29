// What a new session offers when the folder is not ready for a worktree (CHIP-027, chips.md Decisions):
// `not_git_repo` offers «git init» (after a dialog that says a first commit with all the folder's files
// is made) and «Работать в папке» (in-place); `no_commits` offers «Работать в папке» only.
import { useTranslation } from "react-i18next";
import type { ClientError } from "@code-gremlin/client";
import { Button, Dialog } from "@/ui";
import s from "./GitInit.module.css";

/** The git errors of `create` that come with actions. */
export function gitErrorKind(error: ClientError | null): "notGitRepo" | "noCommits" | null {
  if (error?.code === "not_git_repo") return "notGitRepo";
  if (error?.code === "no_commits") return "noCommits";
  return null;
}

export interface GitErrorActionsProps {
  kind: "notGitRepo" | "noCommits";
  disabled?: boolean;
  onGitInit(): void;
  onWorkInFolder(): void;
}

/** The links after the error text. */
export function GitErrorActions({ kind, disabled, onGitInit, onWorkInFolder }: GitErrorActionsProps) {
  const { t } = useTranslation();
  return (
    <span className={s.actions}>
      {kind === "notGitRepo" && (
        <button type="button" className={[s.link, s.mono].join(" ")} disabled={disabled} onClick={onGitInit}>
          {t("newSessionM3.gitInit")}
        </button>
      )}
      <button type="button" className={s.link} disabled={disabled} onClick={onWorkInFolder}>
        {t("newSessionM3.workInFolder")}
      </button>
    </span>
  );
}

export interface GitInitDialogProps {
  folder: string;
  pending?: boolean;
  onConfirm(): void;
  onCancel(): void;
}

/** The warning before `gitInit`: a repository and a first commit with all the folder's files. */
export function GitInitDialog({ folder, pending, onConfirm, onCancel }: GitInitDialogProps) {
  const { t } = useTranslation();
  return (
    <Dialog
      title={t("newSessionM3.gitInitDialog.title", { folder })}
      description={t("newSessionM3.gitInitDialog.body")}
      onClose={() => !pending && onCancel()}
      actions={
        <>
          <Button disabled={pending} onClick={onCancel}>
            {t("newSessionM3.gitInitDialog.cancel")}
          </Button>
          <Button variant="primary" disabled={pending} onClick={onConfirm}>
            {t("newSessionM3.gitInitDialog.confirm")}
          </Button>
        </>
      }
    />
  );
}
