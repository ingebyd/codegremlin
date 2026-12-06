// CNV-169: the canvas file. The format (parse, normalize, limits, a later version), the user's edits as operations,
// the layout helper for the agent's tools, the path rules (inside the session's drawings root, as DES-150: `..`, an
// absolute path out, a symlink out, a strict root that is a link), writes (atomic, serialized, frames checked against
// the disk) and the `canvasChanged` broadcast, through the session manager.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CANVAS_FORMAT_VERSION, CANVAS_MAX_BYTES, CanvasFormatError, CanvasVersionError, FRAME_SIZES, isFramePath, parseCanvas, serializeCanvas, type CanvasDoc } from "./canvas/format.ts";
import { applyCanvasOps } from "./canvas/ops.ts";
import { bounds, freeSpot, layoutCanvas } from "./canvas/layout.ts";
import { CanvasService } from "./canvas/service.ts";
import { resolveCanvasPath } from "./design-path.ts";
import { isCanvasFile } from "./canvas/format.ts";
import { DaemonError } from "./errors.ts";
import { localModel } from "./models.ts";
import { PROTOCOL_VERSION, type ServerMessage } from "./protocol.ts";
import { SessionManager } from "./sessions.ts";
import { createFakeLlm } from "./testing/fake-llm.ts";

const frame = (id: string, file: string, x = 0, y = 0) => ({ id, kind: "frame" as const, file, x, y, w: 390, h: 844 });
const box = (id: string, x = 0, y = 0, label?: string) => ({ id, kind: "block" as const, shape: "box" as const, x, y, w: 200, h: 80, ...(label ? { label } : {}) });
const doc = (nodes: CanvasDoc["nodes"], edges: CanvasDoc["edges"] = []): CanvasDoc => ({ version: 1, nodes, edges });

function reason(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    if (err instanceof CanvasFormatError) return err.reason;
    if (err instanceof CanvasVersionError) return "version";
    throw err;
  }
  return "ok";
}

