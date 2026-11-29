// What the chip parts of the transcript need besides the messages (CHIP-026): the sessions (titles,
// statuses and branches of the parent and the chips), the open session, how to open another one and
// the clock. The app feeds it from the client (features/transcript/Transcript.tsx); the stand from
// fixtures with a fixed clock.
import { createContext, useContext, useEffect, useState } from "react";
import type { SessionMeta } from "@code-gremlin/client";

export interface ChipData {
  sessions: readonly SessionMeta[];
  /** The session whose transcript this is. */
  sessionId: string | null;
  /** Opens a session (a chip of the table, the parent of a brief). Absent on the stand. */
  onOpen?(id: string): void;
  /** A fixed `Date.now()` (the stand); the app ticks every second. */
  now?: number;
}

const EMPTY: ChipData = { sessions: [], sessionId: null };

export const ChipDataContext = createContext<ChipData>(EMPTY);

export const useChipData = (): ChipData => useContext(ChipDataContext);

export function useSessionMeta(id: string | null | undefined): SessionMeta | undefined {
  const { sessions } = useChipData();
  return id ? sessions.find((x) => x.id === id) : undefined;
}

/** `Date.now()` that changes every second while `ticking` (unless the context fixes the clock). */
export function useNow(ticking: boolean): number {
  const fixed = useChipData().now;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (fixed !== undefined || !ticking) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [fixed, ticking]);
  return fixed ?? now;
}

/** Statuses of a turn under way (the time keeps running, merge waits). */
export const BUSY_STATUSES: readonly SessionMeta["status"][] = ["queued", "running", "waiting"];

/** «2:14», «1:02:05»: a duration in minutes and seconds (hours when it has them). */
export function formatDuration(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const sec = String(total % 60).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`;
}

/**
 * How long a session has worked: from its creation to now while a turn is under way, else to its
 * last update (the daemon keeps no turn start, so this is the chip's whole life).
 */
export function sessionDuration(session: Pick<SessionMeta, "status" | "createdAt" | "updatedAt">, now: number): number {
  return (BUSY_STATUSES.includes(session.status) ? now : session.updatedAt) - session.createdAt;
}
