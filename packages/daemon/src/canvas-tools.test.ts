// CNV-171: the agent's canvas tools. Each tool on its own (through the CNV-169 store: path rules, writes, broadcast),
// automatic placement, layout, the errors the model reads (an unknown id, a bad kind, a frame file outside, a missing
// canvas), the `canvas` tool group (its line in the base prompt, `tools_enable`, auto-enable by words), the permission
// model (like `edit` in a code session, like `design_write` in a chat), chat and code sessions, and «нарисуй три
// варианта» with a fake model.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StreamFn } from "@mariozechner/pi-agent-core";
import type { Context } from "@mariozechner/pi-ai";
import { DEFAULT_CANVAS, FRAME_SIZES, parseCanvas, type CanvasDoc } from "./canvas/format.ts";
import { bounds } from "./canvas/layout.ts";
import { CanvasService } from "./canvas/service.ts";
import { canvasArg, CANVAS_READ_LIMITS, CANVAS_TOOLS, createCanvasTools, frameSize } from "./canvas/tools.ts";
import { estimateOverhead } from "./compaction/core.ts";
import { gitOk } from "./git.ts";
import { localModel } from "./models.ts";
import { decide, taintedCall } from "./permissions/policy.ts";
import { PermissionRules } from "./permissions/store.ts";
import { renderGroupDoc, systemPromptBuilder } from "./prompts/index.ts";
import type { ServerMessage, ToolGroupName } from "./protocol.ts";
import { SessionManager, type SessionManagerOptions } from "./sessions.ts";
import { createFakeLlm, type FakeLlm } from "./testing/fake-llm.ts";
import { autoGroups, groupOfTool } from "./tool-groups.ts";
import { createTools } from "./tools/index.ts";

let root: string;
/** A code session's folder (the drawings root). */
let work: string;
const managers: SessionManager[] = [];

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "gremlin-canvas-tools-")));
  work = join(root, "work");
  await mkdir(work);
});

afterEach(async () => {
  for (const m of managers.splice(0)) await m.shutdown();
  await rm(root, { recursive: true, force: true });
});

// ---- the tools on their own ----

/** The tools of one session over a plain root, the events and the canvases shown. */
function tools(rootDir = work) {
  const events: ServerMessage[] = [];
  const shown: string[] = [];
  const canvases = new CanvasService({ rootOf: () => ({ root: rootDir, strict: false }), emit: (m) => events.push(m) });
  const list = createCanvasTools({ canvases, showCanvas: (_id, path) => shown.push(path) }, "s1");
  const byName = new Map(list.map((t) => [t.name, t]));
  /** Runs tool `name`: its text, or the error's message prefixed with `ERR `. */
  const run = async (name: string, args: Record<string, unknown>): Promise<string> => {
    try {
      const r = await byName.get(name)!.execute("call", args as never, undefined);
      return r.content.map((c) => ("text" in c ? c.text : "")).join("");
    } catch (err) {
      return `ERR ${(err as Error).message}`;
    }
  };
  const doc = async (name = DEFAULT_CANVAS): Promise<CanvasDoc> => parseCanvas(JSON.parse(await readFile(join(rootDir, name), "utf8")));
  return { run, doc, events, shown, canvases, list };
}

const noOverlap = (doc: CanvasDoc) => {
  for (const a of doc.nodes)
    for (const b of doc.nodes) if (a !== b && a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y) return false;
  return true;
};

