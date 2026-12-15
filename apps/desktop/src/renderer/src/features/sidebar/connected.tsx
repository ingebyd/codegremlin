// The sidebar, the chat header and the session popovers connected to the daemon client (GUI-010)
// and to the open session (app/openSession.ts). The presentational parts take props and are what
// the stand renders with fixtures.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { CommandError, type ClientError, type DeleteOptions, type SessionMeta } from "@code-gremlin/client";
import { useConnection, useDaemonClient, useDaemonState, useModels, useSessions } from "@code-gremlin/client/react";
import { getOpenSessionId, openNewSessionIn, openSession, useOpenSessionId } from "@/app/openSession";
import { ChatHeader } from "@/features/chat-header/ChatHeader";
import { setRunError, useWatchRunErrors } from "@/features/chat-header/runErrors";
import { terminalActions } from "@/features/terminal/store";
import { canCompact, compactSession } from "@/features/compaction/actions";
import { connectionName } from "@/features/composer/connection";
import { sessionDraftOf, setSessionDraft, useSessionDrafts } from "@/features/composer/draft";
import { useLinkLost } from "@/features/connection/connected";
import { ConnectedPanelTabs } from "@/features/right-panel/connected";
import { afterNextFrameSettles, whenLayoutSettles } from "@/shell/motion";
import { ConnectedDeleteDialog, leaveDeleted } from "@/features/chips/ConnectedDeleteDialog";
import { SessionMenu, type SessionMenuAction } from "./SessionMenu";
import { ChatList, SessionTree, type MenuAnchor } from "./SessionTree";
import { chatList, isChatSession, projectSessions } from "./chatMode";
import { settingsActions } from "@/features/settings/settingsStore";
import { useAppVersion, useUpdateBadge } from "@/features/updates/updateStore";
import { Sidebar } from "./Sidebar";
import { sidebarActions, useSidebarStore } from "./sidebarStore";
import { groupProjects, moveProject } from "./tree";
import { hasActiveSubagents } from "@/features/right-panel/SubagentsBlock";
import s from "./connected.module.css";
import { stopSession } from "@/features/composer/sent";

const homeDir = () => window.agent?.homeDir || undefined;

/**
 * «Новая сессия» («Новый чат» in the «Чат» mode): no session open, the chat shows the new session state (GUI-014
 * fills it), a new chat in the «Чат» mode (POLISH-113).
 */
export const startNewSession = () => openSession(null);

/**
 * The «Чат / Проекты» switch (POLISH-113): an open session of the other mode gives way to the new session screen
 * of this one, so the chat column never shows what the sidebar does not list.
 */
export function switchSidebarMode(mode: "chat" | "projects", sessions: readonly SessionMeta[]) {
  if (useSidebarStore.getState().mode === mode) return;
  sidebarActions.setMode(mode);
  const openId = getOpenSessionId();
  const open = openId ? sessions.find((x) => x.id === openId) : undefined;
  if (open && isChatSession(open) === (mode === "chat")) return;
  if (open) openSession(null);
  // The session remembered for the next launch (also one left for the new session screen) is the other mode's: not
  // reopened, it would take the sidebar back (codex rounds 1-2).
  window.agent?.prefs.save({ lastSessionId: undefined });
}

/**
 * The session tree with live statuses and recaps. Two trees are mounted while the window is
 * collapsed (the folded docked one and the floating one, GUI-017); only the one on screen (`shown`)
 * holds the rename field and the row of the open menu.
 */
