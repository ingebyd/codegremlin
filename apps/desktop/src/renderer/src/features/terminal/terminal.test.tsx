// PANEL-094: the «Терминал» tab of the right panel (DESIGN-SPEC 8.3): the tab of a session, as wide as the panel (one width for all tabs, DES-148), the first
// shell opening by itself in the session's folder, «+» opening another, closing a tab, a shell that exits, the
// line about the agent, an error that comes back. Main is a fake `window.agent.terminal`; the xterm screen is a
// fake view (jsdom has no canvas or layout). POLISH-165: no heading, the shells' strip in the panel's header.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { DaemonProvider } from "@code-gremlin/client/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ConnectedMainWindow } from "@/app/MainWindow";
import { openSession, useOpenSessionStore } from "@/app/openSession";
import { useDaemonStatusStore } from "@/app/daemonStatus";
import { FakeDaemon, session, settle } from "@/features/composer/fakeDaemon.test-util";
import { usePanelStore } from "@/features/right-panel/panelStore";
import { createI18n } from "@/i18n";
import type { AgentApi, TerminalApi, TerminalOpenResult } from "../../../../shared/api";
import { resetTerminals, terminalActions } from "./store";

interface FakeView {
  written: string;
  fits: number;
  attachedTo: HTMLElement | null;
  disposed: boolean;
  input(data: string): void;
}
const fakeViews: FakeView[] = [];

vi.mock("./xtermView", () => ({
  createTerminalView: ({ onInput }: { onInput(d: string): void }) => {
    const v: FakeView & Record<string, unknown> = {
      written: "",
      fits: 0,
      attachedTo: null,
      disposed: false,
      input: onInput,
      attach(el: HTMLElement) {
        v.attachedTo = el;
      },
      detach() {
        v.attachedTo = null;
      },
      fit() {
        v.fits++;
      },
      focus() {},
      retheme() {},
      write(d: string, done?: () => void) {
        v.written += d;
        done?.();
      },
      dispose() {
        v.disposed = true;
      },
    };
    fakeViews.push(v);
    return v;
  },
}));

/** Main's side: opened shells, what was typed, closes, and the listeners to push output and exits. */
class FakeMain implements TerminalApi {
  opened: { sessionId: string; id: string }[] = [];
  writes: [string, string][] = [];
  acks: [string, number][] = [];
  closed: string[] = [];
  /** Sessions whose shells are to end, and the answer to each. */
  closedSessions: { id: string; gone: () => void }[] = [];
  next: TerminalOpenResult | null = null;
  private dataL = new Set<(id: string, d: string) => void>();
  private exitL = new Set<(id: string, c: number) => void>();
  async open(sessionId: string): Promise<TerminalOpenResult> {
    if (this.next) {
      const r = this.next;
      this.next = null;
      return r;
    }
    const id = `t${this.opened.length + 1}`;
    this.opened.push({ sessionId, id });
    return { ok: true, id, shell: "zsh", folder: "/Users/me/dev/Code-Gremlin" };
  }
  write(id: string, data: string) {
    this.writes.push([id, data]);
  }
  ack(id: string, n: number) {
    this.acks.push([id, n]);
  }
  resize() {}
  close(id: string) {
    this.closed.push(id);
  }
  closeSession(id: string) {
    return new Promise<void>((gone) => void this.closedSessions.push({ id, gone }));
  }
  onData(l: (id: string, d: string) => void) {
    this.dataL.add(l);
    return () => this.dataL.delete(l);
  }
  onExit(l: (id: string, c: number) => void) {
    this.exitL.add(l);
    return () => this.exitL.delete(l);
  }
  async data(id: string, d: string) {
    await act(async () => this.dataL.forEach((l) => l(id, d)));
  }
  async exit(id: string) {
    await act(async () => this.exitL.forEach((l) => l(id, 0)));
  }
}

let main: FakeMain;

beforeEach(() => {
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1441 });
  main = new FakeMain();
  fakeViews.length = 0;
  window.agent = {
    daemon: async () => ({ state: "ready", connection: { url: "ws://x", port: 1, token: "t", owned: true, pid: 1 } }),
    homeDir: "/Users/me",
    reveal: () => {},
    prefs: { load: async () => ({}), save: () => {} },
    pickFolder: async () => null,
    terminal: main,
  } as unknown as AgentApi;
  useOpenSessionStore.setState({ openSessionId: null });
  usePanelStore.setState({ open: true, tab: "env", width: undefined, collapsed: [] });
});
afterEach(() => {
  cleanup();
  resetTerminals();
  delete window.agent;
});