describe("the tools", () => {
  test("eight tools, all of the canvas group", () => {
    const { list } = tools();
    expect(list.map((t) => t.name)).toEqual([...CANVAS_TOOLS]);
    for (const t of list) expect(groupOfTool(t.name)).toBe("canvas");
    // Nothing asks the model for a coordinate.
    for (const t of list) expect(JSON.stringify(t.parameters)).not.toMatch(/"(x|y|w|h)"/);
  });

  test("canvas_add_frame: makes the canvas, sizes, labels, places frames side by side; paths relative to the root", async () => {
    const { run, doc, events } = tools();
    await mkdir(join(work, "site"));
    await writeFile(join(work, "site", "a.html"), "<p>a</p>");
    expect(await run("canvas_add_frame", { file: "site/a.html", size: "phone", label: "Вариант A" })).toBe(`Added frame f1 (site/a.html, phone) to ${DEFAULT_CANVAS}.`);
    // Absolute inside the root (as `design_write` returns it), `./` in front, a custom size, the default size.
    expect(await run("canvas_add_frame", { file: join(work, "site", "a.html"), size: "1440x900" })).toContain("f2 (site/a.html, 1440x900)");
    expect(await run("canvas_add_frame", { file: "./b.html" })).toContain("f3 (b.html, desktop)");
    const d = await doc();
    expect(d.nodes.map((n) => [n.id, n.kind === "frame" ? n.file : "", n.w, n.h, n.label])).toEqual([
      ["f1", "site/a.html", 390, 844, "Вариант A"],
      ["f2", "site/a.html", 1440, 900, undefined],
      ["f3", "b.html", 1280, 800, undefined],
    ]);
    expect(noOverlap(d)).toBe(true);
    expect(d.nodes[1]!.x).toBeGreaterThan(d.nodes[0]!.x + d.nodes[0]!.w);
    // Every write reached the clients.
    expect(events.filter((e) => e.t === "canvasChanged").length).toBe(3);
  });

  test("canvas_add_frame errors: a file outside the folder, not HTML, a bad size; nothing written", async () => {
    const { run, events } = tools();
    await mkdir(join(root, "other"));
    await writeFile(join(root, "other", "x.html"), "x");
    await symlink(join(root, "other"), join(work, "out"));
    for (const file of ["../other/x.html", join(root, "other", "x.html"), "out/x.html", "/etc/x.html", "a.txt", ""]) {
      expect(await run("canvas_add_frame", { file })).toContain("ERR a frame's file must be an .html file inside the session's folder");
    }
    expect(await run("canvas_add_frame", { file: "a.html", size: "huge" })).toContain("ERR size must be phone, tablet, desktop, or WIDTHxHEIGHT");
    expect(await run("canvas_add_frame", { file: "a.html", size: "1x1" })).toContain("ERR size must be");
    expect(events).toEqual([]);
  });

  test("canvas_add_node: each kind at a free spot, short ids; a bad kind is refused", async () => {
    const { run, doc } = tools();
    for (const kind of ["box", "decision", "group", "note"]) expect(await run("canvas_add_node", { kind, label: kind })).toMatch(new RegExp(`^Added ${kind} b\\d`));
    const d = await doc();
    expect(d.nodes.map((n) => (n.kind === "block" ? [n.id, n.shape] : []))).toEqual([["b1", "box"], ["b2", "decision"], ["b3", "group"], ["b4", "note"]]);
    expect(noOverlap(d)).toBe(true);
    expect(await run("canvas_add_node", { kind: "circle", label: "x" })).toBe('ERR kind must be one of box, decision, group, note, not "circle"');
    expect((await doc()).nodes.length).toBe(4);
  });

  test("canvas_connect: an edge with a label; an unknown node and a loop are refused with the ids there are", async () => {
    const { run, doc } = tools();
    await run("canvas_add_node", { kind: "box", label: "A" });
    await run("canvas_add_node", { kind: "box", label: "B" });
    expect(await run("canvas_connect", { from: "b1", to: "b2", label: "ok" })).toBe(`Added edge e1: b1 -> b2 on ${DEFAULT_CANVAS}.`);
    expect((await doc()).edges).toEqual([{ id: "e1", from: "b1", to: "b2", label: "ok" }]);
    expect(await run("canvas_connect", { from: "b1", to: "nope" })).toBe('ERR no node "nope" on the canvas; its nodes: b1, b2. Call canvas_read to see them');
    expect(await run("canvas_connect", { from: "b1", to: "b1" })).toBe("ERR an edge links two different nodes");
    expect((await doc()).edges.length).toBe(1);
  });

  test("canvas_update: labels, a frame's size (moved off a neighbour it grew over) and page, a block's kind, an edge's label", async () => {
    const { run, doc } = tools();
    await run("canvas_add_frame", { file: "a.html", size: "phone" });
    await run("canvas_add_frame", { file: "b.html", size: "phone" });
    await run("canvas_add_node", { kind: "box", label: "x" });
    await run("canvas_connect", { from: "f1", to: "f2" });
    expect(await run("canvas_update", { id: "f1", label: "Start", size: "desktop", file: "c.html" })).toBe(`Updated f1 on ${DEFAULT_CANVAS}.`);
    expect(await run("canvas_update", { id: "b1", kind: "decision", label: "" })).toContain("Updated b1");
    expect(await run("canvas_update", { id: "e1", label: "next" })).toContain("Updated e1");
    const d = await doc();
    const f1 = d.nodes.find((n) => n.id === "f1")!;
    expect(f1).toMatchObject({ kind: "frame", file: "c.html", label: "Start", ...FRAME_SIZES.desktop });
    expect(d.nodes.find((n) => n.id === "b1")).toMatchObject({ kind: "block", shape: "decision", w: 160, h: 120 });
    expect(d.nodes.find((n) => n.id === "b1")!.label).toBeUndefined();
    expect(d.edges[0]!.label).toBe("next");
    expect(noOverlap(d)).toBe(true);
    // Errors: an unknown id, a field of the other kind, nothing to change, a bad kind.
    expect(await run("canvas_update", { id: "zz", label: "a" })).toBe("ERR no node or edge \"zz\" on the canvas; nodes: f1, f2, b1; edges: e1");
    expect(await run("canvas_update", { id: "e1", size: "phone" })).toBe('ERR "e1" is an edge: only its label changes');
    expect(await run("canvas_update", { id: "b1", size: "phone" })).toBe('ERR "b1" is a block: size and file are for frames');
    expect(await run("canvas_update", { id: "f1", kind: "box" })).toBe('ERR "f1" is a frame: kind is for blocks');
    expect(await run("canvas_update", { id: "f1" })).toBe("ERR give what to change: label, size, file or kind");
    expect(await run("canvas_update", { id: "b1", kind: "star" })).toContain("ERR kind must be one of");
    expect(await run("canvas_update", { id: "f1", file: "../x.html" })).toContain("ERR a frame's file must be");
  });

  test("canvas_remove: nodes take their edges; an unknown id changes nothing", async () => {
    const { run, doc } = tools();
    await run("canvas_add_node", { kind: "box", label: "A" });
    await run("canvas_add_node", { kind: "box", label: "B" });
    await run("canvas_add_node", { kind: "box", label: "C" });
    await run("canvas_connect", { from: "b1", to: "b2" });
    await run("canvas_connect", { from: "b2", to: "b3" });
    expect(await run("canvas_remove", { ids: ["b1", "nope"] })).toBe("ERR not on the canvas: nope; nodes: b1, b2, b3; edges: e1, e2");
    expect((await doc()).nodes.length).toBe(3);
    expect(await run("canvas_remove", { ids: ["b1"] })).toBe(`Removed b1 and 1 edge with them from ${DEFAULT_CANVAS}.`);
    expect(await run("canvas_remove", { ids: ["e2"] })).toBe(`Removed e2 from ${DEFAULT_CANVAS}.`);
    const d = await doc();
    expect(d.nodes.map((n) => n.id)).toEqual(["b2", "b3"]);
    expect(d.edges).toEqual([]);
    expect(await run("canvas_remove", { ids: [] })).toBe("ERR give the ids to remove");
  });

  test("canvas_read: compact, the user's latest edits included; a missing canvas names the ones there are", async () => {
    const { run, canvases } = tools();
    expect(await run("canvas_read", {})).toBe(`ERR no canvas "${DEFAULT_CANVAS}" yet: canvas_add_frame or canvas_add_node makes it.`);
    await run("canvas_add_frame", { file: "a.html", size: "tablet", label: "Home" });
    await run("canvas_add_node", { kind: "note", label: 'say "hi"' });
    await run("canvas_connect", { from: "f1", to: "b1", label: "see" });
    // The user renames the note on «Холст» (CNV-169's client edit).
    await canvases.update("s1", DEFAULT_CANVAS, [{ op: "update", id: "b1", label: "user's note" }]);
    expect(await run("canvas_read", {})).toBe(
      [`${DEFAULT_CANVAS}: 1 frame, 1 block, 1 edge`, 'f1 frame a.html tablet "Home"', `b1 note "user's note"`, 'e1 f1 -> b1 "see"'].join("\n"),
    );
    expect(await run("canvas_read", { canvas: "flow" })).toBe(`ERR no canvas "flow.canvas.json" yet: canvas_add_frame or canvas_add_node makes it. Canvases here: ${DEFAULT_CANVAS}.`);
  });

  test("canvas_layout: blocks top to bottom by their edges, frames left to right, nothing overlaps; a bad direction", async () => {
    const { run, doc } = tools();
    for (const l of ["A", "B", "C"]) await run("canvas_add_node", { kind: "box", label: l });
    await run("canvas_connect", { from: "b1", to: "b2" });
    await run("canvas_connect", { from: "b2", to: "b3" });
    expect(await run("canvas_layout", {})).toBe(`Laid out ${DEFAULT_CANVAS} (TB).`);
    let d = await doc();
    const y = (id: string) => d.nodes.find((n) => n.id === id)!.y;
    expect(y("b1")).toBeLessThan(y("b2"));
    expect(y("b2")).toBeLessThan(y("b3"));
    expect(noOverlap(d)).toBe(true);
    await run("canvas_add_frame", { file: "a.html", canvas: "screens" });
    await run("canvas_add_frame", { file: "b.html", canvas: "screens" });
    await run("canvas_connect", { from: "f1", to: "f2", canvas: "screens" });
    expect(await run("canvas_layout", { canvas: "screens" })).toBe("Laid out screens.canvas.json (LR).");
    d = await doc("screens.canvas.json");
    expect(d.nodes[0]!.x + d.nodes[0]!.w).toBeLessThan(d.nodes[1]!.x);
    expect(await run("canvas_layout", { direction: "up" })).toBe('ERR direction must be LR or TB, not "up"');
    expect(await run("canvas_layout", { canvas: "none" })).toContain('ERR no canvas "none.canvas.json" yet');
  });

  test("canvas_show: the clients open «Холст» on the canvas; a missing canvas is an error", async () => {
    const { run, shown } = tools();
    expect(await run("canvas_show", {})).toContain("ERR no canvas");
    expect(shown).toEqual([]);
    await run("canvas_add_node", { kind: "box", label: "A" });
    expect(await run("canvas_show", {})).toBe(`Shown on the canvas panel: ${DEFAULT_CANVAS}`);
    expect(shown).toEqual([DEFAULT_CANVAS]);
  });

  test("the canvas argument: a bare name gets the suffix; a path out of the folder or not a canvas is refused", async () => {
    expect(canvasArg(undefined)).toBe(DEFAULT_CANVAS);
    expect(canvasArg("  ")).toBe(DEFAULT_CANVAS);
    expect(canvasArg("flow")).toBe("flow.canvas.json");
    expect(canvasArg("docs/arch.canvas.json")).toBe("docs/arch.canvas.json");
    expect(frameSize(undefined)).toEqual(FRAME_SIZES.desktop);
    expect(frameSize("Phone")).toEqual(FRAME_SIZES.phone);
    expect(frameSize("800 x 600")).toEqual({ w: 800, h: 600 });
    const { run } = tools();
    expect(await run("canvas_add_node", { kind: "box", label: "a", canvas: "../x.canvas.json" })).toContain("ERR the canvas must be a file inside the session's folder");
    expect(await run("canvas_add_node", { kind: "box", label: "a", canvas: "x.json" })).toContain('ERR "x.json" is not a canvas');
    // A canvas file the user broke is not overwritten.
    await writeFile(join(work, "bad.canvas.json"), "{");
    expect(await run("canvas_add_node", { kind: "box", label: "a", canvas: "bad" })).toContain('ERR the canvas file "bad.canvas.json" is broken (json)');
    expect(await readFile(join(work, "bad.canvas.json"), "utf8")).toBe("{");
  });
});

