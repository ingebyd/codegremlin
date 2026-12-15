// Window-wide behaviour of GUI-012: the open session follows `openSession` in the client, the
// shortcuts ⌘B and ⌘N (Ctrl on Windows). The native traffic lights never move (GUI-017, src/main/platform.ts).
import { useEffect, useRef } from "react";
import { useConnection, useDaemonClient, useDaemonState, useSessions } from "@code-gremlin/client/react";
import { pruneSessionDrafts } from "@/features/composer/draft";
import { settingsActions, useSettingsStore } from "@/features/settings/settingsStore";
import { startNewSession } from "@/features/sidebar/connected";
import { sidebarActions, useSidebarStore } from "@/features/sidebar/sidebarStore";
import { isChatSession } from "@/features/sidebar/chatMode";
import { openSession, useOpenSessionId } from "./openSession";
import { modKey } from "./shortcuts";

export function useWindowBehaviour() {
  const client = useDaemonClient();
  const openId = useOpenSessionId();
  const sessions = useSessions();
  const connection = useConnection();

  const connected = connection.status === "connected";

  // The client keeps the transcript of the open session (useTranscript). Opening while the daemon is
  // away switches the transcript at once and loads it when the connection is back.
  useEffect(() => {
    if (!openId) {
      client.closeSession();
      return;
    }
    if (client.getState().transcript?.sessionId === openId) return;
    client.open(openId).catch(() => {});
  }, [client, openId]);

  // The daemon does not know the session (deleted while the link was down): the new session state.
  // Other refused opens stay and show their error in the transcript (GUI-013).
  // Only this boolean is read, so streamed deltas do not re-render the window.
  const openRefused = useDaemonState(
    ({ transcript: t }) => t !== null && t.sessionId === openId && t.status === "error" && t.error?.code === "unknown_session",
  );
  useEffect(() => {
    if (openRefused) openSession(null);
  }, [openRefused]);

  // Remembered for the next launch (docs/prd/gui.md, Decisions).
  useEffect(() => {
    if (openId) window.agent?.prefs.save({ lastSessionId: openId });
  }, [openId]);

  // The sidebar shows the open session's mode (POLISH-113): a session opened from a notification, or the one
  // remembered from before the switch existed, takes the sidebar to its mode, so it always has a row there.
  const openKind = (() => {
    const open = openId ? sessions.find((x) => x.id === openId) : undefined;
    return open ? (isChatSession(open) ? "chat" : "projects") : null;
  })();
  useEffect(() => {
    if (openKind && useSidebarStore.getState().mode !== openKind) sidebarActions.setMode(openKind);
  }, [openId, openKind]);

  // Drafts of sessions deleted while the link is up (here, in another window, from the CLI) go with
  // them (GUI-019). Only a session that leaves the list of a live connection counts: one missing
  // from a new `init` (another daemon home, a record it could not read) may come back with its draft.
  const liveIds = useRef<ReadonlySet<string> | null>(null);
  useEffect(() => {
    const ids = connected ? new Set(sessions.map((x) => x.id)) : null;
    const before = liveIds.current;
    liveIds.current = ids;
    if (!ids || !before) return;
    const gone = [...before].filter((id) => !ids.has(id));
    if (gone.length) pruneSessionDrafts((id) => !gone.includes(id));
  }, [sessions, connected]);

  // A session deleted elsewhere (another window, the CLI) is no longer open.
  useEffect(() => {
    if (openId && connected && !sessions.some((x) => x.id === openId)) openSession(null);
  }, [openId, sessions, connected]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!modKey(e) || e.altKey || e.shiftKey || e.isComposing) return;
      // Ctrl+B and Ctrl+N are keys of the shell (Windows).
      if (e.ctrlKey && e.target instanceof Element && e.target.closest(".xterm")) return;
      const key = e.key.toLowerCase();
      const inSettings = useSettingsStore.getState().open;
      if (key === "b") {
        // The settings keep the sidebar docked (their menu is in it).
        if (!inSettings) sidebarActions.toggleCollapsed();
      } else if (key === "n") {
        settingsActions.close();
        startNewSession();
      } else if (key === ",") settingsActions.open();
      else return;
      e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
}
