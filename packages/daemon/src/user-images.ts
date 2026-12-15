// Images in user messages (POLISH-176, SPEC «Картинки в сообщениях»). The app sends a picture with a message as base64
// (`images` of `prompt` and `create`); the daemon checks it, saves it in the session's images folder and puts it in the
// pi user message as an image block, so the record keeps it across a restart and compaction keeps it like any message.
//
// The folder: a chat's own `<GREMLIN_HOME>/designs/<id>/images`, any other session's `<GREMLIN_HOME>/images/<id>`,
// outside the project, so git, the changes view and the agent's commits never see the pictures. It goes with the session.
//
// A model that does not see images (its `input` has no `image`: the same test as for `browser_screenshot`) gets a line
// `[картинка <name>: модель не видит изображения]` in place of each picture, at every request: after a change to a model
// that sees them, the pictures go as pictures.
import { closeSync, constants, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";
import type { AgentMessage } from "@mariozechner/pi-agent-core";
import type { ImageContent, TextContent } from "@mariozechner/pi-ai";
import { DaemonError } from "./errors.ts";
import { platform } from "./platform/index.ts";
import { MAX_PROMPT_IMAGE_BASE64, MAX_PROMPT_IMAGES, PROMPT_IMAGE_TYPES, type PromptImage, type UserImage } from "./protocol.ts";

/** Folder of the images of sessions other than chats, under `GREMLIN_HOME`. */
export const IMAGES_DIR = "images";

/** Longest image file name, characters (with the extension). */
export const MAX_IMAGE_NAME = 100;

const EXTENSIONS: Record<string, string> = { "image/png": ".png", "image/jpeg": ".jpg", "image/gif": ".gif", "image/webp": ".webp" };

/** Where a session's images folder is: under the root `base` (`images` or `designs`), the folder parts below it. */
export interface ImagesPlace {
  base: string;
  parts: string[];
}

/** The images folder of a session: a chat's `<designs>/<id>/images`, else `<images>/<id>`. */
export function sessionImagesPlace(session: { id: string; chat?: boolean }, dirs: { images: string; designs: string }): ImagesPlace {
  return session.chat ? { base: dirs.designs, parts: [session.id, "images"] } : { base: dirs.images, parts: [session.id] };
}

/** The path of a place. */
export function placePath(place: ImagesPlace): string {
  return join(place.base, ...place.parts);
}

/** Whether `path` is a real folder, not a link: false when it is missing, throws when it is something else. */
function ownFolder(path: string): boolean {
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }
  if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(`${path} is not a folder of its own`);
  return true;
}

/**
 * The images folder of `place`, made when `create` (`0700`) and missing: the root and every part below it must be real
 * folders, never links, so a picture is never written, nor a folder removed, outside the session's own storage.
 * Undefined: not there (and not made). Throws when a part is a link or not a folder.
 */
export function ownImagesDir(place: ImagesPlace, create: boolean): string | undefined {
  let path = place.base;
  if (!ownFolder(path)) {
    if (!create) return undefined;
    mkdirSync(path, { recursive: true, mode: 0o700 });
    if (!ownFolder(path)) throw new Error(`cannot make ${path}`);
  }
  for (const part of place.parts) {
    path = join(path, part);
    if (ownFolder(path)) continue;
    if (!create) return undefined;
    mkdirSync(path, { mode: 0o700 });
    if (!ownFolder(path)) throw new Error(`cannot make ${path}`);
  }
  return path;
}

/** The line a model without vision gets in place of an image. */
export function noVisionLine(name: string): string {
  return `[картинка ${name}: модель не видит изображения]`;
}

/**
 * The images of a `prompt` or `create` as the daemon takes them: an array of at most `MAX_PROMPT_IMAGES`, each a known
 * raster type with base64 data within `MAX_PROMPT_IMAGE_BASE64`. Absent: none. Throws `image_invalid` otherwise.
 */