describe("codex round 1", () => {
  test("no room left near the coordinate limit: an error, the canvas stays readable and unchanged", async () => {
    const { run, doc, canvases } = tools();
    await canvases.update("s1", DEFAULT_CANVAS, [{ op: "add", node: { id: "far", kind: "block", shape: "box", x: 999_700, y: 0, w: 200, h: 80 } }], { create: true });
    expect(await run("canvas_add_node", { kind: "box", label: "x" })).toBe("ERR no free spot left on the canvas: call canvas_layout, or remove nodes");
    await canvases.update("s1", DEFAULT_CANVAS, [{ op: "add", node: { id: "f1", kind: "frame", file: "a.html", x: 999_000, y: 0, w: 390, h: 844 } }]);
    expect(await run("canvas_update", { id: "f1", size: "desktop" })).toContain("ERR no free spot left");
    const d = await doc();
    expect(d.nodes.map((n) => [n.id, n.w])).toEqual([["far", 200], ["f1", 390]]);
  });

  test("a change stopped while it waits behind another edit of the file writes nothing", async () => {
    const { list, canvases, doc } = tools();
    await canvases.update("s1", DEFAULT_CANVAS, [], { create: true });
    const ctrl = new AbortController();
    const user = canvases.update("s1", DEFAULT_CANVAS, [{ op: "add", node: { id: "u", kind: "block", shape: "note", x: 0, y: 0, w: 220, h: 140 } }]);
    const agent = list.find((t) => t.name === "canvas_add_node")!.execute("c", { kind: "box", label: "late" } as never, ctrl.signal);
    // Handled from the start: the stopped call may reject before the user's edit is done.
    const outcome = agent.then(
      () => "written",
      (err: unknown) => err,
    );
    ctrl.abort();
    await user;
    expect(await outcome).toBeInstanceOf(Error);
    expect((await doc()).nodes.map((n) => n.id)).toEqual(["u"]);
  });

  test("an absolute frame path with a `..` part is refused as a relative one", async () => {
    const { run } = tools();
    await mkdir(join(work, "site"));
    expect(await run("canvas_add_frame", { file: `${work}/site/../b.html` })).toContain("ERR a frame's file must be");
    expect(await run("canvas_add_frame", { file: `${work}/site/b.html` })).toContain("f1 (site/b.html, desktop)");
  });

  test("canvas_read of a long canvas: labels cut, the text bounded, the rest read with from", async () => {
    const { run, canvases } = tools();
    const ops = Array.from({ length: 100 }, (_, i) => ({ op: "add", node: { id: `n${i}`, kind: "block", shape: "box", x: i * 300, y: 0, w: 200, h: 80, label: "x".repeat(2000) } }));
    await canvases.update("s1", DEFAULT_CANVAS, ops, { create: true });
    const first = await run("canvas_read", {});
    expect(first.length).toBeLessThan(CANVAS_READ_LIMITS.chars + 200);
    expect(first).toContain(`"${"x".repeat(CANVAS_READ_LIMITS.label)}..."`);
    const more = /\.\.\. (\d+) more: call canvas_read with from=(\d+)$/.exec(first)!;
    expect(Number(more[1]) + Number(more[2])).toBe(100);
    const next = await run("canvas_read", { from: Number(more[2]) });
    expect(next.split("\n")[1]).toStartWith(`n${more[2]} box`);
  });

  test("canvas_show refuses a canvas the panel's picker does not list (a hidden folder)", async () => {
    const { run, shown } = tools();
    await mkdir(join(work, ".hidden"));
    await run("canvas_add_node", { kind: "box", label: "a", canvas: ".hidden/x" });
    expect(await run("canvas_show", { canvas: ".hidden/x" })).toContain('ERR the canvas panel cannot open ".hidden/x.canvas.json"');
    expect(shown).toEqual([]);
  });

  test("a fresh chat (its folder not made yet): a missing canvas, not a session without a folder", async () => {
    const chatRoot = join(root, "home", "designs", "chat1");
    await mkdir(join(root, "home", "designs"), { recursive: true });
    const canvases = new CanvasService({ rootOf: () => ({ root: chatRoot, strict: true }), emit: () => {} });
    const [read] = createCanvasTools({ canvases, showCanvas: () => {} }, "chat1");
    await expect(read!.execute("c", {} as never, undefined)).rejects.toThrow(`no canvas "${DEFAULT_CANVAS}" yet`);
  });
});