async function mount(d: FakeDaemon, lang: "ru" | "en" = "ru") {
  useDaemonStatusStore.setState({ status: { state: "ready", connection: { url: "ws://x", port: 1, token: "t", owned: true, pid: 1 } }, busy: false, restartFailure: null });
  render(
    <I18nextProvider i18n={createI18n(lang)}>
      <DaemonProvider client={d.client}>
        <ConnectedMainWindow />
      </DaemonProvider>
    </I18nextProvider>,
  );
  await settle();
  await act(async () => openSession("s1"));
}

async function openTerminalTab(name = "Терминал") {
  await act(async () => fireEvent.click(screen.getByRole("tab", { name })));
  await settle();
  return within(screen.getByRole("tabpanel"));
}

/** The shells' strip, in the panel's header since POLISH-165. */
const strip = () => within(screen.getByRole("tablist", { name: /^(Оболочки|Shells)$/ }));
const shellTabs = () => strip().queryAllByRole("tab").map((t) => t.textContent);

test("the tab opens at the panel's one width (320 on a first start) with one shell in the session's folder; output shows, typing goes to main", async () => {
  await mount(new FakeDaemon({ sessions: [session()] }));
  expect(main.opened).toEqual([]);
  const panel = await openTerminalTab();
  expect(screen.getByRole("separator").getAttribute("aria-valuenow")).toBe("320");
  expect(main.opened).toEqual([{ sessionId: "s1", id: "t1" }]);
  expect(shellTabs()).toEqual(["zsh · Code-Gremlin"]);
  expect(fakeViews[0]!.attachedTo).toBe(panel.getByTestId("terminal-screen"));
  await main.data("t1", "~/dev/Code-Gremlin $ ");
  expect(fakeViews[0]!.written).toBe("~/dev/Code-Gremlin $ ");
  // Flow control: what the screen took in goes back to main.
  expect(main.acks).toEqual([["t1", "~/dev/Code-Gremlin $ ".length]]);
  fakeViews[0]!.input("ls\r");
  expect(main.writes).toEqual([["t1", "ls\r"]]);
  expect(panel.getByText("Ваша оболочка в папке сессии. Агент её не видит и в ней не работает")).toBeTruthy();
});

test("«+» opens another shell and shows it; a click on a tab switches; × closes it", async () => {
  await mount(new FakeDaemon({ sessions: [session()] }));
  const panel = await openTerminalTab();
  await act(async () => fireEvent.click(strip().getByRole("button", { name: "Новая оболочка" })));
  expect(main.opened.map((o) => o.id)).toEqual(["t1", "t2"]);
  expect(shellTabs()).toHaveLength(2);
  expect(strip().getAllByRole("tab")[1]!.getAttribute("aria-selected")).toBe("true");
  expect(fakeViews[1]!.attachedTo).not.toBeNull();
  expect(fakeViews[0]!.attachedTo).toBeNull();

  fireEvent.click(strip().getAllByRole("tab")[0]!);
  expect(fakeViews[0]!.attachedTo).not.toBeNull();

  fireEvent.click(strip().getAllByRole("button", { name: "Закрыть zsh" })[0]!);
  expect(main.closed).toEqual(["t1"]);
  expect(fakeViews[0]!.disposed).toBe(true);
  expect(shellTabs()).toHaveLength(1);
  expect(strip().getAllByRole("tab")[0]!.getAttribute("aria-selected")).toBe("true");
});

test("a shell that exits drops its tab; with none left the tab says so and does not reopen one by itself", async () => {
  await mount(new FakeDaemon({ sessions: [session()] }));
  const panel = await openTerminalTab();
  await main.exit("t1");
  expect(shellTabs()).toEqual([]);
  expect(panel.getByText("Оболочек нет. «+» откроет новую")).toBeTruthy();
  fireEvent.click(screen.getByRole("tab", { name: "Среда" }));
  await openTerminalTab();
  expect(main.opened).toHaveLength(1);
});