describe("format", () => {
  test("the protocol number and the format version", () => {
    expect(PROTOCOL_VERSION).toBeGreaterThanOrEqual(38);
    expect(CANVAS_FORMAT_VERSION).toBe(1);
    expect(FRAME_SIZES.phone).toEqual({ w: 390, h: 844 });
  });

  test("a valid canvas is normalized: unknown fields dropped, empty labels gone, missing lists empty, numbers rounded", () => {
    const parsed = parseCanvas({
      version: 1,
      extra: true,
      nodes: [
        { ...frame("home", "site/home.html"), label: "Home", color: "red" },
        { ...box("b1", 10.123456, 20), label: "" },
        { id: "d", kind: "block", shape: "decision", x: 0, y: 0, w: 160, h: 120 },
      ],
      edges: [{ id: "e1", from: "home", to: "b1", label: "next", style: "dashed" }],
    });
    expect(parsed).toEqual({
      version: 1,
      nodes: [{ ...frame("home", "site/home.html"), label: "Home" }, box("b1", 10.12, 20), { id: "d", kind: "block", shape: "decision", x: 0, y: 0, w: 160, h: 120 }],
      edges: [{ id: "e1", from: "home", to: "b1", label: "next" }],
    });
    expect(parseCanvas({ version: 1 })).toEqual({ version: 1, nodes: [], edges: [] });
    // The file's text: fixed key order, round trip.
    const text = serializeCanvas(parsed);
    expect(text.endsWith("}\n")).toBe(true);
    expect(parseCanvas(JSON.parse(text))).toEqual(parsed);
    expect(text.indexOf('"id"')).toBeLessThan(text.indexOf('"kind"'));
  });

  test("broken canvases are refused with a reason; a later version is its own error", () => {
    expect(reason(() => parseCanvas([]))).toBe("shape");
    expect(reason(() => parseCanvas({ version: 2, nodes: [] }))).toBe("version");
    expect(reason(() => parseCanvas({ version: "1" }))).toBe("shape");
    expect(reason(() => parseCanvas({ version: 1, nodes: {} }))).toBe("shape");
    expect(reason(() => parseCanvas(doc([{ ...box("b"), id: "has space" }])))).toBe("id");
    expect(reason(() => parseCanvas(doc([box("a"), box("a")])))).toBe("duplicate_id");
    expect(reason(() => parseCanvas(doc([box("a")], [{ id: "a", from: "a", to: "a" }])))).toBe("duplicate_id");
    expect(reason(() => parseCanvas(doc([{ ...box("a"), x: Number.NaN }])))).toBe("number");
    expect(reason(() => parseCanvas(doc([{ ...box("a"), w: 2 }])))).toBe("size");
    expect(reason(() => parseCanvas(doc([{ ...box("a"), x: 2e6 }])))).toBe("number");
    expect(reason(() => parseCanvas(doc([{ ...box("a"), label: "x\u0000" }])))).toBe("label");
    expect(reason(() => parseCanvas(doc([{ ...box("a"), label: "a\nb" }])))).toBe("ok");
    expect(reason(() => parseCanvas(doc([{ ...box("a"), label: "x".repeat(2001) }])))).toBe("label");
    expect(reason(() => parseCanvas(doc([{ ...box("a"), shape: "star" } as never])))).toBe("kind");
    expect(reason(() => parseCanvas(doc([{ ...box("a"), kind: "image" } as never])))).toBe("kind");
    expect(reason(() => parseCanvas(doc([box("a")], [{ id: "e", from: "a", to: "zz" }])))).toBe("edge_end");
    expect(reason(() => parseCanvas(doc([box("a")], [{ id: "e", from: "a", to: "a" }])))).toBe("edge_end");
    expect(reason(() => parseCanvas(doc(Array.from({ length: 501 }, (_, i) => box(`n${i}`)))))).toBe("too_many");
  });

  test("a frame's file: relative inside the root, no `..`, no absolute path, no backslash, an HTML file", () => {
    for (const ok of ["a.html", "site/landing.htm", "a b/c.HTML"]) expect(isFramePath(ok)).toBe(true);
    for (const bad of ["", "/etc/x.html", "../x.html", "a/../b.html", "./a.html", "a//b.html", "a\\b.html", "C:/x.html", "a.txt", "a.html\u0000", 3]) expect(isFramePath(bad)).toBe(false);
    expect(reason(() => parseCanvas(doc([frame("f", "../out.html")])))).toBe("frame_path");
  });
});

