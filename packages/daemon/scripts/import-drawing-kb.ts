#!/usr/bin/env bun
// Imports the drawing knowledge (DES-142, SPEC «Рисование») from open-design at a pinned commit into
// src/drawing/kb/, then regenerates src/drawing/kb/index.ts (the catalog the daemon embeds).
//
//   bun scripts/import-drawing-kb.ts                     fetch the pinned commit with git into a temp folder
//   bun scripts/import-drawing-kb.ts <open-design dir>   use a checkout of the pinned commit
//   bun scripts/import-drawing-kb.ts --index-only        only regenerate index.ts (after editing curated files)
//
// What the script writes from upstream (mechanical, repeatable):
//   - kb/systems/<slug>/DESIGN.md: upstream DESIGN.md trimmed to its theme, color, typography, layout and
//     do/don't sections, about 1k tokens; kb/systems/<slug>/tokens.css: upstream tokens.css without comments, a
//     token that repeats an indigo accent as `var(--accent)` (`accentRefs`);
//   - kb/templates/<name>/example.html: upstream example files without their `data-od-*` attributes.
// Everywhere the em dash becomes a hyphen (the project never uses that character).
// Curated by hand (derived from upstream, see kb/SOURCES.md; the script does not touch them):
//   kb/craft/*.md and kb/templates/<name>/guide.md, and the own templates svg-chart and svg-diagram.
// Upstream files are only read as text; nothing from the checkout is executed.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { AI_DEFAULT_INDIGO } from "../src/html-lint.ts";

export const UPSTREAM_REPO = "https://github.com/nexu-io/open-design.git";
export const UPSTREAM_COMMIT = "74c02fa27b57cbcc7450308eede0fa6ef01b8803";

const KB = join(import.meta.dir, "..", "src", "drawing", "kb");

/** Design systems taken: generic styles first, then brand ones (user decision 2026-12-01: brands allowed). */
export const SYSTEMS = [
  // generic
  "default", "minimal", "clean", "modern", "editorial", "warm-editorial", "brutalism", "neobrutalism",
  "glassmorphism", "corporate", "material", "luxury", "retro", "paper", "friendly", "mono",
  // brands
  "apple", "stripe", "linear-app", "notion", "vercel", "github", "figma", "spotify",
  "airbnb", "openai", "claude", "tesla", "nike", "slack", "supabase", "raycast",
];

/** Upstream example files: our template name and its upstream path. */
export const TEMPLATE_EXAMPLES: { name: string; from: string }[] = [
  { name: "page", from: "design-templates/web-prototype/example.html" },
  { name: "landing", from: "design-templates/saas-landing/example.html" },
  { name: "dashboard", from: "design-templates/dashboard/example.html" },
  { name: "slides", from: "templates/deck-framework.html" },
];

/** Most characters of a trimmed DESIGN.md (about 1k tokens). */
export const DESIGN_MAX_CHARS = 4400;

/** Sections kept from a DESIGN.md, in this order, each with its share of characters. */
const SECTIONS: { re: RegExp; budget: number; firstParagraph?: boolean }[] = [
  { re: /theme|atmosphere|overview/i, budget: 650, firstParagraph: true },
  { re: /colou?r/i, budget: 1300 },
  { re: /typograph/i, budget: 900 },
  { re: /layout|spacing/i, budget: 450 },
  { re: /do'?s|don'?t|anti-pattern/i, budget: 800 },
];

function fail(msg: string): never {
  console.error(`import-drawing-kb: ${msg}`);
  process.exit(1);
}

function git(cwd: string, args: string[]): string {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (r.status !== 0) fail(`git ${args.join(" ")}: ${r.stderr.trim()}`);
  return r.stdout.trim();
}

