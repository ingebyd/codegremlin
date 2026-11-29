// A chip the user starts by hand from selected text (POLISH-080): the daemon's `startChip`, and the text of
// its failure for the reply field (the daemon sends codes, SPEC 8.1).
import type { TFunction } from "i18next";
import { CommandError, type DaemonClient } from "@code-gremlin/client";

/** The daemon makes the chip (`created`, then it is in `sessions`): true; else the text of why not. */
export async function startChipFromSelection(client: DaemonClient, parentId: string, quote: string, text: string, t: TFunction): Promise<true | string> {
  try {
    await client.startChip(parentId, quote, text);
    return true;
  } catch (err) {
    return chipStartError(err, t);
  }
}

/** The text of a failed `startChip`. */
export function chipStartError(err: unknown, t: TFunction): string {
  const error = err instanceof CommandError ? err.error : { code: "internal" as const, params: undefined };
  const p = error.params ?? {};
  switch (error.code) {
    case "chip_limit":
      return t("chipStart.errors.chipLimit", { max: p.max ?? 4 });
    case "not_git_repo":
      return t("chipStart.errors.notGitRepo", { path: p.path ?? "" });
    case "no_commits":
      return t("chipStart.errors.noCommits");
    case "worktree_missing":
      return t("chipStart.errors.worktreeMissing", { path: p.path ?? "" });
    case "nested_chip":
      return t("chipStart.errors.nestedChip");
    case "scratch_chip":
      return t("chipStart.errors.scratchChip");
    case "not_connected":
      return t("chipStart.errors.notConnected");
    case "connection_lost":
      return t("chipStart.errors.connectionLost");
    case "unsupported_by_daemon":
    case "unknown_message_type":
      return t("chipStart.errors.unsupported");
    case "shutting_down":
      return t("chipStart.errors.shuttingDown");
    case "unknown_session":
      return t("chipStart.errors.unknownSession");
    default:
      return t("chipStart.errors.other", { code: error.code });
  }
}
