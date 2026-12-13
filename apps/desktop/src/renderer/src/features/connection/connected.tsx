// The «Нет связи с демоном» strip and the footer row connected to the client and to main (GUI-015).
// The link counts as lost from the first failure (`reconnecting`, `offline`) until `connected` again;
// the attempts in between (`connecting`) keep it lost, so the strip does not blink. The first connect
// of the window is not a loss.
import { useEffect, useState } from "react";
import { create } from "zustand";
import { useTranslation } from "react-i18next";
import { useConnection, useDaemonClient, useDaemonState } from "@code-gremlin/client/react";
import type { ConnectionState } from "@code-gremlin/client";
import { clearRestartFailure, rediscoverDaemon, restartDaemon, useDaemonStatusStore } from "@/app/daemonStatus";
import { DaemonBanner } from "./DaemonBanner";
import { ProtocolBanner } from "./ProtocolBanner";
import { UpgradeBanner } from "./UpgradeBanner";

const useLinkStore = create<{ lost: boolean }>(() => ({ lost: false }));

/** Whether the link to the daemon is lost (DESIGN-SPEC 9.3): strip, dimmed columns, footer row. */
export const useLinkLost = () => useLinkStore((x) => x.lost);

/** Follows the client's connection into `useLinkLost` (once per window, inside the provider). */
export function LinkWatcher() {
  const status = useConnection().status;
  // Main replacing an older daemon (CLI-234): the short break is expected, not a lost link.
  const restarting = useDaemonStatusStore((x) => x.upgrade === "restarting");
  useEffect(() => {
    if (status === "connected") clearRestartFailure();
    if (status === "connected" || status === "idle") useLinkStore.setState({ lost: false });
    else if (!restarting && (status === "reconnecting" || status === "offline")) useLinkStore.setState({ lost: true });
  }, [status, restarting]);
  // A new client (another daemon address) starts with a fresh link.
  useEffect(() => () => useLinkStore.setState({ lost: false }), []);
  return null;
}

/** Seconds left until `at`, ticking while there is a time to count down to. */
function useSecondsUntil(at: number | null): number | null {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (at === null) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(timer);
  }, [at]);
  return at === null ? null : Math.max(0, Math.ceil((at - now) / 1000));
}

/** Pauses between lookups of daemon.json while an attached daemon rejects the token. */
export const AUTH_LOOKUP = { firstMs: 1000, maxMs: 15000 } as const;

/** The strip text after the address: the retry timer while the client waits to retry. */
export function retryAt(connection: ConnectionState): number | null {
  return connection.status === "reconnecting" ? connection.nextAttemptAt : null;
}

export function ConnectedDaemonBanner() {
  const { t } = useTranslation();
  const client = useDaemonClient();
  const connection = useConnection();
  const status = useDaemonStatusStore((x) => x.status);
  const busy = useDaemonStatusStore((x) => x.busy);
  const failure = useDaemonStatusStore((x) => x.restartFailure);
  const seconds = useSecondsUntil(retryAt(connection));
  // An attached daemon may come back with another port or token: each automatic retry looks it up
  // again in daemon.json too (main starts nothing); a new address gives the root a new client. A
  // rejected token (the daemon restarted on the same port with a new one, which it may write to
  // daemon.json only after it listens) is looked up again and again, 1 s apart and doubling up to
  // 15 s: the client never retries the rejected token itself.
  const attached = status.state === "ready" && !status.connection.owned;
  const lookup =
    connection.status === "reconnecting" ? connection.attempt : connection.status === "offline" && connection.reason === "auth_failed" ? "auth" : null;
  useEffect(() => {
    if (!attached || lookup === null) return;
    void rediscoverDaemon();
    if (lookup !== "auth") return;
    let delay: number = AUTH_LOOKUP.firstMs;
    let timer: ReturnType<typeof setTimeout>;
    const next = () => {
      timer = setTimeout(() => {
        void rediscoverDaemon();
        delay = Math.min(delay * 2, AUTH_LOOKUP.maxMs);
        next();
      }, delay);
    };
    next();
    return () => clearTimeout(timer);
  }, [attached, lookup]);
  if (status.state !== "ready") return null;
  const { url, owned } = status.connection;
  // A failed restart shows its code; otherwise the retry timer while the client waits.
  const meta = failure ? `${url} · ${failure}` : seconds === null ? url : `${url} · ${t("connection.retryIn", { seconds })}`;
  // The same port and token: this client retries now. Another address makes the root a new client.
  const same = (next: Awaited<ReturnType<typeof restartDaemon>>) =>
    next?.state === "ready" && next.connection.port === status.connection.port && next.connection.token === status.connection.token;
  const restart = async () => {
    if (same(await restartDaemon())) client.reconnectNow();
  };
  // An attached daemon may be back with another port or token: main reads daemon.json again first.
  const retry = async () => {
    const next = owned ? null : await rediscoverDaemon();
    if (owned || !next || same(next)) client.reconnectNow();
  };
  return <DaemonBanner meta={meta} busy={busy} onRetry={() => void retry()} onRestart={owned ? () => void restart() : undefined} />;
}

/**
 * «Демон устарел» / «Приложение устарело» (POLISH-065) while connected to a daemon whose protocol version
 * differs from the app's; nothing on a match. «Перезапустить» restarts the daemon this app started (the app's
 * own, current daemon comes up); for a daemon started elsewhere the strip says how to restart it.
 */
export function ConnectedProtocolBanner() {
  const client = useDaemonClient();
  const protocol = useDaemonState((st) => st.protocol);
  const connected = useConnection().status === "connected";
  const status = useDaemonStatusStore((x) => x.status);
  const busy = useDaemonStatusStore((x) => x.busy);
  const failure = useDaemonStatusStore((x) => x.restartFailure);
  // Sessions a restart would stop: running, queued, waiting for a permission answer, or compacting (a manual
  // compaction of an idle session does not change its status, COMPACT-059).
  // Counted only while a strip shows: the selector runs on every client update, streamed text included.
  const active = useDaemonState((st) =>
    !st.protocol || st.protocol.match === "match" ? 0 : st.sessions.reduce((n, x) => (x.status === "running" || x.status === "queued" || x.status === "waiting" || x.compacting ? n + 1 : n), 0),
  );
  if (!connected || !protocol || protocol.match === "match") return null;
  const owned = status.state === "ready" && status.connection.owned;
  const restart = async () => {
    if (status.state !== "ready") return;
    const next = await restartDaemon();
    // The same port and token: this client connects now. Another address makes the root a new client.
    if (next?.state === "ready" && next.connection.port === status.connection.port && next.connection.token === status.connection.token) client.reconnectNow();
  };
  return <ProtocolBanner protocol={protocol} busy={busy} failure={failure} activeSessions={active} onRestart={owned && protocol.match === "daemon_outdated" ? () => void restart() : undefined} />;
}

/** CLI-234: a short status while main replaces a daemon of an older app version; nothing otherwise. */
export function ConnectedUpgradeBanner() {
  const upgrade = useDaemonStatusStore((x) => x.upgrade);
  return upgrade ? <UpgradeBanner phase={upgrade} /> : null;
}
