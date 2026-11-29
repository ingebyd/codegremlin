// «Сжать контекст» (COMPACT-059): sends `compact` and keeps what the transcript says about the session's
// last failed compaction. A failure of the compaction itself reaches every window as `compactionEnd`
// (the client's `compaction.failed`); a refused command that never started one (no connection, a
// deleted session, a record that did not reach the disk) is kept here, by session.
import { create } from "zustand";
import { CommandError, type ClientError, type CompactionFailure, type DaemonClient, type SessionMeta } from "@code-gremlin/client";
import type { CompactionFailureView } from "@/features/transcript/model";

interface CompactErrorsState {
  errors: ReadonlyMap<string, CompactionFailureView>;
}

export const useCompactErrors = create<CompactErrorsState>(() => ({ errors: new Map() }));

function setCompactError(sessionId: string, failure: CompactionFailureView | null) {
  const next = new Map(useCompactErrors.getState().errors);
  if (failure) next.set(sessionId, failure);
  else if (!next.delete(sessionId)) return;
  useCompactErrors.setState({ errors: next });
}

/**
 * Compacts the session's context now. Resolves when the daemon answered, whatever the outcome. A refusal the
 * daemon also reported with `compactionEnd` (it reaches the client first) is not kept twice; one it did not
 * (a queued turn stopped before its compaction began: `aborted` without an event) is kept here.
 */
export async function compactSession(client: DaemonClient, sessionId: string, now: () => number = Date.now): Promise<void> {
  setCompactError(sessionId, null);
  const sent = now();
  try {
    await client.compact(sessionId);
  } catch (err) {
    const error: ClientError = err instanceof CommandError ? err.error : { code: "internal", detail: String(err) };
    const failed = client.getState().compaction.failed;
    const reported = Object.hasOwn(failed, sessionId) ? failed[sessionId] : undefined;
    if (reported && reported.at >= sent && reported.error.code === error.code) return;
    const failure: CompactionFailureView = { trigger: "manual", error, at: now() };
    setCompactError(sessionId, failure);
    // The link dropped before the answer: the reconnect's snapshot tells the outcome, the line goes then.
    if (error.code === "connection_lost") {
      const stop = client.subscribe(() => {
        if (client.getState().connection.status !== "connected") return;
        stop();
        if (useCompactErrors.getState().errors.get(sessionId) === failure) setCompactError(sessionId, null);
      });
    }
  }
}

/**
 * «Сжать контекст» is active: the session is there, compacts nothing now, the daemon is connected and knows
 * compaction (`supported`: it sent compaction settings at the handshake; a daemon from before M6 does not).
 */
export function canCompact(session: Pick<SessionMeta, "compacting"> | undefined, connected: boolean, supported = true): boolean {
  return !!session && !session.compacting && connected && supported;
}

/**
 * The failure the transcript shows: the newer of the daemon's and the command's, unless the session
 * compacted since (`lastCompactionAt`, the newest strip) or is compacting now. The objects are returned as
 * they are, so the transcript's history is not rebuilt while a reply streams. A link lost before the
 * daemon's answer leaves the outcome unknown: shown while the link is down, the reloaded transcript tells
 * after the reconnect.
 */
export function shownFailure(
  reported: CompactionFailure | undefined,
  command: CompactionFailureView | undefined,
  session: Pick<SessionMeta, "compacting"> | undefined,
  lastCompactionAt: number | undefined,
  connected = true,
): CompactionFailureView | undefined {
  if (connected && session?.compacting) return undefined;
  const cmd = command && !(connected && command.error.code === "connection_lost") ? command : undefined;
  const newest = reported && cmd ? (cmd.at > reported.at ? cmd : reported) : (reported ?? cmd);
  if (!newest) return undefined;
  // A failed save comes after its own strip (the daemon writes the record after the strip went out).
  if (lastCompactionAt !== undefined && lastCompactionAt > newest.at) return undefined;
  return newest;
}
