// The canvas of «Холст» (CNV-169) on React Flow (`@xyflow/react`, MIT): frames, blocks and labelled edges, zoom, pan,
// a minimap, «Вписать всё», moving, resizing, connecting, deleting, editing labels, adding a block. Mouse modes as in
// Figma: the mouse moves the canvas and the nodes; a double click enters a frame (the canvas comes to it, its page gets
// the mouse), Esc or a
// click on the canvas leaves it. Every edit goes out as the daemon's operations (`onOps`) once it ends (a drag or a
// resize ended, a label saved); the screen follows the edit at once and takes the daemon's canvas when it answers.
// Presentational: `CanvasTab.tsx` feeds it the canvas and sends the operations.
import "@xyflow/react/dist/style.css";
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  Background,
  BackgroundVariant,
  ConnectionMode,
  MarkerType,
  MiniMap,
  ReactFlow,
  ReactFlowProvider,
  applyEdgeChanges,
  applyNodeChanges,
  useReactFlow,
  useStore,
  type Connection,
  type Edge,
  type EdgeChange,
  type Node,
  type NodeChange,
  type OnSelectionChangeParams,
} from "@xyflow/react";
import { Diamond, Group, Scan, Square, StickyNote, ZoomIn, ZoomOut, type LucideIcon } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { CanvasDoc, CanvasOp } from "@code-gremlin/client";
import { IconButton } from "@/ui";
import { BLOCK_SHAPES, BLOCK_SIZES, liveFrames, moveOps, newId, toFlowEdges, toFlowNodes, type BlockShape, type Viewport } from "./model";
import { BlockNode, FrameNode, LabeledEdge, NodeContext, type CanvasNodeContext } from "./nodes";
import { CanvasHeaderToolbar } from "./headerToolbar";
import s from "./Canvas.module.css";

const NODE_TYPES = { frame: FrameNode, block: BlockNode } as const;
const EDGE_TYPES = { labeled: LabeledEdge } as const;
const SHAPE_ICONS: Record<BlockShape, LucideIcon> = { box: Square, decision: Diamond, group: Group, note: StickyNote };
/** Zoom range: far enough out for a flow of many screens, close enough in for a page's detail. */
export const ZOOM = { min: 0.02, max: 2 } as const;
const FIT = { padding: 0.15, maxZoom: 1 } as const;
const DELETE_KEYS = ["Backspace", "Delete"];
/** How long the view rests before the frames large on screen go live. */
export const VIEW_SETTLE_MS = 250;
/** The most handles, frame names and the exit button grow (in canvas units) to keep their size on screen when zoomed out. */
export const MAX_LABEL_SCALE = 5;

export interface CanvasViewProps {
  sessionId: string;
  /** The canvas file's path (its name in the accessible name). */
  path: string;
  doc: CanvasDoc;
  /** The frames' files' versions (see `CanvasNodeContext.versions`). */
  versions: Readonly<Record<string, string>>;
  onOps(ops: CanvasOp[]): void;
  /** Left of the canvas's own tools in its toolbar (the canvas picker), in the panel's header (POLISH-231). */
  toolbarLead?: ReactNode;
}

export function CanvasView(props: CanvasViewProps) {
  return (
    <ReactFlowProvider>
      <CanvasFlow {...props} />
    </ReactFlowProvider>
  );
}

