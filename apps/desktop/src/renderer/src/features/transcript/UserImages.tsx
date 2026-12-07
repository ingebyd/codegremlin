// The pictures of a user message (POLISH-176): thumbnails over the bubble, a click opens one in the viewer over the
// window (`ImageViewer`, POLISH-180). A picture a snapshot sent without its data (over the transcript's images budget)
// is read from the daemon (`image.read`) when it comes near the view or is opened, two at a time, kept for the open
// session only. The images an `image_generate` call saved in the session (IMG-203) are the same thumbnails
// (`ImageThumbs`), under the tool's row.
import { useEffect, useRef, useState, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import type { UserImage } from "@code-gremlin/client";
import { readCached } from "./imageReads";
import { shownPicture, useImageMenu, useReadPicture } from "./ImageCopy";
import { useDaemonClient, useDaemonState } from "@code-gremlin/client/react";
import { ImageViewer } from "@/ui/ImageViewer";
import s from "./Transcript.module.css";

/**
 * Whether the element is near the visible part of the window (always true where that cannot be told): a picture read
 * from the daemon is held only while it is, so a long transcript keeps no more than the cache does.
 */
function useNearView(ref: RefObject<Element | null>, enabled: boolean): boolean {
  const [near, setNear] = useState(() => typeof IntersectionObserver !== "function");
  useEffect(() => {
    if (!enabled || !ref.current || typeof IntersectionObserver !== "function") return;
    const io = new IntersectionObserver((entries) => {
      const last = entries.at(-1);
      if (last) setNear(last.isIntersecting);
    }, { rootMargin: "400px" });
    io.observe(ref.current);
    return () => io.disconnect();
  }, [enabled, ref]);
  return near;
}

/**
 * The picture's `data:` URL: its own data, or the daemon's for one sent without, read once `wanted` (near the view, or
 * opened). Null while it is not read yet, "" when it cannot be.
 */
/** A picture of the session's images folder: a user's or one a tool saved, by its name; `data` absent: read it. */
export interface SessionPicture {
  name: string;
  mimeType: string;
  data?: string;
}

function useImageSrc(image: SessionPicture, wanted = true): string | null {
  const client = useDaemonClient();
  const sessionId = useDaemonState((st) => st.transcript?.sessionId ?? null);
  const own = image.data ? `data:${image.mimeType};base64,${image.data}` : null;
  const [src, setSrc] = useState<string | null>(own);
  useEffect(() => {
    if (own) {
      setSrc(own);
      return;
    }
    if (!sessionId) {
      setSrc("");
      return;
    }
    setSrc(null);
    if (!wanted) return;
    let live = true;
    void readCached(client, sessionId, image.name).then((url) => {
      if (live) setSrc(url);
    });
    return () => {
      live = false;
    };
  }, [own, sessionId, image.name, client, wanted]);
  return src;
}

export function UserImages({ images }: { images: readonly UserImage[] }) {
  return <ImageThumbs images={images} className={s.userImages} />;
}

/** Thumbnails of session pictures in a row; a click opens one in the viewer. `className`: the row's own layout. */
export function ImageThumbs({ images, className }: { images: readonly SessionPicture[]; className?: string }) {
  const [open, setOpen] = useState<SessionPicture | null>(null);
  return (
    <div className={className}>
      {images.map((img, i) => (
        <Thumb key={`${img.name}-${i}`} image={img} onOpen={() => setOpen(img)} />
      ))}
      {open && <UserImageViewer image={open} onClose={() => setOpen(null)} />}
    </div>
  );
}

function Thumb({ image, onOpen }: { image: SessionPicture; onOpen(): void }) {
  const { t } = useTranslation();
  const box = useRef<HTMLButtonElement>(null);
  const near = useNearView(box, !image.data);
  const src = useImageSrc(image, near);
  // «Скопировать картинку» (POLISH-212): on a drawn thumbnail, and on one that could not be read (it is read again).
  const menu = useImageMenu(src === null ? null : shownPicture(image, src), { read: useReadPicture() });
  if (src === "") {
    return (
      <span className={s.userImageMissing} data-testid="user-image-missing" onContextMenu={menu.onContextMenu}>
        {t("images.missing", { name: image.name })}
        {menu.layer}
      </span>
    );
  }
  return (
    <>
      <button ref={box} type="button" className={s.userImageButton} aria-label={t("images.open", { name: image.name })} title={image.name} onClick={(e) => {
          // Focus comes back here when the viewer closes, a click on macOS does not always give it.
          e.currentTarget.focus();
          onOpen();
        }} onContextMenu={menu.onContextMenu} disabled={src === null}>
        {src ? <img className={s.userImageThumb} src={src} alt={t("images.alt", { name: image.name })} /> : <span className={s.userImageLoading}>{t("images.loading")}</span>}
      </button>
      {menu.layer}
    </>
  );
}

/** One picture of a message in the viewer: its data, or the daemon's once read. */
function UserImageViewer({ image, onClose }: { image: SessionPicture; onClose(): void }) {
  const src = useImageSrc(image);
  const menu = useImageMenu(src === null ? null : shownPicture(image, src), { read: useReadPicture(), portal: false });
  return (
    <ImageViewer src={src} name={image.name} onClose={onClose} onImageContextMenu={menu.onContextMenu}>
      {menu.layer}
    </ImageViewer>
  );
}
