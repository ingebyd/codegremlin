// `color_contrast` (ROLE-191, SPEC 6.18): the exact WCAG 2.x contrast ratio of two colors, for the roles that check
// accessibility (Designer, Reviewer). A small model cannot compute it reliably in its head. A role tool: only a role that
// lists it has it, so the base roles' prompt does not grow. Pure computation: never asked about.
import type { AgentTool } from "@mariozechner/pi-agent-core";
import { Type } from "typebox";
import { textResult, throwIfAborted } from "./common.ts";

export const COLOR_CONTRAST_TOOL = "color_contrast";

/** A color in sRGB: channels 0-255 (not rounded), alpha 0-1. */
export interface Rgba {
  r: number;
  g: number;
  b: number;
  a: number;
}

/** The WCAG 2.x thresholds the tool reports (all inclusive). */
export const CONTRAST_CHECKS = [
  { key: "aaNormal", label: "AA normal text", min: 4.5 },
  { key: "aaLarge", label: "AA large text", min: 3 },
  { key: "aaaNormal", label: "AAA normal text", min: 7 },
  { key: "aaaLarge", label: "AAA large text", min: 4.5 },
  { key: "uiComponents", label: "UI components and focus (AA)", min: 3 },
] as const;

export type ContrastCheckKey = (typeof CONTRAST_CHECKS)[number]["key"];

export interface ContrastResult {
  /** The exact ratio, 1 to 21. */
  ratio: number;
  /** The ratio as shown, two decimals; never rounded up across a threshold it fails. */
  shown: string;
  /** The foreground as seen: laid over the background when it is translucent. */
  foreground: Rgba;
  background: Rgba;
  pass: Record<ContrastCheckKey, boolean>;
}

const FORMS = "Use #rgb, #rgba, #rrggbb, #rrggbbaa, rgb(r, g, b) or rgba(r, g, b, a)";

const NUMBER = String.raw`[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?`;
const CHANNEL = String.raw`(${NUMBER})(%?)`;
const COMMAS = new RegExp(String.raw`^rgba?\(\s*${CHANNEL}\s*,\s*${CHANNEL}\s*,\s*${CHANNEL}\s*(?:,\s*${CHANNEL}\s*)?\)$`, "i");
const SPACES = new RegExp(String.raw`^rgba?\(\s*${CHANNEL}\s+${CHANNEL}\s+${CHANNEL}\s*(?:\/\s*${CHANNEL}\s*)?\)$`, "i");

/** A CSS color in one of `FORMS`; throws an error the model reads for anything else. */
export function parseColor(input: string): Rgba {
  const text = typeof input === "string" ? input.trim() : "";
  if (text === "") throw new Error(`A color is missing. ${FORMS}.`);
  const hex = /^#?([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(text);
  if (hex) {
    let h = hex[1]!;
    if (h.length <= 4) h = [...h].map((c) => c + c).join("");
    const byte = (i: number) => parseInt(h.slice(i, i + 2), 16);
    return { r: byte(0), g: byte(2), b: byte(4), a: h.length === 8 ? byte(6) / 255 : 1 };
  }
  const legacy = COMMAS.exec(text);
  const m = legacy ?? SPACES.exec(text);
  if (!m) throw new Error(`"${text}" is not a color this tool reads. ${FORMS}.`);
  const channels = [m.slice(1, 3), m.slice(3, 5), m.slice(5, 7)];
  // The comma form takes numbers or percentages for the channels, not both in one color; the space form may mix them.
  if (legacy && new Set(channels.map(([, pct]) => pct)).size > 1) throw new Error(`"${text}": give all three channels as numbers or all as percentages.`);
  // Out-of-range values are clamped, as CSS does (`rgb(300 0 0)` paints as `#ff0000`).
  const clamp = (v: number, max: number) => {
    if (!Number.isFinite(v)) throw new Error(`"${text}": a value is not a finite number.`);
    return Math.min(max, Math.max(0, v));
  };
  const [r, g, b] = channels.map(([value, pct]) => {
    const n = Number(value);
    return clamp(pct ? (n / 100) * 255 : n, 255);
  });
  const a = m[7] === undefined ? 1 : clamp(m[8] ? Number(m[7]) / 100 : Number(m[7]), 1);
  return { r: r!, g: g!, b: b!, a };
}