function CanvasFlow({ sessionId, path, doc, versions, onOps, toolbarLead }: CanvasViewProps) {
  const { t } = useTranslation();
  const flow = useReactFlow();
  const [entered, setEntered] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set());
  const [live, setLive] = useState<ReadonlySet<string>>(() => new Set());
  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  // The latest canvas for the handlers (a drag ends against the canvas it started on, or a newer one).
  const docRef = useRef(doc);
  docRef.current = doc;
  // A frame entered that is gone (removed by the agent or another window) is left.
  const enteredNow = entered && doc.nodes.some((n) => n.id === entered && n.kind === "frame") ? entered : null;

  const [nodes, setNodes] = useState<Node[]>([]);
  const [edges, setEdges] = useState<Edge[]>([]);
  useEffect(() => {
    // Keep what React Flow measured (a node rebuilt without it is measured again, and every edge waits for it) and
    // its selection (React Flow owns it; `selected` only follows it, for the live frames).
    setNodes((prev) => {
      const was = new Map(prev.map((n) => [n.id, n]));
      return (toFlowNodes(doc, { live, entered: enteredNow, selected: selectedRef.current }) as Node[]).map((n) => {
        const p = was.get(n.id);
        return p ? { ...n, measured: p.measured, selected: p.selected } : n;
      });
    });
  }, [doc, live, enteredNow]);
  useEffect(() => {
    setEdges((prev) => {
      const was = new Map(prev.map((e) => [e.id, e.selected]));
      return toFlowEdges(doc, selectedRef.current).map((e) => ({ ...e, selected: was.get(e.id) ?? e.selected, markerEnd: { type: MarkerType.ArrowClosed, width: 16, height: 16 } })) as Edge[];
    });
  }, [doc]);

  const exit = useCallback(() => setEntered(null), []);
  // The canvas is being worked with (the last press or focus was inside it): only then Backspace and Delete remove
  // its selection. React Flow listens on the whole document, and a key pressed in the chat must not delete a node.
  const paneRef = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState(false);
  useEffect(() => {
    const on = (e: Event) => setActive(!!paneRef.current && e.target instanceof Node && paneRef.current.contains(e.target));
    document.addEventListener("pointerdown", on, true);
    document.addEventListener("focusin", on, true);
    return () => {
      document.removeEventListener("pointerdown", on, true);
      document.removeEventListener("focusin", on, true);
    };
  }, []);
  // Esc leaves the entered frame (a key in the page itself comes through the bridge, see `FrameNode`).
  useEffect(() => {
    if (!enteredNow) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setEntered(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [enteredNow]);

  const context = useMemo<CanvasNodeContext>(
    () => ({
      sessionId,
      versions,
      editing,
      setEditing,
      enter: (id) => setEntered(id),
      exit,
      rename: (id, label) => {
        setEditing(null);
        const d = docRef.current;
        const was = d.nodes.find((n) => n.id === id)?.label ?? d.edges.find((e) => e.id === id)?.label ?? null;
        if ((was ?? null) !== (label ?? null)) onOps([{ op: "update", id, label }]);
      },
      resize: (id, r) => onOps([{ op: "update", id, x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.w), h: Math.round(r.h) }]),
    }),
    [sessionId, versions, editing, exit, onOps],
  );

  const onNodesChange = useCallback(
    (changes: NodeChange[]) => {
      // Removal goes through `onDelete` (an operation); the rest (a drag under way, selection, measuring) is local.
      setNodes((ns) => applyNodeChanges(changes.filter((c) => c.type !== "remove"), ns));
      // A move that ended, by the mouse (a drag let go) or the arrow keys: `dragging: false` (a resize's own position
      // change has no `dragging` and goes out with its size, see `resize`).
      const moved = changes.flatMap((c) => (c.type === "position" && c.dragging === false && c.position ? [{ id: c.id, position: c.position }] : []));
      if (moved.length) {
        const ops = moveOps(docRef.current, moved);
        if (ops.length) onOps(ops);
      }
    },
    [onOps],
  );
  const onEdgesChange = useCallback((changes: EdgeChange[]) => {
    setEdges((es) => applyEdgeChanges(changes.filter((c) => c.type !== "remove"), es));
  }, []);
  const onSelectionChange = useCallback(({ nodes: ns, edges: es }: OnSelectionChangeParams) => {
    const next = new Set([...ns.map((n) => n.id), ...es.map((e) => e.id)]);
    setSelected((prev) => (prev.size === next.size && [...next].every((id) => prev.has(id)) ? prev : next));
  }, []);

  const connectNodes = (from: string | null | undefined, to: string | null | undefined) => {
    if (!from || !to || from === to) return;
    onOps([{ op: "connect", edge: { id: newId(docRef.current, "edge"), from, to } }]);
  };

  const addBlock = (shape: BlockShape) => {
    const size = BLOCK_SIZES[shape];
    const pane = document.querySelector<HTMLElement>(`[data-canvas-pane="${CSS.escape(path)}"]`)?.getBoundingClientRect();
    const mid = pane ? flow.screenToFlowPosition({ x: pane.left + pane.width / 2, y: pane.top + pane.height / 2 }) : { x: 0, y: 0 };
    const id = newId(docRef.current, "block");
    onOps([{ op: "add", node: { id, kind: "block", shape, x: Math.round(mid.x - size.w / 2), y: Math.round(mid.y - size.h / 2), w: size.w, h: size.h } }]);
  };

  return (
    <NodeContext.Provider value={context}>
      {/* In the right panel's header (POLISH-231): the canvas below takes the tab's whole height. */}
      <CanvasHeaderToolbar sessionId={sessionId}>
        {toolbarLead}
        <div className={s.group} role="group" aria-label={t("canvas.addBlock")}>
          {BLOCK_SHAPES.map((shape) => (
            <IconButton key={shape} icon={SHAPE_ICONS[shape]} size={22} label={`${t("canvas.addBlock")}: ${t(`canvas.shapes.${shape}`)}`} title={t(`canvas.shapes.${shape}`)} onClick={() => addBlock(shape)} data-add-block={shape} />
          ))}
        </div>
        <span className={s.separator} aria-hidden="true" />
        <div className={s.group} role="group">
          <IconButton icon={ZoomOut} size={22} label={t("canvas.zoomOut")} title={t("canvas.zoomOut")} onClick={() => void flow.zoomOut()} />
          <IconButton icon={ZoomIn} size={22} label={t("canvas.zoomIn")} title={t("canvas.zoomIn")} onClick={() => void flow.zoomIn()} />
          <IconButton icon={Scan} size={22} label={t("canvas.fit")} title={t("canvas.fit")} onClick={() => void flow.fitView(FIT)} data-canvas-fit="" />
        </div>
      </CanvasHeaderToolbar>
      <div ref={paneRef} className={s.pane} data-canvas-pane={path} aria-label={t("canvas.area", { name: path })} role="application">
        <ReactFlow
          nodes={nodes}
          edges={edges}
          nodeTypes={NODE_TYPES}
          edgeTypes={EDGE_TYPES}
          onNodesChange={onNodesChange}
          onEdgesChange={onEdgesChange}
          onSelectionChange={onSelectionChange}
          onConnect={(c: Connection) => connectNodes(c.source, c.target)}
          onConnectEnd={(event, state) => {
            // Dropped on a node's body, not on a handle (a handle is a few pixels when zoomed out): that node.
            if (state.isValid || !state.fromNode) return;
            const at = "changedTouches" in event ? event.changedTouches[0] : event;
            if (!at) return;
            const target = document.elementFromPoint(at.clientX, at.clientY)?.closest(".react-flow__node")?.getAttribute("data-id");
            if (target) connectNodes(state.fromNode.id, target);
          }}
          onDelete={({ nodes: ns, edges: es }) => {
            const ids = [...ns.map((n) => n.id), ...es.map((e) => e.id)];
            if (ids.length) onOps([{ op: "remove", ids }]);
          }}
          onNodeDoubleClick={(_e, node) => {
            if (node.type !== "frame") return setEditing(node.id);
            setEntered(node.id);
            // As in Figma: the canvas comes to the page, which is worked with at its size (or as large as fits).
            void flow.fitView({ nodes: [{ id: node.id }], padding: 0.08, maxZoom: 1, duration: 200 });
          }}
          onEdgeDoubleClick={(_e, edge) => setEditing(edge.id)}
          onPaneClick={() => setEntered(null)}
          connectionMode={ConnectionMode.Loose}
          deleteKeyCode={!active || enteredNow || editing ? null : DELETE_KEYS}
          zoomOnDoubleClick={false}
          minZoom={ZOOM.min}
          maxZoom={ZOOM.max}
          fitView
          fitViewOptions={FIT}
          proOptions={{ hideAttribution: true }}
          colorMode="system"
        >
          <Background variant={BackgroundVariant.Dots} gap={24} size={1} className={s.background} />
          <MiniMap pannable zoomable className={s.minimap} ariaLabel={t("canvas.minimap")} nodeClassName={(n) => (n.type === "frame" ? s.miniFrame : s.miniBlock)} />
          <LiveTracker doc={doc} entered={enteredNow} selected={selected} onLive={setLive} />
        </ReactFlow>
      </div>
    </NodeContext.Provider>
  );
}

