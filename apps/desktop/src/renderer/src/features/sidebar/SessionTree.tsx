// Session tree (DESIGN-SPEC 3.2-3.3, screens 1, 10, 11, 17, 18, 20): project rows, session rows with
// title, chip count, status sign on the right (GUI-033) and recap, chip rows indented under their
// parent (CHIP-025), the row states (normal, hover, active, rename) and the empty state. Data comes
// through props, so the stand renders it with fixtures; SidebarContainer connects it to the client.
import { Fragment, useEffect, useLayoutEffect, useRef, useState, type HTMLAttributes, type KeyboardEvent, type MouseEvent, type PointerEvent } from "react";
import { ChevronDown, ChevronRight, Ellipsis, Folder, FolderOpen, GitBranch, Plus } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import type { SessionMeta } from "@code-gremlin/client";
import { SHORTCUTS } from "@/app/shortcuts";
import { waitingRecap } from "@/features/permissions/text";
import { questionRecap } from "@/features/questions/text";
import { roleSwitchRecap } from "@/features/roles/roleSwitchText";
import { turnErrorText } from "@/features/transcript/TurnError";
import { Icon, IconButton, StatusSign, TextField } from "@/ui";
import { plainText } from "./plainText";
import type { ProjectGroup } from "./tree";
import s from "./SessionTree.module.css";

/** Where a session menu opens: under a «…» button, or at the pointer for a right click. */
export type MenuAnchor = { kind: "button"; rect: DOMRect } | { kind: "pointer"; x: number; y: number };

export interface SessionTreeProps {
  projects: readonly ProjectGroup[];
  /** The open session: its row is active and its project shows an open folder. */
  activeId: string | null;
  /** The row whose title is an input. */
  renamingId?: string | null;
  /** The row whose menu is open: it keeps the hover look while the pointer is on the menu. */
  menuFor?: string | null;
  /**
   * Name the app gives the session's model connection (composer and panel: «llama.app» or host:port).
   * Used in «Ждёт <connection>» when the daemon has no name of its own for it (it then sends the id).
   */
  connectionName?: string;
  /** Stand only: shows this row as if under the pointer. */
  forceHoverId?: string;
  /** Projects whose sessions are hidden (POLISH-081), by `ProjectGroup.root`. */
  collapsed?: ReadonlySet<string>;
  /** The folder icon of a project row: collapses or expands it. */
  onToggleProject?(root: string): void;
  /** The «+» of a project row (POLISH-109): a new session in its folder; null for «Без папки». */
  onNewSessionIn?(cwd: string | null): void;
  /** Dragging a project row to position `to` among the other projects (0 = first). */
  onMoveProject?(root: string, to: number): void;
  /** Stand only: a drag in progress, as the pointer would leave it. */
  dragPreview?: ProjectDrag;
  onSelect?(id: string): void;
  onMenu?(id: string, anchor: MenuAnchor): void;
  /** A promise that rejects keeps the field open for another try. */
  onRenameSubmit?(id: string, title: string): void | Promise<unknown>;
  onRenameCancel?(): void;
}

/** A project being dragged: which one, and the gap it would land in (0 = before the first). */
export interface ProjectDrag {
  root: string;
  insertAt: number;
}

/** Pointer travel before a press on a project row becomes a drag. */
const DRAG_START = 4;
/** While dragging near the top or bottom of the tree, it scrolls by this much per move. */
const EDGE_ZONE = 24;
const EDGE_STEP = 8;