export function promptImagesOf(raw: unknown): PromptImage[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new DaemonError("image_invalid", { reason: "data" });
  if (raw.length > MAX_PROMPT_IMAGES) throw new DaemonError("image_invalid", { reason: "count" });
  return raw.map((v) => {
    const x = v as Partial<PromptImage> | null;
    if (!x || typeof x !== "object") throw new DaemonError("image_invalid", { reason: "data" });
    const mimeType = typeof x.mimeType === "string" ? x.mimeType.toLowerCase() : "";
    if (!PROMPT_IMAGE_TYPES.includes(mimeType)) throw new DaemonError("image_invalid", { reason: "type" });
    if (typeof x.data !== "string" || x.data.length === 0 || x.data.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(x.data)) {
      throw new DaemonError("image_invalid", { reason: "data" });
    }
    if (x.data.length > MAX_PROMPT_IMAGE_BASE64) throw new DaemonError("image_invalid", { reason: "size" });
    if (x.name !== undefined && typeof x.name !== "string") throw new DaemonError("image_invalid", { reason: "name" });
    return { name: typeof x.name === "string" ? x.name : "", mimeType, data: x.data };
  });
}

/**
 * A plain file name for an image: the last part of `name` without control characters, separators and leading dots,
 * at most `MAX_IMAGE_NAME` characters, with the extension of its type (`image` when nothing is left).
 */
export function imageFileName(name: string, mimeType: string): string {
  const ext = EXTENSIONS[mimeType] ?? ".png";
  const last = name.split(/[/\\]/).pop() ?? "";
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is taken out.
  let stem = last.replace(/[\u0000-\u001f\u007f]/g, "").replace(/^[.\s]+/, "").trim();
  const dot = stem.lastIndexOf(".");
  if (dot > 0) stem = stem.slice(0, dot);
  stem = stem.trim() || "image";
  return platform.paths.fileName(`${stem.slice(0, MAX_IMAGE_NAME - ext.length).trimEnd()}${ext}`);
}

/** `name` or the first `<stem>-<n><ext>` that is not in `taken`. */
function freeName(name: string, taken: (n: string) => boolean): string {
  if (!taken(name)) return name;
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  for (let n = 2; ; n++) {
    const suffix = `-${n}`;
    const candidate = `${stem.slice(0, MAX_IMAGE_NAME - ext.length - suffix.length)}${suffix}${ext}`;
    if (!taken(candidate)) return candidate;
  }
}

/** An image saved in the session's folder: its name there, its type and data. */
export interface SavedImage {
  name: string;
  mimeType: string;
  data: string;
}

/**
 * Saves `images` in the folder of `place` (`ownImagesDir`; files `0600`, never over an existing file), each under a name
 * of its own: not in `taken` (the session's images) nor on disk. All or none: a failure removes the files this call
 * wrote and throws `image_failed`.
 */
export function saveImages(place: ImagesPlace, images: readonly PromptImage[], taken: ReadonlySet<string>): SavedImage[] {
  if (images.length === 0) return [];
  let dir: string;
  try {
    dir = ownImagesDir(place, true)!;
  } catch (err) {
    throw new DaemonError("image_failed", { path: placePath(place) }, err instanceof Error ? err.message : String(err));
  }
  const names = new Set(taken);
  const out: SavedImage[] = [];
  const written: string[] = [];
  for (const image of images) {
    const name = freeName(imageFileName(image.name, image.mimeType), (n) => names.has(n) || existsSync(join(dir, n)));
    names.add(name);
    const path = join(dir, name);
    try {
      const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      written.push(path);
      try {
        const bytes = Buffer.from(image.data, "base64");
        // A short write (a disk filling up) goes on until all is written or it fails: never a cut file.
        for (let at = 0; at < bytes.length; ) {
          const n = writeSync(fd, bytes, at, bytes.length - at);
          if (n <= 0) throw new Error("nothing written");
          at += n;
        }
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    } catch (err) {
      for (const w of written) {
        try {
          unlinkSync(w);
        } catch {
          // Already gone: nothing to take back.
        }
      }
      throw new DaemonError("image_failed", { path }, err instanceof Error ? err.message : String(err));
    }
    out.push({ name, mimeType: image.mimeType, data: image.data });
  }
  return out;
}

/**
 * The bytes of regular file `path`, at most `maxBytes`; undefined for a link, anything but a regular file, a larger file,
 * a file that changed while read, or an error. Opened once without following a link (a FIFO never blocks), checked and
 * read through that one descriptor, never by its name again (REL-206): a file replaced after a check is never the one
 * read. `stillOwn`, called once the file is open, tells that the folders on the way are still the checked ones (codex
 * round 1: `O_NOFOLLOW` guards the last part only); the file at `path` must then be the one opened.
 */
export function readOwnFile(path: string, maxBytes: number, stillOwn: () => boolean = () => true): Buffer | undefined {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return undefined;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > maxBytes) return undefined;
    if (!stillOwn()) return undefined;
    const there = lstatSync(path);
    if (there.dev !== st.dev || there.ino !== st.ino) return undefined;
    // One byte over the size tells a file that grew since the check (codex round 1): never a cut picture.
    const buf = Buffer.alloc(st.size + 1);
    let got = 0;
    while (got < buf.length) {
      const n = readSync(fd, buf, got, buf.length - got, got);
      if (n === 0) break;
      got += n;
    }
    return got === st.size ? buf.subarray(0, got) : undefined;
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
}

