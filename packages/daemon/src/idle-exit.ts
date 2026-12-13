// Idle exit of a daemon the CLI started headless (CLI-234, user decision 2026-12-13): after 30 minutes with no client
// connected (the app, its main process, a CLI) and no work under way, it stops as on SIGTERM. The CLI asks for it with
// GREMLIN_IDLE_EXIT_MS; the app starts its own daemon without it, and a daemon started by hand runs until stopped.

/** Milliseconds of idleness after which the daemon stops; unset: never. */
export const IDLE_EXIT_ENV = "GREMLIN_IDLE_EXIT_MS";

/** The value of `GREMLIN_IDLE_EXIT_MS`: a positive whole number of milliseconds, else null (no idle exit). */
export function parseIdleExit(raw: string | undefined): number | null {
  if (!raw) return null;
  const ms = Number(raw);
  return Number.isSafeInteger(ms) && ms > 0 ? ms : null;
}

export interface IdleWatch {
  timeoutMs: number;
  /** Clients connected now. */
  clients(): number;
  /** When a client last connected or left: one that came and went between two checks starts the idle time too. */
  lastClientAt?(): number;
  /** Work under way now: a turn or chip running, queued or waiting for an answer, or a compaction. */
  busy(): boolean;
  /** Called once, when the daemon has been idle for `timeoutMs`. */
  onIdle(): void;
  now?(): number;
  /** Runs `fn` every `ms`; returns a cancel function. Default: an unref'd setInterval. Tests pass a fake clock. */
  every?(fn: () => void, ms: number): () => void;
}

/**
 * Looks every `timeoutMs / 10` (at most a minute): any client or work starts the idle time again. Returns a stop
 * function. Its timer does not keep the process alive.
 */
export function watchIdle(w: IdleWatch): () => void {
  const now = w.now ?? Date.now;
  const every =
    w.every ??
    ((fn: () => void, ms: number) => {
      const timer = setInterval(fn, ms);
      timer.unref?.();
      return () => clearInterval(timer);
    });
  let since = now();
  let done = false;
  const cancel = every(
    () => {
      if (done) return;
      const seen = w.lastClientAt?.() ?? 0;
      if (seen > since) since = seen;
      if (w.clients() > 0 || w.busy()) {
        since = now();
        return;
      }
      if (now() - since >= w.timeoutMs) {
        done = true;
        cancel();
        w.onIdle();
      }
    },
    Math.min(60_000, Math.max(10, Math.floor(w.timeoutMs / 10))),
  );
  return () => {
    done = true;
    cancel();
  };
}

/**
 * Work a stop would lose (CLI-234, REL-240): a turn or chip running, queued or waiting for an answer (a turn waiting for
 * a permission answer outlives its client: `cli --reply` answers it later), a subagent, or a compaction.
 */
export function workUnderWay(sessions: readonly { status: string; compacting?: unknown; subagents?: readonly { status: string }[] }[]): boolean {
  const active = (st: string) => st === "running" || st === "queued" || st === "waiting";
  return sessions.some((s) => active(s.status) || !!s.compacting || (s.subagents ?? []).some((x) => active(x.status)));
}
