// The transcript column (DESIGN-SPEC 5): 720 to 960 wide (POLISH-133) in the middle of the chat card, content at the
// bottom while it is short, scrolls when it is long, and follows the bottom while the reply grows
// unless the user scrolled up.
import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type Ref } from "react";
import { useTranslation } from "react-i18next";
import { X } from "lucide-react";
import { useDaemonClient } from "@code-gremlin/client/react";
import { Icon } from "@/ui/Icon";
import { ChipsTable } from "@/features/chips/ChipsTable";
import { CompactionFailed, CompactionRunning, CompactionStrip } from "@/features/compaction/CompactionStrip";
import { BriefCard, ChipStopped, ParentNote, Resumed, TaskNote, TaskQuestion, TaskReport } from "@/features/chips/TranscriptParts";
import { ModelChangeStrip } from "@/features/model-change/ModelChangeStrip";
import { RoleChangeStrip } from "@/features/roles/SessionRole";
import { RoleSwitchItem } from "@/features/roles/RoleSwitchCard";
import { PermissionItem } from "@/features/permissions/PermissionCard";
import { QuestionItem } from "@/features/questions/QuestionCard";
import { PlanCard } from "@/features/plan/PlanCard";
import { ChipProposalItem } from "@/features/chip-proposal/ChipProposalCard";
import { TurnSummaryBlock } from "@/features/turn-summary/TurnSummaryBlock";
import { TurnChangesBlock } from "@/features/turn-changes/TurnChangesBlock";
import { ChatFinds, MemoryNote } from "@/features/memory/MemoryParts";
import { WebFetchNote, WebSearchFinds } from "@/features/web/WebParts";
import { BrowserCallNote } from "@/features/browser/BrowserCall";
import { HtmlFileCard } from "@/features/html-preview/HtmlFileCard";
import { CommentsMessage } from "@/features/html-preview/comments/CommentsMessage";
import { parseCommentsMessage } from "@/features/html-preview/comments/model";
import { ModelLoadRow } from "./ModelLoadRow";
import { ToolProgressRow } from "./ToolProgressRow";
import { UserImages } from "./UserImages";
import type { UserImage } from "@code-gremlin/client";
import type { TranscriptItem } from "./model";
import type { ShownItem, StepGroupItem } from "./steps";
import { StepGroup } from "./StepGroup";
import { Markdown } from "./Markdown";
import { Thinking } from "./Thinking";
import { ScriptBlock } from "./ScriptBlock";
import { ToolCallRow } from "./ToolCallRow";
import { OpenError, Stopped, TurnError } from "./TurnError";
import { TurnStatsLine } from "./TurnStatsLine";
import { LengthCutLine } from "./LengthCutLine";
import { splitQuote } from "./quote";
import { SelectionLayer, type SelectionActions } from "./SelectionMenu";
import { removeWaiting, type RemoveNotice } from "./waitingRemove";
import s from "./Transcript.module.css";
import m from "./SelectionMenu.module.css";

/** Closer than this to the bottom counts as at the bottom (sub-pixel scroll positions). */
const BOTTOM_SLACK = 4;

export interface TranscriptViewProps {
  /** Items in order; a step group (POLISH-087) in the place of its steps. */
  items: readonly ShownItem[];
  /** `Date.now()` when each call (by item key) was first seen running. */
  runningSince?: Readonly<Record<string, number>>;
  /** `Date.now()` when a call seen running stopped running (for «прерван на N s»). */
  endedAt?: Readonly<Record<string, number>>;
  /** Resets the scroll to the bottom when it changes (another session opened). */
  scrollKey?: string;
  /** A chip's transcript: its column is 16 between items instead of 18 (screens 17, 18). */
  chip?: boolean;
  /** Selected text gets the bar «Ответить» (POLISH-079); without it there is no selection menu. */
  selection?: SelectionActions;
  /**
   * Scrolls the item at `index` (of `items`) to the top of the view, once per `seq` (PANEL-092: a click on a chapter).
   * The view stops following the bottom until the user scrolls back down.
   */
  jump?: { index: number; seq: number } | null;
  /** The view scrolled to `jump` (its `seq`). */
  onJumped?(seq: number): void;
  /**
   * Where the chapters start (POLISH-127): the index (of `items`) of each chapter's first item and its number, in
   * the order of the transcript. With `onChapter` the view tells which one the reader is in.
   */
  chapters?: readonly ChapterMark[];
  /**
   * The chapter the reader is in: the last one whose start went past the top of the view (the first while none
   * has), the last one at the bottom. Called after a scroll (once a frame) and when the chapters change; not for
   * the scroll of a `jump` (the click already set its chapter) until the view moves again.
   */
  onChapter?(n: number): void;
}

export interface ChapterMark {
  index: number;
  n: number;
}

