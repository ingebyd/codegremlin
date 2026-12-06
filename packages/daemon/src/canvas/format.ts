// The canvas file (CNV-169, «Холст»): `<name>.canvas.json` next to the drawings it lays out. Only the layout and the
// links: frames (an HTML file of the session's drawings root shown at a size), blocks of a diagram (`box`, `decision`,
// `group`, `note`) and labelled edges between any two nodes. No styles: the app draws blocks in its own theme. The
// pages themselves stay HTML files (DES-142..150).
//
// Parsing is strict about what the app relies on (ids, numbers, links, frame paths) and drops what it does not know:
// a field from a later minor change is not an error, a later `version` is (`canvas_version`). Type-only for the wire
// (`protocol.ts` re-exports the types); the checks are the daemon's.

/** The format version this daemon reads and writes. */
export const CANVAS_FORMAT_VERSION = 1;

/** A canvas file's name ends with this. */
export const CANVAS_SUFFIX = ".canvas.json";

/** The canvas the agent's tools use when the model names none (CNV-171); also the first name «Новый холст» picks. */
export const DEFAULT_CANVAS = "canvas.canvas.json";

/** A canvas file is at most this large, bytes. */
export const CANVAS_MAX_BYTES = 1024 * 1024;

/** Limits of one canvas. */
export const CANVAS_LIMITS = {
  nodes: 500,
  edges: 2000,
  /** Characters of a label. */
  label: 2000,
  /** Characters of a frame's file path. */
  path: 1024,
  /** Coordinates within ±this, canvas px. */
  coordinate: 1_000_000,
  /** Width and height of a node, canvas px. */
  minSize: 8,
  maxSize: 20_000,
} as const;

/** The size presets of a frame (the preview's widths, DES-144/146): a page laid out at exactly that viewport. */
export const FRAME_SIZES = {
  phone: { w: 390, h: 844 },
  tablet: { w: 820, h: 1180 },
  desktop: { w: 1280, h: 800 },
} as const;
export type FrameSize = keyof typeof FRAME_SIZES;

/** Kinds of a diagram block. */
export const BLOCK_SHAPES = ["box", "decision", "group", "note"] as const;
export type BlockShape = (typeof BLOCK_SHAPES)[number];

/** The default size of a new block of each shape, canvas px. */
export const BLOCK_SIZES: Record<BlockShape, { w: number; h: number }> = {
  box: { w: 200, h: 80 },
  decision: { w: 160, h: 120 },
  group: { w: 480, h: 320 },
  note: { w: 220, h: 140 },
};

interface CanvasNodeBase {
  /** Unique in the file among nodes and edges: letters, digits, `_`, `-`, at most 64. */
  id: string;
  /** Top-left corner, canvas px. */
  x: number;
  y: number;
  /** Size, canvas px (a frame: the page's viewport, CSS px). */
  w: number;
  h: number;
  label?: string;
}

/** A page: an HTML file of the session's drawings root, relative to it (`site/landing.html`). */
export interface CanvasFrame extends CanvasNodeBase {
  kind: "frame";
  file: string;
}

/** A block of a diagram. */
export interface CanvasBlock extends CanvasNodeBase {
  kind: "block";
  shape: BlockShape;
}

export type CanvasNode = CanvasFrame | CanvasBlock;

/** A link from one node to another, with an optional label. */
export interface CanvasEdge {
  id: string;
  from: string;
  to: string;
  label?: string;
}

export interface CanvasDoc {
  version: typeof CANVAS_FORMAT_VERSION;
  nodes: CanvasNode[];
  edges: CanvasEdge[];
}

/** One change of `canvas.update` (`ops.ts`). A node's or edge's `label` of `null` (or "") removes it. */
export type CanvasOp =
  /** A new node; without an id the daemon picks one. */
  | { op: "add"; node: CanvasNode | (Omit<CanvasFrame, "id"> & { id?: string }) | (Omit<CanvasBlock, "id"> & { id?: string }) }
  /** Moves, resizes or renames a node, or renames an edge (only `label` applies to an edge). */
  | { op: "update"; id: string; x?: number; y?: number; w?: number; h?: number; label?: string | null }
  /** A new edge; without an id the daemon picks one. */
  | { op: "connect"; edge: Omit<CanvasEdge, "id"> & { id?: string } }
  /** Removes nodes and edges; a node's edges go with it. */
  | { op: "remove"; ids: string[] };