/** Lines of `text` from the start that fit in `budget` characters (whole lines only). */
function headLines(lines: string[], budget: number): string[] {
  const out: string[] = [];
  let used = 0;
  for (const l of lines) {
    if (used + l.length + 1 > budget) break;
    out.push(l);
    used += l.length + 1;
  }
  // A cut table or list should not end on its heading.
  while (out.length && /^(#{3,}\s|\|[-:| ]+\|\s*$)/.test(out.at(-1)!)) out.pop();
  return out;
}

/** The kept part of an upstream DESIGN.md, about 1k tokens. Exported for tests of the script itself. */
export function trimDesign(md: string, slug: string): string {
  const lines = md.replace(/\r\n/g, "\n").split("\n");
  const title = lines.find((l) => l.startsWith("# ")) ?? `# ${slug}`;
  const quotes: string[] = [];
  // The blockquote right under the title (category and one line), blank lines before it skipped.
  for (const l of lines.slice(lines.indexOf(title) + 1)) {
    if (l.startsWith(">")) quotes.push(l);
    else if (l.trim() !== "" || quotes.length) break;
  }
  const sections: { heading: string; body: string[] }[] = [];
  for (const l of lines) {
    if (l.startsWith("## ")) sections.push({ heading: l.replace(/^##\s+\d+\.\s*/, "## "), body: [] });
    else sections.at(-1)?.body.push(l);
  }
  const out = [title, ...quotes, `> Trimmed from open-design design-systems/${slug}/DESIGN.md (Apache-2.0).`];
  const used = new Set<number>();
  for (const s of SECTIONS) {
    const i = sections.findIndex((x, j) => !used.has(j) && s.re.test(x.heading));
    if (i === -1) continue;
    used.add(i);
    let body = sections[i]!.body.join("\n").replace(/\n{3,}/g, "\n\n").trim().split("\n");
    if (s.firstParagraph) body = body.slice(0, Math.max(1, body.indexOf("")));
    const kept = headLines(body, s.budget);
    if (kept.length === 0) continue;
    out.push("", sections[i]!.heading, ...kept);
  }
  let text = `${out.join("\n").replace(/\n{3,}/g, "\n\n").trim()}\n`;
  if (text.length > DESIGN_MAX_CHARS) text = `${headLines(text.split("\n"), DESIGN_MAX_CHARS).join("\n").trim()}\n`;
  return text;
}

/** An upstream tokens.css without its comments and blank lines. */
export function stripCss(css: string, from: string): string {
  const body = css
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/[ \t]+$/gm, "")
    .replace(/\n\s*\n+/g, "\n")
    .trim();
  return `/* From open-design ${from} (Apache-2.0), comments removed. */\n${body}\n`;
}

/**
 * A tokens.css where a token repeats the accent's own value and that value is a color the HTML lint allows only as
 * `--accent` (Tailwind indigo): the token refers to the accent instead (DES-150). `--meta: #4f46e5` next to
 * `--accent: #4f46e5` becomes `--meta: var(--accent)`, so a page that copies the system's `:root` passes the lint.
 */
export function accentRefs(css: string): string {
  const accent = /(?:^|[;{\s])--accent\s*:\s*([^;}]+?)\s*[;}]/.exec(css)?.[1]?.toLowerCase();
  if (!accent || !AI_DEFAULT_INDIGO.includes(accent)) return css;
  // The end of a declaration is looked at, not taken: the next one may follow it with no space (codex round 2).
  return css.replace(/(^|[;{\s])(--[\w-]+)(\s*:\s*)([^;}]+?)(?=\s*[;}])/g, (m, pre: string, name: string, colon: string, value: string) =>
    name !== "--accent" && value.toLowerCase() === accent ? `${pre}${name}${colon}var(--accent)` : m,
  );
}

/** An upstream example without `data-od-*` attributes (the host app's comment mode), with a source line. */
export function cleanExample(html: string, from: string): string {
  const body = html.replace(/\s+data-od-[a-z-]+="[^"]*"/g, "");
  const note = `<!-- From open-design ${from} (Apache-2.0); data-od-* attributes removed. -->`;
  const doctype = body.match(/^\s*<!doctype html>\s*\n?/i);
  return doctype ? `${doctype[0].trimEnd()}\n${note}\n${body.slice(doctype[0].length)}` : `${note}\n${body}`;
}

/** The project never uses the em dash (AGENTS.md): upstream text gets a plain hyphen instead. */
export function noEmDash(text: string): string {
  return text.replace(/\u2014/g, "-");
}

function importFrom(src: string) {
  const head = git(src, ["rev-parse", "HEAD"]);
  if (head !== UPSTREAM_COMMIT) fail(`${src} is at ${head}, expected ${UPSTREAM_COMMIT}`);
  const dirty = git(src, ["status", "--porcelain", "--", "design-systems", "design-templates", "templates"]);
  if (dirty) fail(`${src} has local changes:\n${dirty}`);

  // Every input first: a missing one stops the script before the current catalog is touched.
  for (const slug of SYSTEMS)
    for (const f of ["DESIGN.md", "tokens.css"]) if (!existsSync(join(src, "design-systems", slug, f))) fail(`design system ${slug} has no ${f}`);
  for (const t of TEMPLATE_EXAMPLES) if (!existsSync(join(src, t.from))) fail(`template source ${t.from} is missing`);

  rmSync(join(KB, "systems"), { recursive: true, force: true });
  for (const slug of SYSTEMS) {
    const dir = join(src, "design-systems", slug);
    const design = join(dir, "DESIGN.md");
    const tokens = join(dir, "tokens.css");
    const out = join(KB, "systems", slug);
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, "DESIGN.md"), noEmDash(trimDesign(readFileSync(design, "utf8"), slug)));
    writeFileSync(join(out, "tokens.css"), noEmDash(accentRefs(stripCss(readFileSync(tokens, "utf8"), `design-systems/${slug}/tokens.css`))));
  }
  for (const t of TEMPLATE_EXAMPLES) {
    const file = join(src, t.from);
    const out = join(KB, "templates", t.name);
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, "example.html"), noEmDash(cleanExample(readFileSync(file, "utf8"), t.from)));
  }
}

