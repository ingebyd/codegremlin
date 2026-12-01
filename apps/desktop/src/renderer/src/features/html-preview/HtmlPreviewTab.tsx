// «Просмотр» of the right panel (DES-144): an HTML file of the session's drawings root in an isolated iframe. Main
// reads and checks the file (only inside the root, `src/main/htmlPreview.ts`) and serves a snapshot of its text from
// `gremlin-preview://` with a policy of its own (a `srcdoc` frame would inherit the app page's `script-src 'self'` and
// block the page's inline scripts). The frame is sandboxed to `allow-scripts` alone, and the snapshot's header says
// the same: an opaque origin (no `allow-same-origin`), so the page's scripts run but reach neither the app's page, its
// storage nor `window.agent`; no top navigation, no popups, no forms, no modals; the app's preload never runs in a frame. The file is checked every second and the frame takes the
// new text when it changed. The width switch lays the page out as a phone, a tablet or a desktop, scaled down to fit.
// «PNG» / «PDF» (DES-145) ask main to save the page: main reads the file again inside the root, renders it in a hidden
// window with the same isolation at the switch's width, and asks where to save; a cancel says nothing, an error says why.
// «Комментарии» (DES-146) turns comment mode on: a click picks an element, a stroke the elements inside it (the bridge
// main injects into the served snapshot only), a small editor takes the comment, pins keep them over the page, and
// each comment waits in the queue over the session's composer until its next message carries it (DES-149, `comments/`).
// The toolbar (DES-149): the file's row (name, size, close), then the tools in groups with separators: view, comments,
// export, file.
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ExternalLink, FileDown, FolderSearch, Globe, ImageDown, MessageSquarePlus, Monitor, RotateCw, Smartphone, Tablet, X, type LucideIcon } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { HtmlExportError, HtmlExportFormat, HtmlPreviewError, HtmlPreviewRead, HtmlPreviewStat } from "../../../../shared/api";
import { panelActions, type PreviewTarget } from "@/features/right-panel/panelStore";
import { browserAvailable } from "@/features/browser/store";
import { useBytes } from "@/features/transcript/ToolCallRow";
import { Icon, IconButton } from "@/ui";
import { CommentsBar, CommentsLayer, usePreviewComments } from "./comments/PreviewComments";
import { fileName } from "./path";
import s from "./HtmlPreview.module.css";

/** The frame's sandbox: scripts only (see the file's head). Never add `allow-same-origin` or `allow-top-navigation`. */
export const PREVIEW_SANDBOX = "allow-scripts";

/** Layout widths of the switch, CSS px. */
export const PREVIEW_WIDTHS = { phone: 390, tablet: 820, desktop: 1280 } as const;
export type PreviewWidth = keyof typeof PREVIEW_WIDTHS;
/**
 * Viewport heights of the device presets, CSS px (DES-146): a phone and a tablet are laid out at exactly that size (the
 * page scrolls inside, as on the device) and scaled down uniformly to fit; the desktop fills the panel's height.
 */
export const PREVIEW_HEIGHTS: Record<PreviewWidth, number | null> = { phone: 844, tablet: 1180, desktop: null };
const WIDTH_MODES = Object.keys(PREVIEW_WIDTHS) as PreviewWidth[];
/** The switch's icons; the words stay as the tooltips and the accessible names. */
const WIDTH_ICONS: Record<PreviewWidth, LucideIcon> = { phone: Smartphone, tablet: Tablet, desktop: Monitor };

/** How often the open preview checks its file for changes. */
export const PREVIEW_POLL_MS = 1000;

type ErrorCode = HtmlPreviewError | "unavailable";
/** How the last export went: under way, saved, or why not (a cancel leaves nothing). */
type ExportNote = { status: "working"; format: HtmlExportFormat } | { status: "saved"; name: string } | { status: "error"; code: Exclude<HtmlExportError, "canceled"> | "unavailable"; size?: number };
/** A «Сохранено» note goes away after this long, ms. */
export const EXPORT_NOTE_MS = 4000;
const EXPORT_FORMATS: HtmlExportFormat[] = ["png", "pdf"];
const EXPORT_ICONS: Record<HtmlExportFormat, LucideIcon> = { png: ImageDown, pdf: FileDown };
type View =
  | { status: "loading" }
  | { status: "ready"; url: string; path: string; size: number; mtimeMs: number }
  | { status: "error"; code: ErrorCode; size?: number };

