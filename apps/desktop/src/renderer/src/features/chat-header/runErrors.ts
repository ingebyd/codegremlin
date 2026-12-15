// Failures of «Остановить» / «Продолжить» (CHIP-025, decided by the orchestrator 2026-11-23):
// `abort` and `resume` get no reply on success, a failure lands in the client's error list. The latest
// failure of each session is kept here and shown under its composer until the session's status
// changes or the user presses the button again.
import { useEffect } from "react";
import { create } from "zustand";
import type { ClientError, DaemonClient, SessionStatus } from "@code-gremlin/client";
import { useDaemonClient } from "@code-gremlin/client/react";
import type { chips025Ru } from "@/i18n/locales/chips025";

export interface RunError {
  command: "abort" | "resume";
  error: ClientError;
  /** The session's status when it failed: a later status change drops the line. */
  status: SessionStatus | undefined;
}

interface RunErrorsState {
  errors: ReadonlyMap<string, RunError>;
}

export const useRunErrors = create<RunErrorsState>(() => ({ errors: new Map() }));

export function setRunError(sessionId: string, error: RunError | null) {
  const next = new Map(useRunErrors.getState().errors);
  if (error) next.set(sessionId, error);
  else if (!next.delete(sessionId)) return;
  useRunErrors.setState({ errors: next });
}

/** Records new `abort`/`resume` failures of the client; drops a line once its session's status moves on. */
export function watchRunErrors(client: DaemonClient): () => void {
  let seen = client.getState().errors.reduce((m, e) => Math.max(m, e.id), 0);
  const check = () => {
    const st = client.getState();
    for (const e of st.errors) {
      if (e.id <= seen) continue;
      seen = e.id;
      // A resume the stop dropped before it began (REL-242): the user's own stop, not a failure to show.
      if (e.command === "resume" && e.error.code === "aborted") continue;
      if ((e.command === "abort" || e.command === "resume") && e.sessionId !== undefined) {
        const status = st.sessions.find((x) => x.id === e.sessionId)?.status;
        setRunError(e.sessionId, { command: e.command, error: e.error, status });
      }
    }
    for (const [id, r] of useRunErrors.getState().errors) {
      const s = st.sessions.find((x) => x.id === id);
      if (!s || s.status !== r.status) setRunError(id, null);
    }
  };
  return client.subscribe(check);
}

/** Mounted once with the window. */
export function useWatchRunErrors() {
  const client = useDaemonClient();
  useEffect(() => watchRunErrors(client), [client]);
}

/** The i18n key of a failure's text by its code. */
export function runErrorKey(r: RunError): `runErrors.${keyof (typeof chips025Ru)["runErrors"]}` {
  switch (r.error.code) {
    case "not_connected":
    case "connection_lost":
      return "runErrors.notConnected";
    case "unknown_session":
      return "runErrors.unknownSession";
    case "not_resumable":
      return "runErrors.notResumable";
    case "worktree_missing":
      return "runErrors.worktreeMissing";
    case "shutting_down":
      return "runErrors.shuttingDown";
    default:
      return r.command === "abort" ? "runErrors.stopFailed" : "runErrors.resumeFailed";
  }
}
