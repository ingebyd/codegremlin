// An attached daemon of an older app version (CLI-234, docs/prd/cli.md Decisions): a daemon a CLI of the older app
// started keeps running after the app is updated. Main replaces it with this app's daemon as soon as it is idle (no
// turn or chip running, queued, waiting for an answer, no compaction), from the session lists of main's own daemon
// connection (sessionWatcher.ts); while it is busy, the windows show a short status and the restart waits.
import type { SessionMeta } from "@code-gremlin/client";
import type { DaemonStatus, DaemonUpgradePhase } from "../shared/api";

/** Work a restart would stop: a session or chip running, queued or waiting for an answer, or a compaction. */
export function daemonBusy(sessions: readonly SessionMeta[]): boolean {
  const active = (st: string) => st === "running" || st === "queued" || st === "waiting";
  return sessions.some((s) => active(s.status) || !!s.compacting || (s.subagents ?? []).some((x) => active(x.status)));
}

/** After a restart that did not replace the daemon, the next try waits this long. */
export const UPGRADE_RETRY_MS = 60_000;

export interface DaemonUpgradeDeps {
  /** Whether the current daemon is an attached one of an older app version (`DaemonController.outdated`). */
  outdated(): boolean;
  /** Replaces it (`DaemonController.upgrade`, through main's tracking so every client follows). */
  upgrade(stillIdle: () => boolean): Promise<DaemonStatus>;
  /** The phase changed: to the windows. `status` is the daemon after a restart. */
  onPhase(phase: DaemonUpgradePhase, status?: DaemonStatus): void;
  log?(line: string): void;
  now?(): number;
  /** Runs `fn` after `ms` (the retry); default: an unref'd setTimeout. */
  later?(fn: () => void, ms: number): void;
}

export class DaemonUpgrade {
  private phase: DaemonUpgradePhase = null;
  private restarting = false;
  private retryAt = 0;
  private last: readonly SessionMeta[] = [];

  constructor(private readonly deps: DaemonUpgradeDeps) {}

  /** The phase now, for a window that loads. */
  current(): DaemonUpgradePhase {
    return this.phase;
  }

  /** The daemon's sessions after every update of main's connection: restarts an outdated daemon once it is idle. */
  sessions(sessions: readonly SessionMeta[]): void {
    this.last = sessions;
    if (this.restarting) return;
    if (!this.deps.outdated()) return this.set(null);
    if (daemonBusy(sessions)) return this.set("waiting");
    if ((this.deps.now ?? Date.now)() < this.retryAt) return this.set("waiting");
    this.restarting = true;
    this.set("restarting");
    this.deps.log?.("older daemon is idle: restarting it with this app's version");
    // The latest session list decides again right before the signal: a turn may start meanwhile.
    void this.deps.upgrade(() => !daemonBusy(this.last)).then(
      (status) => this.finish(status),
      () => this.finish(undefined),
    );
  }

  private finish(status: DaemonStatus | undefined): void {
    this.restarting = false;
    // Still the old one (it did not stop in time, or the restart failed): try again later, not on every update.
    const replaced = status?.state === "ready" && !this.deps.outdated();
    if (!replaced) {
      this.retryAt = (this.deps.now ?? Date.now)() + UPGRADE_RETRY_MS;
      // An idle daemon sends no updates: look again when the pause is over.
      const later =
        this.deps.later ??
        ((fn: () => void, ms: number) => {
          setTimeout(fn, ms).unref?.();
        });
      later(() => this.sessions(this.last), UPGRADE_RETRY_MS);
    }
    this.phase = replaced || !this.deps.outdated() ? null : "waiting";
    this.deps.onPhase(this.phase, status);
  }

  private set(phase: DaemonUpgradePhase): void {
    if (phase === this.phase) return;
    this.phase = phase;
    this.deps.onPhase(phase);
  }
}
