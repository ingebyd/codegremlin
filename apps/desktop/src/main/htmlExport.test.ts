// @vitest-environment node
// DES-145: «PNG» / «PDF» of the preview in main, with a fake hidden window and a fake save dialog: the checked text is
// rendered (never the path), a PNG is the page at the asked width (a deck: its first slide), a PDF is the whole page or
// a page per slide; the dialog proposes the file's folder and base name; a cancel saves nothing; a render or write error
// says so; a path outside the session's root never reaches the dialog or a window; one export at a time.
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { HTML_EXPORT_WIDTH, type HtmlExportFormat } from "../shared/api";
import {
  DECK_CAPTURE_CSS,
  DECK_PRINT_CSS,
  DECK_SIZE,
  defaultExportPath,
  exportWidth,
  htmlExporter,
  MAX_PNG_HEIGHT,
  MEASURE_SCRIPT,
  VIEWPORT_HEIGHT,
  WAIT_SCRIPT,
  type ExportPage,
  type HtmlExportDeps,
  writeExport,
} from "./htmlExport";
import { PreviewSnapshots } from "./previewScheme";

let root: string;
let folder: string;
let outside: string;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "gremlin-export-")));
  folder = join(root, "project");
  outside = join(root, "elsewhere");
  await mkdir(join(folder, "site"), { recursive: true });
  await mkdir(outside);
  await writeFile(join(folder, "site", "landing.html"), "<h1>hi</h1>");
  await writeFile(join(outside, "secret.html"), "<p>secret</p>");
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** A fake hidden window: records what the export did, answers the measure with `page`. */
function fakePage(page: { deck?: boolean; height?: number; printRules?: boolean; fail?: "load" | "capture" | "hang" }) {
  const log: string[] = [];
  let html = "";
  const p: ExportPage & { log: string[]; html: () => string } = {
    log,
    html: () => html,
    async load(url) {
      log.push(`load ${url.startsWith("gremlin-preview://")}`);
      if (page.fail === "load") throw new Error("ERR_FAILED");
      if (page.fail === "hang") return new Promise(() => {});
      html = await currentSnapshots!.respond(url).text();
    },
    async run<T>(script: string) {
      if (script === WAIT_SCRIPT) {
        log.push("wait");
        return true as T;
      }
      if (script === MEASURE_SCRIPT) return { deck: !!page.deck, height: page.height ?? 500, printRules: !!page.printRules } as T;
      throw new Error("unknown script");
    },
    async insertCss(css) {
      log.push(css === DECK_PRINT_CSS ? "deck print css" : css === DECK_CAPTURE_CSS ? "deck capture css" : "css");
    },
    async resize(w, h) {
      log.push(`resize ${w}x${h}`);
    },
    async capture(w, h) {
      if (page.fail === "capture") throw new Error("capture failed");
      log.push(`capture ${w}x${h}`);
      return Buffer.from(`PNG ${w}x${h}`);
    },
    async pdf(o) {
      log.push(`pdf ${o.width}x${o.height} css=${o.cssPageSize}`);
      return Buffer.from("%PDF");
    },
    close() {
      log.push("close");
    },
  };
  return p;
}
/** The snapshots of the export under test (the fake window loads its URL from them). */
let currentSnapshots: PreviewSnapshots | null = null;

function setup(opts: { page?: Parameters<typeof fakePage>[0]; save?: (o: { defaultPath: string; format: HtmlExportFormat }) => string | null; write?: HtmlExportDeps["writeFile"] } = {}) {
  const page = fakePage(opts.page ?? {});
  const snapshots = new PreviewSnapshots();
  currentSnapshots = snapshots;
  const created: Array<{ w: number; h: number }> = [];
  const saveDialog = vi.fn(async (o: { defaultPath: string; format: HtmlExportFormat }) => (opts.save ? opts.save(o) : o.defaultPath));
  const deps: HtmlExportDeps = {
    folderOf: (id) => (id === "s1" ? folder : null),
    snapshots,
    createPage: async (w, h) => {
      created.push({ w, h });
      return page;
    },
    saveDialog,
    writeFile: opts.write ?? ((path, data) => writeFile(path, data)),
    timeoutMs: 200,
  };
  return { exportHtml: htmlExporter(deps), page, created, saveDialog, snapshots };
}

