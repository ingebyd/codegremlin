/*
 * Copyright 2026 Open Design contributors
 * Copyright 2026 Code Gremlin contributors (modifications)
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 *
 * Ported from open-design (https://github.com/nexu-io/open-design), file
 * apps/daemon/src/lint-artifact.ts at commit 74c02fa27b57cbcc7450308eede0fa6ef01b8803.
 *
 * MODIFIED by Code Gremlin (DES-143):
 *   - standalone module, no open-design imports (the finding type is local);
 *   - dropped rules tied to open-design's runtime and templates: `missing-section-anchor` (their
 *     comment mode), `slide-theme-missing` and `slide-rhythm` (their deck seed's theme classes),
 *     `sans-display` (their seeds bind a serif display face; our design systems may not);
 *   - added `external-resource` (scripts, stylesheets, fonts and imports from other hosts: a drawing is
 *     one self-contained file by default) and the ASCII `10x` spelling of invented metrics;
 *   - `raw-hex` counts every <style> block, not only the first;
 *   - `scroll-into-view` is P1; messages and fixes no longer point at open-design files;
 *   - `renderFindingsForAgent` became `renderFindingsForModel`: short, capped output for small models,
 *     telling the model to fix the file with `edit`;
 *   - `summarizeFindings` for the GUI; inputs above `MAX_LINT_BYTES` are not linted;
 *   - linear-time scanning (style blocks, CSS rules, tags and gradients are found with indexOf and one-pass
 *     tokenizers instead of backtracking regexes), CSS comments ignored by every check, whole attribute
 *     names (`data-src` is not `src`), the `--accent` exemption applies to that declaration only, and the
 *     left-accent card needs both declarations in one rule in any order; copy checks read the page text
 *     without scripts; inline styles count for raw hex.
 */

/**
 * Linter for HTML the agent draws (pages, slides, SVG diagrams in one `.html` file).
 *
 * Runs grep-style checks against the file and returns structured findings. P0 findings are the
 * common "AI look" tropes (purple gradients, emoji used as icons, invented metrics, filler copy) and
 * must be fixed; P1 and P2 are advisories. It does not parse HTML: cheap and deterministic, false
 * positives are tolerable because each finding carries a snippet the model can check.
 *
 * Wired into the `write` and `edit` tools: after a successful write of a `.html` file the findings are
 * appended to the tool result for the model (`renderFindingsForModel`) and summarized for the GUI.
 */

import type { HtmlLintSummary } from "./protocol.ts";

export type { HtmlLintSummary };

export type HtmlLintSeverity = "P0" | "P1" | "P2";

export interface HtmlLintFinding {
  severity: HtmlLintSeverity;
  /** Rule id, kebab-case, stable. */
  id: string;
  message: string;
  fix: string;
  snippet?: string;
}

/** Files above this size are not linted (the regexes are cheap, but not on megabytes). */
export const MAX_LINT_BYTES = 1024 * 1024;
/** At most this many findings go to the model; the rest are counted. */
export const MAX_FINDINGS_FOR_MODEL = 6;
/** Cap of the text appended to the tool result, in characters. */
export const MAX_LINT_OUTPUT_CHARS = 2000;

type CssDeclaration = { prop: string; value: string };
type CssTokenScope = {
  selectors: string[];
  tokens: Map<string, string>;
  isDefault: boolean;
  themeKeys: Set<string>;
};

const PURPLE_HEXES = [
  // Tailwind violet / purple: the original "AI look" palette.
  "#a855f7", "#9333ea", "#7c3aed", "#6d28d9", "#581c87",
  "#8b5cf6", "#a78bfa", "#c4b5fd", "#ddd6fe", "#ede9fe",
  // Tailwind indigo: the most reported AI tell. Solid uses are flagged by `ai-default-indigo`.
  "#6366f1", "#4f46e5", "#4338ca", "#3730a3", "#312e81",
  "#818cf8", "#a5b4fc", "#c7d2fe", "#e0e7ff", "#eef2ff",
];

// Blue and cyan stops of the two-stop blue to cyan "trust" gradient.
const TRUST_GRADIENT_BLUE_HEXES = [
  "#3b82f6", "#2563eb", "#1d4ed8", "#1e40af", "#1e3a8a",
  "#60a5fa", "#93c5fd", "#bfdbfe",
  "#0ea5e9", "#0284c7", "#0369a1", "#38bdf8", "#7dd3fc",
];
const TRUST_GRADIENT_CYAN_HEXES = [
  "#06b6d4", "#0891b2", "#0e7490", "#155e75", "#164e63",
  "#22d3ee", "#67e8f9", "#a5f3fc",
];

// The canonical "default LLM accent": even one solid use is a tell, unless the design system declares it
// as its `--accent` token.
export const AI_DEFAULT_INDIGO = ["#6366f1", "#4f46e5", "#4338ca", "#3730a3", "#8b5cf6", "#7c3aed", "#a855f7"];

