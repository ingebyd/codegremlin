// The «Субагенты» block of «Среда» (CHIP-218): the session's background helpers that work now (protocol 52,
// CHIP-217), one row each: the running mark, the name and «работает». Only the status (the user's decision): no
// results, transcripts or errors. Finished, failed, interrupted and queued ones are not listed; without a running one
// there is no block. Subagents never get a sidebar row: they are not sessions.
import { useTranslation } from "react-i18next";
import type { SubagentInfo } from "@code-gremlin/client";
import { StatusSign } from "@/ui";
import { PanelBlock } from "./RightPanel";
import s from "./SubagentsBlock.module.css";

/** The subagents that work now, in the order the daemon lists them (by start). */
export function runningSubagents(list: readonly SubagentInfo[] | undefined): SubagentInfo[] {
  return (list ?? []).filter((x) => x.status === "running");
}

/**
 * Whether the session has subagents a stop would end (REL-220): queued or running. `abort` stops them also after the
 * session's own turn ended, so the stop command stays available while they work.
 */
export function hasActiveSubagents(list: readonly SubagentInfo[] | undefined): boolean {
  return (list ?? []).some((x) => x.status === "queued" || x.status === "running");
}

export interface SubagentsBlockProps {
  /** Running subagents only (`runningSubagents`); the caller hides the block when there are none. */
  subagents: readonly SubagentInfo[];
  collapsed?: boolean;
  onToggle?(): void;
}

export function SubagentsBlock({ subagents, collapsed, onToggle }: SubagentsBlockProps) {
  const { t } = useTranslation();
  return (
    <PanelBlock title={t("subagents.block.title")} collapsed={collapsed} onToggle={onToggle} meta={String(subagents.length)}>
      <ul className={s.list}>
        {subagents.map((x) => (
          <li key={x.id} className={s.row} data-subagent={x.id}>
            <StatusSign status="running" />
            <span className={s.name}>{x.name}</span>
            <span className={s.state}>{t("subagents.block.running")}</span>
          </li>
        ))}
      </ul>
    </PanelBlock>
  );
}