describe("PNG", () => {
  test("the checked text at the asked width, the whole page height beyond the viewport (never resized), saved next to the file with its base name", async () => {
    const { exportHtml, page, created, saveDialog } = setup({ page: { height: 2400 } });
    const r = await exportHtml("s1", "site/landing.html", "png", 390);
    const target = join(folder, "site", "landing.png");
    expect(r).toEqual({ ok: true, path: target });
    expect(saveDialog).toHaveBeenCalledWith(expect.objectContaining({ defaultPath: target, format: "png" }));
    expect(created).toEqual([{ w: 390, h: VIEWPORT_HEIGHT }]);
    expect(page.html()).toBe("<h1>hi</h1>");
    expect(page.log).toEqual(["load true", "wait", "capture 390x2400", "close"]);
    expect(await readFile(target, "utf8")).toBe("PNG 390x2400");
  });

  test("a very long page is cut at the cap", async () => {
    const { exportHtml, page } = setup({ page: { height: 50_000 } });
    await exportHtml("s1", "site/landing.html", "png", 1280);
    expect(page.log).toContain(`capture 1280x${MAX_PNG_HEIGHT}`);
  });

  test("a deck: its first slide at the deck's size, unscaled, without the navigation", async () => {
    const { exportHtml, page } = setup({ page: { deck: true, height: 900 } });
    await exportHtml("s1", "site/landing.html", "png", 390);
    expect(page.log).toEqual(["load true", "wait", `resize ${DECK_SIZE.width}x${DECK_SIZE.height}`, "deck capture css", "wait", `capture ${DECK_SIZE.width}x${DECK_SIZE.height}`, "close"]);
    expect(DECK_CAPTURE_CSS).toContain(".deck-counter");
    expect(DECK_CAPTURE_CSS).toContain("transform: none");
  });
});

describe("PDF", () => {
  test("the whole page on pages as large as the window at the asked width (print takes `vh` from the page)", async () => {
    const { exportHtml, page } = setup({ page: { height: 5000 } });
    const r = await exportHtml("s1", "site/landing.html", "pdf", 1280);
    expect(r).toEqual({ ok: true, path: join(folder, "site", "landing.pdf") });
    expect(page.log).toEqual(["load true", "wait", `pdf ${1280 / 96}x${VIEWPORT_HEIGHT / 96} css=false`, "close"]);
    expect(await readFile(join(folder, "site", "landing.pdf"), "utf8")).toBe("%PDF");
  });

  test("a deck without print rules: the fallback rules for a page per slide, an `@page` size wins", async () => {
    const { exportHtml, page } = setup({ page: { deck: true } });
    await exportHtml("s1", "site/landing.html", "pdf", 1280);
    expect(page.log).toEqual(["load true", "wait", `resize ${DECK_SIZE.width}x${DECK_SIZE.height}`, "wait", "deck print css", `pdf ${DECK_SIZE.width / 96}x${DECK_SIZE.height / 96} css=true`, "close"]);
  });

  test("a deck with print rules of its own: they are left as they are", async () => {
    const { exportHtml, page } = setup({ page: { deck: true, printRules: true } });
    await exportHtml("s1", "site/landing.html", "pdf", 1280);
    expect(page.log).not.toContain("deck print css");
    expect(page.log).toContain(`pdf ${DECK_SIZE.width / 96}x${DECK_SIZE.height / 96} css=true`);
  });
});

describe("cancel and errors", () => {
  test("a cancel renders and saves nothing", async () => {
    const { exportHtml, created } = setup({ save: () => null });
    expect(await exportHtml("s1", "site/landing.html", "png", 1280)).toEqual({ ok: false, code: "canceled" });
    expect(created).toEqual([]);
  });

  test("a load that fails, a capture that fails, a page that never loads: render_failed, the window closed, nothing written", async () => {
    for (const fail of ["load", "capture", "hang"] as const) {
      const { exportHtml, page, snapshots } = setup({ page: { fail } });
      expect(await exportHtml("s1", "site/landing.html", "png", 1280)).toEqual({ ok: false, code: "render_failed" });
      expect(page.log.at(-1)).toBe("close");
      // The snapshot is gone with the window.
      expect((snapshots as unknown as { byToken: Map<string, unknown> }).byToken.size).toBe(0);
    }
    await expect(readFile(join(folder, "site", "landing.png"))).rejects.toThrow();
  });

  test("a write that fails: write_failed", async () => {
    const { exportHtml } = setup({
      write: async () => {
        throw new Error("EACCES");
      },
    });
    expect(await exportHtml("s1", "site/landing.html", "pdf", 1280)).toEqual({ ok: false, code: "write_failed" });
  });

  test("a path outside the root (`..`, another absolute path, a symlink out) never reaches the dialog or a window", async () => {
    await symlink(join(outside, "secret.html"), join(folder, "link.html"));
    for (const path of ["../elsewhere/secret.html", join(outside, "secret.html"), "link.html"]) {
      const { exportHtml, created, saveDialog } = setup();
      expect(await exportHtml("s1", path, "png", 1280)).toEqual({ ok: false, code: "outside" });
      expect(saveDialog).not.toHaveBeenCalled();
      expect(created).toEqual([]);
    }
  });

  test("an unknown session, a missing file, a file that is not HTML, an unknown format", async () => {
    await writeFile(join(folder, "notes.txt"), "x");
    const { exportHtml, created } = setup();
    expect(await exportHtml("s2", "site/landing.html", "png", 1280)).toMatchObject({ ok: false, code: "session_unknown" });
    expect(await exportHtml(42, "site/landing.html", "png", 1280)).toMatchObject({ ok: false, code: "session_unknown" });
    expect(await exportHtml("s1", "nope.html", "png", 1280)).toMatchObject({ ok: false, code: "missing" });
    expect(await exportHtml("s1", "notes.txt", "png", 1280)).toMatchObject({ ok: false, code: "not_html" });
    expect(await exportHtml("s1", "site/landing.html", "svg", 1280)).toMatchObject({ ok: false, code: "render_failed" });
    expect(created).toEqual([]);
  });

  test("one export at a time", async () => {
    let answer: (v: string | null) => void = () => {};
    const slow = setup();
    const pending = new Promise<string | null>((r) => (answer = r));
    slow.saveDialog.mockImplementationOnce(() => pending);
    const first = slow.exportHtml("s1", "site/landing.html", "png", 1280);
    expect(await slow.exportHtml("s1", "site/landing.html", "pdf", 1280)).toEqual({ ok: false, code: "busy" });
    answer(null);
    expect(await first).toEqual({ ok: false, code: "canceled" });
    // Free again.
    expect((await slow.exportHtml("s1", "site/landing.html", "png", 1280)).ok).toBe(true);
  });
});

