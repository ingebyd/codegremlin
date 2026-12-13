// Permission request in the transcript (DESIGN-SPEC 5.3, board 6 section 09, screen 1): a normal
// request is one amber row (tool, command, «Запретить», «Всегда», «Разрешить ↵»); a dangerous one
// (denylist, outside the worktree, .git internals) is a red block: «Опасная команда», the reasons in
// mono, the command, what allowing it does, «Запретить» as the main button and «Разрешить один раз».
// No «Всегда» when the daemon offers no rule (`alwaysRules` absent). Presentational: the connected
// transcript gives `onReply` (PermissionActionsContext), the stand renders it with fixtures.
import { createContext, useContext, useLayoutEffect, useRef, useState } from "react";
import { TriangleAlert } from "lucide-react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import type { PermissionDecision, PermissionRequest } from "@code-gremlin/client";
import { Button, Icon } from "@/ui";
import { ToolName } from "@/features/transcript/ToolCallRow";
import { alwaysText, consequenceText, reasonMcp, reasonsText, requestSubject, webReasonLines } from "./text";
import s from "./PermissionCard.module.css";

export interface PermissionCardProps {
  request: Pick<PermissionRequest, "tool" | "args" | "dangerous" | "reasons" | "alwaysRules" | "mcp" | "subagent"> & { project?: string };
  onReply?(decision: PermissionDecision): void;
  /** An answer is on its way: the buttons wait for the daemon. */
  busy?: boolean;
}

export function PermissionCard(props: PermissionCardProps) {
  return props.request.dangerous ? <DangerCard {...props} /> : <RequestRow {...props} />;
}

