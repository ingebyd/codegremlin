// The main window. Each column comes from its feature folder. `MainWindow` is the shell before the
// daemon answers (or without it, in tests); `ConnectedMainWindow` is the window wired to the daemon
// client (GUI-010). Transcript (GUI-013), composer (GUI-014), banner and right panel (GUI-015) go
// into the ChatCard and AppShell slots of ConnectedMainWindow.
import { useEffect, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useSessions } from "@code-gremlin/client/react";
import { ChatCard, ChatTitle } from "@/features/chat/ChatCard";
import { DaemonBanner } from "@/features/connection/DaemonBanner";
import { ConnectedDaemonBanner, ConnectedProtocolBanner, ConnectedUpgradeBanner, LinkWatcher, useLinkLost } from "@/features/connection/connected";
import { ConnectedRightPanel, useRightPanelWidth } from "@/features/right-panel/connected";
import { usePanelStore } from "@/features/right-panel/panelStore";
import { NewSessionChat } from "@/features/composer/NewSessionChat";
import { SessionNotifications } from "@/features/notifications/SessionNotifications";
import { DesignShowListener } from "@/features/html-preview/DesignShow";
import { CanvasShowListener } from "@/features/canvas/CanvasShow";
import { AgentBrowserHost } from "@/features/browser/AgentBrowserHost";
import { QueueDispatcher } from "@/features/composer/QueueDispatcher";
import { SessionComposer } from "@/features/composer/SessionComposer";
import { Transcript } from "@/features/transcript";
import { ConnectedChatHeader, ConnectedSidebar, SessionPopovers, SidebarEdge } from "@/features/sidebar/connected";
import { Sidebar } from "@/features/sidebar/Sidebar";
import { useSidebarStore } from "@/features/sidebar/sidebarStore";
import { useAppVersion, useUpdateBadge } from "@/features/updates/updateStore";
import { isChatSession } from "@/features/sidebar/chatMode";
import { WindowLayer } from "@/features/sidebar/WindowLayer";
import { ConnectedSettings, ConnectedSettingsSidebar, useSettingsBehaviour } from "@/features/settings/connected";
import { useSettingsStore } from "@/features/settings/settingsStore";
import { AppShell } from "@/shell/AppShell";
import type { DaemonStatus } from "../../../shared/api";
import { loadDaemonStatus, useDaemonStatusStore } from "./daemonStatus";
import { openSession, useOpenSessionId, useOpenSessionStore } from "./openSession";
import { useWindowBehaviour } from "./windowBehaviour";
import { useWatchPermissionErrors } from "@/features/permissions/errors";
import s from "./MainWindow.module.css";

/**
 * The window without a client: while the daemon starts, or after it failed to start (`failure`):
 * then the «Нет связи с демоном» strip says why and «Повторить» asks main to start it again.
 */
export function MainWindow({ failure }: { failure?: Extract<DaemonStatus, { state: "failed" }> }) {
  const { t } = useTranslation();
  const busy = useDaemonStatusStore((x) => x.busy);
  // A downloaded update installs from here too: it may be what fixes a daemon that does not start (REL-129).
  const update = useUpdateBadge();
  const appVersion = useAppVersion();
  const banner = failure && <DaemonBanner meta={failure.code} busy={busy} onRetry={() => void loadDaemonStatus()} />;
  return (
    <AppShell
      sidebar={<Sidebar offline={!!failure} update={update} appVersion={appVersion} />}
      chat={<ChatCard header={<ChatTitle>{t("chat.newSessionTitle")}</ChatTitle>} banner={banner} offline={!!failure} />}
    />
  );
}

/**
 * Project of the new session (screen 4): the project of the session that was open when the user
 * started a new one (⌘N, «Новая сессия»); null (first launch layout, screen 20) when none was, or when
 * it had no folder (POLISH-078: its own folder is no project). A project row's «+» (POLISH-109) sets
 * it to that project, or to none for «Без папки»; `seq` changes with each «+», so the form goes back
 * to that folder even when it is the same project.
 */