export function TranscriptView({ items, runningSince, endedAt, scrollKey, chip, selection, jump, onJumped, chapters, onChapter }: TranscriptViewProps) {
  const scroller = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const column = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  /** scrollTop after the last scroll event or follow, to tell a scroll up from content growing. */
  const lastTop = useRef(0);

  /** scrollTop right after a jump: the clicked chapter stays the active one while the view has not moved. */
  const jumpTop = useRef<number | null>(null);

  // A new session starts at the bottom.
  useLayoutEffect(() => {
    stick.current = true;
    jumpTop.current = null;
    const el = scroller.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
      lastTop.current = el.scrollTop;
    }
  }, [scrollKey]);

  // Follow the bottom whenever the content or the area changes size, while the user is there.
  useLayoutEffect(() => {
    const el = scroller.current;
    const inner = content.current;
    if (!el || !inner || typeof ResizeObserver === "undefined") return;
    const follow = () => {
      if (!stick.current) return;
      el.scrollTop = el.scrollHeight;
      lastTop.current = el.scrollTop;
    };
    const ro = new ResizeObserver(follow);
    ro.observe(inner);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // A chapter's start (PANEL-092): the column's children are the items in order, one element each.
  const jumped = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (!jump || jump.seq === jumped.current) return;
    const el = scroller.current;
    const target = column.current?.children[jump.index];
    if (!el || !(target instanceof HTMLElement)) return;
    jumped.current = jump.seq;
    stick.current = false;
    el.scrollTop += target.getBoundingClientRect().top - el.getBoundingClientRect().top;
    lastTop.current = el.scrollTop;
    jumpTop.current = el.scrollTop;
    if (el.scrollHeight - el.scrollTop - el.clientHeight <= BOTTOM_SLACK) stick.current = true;
    onJumped?.(jump.seq);
  }, [jump, onJumped]);

  // The chapter the reader is in (POLISH-127). A scroll asks once a frame; each time it reads the tops of the
  // chapters' first items only (a few elements), never the whole column.
  const spy = useRef({ chapters, onChapter });
  spy.current = { chapters, onChapter };
  const frame = useRef<number | null>(null);
  const asked = useRef(false);
  const findChapter = useCallback(() => {
    asked.current = false;
    const { chapters: marks, onChapter: report } = spy.current;
    const el = scroller.current;
    const col = column.current;
    if (!el || !col || !report || !marks || marks.length === 0) return;
    if (jumpTop.current !== null) {
      if (Math.abs(el.scrollTop - jumpTop.current) <= 1) return;
      jumpTop.current = null;
    }
    if (el.scrollHeight - el.scrollTop - el.clientHeight <= BOTTOM_SLACK) {
      report(marks[marks.length - 1]!.n);
      return;
    }
    const top = el.getBoundingClientRect().top + BOTTOM_SLACK;
    let n = marks[0]!.n;
    for (const mark of marks) {
      const start = col.children[mark.index];
      if (!(start instanceof HTMLElement) || start.getBoundingClientRect().top > top) break;
      n = mark.n;
    }
    report(n);
  }, []);
  const askChapter = () => {
    if (asked.current) return;
    asked.current = true;
    if (typeof requestAnimationFrame !== "function") return findChapter();
    frame.current = requestAnimationFrame(findChapter);
  };
  useEffect(
    () => () => {
      if (frame.current !== null && typeof cancelAnimationFrame === "function") cancelAnimationFrame(frame.current);
    },
    [],
  );
  // A new chapter, another session: where the reader is now (at the bottom of a turn under way: the new chapter).
  // A chapter that came while the view follows the bottom wins over a clicked one.
  const marksKey = chapters?.map((x) => `${x.index}:${x.n}`).join(",") ?? "";
  const lastMark = chapters?.at(-1)?.n;
  const lastMarkBefore = useRef(lastMark);
  useLayoutEffect(() => {
    if (lastMark !== lastMarkBefore.current && stick.current) jumpTop.current = null;
    lastMarkBefore.current = lastMark;
    findChapter();
  }, [marksKey, lastMark, scrollKey, findChapter]);

  // Only a move up lets go of the bottom: the scroll event of our own follow can arrive after more
  // text came in, when the view is no longer at the very bottom although nobody scrolled.
  const onScroll = () => {
    const el = scroller.current;
    if (!el) return;
    const top = el.scrollTop;
    if (top < lastTop.current - 1) stick.current = false;
    if (el.scrollHeight - top - el.clientHeight <= BOTTOM_SLACK) stick.current = true;
    lastTop.current = top;
    askChapter();
  };

  return (
    <div ref={scroller} className={s.scroll} onScroll={onScroll}>
      <div ref={content} className={s.content}>
        <TranscriptColumn ref={column} items={items} runningSince={runningSince} endedAt={endedAt} chip={chip} />
        {selection && <SelectionLayer actions={selection} column={column} content={content} resetKey={scrollKey} />}
      </div>
    </div>
  );
}