describe("ops", () => {
  const base = doc([frame("f1", "a.html"), box("b1", 500, 0, "Start")], [{ id: "e1", from: "f1", to: "b1" }]);

  test("move, resize, rename a node; rename an edge; a label of null removes it", () => {
    const next = applyCanvasOps(base, [
      { op: "update", id: "f1", x: 40, y: -20 },
      { op: "update", id: "b1", w: 260, h: 90, label: "Begin" },
      { op: "update", id: "e1", label: "go" },
    ]);
    expect(next.nodes).toEqual([{ ...frame("f1", "a.html"), x: 40, y: -20 }, { ...box("b1", 500, 0, "Begin"), w: 260, h: 90 }]);
    expect(next.edges).toEqual([{ id: "e1", from: "f1", to: "b1", label: "go" }]);
    const cleared = applyCanvasOps(next, [{ op: "update", id: "b1", label: null }, { op: "update", id: "e1", label: "" }]);
    expect("label" in cleared.nodes[1]!).toBe(false);
    expect(cleared.edges).toEqual([{ id: "e1", from: "f1", to: "b1" }]);
    // The input is never changed.
    expect(base.nodes[0]).toEqual(frame("f1", "a.html"));
  });

  test("add (an id picked when absent), connect, remove (a node's edges go with it)", () => {
    const next = applyCanvasOps(base, [
      { op: "add", node: { kind: "block", shape: "note", x: 0, y: 900, w: 220, h: 140, label: "Remember" } },
      { op: "connect", edge: { from: "b1", to: "f1", label: "back" } },
    ]);
    const note = next.nodes[2]!;
    expect(note).toMatchObject({ kind: "block", shape: "note", label: "Remember" });
    expect(note.id).toMatch(/^block-[0-9a-f]{8}$/);
    expect(next.edges[1]).toMatchObject({ from: "b1", to: "f1", label: "back" });
    expect(next.edges[1]!.id).toMatch(/^edge-/);
    const after = applyCanvasOps(next, [{ op: "remove", ids: ["b1"] }]);
    expect(after.nodes.map((n) => n.id)).toEqual(["f1", note.id]);
    expect(after.edges).toEqual([]);
  });

  test("a node or edge gone meanwhile is skipped; a malformed op or a broken result is refused", () => {
    expect(applyCanvasOps(base, [{ op: "update", id: "gone", x: 1 }, { op: "remove", ids: ["gone"] }, { op: "connect", edge: { from: "f1", to: "gone" } }])).toEqual(base);
    expect(reason(() => applyCanvasOps(base, [{ op: "add", node: box("b1") }]))).toBe("duplicate_id");
    expect(reason(() => applyCanvasOps(base, [{ op: "update", id: "b1", w: 0 }]))).toBe("size");
    expect(reason(() => applyCanvasOps(base, [{ op: "add", node: frame("f2", "/etc/passwd.html") }]))).toBe("frame_path");
    expect(reason(() => applyCanvasOps(base, [{ op: "jump" }]))).toBe("shape");
    expect(reason(() => applyCanvasOps(base, "nope"))).toBe("shape");
    expect(reason(() => applyCanvasOps(base, [{ op: "connect", edge: { from: "f1", to: "f1" } }]))).toBe("edge_end");
  });
});

describe("layout", () => {
  test("a flow is laid out left to right by its edges, from where it was; groups stay", () => {
    const flow = doc(
      [box("c", 0, 0), box("a", 0, 0), box("b", 0, 0), { id: "g", kind: "block", shape: "group", x: -999, y: -999, w: 480, h: 320 }],
      [
        { id: "e1", from: "a", to: "b" },
        { id: "e2", from: "b", to: "c" },
      ],
    );
    const out = layoutCanvas(flow);
    const at = (id: string) => out.nodes.find((n) => n.id === id)!;
    expect(at("a").x).toBeLessThan(at("b").x);
    expect(at("b").x).toBeLessThan(at("c").x);
    expect(at("g")).toEqual(flow.nodes[3]!);
    // No overlap, and the box starts where the old one did.
    expect(at("b").x - (at("a").x + at("a").w)).toBeGreaterThanOrEqual(100);
    expect(bounds([at("a"), at("b"), at("c")])).toMatchObject({ x: 0, y: 0 });
    const tb = layoutCanvas(flow, { direction: "TB", ids: ["a", "b"] });
    expect(tb.nodes.find((n) => n.id === "a")!.y).toBeLessThan(tb.nodes.find((n) => n.id === "b")!.y);
    expect(tb.nodes.find((n) => n.id === "c")).toEqual(box("c", 0, 0));
  });

  test("a free spot: the origin on an empty canvas, else right of everything", () => {
    expect(freeSpot(doc([]), 390, 844)).toEqual({ x: 0, y: 0 });
    const spot = freeSpot(doc([frame("f", "a.html", 100, 50), box("b", 600, 400)]), 390, 844);
    expect(spot).toEqual({ x: 920, y: 50 });
  });
});

let root: string;
let cwd: string;
let outside: string;
const managers: SessionManager[] = [];

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "gremlin-canvas-")));
  cwd = join(root, "work");
  outside = join(root, "elsewhere");
  await mkdir(join(cwd, "site", "deep", "a", "b", "c"), { recursive: true });
  await mkdir(join(cwd, "node_modules", "pkg"), { recursive: true });
  await mkdir(join(cwd, ".hidden"), { recursive: true });
  await mkdir(outside);
  await writeFile(join(cwd, "site", "home.html"), "<h1>home</h1>");
  await writeFile(join(outside, "secret.html"), "<p>secret</p>");
  await writeFile(join(outside, "x.canvas.json"), serializeCanvas(doc([])));
});
afterEach(async () => {
  for (const m of managers.splice(0)) await m.shutdown();
  await rm(root, { recursive: true, force: true });
});

