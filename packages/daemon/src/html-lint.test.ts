import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentTool, AgentToolResult } from "@mariozechner/pi-agent-core";
import {
  isHtmlPath,
  lintAfterWrite,
  lintHtml,
  MAX_FINDINGS_FOR_MODEL,
  MAX_LINT_BYTES,
  MAX_LINT_OUTPUT_CHARS,
  renderFindingsForModel,
  summarizeFindings,
} from "./html-lint.ts";
import { htmlLintOf } from "./sessions.ts";
import { createTools } from "./tools/index.ts";

const page = (style: string, body: string, head = "") =>
  `<!doctype html><html><head><meta charset="utf-8">${head}<style>${style}</style></head><body>${body}</body></html>`;

const CLEAN = page(
  `:root { --bg: #fbfaf7; --fg: #1c1b19; --muted: #6b6860; --border: #e4e1da; --accent: #b4532a; --surface: #ffffff; }
   body { background: var(--bg); color: var(--fg); font-family: system-ui, sans-serif; }
   .card { border: 1px solid var(--border); border-radius: 8px; background: var(--surface); }
   .eyebrow { text-transform: uppercase; letter-spacing: 0.08em; color: var(--muted); }
   .cta { background: var(--accent); color: var(--bg); }`,
  `<section><p class="eyebrow">Field notes</p><h1>Kitchen ledger for small bakeries</h1>
   <ul><li>Track flour by the sack</li><li>Price a loaf from its recipe</li></ul>
   <div class="card"><svg width="16" height="16" viewBox="0 0 16 16"><path d="M2 8h12" stroke="currentColor"/></svg></div>
   <a class="cta" href="#start">Start a ledger</a></section>`,
);

const ids = (html: string) => lintHtml(html).map((f) => f.id);

