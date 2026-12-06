// The agent's tools for «Холст» (CNV-171, SPEC 6.16): the model puts frames (its HTML pages) and diagram blocks on a
// canvas file, links them, renames, resizes, removes, reads the canvas back, lays it out and shows it. It never counts
// coordinates: a new node goes to a free spot (`freeSpot`), `canvas_layout` arranges the rest (`layoutCanvas`, dagre).
//
// Every change goes through the canvas store of CNV-169 (`CanvasService.change`): the file as it is now (the user's
// latest edits included), the same schema and path rules, an atomic write and `canvasChanged` to every client, so the
// user sees the agent's edits live. The tools are the `canvas` tool group (TOOL-173); a code session's writes are asked
// about like `edit` of the canvas file, a chat's run like `design_write` (`permissions/policy.ts`).
import type { AgentTool } from "@mariozechner/pi-agent-core";
import { Type } from "typebox";
import { DaemonError } from "../errors.ts";
import { textResult, throwIfAborted } from "../tools/common.ts";
import {
  CanvasFormatError,
  BLOCK_SHAPES,
  BLOCK_SIZES,
  CANVAS_LIMITS,
  CANVAS_SUFFIX,
  checkCanvas,
  DEFAULT_CANVAS,
  FRAME_SIZES,
  parseEdge,
  parseNode,
  type BlockShape,
  type CanvasDoc,
  type CanvasNode,
} from "./format.ts";
import { freeSpot, layoutCanvas } from "./layout.ts";
import type { CanvasService } from "./service.ts";

export const CANVAS_ADD_FRAME_TOOL = "canvas_add_frame";
export const CANVAS_ADD_NODE_TOOL = "canvas_add_node";
export const CANVAS_CONNECT_TOOL = "canvas_connect";
export const CANVAS_UPDATE_TOOL = "canvas_update";
export const CANVAS_REMOVE_TOOL = "canvas_remove";
export const CANVAS_READ_TOOL = "canvas_read";
export const CANVAS_LAYOUT_TOOL = "canvas_layout";
export const CANVAS_SHOW_TOOL = "canvas_show";

/** Every tool of the `canvas` group, in the order they are given to the model. */
export const CANVAS_TOOLS: readonly string[] = [
  CANVAS_READ_TOOL,
  CANVAS_ADD_FRAME_TOOL,
  CANVAS_ADD_NODE_TOOL,
  CANVAS_CONNECT_TOOL,
  CANVAS_UPDATE_TOOL,
  CANVAS_REMOVE_TOOL,
  CANVAS_LAYOUT_TOOL,
  CANVAS_SHOW_TOOL,
];

/** The tools that write the canvas file (the others only read it or open the tab). */
export const CANVAS_WRITE_TOOLS: ReadonlySet<string> = new Set([
  CANVAS_ADD_FRAME_TOOL,
  CANVAS_ADD_NODE_TOOL,
  CANVAS_CONNECT_TOOL,
  CANVAS_UPDATE_TOOL,
  CANVAS_REMOVE_TOOL,
  CANVAS_LAYOUT_TOOL,
]);

/** What the tools need from the session manager. */
export interface CanvasToolsHost {
  readonly canvases: CanvasService;
  /** Opens «Холст» on canvas `path` (relative to the session's root) in every client of the session. */
  showCanvas(sessionId: string, path: string): void;
}

export interface CanvasToolDetails {
  /** The canvas file, relative to the session's root. */
  canvas: string;
  /** The node or edge the call made. */
  id?: string;
}

/**
 * The canvas file a call names, relative to the session's root: `canvas` trimmed, `.canvas.json` added to a bare name
 * (`flow` is `flow.canvas.json`), the default one when absent. The path rules are the store's.
 */
export function canvasArg(canvas: unknown): string {
  const name = typeof canvas === "string" ? canvas.trim() : "";
  if (!name) return DEFAULT_CANVAS;
  return /\.json$/i.test(name) ? name : `${name}${CANVAS_SUFFIX}`;
}

