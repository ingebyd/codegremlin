// «Чип» tab of the right panel (DESIGN-SPEC 8.4, screens 17 and 18): parent (a link), status, model,
// branch, worktree, mode; at the bottom «Слить в ветку сессии» with its hint, «Остановить» /
// «Продолжить» and «Удалить чип…». ChipTabView draws it; ConnectedChipTab feeds it from the client.
import { useEffect, useState, type ReactNode } from "react";
import { GitMerge } from "lucide-react";
import { useTranslation } from "react-i18next";
import { CommandError, type MergeResult, type SessionMeta, type SessionStatus } from "@code-gremlin/client";
import { useConnection, useDaemonClient, useSession } from "@code-gremlin/client/react";
import { openSession } from "@/app/openSession";
import { sidebarActions } from "@/features/sidebar/sidebarStore";
import { useFormat } from "@/i18n/format";
import { Icon, StatusSign } from "@/ui";
import { BUSY_STATUSES, formatDuration, useNow } from "./context";
import s from "./ChipTab.module.css";
import { stopSession } from "@/features/composer/sent";
import { pathParts, pathSlash } from "@/paths";

export interface ChipTabHint {
  text: string;
  /** Red, with the conflicted files under it. */
  error?: boolean;
  files?: readonly string[];
}

export interface ChipTabViewProps {
  parent: string;
  onOpenParent?(): void;
  status: SessionStatus;
  /** «работает · 2:14», «остановлен · 14:41». */
  statusText: string;
  model: string;
  branch: string;
  worktree: string;
  /** A chip without a worktree (a folder without git commits): its folder, shown instead of branch and worktree; no merge. */
  folder?: string;
  mode: string;
  canMerge: boolean;
  merging?: boolean;
  onMerge?(): void;
  hint?: ChipTabHint;
  /** «Остановить» (a turn under way) or «Продолжить» (stopped or failed); none for a finished chip. */
  toggle?: { kind: "stop" | "resume"; onClick?(): void };
  onDelete?(): void;
}

export function ChipTabView(p: ChipTabViewProps) {
  const { t } = useTranslation();
  return (
    <div className={s.tab}>
      <dl className={s.info}>
        <Row label={t("chipTab.parent")}>
          <button type="button" className={s.link} onClick={p.onOpenParent}>
            {p.parent}
          </button>
        </Row>
        <Row label={t("chipTab.status")}>
          <span className={s.sign}>
            <StatusSign status={p.status} />
          </span>
          <span className={s.text}>{p.statusText}</span>
        </Row>
        <Row label={t("chipTab.model")}>
          <span className={`${s.mono} ${s.strong}`}>{p.model}</span>
        </Row>
        {p.folder === undefined ? (
          <>
            <Row label={t("chipTab.branch")}>
              <span className={`${s.mono} ${s.strong}`}>{p.branch}</span>
            </Row>
            <Row label={t("chipTab.worktree")}>
              <span className={s.mono}>{p.worktree}</span>
            </Row>
          </>
        ) : (
          <Row label={t("chipTab.folder")}>
            <span className={s.mono}>{p.folder}</span>
          </Row>
        )}
        <Row label={t("chipTab.mode")}>
          <span className={s.dim}>{p.mode}</span>
        </Row>
      </dl>
      <div className={s.spacer} />
      <div className={s.actions} data-stroke="line" data-edge="top">
        {p.folder === undefined && (
          <button type="button" className={s.merge} data-stroke={p.canMerge ? "line-strong" : "line"} disabled={!p.canMerge} onClick={p.onMerge}>
            <Icon icon={GitMerge} size={14} />
            <span>{p.merging ? t("chipTab.merging") : t("chipTab.merge")}</span>
          </button>
        )}
        {p.hint && (
          <div className={p.hint.error ? `${s.hint} ${s.hintError}` : s.hint} role={p.hint.error ? "alert" : undefined}>
            {p.hint.text}
            {p.hint.files && p.hint.files.length > 0 && (
              <ul className={s.files}>
                {p.hint.files.map((f) => (
                  <li key={f}>{f}</li>
                ))}
              </ul>
            )}
          </div>
        )}
        <div className={s.links}>
          {p.toggle && (
            <button type="button" className={s.action} onClick={p.toggle.onClick}>
              {t(p.toggle.kind === "stop" ? "chipTab.stop" : "chipTab.resume")}
            </button>
          )}
          <button type="button" className={`${s.action} ${s.danger}`} onClick={p.onDelete}>
            {t("chipTab.delete")}
          </button>
        </div>
      </div>
    </div>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className={s.row} data-stroke="line" data-edge="bottom">
      <dt className={s.key}>{label}</dt>
      <dd className={s.value}>{children}</dd>
    </div>
  );
}

