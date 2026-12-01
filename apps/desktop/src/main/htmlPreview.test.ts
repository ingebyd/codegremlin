// @vitest-environment node
// DES-144: main reads an HTML file for the preview only inside the session's drawings root: a relative or absolute
// path in it is read; `..`, another absolute path, a symlink out (a file or a folder), a link from `.html` to another
// kind, a missing or too large file are refused; «Открыть в браузере» and «Показать в Finder» act only on a file the
// preview may read (the frame and the browser get snapshots of the checked text); a frame inside the app page never
// loads another document.
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, truncate, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { HTML_PREVIEW_MAX_BYTES } from "../shared/api";
import { injectCommentBridge } from "../shared/commentBridge";
import { readHtml, statHtml } from "./htmlPreview";
import { htmlPreviewHandlers, pruneSnapshots, SNAPSHOT_PREFIX, SNAPSHOT_TTL_MS, snapshotsDir } from "./htmlPreviewIpc";
import { MAX_SNAPSHOTS, PREVIEW_CSP, PREVIEW_FRAME_CSP, PreviewSnapshots } from "./previewScheme";

vi.mock("electron", () => ({ ipcMain: { handle: vi.fn() }, app: {}, BrowserWindow: class {}, nativeTheme: {}, shell: {} }));

let root: string;
let folder: string;
let outside: string;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "gremlin-preview-")));
  folder = join(root, "project");
  outside = join(root, "elsewhere");
  await mkdir(join(folder, "site"), { recursive: true });
  await mkdir(outside);
  await writeFile(join(folder, "index.html"), "<h1>hi</h1>");
  await writeFile(join(folder, "site", "deck.htm"), "<section>1</section>");
  await writeFile(join(outside, "secret.html"), "<p>secret</p>");
  await writeFile(join(folder, "notes.txt"), "text");
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("inside the folder", () => {
  test("a relative path and an absolute one are read, with the real path, size and time", async () => {
    const r = await readHtml(folder, "index.html");
    expect(r).toMatchObject({ ok: true, path: join(folder, "index.html"), size: 11, html: "<h1>hi</h1>" });
    expect(await readHtml(folder, join(folder, "site", "deck.htm"))).toMatchObject({ ok: true, html: "<section>1</section>" });
    const st = await statHtml(folder, "./index.html");
    expect(st).toMatchObject({ ok: true, size: 11 });
    if (st.ok) expect(typeof st.mtimeMs).toBe("number");
  });

  test("a folder the app made (a chat's, strict) must not be a symlink put in its place", async () => {
    const alias = join(root, "alias");
    await symlink(folder, alias);
    expect(await readHtml({ root: alias, strict: true }, "index.html")).toEqual({ ok: false, code: "session_unknown" });
    expect(await readHtml({ root: folder, strict: true }, "index.html")).toMatchObject({ ok: true });
    expect(await readHtml({ root: alias, strict: false }, "index.html")).toMatchObject({ ok: true });
  });

  test("a file over the limit says so on a check too", async () => {
    await writeFile(join(folder, "big.html"), "");
    await truncate(join(folder, "big.html"), HTML_PREVIEW_MAX_BYTES + 1);
    expect(await statHtml(folder, "big.html")).toEqual({ ok: false, code: "too_large", size: HTML_PREVIEW_MAX_BYTES + 1 });
  });

  test("a folder given through a symlink still reads its own files", async () => {
    const alias = join(root, "alias");
    await symlink(folder, alias);
    expect(await readHtml(alias, "index.html")).toMatchObject({ ok: true, html: "<h1>hi</h1>" });
    expect(await readHtml(alias, join(alias, "index.html"))).toMatchObject({ ok: true });
  });

  test("a symlink inside to another page inside is read", async () => {
    await symlink(join(folder, "index.html"), join(folder, "link.html"));
    expect(await readHtml(folder, "link.html")).toMatchObject({ ok: true, html: "<h1>hi</h1>" });
  });
});

