// @vitest-environment node
// Main's notifications (CHIP-029): a real DaemonClient over a scripted socket, the real Notifier with
// fake windows and notifications. The renderer no longer sends any (notifications.test.ts).
import { DaemonClient, type ClientMessage, type ServerMessage, type SessionMeta, type SocketLike } from "@code-gremlin/client";
import { describe, expect, test, vi } from "vitest";
import type { DaemonConnection, DaemonStatus } from "../shared/api";

vi.mock("electron", () => ({ app: {}, BrowserWindow: {}, Notification: {} }));
const { Notifier } = await import("./notifications");
const { SessionWatcher } = await import("./sessionWatcher");
const { IPC } = await import("../shared/api");

type Listener = (ev?: any) => void;

/** One daemon: its sessions, the sockets clients opened to it, and whether it accepts them now. */
class FakeDaemon {
  sessions: SessionMeta[];
  sockets: FakeSocket[] = [];
  /** Refuses new sockets (the daemon is down). */
  down = false;
  constructor(
    sessions: SessionMeta[],
    /** The token it accepts. */
    public token = "t",
  ) {
    this.sessions = sessions;
  }
  receive(socket: FakeSocket, msg: ClientMessage) {
    if (msg.t !== "hello") return;
    if (msg.token !== this.token) {
      socket.deliver({ t: "error", code: "auth_failed" } as ServerMessage);
      setTimeout(() => socket.close(1008), 0);
      return;
    }
    socket.deliver({ t: "init", sessions: this.sessions, models: [], defaultModel: null, llmUrl: "http://127.0.0.1:9931/v1", llmOnline: true });
  }
  /** A session changed: every connected client hears it. */
  update(s: SessionMeta) {
    this.sessions = this.sessions.map((x) => (x.id === s.id ? s : x));
    for (const socket of this.sockets) if (socket.readyState === 1) socket.deliver({ t: "session", session: s });
  }
  /** The daemon goes away: sockets close and new ones fail until `up()`. */
  crash() {
    this.down = true;
    for (const socket of this.sockets) socket.close();
  }
  up() {
    this.down = false;
  }
  get open(): number {
    return this.sockets.filter((s) => s.readyState === 1).length;
  }
}

class FakeSocket implements SocketLike {
  readyState = 0;
  private listeners: Record<string, Listener[]> = {};
  constructor(private readonly daemon: FakeDaemon) {
    daemon.sockets.push(this);
    queueMicrotask(() => {
      if (daemon.down) {
        this.emit("error");
        this.close();
        return;
      }
      this.readyState = 1;
      this.emit("open");
    });
  }
  addEventListener(type: string, listener: Listener) {
    (this.listeners[type] ??= []).push(listener);
  }
  send(data: string) {
    this.daemon.receive(this, JSON.parse(data) as ClientMessage);
  }
  close(code = 1006) {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit("close", { code });
  }
  deliver(msg: ServerMessage) {
    queueMicrotask(() => this.emit("message", { data: JSON.stringify(msg) }));
  }
  emit(type: string, ev?: unknown) {
    for (const l of this.listeners[type] ?? []) l(ev);
  }
}

function session(over: Partial<SessionMeta>): SessionMeta {
  return {
    id: "s1",
    parentId: null,
    title: "Сессия",
    repoRoot: "/r",
    cwd: "/r",
    branch: null,
    isolation: "in-place",
    model: { connectionId: "local", modelId: "m" },
    permissionMode: "bypass",
    status: "running",
    recap: "",
    createdAt: 1,
    updatedAt: 1,
    ...over,
  };
}

function fakeWindow(focused: boolean) {
  const sent: unknown[][] = [];
  return {
    focused,
    sent,
    isDestroyed: () => false,
    isFocused() {
      return this.focused;
    },
    isMinimized: () => false,
    restore() {},
    show() {},
    focus() {},
    webContents: { send: (...args: unknown[]) => void sent.push(args) },
  };
}

const flush = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
};

const ready = (port: number, token = "t", owned = true): DaemonStatus => ({ state: "ready", connection: { url: `ws://127.0.0.1:${port}`, port, token, owned, pid: 1 } });

/**
 * Main as index.ts wires it: windows (none by default), the notifier, the watcher, and the daemons
 * by port. Clients retry quickly.
 */
