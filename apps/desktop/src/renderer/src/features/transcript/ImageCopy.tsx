// «Скопировать картинку» (POLISH-212): a right click on a chat picture (a tool's saved image, an MCP result image, a
// user's picture, the picture in the viewer) opens a menu of one item. It puts the whole picture on the macOS clipboard
// as an image: its own data, or the daemon's read by name (`image.read`) for one the chat holds without. Main writes the
// clipboard (`window.agent.copyImage`, PNG or JPEG bytes only: a GIF or a WebP becomes a PNG here first). A short note
// at the pointer says it is copied, or that the picture is gone.
import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { Copy } from "lucide-react";
import { useDaemonClient, useDaemonState } from "@code-gremlin/client/react";
import { Menu } from "@/ui";
import { useOverlay } from "@/ui/overlays";
import { MAX_CLIPBOARD_IMAGE_BYTES, MAX_CLIPBOARD_IMAGE_PIXELS } from "../../../../shared/imageClipboardLimits";
import { readImageData } from "./imageReads";
import type { SessionPicture } from "./UserImages";
import s from "./Transcript.module.css";

export type CopyOutcome = "copied" | "missing" | "failed";

/** Types main writes as they are; others go as a PNG. */
const CLIPBOARD_TYPES = new Set(["image/png", "image/jpeg"]);
/** Room kept between the menu or the note and the window edge. */
const EDGE = 8;
/** How long the note stays: a success is short, a failure is read. */
const NOTE_MS: Record<CopyOutcome, number> = { copied: 1600, missing: 4000, failed: 4000 };
/** How much of a GIF or a WebP is decoded at a time while its header is read for the size, in base64 characters. */
const WINDOW_CHARS = 64 * 1024;
/** The longest `data:<type>;base64,` prefix looked at: only the prefix of a data URL is parsed, never its data. */
const PREFIX_CHARS = 256;

/**
 * Base64 data read byte by byte, a window decoded at a time: a GIF's extensions before its first frame may be long, and
 * only the bytes walked over are decoded, never the whole picture at once.
 */
class Base64Bytes {
  readonly length: number;
  private start = 0;
  private window = new Uint8Array(0);
  constructor(private readonly data: string) {
    const pad = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
    this.length = Math.max(0, Math.floor((data.length * 3) / 4) - pad);
  }
  /** The byte at `i`; undefined past the end or where the data is not base64. */
  at(i: number): number | undefined {
    if (i < 0 || i >= this.length) return undefined;
    if (i < this.start || i >= this.start + this.window.length) {
      const group = Math.floor(i / 3);
      let chars = this.data.slice(group * 4, group * 4 + WINDOW_CHARS);
      if (chars.length % 4 !== 0) chars += "=".repeat(4 - (chars.length % 4));
      let bin = "";
      try {
        bin = atob(chars);
      } catch {
        return undefined;
      }
      this.window = new Uint8Array(bin.length);
      for (let k = 0; k < bin.length; k++) this.window[k] = bin.charCodeAt(k);
      this.start = group * 3;
    }
    return this.window[i - this.start];
  }
  ascii(i: number, text: string): boolean {
    return [...text].every((c, k) => this.at(i + k) === c.charCodeAt(0));
  }
  /** Little-endian unsigned of `n` bytes at `i`; undefined when they are not all there. */
  le(i: number, n: number): number | undefined {
    let v = 0;
    for (let k = 0; k < n; k++) {
      const byte = this.at(i + k);
      if (byte === undefined) return undefined;
      v += byte * 2 ** (8 * k);
    }
    return v;
  }
}

/**
 * The size of a GIF or a WebP (base64) from its header, before anything decodes it; null when the header does not say.
 * A GIF: its logical screen, or its first frame when that reaches further (Chromium then grows the screen to it).
 */