const SLOP_EMOJI = ["✨", "🚀", "🎯", "⚡", "🔥", "💡", "📈", "🎨", "🛡️", "🌟", "💪", "🎉", "👋", "🙌", "✅", "⭐", "🏆"];

// Canonical AI-startup phrasings of invented metrics; catching every claim is hopeless.
const INVENTED_METRIC_PATTERNS = [
  /\b10[×x]\s+(faster|better|easier)\b/i,
  /\b100[×x]\s+(faster|better)\b/i,
  /\b99\.\d+%\s+uptime\b/i,
  /\bzero[- ]downtime\b/i,
  /\b3[×x]\s+more\s+(productive|efficient)\b/i,
];

const FILLER_PATTERNS = [
  /\bfeature\s+(one|two|three|1|2|3)\b/i,
  /\blorem\s+ipsum\b/i,
  /\bdolor\s+sit\s+amet\b/i,
  /\bplaceholder\s+text\b/i,
  /\bsample\s+content\b/i,
];

/** True for a path the linter checks: `.html` or `.htm`, any case. */
export function isHtmlPath(path: string): boolean {
  return /\.html?$/i.test(path);
}

/**
 * Run all checks against an HTML body. The checks are independent, so a new one is one more block here.
 * Empty, non-string and oversized (`MAX_LINT_BYTES`) inputs give no findings.
 */
