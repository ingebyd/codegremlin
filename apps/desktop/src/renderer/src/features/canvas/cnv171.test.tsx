// CNV-171: the agent's canvas tools in the window. `canvas_show` of the open session opens «Холст» on that canvas (again
// after the user closed the panel; another session's ask leaves the panel alone), the short lines of the `canvas_*`
// rows in the transcript, and the `canvas` tool group's name in ru and en. POLISH-231: the canvas's toolbar in the
// panel's header, of that session alone, gone with the tab, in a chip's panel too.
import { act, cleanup, render, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { I18nextProvider } from "react-i18next";
import { DaemonProvider } from "@code-gremlin/client/react";
import type { ServerMessage } from "@code-gremlin/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ConnectedMainWindow } from "@/app/MainWindow";
import { openSession, useOpenSessionStore } from "@/app/openSession";
import { useDaemonStatusStore } from "@/app/daemonStatus";
import { FakeDaemon, session, settle } from "@/features/composer/fakeDaemon.test-util";
import { usePanelStore } from "@/features/right-panel/panelStore";
import { useChangesStore } from "@/features/changes/store";
import { TOOL_GROUPS, toolGroupsOf } from "@/features/tool-groups/groups";
import { canvasSubject, toolCallView } from "@/features/transcript/model";
import { createI18n } from "@/i18n";
import type { AgentApi } from "../../../../shared/api";

const ru = createI18n("ru");
const en = createI18n("en");
const wrap = (node: ReactNode) => <I18nextProvider i18n={ru}>{node}</I18nextProvider>;

beforeEach(() => {
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1441 });
  vi.stubGlobal("ResizeObserver", undefined);
  useOpenSessionStore.setState({ openSessionId: null });
  usePanelStore.setState({ open: false, tab: "env", width: undefined, collapsed: [], preview: null, canvas: null });
  useChangesStore.setState({ bySession: {} });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete window.agent;
});

describe("canvas_show", () => {
  async function mountWindow() {
    window.agent = {
      daemon: async () => ({ state: "ready", connection: { url: "ws://x", port: 1, token: "t", owned: true, pid: 1 } }),
      homeDir: "/Users/me",
      reveal: () => {},
      prefs: { load: async () => ({}), save: () => {} },
      pickFolder: async () => null,
    } as unknown as AgentApi;
    const d = new FakeDaemon({ sessions: [session({ id: "s1" }), session({ id: "s2" })], messages: { s1: [] } });
    useDaemonStatusStore.setState({ status: { state: "ready", connection: { url: "ws://x", port: 1, token: "t", owned: true, pid: 1 } }, busy: false, restartFailure: null });
    render(wrap(<DaemonProvider client={d.client}><ConnectedMainWindow /></DaemonProvider>));
    await settle();
    await act(async () => openSession("s1"));
    await settle();
    return d;
  }

  test("the open session's ask opens «Холст» on the canvas, again after the user closed the panel; another session's does not", async () => {
    const d = await mountWindow();
    await d.push({ t: "canvasShow", id: "s1", path: "flows/login.canvas.json" } as ServerMessage);
    await settle();
    expect(usePanelStore.getState()).toMatchObject({ open: true, tab: "canvas", canvas: { sessionId: "s1", path: "flows/login.canvas.json" } });
    // The tab asks the daemon for the session's canvases.
    expect(d.of("canvas.list").at(-1)).toMatchObject({ id: "s1" });
    // A list without the canvas asked for (made by `write`, an editor): the list once more, then its read (codex round 2).
    const lists = d.of("canvas.list").length;
    await d.push({ t: "canvasList", reqId: d.of("canvas.list").at(-1)!.reqId, id: "s1", canvases: [{ path: "old.canvas.json", mtimeMs: 1 }] } as ServerMessage);
    await settle();
    expect(d.of("canvas.list").length).toBe(lists + 1);
    await d.push({ t: "canvasList", reqId: d.of("canvas.list").at(-1)!.reqId, id: "s1", canvases: [{ path: "flows/login.canvas.json", mtimeMs: 2 }, { path: "old.canvas.json", mtimeMs: 1 }] } as ServerMessage);
    await settle();
    expect(d.of("canvas.read").at(-1)).toMatchObject({ id: "s1", path: "flows/login.canvas.json" });
    expect(d.of("canvas.list").length).toBe(lists + 1);
    act(() => usePanelStore.setState({ open: false }));
    await d.push({ t: "canvasShow", id: "s1", path: "flows/login.canvas.json" } as ServerMessage);
    await settle();
    expect(usePanelStore.getState().open).toBe(true);
    act(() => usePanelStore.setState({ open: false, tab: "env", canvas: null }));
    await d.push({ t: "canvasShow", id: "s2", path: "other.canvas.json" } as ServerMessage);
    await settle();
    expect(usePanelStore.getState()).toMatchObject({ open: false, tab: "env", canvas: null });
  });
});

