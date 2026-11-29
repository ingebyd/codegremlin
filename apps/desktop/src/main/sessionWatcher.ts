// Main's own daemon connection for notifications (CHIP-029): the user may close every window while
// sessions and chips keep working, and the renderer's client goes with the window. Main keeps a
// DaemonClient of its own for the whole life of the app, follows the daemon through restarts (a new
// address or token means a new client), and notifies about every session or chip that went to
// `waiting` or `done`. Statuses seen before a reconnect are kept: a session that finished while the
// link was down is a change too; one first seen after connecting is not.
//
// A daemon the app attached to may come back with another port or token while no window is open to
// look it up (GUI-015 does that in the renderer): the watcher asks main to read daemon.json again on
// every retry of its client, and after a rejected token (the client never retries that itself) again
// and again, 1 s apart and doubling up to 15 s, as the renderer does.
import type { DaemonClient, SessionMeta, SessionStatus } from "@code-gremlin/client";
import type { DaemonConnection, DaemonStatus, SessionNotification } from "../shared/api";
import type { Language } from "../shared/language";
import { notificationFor, statusChanges, statusMap } from "../shared/sessionNotify";

/** The parts of DaemonClient the watcher uses. */
export type WatchedClient = Pick<DaemonClient, "start" | "stop" | "subscribe" | "getState">;

/** Lookups of daemon.json after a rejected token: as `AUTH_LOOKUP` of the renderer (connected.tsx). */
export const AUTH_LOOKUP = { firstMs: 1000, maxMs: 15000 } as const;

export interface SessionWatcherDeps {
  createClient(connection: DaemonConnection): WatchedClient;
  /** Reads daemon.json again for a daemon the app attached to (`DaemonController.rediscover`). */
  rediscover(): Promise<DaemonStatus>;
  /** Shows a notification (the notifier decides whether a window has focus). */
  notify(n: SessionNotification): void;
  language(): Language;
  /** The daemon's sessions after every update while connected (PANEL-094: shells of deleted sessions end). */
  onSessions?(sessions: readonly SessionMeta[]): void;
}

export class SessionWatcher {
  private client: WatchedClient | null = null;
  private unsubscribe: (() => void) | null = null;
  private address: { url: string; token: string } | null = null;
  /** Last statuses seen, by session id, across reconnects and daemon restarts. */
  private prev: Map<string, SessionStatus> = new Map();
  private stopped = false;
  /** Whether the daemon is one the app attached to (it may move; the app's own daemon does not). */
  private attached = false;
  /** The client's retry attempt last looked up, or "auth" while the lookups after a rejected token run. */
  private lookedUp: number | "auth" | null = null;
  private authTimer: ReturnType<typeof setTimeout> | null = null;
  /** Daemon status requests (start, restart, rediscover) in the order they were asked. */
  private requested = 0;
  /** The latest request whose answer was applied: an answer to an older one is stale. */
  private applied = 0;

  constructor(private readonly deps: SessionWatcherDeps) {}

  /**
   * The daemon status main now has (start, restart, rediscover). A ready daemon on another address or
   * with another token replaces the client; the same one keeps it (the client reconnects by itself);
   * a failure keeps the current client, which keeps retrying its address.
   */
  /**
   * Follows the answer of a daemon status request made now (start, restart, rediscover, by main or a
   * window). Answers may come in another order than asked: one to an older request than an answer
   * already applied is dropped, so a lookup that read daemon.json before the daemon moved never takes
   * the watcher back to the old address.
   */
  track(status: Promise<DaemonStatus>): Promise<DaemonStatus> {
    const id = ++this.requested;
    void status.then(
      (s) => {
        if (id < this.applied) return;
        this.applied = id;
        this.follow(s);
      },
      () => {},
    );
    return status;
  }

  follow(status: DaemonStatus): void {
    if (this.stopped || status.state !== "ready") return;
    const { url, token, owned } = status.connection;
    this.attached = !owned;
    if (this.address && this.address.url === url && this.address.token === token) return;
    this.detach();
    this.address = { url, token };
    const client = this.deps.createClient(status.connection);
    this.client = client;
    this.unsubscribe = client.subscribe(() => this.onState(client));
    client.start();
  }

  private onState(client: WatchedClient): void {
    if (client !== this.client) return;
    const state = client.getState();
    this.lookUp(state.connection);
    // Before the first `init` of this client its session list is empty: nothing to compare yet, and
    // the statuses seen through an earlier client stay.
    if (state.connection.status !== "connected") return;
    const { sessions } = state;
    const changes = statusChanges(this.prev, sessions);
    this.prev = statusMap(sessions);
    for (const change of changes) this.deps.notify(notificationFor(change, sessions, this.deps.language()));
    this.deps.onSessions?.(sessions);
  }

  /** A session as the connected daemon last sent it (PANEL-094: the folder of a shell), or null. */
  session(id: string): SessionMeta | null {
    const state = this.client?.getState();
    if (!state || state.connection.status !== "connected") return null;
    return state.sessions.find((s) => s.id === id) ?? null;
  }

  /** Asks main to read daemon.json again while the client cannot reach an attached daemon. */
  private lookUp(connection: ReturnType<WatchedClient["getState"]>["connection"]): void {
    const lookup =
      connection.status === "reconnecting" ? connection.attempt : connection.status === "offline" && connection.reason === "auth_failed" ? "auth" : null;
    if (lookup === this.lookedUp) return;
    this.clearAuthLookups();
    this.lookedUp = lookup;
    if (!this.attached || lookup === null) return;
    this.rediscover();
    if (lookup !== "auth") return;
    let delay: number = AUTH_LOOKUP.firstMs;
    const next = () => {
      this.authTimer = setTimeout(() => {
        this.rediscover();
        delay = Math.min(delay * 2, AUTH_LOOKUP.maxMs);
        next();
      }, delay);
    };
    next();
  }

  private rediscover(): void {
    void this.track(this.deps.rediscover());
  }

  private clearAuthLookups(): void {
    if (this.authTimer) clearTimeout(this.authTimer);
    this.authTimer = null;
  }

  private detach(): void {
    this.clearAuthLookups();
    this.lookedUp = null;
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.client?.stop();
    this.client = null;
    this.address = null;
  }

  /** The app quits: closes the connection and follows nothing more. */
  stop(): void {
    this.stopped = true;
    this.detach();
  }
}
