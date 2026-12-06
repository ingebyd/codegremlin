// Changes to a canvas (CNV-169): what the user does on «Холст» (move, resize, rename, connect, delete, add a block),
// sent as small operations rather than the whole file, so a change of the user and one of the agent made at the same
// time both survive. An operation on a node or edge that is gone meanwhile is skipped; the answer carries the canvas
// as it is now, and the client takes it.
import { randomUUID } from "node:crypto";
import {
  CANVAS_LIMITS,
  CanvasFormatError,
  checkCanvas,
  checkLabel,
  parseEdge,
  parseNode,
  type CanvasDoc,
  type CanvasEdge,
  type CanvasNode,
} from "./format.ts";

export type { CanvasOp } from "./format.ts";

/** At most this many operations in one change. */
export const CANVAS_MAX_OPS = 500;

const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);

/** A new id no node or edge of `doc` has: `<prefix>-<8 hex>`. */
export function newCanvasId(doc: CanvasDoc, prefix: string): string {
  const taken = new Set([...doc.nodes.map((n) => n.id), ...doc.edges.map((e) => e.id)]);
  for (;;) {
    const id = `${prefix}-${randomUUID().slice(0, 8)}`;
    if (!taken.has(id)) return id;
  }
}

/**
 * The canvas after `ops`, in order (a new object; `doc` is not changed). Throws `CanvasFormatError` when an operation is
 * malformed or the result breaks the format (a duplicate id, too many nodes).
 */
export function applyCanvasOps(doc: CanvasDoc, ops: unknown): CanvasDoc {
  if (!Array.isArray(ops) || ops.length > CANVAS_MAX_OPS) throw new CanvasFormatError("shape", "ops");
  let nodes = doc.nodes.map((n) => ({ ...n }));
  let edges = doc.edges.map((e) => ({ ...e }));
  const current = (): CanvasDoc => ({ version: doc.version, nodes, edges });
  ops.forEach((raw, i) => {
    const at = `ops[${i}]`;
    if (!isRecord(raw)) throw new CanvasFormatError("shape", at);
    switch (raw.op) {
      case "add": {
        const given = isRecord(raw.node) ? raw.node : null;
        if (!given) throw new CanvasFormatError("shape", `${at}.node`);
        const prefix = given.kind === "frame" ? "frame" : "block";
        const node = parseNode({ ...given, id: given.id ?? newCanvasId(current(), prefix) }, `${at}.node`);
        nodes.push(node);
        break;
      }
      case "update": {
        if (typeof raw.id !== "string") throw new CanvasFormatError("id", `${at}.id`);
        const label = raw.label === null ? null : checkLabel(raw.label, `${at}.label`);
        const n = nodes.findIndex((x) => x.id === raw.id);
        if (n >= 0) {
          const node = nodes[n]!;
          // Through the node parser again: the numbers keep their limits.
          const next: Record<string, unknown> = { ...node };
          for (const k of ["x", "y", "w", "h"] as const) if (raw[k] !== undefined) next[k] = raw[k];
          if (raw.label !== undefined) next.label = label ?? undefined;
          nodes[n] = parseNode(next, at);
          break;
        }
        const e = edges.findIndex((x) => x.id === raw.id);
        if (e >= 0 && raw.label !== undefined) {
          const { label: _old, ...rest } = edges[e]!;
          edges[e] = label ? { ...rest, label } : rest;
        }
        // Gone meanwhile: nothing to change.
        break;
      }
      case "connect": {
        const given = isRecord(raw.edge) ? raw.edge : null;
        if (!given) throw new CanvasFormatError("shape", `${at}.edge`);
        const edge = parseEdge({ ...given, id: given.id ?? newCanvasId(current(), "edge") }, `${at}.edge`);
        // An end removed meanwhile: the link has nothing to link.
        if (!nodes.some((x) => x.id === edge.from) || !nodes.some((x) => x.id === edge.to)) break;
        edges.push(edge);
        break;
      }
      case "remove": {
        if (!Array.isArray(raw.ids) || raw.ids.some((x) => typeof x !== "string")) throw new CanvasFormatError("shape", `${at}.ids`);
        const gone = new Set(raw.ids as string[]);
        nodes = nodes.filter((x) => !gone.has(x.id));
        const left = new Set(nodes.map((x) => x.id));
        edges = edges.filter((x) => !gone.has(x.id) && left.has(x.from) && left.has(x.to));
        break;
      }
      default:
        throw new CanvasFormatError("shape", `${at}.op`);
    }
    if (nodes.length > CANVAS_LIMITS.nodes || edges.length > CANVAS_LIMITS.edges) throw new CanvasFormatError("too_many");
  });
  return checkCanvas(current());
}
