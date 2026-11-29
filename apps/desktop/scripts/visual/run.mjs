// @ts-check
// Visual check (docs/prd/gui.md, Decisions): captures the stand screens that name a preview in both
// themes at scale 1 and compares them pixel by pixel with design/previews. For each screen and theme
// it writes design.png, app.png and diff.png and prints the share of differing pixels.
//
//   pnpm --filter @code-gremlin/desktop visual                  build, capture and compare every screen
//   pnpm --filter @code-gremlin/desktop visual -- shell-20      only these screens
//   VISUAL_SKIP_BUILD=1 node scripts/visual/run.mjs   reuse the last build
//
// Areas: `only` limits the comparison to rectangles, `ignore` leaves rectangles out (content of
// later tasks). Pixels outside the compared area are dimmed in diff.png. A preview taller than the
// window (the board of screen 6) is compared through a 1441x901 window at `previewOrigin`.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, relative, resolve } from "node:path";
import pixelmatch from "pixelmatch";
import { PNG } from "pngjs";

const here = import.meta.dirname;
const appDir = resolve(here, "../..");
const repoRoot = resolve(appDir, "../..");
const previewsDir = join(repoRoot, "design/previews");
const outDir = join(appDir, "visual-out");
const capturesDir = join(outDir, ".captures");
const only = process.argv.slice(2).filter((a) => a !== "--");

// The design previews are not part of the public repository: without them there is nothing to compare.
if (!existsSync(previewsDir)) {
  console.error(`visual check: no design previews at ${relative(repoRoot, previewsDir)}, nothing to compare (the folder is not in the public repository)`);
  process.exit(1);
}

/**
 * pixelmatch color threshold (0..1, YIQ distance). 0.005 passes a 1-level rounding difference and
 * flags 2 levels, so even the closest surface tokens count (dark raised #2C2C30 and popover #2A2A2E,
 * card #1C1C1F and sunken #19191C); pixelmatch's default 0.1 would let a whole surface in the wrong
 * token pass.
 */
const THRESHOLD = 0.005;

const require = createRequire(import.meta.url);
/** @type {string} */
const electron = require("electron");

// A full run starts clean; a run for some screens keeps the results of the others.
rmSync(only.length ? capturesDir : outDir, { recursive: true, force: true });
mkdirSync(capturesDir, { recursive: true });

const capture = spawnSync(electron, [join(here, "capture.mjs"), "--", join(appDir, "out/renderer/index.html"), capturesDir, ...only], {
  stdio: "inherit",
});
if (capture.status !== 0) {
  console.error(`capture failed (exit ${capture.status})`);
  process.exit(1);
}

/** @type {Array<{id: string, title: string, task: string, preview: string, previewOrigin?: number[], theme: string, file: string, only?: number[][], ignore?: number[][]}>} */
const shots = JSON.parse(readFileSync(join(capturesDir, "captures.json"), "utf8"));

/** @param {string} file */
const readPng = (file) => PNG.sync.read(readFileSync(file));

/**
 * Mask of compared pixels: inside `only` (or everywhere) and outside `ignore`.
 * @param {number} w @param {number} h @param {number[][] | undefined} onlyRects @param {number[][] | undefined} ignoreRects
 */
function mask(w, h, onlyRects, ignoreRects) {
  const m = new Uint8Array(w * h).fill(onlyRects?.length ? 0 : 1);
  const fill = (/** @type {number[]} */ [x, y, rw, rh], /** @type {number} */ v) => {
    for (let yy = Math.max(0, y); yy < Math.min(h, y + rh); yy++) for (let xx = Math.max(0, x); xx < Math.min(w, x + rw); xx++) m[yy * w + xx] = v;
  };
  for (const r of onlyRects ?? []) fill(r, 1);
  for (const r of ignoreRects ?? []) fill(r, 0);
  return m;
}

/**
 * The part of a preview at `origin` with the size of a capture (transparent where it runs out).
 * @param {PNG} png @param {number[]} origin @param {number} w @param {number} h
 */
function crop(png, [ox, oy], w, h) {
  const out = new PNG({ width: w, height: h });
  for (let y = 0; y < h && oy + y < png.height; y++) {
    const start = ((oy + y) * png.width + ox) * 4;
    png.data.copy(out.data, y * w * 4, start, start + Math.min(w, png.width - ox) * 4);
  }
  return out;
}

const rows = [];
for (const shot of shots) {
  const actual = readPng(shot.file);
  const full = readPng(join(previewsDir, `${shot.theme}-${shot.preview}.png`));
  const design = shot.previewOrigin ? crop(full, shot.previewOrigin, actual.width, actual.height) : full;
  const { width: w, height: h } = design;
  if (actual.width !== w || actual.height !== h) {
    console.error(`${shot.id} ${shot.theme}: app ${actual.width}x${actual.height}, design ${w}x${h}`);
    process.exit(1);
  }
  const m = mask(w, h, shot.only, shot.ignore);
  // Outside the mask both images get the design pixels, so they never count as different.
  const app = new PNG({ width: w, height: h });
  for (let i = 0; i < w * h; i++) {
    const src = m[i] ? actual.data : design.data;
    for (let c = 0; c < 4; c++) app.data[i * 4 + c] = src[i * 4 + c];
  }
  const diff = new PNG({ width: w, height: h });
  const different = pixelmatch(design.data, app.data, diff.data, w, h, { threshold: THRESHOLD, includeAA: true, alpha: 0.15 });
  // Dim what was not compared.
  for (let i = 0; i < w * h; i++) if (!m[i]) for (let c = 0; c < 3; c++) diff.data[i * 4 + c] = 255 - Math.round((255 - diff.data[i * 4 + c]) * 0.3);
  const compared = m.reduce((a, b) => a + b, 0);

  const dir = join(outDir, `${shot.theme}-${shot.id}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "design.png"), PNG.sync.write(design));
  writeFileSync(join(dir, "app.png"), PNG.sync.write(actual));
  writeFileSync(join(dir, "diff.png"), PNG.sync.write(diff));
  rows.push({
    screen: shot.id,
    theme: shot.theme,
    preview: `${shot.theme}-${shot.preview}.png`,
    compared,
    different,
    percent: compared ? (100 * different) / compared : 0,
    dir: relative(repoRoot, dir),
  });
}

const pad = (/** @type {string} */ s, /** @type {number} */ n) => s.padEnd(n);
console.log(`\n${pad("screen", 12)} ${pad("theme", 6)} ${pad("diff %", 8)} ${pad("pixels", 16)} images`);
for (const r of rows) {
  console.log(`${pad(r.screen, 12)} ${pad(r.theme, 6)} ${pad(r.percent.toFixed(3), 8)} ${pad(`${r.different}/${r.compared}`, 16)} ${r.dir}`);
}
// A run for some screens replaces their rows in the existing report, so it always matches the images.
const reportFile = join(outDir, "report.json");
/** @type {typeof rows} */
let report = rows;
if (only.length) {
  /** @type {typeof rows} */
  let previous = [];
  try {
    previous = JSON.parse(readFileSync(reportFile, "utf8"));
  } catch {
    // No earlier full run.
  }
  const fresh = new Set(rows.map((r) => `${r.theme}/${r.screen}`));
  report = [...previous.filter((r) => !fresh.has(`${r.theme}/${r.screen}`)), ...rows];
}
writeFileSync(reportFile, JSON.stringify(report, null, 2));
console.log(`\nreport: ${relative(repoRoot, reportFile)}`);
