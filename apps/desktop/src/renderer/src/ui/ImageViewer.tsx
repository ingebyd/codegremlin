// One picture large over the whole window (POLISH-180): a dimmed backdrop, the picture centered and fitted to the
// window, «×» at its corner. Escape, a click on the backdrop and «×» close it; focus goes back to where it was (the
// thumbnail that opened it). Rendered into `document.body`, so a box with a transform or a clip (the composer) does
// not hold it, and its events do not reach the handlers of the tree that opened it.
import { useEffect, useRef, type MouseEvent, type ReactNode, type SyntheticEvent } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { X } from "lucide-react";
import { Icon } from "./Icon";
import { useOverlay } from "./overlays";
import s from "./ImageViewer.module.css";

export interface ImageViewerProps {
  /** The picture's URL; null while it is being read, "" when it cannot be. */
  src: string | null;
  /** The file name: the dialog's name and the picture's alt text. */
  name: string;
  onClose(): void;
  /** A right click on the picture (POLISH-212: «Скопировать картинку»); on the note too when it cannot be read. */
  onImageContextMenu?(e: MouseEvent): void;
  /** Drawn inside the viewer, over it (POLISH-212: the picture's menu and note), so focus stays within. */
  children?: ReactNode;
}

/** Events inside the viewer stay in it: React would bubble them to the composer or the row that rendered it. */
const keep = (e: SyntheticEvent) => e.stopPropagation();
const refuseDrop = (e: SyntheticEvent) => {
  e.stopPropagation();
  e.preventDefault();
};

export function ImageViewer({ src, name, onClose, onImageContextMenu, children }: ImageViewerProps) {
  const { t } = useTranslation();
  const close = useRef<HTMLButtonElement>(null);
  // The built-in browser's page hides under it, as under a dialog (BRW-154).
  useOverlay();
  const root = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    close.current?.focus();
    // Whatever takes focus under it later (a field that focuses itself on an update), it comes back here, and Escape
    // closes the viewer wherever focus is.
    const onFocusIn = (e: FocusEvent) => {
      if (root.current && e.target instanceof Node && !root.current.contains(e.target)) close.current?.focus();
    };
    const onEscape = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      closeRef.current();
    };
    document.addEventListener("focusin", onFocusIn);
    document.addEventListener("keydown", onEscape, true);
    return () => {
      document.removeEventListener("focusin", onFocusIn);
      document.removeEventListener("keydown", onEscape, true);
      opener?.focus();
    };
  }, []);
  return createPortal(
    <div
      ref={root}
      className={s.viewer}
      role="dialog"
      aria-modal="true"
      aria-label={name}
      data-testid="image-viewer"
      onPointerDown={keep}
      onMouseDown={(e) => {
        e.stopPropagation();
        // A press on the picture or the backdrop keeps focus inside: Escape and Tab still reach the viewer.
        if (!close.current?.contains(e.target as Node)) e.preventDefault();
      }}
      // Files dragged over it go nowhere: not to the composer's drop under it, not to the page.
      onDragEnter={refuseDrop}
      onDragOver={(e) => {
        refuseDrop(e);
        e.dataTransfer.dropEffect = "none";
      }}
      onDragLeave={keep}
      onDrop={refuseDrop}
      onClick={(e) => {
        e.stopPropagation();
        // The backdrop only: a click on the picture leaves it open.
        if (e.target === e.currentTarget) onClose();
      }}
      onKeyDown={(e) => {
        e.stopPropagation();
        // The only stop inside: Tab never leaves the viewer for the window under it (Escape: the listener above).
        if (e.key === "Tab") {
          e.preventDefault();
          close.current?.focus();
        }
      }}
    >
      <div className={s.frame}>
        {src ? (
          <img className={s.image} src={src} alt={t("images.alt", { name })} onContextMenu={onImageContextMenu} />
        ) : (
          <span className={s.note} onContextMenu={src === "" ? onImageContextMenu : undefined}>
            {src === null ? t("images.loading") : t("images.missing", { name })}
          </span>
        )}
        <button ref={close} type="button" className={s.close} aria-label={t("images.close")} title={t("images.close")} onClick={onClose}>
          <Icon icon={X} size={16} />
        </button>
      </div>
      {children}
    </div>,
    document.body,
  );
}