describe("refused", () => {
  test("`..` and an absolute path out of the folder", async () => {
    expect(await readHtml(folder, "../elsewhere/secret.html")).toEqual({ ok: false, code: "outside" });
    // Any `..` part, even one that stays inside.
    expect(await readHtml(folder, "site/../index.html")).toEqual({ ok: false, code: "outside" });
    expect(await readHtml(folder, join(outside, "secret.html"))).toEqual({ ok: false, code: "outside" });
    expect(await statHtml(folder, "/etc/../" + join(outside, "secret.html"))).toEqual({ ok: false, code: "outside" });
  });

  test("a symlinked file and a symlinked folder leading out", async () => {
    await symlink(join(outside, "secret.html"), join(folder, "escape.html"));
    await symlink(outside, join(folder, "out"));
    expect(await readHtml(folder, "escape.html")).toEqual({ ok: false, code: "outside" });
    expect(await readHtml(folder, "out/secret.html")).toEqual({ ok: false, code: "outside" });
    expect(await statHtml(folder, join(folder, "out", "secret.html"))).toEqual({ ok: false, code: "outside" });
  });

  test("not HTML, also through a link named .html", async () => {
    expect(await readHtml(folder, "notes.txt")).toEqual({ ok: false, code: "not_html" });
    await symlink(join(folder, "notes.txt"), join(folder, "notes.html"));
    expect(await readHtml(folder, "notes.html")).toEqual({ ok: false, code: "not_html" });
  });

  test("a FIFO named .html is refused without waiting for a writer", async () => {
    execFileSync("mkfifo", [join(folder, "pipe.html")]);
    expect(await readHtml(folder, "pipe.html")).toEqual({ ok: false, code: "not_html" });
  });

  test("a folder named .html, a missing file, a file over the limit", async () => {
    await mkdir(join(folder, "dir.html"));
    expect((await readHtml(folder, "dir.html")).ok).toBe(false);
    expect(await readHtml(folder, "nope.html")).toEqual({ ok: false, code: "missing" });
    await writeFile(join(folder, "big.html"), "");
    await truncate(join(folder, "big.html"), HTML_PREVIEW_MAX_BYTES + 1);
    expect(await readHtml(folder, "big.html")).toEqual({ ok: false, code: "too_large", size: HTML_PREVIEW_MAX_BYTES + 1 });
  });

  test("no folder, a relative folder, a path that is not a string or has a NUL", async () => {
    expect(await readHtml(null, "index.html")).toEqual({ ok: false, code: "session_unknown" });
    expect(await readHtml("project", "index.html")).toEqual({ ok: false, code: "session_unknown" });
    expect(await readHtml(folder, 42)).toEqual({ ok: false, code: "outside" });
    expect(await readHtml(folder, "index.html\0.html")).toEqual({ ok: false, code: "outside" });
  });
});