export function HtmlPreviewTab({ target }: { target: PreviewTarget }) {
  const { t } = useTranslation();
  const bytes = useBytes();
  const [view, setView] = useState<View>({ status: "loading" });
  const [mode, setMode] = useState<PreviewWidth>("desktop");
  // A new key loads the frame again with the same text («Обновить»).
  const [frameKey, setFrameKey] = useState(0);
  const frame = useRef<HTMLIFrameElement>(null);
  // What the last read found (a version, or why not), and the latest load asked (an older answer never replaces a newer
  // one). A check that finds the same skips the read; any other (a change, a failure, a recovery) reads again.
  const shown = useRef<string | null>(null);
  const seq = useRef(0);
  // The user opened this file: the frame takes the focus once it loads, so the arrows turn a deck's slides.
  const focusOnLoad = useRef(true);
  const { sessionId, path } = target;
  const [exportNote, setExportNote] = useState<ExportNote | null>(null);
  // Comments belong to the file main resolved (another spelling of its path finds them too).
  const comments = usePreviewComments(frame, sessionId, view.status === "ready" ? view.path : path, path);
  const area = useAreaBox();
  // The file the note is about: another file's preview drops it, and an answer for the old file is not shown.
  const exportSeq = useRef(0);
  useEffect(() => {
    exportSeq.current++;
    setExportNote(null);
  }, [sessionId, path]);
  useEffect(() => {
    if (exportNote?.status !== "saved") return;
    const id = setTimeout(() => setExportNote(null), EXPORT_NOTE_MS);
    return () => clearTimeout(id);
  }, [exportNote]);
  const exportAs = async (format: HtmlExportFormat) => {
    const api = window.agent?.htmlPreview;
    if (!api) {
      setExportNote({ status: "error", code: "unavailable" });
      return;
    }
    const n = ++exportSeq.current;
    setExportNote({ status: "working", format });
    const r = await api.export(sessionId, path, format, PREVIEW_WIDTHS[mode]).catch(() => null);
    if (n !== exportSeq.current) return;
    if (!r) setExportNote({ status: "error", code: "render_failed" });
    else if (r.ok) setExportNote({ status: "saved", name: fileName(r.path) });
    else if (r.code === "canceled") setExportNote(null);
    else setExportNote({ status: "error", code: r.code, ...(r.size !== undefined ? { size: r.size } : {}) });
  };

  const load = useCallback(async () => {
    const api = window.agent?.htmlPreview;
    if (!api) {
      setView({ status: "error", code: "unavailable" });
      return;
    }
    const n = ++seq.current;
    const r = await api.read(sessionId, path).catch(() => null);
    if (n !== seq.current) return;
    if (!r) {
      shown.current = null;
      setView({ status: "error", code: "missing" });
      return;
    }
    shown.current = versionKey(r);
    if (!r.ok) {
      setView({ status: "error", code: r.code, ...(r.size !== undefined ? { size: r.size } : {}) });
      return;
    }
    setView({ status: "ready", url: r.url, path: r.path, size: r.size, mtimeMs: r.mtimeMs });
  }, [sessionId, path]);

  // The file, now and whenever it changes.
  useEffect(() => {
    shown.current = null;
    focusOnLoad.current = true;
    setView({ status: "loading" });
    void load();
    const api = window.agent?.htmlPreview;
    if (!api) return;
    let busy = false;
    // A check still under way when the file changes (another card) never reads for the old one.
    let gone = false;
    const id = setInterval(() => {
      if (busy) return;
      busy = true;
      api
        .stat(sessionId, path)
        .then((st) => {
          if (gone) return;
          // Changed, appeared, went away, or failed otherwise: read again (a failure shows as such).
          if (versionKey(st) !== shown.current) return load();
        })
        .catch(() => undefined)
        .finally(() => {
          busy = false;
        });
    }, PREVIEW_POLL_MS);
    return () => {
      gone = true;
      clearInterval(id);
      seq.current++;
    };
  }, [sessionId, path, load]);

  const name = fileName(path);
  const api = window.agent?.htmlPreview;
  return (
    <div className={s.root} role="tabpanel" data-html-preview="">
      {/* The file's row (its name, its size, «×»), then the tools in groups (DES-149): view, comments, export, file. */}
      <div className={s.toolbar}>
        <div className={s.fileRow}>
          <span className={s.fileName} title={path}>
            {name}
          </span>
          {view.status === "ready" && (
            <span className={s.fileMeta} title={t("htmlToolbar.fileSize")} data-file-size="">
              {bytes(view.size)}
            </span>
          )}
          <IconButton icon={X} size={22} label={t("htmlPreview.close")} title={t("htmlPreview.close")} onClick={() => panelActions.closePreview()} />
        </div>
        <div className={s.groups} data-preview-actions="">
          <div className={s.group} role="group" aria-label={t("htmlToolbar.view")} data-toolbar-group="view">
            <div className={s.widths} role="radiogroup" aria-label={t("htmlPreview.width")}>
              {WIDTH_MODES.map((w) => (
                <button
                  key={w}
                  type="button"
                  role="radio"
                  aria-checked={mode === w}
                  aria-label={t(`htmlPreview.widths.${w}`)}
                  title={t(`htmlPreview.widths.${w}`)}
                  data-width-mode={w}
                  className={mode === w ? `${s.width} ${s.widthActive}` : s.width}
                  onClick={() => setMode(w)}
                >
                  <Icon icon={WIDTH_ICONS[w]} size={14} />
                </button>
              ))}
            </div>
            <span className={s.viewportSize} title={t("htmlToolbar.viewportSize")} data-preview-size="">
              {PREVIEW_WIDTHS[mode]} × {PREVIEW_HEIGHTS[mode] ?? (area.box.h > 0 ? Math.round(area.box.h / fitScale(area.box, PREVIEW_WIDTHS[mode], null)) : "…")}
            </span>
          </div>
          <span className={s.separator} aria-hidden="true" />
          <div className={s.group} role="group" aria-label={t("htmlToolbar.tools")} data-toolbar-group="tools">
            <IconButton
              icon={MessageSquarePlus}
              size={22}
              label={t("htmlComments.toggle")}
              title={t("htmlComments.toggleHint")}
              active={comments.on}
              disabled={view.status !== "ready"}
              onClick={() => comments.setOn(!comments.on)}
              data-comments-toggle=""
            />
          </div>
          <span className={s.separator} aria-hidden="true" />
          <div className={s.group} role="group" aria-label={t("htmlToolbar.export")} data-toolbar-group="export">
            {EXPORT_FORMATS.map((f) => (
              <IconButton
                key={f}
                icon={EXPORT_ICONS[f]}
                size={22}
                label={t(`htmlExport.${f}Hint`)}
                title={t(`htmlExport.${f}Hint`)}
                disabled={!api || view.status !== "ready" || exportNote?.status === "working"}
                onClick={() => void exportAs(f)}
                data-export={f}
              />
            ))}
          </div>
          <span className={s.separator} aria-hidden="true" />
          <div className={s.group} role="group" aria-label={t("htmlToolbar.file")} data-toolbar-group="file">
            <IconButton
              icon={RotateCw}
              size={22}
              label={t("htmlPreview.refresh")}
              title={t("htmlPreview.refresh")}
              onClick={() => {
                setFrameKey((k) => k + 1);
                void load();
              }}
            />
            <IconButton icon={ExternalLink} size={22} label={t("htmlPreview.openInBrowser")} title={t("htmlPreview.openInBrowser")} disabled={!api} onClick={() => void api?.openInBrowser(sessionId, path)} />
            {/* BRW-158: the drawing in the «Браузер» tab, without network; the panel follows once main opened it. */}
            <IconButton
              icon={Globe}
              size={22}
              label={t("htmlPreviewApp.openInApp")}
              title={t("htmlPreviewApp.openInApp")}
              disabled={!api?.openInAppBrowser || !browserAvailable()}
              onClick={() => void api?.openInAppBrowser?.(sessionId, path).then((ok) => ok && panelActions.showBrowser())}
            />
            <IconButton icon={FolderSearch} size={22} label={t("htmlPreview.reveal")} title={t("htmlPreview.reveal")} disabled={!api} onClick={() => void api?.reveal(sessionId, path)} />
          </div>
        </div>
      </div>
      {exportNote && (
        <div className={exportNote.status === "error" ? `${s.exportNote} ${s.exportError}` : s.exportNote} role={exportNote.status === "error" ? "alert" : "status"} data-export-note={exportNote.status}>
          {exportNote.status === "working"
            ? t("htmlExport.working", { format: t(`htmlExport.${exportNote.format}`) })
            : exportNote.status === "saved"
              ? t("htmlExport.saved", { name: exportNote.name })
              : t(`htmlExport.errors.${exportNote.code}`, { size: exportNote.size !== undefined ? bytes(exportNote.size) : "" })}
        </div>
      )}
      {view.status === "ready" && <CommentsBar state={comments} />}
      <Stage area={area} width={PREVIEW_WIDTHS[mode]} height={PREVIEW_HEIGHTS[mode]} overlay={view.status === "ready" ? (scale, box) => <CommentsLayer state={comments} scale={scale} box={box} /> : undefined}>
        {view.status === "ready" ? (
          <iframe
            key={frameKey}
            ref={frame}
            className={s.frame}
            title={t("htmlPreview.frame", { name })}
            sandbox={PREVIEW_SANDBOX}
            src={view.url}
            referrerPolicy="no-referrer"
            allow=""
            onLoad={() => {
              if (!focusOnLoad.current) return;
              focusOnLoad.current = false;
              frame.current?.focus();
            }}
          />
        ) : view.status === "loading" ? (
          <div className={s.note}>{t("htmlPreview.loading")}</div>
        ) : (
          <div className={s.note} role="alert">
            {t(`htmlPreview.errors.${view.code}`, { size: view.size !== undefined ? bytes(view.size) : "" })}
          </div>
        )}
      </Stage>
    </div>
  );
}