describe("canvas path", () => {
  const opts = { isCanvas: isCanvasFile };
  test("inside is taken; outside, `..`, a symlink out, not a canvas, a missing one refused; create takes a new name", async () => {
    await writeFile(join(cwd, "flow.canvas.json"), serializeCanvas(doc([])));
    expect(await resolveCanvasPath(cwd, "flow.canvas.json", opts)).toEqual({ ok: true, path: join(cwd, "flow.canvas.json"), exists: true });
    expect(await resolveCanvasPath(cwd, "../elsewhere/x.canvas.json", opts)).toEqual({ ok: false, code: "outside" });
    expect(await resolveCanvasPath(cwd, join(outside, "x.canvas.json"), opts)).toEqual({ ok: false, code: "outside" });
    await symlink(join(outside, "x.canvas.json"), join(cwd, "link.canvas.json"));
    expect(await resolveCanvasPath(cwd, "link.canvas.json", opts)).toEqual({ ok: false, code: "outside" });
    await symlink(outside, join(cwd, "out"));
    expect(await resolveCanvasPath(cwd, "out/x.canvas.json", opts)).toEqual({ ok: false, code: "outside" });
    expect(await resolveCanvasPath(cwd, "site/home.html", opts)).toEqual({ ok: false, code: "not_canvas" });
    expect(await resolveCanvasPath(cwd, ".canvas.json", opts)).toEqual({ ok: false, code: "not_canvas" });
    expect(await resolveCanvasPath(cwd, "nope.canvas.json", opts)).toEqual({ ok: false, code: "missing" });
    // Create: a new name in a real folder inside; not through a link out, not over a dangling link.
    expect(await resolveCanvasPath(cwd, "site/new.canvas.json", { ...opts, allowMissing: true })).toEqual({ ok: true, path: join(cwd, "site", "new.canvas.json"), exists: false });
    expect(await resolveCanvasPath(cwd, "out/new.canvas.json", { ...opts, allowMissing: true })).toEqual({ ok: false, code: "outside" });
    expect(await resolveCanvasPath(cwd, "nofolder/new.canvas.json", { ...opts, allowMissing: true })).toEqual({ ok: false, code: "missing" });
    await symlink(join(outside, "gone.canvas.json"), join(cwd, "dangling.canvas.json"));
    expect(await resolveCanvasPath(cwd, "dangling.canvas.json", { ...opts, allowMissing: true })).toEqual({ ok: false, code: "outside" });
    // A strict root (a chat's folder) that is a symlink is not trusted (DES-150).
    const alias = join(root, "alias");
    await symlink(cwd, alias);
    expect(await resolveCanvasPath(alias, "flow.canvas.json", { ...opts, strictRoot: true })).toEqual({ ok: false, code: "session_unknown" });
  });
});

function setup() {
  const llm = createFakeLlm();
  const events: ServerMessage[] = [];
  const manager = new SessionManager({
    streamFn: llm.streamFn,
    modelFactory: (id) => localModel(id, 4096, "http://llm.test/v1"),
    taskTools: false,
    questionTool: false,
    worktreesDir: join(root, "home", "worktrees"),
    scratchDir: join(root, "home", "scratch"),
    designsDir: join(root, "home", "designs"),
    maxConcurrent: 10,
  });
  manager.subscribe((m) => events.push(m));
  managers.push(manager);
  return { llm, manager, events };
}

const changes = (events: ServerMessage[]) => events.filter((e): e is Extract<ServerMessage, { t: "canvasChanged" }> => e.t === "canvasChanged");