const canvasParam = Type.Optional(
  Type.String({ description: `Canvas file; default ${DEFAULT_CANVAS}` }),
);

/** `phone`, `tablet`, `desktop`, or `WxH` (`1440x900`): the frame's size, or an error the model reads. */
export function frameSize(size: unknown): { w: number; h: number } {
  if (size === undefined || size === null || (typeof size === "string" && size.trim() === "")) return { ...FRAME_SIZES.desktop };
  const s = typeof size === "string" ? size.trim().toLowerCase() : "";
  if (Object.hasOwn(FRAME_SIZES, s)) return { ...FRAME_SIZES[s as keyof typeof FRAME_SIZES] };
  const m = /^(\d{1,5})\s*[x×]\s*(\d{1,5})$/.exec(s);
  if (m) {
    const w = Number(m[1]);
    const h = Number(m[2]);
    if (w >= CANVAS_LIMITS.minSize && w <= CANVAS_LIMITS.maxSize && h >= CANVAS_LIMITS.minSize && h <= CANVAS_LIMITS.maxSize) return { w, h };
  }
  throw new Error(`size must be phone, tablet, desktop, or WIDTHxHEIGHT such as 1440x900 (${CANVAS_LIMITS.minSize} to ${CANVAS_LIMITS.maxSize})`);
}

/** A frame's size as the model reads it: its preset's name, else `WxH`. */
function sizeName(n: Pick<CanvasNode, "w" | "h">): string {
  for (const [name, s] of Object.entries(FRAME_SIZES)) if (s.w === n.w && s.h === n.h) return name;
  return `${n.w}x${n.h}`;
}

/** A short new id, unique among the canvas's nodes and edges: `f1`, `b2`, `e3` (small models copy them back). */
export function shortId(doc: CanvasDoc, prefix: string): string {
  const taken = new Set([...doc.nodes.map((n) => n.id), ...doc.edges.map((e) => e.id)]);
  for (let k = 1; ; k++) if (!taken.has(`${prefix}${k}`)) return `${prefix}${k}`;
}

/** The ids the model may name, for an error: at most 40. */
function idList(ids: readonly string[]): string {
  if (ids.length === 0) return "none";
  return ids.length > 40 ? `${ids.slice(0, 40).join(", ")}, ... (${ids.length} in all)` : ids.join(", ");
}

function unknownNode(doc: CanvasDoc, id: string): Error {
  return new Error(`no node "${id}" on the canvas; its nodes: ${idList(doc.nodes.map((n) => n.id))}. Call canvas_read to see them`);
}

/** A node placed by the tools must stay within the format's coordinates; else the canvas has no room left. */
function checkPlaced(node: Pick<CanvasNode, "x" | "y" | "w" | "h">): void {
  const lim = CANVAS_LIMITS.coordinate;
  if (node.x < -lim || node.y < -lim || node.x > lim || node.y > lim) throw new Error("no free spot left on the canvas: call canvas_layout, or remove nodes");
}

const overlaps = (a: Pick<CanvasNode, "x" | "y" | "w" | "h">, b: Pick<CanvasNode, "x" | "y" | "w" | "h">) =>
  a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;

/** Characters of a label in `canvas_read` (the rest is cut with "..."), and of one `canvas_read` result. */
export const CANVAS_READ_LIMITS = { label: 200, chars: 16_000 } as const;

/**
 * The canvas as the model reads it: one line per node and edge, no coordinates, long labels cut. `from`: the first
 * entry (nodes, then edges, counted from 0) when a long canvas is read in parts; the text ends with how to read on.
 */