export function pictureSize(mimeType: string, data: string): { width: number; height: number } | null {
  const b = new Base64Bytes(data);
  if (mimeType === "image/gif") {
    if (!b.ascii(0, "GIF87a") && !b.ascii(0, "GIF89a")) return null;
    const sw = b.le(6, 2);
    const sh = b.le(8, 2);
    const packed = b.at(10);
    if (sw === undefined || sh === undefined || packed === undefined) return null;
    let at = 13 + (packed & 0x80 ? 3 * 2 ** ((packed & 7) + 1) : 0);
    // Extensions (0x21, a label, sub-blocks up to an empty one) until the first image descriptor (0x2C).
    for (;;) {
      const tag = b.at(at);
      if (tag === 0x2c) {
        const [left, top, w, h] = [b.le(at + 1, 2), b.le(at + 3, 2), b.le(at + 5, 2), b.le(at + 7, 2)];
        if (left === undefined || top === undefined || w === undefined || h === undefined) return null;
        return { width: Math.max(sw, left + w), height: Math.max(sh, top + h) };
      }
      if (tag !== 0x21) return null;
      at += 2;
      for (;;) {
        const len = b.at(at);
        if (len === undefined) return null;
        at += len + 1;
        if (len === 0) break;
      }
    }
  }
  if (mimeType === "image/webp") {
    if (!b.ascii(0, "RIFF") || !b.ascii(8, "WEBP")) return null;
    if (b.ascii(12, "VP8X")) {
      const w = b.le(24, 3);
      const h = b.le(27, 3);
      return w === undefined || h === undefined ? null : { width: w + 1, height: h + 1 };
    }
    if (b.ascii(12, "VP8L")) {
      const bits = b.le(21, 4);
      if (b.at(20) !== 0x2f || bits === undefined) return null;
      return { width: (bits % 2 ** 14) + 1, height: (Math.floor(bits / 2 ** 14) % 2 ** 14) + 1 };
    }
    if (b.ascii(12, "VP8 ")) {
      const w = b.le(26, 2);
      const h = b.le(28, 2);
      if (b.at(23) !== 0x9d || b.at(24) !== 0x01 || b.at(25) !== 0x2a || w === undefined || h === undefined) return null;
      return { width: w & 0x3fff, height: h & 0x3fff };
    }
  }
  return null;
}

/** A `data:<type>;base64,<data>` URL's type and data: only its prefix is parsed, the data is not scanned. */
function dataUrlParts(url: string): { mimeType: string; data: string } | null {
  const m = /^data:([^;,]+);base64,/.exec(url.slice(0, PREFIX_CHARS));
  if (!m || url.length === m[0].length) return null;
  return { mimeType: m[1]!, data: url.slice(m[0].length) };
}

/** A blob's bytes as base64. */
function blobBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const parts = typeof reader.result === "string" ? dataUrlParts(reader.result) : null;
      if (parts) resolve(parts.data);
      else reject(new Error("cannot encode the picture"));
    };
    reader.onerror = () => reject(reader.error ?? new Error("cannot encode the picture"));
    reader.readAsDataURL(blob);
  });
}

/**
 * The picture redrawn as a PNG (a GIF's first frame); throws when it cannot be, or when main would refuse it: more
 * pixels than it decodes (checked from the header, before the picture is decoded here) or more bytes than it takes
 * (checked on the encoded PNG, before it becomes base64 and goes over IPC). Null when `stale` says a later copy was
 * asked for: nothing more is decoded or drawn for it.
 */
async function toPng(mimeType: string, data: string, stale: () => boolean): Promise<string | null> {
  const size = pictureSize(mimeType, data);
  if (!size || size.width === 0 || size.height === 0) throw new Error("cannot read the picture's size");
  if (size.width * size.height > MAX_CLIPBOARD_IMAGE_PIXELS) throw new Error("the picture is too large");
  const img = new Image();
  img.src = `data:${mimeType};base64,${data}`;
  await img.decode();
  // A later copy was asked for while this one decoded: no canvas for a picture that will not be written.
  if (stale()) return null;
  if (img.naturalWidth * img.naturalHeight > MAX_CLIPBOARD_IMAGE_PIXELS) throw new Error("the picture is too large");
  const canvas = document.createElement("canvas");
  canvas.width = img.naturalWidth;
  canvas.height = img.naturalHeight;
  try {
    const ctx = canvas.getContext("2d");
    if (!ctx || canvas.width === 0 || canvas.height === 0) throw new Error("cannot draw the picture");
    ctx.drawImage(img, 0, 0);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
    // Superseded while it encoded: no base64 of it, and no failure shown for a copy no longer wanted.
    if (stale()) return null;
    if (!blob) throw new Error("cannot encode the picture");
    if (blob.size > MAX_CLIPBOARD_IMAGE_BYTES) throw new Error("the picture is too large");
    return await blobBase64(blob);
  } finally {
    // The canvas's pixels are let go now, not when it is collected.
    canvas.width = 0;
    canvas.height = 0;
  }
}