export function ConnectedTree({ shown = true }: { shown?: boolean }) {
  const sessions = useSessions();
  const activeId = useOpenSessionId();
  const renamingId = useSidebarStore((x) => (shown ? x.renamingId : null));
  const menuFor = useSidebarStore((x) => (shown ? (x.menu?.sessionId ?? null) : null));
  const order = useSidebarStore((x) => x.projectOrder);
  const collapsedList = useSidebarStore((x) => x.collapsedProjects);
  const collapsed = useMemo(() => new Set(collapsedList), [collapsedList]);
  const client = useDaemonClient();
  const mode = useSidebarStore((x) => x.mode);
  // The «Проекты» mode has no «Без папки» group (POLISH-113): those sessions are the «Чат» mode's.
  const projects = useMemo(() => groupProjects(projectSessions(sessions), homeDir(), order), [sessions, order]);
  const chats = useMemo(() => chatList(sessions), [sessions]);
  const llmUrl = useModels().llmUrl;
  const onMoveProject = useCallback(
    (root: string, to: number) =>
      sidebarActions.setProjectOrder(moveProject(projects.map((p) => p.root), useSidebarStore.getState().projectOrder, root, to)),
    [projects],
  );

  const onRenameSubmit = useCallback(
    async (id: string, title: string) => {
      // A session deleted meanwhile (the field saves its draft as it goes away): nothing to save.
      if (!client.getState().sessions.some((x) => x.id === id)) {
        sidebarActions.endRename();
        return;
      }
      // A failure keeps the field open for another try and goes to the client's error list.
      try {
        await client.rename(id, title);
      } catch (err) {
        client.reportError(err, id);
        throw err;
      }
      if (useSidebarStore.getState().renamingId === id) sidebarActions.endRename();
    },
    [client],
  );

  if (mode === "chat") {
    return (
      <ChatList
        chats={chats}
        activeId={activeId}
        renamingId={renamingId}
        menuFor={menuFor}
        connectionName={connectionName(llmUrl)}
        onSelect={openSession}
        onMenu={sidebarActions.openMenu}
        onRenameSubmit={onRenameSubmit}
        onRenameCancel={sidebarActions.endRename}
      />
    );
  }
  return (
    <SessionTree
      projects={projects}
      activeId={activeId}
      renamingId={renamingId}
      menuFor={menuFor}
      connectionName={connectionName(llmUrl)}
      onSelect={openSession}
      onMenu={sidebarActions.openMenu}
      onRenameSubmit={onRenameSubmit}
      onRenameCancel={sidebarActions.endRename}
      onMoveProject={onMoveProject}
      collapsed={collapsed}
      onToggleProject={sidebarActions.toggleProject}
      onNewSessionIn={openNewSessionIn}
    />
  );
}

/** The docked or floating sidebar; `shown` is false while it is folded or floated away. */
export function ConnectedSidebar({ overlay, shown = true }: { overlay?: boolean; shown?: boolean }) {
  const offline = useLinkLost();
  const mode = useSidebarStore((x) => x.mode);
  const client = useDaemonClient();
  const update = useUpdateBadge();
  const appVersion = useAppVersion();
  return (
    <Sidebar
      overlay={overlay}
      update={update}
      appVersion={appVersion}
      offline={offline}
      mode={mode}
      onMode={(m) => switchSidebarMode(m, client.getState().sessions)}
      tree={<ConnectedTree shown={shown} />}
      onNewSession={startNewSession}
      onOpenSettings={() => settingsActions.open()}
      onToggleSidebar={sidebarActions.toggleCollapsed}
    />
  );
}

/** Chat header: title of the open session, its menu, the window controls when collapsed. */
export function ConnectedChatHeader() {
  const id = useOpenSessionId();
  const sessions = useSessions();
  const client = useDaemonClient();
  const collapsed = useSidebarStore((x) => x.collapsed);
  const mode = useSidebarStore((x) => x.mode);
  const { t } = useTranslation();
  const session = id ? sessions.find((x) => x.id === id) : undefined;
  const parentSession = session?.parentId ? sessions.find((x) => x.id === session.parentId) : undefined;
  const action = session?.parentId ? chipActionOf(session.status) : null;
  useWatchRunErrors();
  // Without the daemon the command cannot go out: the button is inactive, like the composer.
  const offline = useLinkLost();
  return (
    <ChatHeader
      panelTabs={<ConnectedPanelTabs />}
      title={session?.title ?? null}
      branch={session?.branch ?? null}
      // A chat (POLISH-113) has no pill: no folder and no branch is what a chat is.
      noFolder={false}
      newTitle={mode === "chat" ? t("chatMode.newChatTitle") : undefined}
      worktree={session?.isolation === "worktree"}
      parent={parentSession ? { title: parentSession.title, onOpen: () => openSession(parentSession.id) } : undefined}
      chipAction={
        session && action
          ? // abort and resume answer only with an error, which lands in the client's error list.
            {
              kind: action,
              disabled: offline,
              onClick: () => {
                setRunError(session.id, null);
                if (action === "stop") stopSession(client, session.id);
                else client.resume(session.id);
              },
            }
          : undefined
      }
      collapsed={collapsed}
      // The header opens its menu once the layout settles (GUI-017): not for a session left meanwhile.
      onMenu={
        session
          ? (rect) => {
              if (getOpenSessionId() === session.id) sidebarActions.openMenu(session.id, { kind: "button", rect });
            }
          : undefined
      }
      onToggleSidebar={sidebarActions.toggleCollapsed}
      onSidebarIconHover={hoverSidebarIcon}
      onNewSession={startNewSession}
    />
  );
}