/** «…/coding-agent/s_7f3a-c1»: the last two parts of the worktree path. */
export function shortPath(path: string): string {
  const parts = pathParts(path);
  return parts.length <= 2 ? path : `…${pathSlash()}${parts.slice(-2).join(pathSlash())}`;
}

type MergeState =
  | { phase: "idle" }
  | { phase: "pending" }
  | { phase: "done"; result: MergeResult }
  | { phase: "failed"; code: string; files?: string[]; count?: number };

/** The tab of the open chip `chip`. */
export function ConnectedChipTab({ chip }: { chip: SessionMeta }) {
  const { t } = useTranslation();
  const { time } = useFormat();
  const client = useDaemonClient();
  const connected = useConnection().status === "connected";
  const parent = useSession(chip.parentId);
  const [merge, setMerge] = useState<MergeState>({ phase: "idle" });
  useEffect(() => setMerge({ phase: "idle" }), [chip.id]);

  const busy = BUSY_STATUSES.includes(chip.status);
  const parentBusy = !!parent && BUSY_STATUSES.includes(parent.status);
  const now = useNow(chip.status === "running");
  const statusWord = t(`chipTab.statuses.${chip.status}`);
  const statusText = t("chipTab.statusTime", {
    status: statusWord,
    time: chip.status === "running" ? formatDuration(now - chip.createdAt) : time(new Date(chip.updatedAt)),
  });

  // An in-place parent has no branch in its metadata: the daemon merges into its checked-out branch.
  const canMerge = connected && !busy && !parentBusy && !!chip.branch && !!parent && merge.phase !== "pending";
  const onMerge = async () => {
    setMerge({ phase: "pending" });
    try {
      const result = await client.merge(chip.id);
      setMerge({ phase: "done", result });
    } catch (err) {
      const e = err instanceof CommandError ? err.error : { code: "internal" as const };
      const files = typeof e.params?.files === "string" ? e.params.files.split("\n").filter(Boolean) : undefined;
      const count = typeof e.params?.count === "number" ? e.params.count : files?.length;
      setMerge({ phase: "failed", code: e.code, files, count });
    }
  };

  const parentTitle = parent?.title ?? t("chips.unknown");
  // Only a chip in a folder without git commits is in place: nothing to merge.
  const shared = chip.isolation === "in-place";
  let hint: ChipTabHint | undefined;
  // Why merge is unavailable now comes before the result of an earlier attempt.
  if (shared) hint = { text: t("chipTab.hintShared") };
  else if (busy) hint = { text: t("chipTab.hintChipBusy") };
  else if (parentBusy) hint = { text: t("chipTab.hintParentBusy", { parent: parentTitle }) };
  else if (merge.phase === "failed") {
    hint =
      merge.code === "merge_conflict"
        ? { text: t("chipTab.conflict", { count: merge.count ?? 0 }), error: true, files: merge.files }
        : { text: t("chipTab.mergeFailed", { code: merge.code }), error: true };
  } else if (merge.phase === "done") {
    const into = merge.result.into ?? parent?.branch ?? "";
    hint = { text: t(merge.result.upToDate ? "chipTab.upToDate" : "chipTab.merged", { branch: into }) };
  } else if (chip.status === "stopped" || chip.status === "error") hint = { text: t("chipTab.hintPartial") };

  const toggle: ChipTabViewProps["toggle"] = busy
    ? { kind: "stop", onClick: () => stopSession(client, chip.id) }
    : chip.status === "stopped" || chip.status === "error"
      ? { kind: "resume", onClick: () => client.resume(chip.id) }
      : undefined;

  return (
    <ChipTabView
      parent={parentTitle}
      onOpenParent={parent ? () => openSession(parent.id) : undefined}
      status={chip.status}
      statusText={statusText}
      model={chip.model.modelId}
      branch={chip.branch ?? ""}
      worktree={chip.worktree ? shortPath(chip.worktree) : shortPath(chip.cwd)}
      {...(shared ? { folder: shortPath(chip.cwd) } : {})}
      mode={t("chipTab.modeInherited", { mode: t(`composer.mode.${chip.permissionMode}`) })}
      canMerge={canMerge}
      merging={merge.phase === "pending"}
      onMerge={() => void onMerge()}
      hint={hint}
      toggle={toggle}
      onDelete={() => sidebarActions.askDelete(chip.id)}
    />
  );
}
