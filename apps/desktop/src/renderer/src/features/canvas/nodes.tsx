// The nodes and the edge of «Холст» (CNV-169). A frame is an HTML page of the session's drawings root at its size: a
// live iframe in the preview's sandbox (DES-144/147: the same `gremlin-preview://` snapshot, `sandbox="allow-scripts"`,
// no network, no WebRTC) while the user works with it or it is large on screen, else a PNG snapshot main rendered
// without network. Outside an entered frame a shield over the page takes the mouse, so the canvas moves and selects;
// a double click enters it (the page gets the mouse), Esc leaves. Blocks are drawn in the app's theme; a double click
// edits a label. Edges float between the nodes' borders, labelled at their middle.
import { createContext, useContext, useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { BaseEdge, EdgeLabelRenderer, Handle, NodeResizer, Position, getStraightPath, useInternalNode, type EdgeProps, type InternalNode, type NodeProps } from "@xyflow/react";
import { useTranslation } from "react-i18next";
import { PREVIEW_SANDBOX } from "@/features/html-preview/HtmlPreviewTab";
import { checkBridgeEvent } from "@/features/html-preview/comments/model";
import { fileName } from "@/features/html-preview/path";
import { readLive } from "@/features/html-preview/liveReads";
import type { BlockData, FrameData } from "./model";
import s from "./Canvas.module.css";

/** What the nodes need from the canvas around them. */
export interface CanvasNodeContext {
  sessionId: string;
  /** Each frame file's version (size and modification time), as the canvas's poll found it: a change loads it again. */
  versions: Readonly<Record<string, string>>;
  /** The node whose label is being edited. */
  editing: string | null;
  setEditing(id: string | null): void;
  enter(id: string): void;
  exit(): void;
  rename(id: string, label: string | null): void;
  resize(id: string, rect: { x: number; y: number; w: number; h: number }): void;
}

export const NodeContext = createContext<CanvasNodeContext | null>(null);

function useCanvasNode(): CanvasNodeContext {
  const c = useContext(NodeContext);
  if (!c) throw new Error("a canvas node outside the canvas");
  return c;
}

/** A node's four connection points; any of them starts or ends an edge (loose connection mode). */
function Handles() {
  return (
    <>
      {([Position.Top, Position.Right, Position.Bottom, Position.Left] as const).map((p) => (
        <Handle key={p} id={p} type="source" position={p} className={s.handle} />
      ))}
    </>
  );
}

type PageView = { status: "loading" } | { status: "live"; url: string } | { status: "image"; src: string } | { status: "error"; code: string };

/** The snapshots this document asked, to name each ask (`cancelSnapshot`); main keeps them by page. */
let snapshotSeq = 0;

/**
 * The page of a frame: a URL of the checked snapshot for a live frame, a PNG for the others; again when the file's
 * version changes. An answer for an older ask is dropped.
 */
function usePage(sessionId: string, file: string, w: number, h: number, live: boolean, version: string | undefined): PageView {
  const [view, setView] = useState<PageView>({ status: "loading" });
  useEffect(() => {
    const api = window.agent?.htmlPreview;
    if (!api) {
      setView({ status: "error", code: "unavailable" });
      return;
    }
    let gone = false;
    let release: (() => void) | undefined;
    if (live) {
      // Shared with the frames of the same page asking now, never kept for later: main may retire it (REL-195).
      void readLive(sessionId, file, version)
        .then((r) => !gone && setView(r.ok ? { status: "live", url: r.url } : { status: "error", code: r.code }))
        .catch(() => !gone && setView({ status: "error", code: "missing" }));
    } else if (api.snapshot) {
      // Main renders one at a time: a snapshot this frame no longer wants is taken out of its queue (REL-195).
      const requestId = `snapshot-${++snapshotSeq}`;
      let settled = false;
      release = () => {
        if (!settled) api.cancelSnapshot?.(requestId);
      };
      void api
        .snapshot(sessionId, file, w, h, requestId)
        .then((r) => !gone && setView(r.ok ? { status: "image", src: r.dataUrl } : { status: "error", code: r.code }))
        .catch(() => !gone && setView({ status: "error", code: "render_failed" }))
        .finally(() => {
          settled = true;
        });
    } else setView({ status: "error", code: "unavailable" });
    return () => {
      gone = true;
      release?.();
    };
    // `w` and `h` of a snapshot: a resize renders it again at the new size.
  }, [sessionId, file, live, version, live ? 0 : w, live ? 0 : h]);
  return view;
}

export function FrameNode({ id, data, selected, width, height }: NodeProps & { data: FrameData }) {
  const { t } = useTranslation();
  const c = useCanvasNode();
  const w = Math.round(width ?? 390);
  const h = Math.round(height ?? 844);
  const page = usePage(c.sessionId, data.file, w, h, data.live, c.versions[data.file]);
  const frame = useRef<HTMLIFrameElement>(null);
  const name = data.label ?? fileName(data.file);
  // The keyboard follows the mouse: into the page on entering (also a frame already live, no new load), out of it on
  // leaving (a frame left live, its page keeps no key).
  useEffect(() => {
    const f = frame.current;
    if (!f) return;
    if (data.entered) f.focus();
    else if (document.activeElement === f) f.blur();
  }, [data.entered, page.status]);
  // Esc pressed in the entered page: the comment bridge (main puts it into every snapshot) says so.
  useEffect(() => {
    if (!data.entered) return;
    const onMessage = (e: MessageEvent) => {
      if (!frame.current || e.source !== frame.current.contentWindow) return;
      if (checkBridgeEvent(e.data)?.type === "exit") c.exit();
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [data.entered, c]);
  return (
    <div className={s.frame} data-canvas-frame={id} data-live={data.live || undefined} data-entered={data.entered || undefined} data-selected={selected || undefined}>
      <FrameTitle id={id} name={name} file={data.file} label={data.label} />
      <NodeResizer isVisible={!!selected && !data.entered} minWidth={64} minHeight={64} lineClassName={s.resizeLine} handleClassName={s.resizeHandle} onResizeEnd={(_e, p) => c.resize(id, { x: p.x, y: p.y, w: p.width, h: p.height })} />
      <div className={s.page}>
        {/* A frame no longer live drops its iframe at once (no more than `MAX_LIVE_FRAMES` run), its PNG coming. */}
        {page.status === "live" && data.live ? (
          <iframe
            ref={frame}
            className={s.pageFrame}
            title={t("canvas.frame", { name })}
            sandbox={PREVIEW_SANDBOX}
            src={page.url}
            referrerPolicy="no-referrer"
            allow=""
            style={{ pointerEvents: data.entered ? "auto" : "none" }}
            tabIndex={data.entered ? 0 : -1}
            onLoad={() => {
              if (data.entered) frame.current?.focus();
            }}
          />
        ) : page.status === "image" ? (
          <img className={s.pageImage} src={page.src} alt={t("canvas.frame", { name })} draggable={false} data-frame-snapshot="" />
        ) : page.status === "loading" || page.status === "live" ? (
          <div className={s.pageNote}>{t("canvas.loading")}</div>
        ) : (
          <div className={s.pageNote} role="alert">
            {t(`canvas.frameErrors.${page.code}` as "canvas.frameErrors.missing", { defaultValue: t("canvas.frameErrors.missing") })}
          </div>
        )}
        {/* Outside an entered frame the canvas takes the mouse; a double click (on the node) enters. */}
        {!data.entered && <div className={s.shield} title={t("canvas.enterHint")} data-frame-shield="" />}
      </div>
      {data.entered && (
        <button type="button" className={`${s.exit} nodrag`} onClick={() => c.exit()} data-frame-exit="">
          {t("canvas.exit")}
        </button>
      )}
      <Handles />
    </div>
  );
}

/** A frame's name over its top-left corner (as in Figma): the label, else the file's name; a double click renames it. */
function FrameTitle({ id, name, file, label }: { id: string; name: string; file: string; label?: string }) {
  const { t } = useTranslation();
  const c = useCanvasNode();
  if (c.editing === id) return <LabelEditor className={s.frameTitleEdit} initial={label ?? ""} onDone={(v) => c.rename(id, v)} multiline={false} />;
  return (
    <div
      className={s.frameTitle}
      title={`${file}\n${t("canvas.labelHint")}`}
      onDoubleClick={(e) => {
        e.stopPropagation();
        c.setEditing(id);
      }}
    >
      {name}
    </div>
  );
}

export function BlockNode({ id, data, selected }: NodeProps & { data: BlockData }) {
  const c = useCanvasNode();
  const editing = c.editing === id;
  return (
    <div className={s.block} data-shape={data.shape} data-canvas-block={id} data-selected={selected || undefined}>
      <NodeResizer isVisible={!!selected} minWidth={40} minHeight={30} lineClassName={s.resizeLine} handleClassName={s.resizeHandle} onResizeEnd={(_e, p) => c.resize(id, { x: p.x, y: p.y, w: p.width, h: p.height })} />
      {data.shape === "decision" && (
        <svg className={s.diamond} viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
          <polygon points="50,1 99,50 50,99 1,50" vectorEffect="non-scaling-stroke" />
        </svg>
      )}
      {editing ? (
        <LabelEditor className={s.blockEdit} initial={data.label ?? ""} onDone={(v) => c.rename(id, v)} multiline={data.shape === "note"} />
      ) : (
        <div className={s.blockLabel}>{data.label}</div>
      )}
      <Handles />
    </div>
  );
}

/**
 * An inline editor of a label: Enter saves (a note: ⌘Enter, Enter is a new line), Esc cancels, leaving saves. An
 * empty label removes it. `nodrag`: typing and selecting text never moves the node.
 */
function LabelEditor({ initial, onDone, multiline, className }: { initial: string; onDone(value: string | null): void; multiline: boolean; className: string }) {
  const { t } = useTranslation();
  const [value, setValue] = useState(initial);
  const done = useRef(false);
  const finish = (v: string | null) => {
    if (done.current) return;
    done.current = true;
    onDone(v);
  };
  const onKeyDown = (e: ReactKeyboardEvent) => {
    e.stopPropagation();
    if (e.key === "Escape") {
      e.preventDefault();
      finish(initial === "" ? null : initial);
    } else if (e.key === "Enter" && (!multiline || e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      finish(value.trim() === "" ? null : value);
    }
  };
  const props = {
    className: `${className} nodrag nopan nowheel`,
    value,
    "aria-label": t("canvas.label"),
    autoFocus: true,
    onChange: (e: { target: { value: string } }) => setValue(e.target.value),
    onKeyDown,
    onBlur: () => finish(value.trim() === "" ? null : value),
    "data-label-editor": "",
  };
  return multiline ? <textarea {...props} /> : <input {...props} />;
}

/** Where the line from `node`'s center towards `toward` leaves the node's box. */
function borderPoint(node: InternalNode, toward: { x: number; y: number }): { x: number; y: number } {
  const w = node.measured.width ?? node.width ?? 0;
  const h = node.measured.height ?? node.height ?? 0;
  const cx = node.internals.positionAbsolute.x + w / 2;
  const cy = node.internals.positionAbsolute.y + h / 2;
  const dx = toward.x - cx;
  const dy = toward.y - cy;
  if (dx === 0 && dy === 0) return { x: cx, y: cy };
  const scale = Math.min(w / 2 / Math.abs(dx || 1e-9), h / 2 / Math.abs(dy || 1e-9));
  return { x: cx + dx * scale, y: cy + dy * scale };
}

function center(node: InternalNode): { x: number; y: number } {
  const w = node.measured.width ?? node.width ?? 0;
  const h = node.measured.height ?? node.height ?? 0;
  return { x: node.internals.positionAbsolute.x + w / 2, y: node.internals.positionAbsolute.y + h / 2 };
}

/** An edge from border to border along the line between the nodes' centers, its label in the middle. */
export function LabeledEdge({ id, source, target, label, selected, markerEnd, style }: EdgeProps) {
  const c = useCanvasNode();
  const from = useInternalNode(source);
  const to = useInternalNode(target);
  if (!from || !to) return null;
  const a = borderPoint(from, center(to));
  const b = borderPoint(to, center(from));
  const [path, labelX, labelY] = getStraightPath({ sourceX: a.x, sourceY: a.y, targetX: b.x, targetY: b.y });
  const text = typeof label === "string" ? label : "";
  const editing = c.editing === id;
  return (
    <>
      <BaseEdge id={id} path={path} markerEnd={markerEnd} style={style} className={selected ? s.edgeSelected : s.edge} />
      {(text || editing) && (
        <EdgeLabelRenderer>
          <div
            className={`${s.edgeLabel} nodrag nopan`}
            style={{ transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)` }}
            data-edge-label={id}
            onDoubleClick={(e) => {
              e.stopPropagation();
              c.setEditing(id);
            }}
          >
            {editing ? <LabelEditor className={s.edgeEdit} initial={text} onDone={(v) => c.rename(id, v)} multiline={false} /> : text}
          </div>
        </EdgeLabelRenderer>
      )}
    </>
  );
}