function RequestRow({ request, onReply, busy }: PermissionCardProps) {
  const { t } = useTranslation();
  const subject = requestSubject(request);
  // An MCP call (MCP-052): its server and tool instead of the `mcp__` name; the arguments are the subject.
  const mcp = reasonMcp(request);
  // A part of the command the row does not show (a second line, a tail cut by the width) can be
  // opened under the row; until then ↵ does not allow it (`data-permission-hidden`), only a click does.
  // The same element whether or not it can open: the size observer always watches what is mounted.
  const cmd = useRef<HTMLSpanElement>(null);
  const allow = useRef<HTMLButtonElement>(null);
  // The room a hidden «↵» gives the command: its width and the button's gap; nothing while it is shown.
  const hintRoom = () => {
    const key = allow.current?.querySelector<HTMLElement>('[data-button-hint="hidden"]');
    if (!allow.current || !key) return 0;
    return key.getBoundingClientRect().width + (parseFloat(getComputedStyle(allow.current).columnGap) || 0);
  };
  const [cut, setCut] = useState(false);
  const [expanded, setExpanded] = useState(false);
  // MCP arguments open indented on several lines, but their row holds them all unless cut by the width.
  const multiLine = !mcp && (subject.full.includes("\n") || (request.tool === "bash" && subject.full !== subject.line));
  useLayoutEffect(() => {
    const el = cmd.current;
    if (!el) return;
    // A row not laid out (zero width) says nothing: it does not clear an earlier «cut».
    // «Cut» is measured as if the «↵» of «Разрешить» were shown: while it is hidden it takes no room
    // (POLISH-183) and the command gets that room, so the hint's width and gap count against it here.
    // Otherwise a command just a hint wide would flip: cut, hint gone, fits, hint back, cut again.
    // The text's own width, not `scrollWidth`: that is never below the box, so a box grown by the
    // hint's room would keep the command «cut» after the window is widened. The box in fractions too:
    // a rounded `clientWidth` against a fractional hint could flip the answer as the hint comes and goes.
    const measure = () => {
      if (!el.isConnected || el.clientWidth <= 0) return;
      setCut(textWidth(el) > el.getBoundingClientRect().width - hintRoom() + 0.5);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [subject.line]);
  // write / edit: what they would write opens under the row too (↵ does not wait for it: the path is the
  // request, the text is there to check).
  const details = subject.details;
  const more = multiLine || cut || details.length > 0;
  const hidden = (multiLine || cut) && !expanded;
  const toggle = () => setExpanded((x) => !x);
  return (
    <div
      className={s.row}
      data-stroke=""
      role="group"
      aria-label={withSubagent(t, request, t("permission.label", { tool: mcp ? t("mcpCall.label", { server: mcp.server, tool: mcp.tool }) : request.tool }))}
      data-permission-card=""
      data-permission-hidden={hidden ? "" : undefined}
    >
      <span className={s.dot} />
      {/* A subagent's call (CHIP-217, REL-220): the card is in its parent, so it says whose call it is. */}
      {request.subagent && <SubagentName name={request.subagent.name} />}
      {/* An MCP name sits in the row itself: its width cap is the row's share, not the label's. */}
      {mcp ? <ToolName name={request.tool} mcp={mcp} /> : <span className={s.tool}>{request.tool}</span>}
      <span
        ref={cmd}
        className={[s.cmd, more && s.cmdButton].filter(Boolean).join(" ")}
        role={more ? "button" : undefined}
        tabIndex={more ? 0 : undefined}
        aria-expanded={more ? expanded : undefined}
        title={more ? t(expanded ? "permission.collapse" : "permission.expand") : undefined}
        onClick={more ? toggle : undefined}
        onKeyDown={
          more
            ? (e) => {
                if (e.key !== "Enter" && e.key !== " ") return;
                e.preventDefault();
                toggle();
              }
            : undefined
        }
      >
        {subject.line}
        {multiLine && <span className={s.more}>{t("permission.moreLines", { count: subject.full.split("\n").length - 1 })}</span>}
      </span>
      <Button variant="ghost" size="compact" disabled={busy} onClick={() => onReply?.("deny")}>
        {t("permission.deny")}
      </Button>
      {request.alwaysRules && (
        <Button
          variant="ghost"
          size="compact"
          className={s.always}
          title={alwaysText(t, request.alwaysRules, request.project)}
          disabled={busy}
          onClick={() => onReply?.("always")}
        >
          {t("permission.always")}
        </Button>
      )}
      <Button ref={allow} variant="soft" size="compact" hint="↵" hintHidden={hidden} disabled={busy} onClick={() => onReply?.("once")}>
        {t("permission.allow")}
      </Button>
      <WebWhy lines={webReasonLines(t, request)} />
      {more && expanded && <Details full={multiLine || cut ? subject.full : null} details={details} />}
    </div>
  );
}

/** The laid-out width of an element's text (an ellipsis only paints over it), or `scrollWidth` without Range boxes. */
function textWidth(el: HTMLElement): number {
  const range = document.createRange();
  range.selectNodeContents(el);
  return typeof range.getBoundingClientRect === "function" ? range.getBoundingClientRect().width : el.scrollWidth;
}

function DangerCard({ request, onReply, busy }: PermissionCardProps) {
  const { t } = useTranslation();
  const subject = requestSubject(request);
  const bash = request.tool === "bash";
  const title = t(bash ? "permission.dangerTitle" : "permission.dangerTitleAction");
  const consequence = consequenceText(t, request);
  return (
    <div className={s.danger} data-stroke="" data-permission-card="" role="group" aria-label={withSubagent(t, request, title)}>
      <div className={s.head}>
        <Icon icon={TriangleAlert} size={14} className={s.alert} />
        <span className={s.title}>{title}</span>
        {request.subagent && <SubagentName name={request.subagent.name} />}
        <span className={s.meta}>{reasonsText(t, request.reasons)}</span>
      </div>
      <div className={s.command} data-stroke="line">
        <span className={s.prompt}>{bash ? "$" : request.tool}</span>
        {/* A file tool's line keeps what the path alone does not say (a read's line range). */}
        <span className={s.commandText}>{bash ? subject.full : subject.line}</span>
      </div>
      {subject.details.length > 0 && <Details full={null} details={subject.details} boxed />}
      {consequence && <div className={s.body}>{consequence}</div>}
      <WebWhy lines={webReasonLines(t, request)} danger />
      <div className={s.actions}>
        <Button variant="inverse" size="sm" disabled={busy} onClick={() => onReply?.("deny")}>
          {t("permission.deny")}
        </Button>
        <Button variant="ghost" size="sm" data-stroke="" className={s.once} disabled={busy} onClick={() => onReply?.("once")}>
          {t("permission.allowOnce")}
        </Button>
      </div>
    </div>
  );
}

/** Whose call a subagent's card is (REL-220): «Субагент «Scamp»». */
function SubagentName({ name }: { name: string }) {
  const { t } = useTranslation();
  return (
    <span className={s.subagent} data-permission-subagent="">
      {t("rel220.permissionBy", { name })}
    </span>
  );
}

/** A card's label for screen readers, with the subagent whose call it is (REL-220). */
function withSubagent(t: TFunction, request: Pick<PermissionRequest, "subagent">, label: string): string {
  return request.subagent ? `${label} · ${t("rel220.permissionBy", { name: request.subagent.name })}` : label;
}

/** Why the call asks because of the web (WEB-136): a line per reason under the row, or in the dangerous card's body. */
function WebWhy({ lines, danger }: { lines: readonly string[]; danger?: boolean }) {
  if (lines.length === 0) return null;
  return (
    <div className={danger ? s.body : s.why} data-permission-why="">
      {lines.map((l) => (
        <div key={l}>{l}</div>
      ))}
    </div>
  );
}

/** The whole command and the texts of a write or edit (`content`, `old`, `new`), named like the tool row's details. */
function Details({ full, details, boxed }: { full: string | null; details: readonly { name: string; text: string }[]; boxed?: boolean }) {
  return (
    <div className={boxed ? s.detailsBoxed : s.full} data-stroke={boxed ? "line" : undefined}>
      {full !== null && <div className={s.detailText}>{full}</div>}
      {details.map((d) => (
        <div key={d.name} className={s.detail}>
          <span className={s.detailName}>{d.name}</span>
          <span className={s.detailText}>{d.text}</span>
        </div>
      ))}
    </div>
  );
}

/** What the connected transcript lets the open session's card do. */
export interface PermissionActions {
  /** The request the card shows (an older card of the same session is inert). */
  requestId: string;
  onReply(decision: PermissionDecision): void;
  busy: boolean;
}

export const PermissionActionsContext = createContext<PermissionActions | null>(null);

/** The card of a transcript item, wired to the context when it is the pending request. */
export function PermissionItem({ request }: { request: PermissionRequest }) {
  const actions = useContext(PermissionActionsContext);
  const live = actions?.requestId === request.id ? actions : null;
  return <PermissionCard request={request} onReply={live?.onReply} busy={live?.busy} />;
}