/** What a check or a read found, comparable between the two: the version of the file, or the reason it is not shown. */
function versionKey(r: HtmlPreviewStat | HtmlPreviewRead): string {
  return r.ok ? `ok:${r.size}:${r.mtimeMs}` : `error:${r.code}:${r.size ?? ""}`;
}

/** The area under the toolbar and its size (0 before it is measured, and with no layout, as in tests). */
function useAreaBox() {
  const ref = useRef<HTMLDivElement>(null);
  const [box, setBox] = useState<{ w: number; h: number }>({ w: 0, h: 0 });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => setBox({ w: el.clientWidth, h: el.clientHeight });
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return { ref, box };
}

/**
 * The scale of a page `width` x `height` (null: as tall as the area) in the area: never up, down to fit the width, and
 * the height too for a device; 1 before the area is measured.
 */
export function fitScale(box: { w: number; h: number }, width: number, height: number | null): number {
  if (box.w <= 0) return 1;
  const byWidth = box.w / width;
  return Math.min(1, height !== null && box.h > 0 ? Math.min(byWidth, box.h / height) : byWidth);
}

/**
 * The area under the toolbar: the page laid out `width` wide and scaled down uniformly to fit. A device (`height`)
 * keeps its viewport, centered; the desktop is as tall as the area. `overlay` draws over the page in the sheet's own
 * pixels (the comments' pins, DES-146), mapped through the same scale.
 */
function Stage({
  area,
  width,
  height,
  children,
  overlay,
}: {
  area: ReturnType<typeof useAreaBox>;
  width: number;
  height: number | null;
  children: ReactNode;
  overlay?: (scale: number, box: { w: number; h: number }) => ReactNode;
}) {
  const { box } = area;
  const scale = fitScale(box, width, height);
  const pageH = height ?? (box.h > 0 ? box.h / scale : undefined);
  const sheetH = pageH !== undefined ? pageH * scale : undefined;
  return (
    <div ref={area.ref} className={height !== null ? `${s.stage} ${s.stageDevice}` : s.stage}>
      <div className={s.sheet} style={{ width: width * scale, height: sheetH }} data-width={width} data-height={height ?? undefined} data-scale={scale}>
        <div className={s.scaled} style={{ width, height: pageH, transform: scale === 1 ? undefined : `scale(${scale})` }}>
          {children}
        </div>
        {overlay?.(scale, { w: box.w > 0 ? width * scale : 0, h: sheetH ?? 0 })}
      </div>
    </div>
  );
}
