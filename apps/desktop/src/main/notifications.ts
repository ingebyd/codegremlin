// macOS notifications about sessions (CHIP-027, CHIP-029). Main is the only sender: its own daemon
// connection (sessionWatcher.ts) sees a session or chip go to `waiting` or `done`, with or without a
// window, and shows the notification here unless an app window has focus. A click brings the app up
// and opens the session: in the window that is open at click time, or in a new one when the user
// closed it (macOS keeps the app running in the Dock).
import { app, Notification } from "electron";
import { IPC, type SessionNotification } from "../shared/api";
import { appWindows } from "./appWindows";

/** The parts of a BrowserWindow the notifier uses. */
export interface NotifierWindow {
  isDestroyed(): boolean;
  isFocused(): boolean;
  isMinimized(): boolean;
  restore(): void;
  show(): void;
  focus(): void;
  webContents: { send(channel: string, ...args: unknown[]): void };
}

export interface NotificationLike {
  on(event: "click" | "close" | "failed", listener: () => void): unknown;
  show(): void;
}

export interface NotifierDeps {
  supported(): boolean;
  create(opts: { title: string; body: string }): NotificationLike;
  /** Brings the app in front of other apps. */
  focusApp(): void;
  /** The app windows now (none when the user closed them). */
  windows(): readonly NotifierWindow[];
  /** No window is open: opens one that shows session `sessionId`. */
  reopen(sessionId: string): void;
  /**
   * Remembers `sessionId` as the open session, so a window that has not subscribed to clicks yet
   * (still loading) or a new one starts on it.
   */
  remember(sessionId: string): void;
}

/**
 * Notifications kept referenced at most. Electron does not promise `close` for every notification the
 * user dismissed; past this the oldest is let go (its click then does nothing).
 */
export const MAX_LIVE_NOTIFICATIONS = 20;

/**
 * Shows the notifications. Live notifications are kept referenced, else the garbage collector may
 * drop them with their click handler.
 */
export class Notifier {
  private readonly live = new Set<NotificationLike>();
  constructor(private readonly deps: NotifierDeps) {}

  private openWindows(): NotifierWindow[] {
    return this.deps.windows().filter((w) => !w.isDestroyed());
  }

  /** Whether it showed one: not while an app window has focus (the user sees the change). */
  show(n: SessionNotification): boolean {
    if (!this.deps.supported() || this.openWindows().some((w) => w.isFocused())) return false;
    const note = this.deps.create({ title: n.title, body: n.body });
    this.live.add(note);
    if (this.live.size > MAX_LIVE_NOTIFICATIONS) this.live.delete(this.live.values().next().value!);
    const forget = () => this.live.delete(note);
    note.on("close", forget);
    // macOS refused it (notifications off for the app): Electron sends no `close` then.
    note.on("failed", forget);
    note.on("click", () => {
      forget();
      this.deps.remember(n.sessionId);
      this.deps.focusApp();
      const target = this.openWindows()[0];
      if (!target) {
        this.deps.reopen(n.sessionId);
        return;
      }
      if (target.isMinimized()) target.restore();
      target.show();
      target.focus();
      target.webContents.send(IPC.notificationClick, n.sessionId);
    });
    note.show();
    return true;
  }

  /** Notifications on screen (tests). */
  get count(): number {
    return this.live.size;
  }
}

export interface ElectronNotifierOptions {
  /** Opens a new app window (the user closed the last one); `sessionId` is to be opened in it. */
  reopen(sessionId: string): void;
  /** Remembers the session as the open one (window state), for a window that is still loading. */
  remember(sessionId: string): void;
}

export function createElectronNotifier({ reopen, remember }: ElectronNotifierOptions): Notifier {
  return new Notifier({
    supported: () => Notification.isSupported(),
    create: (opts) => new Notification(opts),
    focusApp: () => app.focus({ steal: true }),
    windows: () => appWindows(),
    reopen,
    remember,
  });
}