export function lintHtml(rawHtml: unknown): HtmlLintFinding[] {
  const out: HtmlLintFinding[] = [];
  if (typeof rawHtml !== "string" || rawHtml.length === 0) return out;
  if (Buffer.byteLength(rawHtml, "utf8") > MAX_LINT_BYTES) return out;

  // Comments often hold examples that would fire false positives. Every scan below is linear in the
  // input: the lint runs on the daemon's thread, so no regex may backtrack over the whole file.
  const html = stripComments(rawHtml, "<!--", "-->");
  const split = splitStyles(html);
  const css = split.css;
  // CSS comments in inline styles and JS block comments in scripts are not rendered either. Only there: in markup a
  // `/*` is text or an attribute value (`accept="image/*"`), and would hide the rest of the page (DES-150).
  const outside = stripCodeComments(split.outside);
  // The page's text for the copy checks: without scripts and their data.
  const text = splitElement(outside, "script").outside;
  const rules = css.flatMap(cssRules);
  const inlineStyles = [...outside.matchAll(/(?:^|\s)style\s*=\s*(["'])([\s\S]*?)\1/gi)].map((m) => m[2] ?? "");
  const ruleText = rules.map((r) => `${r.selector}{${r.body}}`).join("\n");
  const has = (id: string) => out.some((f) => f.id === id);

  // P0: purple gradient backgrounds.
  const grads = gradients(`${outside}\n${ruleText}`);
  for (const hex of PURPLE_HEXES) {
    const g = grads.find((x) => x.toLowerCase().includes(hex));
    if (g) {
      out.push({
        severity: "P0",
        id: "purple-gradient",
        message: `Violet/purple gradient with ${hex}: a typical "AI look".`,
        fix: "Replace the gradient with a flat surface (var(--bg) or var(--surface)) or the accent at one intensity.",
        snippet: clip(g),
      });
      break;
    }
  }
  if (!has("purple-gradient")) {
    for (const g of grads) {
      const m = /\b(purple|violet)\b/i.exec(g);
      if (!m) continue;
      out.push({
        severity: "P0",
        id: "purple-gradient",
        message: `"${m[1]}" inside a gradient: a typical "AI look".`,
        fix: "Remove the gradient or use one solid color from the design tokens.",
        snippet: clip(g),
      });
      break;
    }
  }

  // P0: blue to cyan two-stop "trust" gradient (one corrective signal: skipped after purple-gradient).
  if (!has("purple-gradient")) {
    const tg = grads.find(isBlueCyanTrustGradient);
    if (tg) {
      out.push({
        severity: "P0",
        id: "trust-gradient",
        message: 'Blue to cyan two-stop "trust" gradient: a SaaS hero cliche.',
        fix: "Replace the gradient with a flat surface (var(--bg) or var(--surface)) or one design token color.",
        snippet: clip(tg),
      });
    }
  }

  // P0: solid AI-default indigo as accent. An `--accent` declaration in a global theme scope
  // (`:root { --accent: #6366f1 }`) is the design system speaking and is left out; every other
  // declaration stays in scope, so indigo laundered through `--primary` or a component variable fires.
  if (!has("purple-gradient")) {
    const scoped = rules.map((r) =>
      selectorListIsGlobalThemeScope(r.selector.trim()) ? r.body.split(";").filter((d) => !/^\s*--accent\s*:/i.test(d)).join(";") : r.body,
    );
    const forIndigo = `${outside}\n${scoped.join("\n")}`.toLowerCase();
    const hex = AI_DEFAULT_INDIGO.find((h) => forIndigo.includes(h));
    if (hex) {
      out.push({
        severity: "P0",
        id: "ai-default-indigo",
        message: `Default LLM accent color ${hex}: the most reported AI design tell.`,
        fix: "Use var(--accent) of the design system. If indigo is really wanted, declare it as `--accent` in :root.",
        snippet: hex,
      });
    }
  }

  // P0: emoji used as UI icons (right inside a heading, button, list item or icon span; not in prose).
  const emoji = findIconEmoji(outside);
  if (emoji) {
    out.push({
      severity: "P0",
      id: "emoji-icon",
      message: `Emoji "${emoji.emoji}" used as a UI icon.`,
      fix: "Replace it with a small inline SVG icon (1.6-1.8px stroke, currentColor) or remove the icon.",
      snippet: clip(emoji.snippet),
    });
  }

  // P0: rounded card with a left-border accent (both in one class rule).
  const card = rules.find(
    (r) => /\.[a-z-]/i.test(r.selector) && /border-left\s*:\s*\d+px\s+solid\b/i.test(r.body) && /border-radius\s*:\s*[1-9]/i.test(r.body),
  );
  if (card) {
    out.push({
      severity: "P0",
      id: "left-accent-card",
      message: "Rounded card with a colored left border: the canonical AI card pattern.",
      fix: "Drop either the border-radius or the border-left; prefer a hairline border all round.",
      snippet: clip(`${card.selector.trim()} { ${card.body.trim()} }`),
    });
  }

  // P0: invented metric phrasing.
  for (const re of INVENTED_METRIC_PATTERNS) {
    const m = re.exec(text);
    if (m) {
      out.push({
        severity: "P0",
        id: "invented-metric",
        message: `Suspected invented metric "${m[0]}": no numbers without a real source.`,
        fix: "Remove the claim or put a labelled placeholder until the user gives a real number.",
        snippet: clip(m[0]),
      });
      break;
    }
  }

  // P0: filler / lorem text.
  for (const re of FILLER_PATTERNS) {
    const m = re.exec(text);
    if (m) {
      out.push({
        severity: "P0",
        id: "filler-copy",
        message: `Filler copy "${m[0]}".`,
        fix: "Write copy specific to the request, or delete the section.",
        snippet: clip(m[0]),
      });
      break;
    }
  }

  // P1: resources from other hosts. A drawing is one self-contained file: it must work offline and in
  // the sandboxed preview. Placeholder image CDNs have their own finding below.
  const ext = findExternalResource(outside, css, rules);
  if (ext) {
    out.push({
      severity: "P1",
      id: "external-resource",
      message: "External script, stylesheet or font loaded from another host: the file is not self-contained.",
      fix: "Inline the CSS/JS, use system font stacks and inline SVG. Keep a CDN only if the user asked for it.",
      snippet: clip(ext),
    });
  }

  // P1: scrollIntoView yanks the host page across an iframe boundary (the preview is an iframe).
  if (/\.scrollIntoView\s*\(/.test(outside)) {
    out.push({
      severity: "P1",
      id: "scroll-into-view",
      message: "Element.scrollIntoView() scrolls the page that hosts the preview iframe too.",
      fix: 'Use scrollTo({ left, top, behavior: "smooth" }) on the actual scroll container.',
    });
  }

  // P1: ALL CAPS without letter-spacing (>= 0.06em), token-aware.
  const themes = buildResolvedThemes(extractCssTokens(rules));
  for (const r of rules) {
    if (!/text-transform\s*:\s*uppercase/i.test(r.body) || hasAdequateUppercaseTracking(r.body, themes)) continue;
    const selector = r.selector.trim();
    out.push({
      severity: "P1",
      id: "all-caps-no-tracking",
      message: `\`${selector.slice(0, 60)}\` sets text-transform: uppercase without letter-spacing >= 0.06em.`,
      fix: "Add `letter-spacing: 0.08em` to the same rule.",
      snippet: clip(`${selector} { ${r.body.trim()} }`),
    });
    break;
  }
  if (!has("all-caps-no-tracking")) {
    for (const decl of inlineStyles) {
      if (!/text-transform\s*:\s*uppercase/i.test(decl)) continue;
      if (!hasAdequateUppercaseTracking(decl, themes)) {
        out.push({
          severity: "P1",
          id: "all-caps-no-tracking",
          message: "Inline style sets text-transform: uppercase without letter-spacing >= 0.06em.",
          fix: "Add `letter-spacing: 0.08em` to the same inline style.",
          snippet: clip(decl.trim()),
        });
        break;
      }
    }
  }

  // P1: placeholder image CDNs.
  const placeholderHost = /^\s*https?:\/\/(?:images\.unsplash\.com|placehold\.co|placekitten\.com|via\.placeholder\.com|picsum\.photos|loremflickr\.com)/i;
  const extImg = [...tags(outside, "img")].find((t) => placeholderHost.test(attr(t, "src") ?? ""));
  if (extImg) {
    out.push({
      severity: "P1",
      id: "external-image",
      message: "Placeholder image from an external CDN: fragile, looks fake when it fails to load.",
      fix: "Use a neutral block (a div with a background and a label) or an inline SVG instead.",
      snippet: clip(extImg),
    });
  }

  // P1: many raw hex colors outside :root, design tokens probably not used. Up to 12 are fine (device
  // chrome and the like legitimately carry a few).
  const hexes = [...rules.filter((r) => r.selector.trim() !== ":root").map((r) => r.body), ...inlineStyles].flatMap(
    (body) => body.match(/#[0-9a-fA-F]{3,8}\b/g) ?? [],
  );
  if (hexes.length > 12) {
    out.push({
      severity: "P1",
      id: "raw-hex",
      message: `${hexes.length} raw hex colors outside :root: design tokens probably not used.`,
      fix: "Move colors into :root tokens (--bg, --surface, --fg, --muted, --border, --accent) and use var(); color-mix() for derived tones.",
      snippet: hexes.slice(0, 6).join(" "),
    });
  }

  // P1: too many accent uses inline in the body (outside <style>).
  const accentUsesInBody = (outside.match(/var\(--accent\)/g) ?? []).length;
  if (accentUsesInBody > 6) {
    out.push({
      severity: "P1",
      id: "accent-overuse",
      message: `var(--accent) used ${accentUsesInBody} times inline in the body: likely overused.`,
      fix: "Keep about 2 accent uses per screen (e.g. one eyebrow and one CTA); use var(--fg) or var(--muted) for the rest.",
    });
  }

  return out;
}

/** Findings sorted most severe first (stable). */
function sorted(findings: HtmlLintFinding[]): HtmlLintFinding[] {
  return [...findings].sort((a, b) => rank(a) - rank(b));
}

/** The GUI's view of a lint run; undefined when there are no findings. */
export function summarizeFindings(findings: HtmlLintFinding[]): HtmlLintSummary | undefined {
  if (findings.length === 0) return undefined;
  return {
    count: findings.length,
    p0: findings.filter((f) => f.severity === "P0").length,
    rules: sorted(findings).map((f) => f.id),
  };
}

/**
 * Findings as a short block for the model, appended to the `write`/`edit` result: most severe first, at
 * most `MAX_FINDINGS_FOR_MODEL` of them, within `MAX_LINT_OUTPUT_CHARS`. Empty when there are none.
 * `fixWith` names a tool the model has (DES-150): `edit`, `write` without it, `design_write` in a chat.
 */
export function renderFindingsForModel(findings: HtmlLintFinding[], path: string, fixWith: string = "edit"): string {
  if (findings.length === 0) return "";
  const list = sorted(findings);
  const p0 = list.filter((f) => f.severity === "P0").length;
  const head = [
    "<html-lint>",
    `${clip(path, 200)} has ${list.length} design issue${list.length === 1 ? "" : "s"} (${p0} P0 must fix, the rest should fix).`,
    `Fix them in the same file with ${fixWith}, then go on. Do not explain them to the user.`,
  ].join("\n");
  const tail = "</html-lint>";
  // The line naming the findings from `from` on that did not fit, or "" when all did.
  const more = (from: number) =>
    from >= list.length ? "" : clip(`- and ${list.length - from} more (${list.slice(from).map((f) => f.id).join(", ")})`, 200);
  const items: string[] = [];
  let size = head.length + 1 + tail.length;
  for (const f of list.slice(0, MAX_FINDINGS_FOR_MODEL)) {
    const lines = [`- [${f.severity}] ${f.id}: ${f.message}`, `  Fix: ${f.fix}`];
    if (f.snippet) lines.push(`  Snippet: ${clip(f.snippet, 120)}`);
    const item = lines.join("\n");
    // Room for this item and for the "more" line that would follow it.
    const after = more(items.length + 1);
    if (size + item.length + 1 + (after ? after.length + 1 : 0) > MAX_LINT_OUTPUT_CHARS) break;
    items.push(item);
    size += item.length + 1;
  }
  const rest = more(items.length);
  if (rest) items.push(rest);
  return [head, ...items, tail].join("\n");
}

function rank(f: HtmlLintFinding): number {
  return f.severity === "P0" ? 0 : f.severity === "P1" ? 1 : 2;
}

function clip(s: string, max = 200): string {
  if (!s) return "";
  const trimmed = s.replace(/\s+/g, " ").trim();
  return trimmed.length > max ? `${trimmed.slice(0, max - 3)}...` : trimmed;
}

type CssRule = { selector: string; body: string };

/** `s` without comments from `open` to `close`; an unclosed comment runs to the end, as in a browser. */
function stripComments(s: string, open: string, close: string): string {
  let out = "";
  let at = 0;
  for (;;) {
    const i = s.indexOf(open, at);
    if (i < 0) return out + s.slice(at);
    out += s.slice(at, i);
    const j = s.indexOf(close, i + open.length);
    if (j < 0) return out;
    at = j + close.length;
  }
}

/** `html` with `/* *\/` comments taken out of `<script>` contents and `style` / `on*` attribute values only. */
function stripCodeComments(html: string): string {
  const lower = asciiLower(html);
  let out = "";
  let at = 0;
  for (;;) {
    const i = lower.indexOf("<script", at);
    if (i < 0) break;
    const after = lower[i + 7];
    if (after !== undefined && !/[\s>/]/.test(after)) {
      out += stripStyleAttrComments(html.slice(at, i + 7));
      at = i + 7;
      continue;
    }
    const gt = lower.indexOf(">", i);
    if (gt < 0) break;
    out += stripStyleAttrComments(html.slice(at, gt + 1));
    const end = lower.indexOf("</script", gt);
    out += stripComments(html.slice(gt + 1, end < 0 ? html.length : end), "/*", "*/");
    if (end < 0) return out;
    // The end tag is copied as it is.
    const endGt = lower.indexOf(">", end);
    out += html.slice(end, endGt < 0 ? html.length : endGt + 1);
    at = endGt < 0 ? html.length : endGt + 1;
  }
  return out + stripStyleAttrComments(html.slice(at));
}

/** Markup with `/* *\/` comments taken out of its code attributes: `style` and `on*` handlers, quoted or not. */
function stripStyleAttrComments(markup: string): string {
  if (!markup.includes("/*")) return markup;
  return markup.replace(
    /(\s(?:style|on[a-z]+)\s*=\s*)(?:(["'])([\s\S]*?)\2|([^\s>"']+))/gi,
    (_m, head: string, q: string | undefined, quoted: string | undefined, bare: string | undefined) =>
      q !== undefined ? `${head}${q}${stripComments(quoted ?? "", "/*", "*/")}${q}` : `${head}${stripComments(bare ?? "", "/*", "*/")}`,
  );
}

/** ASCII-only lowercase: offsets stay those of the source (Unicode case mapping can change lengths). */
function asciiLower(s: string): string {
  return s.replace(/[A-Z]+/g, (m) => m.toLowerCase());
}

/** The HTML outside `<style>` elements, and the CSS of each of them without CSS comments. */
function splitStyles(html: string): { outside: string; css: string[] } {
  const { outside, inner } = splitElement(html, "style");
  return { outside, css: inner.map((c) => stripComments(c, "/*", "*/")) };
}

/** The HTML outside `<name>` elements (tags included), and the content of each of them. */
function splitElement(html: string, name: string): { outside: string; inner: string[] } {
  const open = `<${name}`;
  const close = `</${name}`;
  const lower = asciiLower(html);
  const inner: string[] = [];
  let outside = "";
  let at = 0;
  for (;;) {
    const i = lower.indexOf(open, at);
    if (i < 0) break;
    const after = lower[i + open.length];
    if (after !== undefined && !/[\s>/]/.test(after)) {
      outside += html.slice(at, i + open.length);
      at = i + open.length;
      continue;
    }
    const gt = lower.indexOf(">", i);
    if (gt < 0) break;
    outside += html.slice(at, i);
    const end = lower.indexOf(close, gt);
    inner.push(html.slice(gt + 1, end < 0 ? html.length : end));
    if (end < 0) {
      at = html.length;
      break;
    }
    const endGt = lower.indexOf(">", end);
    at = endGt < 0 ? html.length : endGt + 1;
  }
  return { outside: outside + html.slice(at), inner };
}

/**
 * The innermost `selector { body }` rules of a stylesheet in one pass (an `@media` wrapper is not a rule,
 * the rules inside it are). The selector is the text since the previous brace.
 */
function cssRules(css: string): CssRule[] {
  const rules: CssRule[] = [];
  let start = 0;
  let open = -1;
  let selector = "";
  for (let i = 0; i < css.length; i++) {
    const ch = css.charCodeAt(i);
    if (ch === 123) {
      selector = css.slice(start, i);
      open = i;
      start = i + 1;
    } else if (ch === 125) {
      if (open >= 0) rules.push({ selector, body: css.slice(open + 1, i) });
      open = -1;
      start = i + 1;
    } else if (ch === 59 && open < 0) {
      // A statement at-rule (`@layer a, b;`, `@import ...;`) ends here: the next selector starts after it.
      start = i + 1;
    }
  }
  return rules;
}

/** Each `linear-gradient(...)` up to its matching `)`; one nested inside another is part of the outer one. */
function gradients(s: string): string[] {
  const lower = asciiLower(s);
  const out: string[] = [];
  let at = 0;
  for (;;) {
    const i = lower.indexOf("linear-gradient(", at);
    if (i < 0) return out;
    let depth = 0;
    let close = -1;
    for (let k = i + 15; k < lower.length; k++) {
      const c = lower.charCodeAt(k);
      if (c === 40) depth++;
      else if (c === 41 && --depth === 0) {
        close = k;
        break;
      }
    }
    if (close < 0) return out;
    out.push(s.slice(i, close + 1));
    at = close + 1;
  }
}

/** Opening tags `<name ...>` in `html`, in order. */
function* tags(html: string, name: string): Generator<string> {
  const lower = asciiLower(html);
  const open = `<${name}`;
  let at = 0;
  for (;;) {
    const i = lower.indexOf(open, at);
    if (i < 0) return;
    const after = lower[i + open.length];
    if (after !== undefined && !/[\s>/]/.test(after)) {
      at = i + open.length;
      continue;
    }
    const gt = tagEnd(html, i);
    if (gt < 0) return;
    yield html.slice(i, gt + 1);
    at = gt + 1;
  }
}

/** Index of the `>` that ends the tag starting at `i`, skipping quoted attribute values; -1 when none. */
function tagEnd(html: string, i: number): number {
  let quote = "";
  let prev = "";
  for (let k = i; k < html.length; k++) {
    const c = html[k]!;
    if (quote) {
      if (c === quote) quote = "";
      continue;
    }
    if ((c === '"' || c === "'") && prev === "=") quote = c;
    else if (c === ">") return k;
    if (!/\s/.test(c)) prev = c;
  }
  return -1;
}

/** The value of attribute `name` of an opening tag, read attribute by attribute (quotes respected). */
function attr(tag: string, name: string): string | undefined {
  const ws = (c: string | undefined) => c !== undefined && /\s/.test(c);
  let i = 1;
  while (i < tag.length && !/[\s/>]/.test(tag[i]!)) i++;
  while (i < tag.length) {
    while (ws(tag[i]) || tag[i] === "/") i++;
    if (i >= tag.length || tag[i] === ">") return undefined;
    let j = i;
    while (j < tag.length && !/[\s/>=]/.test(tag[j]!)) j++;
    const key = tag.slice(i, j).toLowerCase();
    i = j;
    while (ws(tag[i])) i++;
    let value = "";
    if (tag[i] === "=") {
      i++;
      while (ws(tag[i])) i++;
      const q = tag[i];
      if (q === '"' || q === "'") {
        const end = tag.indexOf(q, i + 1);
        const e = end < 0 ? tag.length : end;
        value = tag.slice(i + 1, e);
        i = e + 1;
      } else {
        let k = i;
        while (k < tag.length && !/[\s>]/.test(tag[k]!)) k++;
        value = tag.slice(i, k);
        i = k;
      }
    }
    if (key === name) return value;
  }
  return undefined;
}

/** An absolute or protocol-relative http(s) URL: another host. */
function isRemoteUrl(url: string | undefined): boolean {
  return url !== undefined && /^\s*(?:https?:)?\/\//i.test(url);
}
const REMOTE_URL = String.raw`(?:https?:)?\/\/`;

/**
 * The first script, stylesheet, font or CSS import loaded from another host, or null. Links that are not
 * stylesheets (an `<a href>`, `rel="canonical"`) and images are not resources the page needs to render.
 */
function findExternalResource(outside: string, css: string[], rules: CssRule[]): string | null {
  for (const tag of tags(outside, "script")) if (isRemoteUrl(attr(tag, "src"))) return tag;
  for (const tag of tags(outside, "link")) {
    const rel = (attr(tag, "rel") ?? "").toLowerCase().split(/\s+/);
    if (!rel.some((r) => r === "stylesheet" || r === "preload" || r === "modulepreload")) continue;
    if (isRemoteUrl(attr(tag, "href"))) return tag;
  }
  for (const sheet of css) {
    const imp = new RegExp(String.raw`@import\s*(?:url\(\s*)?["']?${REMOTE_URL}[^\s"'<>);]*`, "i").exec(sheet);
    if (imp) return imp[0];
  }
  for (const r of rules) {
    if (r.selector.trim().toLowerCase() !== "@font-face") continue;
    const src = new RegExp(String.raw`url\(\s*["']?${REMOTE_URL}[^\s"'<>)]*`, "i").exec(r.body);
    if (src) return src[0];
  }
  return null;
}

/** The first emoji of `SLOP_EMOJI` right inside a heading, button, list item or icon span, with its tag. */
const ICON_TAG = /^<(?:h[1-6]|button|li|span\s+class="[^"]*icon[^"]*")(?:[\s>/]|$)/i;
function findIconEmoji(html: string): { emoji: string; snippet: string } | null {
  for (const e of SLOP_EMOJI) {
    let at = 0;
    // Bounded: each check looks back at most 2000 characters.
    for (let checks = 0; checks < 200; checks++) {
      const idx = html.indexOf(e, at);
      if (idx < 0) break;
      at = idx + e.length;
      const from = Math.max(0, idx - 2000);
      const win = html.slice(from, idx);
      const lt = win.lastIndexOf("<");
      if (lt < 0) continue;
      const gt = win.indexOf(">", lt);
      if (gt < 0) continue;
      if (ICON_TAG.test(win.slice(lt, gt + 1))) return { emoji: e, snippet: html.slice(from + lt, idx + e.length) };
    }
  }
  return null;
}

// True when a gradient's stops hold both a blue (hex or keyword) and a cyan.
function isBlueCyanTrustGradient(gradient: string): boolean {
  const grad = gradient.toLowerCase();
  const hasBlue = TRUST_GRADIENT_BLUE_HEXES.some((h) => grad.includes(h)) || /\bblue\b/.test(grad);
  const hasCyan = TRUST_GRADIENT_CYAN_HEXES.some((h) => grad.includes(h)) || /\bcyan\b/.test(grad);
  return hasBlue && hasCyan;
}

// True when the declaration body has letter-spacing of at least 0.06em of the element's own font, in
// every theme. `em` compares directly; `px` and `rem` (root assumed 16px) compare with a same-rule
// `font-size` in px/rem; a same-rule font-size in another unit fails; with none, at least 1px passes
// (about 0.06em of a 16px body).
const ROOT_FONT_PX = 16;
const MAX_TRACKED_BODY = 4000;
const MAX_TOKEN_SCOPES = 32;
const MAX_THEMES = 8;
function hasAdequateUppercaseTracking(body: string, themes: Map<string, string>[]): boolean {
  // A rule this long is not hand-written typography; skip rather than resolve vars over it per theme.
  if (body.length > MAX_TRACKED_BODY) return true;
  for (const themeMap of themes) {
    const resolved = resolveCssVars(body, themeMap);
    if (resolved !== null && !isResolvedTrackingAdequate(resolved)) return false;
  }
  return true;
}

// Uses the LAST `letter-spacing` and `font-size` declarations, as the cascade does within one rule.
function isResolvedTrackingAdequate(body: string): boolean {
  const decls = parseDeclarations(body);
  const ls = findLastDecl(decls, "letter-spacing");
  if (!ls) return false;
  const lsMatch = /^(-?\d*\.?\d+)\s*(em|px|rem)\b/i.exec(ls.value);
  if (!lsMatch || lsMatch[1] == null || lsMatch[2] == null) return false;
  const v = parseFloat(lsMatch[1]);
  const unit = lsMatch[2].toLowerCase();
  if (unit === "em") return v >= 0.06;
  const trackingPx = unit === "rem" ? v * ROOT_FONT_PX : v;
  const fsPx = resolveFontSizePx(decls);
  if (fsPx != null) return fsPx > 0 && trackingPx >= fsPx * 0.06;
  if (decls.some((d) => d.prop === "font-size")) return false;
  return trackingPx >= 1;
}

// Per-theme effective token maps: the default theme plus one per theme-attribute selector. Default scopes
// (bare `:root` / `html` / `body`) apply to every theme, variant scopes only to theirs, in source order.
function buildResolvedThemes(scopes: CssTokenScope[]): Map<string, string>[] {
  const themeKeys = new Set(["default"]);
  // Bounded: tracking is checked once per theme.
  for (const scope of scopes) for (const k of scope.themeKeys) if (themeKeys.size < MAX_THEMES) themeKeys.add(k);
  const themes = new Map<string, Map<string, string>>();
  for (const k of themeKeys) themes.set(k, new Map());
  for (const scope of scopes) {
    const targets = scope.isDefault ? [...themes.values()] : [...scope.themeKeys].map((k) => themes.get(k));
    for (const map of targets) {
      if (!map) continue;
      for (const [k, v] of scope.tokens) map.set(k, v);
    }
  }
  return Array.from(themes.values());
}

function isBareGlobalSelector(s: string): boolean {
  return /^(?::root|html|body)$/.test(s);
}

function findLastDecl(decls: CssDeclaration[], prop: string): CssDeclaration | undefined {
  for (let i = decls.length - 1; i >= 0; i--) {
    const decl = decls[i];
    if (decl && decl.prop === prop) return decl;
  }
  return undefined;
}

// `{ prop, value }` entries of a declaration body, property names lowercased, custom properties skipped.
function parseDeclarations(body: string): CssDeclaration[] {
  const out: CssDeclaration[] = [];
  for (const raw of body.split(";")) {
    const idx = raw.indexOf(":");
    if (idx < 0) continue;
    const prop = raw.slice(0, idx).trim().toLowerCase();
    if (!prop || prop.startsWith("--")) continue;
    const value = raw.slice(idx + 1).trim();
    if (!value) continue;
    out.push({ prop, value });
  }
  return out;
}

// The last same-rule `font-size` in px (rem converted), or null when absent or in another unit.
function resolveFontSizePx(decls: CssDeclaration[]): number | null {
  const fs = findLastDecl(decls, "font-size");
  if (!fs) return null;
  const m = /^(-?\d*\.?\d+)\s*(px|rem)\b/i.exec(fs.value);
  if (!m || m[1] == null || m[2] == null) return null;
  const v = parseFloat(m[1]);
  return m[2].toLowerCase() === "rem" ? v * ROOT_FONT_PX : v;
}

// CSS custom properties declared in global theme scopes (`:root`, `html`, theme-attribute selectors), one
// record per rule, last write wins within a rule.
function extractCssTokens(rules: CssRule[]): CssTokenScope[] {
  const scopes: CssTokenScope[] = [];
  for (const r of rules) {
    const sel = r.selector.trim();
    if (!selectorListIsGlobalThemeScope(sel)) continue;
    const selectors = sel.split(",").map((s) => s.trim()).filter(Boolean);
    const isDefault = selectors.some(isBareGlobalSelector);
    const themeKeys = new Set(selectors.filter((s) => !isBareGlobalSelector(s)));
    const tokens = new Map<string, string>();
    for (const decl of r.body.split(";").map((d) => d.trim()).filter(Boolean)) {
      const dm = /^(--[\w-]+)\s*:\s*(.+)$/.exec(decl);
      if (dm?.[1] != null && dm[2] != null) tokens.set(dm[1], dm[2].trim());
    }
    if (tokens.size === 0) continue;
    scopes.push({ selectors, tokens, isDefault, themeKeys });
    // Bounded: tracking is checked once per theme.
    if (scopes.length >= MAX_TOKEN_SCOPES) break;
  }
  return scopes;
}

// Replace `var(--name)` and `var(--name, fallback)` with token values, a few hops deep (bounded, so a
// cyclic definition terminates).
const VAR_RESOLVE_MAX_DEPTH = 4;
function resolveCssVars(body: string, tokens: Map<string, string>): string | null {
  let out = body;
  for (let i = 0; i < VAR_RESOLVE_MAX_DEPTH; i++) {
    const next = out.replace(/var\(\s*(--[\w-]+)\s*(?:,\s*([^()]*))?\)/g, (full: string, name: string, fallback: string | undefined) => {
      const v = tokens.get(name);
      if (v != null) return v;
      if (fallback != null) return fallback.trim();
      return full;
    });
    if (next === out) break;
    // Token values are not bounded: a body that grows past the cap is not checked further.
    if (next.length > MAX_TRACKED_BODY) return null;
    out = next;
  }
  return out;
}

function selectorListIsGlobalThemeScope(selector: string): boolean {
  const parts = selector.split(",").map((s) => s.trim()).filter(Boolean);
  return parts.length > 0 && parts.every(isGlobalThemeScopeSelector);
}

// Attribute selectors count as global theme scopes only for known theme switches, so component or state
// attributes (`[data-variant="primary"]`) keep indigo laundering in scope.
const GLOBAL_THEME_ATTRIBUTES = new Set(["data-theme", "data-color-scheme", "data-mode"]);

function isGlobalThemeScopeSelector(s: string): boolean {
  const tagAttr = /^(?::root|html|body)(?:\[([a-zA-Z-]+)(?:[*^$|~]?=[^\]]*)?\])?$/.exec(s);
  if (tagAttr) {
    const attrName = tagAttr[1];
    return !attrName || GLOBAL_THEME_ATTRIBUTES.has(attrName.toLowerCase());
  }
  const bareAttrName = /^\[([a-zA-Z-]+)(?:[*^$|~]?=[^\]]*)?\]$/.exec(s)?.[1];
  return !!bareAttrName && GLOBAL_THEME_ATTRIBUTES.has(bareAttrName.toLowerCase());
}

/**
 * Lint a file just written by `write` or `edit` (DES-143): the text for the model and the GUI summary, or
 * undefined when the path is not HTML or the file is clean. Never throws: a linter bug must not fail a
 * write that already happened.
 */
export function lintAfterWrite(path: string, content: string, fixWith?: string): { text: string; summary: HtmlLintSummary } | undefined {
  if (!isHtmlPath(path)) return undefined;
  try {
    const findings = lintHtml(content);
    const summary = summarizeFindings(findings);
    if (!summary) return undefined;
    return { text: renderFindingsForModel(findings, path, fixWith), summary };
  } catch {
    return undefined;
  }
}
