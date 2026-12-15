// The delete dialog of a session or a chip, wired to the client (CHIP-026, DESIGN-SPEC 11.4, screens
// 12 and 19). On open it asks `branchStatus` for the warning about unmerged branches: of the chip
// alone, or of the session with all its chips at once (`withChips`, CHIP-030), so a commit only the
// session and a chip share counts as unmerged. «Удалить worktree» is on by default, «Удалить ветки» off; a branch cannot
// go without its worktree (git refuses to delete a checked-out branch), so the second needs the
// first. With «Удалить worktree» on, a worktree with uncommitted changes is warned about (the delete
// is not blocked). A session with chips is deleted with `withChips` and the ids of the chips it named.
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { BranchStatus, ClientError, SessionMeta } from "@code-gremlin/client";
import { useDaemonClient, useSessions } from "@code-gremlin/client/react";
import { getOpenSessionId, openSession } from "@/app/openSession";
import { DeleteSessionDialog, type DeleteOption } from "@/features/sidebar/DeleteSessionDialog";
import { tildify } from "@/features/sidebar/tree";
import { pathSlash } from "@/paths";

export interface ConnectedDeleteDialogProps {
  session: SessionMeta;
  /** The delete command is in flight. */
  pending: boolean;
  /** The daemon's refusal of the last try. */
  error?: ClientError | null;
  onConfirm(options: { removeWorktree?: boolean; removeBranch?: boolean; withChips?: boolean; chipIds?: string[]; removeScratch?: boolean }): void;
  onCancel(): void;
}

export function ConnectedDeleteDialog({ session, pending, error, onConfirm, onCancel }: ConnectedDeleteDialogProps) {
  const { t } = useTranslation();
  const client = useDaemonClient();
  const sessions = useSessions();
  const chips = sessions.filter((x) => x.parentId === session.id);
  const parent = session.parentId ? sessions.find((x) => x.id === session.parentId) : undefined;
  const isChip = !!session.parentId;
  const home = window.agent?.homeDir || undefined;

  const [removeWorktree, setRemoveWorktree] = useState(true);
  const [removeBranch, setRemoveBranch] = useState(false);
  const { statuses, failed, pending: checking } = useBranchStatuses(client, session, chips);

  // Every worktree that goes with the session: its own and its chips'.
  const withWorktree = [session, ...chips].filter((x) => x.isolation === "worktree" && x.worktree);
  const withBranch = [session, ...chips].filter((x) => x.isolation === "worktree" && x.branch);

  let worktree: DeleteOption | undefined;
  if (withWorktree.length > 0) {
    const paths = withWorktree.map((x) => x.worktree!);
    // Uncommitted changes go with the worktree (`ignored` files are not mentioned).
    const dirty = withWorktree.filter((x) => statuses[x.id]?.dirty && statuses[x.id]?.worktreeExists !== false);
    const dirtyWarn =
      dirty.length === 0
        ? undefined
        : dirty.length === 1
          ? t("deleteDialog.dirty")
          : t("deleteDialog.dirtyList", { list: dirty.map((x) => x.title).join(", ") });
    worktree = {
      label: t(chips.length > 0 ? "deleteDialog.removeWorktrees" : "deleteDialog.removeWorktree"),
      sub: paths.length === 1 ? tildify(paths[0]!, home) : t("deleteDialog.folders", { count: paths.length, dir: tildify(commonDir(paths), home) }),
      warn: removeWorktree ? dirtyWarn : undefined,
      checked: removeWorktree,
      onChange: (on) => {
        setRemoveWorktree(on);
        if (!on) setRemoveBranch(false);
      },
    };
  }

  let branch: DeleteOption | undefined;
  if (withBranch.length > 0) {
    const unmerged = withBranch.filter((x) => (statuses[x.id]?.unmergedCommits ?? 0) > 0 && statuses[x.id]?.branchExists !== false);
    const own = session.branch;
    let label: string;
    let sub: string | undefined;
    let warn: string | undefined;
    if (chips.length === 0 && own) {
      const commits = statuses[session.id]?.unmergedCommits ?? 0;
      label = t("deleteDialog.removeBranch", { branch: own });
      sub = commits > 0 ? t("deleteDialog.commits", { count: commits }) : undefined;
      if (unmerged.length > 0) warn = parent?.branch ? t("deleteDialog.notMergedInto", { branch: parent.branch }) : t("deleteDialog.notMerged");
    } else {
      const chipBranches = chips.filter((x) => x.isolation === "worktree" && x.branch).length;
      label = t("deleteDialog.removeBranches");
      sub = own ? t("deleteDialog.branchesSub", { branch: own, count: chipBranches }) : undefined;
      if (unmerged.length > 0) warn = t("deleteDialog.branchesNotMerged", { count: unmerged.length, list: unmerged.map((x) => x.branch).join(", ") });
    }
    // A failed check does not block the delete: the dialog says it could not check.
    if (failed) warn = [warn, t("deleteDialog.checkFailed")].filter(Boolean).join(". ");
    branch = {
      label,
      sub,
      warn: removeWorktree ? warn : t("deleteDialog.needsWorktree"),
      checked: removeBranch,
      // Branches wait for the checks (the warning must be seen first); deleting without them does not.
      disabled: !removeWorktree || checking,
      onChange: setRemoveBranch,
    };
  }

  // A folder a program holds (Windows): the session's own, or a chip's, whose refusal names the chip.
  const heldBy = error?.code === "chip_delete_failed" && error.params?.code === "folder_in_use" ? chips.find((x) => x.id === error.params?.id) : undefined;
  const heldFolder = error?.code === "folder_in_use" ? String(error.params?.path ?? session.cwd) : heldBy ? String(error?.params?.path ?? heldBy.worktree ?? heldBy.cwd) : null;
  // It was moved for a moment and could not go back: where it is now, and where it belongs (WIN-254).
  const movedFrom = heldFolder && error?.params?.from ? String(error.params.from) : null;

  const body = isChip
    ? t("deleteDialog.chipBody", { parent: parent?.title ?? t("chips.unknown") })
    : chips.length > 0
      ? t("deleteDialog.sessionChipsBody", { count: chips.length })
      : session.scratch
        ? // Its own folder goes with it (POLISH-078).
          t("deleteDialog.scratchBody")
        : t("deleteDialog.sessionBody");

  return (
    <DeleteSessionDialog
      title={session.title}
      chip={isChip}
      body={body}
      worktree={worktree}
      branch={branch}
      pending={pending}
      // A chip launched while the dialog is open brings a new check: chosen branches wait for it.
      error={
        !heldFolder
          ? undefined
          : movedFrom
            ? t("deleteDialog.folderMoved", { path: tildify(heldFolder, home), from: tildify(movedFrom, home) })
            : t("deleteDialog.folderInUse", { path: tildify(heldFolder, home) })
      }
      confirmDisabled={removeWorktree && removeBranch && checking}
      onConfirm={() =>
        onConfirm({
          ...(worktree || branch ? { removeWorktree, removeBranch: removeWorktree && removeBranch } : {}),
          // The chips named here (CHIP-028): one started meanwhile makes the daemon refuse, the dialog
          // stays open and shows the new set with its check.
          ...(chips.length > 0 ? { withChips: true, chipIds: chips.map((x) => x.id) } : {}),
          // The body said its folder goes too (POLISH-078).
          ...(session.scratch ? { removeScratch: true } : {}),
        })
      }
      onCancel={onCancel}
    />
  );
}

