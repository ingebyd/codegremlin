// A step group of the transcript (POLISH-087). While its steps run: one line with the current step, the
// accent ring on the left, changing as the steps go (a click opens the rows under it too). Once they end: the collapsed summary with counts by kind
// («Прочитал 2 файла, выполнил 8 команд, размышлял 3 раза») and a red cross when a step failed; a click opens
// the rows as they were, each opening as before. Open or closed is kept for the window's life. Images a step saved in
// the session (`image_generate`, IMG-203) show under a closed group too: the result is the picture, not a hidden row.
import { memo, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { ChevronDown, ChevronRight, X } from "lucide-react";
import { Icon } from "@/ui";
import { MCP_DESCRIBE, MCP_SEARCH } from "./model";
import { currentStep, failedSteps, stepKind, type StepCount, type StepGroupItem, type StepItem } from "./steps";
import { ScriptBlock } from "./ScriptBlock";
import { Thinking } from "./Thinking";
import { SavedImages, savedImages, Spinner, ToolCallRow } from "./ToolCallRow";
import s from "./Transcript.module.css";

/** Open groups, by session and group: for the window's life, not saved. */
const openGroups = new Map<string, boolean>();

/** Groups open by default (tests of the rows themselves open every group). */
let openByDefault = false;

/** Forgets the open groups; `open`: every group starts open (tests). */
export function resetStepGroups(open = false) {
  openGroups.clear();
  openByDefault = open;
}

export interface StepGroupProps {
  group: StepGroupItem;
  /** `Date.now()` when each call (by item key) was first seen running. */
  runningSince?: Readonly<Record<string, number>>;
  /** `Date.now()` when a call seen running stopped running. */
  endedAt?: Readonly<Record<string, number>>;
}

export function StepGroup({ group, runningSince, endedAt }: StepGroupProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(() => openGroups.get(group.stateKey) ?? openByDefault);
  const toggle = () => {
    openGroups.set(group.stateKey, !open);
    setOpen(!open);
  };

  const failed = failedSteps(group.steps);
  const line = group.live ? liveLine(currentStep(group.steps), t) : null;
  return (
    <div className={s.steps} data-live={group.live || undefined}>
      <button type="button" className={s.stepsHead} aria-expanded={open} onClick={toggle}>
        <span className={s.stepsSign}>{line ? <Spinner /> : <Icon icon={open ? ChevronDown : ChevronRight} size={14} />}</span>
        {line ? (
          <>
            <span className={s.stepsVerb}>{line.verb}</span>
            {line.subject && <span className={s.toolArgs}>{line.subject}</span>}
          </>
        ) : (
          <span className={s.stepsSummary}>{summaryText(group.counts, t)}</span>
        )}
        {!line && failed > 0 && (
          <>
            <span className={s.fail} aria-hidden>
              <Icon icon={X} size={14} />
            </span>
            <span className={s.fail}>{t("steps.failed", { count: failed })}</span>
          </>
        )}
      </button>
      {!open && <GroupImages steps={group.steps} />}
      {open && (
        <div className={s.stepsList}>
          {group.steps.map((step) => (
            <Step key={step.key} step={step} startedAt={runningSince?.[step.key]} endedAt={endedAt?.[step.key]} />
          ))}
        </div>
      )}
    </div>
  );
}

/** The images the group's tool calls saved, under the closed group (an open one shows them under each row). */
function GroupImages({ steps }: { steps: readonly StepItem[] }) {
  const images = savedImages(steps.flatMap((st) => (st.kind === "tool" ? (st.call.images ?? []) : [])));
  return images.length > 0 ? <SavedImages images={images} /> : null;
}

/** A row of an open group, drawn again only when its step or its times change (a live group changes often). */
const Step = memo(function Step({ step, startedAt, endedAt }: { step: StepItem; startedAt?: number; endedAt?: number }): ReactNode {
  switch (step.kind) {
    case "thinking":
      return <Thinking text={step.text} live={step.live} />;
    case "tool":
      return <ToolCallRow call={step.call} startedAt={startedAt} stoppedAt={endedAt} summary={step.summary} />;
    case "script":
      return <ScriptBlock call={step.call} code={step.code} calls={step.calls} startedAt={startedAt} stoppedAt={endedAt} />;
  }
});

/** The summary: counts by kind joined, the first letter capital. */
export function summaryText(counts: readonly StepCount[], t: TFunction): string {
  const text = counts
    .map(({ kind, count }) => t(`steps.count.${kind}`, { count }))
    .join(", ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** The line of a step under way: what it does and on what (the path, the command, the MCP tool). */
export function liveLine(step: StepItem | undefined, t: TFunction): { verb: string; subject: string } {
  // Between steps the model works on its next reply.
  if (!step) return { verb: t("steps.live.thinking"), subject: "" };
  const kind = stepKind(step);
  if (step.kind === "thinking") return { verb: t("steps.live.thinking"), subject: "" };
  const call = step.call;
  if (step.kind === "script") {
    // The call the script makes now, else its first line.
    const now = step.calls.findLast((c) => c.status === "running") ?? step.calls.at(-1);
    return { verb: t("steps.live.script"), subject: now ? (now.mcp ? `${now.mcp.server}.${now.mcp.tool}` : now.name) : call.subject };
  }
  if (call.name === MCP_SEARCH) return { verb: t("steps.live.mcpSearch"), subject: call.subject };
  if (call.name === MCP_DESCRIBE) return { verb: t("steps.live.mcpDescribe"), subject: call.subject };
  if (call.mcp) return { verb: t("steps.live.mcp"), subject: `${call.mcp.server}.${call.mcp.tool}` };
  switch (kind) {
    case "read":
      return { verb: t("steps.live.read"), subject: call.subject };
    case "edit":
      return { verb: t(call.name === "write" ? "steps.live.write" : "steps.live.edit"), subject: call.subject };
    case "bash":
      return { verb: t("steps.live.bash"), subject: call.subject };
    default:
      return { verb: t("steps.live.tool"), subject: call.name };
  }
}