describe("the IPC handlers", () => {
  let temp: string;
  const deps = () => ({
    folderOf: vi.fn((id: string) => (id === "s1" ? folder : null)),
    fromAppPage: () => true,
    openExternal: vi.fn(async (_url: string) => {}),
    showItemInFolder: vi.fn(),
    snapshots: new PreviewSnapshots(),
    tempDir: () => temp,
  });
  beforeEach(async () => {
    temp = join(root, "tmp");
    await mkdir(temp);
  });

  test("a read gives the frame a snapshot URL that serves the checked text with the preview's own policy", async () => {
    const d = deps();
    const h = htmlPreviewHandlers(d);
    const r = await h.read("7", "s1", "index.html");
    expect(r).toMatchObject({ ok: true, path: join(folder, "index.html"), size: 11 });
    if (!r.ok) throw new Error("read");
    expect(r.url).toMatch(/^gremlin-preview:\/\/[0-9a-f-]{36}\/$/);
    const res = d.snapshots.respond(r.url);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-security-policy")).toBe(PREVIEW_CSP);
    // Sandboxed to scripts, no network: nothing from another host, no requests.
    const policy = PREVIEW_CSP.split("; ");
    expect(policy[0]).toBe("sandbox allow-scripts");
    expect(policy).toContain("default-src 'none'");
    expect(policy).toContain("connect-src 'none'");
    expect(PREVIEW_CSP).not.toMatch(/https?:|\*|allow-same-origin/);
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
    // The frame's copy carries the comment bridge (DES-146); the file on disk stays as it was.
    expect(await res.text()).toBe(injectCommentBridge("<h1>hi</h1>"));
    expect(await readFile(join(folder, "index.html"), "utf8")).toBe("<h1>hi</h1>");
    // The file changes: the next read is a new URL, the old one is gone.
    await writeFile(join(folder, "index.html"), "<h1>new</h1>");
    const r2 = await h.read("7", "s1", "index.html");
    if (!r2.ok) throw new Error("read");
    expect(r2.url).not.toBe(r.url);
    expect(d.snapshots.respond(r.url).status).toBe(404);
    expect(await d.snapshots.respond(r2.url).text()).toBe(injectCommentBridge("<h1>new</h1>"));
    // Not a token, another path, another scheme: nothing.
    expect(d.snapshots.respond("gremlin-preview://nope/").status).toBe(404);
    expect(d.snapshots.respond(r2.url + "x.js").status).toBe(404);
    // A window that goes takes its snapshots.
    d.snapshots.dropOwners("7:");
    expect(d.snapshots.respond(r2.url).status).toBe(404);
  });

  test("the app window's frame requires Trusted Types on top of the same policy; the export keeps the plain one (DES-147)", async () => {
    const frame = new PreviewSnapshots(PREVIEW_FRAME_CSP);
    const res = frame.respond(frame.put("w:1", "<p>x</p>"));
    expect(res.headers.get("content-security-policy")).toBe(`${PREVIEW_CSP}; require-trusted-types-for 'script'`);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.text()).toBe("<p>x</p>");
    // Every request kind of a page stays closed: the frame's policy only adds to the preview's.
    const policy = PREVIEW_FRAME_CSP.split("; ");
    for (const d of ["sandbox allow-scripts", "default-src 'none'", "connect-src 'none'", "frame-src 'none'", "form-action 'none'", "base-uri 'none'", "worker-src blob:"]) {
      expect(policy).toContain(d);
    }
    expect(PREVIEW_FRAME_CSP).not.toMatch(/https?:|\*|allow-same-origin|allow-popups|allow-top-navigation/);
    const plain = new PreviewSnapshots();
    expect(plain.respond(plain.put("w:1", "<p>x</p>")).headers.get("content-security-policy")).toBe(PREVIEW_CSP);
    expect(PREVIEW_CSP).not.toContain("trusted-types");
  });

  test("a stale read that finishes late never retires the newer snapshot the frame shows (DES-150)", async () => {
    const snaps = new PreviewSnapshots();
    const older = snaps.ticket();
    const newer = snaps.ticket();
    const shown = snaps.put("w:a.html", "<p>new</p>", newer);
    const late = snaps.put("w:a.html", "<p>old</p>", older);
    expect(snaps.respond(shown).status).toBe(200);
    expect(await snaps.respond(shown).text()).toBe("<p>new</p>");
    // The late answer points at the newer page too, never at the old text.
    expect(late).toBe(shown);
    // A read asked later still replaces it; another owner is not affected.
    const next = snaps.put("w:a.html", "<p>newest</p>", snaps.ticket());
    expect(snaps.respond(shown).status).toBe(404);
    expect(await snaps.respond(next).text()).toBe("<p>newest</p>");
    const other = snaps.put("w:b.html", "<p>b</p>", older);
    expect(snaps.respond(other).status).toBe(200);
    // Through the handler: the read is ticketed when asked, so the first asked, answered last, keeps the second's page.
    const d = deps();
    const h = htmlPreviewHandlers(d);
    const ticket = vi.spyOn(d.snapshots, "ticket");
    const first = h.read("7", "s1", "index.html");
    const second = h.read("7", "s1", "index.html");
    expect(ticket).toHaveBeenCalledTimes(2);
    const [r1, r2] = await Promise.all([first, second]);
    if (!r1.ok || !r2.ok) throw new Error("read");
    expect(d.snapshots.respond(r2.url).status).toBe(200);
  });

  test("snapshots are bounded", () => {
    const snaps = new PreviewSnapshots();
    const urls = Array.from({ length: MAX_SNAPSHOTS + 2 }, (_, i) => snaps.put(`w:${i}`, `<p>${i}</p>`));
    expect(snaps.respond(urls[0]!).status).toBe(404);
    expect(snaps.respond(urls[1]!).status).toBe(404);
    expect(snaps.respond(urls.at(-1)!).status).toBe(200);
  });

  test("the browser gets a private snapshot of the checked text, never the workspace path", async () => {
    const d = deps();
    const h = htmlPreviewHandlers(d);
    expect(await h.open("s1", "index.html")).toBe(true);
    const url = d.openExternal.mock.calls[0]![0];
    const file = fileURLToPath(url);
    expect(file.startsWith(join(temp, "code-gremlin", "preview-snapshots", SNAPSHOT_PREFIX))).toBe(true);
    expect(file.endsWith("/index.html")).toBe(true);
    // The checked text alone: no comment bridge (DES-146).
    expect(await readFile(file, "utf8")).toBe("<h1>hi</h1>");
    expect((await stat(join(file, ".."))).mode & 0o777).toBe(0o700);
  });

  test("old snapshots for the browser are removed; a failed open leaves none", async () => {
    const d = deps();
    const h = htmlPreviewHandlers(d);
    const snaps = snapshotsDir(temp);
    await mkdir(join(snaps, `${SNAPSHOT_PREFIX}old`), { recursive: true, mode: 0o700 });
    // Somebody else's entries in the temporary folder, whatever their names, are never touched (DES-150).
    await mkdir(join(temp, "other"));
    await writeFile(join(temp, "code-gremlin-preview-notes.txt"), "mine");
    const old = new Date(Date.now() - SNAPSHOT_TTL_MS - 1000);
    await utimes(join(snaps, `${SNAPSHOT_PREFIX}old`), old, old);
    await utimes(join(temp, "code-gremlin-preview-notes.txt"), old, old);
    d.openExternal.mockRejectedValueOnce(new Error("no browser"));
    expect(await h.open("s1", "index.html")).toBe(false);
    expect(await readdir(snaps)).toEqual([]);
    expect(await h.open("s1", "index.html")).toBe(true);
    expect((await readdir(snaps)).length).toBe(1);
    await pruneSnapshots(temp, 0);
    expect(await readdir(snaps)).toEqual([]);
    expect((await readdir(temp)).sort()).toEqual(["code-gremlin", "code-gremlin-preview-notes.txt", "other"]);
  });

  test("the cleanup removes only the app's own snapshot folders, never a link or another name in it (codex round 2)", async () => {
    const snaps = snapshotsDir(temp);
    await mkdir(join(snaps, `${SNAPSHOT_PREFIX}a`), { recursive: true, mode: 0o700 });
    await mkdir(join(snaps, "notes"));
    const victim = join(root, "victim2");
    await mkdir(join(victim, "keep"), { recursive: true });
    await symlink(victim, join(snaps, `${SNAPSHOT_PREFIX}link`));
    await pruneSnapshots(temp, 0);
    expect((await readdir(snaps)).sort()).toEqual(["notes", `${SNAPSHOT_PREFIX}link`]);
    expect(await readdir(victim)).toEqual(["keep"]);
  });

  test("close waits for an open under way, then removes every snapshot; later opens do nothing (DES-150)", async () => {
    const d = deps();
    let release!: () => void;
    d.openExternal.mockImplementationOnce(() => new Promise<void>((r) => (release = r)));
    const h = htmlPreviewHandlers(d);
    const opened = h.open("s1", "index.html");
    await vi.waitFor(() => expect(d.openExternal).toHaveBeenCalled());
    let closed = false;
    const closing = h.close().then(() => (closed = true));
    await new Promise((r) => setTimeout(r, 10));
    expect(closed).toBe(false);
    release();
    expect(await opened).toBe(true);
    await closing;
    expect(await readdir(snapshotsDir(temp))).toEqual([]);
    expect(await h.open("s1", "index.html")).toBe(false);
    expect(d.openExternal).toHaveBeenCalledTimes(1);
  });

  test("a symlink in place of the snapshots folder: nothing written there, nothing removed through it (DES-150)", async () => {
    const d = deps();
    const h = htmlPreviewHandlers(d);
    const victim = join(root, "victim");
    // Both owner-only: only the link itself may make the check refuse (codex round 1).
    await mkdir(join(victim, "keep"), { recursive: true, mode: 0o700 });
    await chmod(victim, 0o700);
    await mkdir(join(temp, "code-gremlin"), { mode: 0o700 });
    await symlink(victim, snapshotsDir(temp));
    expect(await h.open("s1", "index.html")).toBe(false);
    await pruneSnapshots(temp, 0);
    expect(await readdir(victim)).toEqual(["keep"]);
    // A folder others may write to is not ours either.
    await rm(join(temp, "code-gremlin"), { recursive: true });
    await mkdir(snapshotsDir(temp), { recursive: true });
    await chmod(join(temp, "code-gremlin"), 0o777);
    await mkdir(join(snapshotsDir(temp), "keep"));
    expect(await h.open("s1", "index.html")).toBe(false);
    await pruneSnapshots(temp, 0);
    expect(await readdir(snapshotsDir(temp))).toEqual(["keep"]);
    expect(d.openExternal).not.toHaveBeenCalled();
  });

  test("open and reveal act on a file of the session's folder only", async () => {
    const d = deps();
    const h = htmlPreviewHandlers(d);
    expect(await h.reveal("s1", "site/deck.htm")).toBe(true);
    expect(d.showItemInFolder).toHaveBeenCalledWith(join(folder, "site", "deck.htm"));
    d.showItemInFolder.mockClear();
    expect(await h.open("s1", join(outside, "secret.html"))).toBe(false);
    expect(await h.reveal("s1", "../elsewhere/secret.html")).toBe(false);
    expect(await h.open("s2", "index.html")).toBe(false);
    expect(await h.read("7", 42, "index.html")).toEqual({ ok: false, code: "session_unknown" });
    expect(d.openExternal).not.toHaveBeenCalled();
    expect(d.showItemInFolder).not.toHaveBeenCalled();
  });

  test("the folder is the one main knows for the session, never one the page names", async () => {
    const d = deps();
    const h = htmlPreviewHandlers(d);
    expect(await h.read("7", "s1", "index.html")).toMatchObject({ ok: true });
    expect(d.folderOf).toHaveBeenCalledWith("s1");
  });
});

test("a frame of the app page loads only the preview's own text", async () => {
  const { subframeUrlAllowed } = await import("./window");
  expect(subframeUrlAllowed("gremlin-preview://0f8c5e3a-1111-4222-8333-944455556666/")).toBe(true);
  expect(subframeUrlAllowed("about:blank")).toBe(true);
  expect(subframeUrlAllowed("about:srcdoc")).toBe(false);
  expect(subframeUrlAllowed("https://example.com/")).toBe(false);
  expect(subframeUrlAllowed("file:///etc/passwd")).toBe(false);
  expect(subframeUrlAllowed("gremlin-previewx://a/")).toBe(false);
});
