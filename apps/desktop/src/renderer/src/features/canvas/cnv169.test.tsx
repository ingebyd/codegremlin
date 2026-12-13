// CNV-169: «Холст» of the right panel. The model (the canvas as React Flow nodes and edges, local edits, the live
// frames rule), the canvas itself (frames as snapshots or live sandboxed iframes, blocks, labelled edges, entering a
// frame with a double click and leaving it with Esc or the page's Esc, editing labels, deleting, adding a block, each
// edit sent as the daemon's operations) and the tab connected to the daemon (the picker, the empty state, saving,
// taking the agent's changes); ru and en. Dragging and resizing need a real layout: the live run covers them.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { I18nextProvider } from "react-i18next";
import { DaemonProvider } from "@code-gremlin/client/react";
import { CommandError, type CanvasDoc, type CanvasOp, type ServerMessage } from "@code-gremlin/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { FakeDaemon, settle } from "@/features/composer/fakeDaemon.test-util";
import { usePanelStore } from "@/features/right-panel/panelStore";
import { createI18n } from "@/i18n";
import type { AgentApi, HtmlPreviewApi } from "../../../../shared/api";
import { BRIDGE_NS } from "../../../../shared/commentBridge";
import { PREVIEW_SANDBOX } from "@/features/html-preview/HtmlPreviewTab";
import { CanvasView } from "./CanvasView";
import { readLive, resetLiveReads } from "@/features/html-preview/liveReads";
import { CanvasTab, canvasErrorText, newCanvasName } from "./CanvasTab";
import { CanvasHeaderSlot, useCanvasHeader } from "./headerToolbar";
import { MAX_LIVE_FRAMES, applyLocal, liveFrames, moveOps, newId, toFlowEdges, toFlowNodes } from "./model";

const ru = createI18n("ru");
const en = createI18n("en");
const wrap = (node: ReactNode, lng = ru) => <I18nextProvider i18n={lng}>{node}</I18nextProvider>;
/** The right panel's header slot (POLISH-231) above the tab, as connected.tsx puts them: the toolbar goes in the slot. */
const withHeader = (node: ReactNode, sessionId = "s1") => (
  <>
    <div data-test-header="">
      <CanvasHeaderSlot sessionId={sessionId} />
    </div>
    {node}
  </>
);
const header = () => document.querySelector<HTMLElement>("[data-test-header] [data-canvas-toolbar]")!;

const frame = (id: string, file: string, x = 0, y = 0, label?: string) => ({ id, kind: "frame" as const, file, x, y, w: 390, h: 844, ...(label ? { label } : {}) });
const box = (id: string, x = 0, y = 0, label?: string) => ({ id, kind: "block" as const, shape: "box" as const, x, y, w: 200, h: 80, ...(label ? { label } : {}) });
const DOC: CanvasDoc = {
  version: 1,
  nodes: [frame("home", "site/home.html", 0, 0, "Главная"), frame("cart", "site/cart.html", 600, 0), box("start", 0, 1000, "Старт"), { id: "g", kind: "block", shape: "group", x: -50, y: -50, w: 1200, h: 1000, label: "Флоу" }],
  edges: [{ id: "e1", from: "home", to: "cart", label: "Купить" }],
};

// React Flow measures with ResizeObserver and DOMMatrix, which jsdom lacks.
class FakeResizeObserver {
  constructor(private readonly cb: (entries: { target: Element }[], o: unknown) => void) {}
  observe(target: Element) {
    this.cb([{ target }], this);
  }
  unobserve() {}
  disconnect() {}
}
class FakeDOMMatrix {
  m22: number;
  constructor(transform?: string) {
    const scale = transform?.match(/scale\(([\d.]+)\)/)?.[1];
    this.m22 = scale !== undefined ? Number(scale) : 1;
  }
}

function fakeApi(): HtmlPreviewApi & { snapshot: ReturnType<typeof vi.fn>; cancelSnapshot: ReturnType<typeof vi.fn> } {
  return {
    stat: vi.fn(async (_s: string, p: string) => ({ ok: true as const, path: `/p/${p}`, size: 10, mtimeMs: 1 })),
    read: vi.fn(async (_s: string, p: string) => ({ ok: true as const, path: `/p/${p}`, size: 10, mtimeMs: 1, url: `gremlin-preview://${p.replace(/\W/g, "")}/` })),
    openInBrowser: vi.fn(async () => true),
    reveal: vi.fn(async () => true),
    export: vi.fn(async () => ({ ok: false as const, code: "canceled" as const })),
    snapshot: vi.fn(async (_s: string, p: string, w: number, h: number) => ({ ok: true as const, path: `/p/${p}`, size: 10, mtimeMs: 1, width: w, height: h, dataUrl: `data:image/png;base64,${p}` })),
    cancelSnapshot: vi.fn((_id: string) => undefined),
  };
}