/**
 * `branchStatus` of the session and its chips, by id; the warning shows once the answer arrives. A
 * session with chips asks once for the whole set (`withChips`): each status then counts against what
 * survives deleting all of them. A chip launched while the dialog is open asks again. `failed`: the
 * request failed (the dialog says it could not check the branches).
 */
function useBranchStatuses(
  client: ReturnType<typeof useDaemonClient>,
  session: SessionMeta,
  chips: readonly SessionMeta[],
): { statuses: Readonly<Record<string, BranchStatus>>; failed: boolean; pending: boolean } {
  const [statuses, setStatuses] = useState<Record<string, BranchStatus>>({});
  const [failed, setFailed] = useState(false);
  const [settled, setSettled] = useState<string | null>(null);
  // A worktree without its branch yet (CHIP-112) is asked about too: its uncommitted changes go with it.
  const withBranch = [session, ...chips].some((x) => x.isolation === "worktree" && (x.branch || x.worktree));
  // What the answer must cover: the session and every chip it has now, with their branches (a branch made while the
  // dialog is open is checked again before it can be deleted). Git branch names never hold ":".
  const key = withBranch ? [session, ...chips].map((x) => `${x.id}:${x.branch ?? ""}`).join(",") : "";
  const withChips = chips.length > 0;
  useEffect(() => {
    if (!key) return;
    let alive = true;
    const ids = key.split(",").map((e) => e.split(":")[0]!);
    const id = ids[0]!;
    /** The set was not checked: what each branch alone loses is shown, with «could not check». */
    let partial = false;
    const each = () => {
      partial = true;
      return Promise.all(ids.map((x) => client.branchStatus(x).then((status) => [x, status] as const))).then(Object.fromEntries);
    };
    // A daemon that cannot check the set (older than CHIP-030) still answers for each session.
    const ask: Promise<Record<string, BranchStatus>> = withChips
      ? client
          .branchStatusWithChips(id)
          .then((r) => ({ [id]: r.status, ...Object.fromEntries(r.chips.map((c) => [c.id, c.status])) }), each)
      : client.branchStatus(id).then((status) => ({ [id]: status }));
    ask.then(
      (next) => {
        if (!alive) return;
        setStatuses(next);
        setFailed(partial);
        setSettled(key);
      },
      () => {
        if (!alive) return;
        setFailed(true);
        setSettled(key);
      },
    );
    return () => {
      alive = false;
    };
  }, [client, key, withChips]);
  return { statuses, failed, pending: key !== "" && settled !== key };
}

/** The folder that holds all the paths («~/.code-gremlin/worktrees/coding-agent»). */
export function commonDir(paths: readonly string[]): string {
  const split = paths.map((p) => p.split(pathSlash()));
  const first = split[0] ?? [];
  let n = 0;
  while (n < first.length - 1 && split.every((parts) => parts.length - 1 > n && parts[n] === first[n])) n++;
  return first.slice(0, n).join(pathSlash()) || pathSlash();
}

/**
 * After a delete: leave a session that is gone. `wasOpen` is the session open when the delete was
 * confirmed; a deleted chip that was open hands the window to its parent (the window may already
 * have left it on the `sessionDeleted` broadcast), unless the user opened something else meanwhile.
 */
export function leaveDeleted(deleted: SessionMeta, chipIds: readonly string[], wasOpen: string | null): void {
  const open = getOpenSessionId();
  const gone = open === null || open === deleted.id || chipIds.includes(open);
  if (!gone) return;
  if (wasOpen === deleted.id && deleted.parentId) openSession(deleted.parentId);
  else openSession(null);
}
