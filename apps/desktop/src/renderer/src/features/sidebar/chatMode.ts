// The sidebar's «Чат» mode (POLISH-113): which sessions are chats, and the flat list it shows.
import type { SessionMeta } from "@code-gremlin/client";

/**
 * A chat: a session of the «Чат» mode. Chat sessions (`chat`), and the sessions without a folder of before
 * (POLISH-078, `scratch`), which the mode took over: they show and open as chats.
 */
export function isChatSession(session: Pick<SessionMeta, "chat" | "scratch"> | null | undefined): boolean {
  return session?.chat === true || session?.scratch === true;
}

/**
 * When a chat was last active (POLISH-114): the daemon's `updatedAt`, which a message of the user or the model, the
 * start and the end of a turn move and a rename or a model change do not. A session with no usable `updatedAt` (not
 * a number, or before its creation) goes by its creation time.
 */
export function chatActivity(session: Pick<SessionMeta, "createdAt" | "updatedAt">): number {
  const created = Number.isFinite(session.createdAt) ? session.createdAt : 0;
  const updated = Number.isFinite(session.updatedAt) ? session.updatedAt : 0;
  return Math.max(created, updated);
}

/**
 * The chats of the list, most recently active first (POLISH-114, `chatActivity`), then newest first. Chats are never
 * chips; a stray one shows anyway.
 */
export function chatList(sessions: readonly SessionMeta[]): SessionMeta[] {
  return sessions
    .filter(isChatSession)
    .sort((a, b) => chatActivity(b) - chatActivity(a) || b.createdAt - a.createdAt || a.id.localeCompare(b.id));
}

/** The sessions of the «Проекты» mode: all but the chats. */
export function projectSessions(sessions: readonly SessionMeta[]): SessionMeta[] {
  return sessions.filter((x) => !isChatSession(x));
}