let api: ReturnType<typeof fakeApi>;
beforeEach(() => {
  vi.stubGlobal("ResizeObserver", FakeResizeObserver);
  vi.stubGlobal("DOMMatrixReadOnly", FakeDOMMatrix);
  // React Flow reads the nodes' sizes from offsetWidth/offsetHeight: the style's, as in its testing guide.
  Object.defineProperties(HTMLElement.prototype, {
    offsetHeight: { configurable: true, get(this: HTMLElement) { return parseFloat(this.style.height) || 1; } },
    offsetWidth: { configurable: true, get(this: HTMLElement) { return parseFloat(this.style.width) || 1; } },
  });
  api = fakeApi();
  resetLiveReads();
  window.agent = { htmlPreview: api, prefs: { load: async () => ({}), save: () => {} } } as unknown as AgentApi;
  usePanelStore.setState({ open: true, tab: "canvas", width: undefined, collapsed: [], preview: null, canvas: null });
  useCanvasHeader.setState({ slot: null });
});
afterEach(() => {
  cleanup();
  delete (HTMLElement.prototype as { offsetHeight?: number }).offsetHeight;
  delete (HTMLElement.prototype as { offsetWidth?: number }).offsetWidth;
  vi.unstubAllGlobals();
  delete window.agent;
});

describe("model", () => {
  test("nodes: frames carry live and entered, an entered frame takes the mouse, groups behind; edges with labels", () => {
    const nodes = toFlowNodes(DOC, { live: new Set(["cart"]), entered: "home", selected: new Set(["start"]) });
    expect(nodes.map((n) => [n.id, n.type, n.width, n.height])).toEqual([
      ["home", "frame", 390, 844],
      ["cart", "frame", 390, 844],
      ["start", "block", 200, 80],
      ["g", "block", 1200, 1000],
    ]);
    expect(nodes[0]).toMatchObject({ data: { kind: "frame", file: "site/home.html", label: "Главная", live: true, entered: true }, className: "nodrag nopan nowheel" });
    expect(nodes[1]).toMatchObject({ data: { live: true, entered: false } });
    expect(nodes[1]!.className).toBeUndefined();
    expect(nodes[2]).toMatchObject({ selected: true, data: { kind: "block", shape: "box", label: "Старт" } });
    expect(nodes[3]!.zIndex).toBe(-1);
    expect(toFlowEdges(DOC, new Set())).toEqual([{ id: "e1", source: "home", target: "cart", type: "labeled", label: "Купить", selected: false }]);
  });

  test("local edits follow the daemon's rules", () => {
    const ops: CanvasOp[] = [
      { op: "update", id: "start", x: 5, label: "Начало" },
      { op: "update", id: "e1", label: null },
      { op: "add", node: box("b2", 10, 10) },
      { op: "connect", edge: { id: "e2", from: "start", to: "b2" } },
      { op: "connect", edge: { id: "e3", from: "start", to: "gone" } },
      { op: "remove", ids: ["cart"] },
    ];
    const next = applyLocal(DOC, ops);
    expect(next.nodes.map((n) => n.id)).toEqual(["home", "start", "g", "b2"]);
    expect(next.nodes[1]).toMatchObject({ x: 5, label: "Начало" });
    expect(next.edges).toEqual([{ id: "e2", from: "start", to: "b2" }]);
    expect(DOC.nodes).toHaveLength(4);
    expect(moveOps(DOC, [{ id: "start", position: { x: 10.4, y: 1000 } }, { id: "home", position: { x: 0, y: 0 } }])).toEqual([{ op: "update", id: "start", x: 10, y: 1000 }]);
    let n = 0;
    expect(newId(DOC, "edge", () => (n++ === 0 ? "e1e1e1e1-x" : "abcdef12-x"))).toBe("edge-e1e1e1e1");
    expect(newCanvasName([])).toBe("canvas.canvas.json");
    expect(newCanvasName(["canvas.canvas.json", "canvas-2.canvas.json"])).toBe("canvas-3.canvas.json");
  });

  test("live frames: the entered one, the selected ones, those large on screen, at most three; others are snapshots", () => {
    const many: CanvasDoc = { version: 1, nodes: Array.from({ length: 6 }, (_, i) => frame(`f${i}`, `p${i}.html`, i * 500)), edges: [] };
    // Zoomed out: nothing large, only the entered and the selected.
    const far = { x: 0, y: 0, zoom: 0.1, width: 800, height: 600 };
    expect([...liveFrames(many, far, null, new Set())]).toEqual([]);
    expect([...liveFrames(many, far, "f3", new Set(["f1"]))]).toEqual(["f3", "f1"]);
    // Close: the frame filling the pane is live; one off screen is not.
    const close = { x: 0, y: 0, zoom: 1, width: 800, height: 600 };
    expect([...liveFrames(many, close, null, new Set())]).toEqual(["f0", "f1"]);
    expect([...liveFrames(many, { ...close, x: -10_000 }, null, new Set())]).toEqual([]);
    expect(liveFrames(many, close, "f5", new Set(["f4", "f3", "f2"])).size).toBe(MAX_LIVE_FRAMES);
    expect([...liveFrames(many, null, null, new Set(["f2"]))]).toEqual(["f2"]);
  });

  test("error texts", () => {
    const t = ru.t.bind(ru);
    expect(canvasErrorText(t, new CommandError("canvas.read", { code: "canvas_path", params: { reason: "outside" } }))).toBe("Файл холста вне папки сессии");
    expect(canvasErrorText(t, new CommandError("canvas.read", { code: "canvas_version", params: { version: "2" } }))).toContain("формат 2");
    expect(canvasErrorText(t, new CommandError("canvas.read", { code: "unsupported_by_daemon" }))).toContain("Демон устарел");
    expect(canvasErrorText(en.t.bind(en), new CommandError("canvas.update", { code: "canvas_invalid", params: { reason: "size" } }))).toBe("The canvas file is damaged or the edit is wrong (size)");
  });
});

