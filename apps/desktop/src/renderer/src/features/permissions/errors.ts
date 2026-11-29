// Failed answers to permission requests and failed mode changes (CONN-038): the latest failure of each
// session is kept here and shown as a line under its composer, like the failures of «Остановить» and
// «Продолжить» (CHIP-025), until the session's status changes (a rule that was not saved: until the next answer or mode
// change) or the user acts on it again.
import { useEffect } from "react";
import { create } from "zustand";
import type { ClientError, DaemonClient, SessionStatus } from "@code-gremlin/client";
import { useDaemonClient } from "@code-gremlin/client/react";

export interface PermissionError {
  command: "permissionReply" | "setPermissionMode";
  error: ClientError;
  /** The session's status when it failed: a later status change drops the line. */
  status: SessionStatus | undefined;
}

export const usePermissionErrors = create<{ errors: ReadonlyMap<string, PermissionError> }>(() => ({ errors: new Map() }));

export function setPermissionError(sessionId: string, error: PermissionError | null) {
  const cur = usePermissionErrors.getState().errors;
  if (!error && !cur.has(sessionId)) return;
  const next = new Map(cur);
  if (error) next.set(sessionId, error);
  else next.delete(sessionId);
  usePermissionErrors.setState({ errors: next });
}

/**
 * Records failures the client puts in its error list (`config_write_failed` after «Всегда»: the call
 * ran, the rule was not saved) and drops a line once its session's status moves on.
 */
export function watchPermissionErrors(client: DaemonClient): () => void {
  let seen = client.getState().errors.reduce((m, e) => Math.max(m, e.id), 0);
  const check = () => {
    const st = client.getState();
    for (const e of st.errors) {
      if (e.id <= seen) continue;
      seen = e.id;
      if ((e.command === "permissionReply" || e.command === "setPermissionMode") && e.sessionId !== undefined) {
        const status = st.sessions.find((x) => x.id === e.sessionId)?.status;
        setPermissionError(e.sessionId, { command: e.command, error: e.error, status });
      }
    }
    for (const [id, r] of usePermissionErrors.getState().errors) {
      const s = st.sessions.find((x) => x.id === id);
      // A rule that was not saved stays said until the next answer or mode change: the turn goes on
      // right after «Всегда», so a status change says nothing about whether the user saw it.
      if (!s || (s.status !== r.status && r.error.code !== "config_write_failed")) setPermissionError(id, null);
    }
  };
  return client.subscribe(check);
}

/** Mounted once with the window. */
export function useWatchPermissionErrors() {
  const client = useDaemonClient();
  useEffect(() => watchPermissionErrors(client), [client]);
}