async function code(p: Promise<unknown>): Promise<{ code: string; params?: unknown }> {
  try {
    await p;
  } catch (err) {
    if (err instanceof DaemonError) return { code: err.code, ...(err.params ? { params: err.params } : {}) };
    throw err;
  }
  return { code: "ok" };
}

describe("canvas service", () => {
  async function session() {
    const t = setup();
    t.llm.reply({ text: ["hi"] });
    const s = await t.manager.create({ cwd, inPlace: true, prompt: "hi", model: "m", permissionMode: "bypass" });
    return { ...t, id: s.id };
  }

  test("create, edit, read back: the file is written atomically and every client hears of it", async () => {
    const { manager, events, id } = await session();
    const a = await manager.canvases.update(id, "site/flow.canvas.json", [{ op: "add", node: frame("home", "site/home.html") }, { op: "add", node: box("next", 600, 0, "Next") }, { op: "connect", edge: { id: "e1", from: "home", to: "next", label: "tap" } }], { create: true });
    expect(a.path).toBe("site/flow.canvas.json");
    expect(a.rev).toMatch(/^[0-9a-f]{16}$/);
    const text = await readFile(join(cwd, "site", "flow.canvas.json"), "utf8");
    expect(JSON.parse(text)).toEqual(a.doc);
    expect(changes(events)).toEqual([{ t: "canvasChanged", id, path: "site/flow.canvas.json", rev: a.rev, doc: a.doc }]);
    // No temporary file left behind.
    expect((await readdir(join(cwd, "site"))).filter((n) => n.endsWith(".tmp"))).toEqual([]);
    const b = await manager.canvases.update(id, "site/flow.canvas.json", [{ op: "update", id: "next", x: 700 }]);
    expect(b.rev).not.toBe(a.rev);
    expect(await manager.canvases.read(id, "site/flow.canvas.json")).toEqual(b);
    expect(await manager.canvases.read(id, join(cwd, "site", "flow.canvas.json"))).toEqual(b);
    expect(changes(events)).toHaveLength(2);
  });

  test("two edits at once both survive (one at a time per file)", async () => {
    const { manager, id } = await session();
    await manager.canvases.update(id, "flow.canvas.json", [{ op: "add", node: box("a") }, { op: "add", node: box("b", 300) }], { create: true });
    await Promise.all([manager.canvases.update(id, "flow.canvas.json", [{ op: "update", id: "a", x: 11 }]), manager.canvases.update(id, "flow.canvas.json", [{ op: "update", id: "b", y: 22 }])]);
    const r = await manager.canvases.read(id, "flow.canvas.json");
    expect(r.doc.nodes.map((n) => [n.id, n.x, n.y])).toEqual([
      ["a", 11, 0],
      ["b", 300, 22],
    ]);
  });

  test("path rules: outside, a symlink out, not a canvas, missing without create; nothing written, no event", async () => {
    const { manager, events, id } = await session();
    await symlink(join(outside, "x.canvas.json"), join(cwd, "link.canvas.json"));
    expect(await code(manager.canvases.read(id, "../elsewhere/x.canvas.json"))).toEqual({ code: "canvas_path", params: { reason: "outside" } });
    expect(await code(manager.canvases.read(id, "link.canvas.json"))).toEqual({ code: "canvas_path", params: { reason: "outside" } });
    expect(await code(manager.canvases.update(id, "link.canvas.json", [], { create: true }))).toEqual({ code: "canvas_path", params: { reason: "outside" } });
    expect(await code(manager.canvases.read(id, "site/home.html"))).toEqual({ code: "canvas_path", params: { reason: "not_canvas" } });
    expect(await code(manager.canvases.update(id, "new.canvas.json", []))).toEqual({ code: "canvas_path", params: { reason: "missing" } });
    expect(await code(manager.canvases.read(id, 5))).toEqual({ code: "canvas_path", params: { reason: "outside" } });
    expect(await code(manager.canvases.read("nope", "a.canvas.json"))).toEqual({ code: "unknown_session", params: { id: "nope" } });
    expect(changes(events)).toEqual([]);
    expect(await readFile(join(outside, "x.canvas.json"), "utf8")).toBe(serializeCanvas(doc([])));
  });

  test("a frame added must stay inside the root (a symlink out refused, a page not written yet fine)", async () => {
    const { manager, id } = await session();
    await symlink(join(outside, "secret.html"), join(cwd, "escape.html"));
    expect(await code(manager.canvases.update(id, "f.canvas.json", [{ op: "add", node: frame("x", "escape.html") }], { create: true }))).toEqual({ code: "canvas_invalid", params: { reason: "frame_path", at: "x" } });
    expect(await code(manager.canvases.update(id, "f.canvas.json", [{ op: "add", node: frame("x", "../elsewhere/secret.html") }], { create: true }))).toEqual({ code: "canvas_invalid", params: { reason: "frame_path", at: "ops[0].node.file" } });
    expect((await stat(join(cwd, "f.canvas.json")).catch(() => null)) === null).toBe(true);
    const ok = await manager.canvases.update(id, "f.canvas.json", [{ op: "add", node: frame("y", "later.html") }], { create: true });
    expect(ok.doc.nodes).toHaveLength(1);
  });

  test("a broken file, a later version, a file too large: refused with their codes", async () => {
    const { manager, id } = await session();
    await writeFile(join(cwd, "bad.canvas.json"), "{ nope");
    await writeFile(join(cwd, "v2.canvas.json"), JSON.stringify({ version: 2, nodes: [] }));
    await writeFile(join(cwd, "big.canvas.json"), " ".repeat(CANVAS_MAX_BYTES + 1));
    expect(await code(manager.canvases.read(id, "bad.canvas.json"))).toEqual({ code: "canvas_invalid", params: { reason: "json" } });
    expect(await code(manager.canvases.update(id, "bad.canvas.json", [{ op: "add", node: box("a") }]))).toEqual({ code: "canvas_invalid", params: { reason: "json" } });
    expect(await readFile(join(cwd, "bad.canvas.json"), "utf8")).toBe("{ nope");
    expect(await code(manager.canvases.read(id, "v2.canvas.json"))).toEqual({ code: "canvas_version", params: { version: "2" } });
    expect(await code(manager.canvases.read(id, "big.canvas.json"))).toEqual({ code: "canvas_too_large", params: { limit: CANVAS_MAX_BYTES } });
  });

  test("list: canvas files of the root by path, 4 folders deep, hidden folders, node_modules and symlinks skipped", async () => {
    const { manager, id } = await session();
    const empty = serializeCanvas(doc([]));
    await writeFile(join(cwd, "a.canvas.json"), empty);
    await writeFile(join(cwd, "site", "b.canvas.json"), empty);
    await writeFile(join(cwd, "site", "deep", "a", "b", "c4.canvas.json"), empty);
    await writeFile(join(cwd, "site", "deep", "a", "b", "c", "c5.canvas.json"), empty);
    await writeFile(join(cwd, "node_modules", "pkg", "n.canvas.json"), empty);
    await writeFile(join(cwd, ".hidden", "h.canvas.json"), empty);
    await writeFile(join(cwd, "plain.json"), "{}");
    await symlink(join(outside, "x.canvas.json"), join(cwd, "link.canvas.json"));
    await symlink(outside, join(cwd, "out"));
    const list = await manager.canvases.list(id);
    expect(list.map((x) => x.path)).toEqual(["a.canvas.json", "site/b.canvas.json", "site/deep/a/b/c4.canvas.json"]);
    expect(list[0]!.mtimeMs).toBeGreaterThan(0);
  });

  test("a chat keeps its canvases in its own drawings folder", async () => {
    const { manager, llm } = setup();
    llm.reply({ text: ["hi"] });
    const s = await manager.create({ cwd: "", prompt: "hi", model: "m", permissionMode: "bypass", chat: true });
    const folder = join(root, "home", "designs", s.id);
    // No folder yet: no canvases (not an error), so the tab offers «Новый холст» (codex round 1).
    expect(await manager.canvases.list(s.id)).toEqual([]);
    // Its folder is made by its first canvas.
    const r = await manager.canvases.update(s.id, "ideas.canvas.json", [{ op: "add", node: box("a") }], { create: true });
    expect(r.path).toBe("ideas.canvas.json");
    expect(JSON.parse(await readFile(join(folder, "ideas.canvas.json"), "utf8")).nodes).toHaveLength(1);
    expect(await code(manager.canvases.read(s.id, join(cwd, "x.canvas.json")))).toEqual({ code: "canvas_path", params: { reason: "outside" } });
  });

  test("a strict root through a link: not listed, not made through it, nothing written (codex round 1)", async () => {
    const real = join(root, "elsewhere");
    await mkdir(join(real, "s1"), { recursive: true });
    await writeFile(join(real, "s1", "secret.canvas.json"), serializeCanvas(doc([box("a")])));
    // `designs` itself a link to another folder.
    const home = join(root, "linkhome");
    await mkdir(home, { recursive: true });
    await symlink(real, join(home, "designs"));
    const svc = new CanvasService({ rootOf: () => ({ root: join(home, "designs", "s1"), strict: true }), emit: () => undefined });
    expect(await code(svc.list("s1"))).toEqual({ code: "canvas_path", params: { reason: "session_unknown" } });
    expect(await code(svc.read("s1", "secret.canvas.json"))).toEqual({ code: "canvas_path", params: { reason: "session_unknown" } });
    const fresh = new CanvasService({ rootOf: () => ({ root: join(home, "designs", "s2"), strict: true }), emit: () => undefined });
    expect(await code(fresh.update("s2", "a.canvas.json", [], { create: true }))).toEqual({ code: "canvas_path", params: { reason: "session_unknown" } });
    expect((await readdir(real)).includes("s2")).toBe(false);
  });

  test("codex round 2: a new page under a link out or a dangling link is refused; `.canvas.json` alone is no name; a layout stays in range", async () => {
    const { manager, id } = await session();
    const away = await mkdtemp(join(tmpdir(), "cnv-away-"));
    await symlink(away, join(cwd, "out"));
    await symlink(join(away, "nowhere"), join(cwd, "dangling"));
    for (const file of ["out/new.html", "dangling/new.html", "dangling.html"]) {
      if (file === "dangling.html") await symlink(join(away, "x.html"), join(cwd, file));
      expect(await code(manager.canvases.update(id, "f.canvas.json", [{ op: "add", node: frame("f", file) }], { create: true }))).toEqual({ code: "canvas_invalid", params: { reason: "frame_path", at: "f" } });
    }
    const ok = await manager.canvases.update(id, "f.canvas.json", [{ op: "add", node: frame("f", "pages/new.html") }], { create: true });
    expect(ok.doc.nodes).toHaveLength(1);
    expect(isCanvasFile("site/.canvas.json")).toBe(false);
    expect(isCanvasFile("site/a.canvas.json")).toBe(true);
    const far = layoutCanvas(doc([box("a", 1_000_000, 0), box("b", 1_000_000, 0)], [{ id: "e", from: "a", to: "b" }]));
    expect(() => parseCanvas(JSON.parse(serializeCanvas(far)))).not.toThrow();
    await rm(away, { recursive: true, force: true });
  });

  test("the service alone: a root gone is session_unknown", async () => {
    const svc = new CanvasService({ rootOf: () => ({ root: join(root, "gone"), strict: false }), emit: () => undefined });
    expect(await code(svc.list("s"))).toEqual({ code: "canvas_path", params: { reason: "session_unknown" } });
    const none = new CanvasService({ rootOf: () => null, emit: () => undefined });
    expect(await code(none.read("s", "a.canvas.json"))).toEqual({ code: "canvas_path", params: { reason: "session_unknown" } });
  });
});
