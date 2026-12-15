// @vitest-environment node
// POLISH-230: one app icon. The running app sets the Dock and message box icon from
// src/main/assets/code-gremlin-icon.png; Finder, Spotlight and Launchpad show the bundle icon
// build/icon.icns. Both must be the same picture: the icns is derived from the PNG by
// scripts/make-icon.sh, and this test fails when someone changes one without the other.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PNG } from "pngjs";
import { describe, expect, test } from "vitest";

const desktop = join(import.meta.dirname, "..");
const SOURCE = join(desktop, "src/main/assets/code-gremlin-icon.png");
const ICNS = join(desktop, "build/icon.icns");
const ICO = join(desktop, "build/icon.ico");
const DESIGN = join(desktop, "../../design/assets");
const HINT = "run `pnpm --filter @code-gremlin/desktop icon` to rebuild build/icon.icns from the PNG";

interface Image {
  width: number;
  height: number;
  /** RGBA, 8 bits a channel. */
  rgba: Uint8Array;
}

/** Decodes a PNG to RGBA, 8 bits a channel, whatever its encoding. */
function decodePng(png: Buffer): Image {
  const { width, height, data } = PNG.sync.read(png);
  return { width, height, rgba: new Uint8Array(data) };
}

/** The chunks of an .icns file by type ("ic10" is the 1024 px image). */
function icnsChunks(icns: Buffer): Map<string, Buffer> {
  expect(icns.toString("latin1", 0, 4)).toBe("icns");
  const chunks = new Map<string, Buffer>();
  let offset = 8;
  while (offset < icns.length) {
    if (offset + 8 > icns.length) throw new Error(`icns: truncated chunk header at ${offset}`);
    const length = icns.readUInt32BE(offset + 4);
    if (length < 8 || offset + length > icns.length) throw new Error(`icns: bad chunk length ${length} at ${offset}`);
    chunks.set(icns.toString("latin1", offset, offset + 4), icns.subarray(offset + 8, offset + length));
    offset += length;
  }
  return chunks;
}

/**
 * Decodes an "ARGB" icns image (ic04: 16 px, ic05: 32 px): the magic, then the alpha, red, green and
 * blue planes one after another, packed with the icns run-length scheme.
 */
function decodeArgb(chunk: Buffer, size: number): Image {
  expect(chunk.toString("latin1", 0, 4)).toBe("ARGB");
  const pixels = size * size;
  const planes = new Uint8Array(pixels * 4);
  let input = 4;
  let output = 0;
  while (output < planes.length) {
    if (input >= chunk.length) throw new Error("ARGB: data ends early");
    const control = chunk[input++];
    if (control < 0x80) {
      planes.set(chunk.subarray(input, input + control + 1), output);
      input += control + 1;
      output += control + 1;
    } else {
      planes.fill(chunk[input++], output, output + control - 125);
      output += control - 125;
    }
  }
  const rgba = new Uint8Array(pixels * 4);
  for (let i = 0; i < pixels; i++) {
    rgba[i * 4] = planes[pixels + i];
    rgba[i * 4 + 1] = planes[pixels * 2 + i];
    rgba[i * 4 + 2] = planes[pixels * 3 + i];
    rgba[i * 4 + 3] = planes[i];
  }
  return { width: size, height: size, rgba };
}

/** Box-downscales a square image by a whole factor, the alpha weighting the colors. */
function downscale(image: Image, size: number): Image {
  const factor = image.width / size;
  const rgba = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      const sum = [0, 0, 0, 0];
      for (let dy = 0; dy < factor; dy++)
        for (let dx = 0; dx < factor; dx++) {
          const i = ((y * factor + dy) * image.width + x * factor + dx) * 4;
          const alpha = image.rgba[i + 3];
          for (let ch = 0; ch < 3; ch++) sum[ch] += image.rgba[i + ch] * alpha;
          sum[3] += alpha;
        }
      const o = (y * size + x) * 4;
      for (let ch = 0; ch < 3; ch++) rgba[o + ch] = sum[3] ? Math.round(sum[ch] / sum[3]) : 0;
      rgba[o + 3] = Math.round(sum[3] / (factor * factor));
    }
  return { width: size, height: size, rgba };
}

