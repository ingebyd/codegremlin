// Windows without Git for Windows (WIN-247): the agent's commands cannot run. Says so with a link to the download, under
// the call that failed and in the terminal, which is PowerShell then.
import { useTranslation } from "react-i18next";
import { GIT_DOWNLOAD_URL } from "../../../../shared/api";
import s from "./Terminal.module.css";

/** Whether a failed call's output is the daemon's message about the missing Git: it names the address. */
export const saysGitMissing = (tool: string, output: string | undefined): boolean =>
  (tool === "bash" || tool === "dev_server") && output !== undefined && output.includes("Git for Windows was not found") && output.includes(GIT_DOWNLOAD_URL);

export function GitMissing() {
  const { t } = useTranslation();
  return (
    <div className={s.gitMissing} role="note" data-git-missing="">
      {t("terminal.gitMissing")}{" "}
      {/* Opens in the system browser (src/main/window.ts). */}
      <a href={GIT_DOWNLOAD_URL} target="_blank" rel="noreferrer">
        {t("terminal.gitDownload")}
      </a>
    </div>
  );
}