function useNewSessionProject(openId: string | null): { project: string | null; seq: number } {
  const sessions = useSessions();
  const open = openId ? sessions.find((x) => x.id === openId) : undefined;
  const ask = useOpenSessionStore((x) => x.newSessionAsk ?? null);
  const [project, setProject] = useState<string | null>(ask?.cwd ?? null);
  useEffect(() => {
    if (open) setProject(isChatSession(open) ? null : open.repoRoot);
  }, [open]);
  useEffect(() => {
    if (ask) setProject(ask.cwd);
  }, [ask]);
  return { project, seq: ask?.seq ?? 0 };
}

/** Keeps its children mounted but out of the layout, the tab order and the accessibility tree when hidden. */
function Shown({ when, children }: { when: boolean; children: ReactNode }) {
  return (
    <div className={when ? s.shown : s.hidden} inert={!when} aria-hidden={!when || undefined}>
      {children}
    </div>
  );
}

export function ConnectedMainWindow() {
  // Failed «Всегда» saves land in the client's error list: the line under the composer (CONN-038).
  useWatchPermissionErrors();
  const collapsed = useSidebarStore((x) => x.collapsed);
  // The «Чат» mode's new session screen is a new chat (POLISH-113).
  const chatMode = useSidebarStore((x) => x.mode === "chat");
  const openId = useOpenSessionId();
  const { project: newSessionProject, seq: newSessionSeq } = useNewSessionProject(openId);
  useWindowBehaviour();
  const lost = useLinkLost();
  const panelOpen = usePanelStore((x) => x.open);
  const { width: panelWidth } = useRightPanelWidth();
  const settingsOpen = useSettingsStore((x) => x.open);
  useSettingsBehaviour();
  const header = <ConnectedChatHeader />;
  // The lost link first; while connected, a protocol version that differs from the app's (POLISH-065).
  // Main replacing an older daemon (CLI-234) says so: during the planned restart instead of the lost link, while it
  // waits only as long as the link holds (a lost link keeps its strip with «Повторить», GUI-015).
  const upgrade = useDaemonStatusStore((x) => x.upgrade);
  const banner =
    upgrade === "restarting" ? <ConnectedUpgradeBanner /> : lost ? <ConnectedDaemonBanner /> : upgrade ? <ConnectedUpgradeBanner /> : <ConnectedProtocolBanner />;
  return (
    <WindowLayer>
      <LinkWatcher />
      <QueueDispatcher />
      <SessionNotifications />
      <DesignShowListener />
      <CanvasShowListener />
      <AgentBrowserHost />
      {/*
        Settings (DESIGN-SPEC 11.2): the menu takes the tree's place, one card, no right panel; the
        sidebar stays docked while they are open. The sessions' sidebar and chat stay mounted under them
        (hidden), so the new session form keeps its choices and the lost-daemon banner keeps rediscovering.
      */}
      <AppShell
        sidebar={
          <>
            <Shown when={!settingsOpen}>
              <ConnectedSidebar shown={!collapsed && !settingsOpen} />
            </Shown>
            {settingsOpen && <ConnectedSettingsSidebar />}
          </>
        }
        sidebarCollapsed={collapsed && !settingsOpen}
        chat={
          <>
            <Shown when={!settingsOpen}>
              {openId ? (
                <ChatCard
                  header={header}
                  banner={banner}
                  offline={lost}
                  transcript={<Transcript sessionId={openId} />}
                  composer={<SessionComposer key={openId} sessionId={openId} />}
                />
              ) : (
                <NewSessionChat
                  header={header}
                  banner={banner}
                  offline={lost}
                  chat={chatMode}
                  cwd={newSessionProject}
                  cwdSeq={newSessionSeq}
                  onCreated={openSession}
                />
              )}
            </Shown>
            {settingsOpen && <ConnectedSettings />}
          </>
        }
        rightPanel={panelOpen && !settingsOpen ? <ConnectedRightPanel offline={lost} /> : undefined}
        rightPanelWidth={panelWidth}
      />
      {!settingsOpen && <SidebarEdge />}
      <SessionPopovers />
    </WindowLayer>
  );
}