/** Mean difference per channel, colors weighted by alpha so transparent pixels do not count. */
function meanDifference(a: Image, b: Image): number {
  let total = 0;
  for (let i = 0; i < a.rgba.length; i += 4) {
    const alpha = Math.max(a.rgba[i + 3], b.rgba[i + 3]) / 255;
    for (let ch = 0; ch < 3; ch++) total += Math.abs(a.rgba[i + ch] - b.rgba[i + ch]) * alpha;
    total += Math.abs(a.rgba[i + 3] - b.rgba[i + 3]);
  }
  return total / a.rgba.length;
}

/**
 * The images iconutil writes for a full iconset, with their pixel size. The 1x 16 and 32 px images go
 * in as ARGB (ic04, ic05); every other one is a PNG. ic10 (1024 px) is checked pixel for pixel apart.
 */
const SMALL_IMAGES: Record<string, number> = {
  ic04: 16,
  ic05: 32,
  ic11: 32,
  ic12: 64,
  ic07: 128,
  ic13: 256,
  ic08: 256,
  ic14: 512,
  ic09: 512,
};

describe("app icon (POLISH-230)", () => {
  const source = decodePng(readFileSync(SOURCE));
  const chunks = icnsChunks(readFileSync(ICNS));

  test("the runtime icon is a 1024 px RGBA PNG", () => {
    expect([source.width, source.height]).toEqual([1024, 1024]);
  });

  test("the 1024 px image of build/icon.icns has the same pixels as the runtime PNG", () => {
    const ic10 = chunks.get("ic10");
    expect(ic10, `build/icon.icns has no 1024 px image; ${HINT}`).toBeDefined();
    const bundle = decodePng(ic10 as Buffer);
    expect([bundle.width, bundle.height]).toEqual([1024, 1024]);
    expect(Buffer.from(bundle.rgba).equals(Buffer.from(source.rgba)), `build/icon.icns differs from the PNG; ${HINT}`).toBe(true);
  });

  test("every smaller size of build/icon.icns is the runtime PNG scaled down", () => {
    const sizes = [16, 32, 64, 128, 256, 512];
    const scaled = new Map(sizes.map((size) => [size, downscale(source, size)]));
    for (const [type, size] of Object.entries(SMALL_IMAGES)) {
      const chunk = chunks.get(type);
      expect(chunk, `build/icon.icns has no ${type} (${size} px); ${HINT}`).toBeDefined();
      const image = chunk?.toString("latin1", 1, 4) === "PNG" ? decodePng(chunk) : decodeArgb(chunk as Buffer, size);
      expect([type, image.width, image.height]).toEqual([type, size, size]);
      // sips resamples differently from a box filter: the gremlin's own sizes stay under 9 (16 px
      // is the worst), a different picture (the old ASCII cat) is over 30.
      expect(meanDifference(image, scaled.get(size) as Image), `${type} (${size} px) is not the PNG; ${HINT}`).toBeLessThan(12);
    }
  });

  test("every size of the Windows icon build/icon.ico is the runtime PNG scaled down (WIN-245)", () => {
    const ico = readFileSync(ICO);
    expect([ico.readUInt16LE(0), ico.readUInt16LE(2)]).toEqual([0, 1]);
    const sizes: number[] = [];
    for (let i = 0; i < ico.readUInt16LE(4); i++) {
      const at = 6 + 16 * i;
      const offset = ico.readUInt32LE(at + 12);
      const image = decodePng(ico.subarray(offset, offset + ico.readUInt32LE(at + 8)));
      expect([ico[at] || 256, ico[at + 1] || 256]).toEqual([image.width, image.height]);
      sizes.push(image.width);
      // The box filter takes whole factors only.
      if (1024 % image.width === 0)
        expect(meanDifference(image, downscale(source, image.width)), `${image.width} px is not the PNG; ${HINT}`).toBeLessThan(12);
    }
    expect(sizes).toEqual([16, 20, 24, 32, 40, 48, 64, 128, 256]);
  });

  test("the design copies match the app's icon", () => {
    expect(readFileSync(join(DESIGN, "code-gremlin-icon.png")).equals(readFileSync(SOURCE)), HINT).toBe(true);
    expect(readFileSync(join(DESIGN, "code-gremlin-icon.icns")).equals(readFileSync(ICNS)), HINT).toBe(true);
  });
});