test("closeSession: main ends the shells of the session, also one whose tab is closed or still opening; it waits for main's answer (WIN-247)", async () => {
  await mount(new FakeDaemon({ sessions: [session()] }));
  await openTerminalTab();
  await act(async () => terminalActions.open("s1"));
  let done = false;
  let closing!: Promise<void>;
  await act(async () => {
    closing = terminalActions.closeSession("s1").then(() => void (done = true));
  });
  expect(main.closedSessions.map((s) => s.id)).toEqual(["s1"]);
  await main.exit("t1");
  await main.exit("t2");
  expect(done).toBe(false);
  main.closedSessions[0]!.gone();
  await closing;
  expect(shellTabs()).toEqual([]);
});

test("shells keep running across tabs: back on «Терминал» the same screen, no new shell", async () => {
  await mount(new FakeDaemon({ sessions: [session()] }));
  await openTerminalTab();
  fireEvent.click(screen.getByRole("tab", { name: "Среда" }));
  expect(fakeViews[0]!.attachedTo).toBeNull();
  await main.data("t1", "later");
  const panel = await openTerminalTab();
  expect(main.opened).toHaveLength(1);
  expect(fakeViews[0]!.attachedTo).toBe(panel.getByTestId("terminal-screen"));
  expect(fakeViews[0]!.written).toBe("later");
});

test("an error opening a shell is shown; «+» tries again", async () => {
  await mount(new FakeDaemon({ sessions: [session({ worktree: "/w/s1", isolation: "worktree", cwd: "/w/s1" })] }), "en");
  main.next = { ok: false, code: "folder_missing", detail: "/w/s1" };
  const panel = await openTerminalTab("Terminal");
  expect(panel.getByRole("alert").textContent).toBe("The shell did not open: the session's folder is missing (/w/s1)");
  expect(panel.getByText("Your shell in the session's worktree. The agent does not see it or work in it")).toBeTruthy();
  await act(async () => fireEvent.click(strip().getByRole("button", { name: "New shell" })));
  expect(panel.queryByRole("alert")).toBeNull();
  expect(shellTabs()).toEqual(["zsh · Code-Gremlin"]);
});

test("no tab outside Electron (no shells there)", async () => {
  delete (window.agent as Partial<AgentApi>).terminal;
  await mount(new FakeDaemon({ sessions: [session()] }));
  expect(screen.queryByRole("tab", { name: "Терминал" })).toBeNull();
});

test("the first shell opens once even when asked twice (a replayed effect)", async () => {
  const { terminalActions } = await import("./store");
  await act(async () => {
    await Promise.all([terminalActions.openFirst("s1"), terminalActions.openFirst("s1")]);
  });
  expect(main.opened).toHaveLength(1);
});

test("a large paste reaches main in ordered chunks within its bound", async () => {
  const { INPUT_CHUNK } = await import("./store");
  await mount(new FakeDaemon({ sessions: [session()] }));
  await openTerminalTab();
  const paste = "a".repeat(INPUT_CHUNK * 2 + 10);
  fakeViews[0]!.input(paste);
  expect(main.writes.map(([, d]) => d.length)).toEqual([INPUT_CHUNK, INPUT_CHUNK, 10]);
  expect(main.writes.map(([, d]) => d).join("")).toBe(paste);
});

test("a paste's chunk boundary never splits a character outside the BMP; the shell's screen owns its keys", async () => {
  const { INPUT_CHUNK } = await import("./store");
  await mount(new FakeDaemon({ sessions: [session()] }));
  const panel = await openTerminalTab();
  expect(panel.getByTestId("terminal-screen").hasAttribute("data-own-keys")).toBe(true);
  // The emoji's two code units sit across the first boundary.
  const paste = "a".repeat(INPUT_CHUNK - 1) + "😀" + "b".repeat(5);
  fakeViews[0]!.input(paste);
  const pieces = main.writes.map(([, d]) => d);
  expect(pieces.map((d) => d.length)).toEqual([INPUT_CHUNK - 1, 7]);
  // Each piece is encoded on its own (as node-pty does): the bytes are the paste's.
  const enc = new TextEncoder();
  const bytes = pieces.flatMap((d) => [...enc.encode(d)]);
  expect(bytes).toEqual([...enc.encode(paste)]);
});