describe("codex round 2", () => {
  test("canvas_update: the same kind keeps the user's size; a node inside a group stays when it shrinks", async () => {
    const { run, doc, canvases } = tools();
    await canvases.update(
      "s1",
      DEFAULT_CANVAS,
      [
        { op: "add", node: { id: "g", kind: "block", shape: "group", x: 0, y: 0, w: 2000, h: 1200 } },
        { op: "add", node: { id: "f1", kind: "frame", file: "a.html", x: 100, y: 100, w: 1280, h: 800 } },
        { op: "add", node: { id: "b1", kind: "block", shape: "box", x: 1500, y: 100, w: 300, h: 120 } },
      ],
      { create: true },
    );
    expect(await run("canvas_update", { id: "b1", kind: "box", label: "API" })).toContain("Updated b1");
    expect(await run("canvas_update", { id: "f1", size: "phone" })).toContain("Updated f1");
    const d = await doc();
    expect(d.nodes.find((n) => n.id === "b1")).toMatchObject({ w: 300, h: 120, label: "API" });
    expect(d.nodes.find((n) => n.id === "f1")).toMatchObject({ x: 100, y: 100, ...FRAME_SIZES.phone });
  });

  test("a layout that does not fit the coordinates is its own error, not a broken file", async () => {
    const { run, canvases } = tools();
    const ops = Array.from({ length: 101 }, (_, i) => ({ op: "add", node: { id: `f${i}`, kind: "frame", file: `p${i}.html`, x: 0, y: i * 900, w: 20_000, h: 800 } }));
    const edges = Array.from({ length: 100 }, (_, i) => ({ op: "connect", edge: { id: `e${i}`, from: `f${i}`, to: `f${i + 1}` } }));
    await canvases.update("s1", DEFAULT_CANVAS, [...ops, ...edges], { create: true });
    expect(await run("canvas_layout", {})).toBe("ERR the LR layout does not fit on the canvas: try the other direction, or remove nodes");
  });

  test("a fresh chat: changes of a canvas not made yet say it is missing", async () => {
    const chatRoot = join(root, "home", "designs", "chat1");
    await mkdir(join(root, "home", "designs"), { recursive: true });
    const canvases = new CanvasService({ rootOf: () => ({ root: chatRoot, strict: true }), emit: () => {} });
    const t = createCanvasTools({ canvases, showCanvas: () => {} }, "chat1");
    for (const [name, args] of [["canvas_layout", {}], ["canvas_remove", { ids: ["b1"] }], ["canvas_connect", { from: "a", to: "b" }]] as const) {
      await expect(t.find((x) => x.name === name)!.execute("c", args as never, undefined)).rejects.toThrow(`no canvas "${DEFAULT_CANVAS}" yet`);
    }
  });
});

