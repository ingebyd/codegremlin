// REL-215: «Скопировать картинку» (POLISH-212) with very large pictures, from the 0.9.2 review. A GIF or a WebP is
// measured from its header before it is decoded; its PNG is encoded with `toBlob` and measured against main's limit
// before it becomes base64 and goes over IPC; a thumbnail's data URL is not scanned on every render.
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { AgentApi } from "../../../../shared/api";
import { MAX_CLIPBOARD_IMAGE_BYTES } from "../../../../shared/imageClipboardLimits";
import { copyPicture, pictureSize, shownPicture } from "./ImageCopy";

let copyImage: ReturnType<typeof vi.fn>;
let decode: ReturnType<typeof vi.fn>;
let toBlob: ReturnType<typeof vi.fn>;
let toDataURL: ReturnType<typeof vi.fn>;

beforeEach(() => {
  copyImage = vi.fn(async () => ({ ok: true }));
  window.agent = { copyImage } as unknown as AgentApi;
  decode = vi.fn(async () => undefined);
  class FakeImage {
    src = "";
    naturalWidth = 2;
    naturalHeight = 2;
    decode = decode;
  }
  vi.stubGlobal("Image", FakeImage);
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage: vi.fn() } as never);
  toBlob = vi.fn((done: BlobCallback) => done(new Blob([new Uint8Array([1, 2, 3, 4])], { type: "image/png" })));
  vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation(toBlob as never);
  toDataURL = vi.fn(() => "data:image/png;base64,AQIDBA==");
  vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockImplementation(toDataURL as never);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete window.agent;
});

const b64 = (bytes: number[]) => btoa(bytes.map((b) => String.fromCharCode(b)).join(""));
const le16 = (n: number) => [n & 0xff, n >> 8];
const le24 = (n: number) => [n & 0xff, (n >> 8) & 0xff, n >> 16];
const ascii = (t: string) => [...t].map((c) => c.charCodeAt(0));
/** A GIF's header: its logical screen, a graphic control extension, the first frame's descriptor. */
const gif = (sw: number, sh: number, fw = sw, fh = sh) => [
  ...ascii("GIF89a"), ...le16(sw), ...le16(sh), 0, 0, 0,
  0x21, 0xf9, 4, 0, 0, 0, 0, 0,
  0x2c, 0, 0, 0, 0, ...le16(fw), ...le16(fh), 0,
];
/** An extended WebP's header (`VP8X`): its canvas. */
const webpX = (w: number, h: number) => [...ascii("RIFF"), 0, 0, 0, 0, ...ascii("WEBPVP8X"), 10, 0, 0, 0, 0, 0, 0, 0, ...le24(w - 1), ...le24(h - 1)];

test("a GIF or a WebP larger than main takes is refused from its header, before it is decoded", async () => {
  for (const [mimeType, bytes] of [
    ["image/gif", gif(60000, 60000)],
    // A small screen whose first frame is huge: Chromium grows the screen to the frame.
    ["image/gif", gif(10, 10, 60000, 60000)],
    ["image/webp", webpX(16000, 16000)],
  ] as const) {
    expect(await copyPicture({ name: "big", mimeType, data: b64([...bytes]) })).toBe("failed");
  }
  expect(decode).not.toHaveBeenCalled();
  expect(copyImage).not.toHaveBeenCalled();

  // One within the bound is decoded and copied as a PNG.
  expect(await copyPicture({ name: "small", mimeType: "image/gif", data: b64(gif(2, 2)) })).toBe("copied");
  expect(decode).toHaveBeenCalledTimes(1);
  expect(copyImage).toHaveBeenCalledWith("image/png", "AQIDBA==");
});

test("the sizes read from GIF and WebP headers", () => {
  const bytes = (n: number[]) => b64(n);
  expect(pictureSize("image/gif", bytes(gif(320, 200)))).toEqual({ width: 320, height: 200 });
  expect(pictureSize("image/webp", bytes(webpX(640, 480)))).toEqual({ width: 640, height: 480 });
  // VP8L: 14 bits of width - 1, then 14 of height - 1.
  const bits = (100 - 1) | ((50 - 1) << 14);
  const vp8l = [...ascii("RIFF"), 0, 0, 0, 0, ...ascii("WEBPVP8L"), 0, 0, 0, 0, 0x2f, bits & 0xff, (bits >> 8) & 0xff, (bits >> 16) & 0xff, bits >>> 24, 0, 0, 0, 0, 0];
  expect(pictureSize("image/webp", bytes(vp8l))).toEqual({ width: 100, height: 50 });
  const vp8 = [...ascii("RIFF"), 0, 0, 0, 0, ...ascii("WEBPVP8 "), 0, 0, 0, 0, 0, 0, 0, 0x9d, 0x01, 0x2a, ...le16(300), ...le16(150)];
  expect(pictureSize("image/webp", bytes(vp8))).toEqual({ width: 300, height: 150 });
  // Not a picture, or a header cut short: no size, so no copy.
  expect(pictureSize("image/gif", bytes(ascii("GIF89a")))).toBeNull();
  expect(pictureSize("image/webp", bytes(ascii("RIFF")))).toBeNull();
  expect(pictureSize("image/bmp", bytes(gif(2, 2)))).toBeNull();
  expect(pictureSize("image/gif", "not base64!")).toBeNull();
});