/** Reads a picture of the open session by name (`image.read`); throws when it cannot be. */
export type ReadPicture = (name: string) => Promise<{ mimeType: string; data: string }>;

/** `ReadPicture` for the open session; inside the daemon's provider only. */
export function useReadPicture(): ReadPicture {
  const client = useDaemonClient();
  const sessionId = useDaemonState((st) => st.transcript?.sessionId ?? null);
  return async (name) => {
    if (!sessionId) throw new Error("no open session");
    return readImageData(client, sessionId, name);
  };
}

/**
 * The latest copy asked for, over all pictures: one that finishes its read or conversion after a later one was asked
 * for writes nothing, so the clipboard holds the last picture the user picked.
 */
let latestCopy = 0;
/**
 * Conversions to PNG one after another: each holds a full-size canvas, and one asked for while another runs waits, then
 * does nothing when a later copy was asked for meanwhile.
 */
let conversions: Promise<unknown> = Promise.resolve();
/** Writes to the clipboard one after another, in the order they were asked for: the last one asked is the last one written. */
let writes: Promise<unknown> = Promise.resolve();

/** The picture as the element shows it: its data taken from a loaded `data:` URL, so a copy reads nothing again. */
export function shownPicture(image: SessionPicture, src: string | null): SessionPicture {
  if (image.data || !src) return image;
  // Called on every render of a thumbnail: the URL's prefix only, never a scan of its data.
  const parts = dataUrlParts(src);
  return parts ? { ...image, ...parts } : image;
}

/** Copies a picture: its own data, or the one `read` gives by name; `superseded` when a later copy was asked for. */
export async function copyPicture(image: SessionPicture, read?: ReadPicture): Promise<CopyOutcome | "superseded"> {
  const ticket = ++latestCopy;
  let picture: { mimeType: string; data: string };
  if (image.data) picture = { mimeType: image.mimeType, data: image.data };
  else {
    if (!read) return "missing";
    try {
      picture = await read(image.name);
    } catch {
      return ticket === latestCopy ? "missing" : "superseded";
    }
  }
  const copyImage = window.agent?.copyImage;
  if (!copyImage) return "failed";
  try {
    if (!CLIPBOARD_TYPES.has(picture.mimeType)) {
      const { mimeType, data } = picture;
      const stale = () => ticket !== latestCopy;
      const conversion = conversions.then(() => (stale() ? null : toPng(mimeType, data, stale)));
      // The queue keeps no result: a finished PNG is held by this copy only.
      conversions = conversion.then(
        () => undefined,
        () => undefined,
      );
      const png = await conversion;
      if (png === null) return "superseded";
      picture = { mimeType: "image/png", data: png };
    }
    if (ticket !== latestCopy) return "superseded";
    const { mimeType, data } = picture;
    const write = writes.then(() => copyImage(mimeType, data));
    writes = write.catch(() => undefined);
    const r = await write;
    return r.ok ? "copied" : "failed";
  } catch {
    return "failed";
  }
}

type Point = { x: number; y: number };

/**
 * The menu of a chat picture: `onContextMenu` for the element that shows it, `layer` (the menu and the note) to render
 * beside it. `read`: how to get a picture the chat holds without data (none: the picture always has its own).
 * `portal`: into `document.body` (a thumbnail in the transcript); false inside the viewer, whose focus trap would
 * otherwise take the focus back from the menu.
 */
