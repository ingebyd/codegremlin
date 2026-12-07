// @vitest-environment node
// POLISH-212: «Скопировать картинку» in main. Only the app page, only PNG or JPEG bytes in base64 of a bounded size; a
// buffer that is not a picture writes nothing; a picture goes to the clipboard as a PNG.
import { expect, test, vi } from "vitest";
import { copyImageToClipboard, imageCopyHandler, imageSize, MAX_CLIPBOARD_IMAGE_BYTES, type ImageClipboardDeps } from "./imageClipboard";

/** A PNG's signature and `IHDR` of the given size (the fake decoder needs no more). */
function pngHead(width: number, height: number): Buffer {
  const ihdr = Buffer.alloc(25);
  ihdr.writeUInt32BE(13, 0);
  ihdr.write("IHDR", 4, "latin1");
  ihdr.writeUInt32BE(width, 8);
  ihdr.writeUInt32BE(height, 12);
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), ihdr]);
}
/** A JPEG's start, an APP0 segment, then a baseline frame header of the given size. */
function jpegHead(width: number, height: number): Buffer {
  const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x04, 0x00, 0x00]);
  const sof = Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 0xff, width >> 8, width & 0xff, 0x03]);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, sof, Buffer.alloc(8)]);
}
const PNG_DATA = pngHead(512, 512).toString("base64");
const JPEG_DATA = jpegHead(640, 480).toString("base64");

function deps(picture = true) {
  const decoded: Buffer[] = [];
  const written: Buffer[] = [];
  const d: ImageClipboardDeps = {
    fromBuffer: (buffer) => {
      decoded.push(buffer);
      return { isEmpty: () => !picture, toPNG: () => Buffer.from("png-bytes") };
    },
    writePng: vi.fn(async (png: Buffer) => {
      written.push(png);
    }),
  };
  return { d, decoded, written };
}

test("a PNG or a JPEG is decoded and written as a PNG", async () => {
  const { d, decoded, written } = deps();
  expect(await copyImageToClipboard("image/png", PNG_DATA, d)).toEqual({ ok: true });
  expect(decoded[0]).toEqual(Buffer.from(PNG_DATA, "base64"));
  expect(written).toEqual([Buffer.from("png-bytes")]);
  expect(await copyImageToClipboard("image/jpeg", JPEG_DATA, d)).toEqual({ ok: true });
  expect(written).toHaveLength(2);
});

test("codex round 1: base64 without its closing `=` is taken; a lone last character is not", async () => {
  const { d, decoded } = deps();
  const data = Buffer.concat([pngHead(4, 4), Buffer.from([1])]).toString("base64");
  expect(data.endsWith("=")).toBe(true);
  expect(await copyImageToClipboard("image/png", data.replace(/=+$/, ""), d)).toEqual({ ok: true });
  expect(decoded[0]).toEqual(Buffer.from(data, "base64"));
  expect(await copyImageToClipboard("image/png", `${PNG_DATA}A`, d)).toEqual({ ok: false, code: "invalid" });
});

test("codex round 1: the size is read from the header; too many pixels are refused before decoding", async () => {
  expect(imageSize("image/png", pngHead(300, 200))).toEqual({ width: 300, height: 200 });
  expect(imageSize("image/jpeg", jpegHead(640, 480))).toEqual({ width: 640, height: 480 });
  expect(imageSize("image/png", Buffer.from("not a picture"))).toBeNull();
  expect(imageSize("image/jpeg", Buffer.from([0xff, 0xd8, 0xff, 0xda, 0x00, 0x02]))).toBeNull();
  const { d, decoded } = deps();
  expect(await copyImageToClipboard("image/png", pngHead(100_000, 100_000).toString("base64"), d)).toEqual({ ok: false, code: "too_large" });
  expect(await copyImageToClipboard("image/png", pngHead(0, 10).toString("base64"), d)).toEqual({ ok: false, code: "unreadable" });
  expect(decoded).toHaveLength(0);
});

test("other types, a path, bad base64 and a too large picture are refused before decoding", async () => {
  const { d, decoded } = deps();
  for (const [mime, data] of [
    ["image/webp", PNG_DATA],
    ["image/svg+xml", PNG_DATA],
    [undefined, PNG_DATA],
    ["image/png", "/Users/me/.ssh/id_rsa"],
    ["image/png", "not base64!"],
    ["image/png", ""],
    ["image/png", 42],
    ["image/png", "A".repeat(Math.ceil(MAX_CLIPBOARD_IMAGE_BYTES / 3) * 4 + 4)],
  ] as const) {
    expect(await copyImageToClipboard(mime, data, d)).toEqual({ ok: false, code: "invalid" });
  }
  expect(decoded).toHaveLength(0);
  expect(d.writePng).not.toHaveBeenCalled();
});

test("bytes that are not a picture write nothing", async () => {
  const { d } = deps(false);
  expect(await copyImageToClipboard("image/png", "AAAA", d)).toEqual({ ok: false, code: "unreadable" });
  expect(await copyImageToClipboard("image/png", PNG_DATA, d)).toEqual({ ok: false, code: "unreadable" });
  expect(d.writePng).not.toHaveBeenCalled();
});

test("the handler answers the app page only", async () => {
  const { d } = deps();
  const event = {} as Parameters<ReturnType<typeof imageCopyHandler>>[0];
  expect(await imageCopyHandler(() => false, d)(event, "image/png", PNG_DATA)).toEqual({ ok: false, code: "invalid" });
  expect(d.writePng).not.toHaveBeenCalled();
  expect(await imageCopyHandler(() => true, d)(event, "image/png", PNG_DATA)).toEqual({ ok: true });
});