/** The column with its items, without the scroll area (the stand places it on a board). */
export function TranscriptColumn({
  items,
  runningSince,
  endedAt,
  chip,
  ref,
}: Pick<TranscriptViewProps, "items" | "runningSince" | "endedAt" | "chip"> & { ref?: Ref<HTMLDivElement> }) {
  return (
    <div ref={ref} className={s.column} data-chip={chip || undefined}>
      {items.map((item) =>
        item.kind === "steps" ? (
          <Steps key={item.key} group={item} runningSince={runningSince} endedAt={endedAt} />
        ) : (
          <Item key={item.key} item={item} startedAt={runningSince?.[item.key]} endedAt={endedAt?.[item.key]} />
        ),
      )}
    </div>
  );
}

/** A step group, drawn again only when it or the times of its own calls change. */
const Steps = memo(
  StepGroup,
  (a: { group: StepGroupItem; runningSince?: Readonly<Record<string, number>>; endedAt?: Readonly<Record<string, number>> }, b: typeof a) =>
    a.group === b.group && a.group.steps.every((x) => a.runningSince?.[x.key] === b.runningSince?.[x.key] && a.endedAt?.[x.key] === b.endedAt?.[x.key]),
);

const Item = memo(function Item({ item, startedAt, endedAt }: { item: TranscriptItem; startedAt?: number; endedAt?: number }): ReactNode {
  switch (item.kind) {
    case "user":
      return <UserMessage text={item.text} images={item.images} />;
    case "thinking":
      return <Thinking text={item.text} live={item.live} />;
    case "text":
      return <Markdown text={item.text} live={item.live} />;
    case "tool":
      return <ToolCallRow call={item.call} startedAt={startedAt} stoppedAt={endedAt} summary={item.summary} />;
    case "script":
      return <ScriptBlock call={item.call} code={item.code} calls={item.calls} permission={item.permission} startedAt={startedAt} stoppedAt={endedAt} />;
    case "turnError":
      return <TurnError error={item.error} itemKey={item.key} />;
    case "openError":
      return <OpenError error={item.error} />;
    case "stopped":
      return <Stopped />;
    case "turnStats":
      return <TurnStatsLine stats={item.stats} />;
    case "lengthCut":
      return <LengthCutLine cut={item.cut} itemKey={item.key} />;
    case "turnChanges":
      return <TurnChangesBlock changes={item.changes} />;
    case "chips":
      return <ChipsTable chips={item.chips} />;
    case "brief":
      return <BriefCard text={item.text} parentId={item.parentId} at={item.at} first={item.first} {...(item.source ? { source: item.source } : {})} />;
    case "taskReport":
      return <TaskReport report={item.report} at={item.at} {...(item.source ? { source: item.source } : {})} />;
    case "taskQuestion":
      return <TaskQuestion question={item.question} {...(item.source ? { source: item.source } : {})} />;
    case "taskNote":
      return <TaskNote note={item.note} {...(item.source ? { source: item.source } : {})} />;
    case "resumed":
      return <Resumed at={item.at} />;
    case "chipStopped":
      return <ChipStopped at={item.at} reason={item.stop?.reason} />;
    case "parentNote":
      return <ParentNote parentId={item.parentId} />;
    case "permission":
      return <PermissionItem request={item.request} />;
    case "roleSwitch":
      return <RoleSwitchItem request={item.request} />;
    case "question":
      return (
        <QuestionItem
          question={item.question}
          options={item.options}
          {...(item.recommended !== undefined ? { recommended: item.recommended } : {})}
          {...(item.answer ? { answer: item.answer } : {})}
          {...(item.requestId !== undefined ? { requestId: item.requestId } : {})}
          {...(item.to ? { to: item.to } : {})}
          {...(item.answeredBy ? { answeredBy: item.answeredBy } : {})}
        />
      );
    case "plan":
      return <PlanCard steps={item.steps} live={item.live} />;
    case "chipProposal":
      return <ChipProposalItem title={item.title} brief={item.brief} {...(item.proposalId ? { proposalId: item.proposalId } : {})} />;
    case "planUpdate":
      // Taken out by `withPlans`: the turn's card stands for its calls.
      return null;
    case "turnSummary":
      return <TurnSummaryBlock summary={item.summary} answer={item.answer} open={item.open} />;
    case "summaryCall":
      // Taken out by `withSummaries`: the turn's block stands for its calls.
      return null;
    case "memoryNote":
      return <MemoryNote memory={item.memory} />;
    case "chatFinds":
      return <ChatFinds {...(item.query ? { query: item.query } : {})} {...(item.hits ? { hits: item.hits } : {})} {...(item.read ? { read: item.read } : {})} />;
    case "webSearch":
      return <WebSearchFinds search={item.search} />;
    case "webFetch":
      return <WebFetchNote fetch={item.fetch} />;
    case "browserCall":
      return <BrowserCallNote browser={item.browser} {...(item.target ? { target: item.target } : {})} />;
    case "htmlFile":
      return <HtmlFileCard op={item.op} path={item.path} {...(item.bytes !== undefined ? { bytes: item.bytes } : {})} {...(item.lint !== undefined ? { lint: item.lint } : {})} />;
    case "compaction":
      return <CompactionStrip info={item.info} />;
    case "modelChange":
      return <ModelChangeStrip from={item.from} to={item.to} />;
    case "roleChange":
      return <RoleChangeStrip from={item.from} to={item.to} reason={item.reason} {...(item.agentReason ? { agentReason: item.agentReason } : {})} />;
    case "compacting":
      return <CompactionRunning method={item.method} startedAt={item.startedAt} queued={item.queued} />;
    case "compactionFailed":
      return <CompactionFailed failure={item.failure} />;
    case "custom":
      return <>{item.node}</>;
    case "waitingRemoveNotice":
      return <RemoveNoticeLine code={item.code} />;
    case "waiting":
      return <Waiting item={item.item} {...(item.remove ? { remove: item.remove } : {})} />;
    case "modelLoad":
      return <ModelLoadRow item={item} />;
    case "toolProgress":
      return <ToolProgressRow item={item} />;
  }
});