// ---- the permission model ----

describe("permissions", () => {
  const call = (mode: "ask" | "auto" | "bypass", tool: string, args: unknown, chat = false) =>
    decide({ mode, tool, args, cwd: work, scope: work, project: "/repo", ...(chat ? { chat: true } : {}) }, new PermissionRules());

  test("a code session: changes asked like edit of the canvas file, reads and show never; a chat runs them like design_write", async () => {
    for (const tool of ["canvas_add_frame", "canvas_add_node", "canvas_connect", "canvas_update", "canvas_remove", "canvas_layout"]) {
      const asked = await call("ask", tool, {});
      expect(asked.allow).toBe(false);
      if (!asked.allow) expect(asked.reasons.map((r) => r.code)).toEqual(["ask_mode"]);
      expect((await call("auto", tool, {})).allow).toBe(true);
      expect((await call("ask", tool, {}, true)).allow).toBe(true);
      // A turn that read web content asks before a change, as before any edit.
      expect(taintedCall({ tool })).toBe(true);
    }
    for (const tool of ["canvas_read", "canvas_show"]) {
      expect((await call("ask", tool, {})).allow).toBe(true);
      expect(taintedCall({ tool })).toBe(false);
    }
    // A canvas named outside the worktree is dangerous, as an edit there.
    const out = await call("auto", "canvas_add_node", { canvas: "../other.canvas.json" });
    expect(out.allow).toBe(false);
    if (!out.allow) expect(out.dangerous).toBe(true);
  });
});