/**
 * Follows the viewport and tells the canvas which frames are live (`liveFrames`) only when that set changes: panning
 * re-renders this, not the canvas.
 */
const LiveTracker = memo(function LiveTracker({ doc, entered, selected, onLive }: { doc: CanvasDoc; entered: string | null; selected: ReadonlySet<string>; onLive(ids: ReadonlySet<string>): void }) {
  const view = useStore((st): Viewport => ({ x: st.transform[0], y: st.transform[1], zoom: st.transform[2], width: st.width, height: st.height }), sameView);
  // The view once it rested (`VIEW_SETTLE_MS`): no iframe comes and goes while the canvas pans or zooms, and the first
  // frame (before «Вписать всё» placed the canvas) counts for nothing.
  const [rested, setRested] = useState<Viewport | null>(null);
  useEffect(() => {
    const id = setTimeout(() => setRested(view), VIEW_SETTLE_MS);
    return () => clearTimeout(id);
  }, [view]);
  const ids = liveFrames(doc, rested, entered, selected);
  // The scale that keeps handles, frame names and the exit button at their size on screen (see Canvas.module.css).
  const root = useStore((st) => st.domNode);
  useEffect(() => {
    root?.style.setProperty("--canvas-scale", String(Math.min(MAX_LABEL_SCALE, 1 / Math.max(view.zoom, 1e-3))));
  }, [root, view.zoom]);
  const key = [...ids].sort().join("\n");
  const last = useRef<string | null>(null);
  useEffect(() => {
    if (last.current === key) return;
    last.current = key;
    onLive(new Set(key ? key.split("\n") : []));
  }, [key, onLive]);
  return null;
});

function sameView(a: Viewport, b: Viewport): boolean {
  return a.x === b.x && a.y === b.y && a.zoom === b.zoom && a.width === b.width && a.height === b.height;
}