/** `fg` laid over an opaque `bg` (source-over in sRGB, as browsers paint it). */
export function composite(fg: Rgba, bg: Rgba): Rgba {
  const mix = (f: number, b: number) => f * fg.a + b * (1 - fg.a);
  return { r: mix(fg.r, bg.r), g: mix(fg.g, bg.g), b: mix(fg.b, bg.b), a: 1 };
}

/** WCAG 2.x relative luminance of an opaque color. */
export function luminance(c: Rgba): number {
  const lin = (v: number) => {
    const s = v / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(c.r) + 0.7152 * lin(c.g) + 0.0722 * lin(c.b);
}

/** The ratio with two decimals; floored when rounding would lift a failing ratio to a threshold. */
function showRatio(ratio: number): string {
  const rounded = Math.round(ratio * 100) / 100;
  const crosses = CONTRAST_CHECKS.some((c) => ratio < c.min && rounded >= c.min);
  return (crosses ? Math.floor(ratio * 100) / 100 : rounded).toFixed(2);
}

/** The contrast of `foreground` on `background` (a translucent foreground is laid over it; the background must be opaque). */
export function colorContrast(foreground: string, background: string): ContrastResult {
  const fg = parseColor(foreground);
  const bg = parseColor(background);
  if (bg.a < 1) throw new Error(`The background "${background.trim()}" is translucent: give the opaque color it shows on the page.`);
  const seen = fg.a < 1 ? composite(fg, bg) : fg;
  const [hi, lo] = [luminance(seen), luminance(bg)].sort((x, y) => y - x) as [number, number];
  const ratio = (hi + 0.05) / (lo + 0.05);
  const pass = Object.fromEntries(CONTRAST_CHECKS.map((c) => [c.key, ratio >= c.min])) as Record<ContrastCheckKey, boolean>;
  return { ratio, shown: showRatio(ratio), foreground: seen, background: bg, pass };
}

/**
 * An opaque color as the model can reuse it: `#rrggbb` when its channels are whole, else `about rgb(...)` with two
 * decimals (a rounded hex could fail a check the exact color passes).
 */
export function colorLabel(c: Rgba): string {
  const channels = [c.r, c.g, c.b];
  if (channels.every(Number.isInteger)) return `#${channels.map((v) => v.toString(16).padStart(2, "0")).join("")}`;
  const two = channels.map((v) => Math.round(v * 100) / 100);
  return `${two.every((v, i) => v === channels[i]) ? "" : "about "}rgb(${two.join(" ")})`;
}

/** The result as the model reads it. */
export function contrastText(foreground: string, background: string, r: ContrastResult): string {
  const fg = foreground.trim();
  const seen = colorLabel(r.foreground);
  const head = `Contrast ${r.shown}:1, ${fg}${fg.toLowerCase() === seen ? "" : ` (seen as ${seen})`} on ${background.trim()}.`;
  const lines = CONTRAST_CHECKS.map((c) => `- ${c.label}, ${c.min}:1: ${r.pass[c.key] ? "pass" : "fail"}`);
  return [head, ...lines].join("\n");
}

export interface ColorContrastDetails {
  ratio: number;
  pass: Record<ContrastCheckKey, boolean>;
}

const params = Type.Object({
  foreground: Type.String({ description: "Text or UI color" }),
  background: Type.String({ description: "Opaque background color" }),
});

export function createColorContrastTool(): AgentTool<typeof params, ColorContrastDetails> {
  return {
    name: COLOR_CONTRAST_TOOL,
    label: "Color contrast",
    description: "WCAG 2.x contrast ratio of two colors, with AA and AAA pass or fail. Colors: #hex, rgb() or rgba(); a translucent foreground is laid over the background.",
    parameters: params,
    async execute(_id, args, signal) {
      throwIfAborted(signal);
      const foreground = typeof args.foreground === "string" ? args.foreground : "";
      const background = typeof args.background === "string" ? args.background : "";
      const r = colorContrast(foreground, background);
      return textResult(contrastText(foreground, background, r), { ratio: r.ratio, pass: r.pass });
    },
  };
}
