import s from "./StatusSign.module.css";

/** Session status, `SPEC.md` 5.1. */
export type SessionStatus = "queued" | "running" | "waiting" | "done" | "error" | "stopped";

export const SESSION_STATUSES: readonly SessionStatus[] = ["queued", "running", "waiting", "done", "error", "stopped"];

/**
 * Status mark. Decorative by default (the row next to it names the session); pass `label` when the
 * mark is the only carrier of the status.
 */
export function StatusSign({ status, label }: { status: SessionStatus; label?: string }) {
  return (
    <span className={s.slot} data-status={status} role={label ? "img" : undefined} aria-label={label} aria-hidden={label ? undefined : true}>
      <span className={`${s.mark} ${s[status]}`} />
    </span>
  );
}