/** A canvas file of the root, for the picker (`canvas.list`): its path relative to the root, its modification time. */
export interface CanvasFileInfo {
  path: string;
  mtimeMs: number;
}

/** Why a canvas (a file, or a node or edge in a change) is not taken; the client writes the text. */
export type CanvasInvalidReason =
  | "json"
  | "shape"
  | "id"
  | "duplicate_id"
  | "number"
  | "size"
  | "label"
  | "kind"
  | "frame_path"
  | "edge_end"
  | "too_many";

export class CanvasFormatError extends Error {
  constructor(
    readonly reason: CanvasInvalidReason,
    readonly at?: string,
  ) {
    super(at ? `${reason} at ${at}` : reason);
    this.name = "CanvasFormatError";
  }
}

/** A later format version than this daemon reads. */
export class CanvasVersionError extends Error {
  constructor(readonly version: unknown) {
    super(`canvas format version ${String(version)}`);
    this.name = "CanvasVersionError";
  }
}

const ID = /^[A-Za-z0-9_-]{1,64}$/;

export function emptyCanvas(): CanvasDoc {
  return { version: CANVAS_FORMAT_VERSION, nodes: [], edges: [] };
}

/** Whether a file name (or path) names a canvas file. */
export function isCanvasFile(path: string): boolean {
  // A name before the suffix, in the file's own name (`site/.canvas.json` is not one).
  const name = path.split(/[\\/]/).pop() ?? "";
  return name.toLowerCase().endsWith(CANVAS_SUFFIX) && name.length > CANVAS_SUFFIX.length;
}

const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);

/**
 * Whether `path` may be a frame's file as written in the canvas: relative to the drawings root, `/` between parts, no
 * `..` or `.` part, no empty part, an `.html` / `.htm` file. Where it really leads (a symlink out) is checked against
 * the disk when the canvas is written (`design-path.ts`), and again whenever the app reads the page.
 */
export function isFramePath(path: unknown): path is string {
  if (typeof path !== "string" || path.length === 0 || path.length > CANVAS_LIMITS.path) return false;
  // Control characters (NUL included) and a backslash never name a frame.
  if (/[\u0000-\u001f\u007f\\]/.test(path)) return false;
  if (path.startsWith("/") || /^[A-Za-z]:/.test(path)) return false;
  const parts = path.split("/");
  if (parts.some((p) => p === "" || p === "." || p === "..")) return false;
  return /\.html?$/i.test(path);
}

function checkId(x: unknown, at: string): string {
  if (typeof x !== "string" || !ID.test(x)) throw new CanvasFormatError("id", at);
  return x;
}

function checkNumber(x: unknown, at: string, min: number, max: number, reason: CanvasInvalidReason): number {
  if (typeof x !== "number" || !Number.isFinite(x)) throw new CanvasFormatError("number", at);
  if (x < min || x > max) throw new CanvasFormatError(reason, at);
  // Whole canvas px are enough and keep the file stable.
  return Math.round(x * 100) / 100;
}

/** A label: absent, or text of at most `CANVAS_LIMITS.label` characters without control characters but line breaks. */
export function checkLabel(x: unknown, at: string): string | undefined {
  if (x === undefined || x === null) return undefined;
  if (typeof x !== "string" || x.length > CANVAS_LIMITS.label || /[\u0000-\u0008\u000b-\u001f\u007f]/.test(x)) throw new CanvasFormatError("label", at);
  return x === "" ? undefined : x;
}

const C = CANVAS_LIMITS;