/**
 * The run control of an open chip (DESIGN-SPEC 4, screens 17, 18): «Остановить» while it works or
 * waits for a slot (`abort` takes it out of the queue too), «Продолжить» once stopped or failed
 * (`resume` takes both), nothing when it is done.
 */
export function chipActionOf(status: SessionMeta["status"]): "stop" | "resume" | null {
  if (status === "running" || status === "waiting" || status === "queued") return "stop";
  if (status === "stopped" || status === "error") return "resume";
  return null;
}

let sidebarIconOver = false;

/**
 * The «sidebar» icon of the collapsed header floats the sidebar out, as the left edge does
 * (GUI-017, Decisions, after the user's recording): once the layout has settled, so an icon that
 * slides under a resting pointer while the window collapses shows it when the collapse ends.
 * Leaving the icon for the floating sidebar keeps it; anywhere else puts it away.
 */
function hoverSidebarIcon(over: boolean, to: EventTarget | null) {
  sidebarIconOver = over;
  if (over) {
    whenLayoutSettles(() => {
      if (sidebarIconOver) sidebarActions.showOverlay(true);
    });
    return;
  }
  if (to instanceof Element && to.closest("[data-floating-sidebar]")) return;
  const st = useSidebarStore.getState();
  if (!st.renamingId && !st.menu && !st.deletingId) sidebarActions.showOverlay(false);
}

/**
 * With the sidebar collapsed: a strip on the left edge of the window; the pointer on it floats the
 * sidebar out, leaving the sidebar puts it away (not while a row is being renamed in it). The
 * floating sidebar is mounted while the window is collapsed and fades in and out (GUI-017);
 * pinned, it fades out while the docked sidebar unfolds under it, then goes.
 */
export function SidebarEdge() {
  const collapsed = useSidebarStore((x) => x.collapsed);
  const open = useSidebarStore((x) => x.overlayOpen);
  const renaming = useSidebarStore((x) => x.renamingId !== null);
  const menuOpen = useSidebarStore((x) => x.menu !== null);
  const inside = useRef(false);
  const overlay = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!renaming && !menuOpen && !inside.current) sidebarActions.showOverlay(false);
  }, [renaming, menuOpen]);
  // The overlay may go away under the pointer (pinned, or ⌘B): it is no longer inside.
  useEffect(() => {
    if (!open || !collapsed) inside.current = false;
  }, [open, collapsed]);
  // Pinned, the floating sidebar stays until it has faded out over the docked one. Set while
  // rendering, so the element is kept from the first render of the expanded window.
  const [leaving, setLeaving] = useState(false);
  const [was, setWas] = useState({ collapsed, open });
  if (was.collapsed !== collapsed || was.open !== open) {
    if (was.collapsed && was.open && !collapsed) setLeaving(true);
    setWas({ collapsed, open });
  }
  useEffect(() => {
    if (leaving) afterNextFrameSettles(() => setLeaving(false));
  }, [leaving]);
  if (!collapsed && !leaving) return null;
  return (
    <>
      {collapsed && (
        <div
          className={s.edge}
          onPointerEnter={() => sidebarActions.showOverlay(true)}
          onPointerLeave={(e) => {
            // Into the floating sidebar keeps it; anywhere else (back over the chat, out of the window) puts it away.
            const to = e.relatedTarget;
            if (to instanceof Node && overlay.current?.contains(to)) return;
            const st = useSidebarStore.getState();
            if (!inside.current && !st.renamingId && !st.menu && !st.deletingId) sidebarActions.showOverlay(false);
          }}
        />
      )}
      <div
        ref={overlay}
        className={s.overlay}
        data-floating-sidebar=""
        data-open={open || undefined}
        inert={!open}
        aria-hidden={!open || undefined}
        onPointerEnter={() => (inside.current = true)}
        onPointerLeave={() => {
          inside.current = false;
          const st = useSidebarStore.getState();
          if (!st.renamingId && !st.menu && !st.deletingId) sidebarActions.showOverlay(false);
        }}
      >
        <ConnectedSidebar overlay shown={open} />
      </div>
    </>
  );
}

