// «Холст» (CNV-169): the canvas file as React Flow nodes and edges, the user's edits as the daemon's operations, and
// the performance rule for frames: a live iframe only for the frame the user works with (entered, selected) or one
// large on screen; the others show a PNG snapshot. Pure functions, no React.
import type { CanvasDoc, CanvasNode, CanvasOp } from "@code-gremlin/client";

/** Frames live at once at most (the entered one always counts). */
export const MAX_LIVE_FRAMES = 3;
/** A frame is «large on screen» when it takes at least this share of the pane's width or height. */
export const LIVE_SHARE = 0.4;
/** A frame smaller than this on screen (CSS pixels, both sides) stays a snapshot: too small to work with. */
export const LIVE_MIN_PX = 120;
/** How often the canvas checks its frames' files for changes, ms. */
export const FRAME_POLL_MS = 2000;
/** How often the canvas checks the canvas file itself (an edit outside the app), ms. */
export const CANVAS_POLL_MS = 3000;

/** The size of a new block of each shape, as the daemon's `BLOCK_SIZES`. */
export const BLOCK_SIZES = {
  box: { w: 200, h: 80 },
  decision: { w: 160, h: 120 },
  group: { w: 480, h: 320 },
  note: { w: 220, h: 140 },
} as const;
export type BlockShape = keyof typeof BLOCK_SIZES;
export const BLOCK_SHAPES = Object.keys(BLOCK_SIZES) as BlockShape[];

/** The data of a frame node. */
export interface FrameData extends Record<string, unknown> {
  kind: "frame";
  file: string;
  label?: string;
  /** Shows the page itself (an iframe); else its snapshot. */
  live: boolean;
  /** The user entered it (double click): the page gets the mouse. */
  entered: boolean;
}

/** The data of a block node. */
export interface BlockData extends Record<string, unknown> {
  kind: "block";
  shape: BlockShape;
  label?: string;
}

export type CanvasNodeData = FrameData | BlockData;

/** A node as React Flow takes it (the fields we use). */
export interface FlowNode {
  id: string;
  type: "frame" | "block";
  position: { x: number; y: number };
  width: number;
  height: number;
  data: CanvasNodeData;
  selected?: boolean;
  zIndex?: number;
  className?: string;
}

export interface FlowEdge {
  id: string;
  source: string;
  target: string;
  type: "labeled";
  label?: string;
  selected?: boolean;
}

/**
 * The canvas as React Flow nodes: groups behind everything, frames carry whether they are live and entered. An entered
 * frame cannot be dragged, panned or zoomed over (`nodrag nopan nowheel`): the mouse belongs to its page.
 */
export function toFlowNodes(doc: CanvasDoc, opts: { live: ReadonlySet<string>; entered: string | null; selected: ReadonlySet<string> }): FlowNode[] {
  return doc.nodes.map((n): FlowNode => {
    const base = { id: n.id, position: { x: n.x, y: n.y }, width: n.w, height: n.h, selected: opts.selected.has(n.id) };
    if (n.kind === "frame") {
      const entered = opts.entered === n.id;
      return {
        ...base,
        type: "frame",
        data: { kind: "frame", file: n.file, ...(n.label !== undefined ? { label: n.label } : {}), live: entered || opts.live.has(n.id), entered },
        ...(entered ? { className: "nodrag nopan nowheel" } : {}),
      };
    }
    return {
      ...base,
      type: "block",
      data: { kind: "block", shape: n.shape, ...(n.label !== undefined ? { label: n.label } : {}) },
      ...(n.shape === "group" ? { zIndex: -1 } : {}),
    };
  });
}

export function toFlowEdges(doc: CanvasDoc, selected: ReadonlySet<string>): FlowEdge[] {
  return doc.edges.map((e) => ({ id: e.id, source: e.from, target: e.to, type: "labeled", ...(e.label !== undefined ? { label: e.label } : {}), selected: selected.has(e.id) }));
}