export function describeCanvas(path: string, doc: CanvasDoc, from = 0): string {
  const frames = doc.nodes.filter((n) => n.kind === "frame").length;
  const blocks = doc.nodes.length - frames;
  const count = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
  const lines = [`${path}: ${count(frames, "frame")}, ${count(blocks, "block")}, ${count(doc.edges.length, "edge")}`];
  const cut = (l: string) => (l.length > CANVAS_READ_LIMITS.label ? `${l.slice(0, CANVAS_READ_LIMITS.label)}...` : l);
  const label = (l: string | undefined) => (l === undefined ? "" : ` ${JSON.stringify(cut(l))}`);
  const entries = [
    ...doc.nodes.map((n) => (n.kind === "frame" ? `${n.id} frame ${n.file} ${sizeName(n)}${label(n.label)}` : `${n.id} ${n.shape}${label(n.label)}`)),
    ...doc.edges.map((e) => `${e.id} ${e.from} -> ${e.to}${label(e.label)}`),
  ];
  let chars = lines[0]!.length;
  let i = Math.max(0, Math.floor(from));
  for (; i < entries.length; i++) {
    if (chars + entries[i]!.length + 1 > CANVAS_READ_LIMITS.chars && lines.length > 1) break;
    lines.push(entries[i]!);
    chars += entries[i]!.length + 1;
  }
  if (i < entries.length) lines.push(`... ${entries.length - i} more: call canvas_read with from=${i}`);
  return lines.join("\n");
}

/** The text the model reads for a refused call of the store. */
async function explain(err: unknown, host: CanvasToolsHost, sessionId: string, canvas: string): Promise<Error> {
  if (!(err instanceof DaemonError)) return err instanceof Error ? err : new Error(String(err));
  const p = (err.params ?? {}) as Record<string, unknown>;
  switch (err.code) {
    case "canvas_path":
      switch (p.reason) {
        case "missing": {
          const others = await host.canvases.list(sessionId).catch(() => []);
          const there = others.length > 0 ? ` Canvases here: ${others.map((c) => c.path).join(", ")}.` : "";
          return new Error(`no canvas "${canvas}" yet: canvas_add_frame or canvas_add_node makes it.${there}`);
        }
        case "not_canvas":
          return new Error(`"${canvas}" is not a canvas: a canvas file's name ends with ${CANVAS_SUFFIX}`);
        case "outside":
          return new Error(`the canvas must be a file inside the session's folder, not "${canvas}"`);
        default:
          return new Error("this session has no folder for canvases");
      }
    case "canvas_invalid":
      if (p.reason === "frame_path") return new Error("a frame's file must be an .html file inside the session's folder (a path relative to it, no ..)");
      if (p.reason === "label") return new Error(`a label is at most ${CANVAS_LIMITS.label} characters, without control characters`);
      if (p.reason === "too_many") return new Error(`a canvas holds at most ${CANVAS_LIMITS.nodes} nodes and ${CANVAS_LIMITS.edges} edges`);
      return new Error(`the canvas file "${canvas}" is broken (${String(p.reason ?? "invalid")}${p.at ? ` at ${String(p.at)}` : ""}); the user can fix or delete it`);
    case "canvas_version":
      return new Error(`the canvas "${canvas}" was saved by a newer version of the app; it cannot be changed here`);
    case "canvas_too_large":
      return new Error(`the canvas "${canvas}" would be larger than ${Math.round(Number(p.limit ?? 0) / 1024)} KB`);
    default:
      return new Error(err.detail ?? err.code);
  }
}