describe("lintHtml", () => {
  test("clean HTML has no findings", () => {
    expect(lintHtml(CLEAN)).toEqual([]);
  });

  test("purple gradient", () => {
    const f = lintHtml(page(".hero { background: linear-gradient(135deg, #7c3aed, #ec4899); }", "<h1>Hi</h1>"));
    expect(f.map((x) => x.id)).toContain("purple-gradient");
    expect(f.find((x) => x.id === "purple-gradient")!.severity).toBe("P0");
    expect(ids(page(".hero { background: linear-gradient(90deg, violet, white); }", ""))).toContain("purple-gradient");
  });

  test("blue to cyan trust gradient", () => {
    expect(ids(page(".hero { background: linear-gradient(90deg, #3b82f6, #06b6d4); }", ""))).toEqual(["trust-gradient"]);
  });

  test("solid default indigo, but not as the design system's --accent", () => {
    expect(ids(page(".btn { background: #6366f1; }", ""))).toContain("ai-default-indigo");
    expect(ids(page(":root { --accent: #6366f1; } .btn { background: var(--accent); }", ""))).not.toContain("ai-default-indigo");
    expect(ids(page(":root { --primary: #6366f1; }", ""))).toContain("ai-default-indigo");
  });

  test("emoji used as icons, not in prose", () => {
    expect(ids(page("", "<ul><li>🚀 Fast deploys</li></ul>"))).toContain("emoji-icon");
    expect(ids(page("", "<h2>✨ Features</h2>"))).toContain("emoji-icon");
    expect(ids(page("", "<p>We shipped it 🚀 last week.</p>"))).not.toContain("emoji-icon");
  });

  test("invented metrics", () => {
    expect(ids(page("", "<p>10× faster builds</p>"))).toContain("invented-metric");
    expect(ids(page("", "<p>Deploys 10x faster</p>"))).toContain("invented-metric");
    expect(ids(page("", "<p>99.99% uptime guaranteed</p>"))).toContain("invented-metric");
  });

  test("filler copy", () => {
    expect(ids(page("", "<p>Lorem ipsum dolor sit amet</p>"))).toContain("filler-copy");
    expect(ids(page("", "<h3>Feature one</h3>"))).toContain("filler-copy");
  });

  test("raw hex instead of tokens, across style blocks", () => {
    const rules = Array.from({ length: 13 }, (_, i) => `.c${i} { color: #${(0x100000 + i * 0x1111).toString(16)}; }`);
    expect(ids(page(rules.join("\n"), ""))).toContain("raw-hex");
    // Split over two <style> blocks: still counted.
    const two = page(rules.slice(0, 7).join("\n"), "", `<style>${rules.slice(7).join("\n")}</style>`);
    expect(ids(two)).toContain("raw-hex");
    // Inside :root they are tokens.
    expect(ids(page(`:root { ${rules.map((_, i) => `--c${i}: #${(0x100000 + i * 0x1111).toString(16)};`).join(" ")} }`, ""))).not.toContain("raw-hex");
    // A few are fine.
    expect(ids(page(rules.slice(0, 12).join("\n"), ""))).not.toContain("raw-hex");
  });

  test("external CDN scripts, stylesheets, fonts and imports", () => {
    const flagged = [
      page("", "", '<script src="https://cdn.tailwindcss.com"></script>'),
      page("", "", '<script defer src="//unpkg.com/alpinejs"></script>'),
      page("", "", '<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter">'),
      page("", "", "<link href='https://cdn.jsdelivr.net/npm/x.css' rel='stylesheet'>"),
      page("@import url('https://fonts.googleapis.com/css2?family=Inter');", ""),
      page("@font-face { font-family: X; src: url(https://example.com/x.woff2) format('woff2'); }", ""),
    ];
    for (const html of flagged) expect(ids(html)).toContain("external-resource");
    const fine = [
      page("", '<a href="https://example.com">Docs</a>', '<link rel="canonical" href="https://example.com/">'),
      page("", "", '<script src="app.js"></script><link rel="stylesheet" href="./style.css">'),
      page("", "", "<script>const u = 'https://example.com/api';</script>"),
    ];
    for (const html of fine) expect(ids(html)).not.toContain("external-resource");
  });

  test("placeholder image CDN", () => {
    expect(ids(page("", '<img src="https://images.unsplash.com/photo-1" alt="">'))).toContain("external-image");
  });

  test("ALL CAPS without tracking, token-aware", () => {
    expect(ids(page(".tag { text-transform: uppercase; }", ""))).toContain("all-caps-no-tracking");
    expect(ids(page(":root { --caps: 0.1em; } .tag { text-transform: uppercase; letter-spacing: var(--caps); }", ""))).not.toContain(
      "all-caps-no-tracking",
    );
    expect(ids(page("", '<span style="text-transform: uppercase">New</span>'))).toContain("all-caps-no-tracking");
  });

  test("left accent card, scrollIntoView, accent overuse", () => {
    expect(ids(page(".card { border-left: 4px solid red; border-radius: 12px; }", ""))).toContain("left-accent-card");
    expect(ids(page("", "<script>el.scrollIntoView({behavior:'smooth'})</script>"))).toContain("scroll-into-view");
    const spans = Array.from({ length: 7 }, () => '<span style="color: var(--accent)">x</span>').join("");
    expect(ids(page("", spans))).toContain("accent-overuse");
  });

  test("dropped open-design rules do not fire", () => {
    const deck = page(
      "h1 { font-family: Inter, sans-serif; }",
      '<section class="slide">A</section><section class="slide">B</section><section class="slide">C</section>',
    );
    expect(lintHtml(deck)).toEqual([]);
  });

  test("comments are ignored; empty, non-string and oversized input give nothing", () => {
    expect(lintHtml(page("", "<!-- <li>🚀 example</li> lorem ipsum -->"))).toEqual([]);
    expect(lintHtml("")).toEqual([]);
    expect(lintHtml(42)).toEqual([]);
    expect(lintHtml(`<p>lorem ipsum</p>${" ".repeat(MAX_LINT_BYTES)}`)).toEqual([]);
  });

  test("`/* */` is a comment only in scripts and style attributes, never in markup (DES-150)", () => {
    const below = '<p>Lorem ipsum dolor sit amet</p><script src="https://cdn.tailwindcss.com"></script>';
    const withField = ids(page("", `<input type="file" accept="image/*">${below}`));
    expect(withField).toContain("filler-copy");
    expect(withField).toContain("external-resource");
    expect(ids(page("", `<p>Paths like src/*.ts</p>${below}`))).toContain("filler-copy");
    // Inside a script and a style attribute a block comment still hides what it holds.
    expect(ids(page("", "<script>/* a.scrollIntoView() */ go()</script>"))).not.toContain("scroll-into-view");
    expect(ids(page("", '<div style="/* background: linear-gradient(#7c3aed, #ec4899) */ color: red">x</div>'))).not.toContain("purple-gradient");
    expect(ids(page("", '<div style="background: linear-gradient(#7c3aed, #ec4899)">x</div>'))).toContain("purple-gradient");
    // Unquoted styles and inline handlers are code too (codex round 1); other attributes are not.
    expect(ids(page("", "<div style=color:red/*#4f46e5*/>x</div>"))).not.toContain("ai-default-indigo");
    expect(ids(page("", '<button onclick="/* el.scrollIntoView() */ go()">x</button>'))).not.toContain("scroll-into-view");
    expect(ids(page("", `<a title="a/*b" href="#">x</a>${below}`))).toContain("filler-copy");
    // An unclosed comment in a script ends with the script, not the page.
    expect(ids(page("", `<script>/* unclosed</script>${below}`))).toContain("filler-copy");
  });
});

describe("rendering", () => {
  const many = page(
    ".hero { background: linear-gradient(135deg, #7c3aed, #ec4899); } .tag { text-transform: uppercase; } .card { border-left: 4px solid red; border-radius: 12px; }",
    `<h2>✨ Features</h2><p>10x faster, lorem ipsum.</p><img src="https://picsum.photos/200"><script>a.scrollIntoView()</script>`,
    '<script src="https://cdn.tailwindcss.com"></script>',
  );

  test("model text: P0 first, capped in count and size, rest named", () => {
    const findings = lintHtml(many);
    expect(findings.length).toBeGreaterThan(MAX_FINDINGS_FOR_MODEL);
    const text = renderFindingsForModel(findings, "index.html");
    expect(text.length).toBeLessThanOrEqual(MAX_LINT_OUTPUT_CHARS);
    expect(text.startsWith("<html-lint>")).toBe(true);
    expect(text.endsWith("</html-lint>")).toBe(true);
    expect(text).toContain("index.html has");
    expect(text).toMatch(/and \d+ more \(/);
    const firstP1 = text.indexOf("[P1]");
    const lastP0 = text.lastIndexOf("[P0]");
    expect(firstP1 === -1 || lastP0 < firstP1).toBe(true);
    expect(text).not.toContain(String.fromCharCode(0x2014));
    expect(renderFindingsForModel([], "x.html")).toBe("");
  });

  test("summary for the GUI", () => {
    const findings = lintHtml(many);
    const s = summarizeFindings(findings)!;
    expect(s.count).toBe(findings.length);
    expect(s.p0).toBe(findings.filter((f) => f.severity === "P0").length);
    expect(s.rules[0]).toBe("purple-gradient");
    expect(summarizeFindings([])).toBeUndefined();
  });

  test("lintAfterWrite only for HTML paths", () => {
    expect(isHtmlPath("a/b/Index.HTML")).toBe(true);
    expect(isHtmlPath("page.htm")).toBe(true);
    expect(isHtmlPath("notes.md")).toBe(false);
    expect(isHtmlPath("html")).toBe(false);
    expect(lintAfterWrite("notes.md", many)).toBeUndefined();
    expect(lintAfterWrite("clean.html", CLEAN)).toBeUndefined();
    expect(lintAfterWrite("bad.html", many)?.summary.count).toBeGreaterThan(0);
  });

  test("htmlLintOf checks the details", () => {
    expect(htmlLintOf({ lint: { count: 2, p0: 1, rules: ["a", "b"] } })).toEqual({ count: 2, p0: 1, rules: ["a", "b"] });
    expect(htmlLintOf({ lint: { count: 0, p0: 0, rules: [] } })).toBeUndefined();
    expect(htmlLintOf({ lint: { count: 1, p0: 2, rules: [] } })).toBeUndefined();
    expect(htmlLintOf({ lint: { count: 1, p0: 0, rules: [1] } })).toBeUndefined();
    expect(htmlLintOf({ path: "x" })).toBeUndefined();
    expect(htmlLintOf(null)).toBeUndefined();
  });
});

describe("write and edit tools", () => {
  let cwd: string;
  let tools: Record<string, AgentTool<any>>;
  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), "html-lint-test-"));
    tools = Object.fromEntries(createTools({ cwd }).map((t) => [t.name, t]));
  });
  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
  });
  const run = (name: string, params: Record<string, unknown>): Promise<AgentToolResult<any>> => tools[name]!.execute("call-1", params);
  const textOf = (r: AgentToolResult<any>) => (r.content[0] as { text: string }).text;

  test("write of a .html file with findings appends them and carries the summary", async () => {
    const html = page("", "<ul><li>🚀 Fast</li></ul>");
    const r = await run("write", { path: "site/index.html", content: html });
    expect(textOf(r)).toStartWith(`Wrote ${Buffer.byteLength(html)} bytes to site/index.html\n\n<html-lint>`);
    expect(textOf(r)).toContain("emoji-icon");
    expect(r.details.lint).toEqual({ count: 1, p0: 1, rules: ["emoji-icon"] });
  });

  test("write of clean HTML and of non-HTML files appends nothing", async () => {
    const clean = await run("write", { path: "index.html", content: CLEAN });
    expect(textOf(clean)).toBe(`Wrote ${Buffer.byteLength(CLEAN)} bytes to index.html`);
    expect(clean.details.lint).toBeUndefined();
    const bad = page("", "<li>🚀 Fast</li>");
    for (const path of ["notes.md", "page.tsx", "index.html.bak"]) {
      const r = await run("write", { path, content: bad });
      expect(textOf(r)).toBe(`Wrote ${Buffer.byteLength(bad)} bytes to ${path}`);
      expect(r.details.lint).toBeUndefined();
    }
  });

  test("edit lints the whole file after the change", async () => {
    await writeFile(join(cwd, "index.html"), CLEAN);
    const r = await run("edit", { path: "index.html", old: "Kitchen ledger for small bakeries", new: "Kitchen ledger, 10x faster" });
    expect(textOf(r)).toContain("<html-lint>");
    expect(textOf(r)).toContain("invented-metric");
    expect(r.details.lint.rules).toEqual(["invented-metric"]);
    // Fixing it: the result is clean again.
    const fixed = await run("edit", { path: "index.html", old: "Kitchen ledger, 10x faster", new: "Kitchen ledger for bakeries" });
    expect(textOf(fixed)).toBe("Edited index.html at line 5");
    expect(fixed.details.lint).toBeUndefined();
  });

  test("edit of a non-HTML file appends nothing", async () => {
    await writeFile(join(cwd, "notes.txt"), "plain\n");
    const r = await run("edit", { path: "notes.txt", old: "plain", new: "<li>🚀 lorem ipsum</li>" });
    expect(textOf(r)).toBe("Edited notes.txt at line 1");
    expect(r.details.lint).toBeUndefined();
  });
});