// ---- the group and sessions ----

function llmOf(): { main: FakeLlm; streamFn: StreamFn } {
  const main = createFakeLlm();
  return { main, streamFn: main.streamFn };
}

function setup(opts: Partial<SessionManagerOptions> = {}) {
  const { main, streamFn } = llmOf();
  const manager = new SessionManager({
    streamFn,
    modelFactory: (id) => localModel(id, 8192, "http://llm.test/v1"),
    toolsFactory: createTools,
    canvasTools: true,
    worktreesDir: join(root, "worktrees"),
    designsDir: join(root, "home", "designs"),
    systemPrompt: systemPromptBuilder(),
    toolGroups: { startGroups: () => [] },
    ...opts,
  });
  managers.push(manager);
  const events: ServerMessage[] = [];
  manager.subscribe((m) => events.push(m));
  return { manager, main, events };
}

async function settled(m: SessionManager, id: string): Promise<string> {
  for (let i = 0; i < 2000; i++) {
    const s = m.get(id);
    if (s && ["done", "error", "stopped"].includes(s.status)) return s.status;
    await Bun.sleep(5);
  }
  throw new Error(`session ${id} did not settle`);
}

const names = (ctx: Context) => (ctx.tools ?? []).map((t) => t.name);
const resultTexts = (ctx: Context) =>
  ctx.messages.filter((m) => m.role === "toolResult").map((m) => (typeof m.content === "string" ? m.content : m.content.map((c) => ("text" in c ? c.text : "")).join("")));

