// @vitest-environment node
import { describe, expect, test, vi } from "vitest";

vi.mock("electron", () => ({ app: {}, BrowserWindow: {}, Notification: {} }));
const { MAX_LIVE_NOTIFICATIONS, Notifier } = await import("./notifications");
const { IPC } = await import("../shared/api");

function fakeWindow(over: Partial<{ focused: boolean; minimized: boolean; destroyed: boolean }> = {}) {
  const state = { focused: false, minimized: false, destroyed: false, ...over };
  return {
    state,
    calls: [] as string[],
    isDestroyed: () => state.destroyed,
    isFocused: () => state.focused,
    isMinimized: () => state.minimized,
    restore() {
      this.calls.push("restore");
    },
    show() {
      this.calls.push("show");
    },
    focus() {
      this.calls.push("focus");
    },
    webContents: {
      send: (..._args: unknown[]) => {},
    },
  };
}

type FakeWindow = ReturnType<typeof fakeWindow>;

function setup(supported = true, windows: FakeWindow[] = []) {
  const notes: { opts: { title: string; body: string }; handlers: Record<string, () => void>; shown: boolean }[] = [];
  const focusApp = vi.fn();
  const reopen = vi.fn();
  const remember = vi.fn();
  const notifier = new Notifier({
    supported: () => supported,
    create: (opts) => {
      const n = { opts, handlers: {} as Record<string, () => void>, shown: false };
      notes.push(n);
      return {
        on: (ev: "click" | "close", l: () => void) => (n.handlers[ev] = l),
        show: () => (n.shown = true),
      };
    },
    focusApp,
    windows: () => windows,
    reopen,
    remember,
  });
  return { notifier, notes, focusApp, reopen, remember };
}

const N = { sessionId: "s1", title: "Сессия", body: "Готово" };

describe("Notifier", () => {
  test("shows while no window is open; a click opens a new window on the session", () => {
    const { notifier, notes, focusApp, reopen, remember } = setup();
    expect(notifier.show(N)).toBe(true);
    expect(notes[0]).toMatchObject({ opts: { title: "Сессия", body: "Готово" }, shown: true });
    expect(notifier.count).toBe(1);
    notes[0]!.handlers.click!();
    expect(remember).toHaveBeenCalledWith("s1");
    expect(focusApp).toHaveBeenCalled();
    expect(reopen).toHaveBeenCalledWith("s1");
    expect(notifier.count).toBe(0);
  });

  test("shows while the window is not focused; a click restores, focuses and opens the session", () => {
    const win = fakeWindow({ minimized: true });
    const { notifier, notes, focusApp, reopen } = setup(true, [win]);
    const sent: unknown[][] = [];
    win.webContents.send = (...args: unknown[]) => void sent.push(args);
    expect(notifier.show(N)).toBe(true);
    notes[0]!.handlers.click!();
    expect(win.calls).toEqual(["restore", "show", "focus"]);
    expect(focusApp).toHaveBeenCalled();
    expect(sent).toEqual([[IPC.notificationClick, "s1"]]);
    expect(reopen).not.toHaveBeenCalled();
  });

  test("not while a window is focused, nor where notifications are not supported", () => {
    expect(setup(true, [fakeWindow({ focused: true })]).notifier.show(N)).toBe(false);
    expect(setup(true, [fakeWindow(), fakeWindow({ focused: true })]).notifier.show(N)).toBe(false);
    expect(setup(false).notifier.show(N)).toBe(false);
    // A destroyed window is no window.
    expect(setup(true, [fakeWindow({ focused: true, destroyed: true })]).notifier.show(N)).toBe(true);
  });

  test("close and failed forget the notification", () => {
    const { notifier, notes } = setup();
    notifier.show(N);
    notifier.show(N);
    notes[0]!.handlers.close!();
    notes[1]!.handlers.failed!();
    expect(notifier.count).toBe(0);
  });

  test("a click goes to the window open at click time", () => {
    const windows: FakeWindow[] = [];
    const a = setup(true, windows);
    a.notifier.show(N);
    // The user opened a window after the notification came, then closed it and opened another.
    const gone = fakeWindow({ destroyed: true });
    const replacement = fakeWindow();
    const sent: unknown[][] = [];
    replacement.webContents.send = (...args: unknown[]) => void sent.push(args);
    windows.push(gone, replacement);
    a.notes[0]!.handlers.click!();
    expect(gone.calls).toEqual([]);
    expect(replacement.calls).toEqual(["show", "focus"]);
    expect(sent).toEqual([[IPC.notificationClick, "s1"]]);
    expect(a.reopen).not.toHaveBeenCalled();
  });

  test("at most MAX_LIVE_NOTIFICATIONS are kept", () => {
    const { notifier } = setup();
    for (let i = 0; i < MAX_LIVE_NOTIFICATIONS + 5; i++) notifier.show(N);
    expect(notifier.count).toBe(MAX_LIVE_NOTIFICATIONS);
  });

  test("the renderer has no channel to send notifications: main is the only sender (CHIP-029)", () => {
    expect(Object.keys(IPC)).not.toContain("notify");
  });
});