function setup(daemons: Record<number, FakeDaemon>, rediscover: () => Promise<DaemonStatus> = () => Promise.resolve({ state: "failed", code: "stopped" })) {
  const windows: ReturnType<typeof fakeWindow>[] = [];
  const shown: { title: string; body: string; click(): void }[] = [];
  const reopen = vi.fn();
  const remember = vi.fn();
  const notifier = new Notifier({
    supported: () => true,
    create: (opts) => {
      const handlers: Record<string, () => void> = {};
      return {
        on: (ev: string, l: () => void) => (handlers[ev] = l),
        show: () => shown.push({ ...opts, click: () => handlers.click!() }),
      };
    },
    focusApp: () => {},
    windows: () => windows,
    reopen,
    remember,
  });
  const clients: DaemonClient[] = [];
  const watcher = new SessionWatcher({
    createClient: (c: DaemonConnection) => {
      const client = new DaemonClient({
        url: c.url,
        token: c.token,
        backoff: { initialMs: 1, factor: 1, maxMs: 1 },
        createSocket: () => new FakeSocket(daemons[c.port]!),
      });
      clients.push(client);
      return client;
    },
    rediscover: vi.fn(rediscover),
    notify: (n) => notifier.show(n),
    language: () => "ru",
  });
  return { windows, shown, reopen, remember, watcher, clients, rediscover: (watcher as unknown as { deps: { rediscover: ReturnType<typeof vi.fn> } }).deps.rediscover };
}

