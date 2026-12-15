// Writes a Windows icon (WIN-245) from square PNG files, each as it is: an .ico is a small table and the images, and
// Windows has read PNG images in it since Vista. Usage: `bun scripts/make-ico.ts <out.ico> <size.png>...` (make-icon.sh).
import { readFileSync, writeFileSync } from "node:fs";

const [out, ...files] = process.argv.slice(2);
if (!out || files.length === 0) throw new Error("usage: make-ico.ts <out.ico> <size.png>...");
const images = files.map((f) => readFileSync(f));

const ENTRY = 16;
const head = Buffer.alloc(6 + ENTRY * images.length);
head.writeUInt16LE(1, 2); // an icon, not a cursor
head.writeUInt16LE(images.length, 4);
let offset = head.length;
images.forEach((png, i) => {
  const size = png.readUInt32BE(16); // the width in the PNG's IHDR
  const at = 6 + ENTRY * i;
  head.writeUInt8(size % 256, at); // 0 stands for 256
  head.writeUInt8(size % 256, at + 1);
  head.writeUInt16LE(1, at + 4); // color planes
  head.writeUInt16LE(32, at + 6); // bits a pixel
  head.writeUInt32LE(png.length, at + 8);
  head.writeUInt32LE(offset, at + 12);
  offset += png.length;
});
writeFileSync(out, Buffer.concat([head, ...images]));
