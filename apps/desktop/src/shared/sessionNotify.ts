// macOS notifications about sessions (CHIP-027, CHIP-029): a session or a chip went to `waiting` or
// `done`. Which changes count and what the notification says is decided here; main watches the
// daemon itself and shows them (src/main/sessionWatcher.ts), with or without a window.
import type { SessionMeta, SessionStatus } from "@code-gremlin/client";
import type { SessionNotification } from "./api";
import type { Language } from "./language";

export type NotifyKind = "waiting" | "done";

export interface StatusChange {
  session: SessionMeta;
  kind: NotifyKind;
}

/**
 * Sessions that went to `waiting` or `done` since `prev` (status by id). A session `prev` does not
 * know (the first state after connecting, a session that just appeared) is no change: the user saw
 * nothing happen.
 */
export function statusChanges(prev: ReadonlyMap<string, SessionStatus>, sessions: readonly SessionMeta[]): StatusChange[] {
  const out: StatusChange[] = [];
  for (const s of sessions) {
    const was = prev.get(s.id);
    if (was === undefined || was === s.status) continue;
    if (s.status === "waiting" || s.status === "done") out.push({ session: s, kind: s.status });
  }
  return out;
}

export function statusMap(sessions: readonly SessionMeta[]): Map<string, SessionStatus> {
  return new Map(sessions.map((s) => [s.id, s.status]));
}

/** First non-empty line of a recap, trimmed. */
export function firstLine(text: string): string {
  return text.split("\n").find((l) => l.trim() !== "")?.trim() ?? "";
}

/** Notification texts; main has no i18next, the two languages of the app are here. */
export const NOTIFICATION_TEXT: Record<Language, { waiting: string; permission(subject: string): string; done: string; chipTitle(parent: string, title: string): string }> = {
  ru: { waiting: "Ждёт вашего ответа", permission: (subject) => `Ждёт разрешения: ${subject}`, done: "Готово", chipTitle: (parent, title) => `${parent} / ${title}` },
  en: { waiting: "Waiting for your answer", permission: (subject) => `Waiting for permission: ${subject}`, done: "Done", chipTitle: (parent, title) => `${parent} / ${title}` },
};

/**
 * What the notification of `change` says: a chip is titled with its parent, `done` shows the recap,
 * `waiting` for a permission answer the tool it asks about (CONN-038, «Ждёт разрешения: bash»): the
 * command or path stays in the app (a command may carry a secret; notifications show on the lock screen).
 */
export function notificationFor(change: StatusChange, sessions: readonly SessionMeta[], lang: Language): SessionNotification {
  const { session, kind } = change;
  const text = NOTIFICATION_TEXT[lang];
  const parent = session.parentId ? sessions.find((x) => x.id === session.parentId) : undefined;
  return {
    sessionId: session.id,
    title: parent ? text.chipTitle(parent.title, session.title) : session.title,
    body:
      kind === "done"
        ? firstLine(session.recap) || text.done
        : session.permissionRequest
          ? text.permission(session.permissionRequest.tool)
          : text.waiting,
  };
}