describe("SessionWatcher", () => {
  test("no window: a session and a chip that finish notify; a click opens a window on the session", async () => {
    const d = new FakeDaemon([session({ id: "p", title: "Родитель" }), session({ id: "c", parentId: "p", title: "Чип" })]);
    const m = setup({ 1: d });
    m.watcher.follow(ready(1));
    await flush();
    expect(m.shown).toEqual([]);
    d.update(session({ id: "c", parentId: "p", title: "Чип", status: "done", recap: "\nДобавил b.txt\nи тесты" }));
    d.update(session({ id: "p", title: "Родитель", status: "waiting" }));
    await flush();
    expect(m.shown.map(({ title, body }) => ({ title, body }))).toEqual([
      { title: "Родитель / Чип", body: "Добавил b.txt" },
      { title: "Родитель", body: "Ждёт вашего ответа" },
    ]);
    m.shown[0]!.click();
    expect(m.remember).toHaveBeenCalledWith("c");
    expect(m.reopen).toHaveBeenCalledWith("c");
  });

  test("window open and not focused: one notification, not two; the click goes to the window", async () => {
    const d = new FakeDaemon([session({ id: "p" })]);
    const m = setup({ 1: d });
    const win = fakeWindow(false);
    m.windows.push(win);
    m.watcher.follow(ready(1));
    // The window's renderer asks for the daemon too: main follows the same status once.
    m.watcher.follow(ready(1));
    await flush();
    expect(m.clients).toHaveLength(1);
    d.update(session({ id: "p", status: "done" }));
    // A rename or a new recap of a session that stays done is no new change.
    d.update(session({ id: "p", status: "done", title: "Другое имя" }));
    await flush();
    expect(m.shown).toHaveLength(1);
    expect(m.shown[0]).toMatchObject({ title: "Сессия", body: "Готово" });
    m.shown[0]!.click();
    expect(win.sent).toEqual([[IPC.notificationClick, "p"]]);
    expect(m.reopen).not.toHaveBeenCalled();
  });

  test("window focused: no notification; nothing for error, stopped or running", async () => {
    const d = new FakeDaemon([session({ id: "p" }), session({ id: "q" })]);
    const m = setup({ 1: d });
    const win = fakeWindow(true);
    m.windows.push(win);
    m.watcher.follow(ready(1));
    await flush();
    d.update(session({ id: "p", status: "done" }));
    await flush();
    expect(m.shown).toEqual([]);
    win.focused = false;
    d.update(session({ id: "q", status: "error" }));
    d.update(session({ id: "q", status: "stopped" }));
    d.update(session({ id: "q", status: "running" }));
    await flush();
    expect(m.shown).toEqual([]);
  });

  test("reconnect: a session that finished while the link was down notifies once; the state on connect does not", async () => {
    const d = new FakeDaemon([session({ id: "p" }), session({ id: "old", status: "done" })]);
    const m = setup({ 1: d });
    m.watcher.follow(ready(1));
    await flush();
    expect(m.shown).toEqual([]);
    d.crash();
    await flush();
    expect(m.clients[0]!.getState().connection.status).not.toBe("connected");
    d.sessions = [session({ id: "p", status: "done", recap: "Готово с тестами" }), session({ id: "old", status: "done" }), session({ id: "new", status: "done" })];
    d.up();
    await vi.waitFor(() => expect(m.clients[0]!.getState().connection.status).toBe("connected"));
    await flush();
    expect(m.shown.map((n) => n.body)).toEqual(["Готово с тестами"]);
    // And it keeps watching after the reconnect.
    d.update(session({ id: "new", status: "running" }));
    d.update(session({ id: "new", status: "waiting" }));
    await flush();
    expect(m.shown.map((n) => n.body)).toEqual(["Готово с тестами", "Ждёт вашего ответа"]);
  });

  test("a daemon restarted on another port: a new client, statuses carried over; the old one is closed", async () => {
    const a = new FakeDaemon([session({ id: "p" })]);
    const b = new FakeDaemon([session({ id: "p", status: "done" })], "t2");
    const m = setup({ 1: a, 2: b });
    m.watcher.follow(ready(1));
    await flush();
    a.crash();
    // A failed restart keeps the current client.
    m.watcher.follow({ state: "failed", code: "start_timeout" });
    expect(m.clients).toHaveLength(1);
    m.watcher.follow(ready(2, "t2"));
    await flush();
    expect(m.clients).toHaveLength(2);
    expect(m.clients[0]!.getState().connection).toEqual({ status: "offline", reason: "stopped" });
    expect(m.shown.map((n) => n.title)).toEqual(["Сессия"]);
    expect(b.open).toBe(1);
  });

  test("no window, attached daemon restarted elsewhere: main reads daemon.json again and follows it", async () => {
    const a = new FakeDaemon([session({ id: "p" })]);
    const b = new FakeDaemon([session({ id: "p" })], "t2");
    let moved = false;
    const m = setup({ 1: a, 2: b }, async () => (moved ? ready(2, "t2", false) : ready(1, "t", false)));
    m.watcher.follow(ready(1, "t", false));
    await flush();
    a.crash();
    await flush();
    // Every retry of the client looks daemon.json up again; nothing new yet.
    expect(m.rediscover).toHaveBeenCalled();
    expect(m.clients).toHaveLength(1);
    moved = true;
    await vi.waitFor(() => expect(m.clients).toHaveLength(2));
    await flush();
    b.update(session({ id: "p", status: "done" }));
    await flush();
    expect(m.shown.map((n) => n.title)).toEqual(["Сессия"]);
  });

  test("a rejected token: daemon.json is looked up again 1 s apart, doubling; the app's own daemon is not looked up", async () => {
    vi.useFakeTimers();
    try {
      const d = new FakeDaemon([session({ id: "p" })], "new");
      const m = setup({ 1: d }, async () => ready(1, "old", false));
      m.watcher.follow(ready(1, "old", false));
      await vi.advanceTimersByTimeAsync(10);
      expect(m.clients[0]!.getState().connection).toEqual({ status: "offline", reason: "auth_failed" });
      const calls = m.rediscover.mock.calls.length;
      expect(calls).toBeGreaterThan(0);
      await vi.advanceTimersByTimeAsync(1000);
      expect(m.rediscover.mock.calls.length).toBe(calls + 1);
      await vi.advanceTimersByTimeAsync(2000);
      expect(m.rediscover.mock.calls.length).toBe(calls + 2);
      // daemon.json now names the new token: a new client, the lookups stop.
      m.rediscover.mockImplementation(async () => ready(1, "new", false));
      await vi.advanceTimersByTimeAsync(4000);
      expect(m.clients).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(10);
      expect(m.clients[1]!.getState().connection.status).toBe("connected");
      const after = m.rediscover.mock.calls.length;
      await vi.advanceTimersByTimeAsync(60000);
      expect(m.rediscover.mock.calls.length).toBe(after);
      m.watcher.stop();

      const own = new FakeDaemon([session({ id: "p" })], "new");
      const o = setup({ 1: own });
      o.watcher.follow(ready(1, "old", true));
      await vi.advanceTimersByTimeAsync(20000);
      expect(o.rediscover).not.toHaveBeenCalled();
      o.watcher.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  test("answers that come out of order: an older lookup does not take the watcher back to the old address", async () => {
    const a = new FakeDaemon([session({ id: "p" })]);
    const b = new FakeDaemon([session({ id: "p" })], "t2");
    const m = setup({ 1: a, 2: b });
    let answerOld!: (s: DaemonStatus) => void;
    const old = m.watcher.track(new Promise<DaemonStatus>((r) => (answerOld = r)));
    await m.watcher.track(Promise.resolve(ready(2, "t2", false)));
    await flush();
    expect(m.clients).toHaveLength(1);
    answerOld(ready(1, "t", false));
    await old;
    await flush();
    expect(m.clients).toHaveLength(1);
    expect(b.open).toBe(1);
    expect(a.open).toBe(0);
  });

  test("stop closes the connection and follows nothing more", async () => {
    const d = new FakeDaemon([session({ id: "p" })]);
    const m = setup({ 1: d });
    m.watcher.follow(ready(1));
    await flush();
    m.watcher.stop();
    m.watcher.follow(ready(2));
    expect(m.clients).toHaveLength(1);
    expect(d.open).toBe(0);
  });
});