async function view(doc: CanvasDoc = DOC, lng = ru) {
  const onOps = vi.fn<(ops: CanvasOp[]) => void>();
  const r = render(wrap(withHeader(<CanvasView sessionId="s1" path="flow.canvas.json" doc={doc} versions={{}} onOps={onOps} />), lng));
  await settle();
  return { onOps, rerender: (d: CanvasDoc) => r.rerender(wrap(withHeader(<CanvasView sessionId="s1" path="flow.canvas.json" doc={d} versions={{}} onOps={onOps} />), lng)) };
}

const frameEl = (id: string) => document.querySelector<HTMLElement>(`[data-canvas-frame="${id}"]`)!;
const nodeEl = (id: string) => document.querySelector<HTMLElement>(`.react-flow__node[data-id="${id}"]`)!;

describe("canvas", () => {
  test("frames, blocks and labelled edges; frames show snapshots, not iframes, until worked with", async () => {
    await view();
    expect(frameEl("home")).not.toBeNull();
    expect(frameEl("cart")).not.toBeNull();
    expect(document.querySelector('[data-canvas-block="start"]')!.textContent).toBe("Старт");
    expect(document.querySelector('[data-canvas-block="g"]')!.getAttribute("data-shape")).toBe("group");
    expect(screen.getByText("Главная")).toBeTruthy();
    // A frame without a label is named by its file.
    expect(screen.getByText("cart.html")).toBeTruthy();
    expect(document.querySelector('[data-edge-label="e1"]')!.textContent).toBe("Купить");
    expect(document.querySelectorAll("iframe")).toHaveLength(0);
    const shots = [...document.querySelectorAll<HTMLImageElement>("[data-frame-snapshot]")];
    expect(shots.map((i) => i.getAttribute("src"))).toEqual(["data:image/png;base64,site/home.html", "data:image/png;base64,site/cart.html"]);
    expect(api.snapshot).toHaveBeenCalledWith("s1", "site/home.html", 390, 844, expect.any(String));
    expect(api.read).not.toHaveBeenCalled();
    // The canvas's tools, named.
    for (const name of ["Приблизить", "Отдалить", "Вписать всё", "Добавить блок: Блок", "Добавить блок: Условие", "Добавить блок: Группа", "Добавить блок: Заметка"]) expect(screen.getByRole("button", { name })).toBeTruthy();
    expect(document.querySelector(".react-flow__minimap")).not.toBeNull();
  });

  test("a double click enters a frame: a live sandboxed iframe that gets the mouse; Esc leaves, so does the page's Esc", async () => {
    await view();
    await act(async () => fireEvent.doubleClick(nodeEl("home")));
    await settle();
    const iframe = frameEl("home").querySelector("iframe")!;
    expect(iframe).not.toBeNull();
    expect(iframe.getAttribute("sandbox")).toBe(PREVIEW_SANDBOX);
    expect(iframe.getAttribute("src")).toBe("gremlin-preview://sitehomehtml/");
    expect(iframe.style.pointerEvents).toBe("auto");
    expect(frameEl("home").hasAttribute("data-entered")).toBe(true);
    expect(nodeEl("home").classList.contains("nodrag")).toBe(true);
    expect(frameEl("home").querySelector("[data-frame-shield]")).toBeNull();
    expect(api.read).toHaveBeenCalledWith("s1", "site/home.html");
    // The other frame stays a snapshot.
    expect(frameEl("cart").querySelector("iframe")).toBeNull();
    await act(async () => fireEvent.keyDown(window, { key: "Escape" }));
    await settle();
    expect(frameEl("home").hasAttribute("data-entered")).toBe(false);
    expect(frameEl("home").querySelector("[data-frame-shield]")).not.toBeNull();
    // Again, and the page's own Esc (the bridge's `exit`, from that frame only) leaves too.
    await act(async () => fireEvent.doubleClick(nodeEl("home")));
    await settle();
    const win = frameEl("home").querySelector("iframe")!.contentWindow!;
    await act(async () => window.dispatchEvent(new MessageEvent("message", { data: { ns: BRIDGE_NS, type: "exit" }, source: window })));
    expect(frameEl("home").hasAttribute("data-entered")).toBe(true);
    await act(async () => window.dispatchEvent(new MessageEvent("message", { data: { ns: BRIDGE_NS, type: "exit" }, source: win })));
    await settle();
    expect(frameEl("home").hasAttribute("data-entered")).toBe(false);
    // «Выйти из фрейма» leaves too.
    await act(async () => fireEvent.doubleClick(nodeEl("home")));
    await settle();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Выйти из фрейма (Esc)" })));
    await settle();
    expect(frameEl("home").hasAttribute("data-entered")).toBe(false);
  });

  test("a block's label: a double click edits it, Enter saves it as an operation, Esc cancels", async () => {
    const { onOps } = await view();
    await act(async () => fireEvent.doubleClick(nodeEl("start")));
    const input = screen.getByRole("textbox", { name: "Подпись" }) as HTMLInputElement;
    expect(input.value).toBe("Старт");
    fireEvent.change(input, { target: { value: "Начало" } });
    await act(async () => fireEvent.keyDown(input, { key: "Enter" }));
    expect(onOps).toHaveBeenCalledWith([{ op: "update", id: "start", label: "Начало" }]);
    await act(async () => fireEvent.doubleClick(nodeEl("start")));
    const again = screen.getByRole("textbox", { name: "Подпись" });
    fireEvent.change(again, { target: { value: "x" } });
    await act(async () => fireEvent.keyDown(again, { key: "Escape" }));
    expect(onOps).toHaveBeenCalledTimes(1);
    // A frame's name and an edge's label too.
    await act(async () => fireEvent.doubleClick(screen.getByText("Главная")));
    const title = screen.getByRole("textbox", { name: "Подпись" });
    fireEvent.change(title, { target: { value: "" } });
    await act(async () => fireEvent.keyDown(title, { key: "Enter" }));
    expect(onOps).toHaveBeenLastCalledWith([{ op: "update", id: "home", label: null }]);
    await act(async () => fireEvent.doubleClick(document.querySelector('[data-edge-label="e1"]')!));
    const edge = screen.getByRole("textbox", { name: "Подпись" });
    fireEvent.change(edge, { target: { value: "Оплатить" } });
    await act(async () => fireEvent.blur(edge));
    expect(onOps).toHaveBeenLastCalledWith([{ op: "update", id: "e1", label: "Оплатить" }]);
  });

  test("a selected node is deleted with Backspace; a selected frame goes live; adding a block", async () => {
    const { onOps } = await view();
    await act(async () => fireEvent.pointerDown(nodeEl("cart")));
    await act(async () => fireEvent.click(nodeEl("cart")));
    await settle();
    expect(frameEl("cart").querySelector("iframe")).not.toBeNull();
    expect(frameEl("cart").querySelector("iframe")!.style.pointerEvents).toBe("none");
    // A press outside the canvas (the chat): Backspace there deletes nothing (codex round 2).
    const outside = document.createElement("button");
    document.body.appendChild(outside);
    await act(async () => fireEvent.pointerDown(outside));
    await act(async () => fireEvent.keyDown(document.body, { key: "Backspace" }));
    await settle();
    expect(onOps).not.toHaveBeenCalled();
    outside.remove();
    await act(async () => fireEvent.pointerDown(nodeEl("cart")));
    await act(async () => fireEvent.keyDown(document.body, { key: "Backspace" }));
    await settle();
    expect(onOps).toHaveBeenCalledWith([{ op: "remove", ids: ["cart", "e1"] }]);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Добавить блок: Заметка" })));
    const add = onOps.mock.calls.at(-1)![0][0] as Extract<CanvasOp, { op: "add" }>;
    expect(add.node).toMatchObject({ kind: "block", shape: "note", w: 220, h: 140 });
    expect(add.node.id).toMatch(/^block-/);
  });

  test("a frame no longer live drops its iframe at once, before its PNG comes (codex round 1)", async () => {
    await view();
    await act(async () => fireEvent.click(nodeEl("cart")));
    await settle();
    expect(frameEl("cart").querySelector("iframe")).not.toBeNull();
    api.snapshot.mockImplementation(() => new Promise(() => undefined));
    await act(async () => fireEvent.click(document.querySelector(".react-flow__pane")!));
    await settle();
    expect(frameEl("cart").querySelector("iframe")).toBeNull();
  });

  test("two frames of one page share its live read (main keeps one URL per page) (codex round 2)", async () => {
    window.agent!.htmlPreview = api;
    const [a, b] = await Promise.all([readLive("s1", "p.html", "1"), readLive("s1", "p.html", "1")]);
    expect(a).toEqual(b);
    expect(api.read).toHaveBeenCalledTimes(1);
    await readLive("s1", "p.html", "2");
    expect(api.read).toHaveBeenCalledTimes(2);
  });

  test("a read is shared while under way, never kept for a frame going live later (REL-195)", async () => {
    await Promise.all([readLive("s1", "p.html", "1"), readLive("s1", "p.html", "1")]);
    expect(api.read).toHaveBeenCalledTimes(1);
    await readLive("s1", "p.html", "1");
    expect(api.read).toHaveBeenCalledTimes(2);
  });

  test("a closed canvas takes its snapshots still waiting out of main's queue, never the ones that came (REL-195)", async () => {
    api.snapshot.mockImplementation(() => new Promise(() => undefined));
    await view();
    const asked = api.snapshot.mock.calls.map((c) => c[4] as string);
    expect(asked.length).toBeGreaterThan(0);
    expect(new Set(asked).size).toBe(asked.length);
    expect(api.cancelSnapshot).not.toHaveBeenCalled();
    cleanup();
    expect(api.cancelSnapshot.mock.calls.map((c) => c[0]).sort()).toEqual([...asked].sort());
  });

  test("a snapshot that came is not canceled when its frame goes (REL-195)", async () => {
    await view();
    expect(api.snapshot).toHaveBeenCalled();
    cleanup();
    expect(api.cancelSnapshot).not.toHaveBeenCalled();
  });

  test("a node moved with the arrow keys is saved (codex round 1)", async () => {
    const { onOps } = await view();
    await act(async () => fireEvent.click(nodeEl("start")));
    await act(async () => fireEvent.keyDown(nodeEl("start"), { key: "ArrowRight" }));
    await settle();
    expect(onOps).toHaveBeenLastCalledWith([{ op: "update", id: "start", x: 5, y: 1000 }]);
  });

  test("the canvas takes a new canvas (the agent's change): nodes come and go", async () => {
    const { rerender } = await view();
    await act(async () => rerender({ ...DOC, nodes: [...DOC.nodes.filter((n) => n.id !== "start"), box("new", 0, 2000, "Новый")] }));
    await settle();
    expect(document.querySelector('[data-canvas-block="start"]')).toBeNull();
    expect(document.querySelector('[data-canvas-block="new"]')!.textContent).toBe("Новый");
  });

  test("the toolbar is in the panel's header, none above the canvas; every tool works from there (POLISH-231)", async () => {
    const { onOps } = await view();
    const bar = header();
    for (const name of ["Отдалить", "Приблизить", "Вписать всё", "Добавить блок: Блок", "Добавить блок: Условие", "Добавить блок: Группа", "Добавить блок: Заметка"])
      expect(within(bar).getByRole("button", { name })).toBeTruthy();
    // Only the slot's toolbar: the canvas's pane is the view's only child (it takes the tab's whole height).
    expect(document.querySelectorAll("[data-canvas-toolbar]")).toHaveLength(1);
    const shapes = { "Блок": "box", "Условие": "decision", "Группа": "group", "Заметка": "note" } as const;
    for (const [name, shape] of Object.entries(shapes)) {
      await act(async () => fireEvent.click(within(bar).getByRole("button", { name: `Добавить блок: ${name}` })));
      expect((onOps.mock.calls.at(-1)![0][0] as Extract<CanvasOp, { op: "add" }>).node).toMatchObject({ kind: "block", shape });
    }
    const zoom = () => Number(document.querySelector<HTMLElement>(".react-flow__viewport")!.style.transform.match(/scale\(([\d.]+)\)/)![1]);
    // Each zoom button moves the canvas's zoom its way; «Вписать всё» takes a zoomed-in canvas back out (jsdom's
    // layout gives no exact fitted zoom to compare with).
    const start = zoom();
    await act(async () => fireEvent.click(within(bar).getByRole("button", { name: "Приблизить" })));
    await settle();
    const zoomed = zoom();
    expect(zoomed).toBeGreaterThan(start);
    await act(async () => fireEvent.click(within(bar).getByRole("button", { name: "Вписать всё" })));
    // React Flow fits on the next animation frame.
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    const fitted = zoom();
    expect(fitted).toBeLessThan(zoomed);
    await act(async () => fireEvent.click(within(bar).getByRole("button", { name: "Отдалить" })));
    await settle();
    expect(zoom()).toBeLessThan(fitted);
  });

  test("the wheel over a tool scrolls a toolbar that does not fit sideways (codex round 1)", async () => {
    await view();
    const bar = header();
    Object.defineProperties(bar, { scrollWidth: { configurable: true, value: 600 }, clientWidth: { configurable: true, value: 200 } });
    fireEvent.wheel(within(bar).getByRole("button", { name: "Вписать всё" }), { deltaY: 40 });
    expect(bar.scrollLeft).toBe(40);
    // A horizontal swipe is the browser's own.
    fireEvent.wheel(within(bar).getByRole("button", { name: "Отдалить" }), { deltaX: 30, deltaY: 5 });
    expect(bar.scrollLeft).toBe(40);
  });

  test("another session's slot never gets this canvas's tools (POLISH-231)", async () => {
    render(wrap(withHeader(<CanvasView sessionId="s1" path="flow.canvas.json" doc={DOC} versions={{}} onOps={() => {}} />, "s2")));
    await settle();
    expect(header().childElementCount).toBe(0);
    expect(screen.queryByRole("button", { name: "Вписать всё" })).toBeNull();
  });

  test("English", async () => {
    await view(DOC, en);
    for (const name of ["Zoom in", "Zoom out", "Fit all", "Add a block: Note"]) expect(screen.getByRole("button", { name })).toBeTruthy();
  });
});

