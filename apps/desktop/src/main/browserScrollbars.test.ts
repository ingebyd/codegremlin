// @vitest-environment node
// BRW-163: the style of the browser's scrollbars is the app's own (renderer `scrollbars.css` and its tokens), and the
// extension that carries it to every page and frame of the browser's profile is written and loaded once.
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { SCROLLBAR_COLORS, SCROLLBAR_CSS, scrollbarManifest, setupBrowserScrollbars } from "./browserScrollbars";

const styles = resolve(import.meta.dirname, "../renderer/src/styles");
const tokens = readFileSync(join(styles, "tokens.css"), "utf8");
const appBars = readFileSync(join(styles, "scrollbars.css"), "utf8");
const token = (css: string, name: string) => [...css.matchAll(new RegExp(`--${name}:\\s*([^;]+);`, "g"))].map((m) => m[1]!.trim());
/** The rules of a sheet without comments and blank space, the tokens filled in. */
const rules = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\s+/g, " ").trim();
/** The sheet's rules inside its layer. */
const layered = () => {
  const r = rules(SCROLLBAR_CSS);
  expect(r.startsWith("@layer gremlin-scrollbars { ")).toBe(true);
  expect(r.endsWith(" }")).toBe(true);
  return r.slice("@layer gremlin-scrollbars { ".length, -2);
};

describe("the style", () => {
  test("the app's tokens: the bar's width and inset, the thumb's colors in the dark and the light theme", () => {
    const light = tokens.slice(tokens.indexOf("@media (prefers-color-scheme: light)"));
    const dark = tokens.slice(0, tokens.indexOf("@media (prefers-color-scheme: light)"));
    expect(token(dark, "scrollbar-thumb")).toEqual([SCROLLBAR_COLORS.dark.thumb]);
    expect(token(dark, "scrollbar-thumb-hover")).toEqual([SCROLLBAR_COLORS.dark.hover]);
    expect(token(light, "scrollbar-thumb")).toEqual([SCROLLBAR_COLORS.light.thumb]);
    expect(token(light, "scrollbar-thumb-hover")).toEqual([SCROLLBAR_COLORS.light.hover]);
    const width = token(tokens, "scrollbar-w")[0]!;
    const inset = token(tokens, "scrollbar-inset")[0]!;
    // The app's rules, word for word, in the dark theme.
    const app = rules(appBars)
      .replaceAll("var(--scrollbar-w)", width)
      .replaceAll("var(--scrollbar-inset)", inset)
      .replaceAll("var(--scrollbar-thumb-hover)", SCROLLBAR_COLORS.dark.hover)
      .replaceAll("var(--scrollbar-thumb)", SCROLLBAR_COLORS.dark.thumb);
    // The app's rules plus the browser's edge ring only.
    const edge = ` box-shadow: inset 0 0 0 1px ${SCROLLBAR_COLORS.dark.edge};`;
    expect(layered()).toContain(edge);
    expect(layered().replace(edge, "").startsWith(app)).toBe(true);
  });

  test("the light theme's thumb under prefers-color-scheme, which follows the app's theme; nothing but scrollbars", () => {
    const media = layered().slice(layered().indexOf("@media"));
    expect(media).toContain(`::-webkit-scrollbar-thumb { background: ${SCROLLBAR_COLORS.light.thumb};`);
    expect(media).toContain(`background: ${SCROLLBAR_COLORS.light.hover};`);
    expect(media).toContain(`box-shadow: inset 0 0 0 1px ${SCROLLBAR_COLORS.light.edge};`);
    // Every selector is a scrollbar's part: the sheet never touches the page itself.
    const selectors = layered().replace(/@media[^{]*\{/, "").match(/[^{}]+(?=\{)/g)!.flatMap((s) => s.split(",").map((x) => x.trim()));
    for (const s of selectors) expect(s).toMatch(/^::-webkit-scrollbar(-[a-z-]+)?(:hover|:active)?$/);
    // In a layer of its own, no `!important`: a site's own bars win.
    expect(SCROLLBAR_CSS).not.toContain("!important");
  });

  test("the extension: one content style sheet, every frame, from the start; no script, no permission", () => {
    const m = scrollbarManifest() as Record<string, any>;
    expect(Object.keys(m).sort()).toEqual(["content_scripts", "manifest_version", "name", "version"]);
    expect(m.content_scripts).toEqual([
      { matches: ["<all_urls>"], css: ["scrollbars.css"], all_frames: true, match_about_blank: true, match_origin_as_fallback: true, run_at: "document_start" },
    ]);
  });
});

describe("setupBrowserScrollbars", () => {
  let dir = "";
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  test("writes the extension anew and loads it into the profile", async () => {
    dir = await mkdtemp(join(tmpdir(), "gremlin-brw163-"));
    const target = join(dir, "browser-scrollbars");
    const loaded: string[] = [];
    await setupBrowserScrollbars({ extensions: { loadExtension: async (p) => void loaded.push(p) } }, target);
    expect(loaded).toEqual([target]);
    expect(JSON.parse(await readFile(join(target, "manifest.json"), "utf8"))).toEqual(scrollbarManifest());
    expect(await readFile(join(target, "scrollbars.css"), "utf8")).toBe(SCROLLBAR_CSS);
  });

  test("a failure leaves Chromium's bars and is logged, never thrown", async () => {
    dir = await mkdtemp(join(tmpdir(), "gremlin-brw163-"));
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await expect(setupBrowserScrollbars({ extensions: { loadExtension: async () => Promise.reject(new Error("no")) } }, join(dir, "x"))).resolves.toBeUndefined();
    expect(error).toHaveBeenCalledWith("cannot set up the browser's scrollbars:", expect.any(Error));
  });
});
