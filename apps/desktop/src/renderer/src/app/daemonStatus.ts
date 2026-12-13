// What Electron main says about the daemon (GUI-009, GUI-015): starting, ready with its address, or
// failed with a code. The app root renders from it; the «Нет связи с демоном» strip asks main again
// («Повторить»: a failed start is tried again, an attached daemon is looked up again) or restarts the
// daemon («Перезапустить демон»).
import { create } from "zustand";
import type { DaemonErrorCode, DaemonStatus, DaemonUpgradePhase } from "../../../shared/api";

interface DaemonStatusState {
  status: DaemonStatus;
  /** A restart or a new start is under way: the strip's buttons wait. */
  busy: boolean;
  /**
   * The last restart failed while the window had a daemon: the window stays as it is (drafts, queue)
   * and the strip shows the code.
   */
  restartFailure: DaemonErrorCode | null;
  /** CLI-234: main replaces an attached daemon of an older app version (waits while it is busy, then restarts it). */
  upgrade: DaemonUpgradePhase;
}

export const useDaemonStatusStore = create<DaemonStatusState>(() => ({ status: { state: "starting" }, busy: false, restartFailure: null, upgrade: null }));

export const useDaemonStatus = () => useDaemonStatusStore((x) => x.status);

async function run(ask: () => Promise<DaemonStatus> | undefined): Promise<DaemonStatus | null> {
  if (useDaemonStatusStore.getState().busy) return null;
  useDaemonStatusStore.setState({ busy: true });
  try {
    const status = await ask();
    if (!status) return null;
    const had = useDaemonStatusStore.getState().status.state === "ready";
    // A failed restart does not take the connected window away: the strip says what failed.
    if (status.state === "failed" && had) useDaemonStatusStore.setState({ restartFailure: status.code });
    else useDaemonStatusStore.setState({ status, restartFailure: null });
    return status;
  } catch {
    return null;
  } finally {
    useDaemonStatusStore.setState({ busy: false });
  }
}

/** Asks main for the daemon (on launch, and «Повторить» after a failed start: main tries again). */
export const loadDaemonStatus = () => run(() => window.agent?.daemon());

/** «Повторить» with a daemon: main reads daemon.json again (an attached daemon may have a new address). */
export const rediscoverDaemon = () => run(() => window.agent?.rediscoverDaemon());

/** «Перезапустить демон»: main restarts the daemon it started, on the same port and token if it can. */
export const restartDaemon = () => run(() => window.agent?.restartDaemon());

/** The link is back: a failure of an earlier restart no longer matters. */
export const clearRestartFailure = () => {
  if (useDaemonStatusStore.getState().restartFailure) useDaemonStatusStore.setState({ restartFailure: null });
};

/**
 * Follows main's replacement of an older daemon (CLI-234): the phase now and its changes; the daemon status that ends
 * a restart becomes the window's (the same port and token keep the client, another address gives a new one).
 * Returns the unsubscribe.
 */
export function followDaemonUpgrade(): () => void {
  const agent = window.agent;
  if (!agent?.onDaemonUpgrade) return () => {};
  let live = true;
  void agent
    .daemonUpgradePhase()
    .then((upgrade) => live && useDaemonStatusStore.setState({ upgrade }))
    .catch(() => {});
  const stop = agent.onDaemonUpgrade((upgrade, status) => {
    useDaemonStatusStore.setState(status?.state === "ready" ? { upgrade, status, restartFailure: null } : { upgrade });
  });
  return () => {
    live = false;
    stop();
  };
}