describe("tab", () => {
  async function mount(d: FakeDaemon) {
    render(
      wrap(
        <DaemonProvider client={d.client}>
          {withHeader(<CanvasTab sessionId="s1" />)}
        </DaemonProvider>,
      ),
    );
    await settle();
  }
  const answer = async (d: FakeDaemon, msg: Record<string, unknown>) => {
    await d.push(msg as unknown as ServerMessage);
    await settle();
  };
  const last = <T extends "canvas.list" | "canvas.read" | "canvas.update">(d: FakeDaemon, t: T) => d.of(t).at(-1)!;

  test("lists, picks among several, reads; an edit goes out as operations and the answer is taken; the agent's change shows", async () => {
    const d = new FakeDaemon();
    d.client.start();
    await mount(d);
    expect(screen.getByText("Загрузка…")).toBeTruthy();
    await answer(d, { t: "canvasList", reqId: last(d, "canvas.list").reqId, id: "s1", canvases: [{ path: "a.canvas.json", mtimeMs: 1 }, { path: "site/flow.canvas.json", mtimeMs: 2 }] });
    expect(last(d, "canvas.read")).toMatchObject({ id: "s1", path: "a.canvas.json" });
    // Loading the canvas: the picker and «Обновить» already, in the header (POLISH-231), none in the tab.
    const picker = within(header()).getByRole("combobox", { name: "Файл холста" }) as HTMLSelectElement;
    expect(within(header()).getByRole("button", { name: "Обновить" })).toBeTruthy();
    expect(document.querySelector("[data-canvas-tab] [data-canvas-toolbar]")).toBeNull();
    expect([...picker.options].map((o) => o.value)).toEqual(["a.canvas.json", "site/flow.canvas.json"]);
    await act(async () => fireEvent.change(picker, { target: { value: "site/flow.canvas.json" } }));
    await settle();
    expect(last(d, "canvas.read").path).toBe("site/flow.canvas.json");
    await answer(d, { t: "canvas", reqId: last(d, "canvas.read").reqId, id: "s1", path: "site/flow.canvas.json", rev: "r1", doc: DOC });
    expect(document.querySelector('[data-canvas-block="start"]')!.textContent).toBe("Старт");
    // The canvas open: its whole toolbar in the header, none in the tab (POLISH-231).
    expect(within(header()).getByRole("combobox", { name: "Файл холста" })).toBeTruthy();
    expect(within(header()).getByRole("button", { name: "Вписать всё" })).toBeTruthy();
    expect(document.querySelector("[data-canvas-tab] [data-canvas-toolbar]")).toBeNull();
    await act(async () => fireEvent.doubleClick(nodeEl("start")));
    const input = screen.getByRole("textbox", { name: "Подпись" });
    fireEvent.change(input, { target: { value: "Начало" } });
    await act(async () => fireEvent.keyDown(input, { key: "Enter" }));
    await settle();
    expect(last(d, "canvas.update")).toMatchObject({ id: "s1", path: "site/flow.canvas.json", ops: [{ op: "update", id: "start", label: "Начало" }] });
    expect(document.querySelector('[data-canvas-block="start"]')!.textContent).toBe("Начало");
    const saved = applyLocal(DOC, [{ op: "update", id: "start", label: "Начало" }]);
    await answer(d, { t: "canvas", reqId: last(d, "canvas.update").reqId, id: "s1", path: "site/flow.canvas.json", rev: "r2", doc: saved });
    // The agent adds a block: every window gets the canvas.
    await answer(d, { t: "canvasChanged", id: "s1", path: "site/flow.canvas.json", rev: "r3", doc: { ...saved, nodes: [...saved.nodes, box("agent", 0, 3000, "От агента")] } });
    expect(document.querySelector('[data-canvas-block="agent"]')!.textContent).toBe("От агента");
    // Another canvas's change is not this one's.
    await answer(d, { t: "canvasChanged", id: "s1", path: "a.canvas.json", rev: "x", doc: { version: 1, nodes: [], edges: [] } });
    expect(document.querySelector('[data-canvas-block="agent"]')).not.toBeNull();
    // A late answer for the canvas picked away from is dropped (codex round 1): the first read of a.canvas.json.
    await answer(d, { t: "canvas", reqId: d.of("canvas.read")[0]!.reqId, id: "s1", path: "a.canvas.json", rev: "old", doc: { version: 1, nodes: [box("stale")], edges: [] } });
    expect(document.querySelector('[data-canvas-block="stale"]')).toBeNull();
    expect(document.querySelector('[data-canvas-block="agent"]')).not.toBeNull();
    // A read asked before the agent's change, answered after it, is older than what is shown (codex round 2).
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Обновить" })));
    await settle();
    const slow = last(d, "canvas.read").reqId;
    await answer(d, { t: "canvasChanged", id: "s1", path: "site/flow.canvas.json", rev: "r4", doc: { ...saved, nodes: [...saved.nodes, box("agent", 0, 3000, "От агента"), box("more", 0, 3200, "Ещё")] } });
    await answer(d, { t: "canvas", reqId: slow, id: "s1", path: "site/flow.canvas.json", rev: "r2", doc: saved });
    expect(document.querySelector('[data-canvas-block="more"]')).not.toBeNull();
    // A canvas the picker does not know (the agent made it): the list again.
    const lists = d.of("canvas.list").length;
    await answer(d, { t: "canvasChanged", id: "s1", path: "new.canvas.json", rev: "n", doc: { version: 1, nodes: [], edges: [] } });
    expect(d.of("canvas.list").length).toBe(lists + 1);
    // The open canvas deleted outside the app: the list without it opens the other (codex round 2).
    await answer(d, { t: "canvasList", reqId: last(d, "canvas.list").reqId, id: "s1", canvases: [{ path: "a.canvas.json", mtimeMs: 1 }] });
    expect(last(d, "canvas.read").path).toBe("a.canvas.json");
    expect(screen.queryByRole("combobox")).toBeNull();
    d.client.stop();
  });

  test("a failed save says why and reads the canvas again", async () => {
    const d = new FakeDaemon();
    d.client.start();
    await mount(d);
    await answer(d, { t: "canvasList", reqId: last(d, "canvas.list").reqId, id: "s1", canvases: [{ path: "a.canvas.json", mtimeMs: 1 }] });
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(screen.getByText("a.canvas.json")).toBeTruthy();
    await answer(d, { t: "canvas", reqId: last(d, "canvas.read").reqId, id: "s1", path: "a.canvas.json", rev: "r1", doc: DOC });
    const reads = d.of("canvas.read").length;
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Добавить блок: Блок" })));
    await settle();
    await answer(d, { t: "error", reqId: last(d, "canvas.update").reqId, code: "canvas_failed" });
    expect(screen.getByRole("alert").textContent).toBe("Правка не сохранилась: Не удалось записать файл холста");
    expect(d.of("canvas.read").length).toBe(reads + 1);
    // The file as it is (the same version as before the edit) replaces the edit shown (codex round 1).
    expect(document.querySelectorAll("[data-canvas-block]")).toHaveLength(3);
    await answer(d, { t: "canvas", reqId: last(d, "canvas.read").reqId, id: "s1", path: "a.canvas.json", rev: "r1", doc: DOC });
    expect(document.querySelectorAll("[data-canvas-block]")).toHaveLength(2);
    // The file broken outside the app: the error, not an editable old canvas; the file name stays.
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Обновить" })));
    await settle();
    await answer(d, { t: "error", reqId: last(d, "canvas.read").reqId, code: "canvas_invalid", params: { reason: "json" } });
    expect(document.querySelector("[data-canvas-block]")).toBeNull();
    expect(screen.getAllByRole("alert").map((a) => a.textContent)).toContain("Файл холста повреждён или правка неверна (json)");
    // The error: the file name and «Обновить» in the header (POLISH-231), not the canvas's tools.
    expect(within(header()).getByText("a.canvas.json")).toBeTruthy();
    expect(within(header()).getByRole("button", { name: "Обновить" })).toBeTruthy();
    expect(within(header()).queryByRole("button", { name: "Вписать всё" })).toBeNull();
    expect(document.querySelector("[data-canvas-tab] [data-canvas-toolbar]")).toBeNull();
    // The list's answer (the file is there) does not make the broken canvas readable (codex round 2).
    await answer(d, { t: "canvasList", reqId: last(d, "canvas.list").reqId, id: "s1", canvases: [{ path: "a.canvas.json", mtimeMs: 2 }] });
    expect(screen.getAllByRole("alert").map((a) => a.textContent)).toContain("Файл холста повреждён или правка неверна (json)");
    expect(document.querySelector("[data-canvas-block]")).toBeNull();
    d.client.stop();
  });

  test("no canvas yet: the empty state makes one", async () => {
    const d = new FakeDaemon();
    d.client.start();
    await mount(d);
    await answer(d, { t: "canvasList", reqId: last(d, "canvas.list").reqId, id: "s1", canvases: [] });
    expect(screen.getByText(/В папке сессии нет холстов/)).toBeTruthy();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Новый холст" })));
    await settle();
    expect(last(d, "canvas.update")).toMatchObject({ id: "s1", path: "canvas.canvas.json", ops: [], create: true });
    await answer(d, { t: "canvas", reqId: last(d, "canvas.update").reqId, id: "s1", path: "canvas.canvas.json", rev: "r1", doc: { version: 1, nodes: [], edges: [] } });
    expect(usePanelStore.getState().canvas).toEqual({ sessionId: "s1", path: "canvas.canvas.json" });
    await answer(d, { t: "canvasList", reqId: last(d, "canvas.list").reqId, id: "s1", canvases: [{ path: "canvas.canvas.json", mtimeMs: 1 }] });
    expect(last(d, "canvas.read").path).toBe("canvas.canvas.json");
    d.client.stop();
  });

  test("an older daemon: the tab says so", async () => {
    const d = new FakeDaemon({ protocolVersion: 37 });
    d.client.start();
    await mount(d);
    expect(screen.getByRole("alert").textContent).toBe("Демон устарел и не знает холстов: обновите его");
    d.client.stop();
  });
});