describe("writing", () => {
  test("an existing file is replaced whole, a symlink at the target is replaced and never followed, no temporary file is left", async () => {
    const target = join(folder, "site", "landing.png");
    await writeFile(target, "old");
    await writeExport(target, Buffer.from("new"));
    expect(await readFile(target, "utf8")).toBe("new");
    const link = join(folder, "site", "link.png");
    await symlink(join(outside, "secret.html"), link);
    await writeExport(link, Buffer.from("png"));
    expect(await readFile(join(outside, "secret.html"), "utf8")).toBe("<p>secret</p>");
    expect((await lstat(link)).isSymbolicLink()).toBe(false);
    expect((await readdir(join(folder, "site"))).sort()).toEqual(["landing.html", "landing.png", "link.png"]);
  });

  test("a replaced file keeps its mode (a private PDF stays private); a new file takes the usual mode", async () => {
    const target = join(folder, "site", "private.pdf");
    await writeFile(target, "old", { mode: 0o600 });
    await chmod(target, 0o600);
    await writeExport(target, Buffer.from("new"));
    expect((await stat(target)).mode & 0o777).toBe(0o600);
    const fresh = join(folder, "site", "fresh.pdf");
    await writeExport(fresh, Buffer.from("new"));
    expect((await stat(fresh)).mode & 0o777).toBe(0o666 & ~process.umask());
  });

  test("a chosen name as long as a name can be still saves (the temporary name is short)", async () => {
    const target = join(folder, "site", `${"x".repeat(251)}.png`);
    await writeExport(target, Buffer.from("png"));
    expect(await readFile(target, "utf8")).toBe("png");
  });

  test("a write that fails leaves the old file and no temporary file", async () => {
    const target = join(folder, "site", "landing.png");
    await writeFile(target, "old");
    // The target is a folder now: the rename fails.
    await rm(target);
    await mkdir(target);
    await writeFile(join(target, "inside"), "x");
    await expect(writeExport(target, Buffer.from("new"))).rejects.toThrow();
    expect((await readdir(join(folder, "site"))).sort()).toEqual(["landing.html", "landing.png"]);
    await expect(writeExport(join(folder, "nope", "x.png"), Buffer.from("new"))).rejects.toThrow();
  });
});

describe("helpers", () => {
  test("the width stays within the allowed range", () => {
    expect(exportWidth(390)).toBe(390);
    expect(exportWidth(10)).toBe(HTML_EXPORT_WIDTH.min);
    expect(exportWidth(1e9)).toBe(HTML_EXPORT_WIDTH.max);
    expect(exportWidth("1280")).toBe(HTML_EXPORT_WIDTH.default);
    expect(exportWidth(Number.NaN)).toBe(HTML_EXPORT_WIDTH.default);
  });

  test("the default name: the file's folder and base name", () => {
    expect(defaultExportPath("/a/b/deck.html", "pdf")).toBe("/a/b/deck.pdf");
    expect(defaultExportPath("/a/b/page.htm", "png")).toBe("/a/b/page.png");
  });
});