describe("the toolbar in the panel's header (POLISH-231)", () => {
  /** The panel's header (the card's header row) holds the canvas slot; the tab holds none. */
  const slot = () => document.querySelector<HTMLElement>("[data-canvas-session]");
  const tabToolbar = () => document.querySelector("[data-canvas-tab] [data-canvas-toolbar]");
  const list = async (d: FakeDaemon, id: string, paths: string[]) => {
    await d.push({ t: "canvasList", reqId: d.of("canvas.list").at(-1)!.reqId, id, canvases: paths.map((path, i) => ({ path, mtimeMs: i })) } as ServerMessage);
    await settle();
  };

  test("the open session's canvas puts its toolbar there; switching tab or session clears it; a chip's too", async () => {
    window.agent = {
      daemon: async () => ({ state: "ready", connection: { url: "ws://x", port: 1, token: "t", owned: true, pid: 1 } }),
      homeDir: "/Users/me",
      reveal: () => {},
      prefs: { load: async () => ({}), save: () => {} },
      pickFolder: async () => null,
    } as unknown as AgentApi;
    const d = new FakeDaemon({ sessions: [session({ id: "s1" }), session({ id: "s2" }), session({ id: "c1", parentId: "s1" })], messages: { s1: [], s2: [], c1: [] } });
    useDaemonStatusStore.setState({ status: { state: "ready", connection: { url: "ws://x", port: 1, token: "t", owned: true, pid: 1 } }, busy: false, restartFailure: null });
    render(wrap(<DaemonProvider client={d.client}><ConnectedMainWindow /></DaemonProvider>));
    await settle();
    await act(async () => openSession("s1"));
    await settle();
    act(() => usePanelStore.setState({ open: true, tab: "canvas" }));
    await settle();
    // Loading: an empty slot of s1 in the header, nothing in the tab.
    expect(slot()!.dataset.canvasSession).toBe("s1");
    expect(slot()!.closest("[data-canvas-tab]")).toBeNull();
    expect(slot()!.closest('[data-edge="bottom"]')).not.toBeNull();
    await list(d, "s1", ["a.canvas.json", "b.canvas.json"]);
    // Its canvas loading: the picker and «Обновить» there, none in the tab.
    expect(within(slot()!).getByRole("combobox", { name: "Файл холста" })).toBeTruthy();
    expect(within(slot()!).getByRole("button", { name: "Обновить" })).toBeTruthy();
    expect(tabToolbar()).toBeNull();
    // Another tab: no canvas toolbar in the header.
    act(() => usePanelStore.setState({ tab: "env" }));
    await settle();
    expect(slot()).toBeNull();
    expect(screen.queryByRole("combobox", { name: "Файл холста" })).toBeNull();
    act(() => usePanelStore.setState({ tab: "canvas" }));
    await settle();
    expect(slot()!.dataset.canvasSession).toBe("s1");
    // Another session: its own slot, empty until its canvases come; never s1's picker.
    await act(async () => openSession("s2"));
    await settle();
    expect(slot()!.dataset.canvasSession).toBe("s2");
    expect(document.querySelectorAll("[data-canvas-session]")).toHaveLength(1);
    expect(screen.queryByRole("combobox", { name: "Файл холста" })).toBeNull();
    expect(d.of("canvas.list").at(-1)).toMatchObject({ id: "s2" });
    await list(d, "s2", ["only.canvas.json"]);
    expect(within(slot()!).getByText("only.canvas.json")).toBeTruthy();
    expect(within(slot()!).queryByText("a.canvas.json")).toBeNull();
    // A chip's panel (the `parentId` branch): the same.
    await act(async () => openSession("c1"));
    await settle();
    expect(slot()!.dataset.canvasSession).toBe("c1");
    expect(within(slot()!).queryByText("only.canvas.json")).toBeNull();
    await list(d, "c1", ["chip.canvas.json"]);
    expect(within(slot()!).getByText("chip.canvas.json")).toBeTruthy();
    expect(within(slot()!).getByRole("button", { name: "Обновить" })).toBeTruthy();
    expect(tabToolbar()).toBeNull();
    act(() => usePanelStore.setState({ tab: "chip" }));
    await settle();
    expect(slot()).toBeNull();
  });
});