describe("the canvas group", () => {
  test("the base prompt grows by the group's line only; tools_enable gives the rules and the tools", async () => {
    const { manager, main } = setup();
    main.reply({ toolCalls: [{ name: "tools_enable", args: { name: "canvas" } }] }, { toolCalls: [{ name: "canvas_add_node", args: { kind: "box", label: "API" } }] }, { text: ["done"] });
    const s = await manager.create({ cwd: work, prompt: "hi", model: "m", permissionMode: "bypass", inPlace: true });
    await settled(manager, s.id);
    const first = main.calls[0]!;
    expect(first.systemPrompt).toContain("- `canvas`: a canvas: screens side by side, flows, diagrams of blocks");
    expect(first.systemPrompt).not.toContain("# Canvas");
    expect(names(first).some((n) => n.startsWith("canvas_"))).toBe(false);
    // The start prompt stays within TOOL-173's budget.
    expect(estimateOverhead(first.systemPrompt ?? "", first.tools ?? [])).toBeLessThan(3000);
    const second = main.calls[1]!;
    expect(resultTexts(second).at(-1)).toContain("# Canvas");
    expect(names(second).slice(-8)).toEqual([...CANVAS_TOOLS]);
    expect(manager.get(s.id)!.toolGroups).toEqual(["canvas"]);
    expect(resultTexts(main.calls[2]!).at(-1)).toBe(`Added box b1 to ${DEFAULT_CANVAS}.`);
  });

  test("words of the user's message turn it on (ru and en), with no model call", () => {
    const all = new Set<ToolGroupName>(["drawing", "canvas"]);
    expect(autoGroups("открой холст", all)).toEqual(["canvas"]);
    expect(autoGroups("put the screens on the canvas", all)).toEqual(["canvas"]);
    expect(autoGroups("нарисуй схему авторизации", all)).toEqual(["drawing", "canvas"]);
    expect(autoGroups("флоу онбординга", all)).toEqual(["canvas"]);
    expect(autoGroups("покажи варианты экранов входа", all)).toEqual(["canvas"]);
    expect(autoGroups("нарисуй три варианта", all)).toEqual(["drawing", "canvas"]);
    expect(autoGroups("draw three variants of the login screen", all)).toEqual(["drawing", "canvas"]);
    expect(autoGroups("sketch the user flow of the signup", all)).toEqual(["canvas"]);
    expect(autoGroups("draw a flowchart of the build", all)).toEqual(["drawing", "canvas"]);
    // Not a canvas: a database schema, a choice of solutions, control flow.
    expect(autoGroups("схема базы данных устарела", all)).toEqual([]);
    expect(autoGroups("схемы базы данных в migrations/", all)).toEqual([]);
    expect(autoGroups("предложи два варианта решения", all)).toEqual([]);
    expect(autoGroups("the control flow is wrong", all)).toEqual([]);
    // Only a group the session has.
    expect(autoGroups("открой холст", new Set<ToolGroupName>(["drawing"]))).toEqual([]);
  });

  test("the group's rules render for code, chips and chats", () => {
    for (const ctx of [{ cwd: "/w" }, { cwd: "/w", isChip: true }, { cwd: "", chat: true }]) {
      const doc = renderGroupDoc("canvas", ctx);
      expect(doc.startsWith("# Canvas")).toBe(true);
      expect(doc).not.toContain("{{");
      for (const rule of ["canvas_add_frame", "canvas_layout", "canvas_show", "canvas_read"]) expect(doc).toContain(rule);
    }
  });

  test("a daemon with every tool at once (no groups) has the tools and their rules only when asked for", async () => {
    const { manager, main } = setup({ toolGroups: undefined });
    const s = await manager.create({ cwd: work, prompt: "hi", model: "m", permissionMode: "bypass", inPlace: true });
    await settled(manager, s.id);
    expect(names(main.calls[0]!)).toEqual(expect.arrayContaining([...CANVAS_TOOLS]));
    expect(main.calls[0]!.systemPrompt).toContain("# Canvas");
    const plain = setup({ toolGroups: undefined, canvasTools: false });
    const p = await plain.manager.create({ cwd: work, prompt: "hi", model: "m", permissionMode: "bypass", inPlace: true });
    await settled(plain.manager, p.id);
    expect(names(plain.main.calls[0]!).some((n) => n.startsWith("canvas_"))).toBe(false);
    expect(plain.main.calls[0]!.systemPrompt).not.toContain("# Canvas");
  });
});