/** A user message with images: the names of its image blocks, in order (`images` of the pi message, POLISH-176). */
type ImageNamed = { images?: unknown };

/** The pi content of a user message with images: its text (when any), then the images. */
export function userContent(text: string, images: readonly SavedImage[]): string | (TextContent | ImageContent)[] {
  if (images.length === 0) return text;
  return [...(text ? [{ type: "text", text } as TextContent] : []), ...images.map((x): ImageContent => ({ type: "image", data: x.data, mimeType: x.mimeType }))];
}

/** The image names a user message carries (POLISH-176), by its image blocks' order. */
export function imageNamesOf(m: AgentMessage): string[] {
  const names = (m as ImageNamed).images;
  return Array.isArray(names) ? names.map((n) => (typeof n === "string" ? n : "")) : [];
}

/** The images of a user message for clients, with their data (the snapshot's budget drops it later). */
export function userImagesOf(m: AgentMessage): UserImage[] {
  if (m.role !== "user" || typeof m.content === "string") return [];
  const names = imageNamesOf(m);
  if (names.length === 0) return [];
  const out: UserImage[] = [];
  let i = 0;
  for (const c of m.content) {
    if (c.type !== "image") continue;
    const name = names[i++] || `image-${i}`;
    out.push({ name, mimeType: c.mimeType, bytes: Buffer.byteLength(c.data, "base64"), data: c.data });
  }
  return out;
}

/** The image of the session's user messages named `name` (`image.read`), newest first. */
export function findUserImage(messages: readonly AgentMessage[], name: string): UserImage | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role !== "user") continue;
    const hit = userImagesOf(m).find((x) => x.name === name);
    if (hit) return hit;
  }
  return undefined;
}

/** The names of every image of the session's user messages. */
export function takenImageNames(messages: readonly AgentMessage[]): Set<string> {
  const out = new Set<string>();
  for (const m of messages) if (m.role === "user") for (const n of imageNamesOf(m)) if (n) out.add(n);
  return out;
}

/**
 * What a model without vision gets of `view`: each image of a user message the user sent (`images` names) becomes the
 * line `noVisionLine(name)`; the messages are copied, not changed. Other images (tool results) are pi's to replace.
 */
export function withoutUserImages(view: readonly AgentMessage[]): AgentMessage[] {
  return view.map((m) => {
    if (m.role !== "user" || typeof m.content === "string" || !m.content.some((c) => c.type === "image")) return m;
    const names = imageNamesOf(m);
    if (names.length === 0) return m;
    let i = 0;
    const text: string[] = [];
    const lines: string[] = [];
    for (const c of m.content) {
      if (c.type === "text") text.push(c.text);
      else if (c.type === "image") {
        i++;
        lines.push(noVisionLine(names[i - 1] || `image-${i}`));
      }
    }
    const body = [text.join(""), lines.join("\n")].filter(Boolean).join("\n\n");
    return { ...m, content: body } as AgentMessage;
  });
}
