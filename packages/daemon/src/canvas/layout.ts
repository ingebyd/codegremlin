// Placing nodes on a canvas (CNV-169), for the agent's tools (CNV-171): the model never counts coordinates. A layered
// layout of the nodes and their edges (dagre, MIT: elkjs, the plan's first pick, keeps Bun's event loop alive once it
// is imported, so a daemon or a test using it would never exit), and a free spot for a new node.
import dagre from "@dagrejs/dagre";
import { CANVAS_LIMITS, CanvasFormatError, type CanvasDoc, type CanvasNode } from "./format.ts";

/** Space between nodes of one rank and between ranks, canvas px. */
export const LAYOUT_GAP = { node: 80, rank: 140 } as const;
/** Space left between existing content and a new node, canvas px. */
export const FREE_SPOT_GAP = 120;

export interface CanvasLayoutOptions {
  /** `LR` (a flow of screens, left to right, the default) or `TB` (a diagram, top to bottom). */
  direction?: "LR" | "TB";
  /** Only these nodes move (the default: every node but a `group` block, which frames others by hand). */
  ids?: readonly string[];
}

const movable = (n: CanvasNode) => !(n.kind === "block" && n.shape === "group");

/**
 * The canvas with the chosen nodes laid out by their edges (a new object). The laid out nodes keep the top-left
 * corner of the box they took before, so the layout does not jump across the canvas; the others stay where they are.
 */
export function layoutCanvas(doc: CanvasDoc, opts: CanvasLayoutOptions = {}): CanvasDoc {
  const pick = opts.ids ? new Set(opts.ids) : null;
  const chosen = doc.nodes.filter((n) => (pick ? pick.has(n.id) : movable(n)));
  if (chosen.length === 0) return { ...doc, nodes: doc.nodes.map((n) => ({ ...n })), edges: doc.edges.map((e) => ({ ...e })) };
  const g = new dagre.graphlib.Graph({ multigraph: true });
  g.setGraph({ rankdir: opts.direction ?? "LR", nodesep: LAYOUT_GAP.node, ranksep: LAYOUT_GAP.rank, edgesep: 20 });
  g.setDefaultEdgeLabel(() => ({}));
  const ids = new Set(chosen.map((n) => n.id));
  for (const n of chosen) g.setNode(n.id, { width: n.w, height: n.h });
  for (const e of doc.edges) if (ids.has(e.from) && ids.has(e.to)) g.setEdge(e.from, e.to, {}, e.id);
  dagre.layout(g);
  const before = bounds(chosen);
  const placed = new Map<string, { x: number; y: number }>();
  for (const n of chosen) {
    const p = g.node(n.id) as { x: number; y: number };
    placed.set(n.id, { x: p.x - n.w / 2, y: p.y - n.h / 2 });
  }
  const after = bounds(chosen.map((n) => ({ ...n, ...placed.get(n.id)! })));
  // From where the nodes were, kept within the format's coordinates (a layout near the edge moves in).
  const dx = into(before.x, after.w);
  const dy = into(before.y, after.h);
  const shiftX = dx - after.x;
  const shiftY = dy - after.y;
  return {
    ...doc,
    nodes: doc.nodes.map((n) => {
      const p = placed.get(n.id);
      return p ? { ...n, x: Math.round(p.x + shiftX), y: Math.round(p.y + shiftY) } : { ...n };
    }),
    edges: doc.edges.map((e) => ({ ...e })),
  };
}

/**
 * Where a laid out box of size `size` starts: at `from`, moved in so its nodes' corners stay within the format's
 * coordinates; a layout larger than the whole range is refused (`canvas_invalid` `size`).
 */
function into(from: number, size: number): number {
  const lim = CANVAS_LIMITS.coordinate;
  if (size > 2 * lim) throw new CanvasFormatError("size");
  return Math.min(Math.max(from, -lim), lim - size);
}

/** The box around `nodes` (none: a zero box at the origin). */
export function bounds(nodes: readonly Pick<CanvasNode, "x" | "y" | "w" | "h">[]): { x: number; y: number; w: number; h: number } {
  if (nodes.length === 0) return { x: 0, y: 0, w: 0, h: 0 };
  const x = Math.min(...nodes.map((n) => n.x));
  const y = Math.min(...nodes.map((n) => n.y));
  const r = Math.max(...nodes.map((n) => n.x + n.w));
  const b = Math.max(...nodes.map((n) => n.y + n.h));
  return { x, y, w: r - x, h: b - y };
}

/**
 * Where a new node `w` x `h` goes: the origin on an empty canvas, else to the right of everything, aligned with the
 * top of the content (a new screen of a flow lands next to the last one).
 */
export function freeSpot(doc: CanvasDoc, w: number, h: number): { x: number; y: number } {
  if (doc.nodes.length === 0) return { x: 0, y: 0 };
  const box = bounds(doc.nodes);
  const spot = { x: box.x + box.w + FREE_SPOT_GAP, y: box.y };
  // Nothing there by construction; checked anyway so the rule stays true if the rule above changes.
  const hits = (x: number, y: number) => doc.nodes.some((n) => x < n.x + n.w && x + w > n.x && y < n.y + n.h && y + h > n.y);
  while (hits(spot.x, spot.y)) spot.x += FREE_SPOT_GAP;
  return spot;
}