/** A GIF with a comment of `size` bytes (in 255-byte sub-blocks) between its screen and its first frame. */
const gifWithComment = (size: number, fw: number, fh: number) => {
  const comment: number[] = [0x21, 0xfe];
  for (let left = size; left > 0; left -= 255) {
    const n = Math.min(255, left);
    comment.push(n, ...new Array<number>(n).fill(0x41));
  }
  comment.push(0);
  return [...ascii("GIF89a"), ...le16(2), ...le16(2), 0, 0, 0, ...comment, 0x2c, 0, 0, 0, 0, ...le16(fw), ...le16(fh), 0];
};

test("codex round 1: a GIF's first frame is found past long metadata", async () => {
  expect(pictureSize("image/gif", b64(gifWithComment(200_000, 2, 2)))).toEqual({ width: 2, height: 2 });
  expect(await copyPicture({ name: "long", mimeType: "image/gif", data: b64(gifWithComment(200_000, 2, 2)) })).toBe("copied");
  // A huge frame behind the metadata is still refused before decoding.
  expect(await copyPicture({ name: "long-big", mimeType: "image/gif", data: b64(gifWithComment(200_000, 60000, 60000)) })).toBe("failed");
  expect(decode).toHaveBeenCalledTimes(1);
});

test("codex round 1: one conversion at a time; one superseded while it waits draws nothing", async () => {
  let finishFirst!: () => void;
  toBlob.mockImplementationOnce((done: BlobCallback) => {
    finishFirst = () => done(new Blob([new Uint8Array([9, 9, 9])], { type: "image/png" }));
  });
  const first = copyPicture({ name: "a", mimeType: "image/gif", data: b64(gif(2, 2)) });
  await vi.waitFor(() => expect(toBlob).toHaveBeenCalledTimes(1));
  const second = copyPicture({ name: "b", mimeType: "image/webp", data: b64(webpX(2, 2)) });
  const third = copyPicture({ name: "c", mimeType: "image/gif", data: b64(gif(3, 3)) });
  await Promise.resolve();
  // While the first encodes, nothing else is decoded or drawn.
  expect(decode).toHaveBeenCalledTimes(1);
  finishFirst();
  expect(await first).toBe("superseded");
  expect(await second).toBe("superseded");
  expect(await third).toBe("copied");
  // The second, superseded while it waited, never decoded.
  expect(decode).toHaveBeenCalledTimes(2);
  expect(toBlob).toHaveBeenCalledTimes(2);
  expect(copyImage).toHaveBeenCalledTimes(1);
});

test("the PNG is encoded off the thread with toBlob and refused over main's byte limit, before base64 and IPC", async () => {
  const readAsDataURL = vi.spyOn(FileReader.prototype, "readAsDataURL");
  toBlob.mockImplementationOnce((done: BlobCallback) => done({ size: MAX_CLIPBOARD_IMAGE_BYTES + 1, type: "image/png" } as Blob));
  expect(await copyPicture({ name: "huge", mimeType: "image/webp", data: b64(webpX(4000, 4000)) })).toBe("failed");
  expect(toBlob).toHaveBeenCalledTimes(1);
  expect(toDataURL).not.toHaveBeenCalled();
  expect(readAsDataURL).not.toHaveBeenCalled();
  expect(copyImage).not.toHaveBeenCalled();
});

test("a thumbnail's picture is taken from its data URL's prefix: the data is not scanned", () => {
  const data = "A".repeat(200_000);
  const url = `data:image/webp;base64,${data}`;
  const seen: string[] = [];
  const exec = RegExp.prototype.exec;
  vi.spyOn(RegExp.prototype, "exec").mockImplementation(function (this: RegExp, s: string) {
    seen.push(s);
    return exec.call(this, s);
  });
  expect(shownPicture({ name: "a.webp", mimeType: "image/png" }, url)).toEqual({ name: "a.webp", mimeType: "image/webp", data });
  expect(seen.some((s) => s.length >= data.length)).toBe(false);
  // Not a data URL: the picture as it is.
  expect(shownPicture({ name: "b.png", mimeType: "image/png" }, "blob:x")).toEqual({ name: "b.png", mimeType: "image/png" });
});

test("codex round 2: a copy superseded while toBlob encodes reads no base64 and shows no failure", async () => {
  const readAsDataURL = vi.spyOn(FileReader.prototype, "readAsDataURL");
  let finishFirst!: () => void;
  // Over main's limit: had it still been wanted, it would fail.
  toBlob.mockImplementationOnce((done: BlobCallback) => {
    finishFirst = () => done({ size: MAX_CLIPBOARD_IMAGE_BYTES + 1, type: "image/png" } as Blob);
  });
  const first = copyPicture({ name: "a", mimeType: "image/gif", data: b64(gif(2, 2)) });
  await vi.waitFor(() => expect(toBlob).toHaveBeenCalledTimes(1));
  const second = copyPicture({ name: "b", mimeType: "image/png", data: "AQID" });
  finishFirst();
  expect(await first).toBe("superseded");
  expect(await second).toBe("copied");
  expect(readAsDataURL).not.toHaveBeenCalled();
  expect(copyImage).toHaveBeenCalledWith("image/png", "AQID");

  let finishThird!: () => void;
  toBlob.mockImplementationOnce((done: BlobCallback) => {
    finishThird = () => done(new Blob([new Uint8Array([7, 7, 7])], { type: "image/png" }));
  });
  const third = copyPicture({ name: "c", mimeType: "image/gif", data: b64(gif(2, 2)) });
  await vi.waitFor(() => expect(toBlob).toHaveBeenCalledTimes(2));
  const fourth = copyPicture({ name: "d", mimeType: "image/jpeg", data: "AQID" });
  finishThird();
  expect(await third).toBe("superseded");
  expect(await fourth).toBe("copied");
  expect(readAsDataURL).not.toHaveBeenCalled();
});