/** The canvas with `ops` applied locally (as the daemon would), so the screen follows the user before the answer. */
export function applyLocal(doc: CanvasDoc, ops: readonly CanvasOp[]): CanvasDoc {
  let nodes = doc.nodes.slice();
  let edges = doc.edges.slice();
  for (const op of ops) {
    if (op.op === "update") {
      nodes = nodes.map((n) => {
        if (n.id !== op.id) return n;
        const next = { ...n, ...(op.x !== undefined ? { x: op.x } : {}), ...(op.y !== undefined ? { y: op.y } : {}), ...(op.w !== undefined ? { w: op.w } : {}), ...(op.h !== undefined ? { h: op.h } : {}) } as CanvasNode;
        if (op.label !== undefined) {
          if (op.label) next.label = op.label;
          else delete next.label;
        }
        return next;
      });
      if (op.label !== undefined) {
        edges = edges.map((e) => {
          if (e.id !== op.id) return e;
          const { label: _old, ...rest } = e;
          return op.label ? { ...rest, label: op.label } : rest;
        });
      }
    } else if (op.op === "add" && op.node.id) {
      nodes.push(op.node as CanvasNode);
    } else if (op.op === "connect" && op.edge.id) {
      if (nodes.some((n) => n.id === op.edge.from) && nodes.some((n) => n.id === op.edge.to)) edges.push({ ...op.edge, id: op.edge.id });
    } else if (op.op === "remove") {
      const gone = new Set(op.ids);
      nodes = nodes.filter((n) => !gone.has(n.id));
      const left = new Set(nodes.map((n) => n.id));
      edges = edges.filter((e) => !gone.has(e.id) && left.has(e.from) && left.has(e.to));
    }
  }
  return { ...doc, nodes, edges };
}

/** A new id for a node or edge of `doc`: `<prefix>-<8 hex>`, not taken. */
export function newId(doc: CanvasDoc, prefix: string, random: () => string = () => crypto.randomUUID()): string {
  const taken = new Set([...doc.nodes.map((n) => n.id), ...doc.edges.map((e) => e.id)]);
  for (;;) {
    const id = `${prefix}-${random().replace(/-/g, "").slice(0, 8)}`;
    if (!taken.has(id)) return id;
  }
}

/** The pane's viewport: React Flow's transform (`[x, y, zoom]`) and the pane's size, px. */
export interface Viewport {
  x: number;
  y: number;
  zoom: number;
  width: number;
  height: number;
}

/**
 * The frames shown live (the performance rule): the entered one, then the selected ones, then those large on screen
 * (at least `LIVE_SHARE` of the pane's width or height, at least `LIVE_MIN_PX` on both sides, and in view), at most `MAX_LIVE_FRAMES` in all, the largest on
 * screen first. Without a measured pane only the entered and selected frames.
 */
export function liveFrames(doc: CanvasDoc, view: Viewport | null, entered: string | null, selected: ReadonlySet<string>): Set<string> {
  const frames = doc.nodes.filter((n) => n.kind === "frame");
  const out: string[] = [];
  const add = (id: string) => {
    if (out.length < MAX_LIVE_FRAMES && !out.includes(id)) out.push(id);
  };
  if (entered && frames.some((f) => f.id === entered)) add(entered);
  for (const f of frames) if (selected.has(f.id)) add(f.id);
  if (view && view.width > 0 && view.height > 0) {
    const large = frames
      .map((f) => {
        const w = f.w * view.zoom;
        const h = f.h * view.zoom;
        const x = f.x * view.zoom + view.x;
        const y = f.y * view.zoom + view.y;
        const inView = x < view.width && x + w > 0 && y < view.height && y + h > 0;
        return { id: f.id, area: w * h, big: inView && w >= LIVE_MIN_PX && h >= LIVE_MIN_PX && (w >= view.width * LIVE_SHARE || h >= view.height * LIVE_SHARE) };
      })
      .filter((f) => f.big)
      .sort((a, b) => b.area - a.area);
    for (const f of large) add(f.id);
  }
  return new Set(out);
}

/** The user's moves (a drag that ended): an `update` per node that moved. */
export function moveOps(doc: CanvasDoc, moved: readonly { id: string; position: { x: number; y: number } }[]): CanvasOp[] {
  const ops: CanvasOp[] = [];
  for (const m of moved) {
    const n = doc.nodes.find((x) => x.id === m.id);
    const x = Math.round(m.position.x);
    const y = Math.round(m.position.y);
    if (n && (n.x !== x || n.y !== y)) ops.push({ op: "update", id: m.id, x, y });
  }
  return ops;
}
