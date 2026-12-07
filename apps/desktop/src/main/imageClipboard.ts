// «Скопировать картинку» of a chat image (POLISH-212): the picture goes to the macOS clipboard as an image. Only the app's
// own page asks, with the picture's bytes it already holds (never a path): a PNG or a JPEG, base64, of a bounded size.
// Main decodes it and writes it as a PNG (Electron's `clipboard.write`, `image/png`); a buffer that is not a picture
// writes nothing.
import type { IpcMainInvokeEvent } from "electron";
import type { ImageCopyResult } from "../shared/api";
import { MAX_CLIPBOARD_IMAGE_BYTES, MAX_CLIPBOARD_IMAGE_PIXELS } from "../shared/imageClipboardLimits";

export { MAX_CLIPBOARD_IMAGE_BYTES, MAX_CLIPBOARD_IMAGE_PIXELS };

/** Types main decodes itself; the page turns a GIF or a WebP into a PNG first. */
export const CLIPBOARD_IMAGE_TYPES: ReadonlySet<string> = new Set(["image/png", "image/jpeg"]);
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/** The picture's size from its header (PNG `IHDR`, a JPEG's frame header), before anything decodes it; null if none. */
export function imageSize(mimeType: string, bytes: Buffer): { width: number; height: number } | null {
  if (mimeType === "image/png") {
    const sig = "89504e470d0a1a0a";
    if (bytes.length < 24 || bytes.subarray(0, 8).toString("hex") !== sig || bytes.subarray(12, 16).toString("latin1") !== "IHDR") return null;
    return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
  }
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let at = 2;
  while (at + 4 <= bytes.length) {
    if (bytes[at] !== 0xff) return null;
    const marker = bytes[at + 1]!;
    if (marker === 0xff) {
      at++;
      continue;
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      at += 2;
      continue;
    }
    const length = bytes.readUInt16BE(at + 2);
    // A start of frame (C0..CF but C4, C8, CC): precision, height, width.
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (at + 9 > bytes.length) return null;
      return { width: bytes.readUInt16BE(at + 7), height: bytes.readUInt16BE(at + 5) };
    }
    if (marker === 0xda || length < 2) return null;
    at += 2 + length;
  }
  return null;
}

/** A decoded picture: Electron's `NativeImage` (a fake in the tests). */
export interface DecodedImage {
  isEmpty(): boolean;
  toPNG(): Buffer;
}

/** Electron's `nativeImage` and `clipboard` (fakes in the tests). */
export interface ImageClipboardDeps {
  fromBuffer(buffer: Buffer): DecodedImage;
  /** Writes a PNG to the clipboard as an image. */
  writePng(png: Buffer): Promise<void>;
}

/** Decodes the picture and writes it to the clipboard; `invalid` for arguments the page never sends. */
export async function copyImageToClipboard(mimeType: unknown, data: unknown, deps: ImageClipboardDeps): Promise<ImageCopyResult> {
  if (typeof mimeType !== "string" || !CLIPBOARD_IMAGE_TYPES.has(mimeType)) return { ok: false, code: "invalid" };
  // Base64 without its closing `=` (an MCP server's image the chat draws) is taken; a lone last character is not.
  if (typeof data !== "string" || data.length === 0 || data.length % 4 === 1) return { ok: false, code: "invalid" };
  if (data.length > Math.ceil(MAX_CLIPBOARD_IMAGE_BYTES / 3) * 4 || !BASE64.test(data)) return { ok: false, code: "invalid" };
  const padded = data.length % 4 === 0 ? data : data.endsWith("=") ? null : data + "=".repeat(4 - (data.length % 4));
  if (padded === null) return { ok: false, code: "invalid" };
  const bytes = Buffer.from(padded, "base64");
  // Decoding happens in main, synchronously: a picture too large in pixels is refused before it.
  const size = imageSize(mimeType, bytes);
  if (!size || size.width === 0 || size.height === 0) return { ok: false, code: "unreadable" };
  if (size.width * size.height > MAX_CLIPBOARD_IMAGE_PIXELS) return { ok: false, code: "too_large" };
  const image = deps.fromBuffer(bytes);
  if (image.isEmpty()) return { ok: false, code: "unreadable" };
  const png = image.toPNG();
  if (png.length === 0) return { ok: false, code: "unreadable" };
  await deps.writePng(png);
  return { ok: true };
}

/** The IPC handler: the app's page only. */
export function imageCopyHandler(fromAppPage: (event: IpcMainInvokeEvent) => boolean, deps: ImageClipboardDeps) {
  return async (event: IpcMainInvokeEvent, mimeType: unknown, data: unknown): Promise<ImageCopyResult> =>
    fromAppPage(event) ? copyImageToClipboard(mimeType, data, deps) : { ok: false, code: "invalid" };
}