describe("transcript rows", () => {
  test("a short line per tool; the canvas file in the expanded part", () => {
    expect(canvasSubject("canvas_add_frame", { file: "login-a.html", size: "phone", label: "Вариант A" })).toBe("login-a.html · phone «Вариант A»");
    expect(canvasSubject("canvas_add_frame", { file: "a.html" })).toBe("a.html");
    expect(canvasSubject("canvas_add_node", { kind: "decision", label: "Есть аккаунт?" })).toBe("decision «Есть аккаунт?»");
    expect(canvasSubject("canvas_connect", { from: "b1", to: "b2", label: "да" })).toBe("b1 → b2 «да»");
    expect(canvasSubject("canvas_update", { id: "f1", label: "Старт", size: "tablet" })).toBe("f1: label «Старт», size tablet");
    expect(canvasSubject("canvas_remove", { ids: ["f1", "e2"] })).toBe("f1, e2");
    expect(canvasSubject("canvas_layout", { direction: "tb" })).toBe("TB");
    expect(canvasSubject("canvas_layout", {})).toBe("");
    expect(canvasSubject("canvas_read", { canvas: "flow" })).toBe("flow");
    expect(canvasSubject("canvas_show", {})).toBe("");
    const view = toolCallView({ key: "k", id: "c", messageIndex: 0, name: "canvas_add_node", args: { kind: "box", label: "API", canvas: "arch" }, status: "done" } as never);
    expect(view).toMatchObject({ name: "canvas_add_node", subject: "box «API»", details: [{ name: "canvas", text: "arch" }] });
    // A call that names nothing shows its arguments as before.
    expect(toolCallView({ key: "k", id: "c", messageIndex: 0, name: "canvas_show", args: {}, status: "done" } as never).subject).toBe("{}");
  });
});

describe("the canvas group", () => {
  test("in the groups' list with its name in ru and en", () => {
    expect(TOOL_GROUPS).toEqual(["browser", "web", "drawing", "canvas", "tasks", "memory", "dev_server", "image_gen"]);
    expect(ru.t("toolGroups.names.canvas")).toBe("Холст");
    expect(en.t("toolGroups.names.canvas")).toBe("Canvas");
    // A daemon before protocol 40 refuses the name: its settings do not offer it (codex round 1).
    expect(toolGroupsOf({ daemon: 39, client: 40 } as never)).not.toContain("canvas");
    expect(toolGroupsOf({ daemon: 40, client: 40 } as never)).toContain("canvas");
    // `image_gen` (IMG-202) from protocol 49.
    expect(toolGroupsOf({ daemon: 48, client: 49 } as never)).not.toContain("image_gen");
    expect(toolGroupsOf({ daemon: 49, client: 49 } as never)).toContain("image_gen");
    expect(ru.t("toolGroups.names.image_gen")).toBe("Картинки");
  });
});
