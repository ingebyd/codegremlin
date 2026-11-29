// Opens the session whose macOS notification was clicked (CHIP-027). Main sends the notifications
// itself from its own daemon connection, with or without a window (CHIP-029), and has brought the
// window up by the time the click comes here. Mounted once in the window.
import { useEffect } from "react";
import { useDaemonClient } from "@code-gremlin/client/react";
import { openSession } from "@/app/openSession";
import { settingsActions } from "@/features/settings/settingsStore";

export function SessionNotifications() {
  const client = useDaemonClient();

  // A click may come before the first session list (a window that is still connecting): it waits for
  // the list. A session the list does not have is gone by now.
  useEffect(() => {
    let pending: string | null = null;
    const tryOpen = () => {
      if (pending === null) return;
      const state = client.getState();
      if (state.sessions.some((x) => x.id === pending)) {
        openSession(pending);
        // The settings cover the chat, also when the session was already the open one (CONN-039).
        settingsActions.close();
        pending = null;
      } else if (state.connection.status === "connected") pending = null;
    };
    const unsubscribe = client.subscribe(tryOpen);
    const off = window.agent?.onNotificationClick?.((id) => {
      pending = id;
      tryOpen();
    });
    return () => {
      unsubscribe();
      off?.();
    };
  }, [client]);
  return null;
}