/** The tools of the `canvas` group bound to session `sessionId`. */
export function createCanvasTools(host: CanvasToolsHost, sessionId: string): AgentTool<any, CanvasToolDetails>[] {
  /** `change` of the store with errors the model reads; `create`: a canvas not there yet starts empty. */
  const change = async (canvas: string, fn: (doc: CanvasDoc) => CanvasDoc, create = false, signal?: AbortSignal) => {
    try {
      // Checked again once the change's turn came: a stopped turn waiting behind another edit writes nothing.
      return await host.canvases.change(
        sessionId,
        canvas,
        (doc) => {
          throwIfAborted(signal);
          return fn(doc);
        },
        { create },
      );
    } catch (err) {
      throw await explain(err, host, sessionId, canvas);
    }
  };
  const read = async (canvas: string) => {
    try {
      return await host.canvases.read(sessionId, canvas);
    } catch (err) {
      throw await explain(err, host, sessionId, canvas);
    }
  };
  /** A frame's file as the canvas keeps it: relative to the session's root. */
  const framePath = async (file: unknown, canvas: string) => {
    try {
      return await host.canvases.framePath(sessionId, file);
    } catch (err) {
      throw await explain(err, host, sessionId, canvas);
    }
  };
  /** `doc` with `node` added at a free spot (the model never gives coordinates). */
  const place = (doc: CanvasDoc, node: Omit<CanvasNode, "x" | "y">): CanvasDoc => {
    const spot = freeSpot(doc, node.w, node.h);
    checkPlaced({ ...node, ...spot });
    return checkCanvas({ ...doc, nodes: [...doc.nodes, parseNode({ ...node, ...spot }, "node")], edges: doc.edges.map((e) => ({ ...e })) });
  };

  const addFrameParams = Type.Object({
    file: Type.String({ description: "The page: an .html file in the session's folder (relative, or absolute inside it)" }),
    size: Type.Optional(Type.String({ description: "phone (390x844), tablet (820x1180), desktop (1280x800, default), or WIDTHxHEIGHT" })),
    label: Type.Optional(Type.String({ description: "The caption above the frame" })),
    canvas: canvasParam,
  });
  const addFrame: AgentTool<typeof addFrameParams, CanvasToolDetails> = {
    name: CANVAS_ADD_FRAME_TOOL,
    label: "Add canvas frame",
    description: "Put an HTML page on the canvas as a frame of a screen size, at a free spot. Makes the canvas if it is not there.",
    parameters: addFrameParams,
    executionMode: "sequential",
    async execute(_id, args, signal) {
      throwIfAborted(signal);
      const canvas = canvasArg(args.canvas);
      const size = frameSize(args.size);
      const file = await framePath(args.file, canvas);
      let id = "";
      const state = await change(
        canvas,
        (doc) => {
          id = shortId(doc, "f");
          return place(doc, { id, kind: "frame", file, ...size, ...(args.label !== undefined ? { label: args.label } : {}) } as Omit<CanvasNode, "x" | "y">);
        },
        true,
        signal,
      );
      return textResult(`Added frame ${id} (${file}, ${sizeName(size)}) to ${state.path}.`, { canvas: state.path, id });
    },
  };

  const addNodeParams = Type.Object({
    kind: Type.String({ description: `The block: ${BLOCK_SHAPES.join(", ")}` }),
    label: Type.String({ description: "The block's text" }),
    canvas: canvasParam,
  });
  const addNode: AgentTool<typeof addNodeParams, CanvasToolDetails> = {
    name: CANVAS_ADD_NODE_TOOL,
    label: "Add canvas block",
    description:
      "Put a diagram block on the canvas at a free spot: box (a step, a component), decision (a question with branches), group (an area around others), note (a comment). Makes the canvas if it is not there.",
    parameters: addNodeParams,
    executionMode: "sequential",
    async execute(_id, args, signal) {
      throwIfAborted(signal);
      const canvas = canvasArg(args.canvas);
      const kind = typeof args.kind === "string" ? args.kind.trim().toLowerCase() : "";
      if (!(BLOCK_SHAPES as readonly string[]).includes(kind)) throw new Error(`kind must be one of ${BLOCK_SHAPES.join(", ")}, not "${String(args.kind)}"`);
      const shape = kind as BlockShape;
      let id = "";
      const state = await change(
        canvas,
        (doc) => {
          id = shortId(doc, "b");
          return place(doc, { id, kind: "block", shape, ...BLOCK_SIZES[shape], label: args.label } as Omit<CanvasNode, "x" | "y">);
        },
        true,
        signal,
      );
      return textResult(`Added ${shape} ${id} to ${state.path}.`, { canvas: state.path, id });
    },
  };

  const connectParams = Type.Object({
    from: Type.String({ description: "The id of the node the edge starts at" }),
    to: Type.String({ description: "The id of the node it goes to" }),
    label: Type.Optional(Type.String({ description: "The edge's text (a condition, an action)" })),
    canvas: canvasParam,
  });
  const connect: AgentTool<typeof connectParams, CanvasToolDetails> = {
    name: CANVAS_CONNECT_TOOL,
    label: "Connect canvas nodes",
    description: "Draw an edge (an arrow) from one node of the canvas to another, by their ids.",
    parameters: connectParams,
    executionMode: "sequential",
    async execute(_id, args, signal) {
      throwIfAborted(signal);
      const canvas = canvasArg(args.canvas);
      const from = typeof args.from === "string" ? args.from.trim() : "";
      const to = typeof args.to === "string" ? args.to.trim() : "";
      let id = "";
      const state = await change(canvas, (doc) => {
        for (const end of [from, to]) if (!doc.nodes.some((n) => n.id === end)) throw unknownNode(doc, end);
        if (from === to) throw new Error("an edge links two different nodes");
        id = shortId(doc, "e");
        const edge = parseEdge({ id, from, to, ...(args.label !== undefined ? { label: args.label } : {}) }, "edge");
        return checkCanvas({ ...doc, nodes: doc.nodes.map((n) => ({ ...n })), edges: [...doc.edges.map((e) => ({ ...e })), edge] });
      }, false, signal);
      return textResult(`Added edge ${id}: ${from} -> ${to} on ${state.path}.`, { canvas: state.path, id });
    },
  };

  const updateParams = Type.Object({
    id: Type.String({ description: "The node or edge to change" }),
    label: Type.Optional(Type.String({ description: "The new text; empty removes it" })),
    size: Type.Optional(Type.String({ description: "A frame's new size: phone, tablet, desktop, or WIDTHxHEIGHT" })),
    file: Type.Optional(Type.String({ description: "A frame's new page (.html in the session's folder)" })),
    kind: Type.Optional(Type.String({ description: `A block's new kind: ${BLOCK_SHAPES.join(", ")}` })),
    canvas: canvasParam,
  });
  const update: AgentTool<typeof updateParams, CanvasToolDetails> = {
    name: CANVAS_UPDATE_TOOL,
    label: "Update canvas",
    description: "Change a node or edge of the canvas: its label; a frame's size or page; a block's kind.",
    parameters: updateParams,
    executionMode: "sequential",
    async execute(_id, args, signal) {
      throwIfAborted(signal);
      const canvas = canvasArg(args.canvas);
      const id = typeof args.id === "string" ? args.id.trim() : "";
      if (args.label === undefined && args.size === undefined && args.file === undefined && args.kind === undefined) throw new Error("give what to change: label, size, file or kind");
      const size = args.size !== undefined ? frameSize(args.size) : undefined;
      const file = args.file !== undefined ? await framePath(args.file, canvas) : undefined;
      const kind = args.kind !== undefined ? (typeof args.kind === "string" ? args.kind.trim().toLowerCase() : "") : undefined;
      if (kind !== undefined && !(BLOCK_SHAPES as readonly string[]).includes(kind)) throw new Error(`kind must be one of ${BLOCK_SHAPES.join(", ")}, not "${String(args.kind)}"`);
      const state = await change(canvas, (doc) => {
        const edges = doc.edges.map((e) => ({ ...e }));
        const e = edges.findIndex((x) => x.id === id);
        if (e >= 0) {
          if (size || file || kind) throw new Error(`"${id}" is an edge: only its label changes`);
          const { label: _old, ...rest } = edges[e]!;
          edges[e] = parseEdge(args.label ? { ...rest, label: args.label } : rest, "edge");
          return checkCanvas({ ...doc, nodes: doc.nodes.map((n) => ({ ...n })), edges });
        }
        const i = doc.nodes.findIndex((n) => n.id === id);
        if (i < 0) throw new Error(`no node or edge "${id}" on the canvas; nodes: ${idList(doc.nodes.map((n) => n.id))}; edges: ${idList(doc.edges.map((x) => x.id))}`);
        const old = doc.nodes[i]!;
        if (old.kind === "frame" && kind) throw new Error(`"${id}" is a frame: kind is for blocks`);
        if (old.kind === "block" && (size || file)) throw new Error(`"${id}" is a block: size and file are for frames`);
        const next: Record<string, unknown> = { ...old, ...(size ?? {}) };
        if (file) next.file = file;
        // Only a new kind takes its size: the same kind again keeps a size the user gave the block.
        if (kind && !(old.kind === "block" && old.shape === kind)) {
          next.shape = kind;
          // A block keeps its kind's size: the app draws each kind at its own proportions.
          Object.assign(next, BLOCK_SIZES[kind as BlockShape]);
        }
        if (args.label !== undefined) next.label = args.label === "" ? undefined : args.label;
        let node = parseNode(next, "node");
        const others = doc.nodes.filter((_, k) => k !== i);
        // A node that grew over a neighbour it did not cover before moves to a free spot (a `group` lies under its
        // contents on purpose).
        const isGroup = (o: CanvasNode) => o.kind === "block" && o.shape === "group";
        const hit = (o: CanvasNode) => !isGroup(o) && !isGroup(node) && overlaps(o, node) && !overlaps(o, old);
        if ((node.w !== old.w || node.h !== old.h) && others.some(hit)) {
          node = { ...node, ...freeSpot({ ...doc, nodes: others }, node.w, node.h) };
          checkPlaced(node);
        }
        const nodes = doc.nodes.map((n, k) => (k === i ? node : { ...n }));
        return checkCanvas({ ...doc, nodes, edges });
      }, false, signal);
      return textResult(`Updated ${id} on ${state.path}.`, { canvas: state.path, id });
    },
  };

  const removeParams = Type.Object({
    ids: Type.Array(Type.String(), { description: "The nodes and edges to remove; a node's edges go with it" }),
    canvas: canvasParam,
  });
  const remove: AgentTool<typeof removeParams, CanvasToolDetails> = {
    name: CANVAS_REMOVE_TOOL,
    label: "Remove from canvas",
    description: "Remove nodes and edges from the canvas by their ids. A frame's page file stays.",
    parameters: removeParams,
    executionMode: "sequential",
    async execute(_id, args, signal) {
      throwIfAborted(signal);
      const canvas = canvasArg(args.canvas);
      const ids = [...new Set((Array.isArray(args.ids) ? args.ids : []).map((x) => (typeof x === "string" ? x.trim() : "")))];
      if (ids.length === 0) throw new Error("give the ids to remove");
      let withThem = 0;
      const state = await change(canvas, (doc) => {
        const known = new Set([...doc.nodes.map((n) => n.id), ...doc.edges.map((e) => e.id)]);
        const missing = ids.filter((x) => !known.has(x));
        if (missing.length > 0) throw new Error(`not on the canvas: ${missing.join(", ")}; nodes: ${idList(doc.nodes.map((n) => n.id))}; edges: ${idList(doc.edges.map((e) => e.id))}`);
        const gone = new Set(ids);
        const nodes = doc.nodes.filter((n) => !gone.has(n.id)).map((n) => ({ ...n }));
        const left = new Set(nodes.map((n) => n.id));
        const edges = doc.edges.filter((e) => !gone.has(e.id)).map((e) => ({ ...e }));
        const kept = edges.filter((e) => left.has(e.from) && left.has(e.to));
        withThem = edges.length - kept.length;
        return checkCanvas({ ...doc, nodes, edges: kept });
      }, false, signal);
      const extra = withThem > 0 ? ` and ${withThem} edge${withThem === 1 ? "" : "s"} with them` : "";
      return textResult(`Removed ${ids.join(", ")}${extra} from ${state.path}.`, { canvas: state.path });
    },
  };

  const readParams = Type.Object({
    from: Type.Optional(Type.Number({ description: "Where to go on in a long canvas: the number the last read gave" })),
    canvas: canvasParam,
  });
  const readTool: AgentTool<typeof readParams, CanvasToolDetails> = {
    name: CANVAS_READ_TOOL,
    label: "Read canvas",
    description: "The canvas as it is now, the user's edits included: one line per node (id, kind, page, size, label) and per edge (id, from -> to, label).",
    parameters: readParams,
    executionMode: "sequential",
    async execute(_id, args, signal) {
      throwIfAborted(signal);
      const canvas = canvasArg(args.canvas);
      const state = await read(canvas);
      const from = typeof args.from === "number" && Number.isFinite(args.from) ? args.from : 0;
      return textResult(describeCanvas(state.path, state.doc, from), { canvas: state.path });
    },
  };

  const layoutParams = Type.Object({
    direction: Type.Optional(Type.String({ description: "LR (left to right, default with frames) or TB (top to bottom, default for a diagram)" })),
    canvas: canvasParam,
  });
  const layout: AgentTool<typeof layoutParams, CanvasToolDetails> = {
    name: CANVAS_LAYOUT_TOOL,
    label: "Lay out canvas",
    description: "Arrange the canvas's nodes by their edges so nothing overlaps (group blocks stay where they are).",
    parameters: layoutParams,
    executionMode: "sequential",
    async execute(_id, args, signal) {
      throwIfAborted(signal);
      const canvas = canvasArg(args.canvas);
      const given = typeof args.direction === "string" ? args.direction.trim().toUpperCase() : "";
      if (given && given !== "LR" && given !== "TB") throw new Error(`direction must be LR or TB, not "${String(args.direction)}"`);
      let direction: "LR" | "TB" = "LR";
      const state = await change(canvas, (doc) => {
        direction = given ? (given as "LR" | "TB") : doc.nodes.some((n) => n.kind === "frame") ? "LR" : "TB";
        try {
          return layoutCanvas(doc, { direction });
        } catch (err) {
          // The canvas is fine; this layout of it does not fit the format's coordinates.
          if (err instanceof CanvasFormatError) throw new Error(`the ${direction} layout does not fit on the canvas: try the other direction, or remove nodes`);
          throw err;
        }
      }, false, signal);
      return textResult(`Laid out ${state.path} (${direction}).`, { canvas: state.path });
    },
  };

  const showParams = Type.Object({ canvas: canvasParam });
  const show: AgentTool<typeof showParams, CanvasToolDetails> = {
    name: CANVAS_SHOW_TOOL,
    label: "Show canvas",
    description: "Open the canvas in the user's «Холст» (canvas) panel. Call it once after you put things on it.",
    parameters: showParams,
    executionMode: "sequential",
    async execute(_id, args, signal) {
      throwIfAborted(signal);
      const canvas = canvasArg(args.canvas);
      const state = await read(canvas);
      // The panel opens only a canvas its picker lists (4 folders deep, no hidden folders, the first 100).
      const listed = await host.canvases.list(sessionId).catch(() => []);
      if (!listed.some((c) => c.path === state.path)) throw new Error(`the canvas panel cannot open "${state.path}": keep canvases at most 4 folders deep, outside hidden folders`);
      throwIfAborted(signal);
      host.showCanvas(sessionId, state.path);
      return textResult(`Shown on the canvas panel: ${state.path}`, { canvas: state.path });
    },
  };

  return [readTool, addFrame, addNode, connect, update, remove, layout, show];
}