export function SessionTree({
  projects,
  activeId,
  renamingId,
  menuFor,
  forceHoverId,
  connectionName,
  collapsed,
  onToggleProject,
  onNewSessionIn,
  onMoveProject,
  dragPreview,
  onSelect,
  onMenu,
  onRenameSubmit,
  onRenameCancel,
}: SessionTreeProps) {
  const { t } = useTranslation();
  const list = useRef<HTMLDivElement>(null);
  const press = useRef<{ root: string; y: number; pointer: number } | null>(null);
  const [dragState, setDrag] = useState<ProjectDrag | null>(null);
  const [lineY, setLineY] = useState<number | null>(null);
  const drag = dragState ?? dragPreview ?? null;

  const blocks = () => [...(list.current?.querySelectorAll<HTMLElement>("[data-project]") ?? [])];
  /** Insertion gap under the pointer: the number of projects whose row middle is above it. */
  const gapAt = (clientY: number) => blocks().filter((b) => {
    const row = b.querySelector<HTMLElement>("[data-project-row]")!.getBoundingClientRect();
    return row.top + row.height / 2 < clientY;
  }).length;

  // The accent line between project blocks (not in the design, decided 2026-11-20).
  useLayoutEffect(() => {
    if (!drag || !list.current) return setLineY(null);
    const top = list.current.getBoundingClientRect().top - list.current.scrollTop;
    const bs = blocks();
    const rowTop = (b: HTMLElement) => b.querySelector<HTMLElement>("[data-project-row]")!.getBoundingClientRect().top;
    let y: number;
    if (bs.length === 0) return setLineY(null);
    if (drag.insertAt <= 0) y = rowTop(bs[0]!) + 1;
    else if (drag.insertAt >= bs.length) y = bs[bs.length - 1]!.getBoundingClientRect().bottom + 3;
    else y = (bs[drag.insertAt - 1]!.getBoundingClientRect().bottom + rowTop(bs[drag.insertAt]!)) / 2;
    setLineY(y - top - 1);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [drag?.root, drag?.insertAt, projects]);

  const onDown = (root: string) => (e: PointerEvent<HTMLDivElement>) => {
    if (!onMoveProject || e.button !== 0 || projects.length < 2) return;
    press.current = { root, y: e.clientY, pointer: e.pointerId };
    e.currentTarget.setPointerCapture?.(e.pointerId);
  };
  const onMove = (e: PointerEvent<HTMLDivElement>) => {
    const p = press.current;
    if (!p || p.pointer !== e.pointerId) return;
    if (!dragState && Math.abs(e.clientY - p.y) < DRAG_START) return;
    const box = list.current?.getBoundingClientRect();
    if (box && list.current) {
      if (e.clientY < box.top + EDGE_ZONE) list.current.scrollTop -= EDGE_STEP;
      else if (e.clientY > box.bottom - EDGE_ZONE) list.current.scrollTop += EDGE_STEP;
    }
    setDrag({ root: p.root, insertAt: gapAt(e.clientY) });
  };
  const onUp = (e: PointerEvent<HTMLDivElement>) => {
    const p = press.current;
    press.current = null;
    if (!p || !dragState) return setDrag(null);
    const from = projects.findIndex((x) => x.root === p.root);
    const gap = gapAt(e.clientY);
    const to = gap > from ? gap - 1 : gap;
    setDrag(null);
    if (from >= 0 && to !== from) onMoveProject?.(p.root, to);
  };
  const onCancel = () => {
    press.current = null;
    setDrag(null);
  };

  if (projects.length === 0) return <EmptyTree />;
  return (
    <div ref={list} className={s.list} data-dragging={drag ? "" : undefined}>
      {projects.map((p, i) => {
        const folded = collapsed?.has(p.root) ?? false;
        const hasActive = activeId !== null && (p.sessions.some((x) => x.id === activeId) || [...p.chips.values()].some((list) => list.some((x) => x.id === activeId)));
        return (
        <div key={p.root} className={s.project} role="group" aria-label={p.scratch ? t("sidebar.noFolder") : p.name} data-project="" data-dragged={drag?.root === p.root || undefined}>
          {i > 0 && <div className={s.projectGap} />}
          <ProjectRow
            project={p}
            open={hasActive}
            folded={folded}
            onToggleFold={onToggleProject}
            onNewSession={onNewSessionIn}
            onPointerDown={onDown(p.root)}
            onPointerMove={onMove}
            onPointerUp={onUp}
            onPointerCancel={onCancel}
          />
          {p.sessions.map((session) => {
            const chips = p.chips.get(session.id) ?? [];
            // The root of the open session (itself or the parent of the open chip) keeps its title
            // strong, as screens 1, 17 and 18 draw it; an open chip's title stays regular.
            const openBranch = session.id === activeId || chips.some((c) => c.id === activeId);
            // A collapsed project shows only the open session (POLISH-081): an open chip under its parent.
            if (folded && !openBranch) return null;
            const shownChips = folded ? chips.filter((c) => c.id === activeId) : chips;
            const row = (x: SessionMeta, chip: boolean) => (
              <SessionRow
                key={x.id}
                session={x}
                chip={chip}
                strong={!chip && openBranch}
                connectionName={connectionName}
                chipCount={chip ? 0 : chips.length}
                active={x.id === activeId}
                renaming={x.id === renamingId}
                hover={x.id === forceHoverId || x.id === menuFor}
                onSelect={onSelect}
                onMenu={onMenu}
                onRenameSubmit={onRenameSubmit}
                onRenameCancel={onRenameCancel}
              />
            );
            // Keyed by the root: a root removed above keeps the rows below mounted (an open rename stays).
            return (
              <Fragment key={session.id}>
                {row(session, false)}
                {shownChips.map((c) => row(c, true))}
              </Fragment>
            );
          })}
        </div>
        );
      })}
      {lineY !== null && <div className={s.dropLine} style={{ top: lineY }} />}
    </div>
  );
}

export interface ChatListProps
  extends Pick<SessionTreeProps, "activeId" | "renamingId" | "menuFor" | "connectionName" | "forceHoverId" | "onSelect" | "onMenu" | "onRenameSubmit" | "onRenameCancel"> {
  /** The chats, most recently active first (`chatList`). */
  chats: readonly SessionMeta[];
}

/** The «Чат» mode's list (POLISH-113): one flat list of chat rows, no project rows, no chips. */
export function ChatList({ chats, activeId, renamingId, menuFor, connectionName, forceHoverId, onSelect, onMenu, onRenameSubmit, onRenameCancel }: ChatListProps) {
  const { t } = useTranslation();
  if (chats.length === 0) return <EmptyTree title={t("chatMode.emptyTitle")} hint={t("chatMode.emptyHint")} />;
  return (
    <div className={s.list} role="group" aria-label={t("chatMode.chat")} data-chat-list="">
      {chats.map((x) => (
        <SessionRow
          key={x.id}
          session={x}
          chip={false}
          strong={x.id === activeId}
          connectionName={connectionName}
          chipCount={0}
          active={x.id === activeId}
          renaming={x.id === renamingId}
          hover={x.id === forceHoverId || x.id === menuFor}
          onSelect={onSelect}
          onMenu={onMenu}
          onRenameSubmit={onRenameSubmit}
          onRenameCancel={onRenameCancel}
        />
      ))}
    </div>
  );
}

interface ProjectRowProps extends HTMLAttributes<HTMLDivElement> {
  project: ProjectGroup;
  /** The open session is in this project: an open folder (screens 1, 17, 18). */
  open: boolean;
  /** The project is collapsed (POLISH-081): a closed folder, the session count and the activity dot. */
  folded: boolean;
  onToggleFold?(root: string): void;
  onNewSession?(cwd: string | null): void;
}

/** Statuses a collapsed project shows a dot for, most urgent first: a question waits for the user. */
const ACTIVE = ["waiting", "running"] as const;

function ProjectRow({ project, open, folded, onToggleFold: onToggle, onNewSession, ...rest }: ProjectRowProps) {
  const { t } = useTranslation();
  const name = project.scratch ? t("sidebar.noFolder") : project.name;
  const all = [...project.sessions, ...[...project.chips.values()].flat()];
  const busy = folded ? ACTIVE.find((st) => all.some((x) => x.status === st)) : undefined;
  const folder = open && !folded ? FolderOpen : Folder;
  const tip = t(folded ? "sidebarProject.expand" : "sidebarProject.collapse");
  const label = [
    t(folded ? "sidebarProject.expandNamed" : "sidebarProject.collapseNamed", { name }),
    folded ? t("sidebarProject.sessions", { count: all.length }) : null,
    busy ? t(`sidebarProject.busy.${busy}`) : null,
  ].filter(Boolean).join(", ");
  // The folder is the toggle; on hover and keyboard focus it turns into a chevron. A press on it is
  // not the start of a project drag.
  const icon = onToggle ? (
    <button
      type="button"
      className={s.fold}
      aria-expanded={!folded}
      aria-label={label}
      title={tip}
      data-project-toggle=""
      onPointerDown={(e) => e.stopPropagation()}
      onClick={() => onToggle(project.root)}
    >
      <Icon icon={folder} size={16} className={s.foldFolder} />
      <Icon icon={folded ? ChevronRight : ChevronDown} size={16} className={s.foldChevron} />
    </button>
  ) : (
    <Icon icon={folder} size={16} />
  );
  const summary = folded && (
    <>
      <span className={s.projectCount} aria-hidden data-project-count="">
        {all.length}
      </span>
      {busy && <StatusSign status={busy} />}
    </>
  );
  // On the right (POLISH-109): «+», a new session in this project (none for «Без папки»). Its place is
  // kept while hidden, so the row does not move when it shows on hover and keyboard focus; a press on
  // it is not the start of a project drag.
  const addLabel = project.scratch ? t("sidebarProjectAdd.noFolder") : t("sidebarProjectAdd.label", { name });
  const add = onNewSession && (
    <IconButton
      icon={Plus}
      size={20}
      className={s.projectAdd}
      label={addLabel}
      title={addLabel}
      // Two projects of one name: the full path tells them apart for a screen reader.
      aria-description={project.scratch ? undefined : project.root}
      data-project-add=""
      onPointerDown={(e) => e.stopPropagation()}
      onClick={() => onNewSession(project.scratch ? null : project.root)}
    />
  );
  // The full path is the name's tip; the row shows no path (POLISH-109). «Без папки» has none (POLISH-078).
  return (
    <div className={s.projectRow} data-project-row="" data-folded={folded || undefined} {...rest}>
      {icon}
      <span className={s.projectName} title={project.scratch ? undefined : project.root}>
        {name}
      </span>
      {summary}
      <span className={s.projectFill} />
      {add}
    </div>
  );
}

/** Statuses whose title is muted (text-2): the session is not doing or asking anything. */
const QUIET = new Set<SessionMeta["status"]>(["done", "queued", "stopped"]);

interface SessionRowProps {
  session: SessionMeta;
  /** A chip row: indented under its parent (design.pen «Chip …», padding-left 30). */
  chip: boolean;
  /** Chips of a root session, shown on the right of its title; 0 shows nothing. */
  chipCount: number;
  /** Title in 500 (DESIGN 3.2 screens): the root of the open session. */
  strong: boolean;
  connectionName?: string;
  active: boolean;
  renaming: boolean;
  hover: boolean;
  onSelect?(id: string): void;
  onMenu?(id: string, anchor: MenuAnchor): void;
  onRenameSubmit?(id: string, title: string): void | Promise<unknown>;
  onRenameCancel?(): void;
}

function SessionRow({ session, chip, chipCount, strong, connectionName, active, renaming, hover, onSelect, onMenu, onRenameSubmit, onRenameCancel }: SessionRowProps) {
  const { t } = useTranslation();
  const { id, title, status, branch } = session;
  const recap = recapOf(session, connectionName, t);
  // Waiting for the model server, a queued session keeps its title bright (screen 15); waiting for a
  // free slot, it is quiet like any other queued one.
  const quiet = QUIET.has(status) && session.queueReason?.code !== "connection_offline";
  const onContextMenu = (e: MouseEvent) => {
    if (!onMenu) return;
    e.preventDefault();
    onMenu(id, { kind: "pointer", x: e.clientX, y: e.clientY });
  };
  const className = [s.row, chip && s.chip, active && s.active, renaming && s.renaming].filter(Boolean).join(" ");
  // The sign is hidden under «…» on hover and is aria-hidden: the row's name carries the status.
  const withChips = chipCount > 0 ? t("chipTree.withChips", { title, count: chipCount }) : title;
  // Made by the command line (CLI-234): the «CLI» mark is aria-hidden, the row's name says it.
  const fromCli = session.origin === "cli";
  const named = fromCli ? t("cliMark.label", { label: withChips }) : withChips;
  const label = t("sidebarRow.label", { label: named, status: t(`sidebarRow.statuses.${status}`) });
  return (
    <div
      className={className}
      data-stroke=""
      data-hover={hover || undefined}
      data-session-id={id}
      data-chip={chip || undefined}
      onContextMenu={onContextMenu}
    >
      {!renaming && (
        <button type="button" className={s.hit} aria-current={active || undefined} aria-label={label} onClick={() => onSelect?.(id)} />
      )}
      <div className={s.head}>
        {renaming ? (
          <RenameField title={title} onSubmit={(v) => onRenameSubmit?.(id, v)} onCancel={() => onRenameCancel?.()} />
        ) : (
          <>
            <span className={[s.title, quiet && !active && s.quiet, strong && s.strong].filter(Boolean).join(" ")} data-row-title="">
              {title}
            </span>
            {fromCli && (
              // Above the row's button so its tooltip shows; a click on it opens the session as the row's does.
              <span className={s.cli} title={t("cliMark.title")} aria-hidden data-row-origin="cli" onClick={() => onSelect?.(id)}>
                {t("cliMark.text")}
              </span>
            )}
            {chipCount > 0 && (
              <span className={s.count} aria-hidden data-row-count="">
                {chipCount}
              </span>
            )}
          </>
        )}
        {/* The slot on the right (GUI-033): the status sign, and in its place «…» on hover, keyboard
            focus and while the row's menu is open. */}
        <span className={s.slot}>
          <StatusSign status={status} />
          {!renaming && onMenu && (
            <IconButton
              icon={Ellipsis}
              size={20}
              strong
              className={s.more}
              label={t("sidebar.sessionActions", { title })}
              aria-haspopup="menu"
              onClick={(e) => onMenu(id, { kind: "button", rect: e.currentTarget.getBoundingClientRect() })}
            />
          )}
        </span>
      </div>
      {renaming ? (
        <div className={s.hint}>{t("sidebar.renameHint", { enter: SHORTCUTS.enter, esc: SHORTCUTS.escape })}</div>
      ) : (
        <div className={s.recap}>
          {/* An in-place session has no branch of its own: no branch mark (CHIP-025). */}
          {branch !== null && <Icon icon={GitBranch} size={12} />}
          <span className={[s.recapText, status === "waiting" && s.warn, status === "error" && s.error].filter(Boolean).join(" ")}>{recap}</span>
        </div>
      )}
    </div>
  );
}

/**
 * The second line of a row: the daemon's recap (for a failed session without one, its error; for a
 * session waiting for a permission answer, what it asks about), or for a session in the run queue the client's own
 * text by `queueReason` (CHIP-024): «В очереди» while the connection's slots are taken, «Ждёт <connection>»
 * while its model server does not answer.
 */
export function recapOf(session: SessionMeta, connectionName: string | undefined, t: TFunction): string {
  // A run that failed before any reply has no recap: its error says what happened (in red, like a recap).
  if (session.status === "error" && !session.recap && session.error) return turnErrorText(t, session.error);
  // Waiting for the user's answer (CONN-038, screen 1): «Ждёт разрешения: pnpm add», in amber.
  if (session.status === "waiting" && session.permissionRequest) return waitingRecap(t, session.permissionRequest);
  // Waiting for the answer to the agent's role switch (ROLE-198): «Ждёт ответа: стать Кодером».
  if (session.status === "waiting" && session.roleSwitchRequest) return roleSwitchRecap(t, session.roleSwitchRequest.to, (id) => id);
  // Waiting for the answer to the agent's question (CHAT-097): «Ждёт ответа: <вопрос>».
  if (session.status === "waiting" && session.questionRequest) return questionRecap(t, session.questionRequest);
  const reason = session.status === "queued" ? session.queueReason : undefined;
  // The recap is the model's words: its markdown marks go (POLISH-081).
  if (!reason) return plainText(session.recap);
  if (reason.code === "connection_busy") return t("chipTree.queued");
  const id = reason.params?.connectionId;
  const named = reason.params?.connection;
  const unnamed = typeof named !== "string" || named === "" || named === id;
  const connection = unnamed && connectionName ? connectionName : String(named ?? id ?? "");
  return t("chipTree.waitsFor", { connection });
}

/** The title as an input: text selected; Enter or leaving the field saves, Escape or an empty title cancels. */
function RenameField({ title, onSubmit, onCancel }: { title: string; onSubmit(title: string): void | Promise<unknown>; onCancel(): void }) {
  const { t } = useTranslation();
  const ref = useRef<HTMLInputElement>(null);
  const [value, setValue] = useState(title);
  const done = useRef(false);
  const latest = useRef({ value, title, onSubmit });
  latest.current = { value, title, onSubmit };
  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
    // Unmounted without blur (⌘B hides the sidebar): an edited title is saved like on blur.
    return () => {
      const { value: v, title: old, onSubmit: submit } = latest.current;
      const next = v.trim();
      if (!done.current && next && next !== old) {
        done.current = true;
        void Promise.resolve(submit(next)).catch(() => {});
      }
    };
  }, []);
  const finish = (save: boolean) => {
    if (done.current) return;
    done.current = true;
    const next = value.trim();
    if (!(save && next && next !== title)) {
      onCancel();
      return;
    }
    void Promise.resolve(onSubmit(next)).catch(() => {
      done.current = false;
      ref.current?.focus();
    });
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === "Enter" && !e.nativeEvent.isComposing) {
      e.preventDefault();
      finish(true);
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      finish(false);
    }
  };
  return (
    <TextField
      ref={ref}
      variant="inline"
      className={s.renameField}
      label={t("sidebar.renameField")}
      value={value}
      spellCheck={false}
      onChange={(e) => setValue(e.target.value)}
      onKeyDown={onKeyDown}
      onBlur={() => finish(true)}
    />
  );
}

export function EmptyTree({ title, hint }: { title?: string; hint?: string } = {}) {
  const { t } = useTranslation();
  return (
    <div className={s.empty}>
      <span className={s.emptyTitle}>{title ?? t("sidebar.emptyTitle")}</span>
      <span className={s.emptyHint}>{hint ?? t("sidebar.emptyHint")}</span>
    </div>
  );
}