describe("sessions", () => {
  test("a chat keeps its canvas in its drawings folder and runs the changes without asking", async () => {
    const { manager, main, events } = setup();
    main.reply(
      { toolCalls: [{ name: "design_write", args: { name: "home", html: "<!doctype html><title>h</title><p>home</p>" } }] },
      { toolCalls: [{ name: "canvas_add_frame", args: { file: "home.html", size: "phone" } }] },
      { toolCalls: [{ name: "canvas_show", args: {} }] },
      { text: ["готово"] },
    );
    const chat = await manager.create({ cwd: "", chat: true, prompt: "нарисуй главный экран и положи на холст", model: "m" });
    expect(await settled(manager, chat.id)).toBe("done");
    expect(manager.get(chat.id)!.toolGroups).toEqual(["drawing", "canvas"]);
    const file = join(root, "home", "designs", chat.id, DEFAULT_CANVAS);
    const d = parseCanvas(JSON.parse(await readFile(file, "utf8")));
    expect(d.nodes).toMatchObject([{ id: "f1", kind: "frame", file: "home.html", ...FRAME_SIZES.phone }]);
    expect(events.some((e) => e.t === "canvasChanged" && e.id === chat.id && e.path === DEFAULT_CANVAS)).toBe(true);
    expect(events.some((e) => e.t === "canvasShow" && e.id === chat.id && e.path === DEFAULT_CANVAS)).toBe(true);
    expect(events.some((e) => e.t === "permissionRequest")).toBe(false);
    // A chat's frame cannot name a file outside its own folder.
    main.reply({ toolCalls: [{ name: "canvas_add_frame", args: { file: join(work, "x.html") } }] }, { text: ["no"] });
    manager.prompt(chat.id, "ещё");
    await settled(manager, chat.id);
    expect(resultTexts(main.calls.at(-1)!).at(-1)).toContain("a frame's file must be an .html file inside the session's folder");
  });

  test("a code session in ask mode asks before a change, not before a read", async () => {
    const { manager, main, events } = setup();
    await gitOk(work, ["init", "-q", "-b", "main"]);
    main.reply({ toolCalls: [{ name: "canvas_read", args: {} }] }, { toolCalls: [{ name: "canvas_add_node", args: { kind: "box", label: "A" } }] }, { text: ["done"] });
    const s = await manager.create({ cwd: work, prompt: "открой холст", model: "m", permissionMode: "ask", inPlace: true });
    for (let i = 0; i < 400 && !events.some((e) => e.t === "permissionRequest"); i++) await Bun.sleep(5);
    const asks = events.filter((e): e is Extract<ServerMessage, { t: "permissionRequest" }> => e.t === "permissionRequest");
    expect(asks.map((e) => e.request.tool)).toEqual(["canvas_add_node"]);
    manager.abort(s.id);
    await settled(manager, s.id);
  });

  test("«нарисуй три варианта»: three frames on the canvas without overlap, then canvas_show", async () => {
    const { manager, main, events } = setup();
    const page = (t: string) => `<!doctype html><html><head><title>${t}</title></head><body><h1>${t}</h1></body></html>`;
    main.reply(
      {
        toolCalls: [
          { name: "write", args: { path: "login-a.html", content: page("A") } },
          { name: "write", args: { path: "login-b.html", content: page("B") } },
          { name: "write", args: { path: "login-c.html", content: page("C") } },
        ],
      },
      {
        toolCalls: [
          { name: "canvas_add_frame", args: { file: "login-a.html", size: "phone", label: "Вариант A" } },
          { name: "canvas_add_frame", args: { file: "login-b.html", size: "phone", label: "Вариант B" } },
          { name: "canvas_add_frame", args: { file: "login-c.html", size: "phone", label: "Вариант C" } },
        ],
      },
      { toolCalls: [{ name: "canvas_show", args: {} }] },
      { text: ["Три варианта на холсте."] },
    );
    const s = await manager.create({ cwd: work, prompt: "нарисуй три варианта экрана входа", model: "m", permissionMode: "bypass", inPlace: true });
    expect(await settled(manager, s.id)).toBe("done");
    // The user's words turned on drawing and the canvas before the first request.
    expect(names(main.calls[0]!)).toEqual(expect.arrayContaining(["design_list", "canvas_add_frame", "canvas_show"]));
    const d = parseCanvas(JSON.parse(await readFile(join(work, DEFAULT_CANVAS), "utf8")));
    expect(d.nodes.map((n) => (n.kind === "frame" ? [n.file, n.label] : []))).toEqual([
      ["login-a.html", "Вариант A"],
      ["login-b.html", "Вариант B"],
      ["login-c.html", "Вариант C"],
    ]);
    expect(noOverlap(d)).toBe(true);
    // Side by side, in the order they were added.
    const xs = d.nodes.map((n) => n.x);
    expect([...xs].sort((a, b) => a - b)).toEqual(xs);
    expect(bounds(d.nodes).h).toBe(FRAME_SIZES.phone.h);
    const shows = events.filter((e) => e.t === "canvasShow");
    expect(shows).toEqual([{ t: "canvasShow", id: s.id, path: DEFAULT_CANVAS }]);
    // The show came after the frames were written.
    const lastWrite = events.findLastIndex((e) => e.t === "canvasChanged");
    expect(lastWrite).toBeLessThan(events.indexOf(shows[0]!));
  });
});