/** The session menu (row «…», right click, header «…») and the delete dialog. */
export function SessionPopovers() {
  const client = useDaemonClient();
  const connected = useConnection().status === "connected";
  const compactionSupported = useDaemonState((st) => st.compaction.settings !== null);
  const sessions = useSessions();
  const menu = useSidebarStore((x) => x.menu);
  const deletingId = useSidebarStore((x) => x.deletingId);
  const [pending, setPending] = useState(false);
  /** Why the last delete failed, for its dialog. */
  const [deleteError, setDeleteError] = useState<{ id: string; error: ClientError } | null>(null);
  const menuSession = menu && sessions.find((x) => x.id === menu.sessionId);
  const deleting = deletingId ? sessions.find((x) => x.id === deletingId) : undefined;

  const renamingId = useSidebarStore((x) => x.renamingId);
  const renamingGone = renamingId !== null && !sessions.some((x) => x.id === renamingId);

  // A session deleted elsewhere takes its menu, rename field and dialog with it.
  useEffect(() => {
    if (renamingGone) sidebarActions.endRename();
    if (menu && !menuSession) sidebarActions.closeMenu();
    if (deletingId && !deleting && !pending) sidebarActions.endDelete();
  }, [renamingGone, menu, menuSession, deletingId, deleting, pending]);

  const onAction = (action: SessionMenuAction) => {
    if (!menuSession) return;
    if (action === "rename") sidebarActions.startRename(menuSession.id);
    else if (action === "delete") sidebarActions.askDelete(menuSession.id);
    else if (action === "stop") {
      sidebarActions.closeMenu();
      stopSession(client, menuSession.id);
    } else if (action === "copyBranch") {
      sidebarActions.closeMenu();
      if (menuSession.branch) void navigator.clipboard?.writeText(menuSession.branch).catch(() => {});
    } else if (action === "compact") {
      sidebarActions.closeMenu();
      void compactSession(client, menuSession.id);
    }
    else {
      sidebarActions.closeMenu();
      window.agent?.reveal(menuSession.cwd);
    }
  };

  const onConfirmDelete = async (options: DeleteOptions) => {
    if (!deleting) return;
    const id = deleting.id;
    const chipIds = sessions.filter((x) => x.parentId === id).map((x) => x.id);
    const wasOpen = getOpenSessionId();
    setPending(true);
    setDeleteError(null);
    // The draft goes at the confirmation, so a window closed before the answer does not keep it;
    // a failed delete puts it back.
    const draft = sessionDraftOf(useSessionDrafts.getState().drafts, id);
    setSessionDraft(id, "");
    try {
      // The dialog's options (CHIP-026): worktree, branch, and the chips it named.
      // Windows removes no folder that a program has open, and the session's shells are in it (WIN-247); those of the
      // chips that go with it are in theirs (WIN-254).
      if (window.agent?.platform === "windows") await Promise.all([id, ...(options.chipIds ?? [])].map((x) => terminalActions.closeSession(x)));
      await client.delete(id, options);
      leaveDeleted(deleting, chipIds, wasOpen);
      sidebarActions.endDelete();
    } catch (err) {
      setSessionDraft(id, draft);
      // The dialog stays open for another try; the failure goes to the client's error list.
      if (err instanceof CommandError) setDeleteError({ id, error: err.error });
      client.reportError(err, id);
    } finally {
      setPending(false);
    }
  };

  return (
    <>
      {menu && menuSession && (
        <SessionMenu
          key={`${menu.sessionId}`}
          anchor={menu.anchor as MenuAnchor}
          // A compaction of an idle session stops too (its status stays as it is).
          // So do its subagents after its own turn ended (REL-220).
          canStop={chipActionOf(menuSession.status) === "stop" || !!menuSession.compacting || hasActiveSubagents(menuSession.subagents)}
          canCompact={canCompact(menuSession, connected, compactionSupported)}
          canCopyBranch={!!menuSession.branch}
          chat={isChatSession(menuSession)}
          onSelect={onAction}
          onClose={sidebarActions.closeMenu}
        />
      )}
      {deleting && (
        <ConnectedDeleteDialog key={deleting.id} session={deleting} pending={pending} error={deleteError?.id === deleting.id ? deleteError.error : null} onConfirm={(o) => void onConfirmDelete(o)} onCancel={sidebarActions.endDelete} />
      )}
    </>
  );
}
