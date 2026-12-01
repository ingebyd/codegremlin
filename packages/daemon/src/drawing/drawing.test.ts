// The drawing knowledge (DES-142): the catalog, design_list, design_read, and that the data is embedded in a build.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KB, type KbEntry } from "./kb/index.ts";
import { catalogText, createDesignListTool, createDesignReadTool, createDrawingTools, DESIGN_LIST_TOOL, DESIGN_READ_TOOL, MAX_READ_CHARS } from "./tools.ts";
import { decide } from "../permissions/policy.ts";
import { lintHtml } from "../html-lint.ts";
import { accentRefs } from "../../scripts/import-drawing-kb.ts";
import { PermissionRules } from "../permissions/store.ts";

const text = (r: { content: { type: string; text?: string }[] }) => r.content.map((c) => c.text ?? "").join("");

describe("catalog", () => {
  test("the required craft rules, 20-40 systems (generic and brand), the four template kinds plus SVG", () => {
    const names = (k: string) => KB.filter((e) => e.kind === k).map((e) => e.name);
    expect(names("craft")).toEqual(expect.arrayContaining(["color", "typography", "accessibility", "anti-ai-slop", "state-coverage"]));
    const systems = names("system");
    expect(systems.length).toBeGreaterThanOrEqual(20);
    expect(systems.length).toBeLessThanOrEqual(40);
    expect(systems).toEqual(expect.arrayContaining(["minimal", "editorial", "apple", "stripe"]));
    expect(names("template")).toEqual(expect.arrayContaining(["page", "landing", "dashboard", "slides", "svg-chart", "svg-diagram"]));
    expect(new Set(KB.map((e) => e.name)).size).toBe(KB.length);
  });

  test("every entry has a one-line summary and non-empty files; systems are trimmed DESIGN.md + tokens.css", () => {
    for (const e of KB) {
      expect(e.summary.length).toBeGreaterThan(10);
      expect(e.summary).not.toContain("\n");
      for (const p of e.parts) expect(p.text.trim().length).toBeGreaterThan(100);
      if (e.kind === "system") {
        expect(e.parts.map((p) => p.file)).toEqual([`systems/${e.name}/DESIGN.md`, `systems/${e.name}/tokens.css`]);
        expect(e.parts[0]!.text.length).toBeLessThanOrEqual(4400);
        expect(e.parts[1]!.text).toContain(":root");
      }
      if (e.kind === "template") expect(e.parts[0]!.file).toBe(`templates/${e.name}/guide.md`);
    }
  });

  test("everything fits in one read, carries its source note, never the em dash, and examples load nothing external", () => {
    for (const e of KB) {
      const all = e.parts.map((p) => p.text).join("\n");
      expect(all).not.toContain("\u2014");
      expect(e.parts.reduce((n, p) => n + p.text.length, 0)).toBeLessThan(MAX_READ_CHARS - 500);
      for (const p of e.parts.filter((p) => p.file.endsWith(".html"))) {
        expect(p.text).not.toMatch(/(src|href)="https?:\/\//);
        expect(p.text).not.toMatch(/@import\s+url\(/);
        expect(p.text).not.toMatch(/\sdata-od-[a-z-]+=/);
      }
    }
    for (const e of KB.filter((e) => e.kind !== "template" || !e.name.startsWith("svg-"))) {
      expect(e.parts.map((p) => p.text).join("\n")).toMatch(/open-design/);
    }
  });
});

describe("tokens and the lint (DES-150)", () => {
  test("a page that copies a system's `:root` as given gets no `ai-default-indigo` from the lint", () => {
    for (const e of KB.filter((e) => e.kind === "system")) {
      const tokens = e.parts[1]!.text;
      const page = `<!doctype html><html lang="en"><head><style>${tokens}\nbody { color: var(--meta); }</style></head><body><h1>Title</h1></body></html>`;
      // The system's name when the lint flags it, so a failure says which one.
      expect(lintHtml(page).some((f) => f.id === "ai-default-indigo") ? e.name : null).toBeNull();
    }
  });

  test("the import refers a token repeating an indigo accent to `var(--accent)`, leaves others as they are", () => {
    expect(accentRefs(":root {\n  --meta: #4F46E5;\n  --accent: #4f46e5;\n  --fg: #111;\n}\n")).toBe(":root {\n  --meta: var(--accent);\n  --accent: #4f46e5;\n  --fg: #111;\n}\n");
    // Compact CSS, no spaces between declarations (codex round 2).
    expect(accentRefs(":root{--accent:#4f46e5;--meta:#4f46e5}")).toBe(":root{--accent:#4f46e5;--meta:var(--accent)}");
    // Not an indigo accent: the copies stay (the lint has nothing against them).
    const plain = ":root {\n  --fg: #111111;\n  --meta: #111111;\n  --accent: #111111;\n}\n";
    expect(accentRefs(plain)).toBe(plain);
  });
});

describe("design_list", () => {
  test("all kinds by default: name and one line per entry, then how to read one", async () => {
    const r = await createDesignListTool().execute("c1", {});
    const t = text(r);
    expect(r.details).toEqual({ kind: null, count: KB.length });
    for (const e of KB) expect(t).toContain(`- ${e.name}: `);
    expect(t).toContain("design_read(name)");
    // Compact: about a thousand tokens for the whole catalog.
    expect(t.length).toBeLessThan(6000);
  });

  test("one kind only", async () => {
    const r = await createDesignListTool().execute("c1", { kind: "template" });
    const t = text(r);
    expect(t).toContain("- slides: ");
    expect(t).not.toContain("- stripe: ");
    expect(t).not.toContain("- color: ");
    expect(r.details.count).toBe(KB.filter((e) => e.kind === "template").length);
  });

  test("a long summary is cut to one short line", () => {
    const fake: KbEntry[] = [{ name: "x", kind: "craft", summary: "word ".repeat(80), parts: [] }];
    const line = catalogText("craft", fake).split("\n")[1]!;
    expect(line.length).toBeLessThan(130);
    expect(line.endsWith("...")).toBe(true);
  });
});

describe("design_read", () => {
  test("a system: its trimmed DESIGN.md and tokens under file lines", async () => {
    const r = await createDesignReadTool().execute("c1", { name: "stripe" });
    const t = text(r);
    expect(t).toContain("--- systems/stripe/DESIGN.md ---");
    expect(t).toContain("--- systems/stripe/tokens.css ---");
    expect(t).toContain("--accent");
    expect(t).toContain("tokens.css wins");
    expect(r.details).toMatchObject({ name: "stripe", kind: "system", truncated: false });
  });

  test("a template: guide and example; the name is matched without case or spaces", async () => {
    const t = text(await createDesignReadTool().execute("c1", { name: "  Slides " }));
    expect(t).toContain("--- templates/slides/guide.md ---");
    expect(t).toContain("--- templates/slides/example.html ---");
    expect(t).toContain('class="deck-stage"');
  });

  test("the size limit cuts the text and says so", async () => {
    const big: KbEntry[] = [{ name: "big", kind: "craft", summary: "Big.", parts: [{ file: "craft/big.md", text: "a".repeat(5000) }] }];
    const r = await createDesignReadTool(big, 1000).execute("c1", { name: "big" });
    const t = text(r);
    expect(t.length).toBeLessThanOrEqual(1000);
    expect(t).toContain("[truncated:");
    expect(r.details.truncated).toBe(true);
    expect(r.details.chars).toBeGreaterThan(5000);
  });

  test("an unknown name fails with a pointer to design_list", async () => {
    await expect(createDesignReadTool().execute("c1", { name: "nope" })).rejects.toThrow(/no entry named "nope".*design_list/);
  });
});

describe("in sessions", () => {
  test("both tools, never asked about in any mode", async () => {
    expect(createDrawingTools().map((t) => t.name)).toEqual([DESIGN_LIST_TOOL, DESIGN_READ_TOOL]);
    const rules = new PermissionRules(join(mkdtempSync(join(tmpdir(), "rules-")), "rules.json"));
    for (const tool of [DESIGN_LIST_TOOL, DESIGN_READ_TOOL]) {
      const d = await decide({ mode: "ask", tool, args: { name: "stripe" }, cwd: "/w", scope: "/w", project: "/w" }, rules);
      expect(d.allow).toBe(true);
    }
  });
});

describe("packaged build", () => {
  test("the data is embedded in the bundle: the catalog reads it with no kb files next to the build", async () => {
    const out = mkdtempSync(join(tmpdir(), "drawing-build-"));
    try {
      const result = await Bun.build({ entrypoints: [join(import.meta.dir, "tools.ts")], outdir: out, target: "bun" });
      expect(result.success).toBe(true);
      const mod = (await import(join(out, "tools.js"))) as typeof import("./tools.ts");
      const [list, read] = mod.createDrawingTools();
      expect(text(await list.execute("c1", {}))).toContain("- stripe: ");
      const t = text(await read.execute("c1", { name: "svg-diagram" }));
      expect(t).toContain("<marker id=\"arrow\"");
      expect(t).toBe(text(await createDesignReadTool().execute("c1", { name: "svg-diagram" })));
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });
});