describe("review fixes", () => {
  test("linear time on inputs that used to backtrack", () => {
    const fixtures = [
      page(`@font-face { font-family: X; src: url(data:font/woff2;base64,${"A".repeat(600_000)}); }`, "<h1>Hi</h1>"),
      `<style>${"a ".repeat(400_000)}</style>`,
      `<p>${"linear-gradient(".repeat(50_000)}</p>`,
      "<script src=".repeat(80_000),
      `<li>x${" ".repeat(400_000)}${"🚀".repeat(1000)}`,
      `<style>${":root { --a: 1px; } ".repeat(20_000)}${".t { text-transform: uppercase; letter-spacing: 0.08em; } ".repeat(10_000)}</style>`,
    ];
    for (const html of fixtures) {
      expect(Buffer.byteLength(html)).toBeLessThanOrEqual(MAX_LINT_BYTES);
      const t = performance.now();
      lintHtml(html);
      expect(performance.now() - t).toBeLessThan(500);
    }
  });

  test("left accent card: both declarations in one rule, any order", () => {
    expect(ids(page(".card { border-radius: 8px; border-left: 4px solid red }", ""))).toContain("left-accent-card");
    expect(ids(page(".a { border-left: 4px solid red } .b { padding: 2px; border-radius: 8px }", ""))).not.toContain("left-accent-card");
  });

  test("--accent indigo in :root with other declarations is fine", () => {
    expect(ids(page(":root { --accent: #6366f1; font-family: system-ui; } .b { color: var(--accent); }", ""))).not.toContain("ai-default-indigo");
    expect(ids(page(":root { --accent: #6366f1; background: #6366f1; }", ""))).toContain("ai-default-indigo");
  });

  test("CSS comments are ignored", () => {
    expect(lintHtml(page("/* old background: linear-gradient(violet, white) */ body { color: var(--fg); }", ""))).toEqual([]);
  });

  test("whole attribute names and minified imports", () => {
    expect(ids(page("", "", '<script type="application/json" data-src="https://example.com/ref">{}</script>'))).not.toContain("external-resource");
    expect(ids(page("", "", '<link data-rel="stylesheet" rel="icon" href="https://example.com/x.css">'))).not.toContain("external-resource");
    expect(ids(page('@import"https://example.com/print.css";', ""))).toContain("external-resource");
  });

  test("model text stays within the cap with a long path and many omitted rules", () => {
    const findings = Array.from({ length: 40 }, (_, i) => ({
      severity: "P1" as const,
      id: `rule-number-${i}-with-a-long-name`,
      message: "m".repeat(300),
      fix: "f".repeat(300),
      snippet: "s".repeat(300),
    }));
    const text = renderFindingsForModel(findings, `${"deep/".repeat(200)}index.html`);
    expect(text.length).toBeLessThanOrEqual(MAX_LINT_OUTPUT_CHARS);
    expect(text).toContain("more (");
  });

  test("round 2: offsets, at-rules, nested parens, inline styles, attributes, script data", () => {
    // Unicode case mapping must not shift offsets.
    expect(ids(`<title>İstanbul İzmir</title><style>:root { --accent: #6366f1; }</style><p>x</p>`)).not.toContain("ai-default-indigo");
    // A statement at-rule is not part of the next selector.
    expect(ids(page("@layer base, components; :root { --accent: #6366f1; }", ""))).not.toContain("ai-default-indigo");
    expect(ids(page("@layer base; @font-face { font-family: X; src: url(https://example.com/x.woff2); }", ""))).toContain("external-resource");
    // The gradient ends at its own parenthesis.
    expect(ids(page(".h { background: linear-gradient(var(--bg), violet); }", ""))).toContain("purple-gradient");
    // Comments in inline styles are ignored.
    expect(ids(page("", '<p style="color: black; /* background: linear-gradient(violet, white) */">x</p>'))).not.toContain("purple-gradient");
    // Inline colors count as raw hex.
    const inline = Array.from({ length: 13 }, (_, i) => `<span style="color: #${(0x100000 + i * 0x1111).toString(16)}">x</span>`).join("");
    expect(ids(page("", inline))).toContain("raw-hex");
    // Attributes are read with quotes respected.
    expect(ids(page("", "", '<script data-note="old src=local.js" src="https://cdn.example.com/app.js"></script>'))).toContain("external-resource");
    expect(ids(page("", "", '<script data-note="a > b" src="https://cdn.example.com/app.js"></script>'))).toContain("external-resource");
    // Copy checks read the page text, not script data.
    expect(ids(page("", '<script type="application/json">{"t": "lorem ipsum, 10x faster"}</script>'))).toEqual([]);
  });
});
