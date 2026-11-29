// A `script` call of Code Mode (MCP-052; not in design.pen, built from the transcript's parts): the tool
// row's head «› script first line … result», under it the calls the script made, one line each with its
// status (running, done, failed) as they happen, and the pending permission card of one of them in its
// place. A click on the head opens the code (highlighted, like a code block) and the script's output; a
// click on a call opens its arguments and its error. A failed script opens by itself, like a tool row.
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Check, ChevronDown, ChevronRight, Square, X } from "lucide-react";
import type { PermissionRequest } from "@code-gremlin/client";
import { PermissionItem } from "@/features/permissions/PermissionCard";
import { Icon } from "@/ui";
import { CodeBlock } from "./CodeBlock";
import { prettyText, type NestedCallView, type ToolCallView } from "./model";
import { Elapsed, Spinner, ToolName, ToolOutput, useBytes, useClipped } from "./ToolCallRow";
import s from "./Transcript.module.css";

export interface ScriptBlockProps {
  call: ToolCallView;
  code: string;
  calls: readonly NestedCallView[];
  /** The pending request of one of its calls: drawn in that call's place. */
  permission?: PermissionRequest;
  /** `Date.now()` when the script started running, for «идёт · N s». */
  startedAt?: number;
  /** `Date.now()` when this window saw an interrupted script end. */
  stoppedAt?: number;
  /** Open at first (the stand shows the code). */
  defaultExpanded?: boolean;
  /** Ids of its calls open at first (the stand shows a call's result). */
  openCalls?: readonly string[];
}

export function ScriptBlock({ call, code, calls, permission, startedAt, stoppedAt, defaultExpanded, openCalls }: ScriptBlockProps) {
  const { t } = useTranslation();
  const [toggled, setToggled] = useState<boolean | null>(defaultExpanded ? true : null);
  useEffect(() => {
    if (call.status === "error") setToggled(null);
  }, [call.status]);
  const expanded = toggled ?? (call.status === "error" && !call.interrupted);
  const count = calls.length === 0 ? t("script.noCalls") : t("script.calls", { count: calls.length });
  // The card's call has a row already (it started before it asked): the card takes its place.
  const cardInList = permission !== undefined && calls.some((c) => c.id === permission.toolCallId);

  return (
    <div className={s.tool} data-script="">
      <button type="button" className={s.toolHead} aria-expanded={expanded} onClick={() => setToggled(!expanded)}>
        <span className={s.dim}>
          <Icon icon={expanded ? ChevronDown : ChevronRight} size={14} />
        </span>
        <span className={s.dim}>{call.name}</span>
        <span className={s.toolArgs}>{call.subject}</span>
        {call.interrupted ? (
          <>
            <span className={s.interrupted}>
              <Icon icon={Square} size={12} />
            </span>
            <span className={s.dim}>
              {startedAt !== undefined && stoppedAt !== undefined ? t("chips.interruptedFor", { seconds: Math.max(0, Math.round((stoppedAt - startedAt) / 1000)) }) : t("chips.interrupted")}
            </span>
          </>
        ) : call.status === "running" ? (
          <>
            <Spinner />
            <span className={s.dim}>
              <Elapsed since={startedAt} />
            </span>
          </>
        ) : (
          <>
            <span className={call.status === "done" ? s.ok : s.fail} aria-label={t(call.status === "done" ? "transcript.tool.done" : "transcript.tool.failed")}>
              <Icon icon={call.status === "done" ? Check : X} size={14} />
            </span>
            <span className={s.dim}>{count}</span>
          </>
        )}
      </button>
      {expanded && <CodeBlock code={code} lang="js" path={call.name} />}
      {(calls.length > 0 || permission) && (
        <div className={s.scriptCalls} data-stroke="line-strong" data-edge="left" role="list" aria-label={t("script.callsLabel")}>
          {calls.map((c) =>
            permission && c.id === permission.toolCallId ? (
              <div key={c.id} role="listitem">
                <PermissionItem request={permission} />
              </div>
            ) : (
              <NestedCallRow key={c.id} call={c} defaultExpanded={openCalls?.includes(c.id)} />
            ),
          )}
          {permission && !cardInList && (
            <div role="listitem">
              <PermissionItem request={permission} />
            </div>
          )}
        </div>
      )}
      {expanded && call.output !== undefined && <ToolOutput call={call} details={[]} />}
    </div>
  );
}

/** Label of the arguments in the expanded part: the name a direct call's row gives them (`ToolDetail`). */
const ARGS = "args";

/**
 * One call of a script: status sign, the tool, its arguments; a click opens them whole, what the call gave
 * the script (MCP-055: cut by the daemon) and the error.
 */
export function NestedCallRow({ call, defaultExpanded }: { call: NestedCallView; defaultExpanded?: boolean }) {
  const { t } = useTranslation();
  const bytes = useBytes();
  const [expanded, setExpanded] = useState(defaultExpanded === true);
  const [clipped, subjectRef] = useClipped(call.subject);
  // Formatted only once opened: a script may pass large texts (a file's content) to its calls.
  const args = useMemo(() => (expanded ? prettyText(call.args) : ""), [expanded, call.args]);
  // As the script got it: the daemon already wrote a value as JSON; text is never parsed (big numbers stay exact).
  const result = expanded ? call.result : undefined;
  // Arguments the line shows whole, no result and no error: nothing to open.
  const canExpand = clipped || call.args !== call.subject || call.error !== undefined || call.result !== undefined || call.resultBytes !== undefined;
  return (
    <div className={s.nested} role="listitem">
      <button
        type="button"
        className={s.toolHead}
        aria-expanded={canExpand ? expanded : undefined}
        onClick={canExpand ? () => setExpanded(!expanded) : undefined}
      >
        {call.status === "running" ? (
          <Spinner />
        ) : (
          <span className={call.status === "done" ? s.ok : s.fail} aria-label={t(call.status === "done" ? "transcript.tool.done" : "transcript.tool.failed")}>
            <Icon icon={call.status === "done" ? Check : X} size={14} />
          </span>
        )}
        <ToolName name={call.name} mcp={call.mcp} />
        <span ref={subjectRef} className={s.toolArgs}>
          {call.subject}
        </span>
        {call.error !== undefined && !expanded && <span className={s.nestedError}>{call.error}</span>}
        {canExpand && (
          <span className={s.dim}>
            <Icon icon={expanded ? ChevronDown : ChevronRight} size={14} />
          </span>
        )}
      </button>
      {expanded && canExpand && (
        <div className={s.output} data-stroke="line">
          <div className={s.outScroll}>
            {args !== "" && (
              <>
                <div className={s.outLabel}>{ARGS}</div>
                {args.split("\n").map((line, i) => (
                  <div key={`a${i}`} className={`${s.outLine} ${s.outDetail}`}>
                    {line}
                  </div>
                ))}
              </>
            )}
            {(result !== undefined || call.resultBytes !== undefined) && (
              <>
                <div className={s.outLabel}>{t("toolResult.result")}</div>
                {result?.split("\n").map((line, i) => (
                  <div key={`r${i}`} className={s.outLine}>
                    {line}
                  </div>
                ))}
                {call.resultBytes !== undefined && (
                  <div className={`${s.outLine} ${s.outDetail}`}>
                    {t(result !== undefined && result !== "" ? "toolResult.resultCut" : "toolResult.resultOmitted", { size: bytes(call.resultBytes) })}
                  </div>
                )}
              </>
            )}
            {call.error !== undefined && (
              <>
                <div className={s.outLabel}>{t("script.error")}</div>
                <div className={`${s.outLine} ${s.outError}`}>{call.error}</div>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