/** A node from untrusted input, normalized (unknown fields dropped). */
export function parseNode(x: unknown, at: string): CanvasNode {
  if (!isRecord(x)) throw new CanvasFormatError("shape", at);
  const base = {
    id: checkId(x.id, `${at}.id`),
    x: checkNumber(x.x, `${at}.x`, -C.coordinate, C.coordinate, "number"),
    y: checkNumber(x.y, `${at}.y`, -C.coordinate, C.coordinate, "number"),
    w: checkNumber(x.w, `${at}.w`, C.minSize, C.maxSize, "size"),
    h: checkNumber(x.h, `${at}.h`, C.minSize, C.maxSize, "size"),
  };
  const label = checkLabel(x.label, `${at}.label`);
  if (x.kind === "frame") {
    if (!isFramePath(x.file)) throw new CanvasFormatError("frame_path", `${at}.file`);
    return { kind: "frame", ...base, file: x.file, ...(label !== undefined ? { label } : {}) };
  }
  if (x.kind === "block") {
    if (typeof x.shape !== "string" || !(BLOCK_SHAPES as readonly string[]).includes(x.shape)) throw new CanvasFormatError("kind", `${at}.shape`);
    return { kind: "block", ...base, shape: x.shape as BlockShape, ...(label !== undefined ? { label } : {}) };
  }
  throw new CanvasFormatError("kind", `${at}.kind`);
}

/** An edge from untrusted input, normalized; its ends are checked against the nodes by `checkCanvas`. */
export function parseEdge(x: unknown, at: string): CanvasEdge {
  if (!isRecord(x)) throw new CanvasFormatError("shape", at);
  const label = checkLabel(x.label, `${at}.label`);
  return {
    id: checkId(x.id, `${at}.id`),
    from: checkId(x.from, `${at}.from`),
    to: checkId(x.to, `${at}.to`),
    ...(label !== undefined ? { label } : {}),
  };
}

/** The whole canvas: limits, unique ids, edges between two different existing nodes. Throws `CanvasFormatError`. */
export function checkCanvas(doc: CanvasDoc): CanvasDoc {
  if (doc.nodes.length > C.nodes || doc.edges.length > C.edges) throw new CanvasFormatError("too_many");
  const ids = new Set<string>();
  const nodes = new Set<string>();
  for (const n of doc.nodes) {
    if (ids.has(n.id)) throw new CanvasFormatError("duplicate_id", n.id);
    ids.add(n.id);
    nodes.add(n.id);
  }
  for (const e of doc.edges) {
    if (ids.has(e.id)) throw new CanvasFormatError("duplicate_id", e.id);
    ids.add(e.id);
    if (!nodes.has(e.from) || !nodes.has(e.to) || e.from === e.to) throw new CanvasFormatError("edge_end", e.id);
  }
  return doc;
}

/** A canvas from untrusted JSON data (a parsed file), normalized. Throws `CanvasFormatError` or `CanvasVersionError`. */
export function parseCanvas(data: unknown): CanvasDoc {
  if (!isRecord(data)) throw new CanvasFormatError("shape");
  if (data.version !== CANVAS_FORMAT_VERSION) {
    if (typeof data.version === "number" && Number.isInteger(data.version) && data.version > CANVAS_FORMAT_VERSION) throw new CanvasVersionError(data.version);
    throw new CanvasFormatError("shape", "version");
  }
  const nodesIn = data.nodes ?? [];
  const edgesIn = data.edges ?? [];
  if (!Array.isArray(nodesIn) || !Array.isArray(edgesIn)) throw new CanvasFormatError("shape");
  if (nodesIn.length > C.nodes || edgesIn.length > C.edges) throw new CanvasFormatError("too_many");
  return checkCanvas({
    version: CANVAS_FORMAT_VERSION,
    nodes: nodesIn.map((n, i) => parseNode(n, `nodes[${i}]`)),
    edges: edgesIn.map((e, i) => parseEdge(e, `edges[${i}]`)),
  });
}

/** The text of a canvas file: the fields in a fixed order, two-space indent, a final line break. */
export function serializeCanvas(doc: CanvasDoc): string {
  const node = (n: CanvasNode) =>
    n.kind === "frame"
      ? { id: n.id, kind: n.kind, file: n.file, x: n.x, y: n.y, w: n.w, h: n.h, ...(n.label !== undefined ? { label: n.label } : {}) }
      : { id: n.id, kind: n.kind, shape: n.shape, x: n.x, y: n.y, w: n.w, h: n.h, ...(n.label !== undefined ? { label: n.label } : {}) };
  const edge = (e: CanvasEdge) => ({ id: e.id, from: e.from, to: e.to, ...(e.label !== undefined ? { label: e.label } : {}) });
  return `${JSON.stringify({ version: CANVAS_FORMAT_VERSION, nodes: doc.nodes.map(node), edges: doc.edges.map(edge) }, null, 2)}\n`;
}