describe("POLISH-165: the shells in the panel's header", () => {
  /** The panel's row of icons: in the chat header since POLISH-168. */
  const icons = () => screen.getByRole("tablist", { name: "Вкладки правой панели" });

  test("no heading «Терминал»; the strip is alone in the panel's header row; the icon keeps its name", async () => {
    await mount(new FakeDaemon({ sessions: [session()] }));
    await openTerminalTab();
    const shells = screen.getByRole("tablist", { name: "Оболочки" });
    const header = shells.parentElement!.parentElement!;
    expect(within(header.closest("section")!).queryAllByRole("heading")).toEqual([]);
    // In the panel's header row, its wrapper (RightPanel's `lead`) alone there: the icons are in the chat header (POLISH-168).
    expect(header.getAttribute("data-edge")).toBe("bottom");
    expect(header.children).toHaveLength(1);
    expect(header.contains(icons())).toBe(false);
    expect(screen.getByRole("tabpanel").contains(shells)).toBe(false);
    expect(shellTabs()).toEqual(["zsh · Code-Gremlin"]);
    // The full name on hover (a shrunk tab shows it cut).
    expect(strip().getByRole("tab").parentElement!.getAttribute("title")).toBe("zsh · Code-Gremlin");
    const icon = within(icons()).getByRole("tab", { name: "Терминал" });
    expect(icon.getAttribute("aria-selected")).toBe("true");
    // The tab's body starts with the shell's screen.
    expect(screen.getByRole("tabpanel").firstElementChild!.contains(screen.getByTestId("terminal-screen"))).toBe(true);
  });

  test("the strip shows only while «Терминал» is open", async () => {
    await mount(new FakeDaemon({ sessions: [session()] }));
    expect(screen.queryByRole("tablist", { name: "Оболочки" })).toBeNull();
    await openTerminalTab();
    expect(screen.getByRole("tablist", { name: "Оболочки" })).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: "Среда" }));
    expect(screen.queryByRole("tablist", { name: "Оболочки" })).toBeNull();
    // The shells keep running: back on the tab, the same one.
    await openTerminalTab();
    expect(shellTabs()).toEqual(["zsh · Code-Gremlin"]);
    expect(main.opened).toHaveLength(1);
  });

  test("the shell's screen refits when its area changes (the freed heading row, the panel's edge)", async () => {
    const observers: { cb: () => void; targets: Element[] }[] = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        targets: Element[] = [];
        constructor(cb: () => void) {
          observers.push({ cb, targets: this.targets });
        }
        observe(el: Element) {
          this.targets.push(el);
        }
        unobserve() {}
        disconnect() {}
      },
    );
    try {
      await mount(new FakeDaemon({ sessions: [session()] }));
      await openTerminalTab();
      const el = screen.getByTestId("terminal-screen");
      const watching = observers.filter((o) => o.targets.includes(el));
      expect(watching).toHaveLength(1);
      const before = fakeViews[0]!.fits;
      act(() => watching[0]!.cb());
      expect(fakeViews[0]!.fits).toBe(before + 1);
      // The strip watches its own width too (the open tab kept in view).
      const shells = screen.getByRole("tablist", { name: "Оболочки" });
      expect(observers.some((o) => o.targets.includes(shells))).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  test("the open shell is scrolled into view in a strip too narrow for all", async () => {
    await mount(new FakeDaemon({ sessions: [session()] }));
    await openTerminalTab();
    for (let i = 0; i < 4; i++) await act(async () => fireEvent.click(strip().getByRole("button", { name: "Новая оболочка" })));
    const shells = screen.getByRole("tablist", { name: "Оболочки" });
    // jsdom has no layout: give the strip a width and each tab a place, then pick the last one.
    Object.defineProperty(shells, "clientWidth", { configurable: true, value: 140 });
    const tabs = strip().getAllByRole("tab");
    tabs.forEach((t, i) => {
      Object.defineProperty(t.parentElement!, "offsetLeft", { configurable: true, value: i * 70 });
      Object.defineProperty(t.parentElement!, "offsetWidth", { configurable: true, value: 64 });
    });
    fireEvent.click(tabs[0]!);
    await act(async () => fireEvent.click(tabs[4]!));
    expect(shells.scrollLeft).toBe(4 * 70 + 64 - 140);
    await act(async () => fireEvent.click(tabs[0]!));
    expect(shells.scrollLeft).toBe(0);
  });
});