export function useImageMenu(image: SessionPicture | null, { read, portal = true }: { read?: ReadPicture; portal?: boolean } = {}): { onContextMenu(e: MouseEvent): void; layer: ReactNode } {
  const [menu, setMenu] = useState<Point | null>(null);
  const [note, setNote] = useState<(Point & { outcome: CopyOutcome | "pending"; name: string }) | null>(null);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  useEffect(() => {
    if (!note || note.outcome === "pending") return;
    const timer = setTimeout(() => setNote(null), NOTE_MS[note.outcome]);
    return () => clearTimeout(timer);
  }, [note]);

  const onContextMenu = (e: MouseEvent) => {
    if (!image) return;
    e.preventDefault();
    e.stopPropagation();
    setNote(null);
    setMenu({ x: e.clientX, y: e.clientY });
  };
  const pick = () => {
    if (!image || !menu) return;
    const at = menu;
    setMenu(null);
    if (!image.data) setNote({ ...at, outcome: "pending", name: image.name });
    void copyPicture(image, read).then((outcome) => {
      if (!live.current) return;
      setNote(outcome === "superseded" ? null : { ...at, outcome, name: image.name });
    });
  };

  const content = (
    <>
      {menu && <ImageMenu at={menu} onCopy={pick} onClose={() => setMenu(null)} />}
      {note && <CopyNote at={note} outcome={note.outcome} name={note.name} />}
    </>
  );
  const layer = menu || note ? (portal ? createPortal(content, document.body) : content) : null;
  return { onContextMenu, layer };
}

/**
 * Keeps a fixed box at the point inside the window: shifted left or up when it would cross the edge, measured again
 * when `content` changes (a note's text). `leftward`: the box ends at the point instead of starting there (the note:
 * it stays over the chat the pointer is in, not over the built-in browser's native page on the right).
 */
function useInWindow(at: Point, content?: string, leftward = false) {
  const box = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState(at);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const x = Math.max(EDGE, Math.min(leftward ? at.x - el.offsetWidth : at.x, window.innerWidth - el.offsetWidth - EDGE));
    const y = Math.max(EDGE, Math.min(at.y, window.innerHeight - el.offsetHeight - EDGE));
    setPos((p) => (p.x === x && p.y === y ? p : { x, y }));
  }, [at.x, at.y, content]);
  return { box, pos };
}

function ImageMenu({ at, onCopy, onClose }: { at: Point; onCopy(): void; onClose(): void }) {
  const { t } = useTranslation();
  const { box, pos } = useInWindow(at);
  // The built-in browser's page is a native view over the window: it hides while the menu is open, as under a dialog.
  useOverlay();
  const opener = useRef(document.activeElement instanceof HTMLElement ? document.activeElement : null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    const close = () => closeRef.current();
    const onDown = (e: PointerEvent) => {
      if (box.current && !box.current.contains(e.target as Node)) close();
    };
    // On the window, in the capture phase: before the viewer's own Escape (on the document) closes the viewer too.
    const onEscape = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      close();
      if (opener.current?.isConnected) opener.current.focus();
    };
    // Focus leaving the menu (Tab in the viewer moves it to «×»): Enter must not pick an item it no longer shows.
    const onFocusOut = (e: FocusEvent) => {
      if (box.current && !(e.relatedTarget instanceof Node && box.current.contains(e.relatedTarget))) close();
    };
    const el = box.current;
    el?.addEventListener("focusout", onFocusOut);
    window.addEventListener("pointerdown", onDown, true);
    window.addEventListener("keydown", onEscape, true);
    window.addEventListener("blur", close);
    window.addEventListener("resize", close);
    window.addEventListener("scroll", close, true);
    return () => {
      el?.removeEventListener("focusout", onFocusOut);
      window.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("keydown", onEscape, true);
      window.removeEventListener("blur", close);
      window.removeEventListener("resize", close);
      window.removeEventListener("scroll", close, true);
    };
  }, [box]);
  return (
    <div ref={box} className={s.imageMenu} style={{ left: pos.x, top: pos.y }} data-testid="image-menu">
      <Menu
        items={[{ id: "copy", label: t("imageCopy.copy"), icon: Copy }]}
        initialHighlight="copy"
        onSelect={() => {
          onCopy();
          if (opener.current?.isConnected) opener.current.focus();
        }}
        onClose={onClose}
      />
    </div>
  );
}

function CopyNote({ at, outcome, name }: { at: Point; outcome: CopyOutcome | "pending"; name: string }) {
  const { t } = useTranslation();
  const text = outcome === "pending" ? t("imageCopy.pending") : outcome === "copied" ? t("imageCopy.copied") : outcome === "missing" ? t("imageCopy.missing", { name }) : t("imageCopy.failed");
  const { box, pos } = useInWindow(at, text, true);
  return (
    <div ref={box} className={s.imageCopyNote} data-stroke="line-strong" style={{ left: pos.x, top: pos.y }} role={outcome === "missing" || outcome === "failed" ? "alert" : "status"} data-outcome={outcome}>
      {text}
    </div>
  );
}