// ---------------------------------------------------------------- index.ts

/**
 * The one-line summary of a file: the first `> ` paragraph that is not its category or source line. A
 * paragraph runs over consecutive `> ` lines; a category or source line stands alone.
 */
function summaryOf(text: string): string {
  const meta = /^(category:|trimmed from|from open-design|adapted from|derived from)/i;
  const groups: string[][] = [];
  let open = false;
  for (const line of text.split("\n")) {
    if (!line.startsWith(">")) {
      open = false;
      continue;
    }
    const l = line.replace(/^>\s?/, "").trim();
    if (meta.test(l) || !open) groups.push([l]);
    else groups.at(-1)!.push(l);
    open = !meta.test(l);
  }
  return groups.map((g) => g.join(" ")).find((g) => g && !meta.test(g)) ?? "";
}

function categoryOf(text: string): string {
  return text.match(/^> Category:\s*(.+)$/m)?.[1]?.trim() ?? "";
}

type Part = { file: string; ident: string };
type Item = { name: string; kind: "craft" | "system" | "template"; summary: string; parts: Part[] };

function files(dir: string): string[] {
  return existsSync(dir) ? readdirSync(dir).filter((f) => !f.startsWith(".")).sort() : [];
}

function writeIndex() {
  const items: Item[] = [];
  const ident = (file: string) => `f_${file.replace(/[^A-Za-z0-9]/g, "_")}`;
  const part = (file: string): Part => ({ file, ident: ident(file) });
  for (const f of files(join(KB, "craft")).filter((f) => f.endsWith(".md"))) {
    const text = readFileSync(join(KB, "craft", f), "utf8");
    items.push({ name: f.replace(/\.md$/, ""), kind: "craft", summary: summaryOf(text), parts: [part(`craft/${f}`)] });
  }
  for (const slug of files(join(KB, "systems"))) {
    const text = readFileSync(join(KB, "systems", slug, "DESIGN.md"), "utf8");
    const cat = categoryOf(text);
    const summary = [cat, summaryOf(text)].filter(Boolean).join(": ");
    items.push({ name: slug, kind: "system", summary, parts: [part(`systems/${slug}/DESIGN.md`), part(`systems/${slug}/tokens.css`)] });
  }
  for (const name of files(join(KB, "templates"))) {
    const dir = join(KB, "templates", name);
    const guide = join(dir, "guide.md");
    if (!existsSync(guide)) fail(`template ${name} has no guide.md`);
    const rest = files(dir).filter((f) => f !== "guide.md");
    items.push({
      name,
      kind: "template",
      summary: summaryOf(readFileSync(guide, "utf8")),
      parts: [part(`templates/${name}/guide.md`), ...rest.map((f) => part(`templates/${name}/${f}`))],
    });
  }
  const names = new Set<string>();
  for (const it of items) {
    if (names.has(it.name)) fail(`two entries are named ${it.name}`);
    names.add(it.name);
    if (!it.summary) fail(`${it.kind} ${it.name} has no one-line summary (a "> " line)`);
  }
  const lines = [
    "// Generated by scripts/import-drawing-kb.ts; do not edit by hand. The files are embedded in the daemon",
    "// executable at build time (`with { type: \"text\" }`), so the catalog needs no files next to it. `String()`: Bun's",
    "// types call an `.html` import an HTML bundle; with `type: \"text\"` it is the file's text.",
    "/// <reference path=\"../../embedded.d.ts\" />",
    ...items.flatMap((it) => it.parts.map((p) => `import ${p.ident} from "./${p.file}" with { type: "text" };`)),
    "",
    "export type KbKind = \"craft\" | \"system\" | \"template\";",
    "export interface KbEntry {",
    "  name: string;",
    "  kind: KbKind;",
    "  /** One line for the catalog. */",
    "  summary: string;",
    "  /** The entry's files (path relative to kb/) and their text. */",
    "  parts: { file: string; text: string }[];",
    "}",
    "",
    "export const KB: KbEntry[] = [",
    ...items.map(
      (it) =>
        `  { name: ${JSON.stringify(it.name)}, kind: ${JSON.stringify(it.kind)}, summary: ${JSON.stringify(it.summary)}, parts: [${it.parts
          .map((p) => `{ file: ${JSON.stringify(p.file)}, text: String(${p.ident}) }`)
          .join(", ")}] },`,
    ),
    "];",
    "",
  ];
  writeFileSync(join(KB, "index.ts"), lines.join("\n"));
  const count = (k: Item["kind"]) => items.filter((i) => i.kind === k).length;
  console.log(`wrote ${relative(process.cwd(), join(KB, "index.ts"))}: ${count("craft")} craft, ${count("system")} systems, ${count("template")} templates`);
}

// ---------------------------------------------------------------- main

if (import.meta.main) {
  const arg = process.argv[2];
  if (arg !== "--index-only") {
    let src = arg;
    let temp: string | undefined;
    if (!src) {
      temp = mkdtempSync(join(tmpdir(), "open-design-"));
      src = join(temp, "src");
      mkdirSync(src);
      git(src, ["init", "-q"]);
      git(src, ["remote", "add", "origin", UPSTREAM_REPO]);
      console.log(`fetching ${UPSTREAM_REPO} at ${UPSTREAM_COMMIT}`);
      git(src, ["fetch", "-q", "--depth", "1", "origin", UPSTREAM_COMMIT]);
      git(src, ["-c", "advice.detachedHead=false", "checkout", "-q", "FETCH_HEAD"]);
    }
    try {
      importFrom(src);
    } finally {
      if (temp) rmSync(temp, { recursive: true, force: true });
    }
  }
  writeIndex();
}