type WaitingItem = Extract<TranscriptItem, { kind: "waiting" }>;

/**
 * A message the model has not read yet (POLISH-121): the message muted, with a note under it. The user's own one has a
 * «×» on hover (POLISH-244) that takes it back at once, without a confirmation.
 */
function Waiting({ item, remove }: { item: WaitingItem["item"]; remove?: WaitingItem["remove"] }) {
  const { t } = useTranslation();
  return (
    <div className={s.waiting} data-waiting>
      <Item item={item} />
      <div className={s.waitingFoot}>
        <div className={s.waitingNote}>{t("transcript.waiting")}</div>
        {remove ? <WaitingRemoveButton sessionId={remove.sessionId} waitingId={remove.waitingId} /> : null}
      </div>
    </div>
  );
}

function WaitingRemoveButton({ sessionId, waitingId }: { sessionId: string; waitingId: string }) {
  const { t } = useTranslation();
  const client = useDaemonClient();
  // One request per message: a second click while the first is on its way does nothing.
  const [busy, setBusy] = useState(false);
  const label = t("waitingRemove.remove");
  const onClick = () => {
    if (busy) return;
    setBusy(true);
    void removeWaiting(client, sessionId, waitingId).finally(() => setBusy(false));
  };
  return (
    <button type="button" className={s.waitingRemove} aria-label={label} title={label} disabled={busy} onClick={onClick} data-waiting-remove>
      <Icon icon={X} size={13} />
    </button>
  );
}

/** The short line after a removal the daemon refused (POLISH-244): the message stays as sent. */
function RemoveNoticeLine({ code }: { code: RemoveNotice["code"] }) {
  const { t } = useTranslation();
  return (
    <div className={s.waitingRemoveNotice} data-waiting-remove-notice role="status">
      {t(code === "taken" ? "waitingRemove.taken" : "waitingRemove.failed")}
    </div>
  );
}

/**
 * User message: on the right, raised bubble up to 520 wide. Plain text, line breaks kept. A message that
 * opens with a markdown quote (a reply to selected text, POLISH-079) shows the quote as a quote; comments sent from
 * the HTML preview (DES-146) show as a numbered list.
 */
export function UserMessage({ text, images }: { text: string; images?: readonly UserImage[] }) {
  // Comments on the HTML preview (DES-146): the comments numbered, the anchors muted.
  // Since DES-149 the typed text before them shows as any message's text (a quote stays a quote).
  const comments = parseCommentsMessage(text);
  const bubble = text ? (
    <div className={s.bubble}>{comments ? <CommentsMessage parsed={comments} typed={comments.text ? <UserText text={comments.text} /> : null} /> : <UserText text={text} />}</div>
  ) : null;
  // The user's pictures (POLISH-176) over the text, on the right too.
  if (!images?.length) return <div className={s.user}>{bubble}</div>;
  return (
    <div className={`${s.user} ${s.userWithImages}`}>
      <UserImages images={images} />
      {bubble}
    </div>
  );
}

/** A user message's own text: a leading markdown quote as a quote (POLISH-079), the rest as typed. */
function UserText({ text }: { text: string }) {
  const split = splitQuote(text);
  return split ? (
    <>
      <blockquote className={m.userQuote}>{split.quote}</blockquote>
      {split.rest}
    </>
  ) : (
    <>{text}</>
  );
}
