// POLISH-175: while the model writes a large tool call, the daemon tells clients which call it is and how much of its
// arguments is written, at most about four times a second, with the file path once the arguments name it whole.
import { describe, expect, test } from "bun:test";
import type { AssistantMessage, AssistantMessageEvent } from "@mariozechner/pi-ai";
import { parseStreamingJson } from "@mariozechner/pi-ai";
import { localModel } from "./models.ts";
import type { ServerMessage, SessionStatus, ToolCallProgress } from "./protocol.ts";
import { SessionManager } from "./sessions.ts";
import { createFakeLlm } from "./testing/fake-llm.ts";
import { pathOf, ToolProgressTracker } from "./tool-progress.ts";

function partialWith(name: string, json: string): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text: "On it." }, { type: "toolCall", id: "c1", name, arguments: parseStreamingJson(json) }],
    api: "openai-completions",
    provider: "local",
    model: "m",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "stop",
    timestamp: 0,
  };
}

/** A tracker on a clock the test moves by hand. */
function tracked(intervalMs = 250) {
  let now = 1000;
  const sent: ToolCallProgress[] = [];
  const tracker = new ToolProgressTracker((p) => sent.push(p), intervalMs, () => now);
  let json = "";
  const start = (name: string) => {
    json = "";
    tracker.event({ type: "toolcall_start", contentIndex: 1, partial: partialWith(name, "") });
  };
  const delta = (name: string, piece: string) => {
    json += piece;
    tracker.event({ type: "toolcall_delta", contentIndex: 1, delta: piece, partial: partialWith(name, json) });
  };
  const end = (name: string, args: Record<string, unknown>) =>
    tracker.event({ type: "toolcall_end", contentIndex: 1, toolCall: { type: "toolCall", id: "c1", name, arguments: args }, partial: partialWith(name, json) });
  return { tracker, sent, start, delta, end, tick: (ms: number) => (now += ms) };
}

describe("tool call progress: pure helpers", () => {
  test("the path: the known file argument of a known tool, a design_write's `name` with `.html`; once a later argument has begun", () => {
    expect(pathOf("write", { path: "src/a.ts", content: "x" }, false)).toBe("src/a.ts");
    // The value may still be cut short while it is the last argument so far.
    expect(pathOf("write", { path: "src/a" }, false)).toBeUndefined();
    expect(pathOf("write", { path: "src/a.ts" }, true)).toBe("src/a.ts");
    expect(pathOf("design_edit", { file: "card.html", selector: "p" }, false)).toBe("card.html");
    expect(pathOf("design_write", { name: "diagram", html: "<" }, false)).toBe("diagram.html");
    expect(pathOf("design_write", { name: "page.html", html: "" }, false)).toBe("page.html");
    // A design_write names its file by `name` only; other tools' `name` is no path.
    expect(pathOf("start_task", { name: "x", prompt: "y" }, false)).toBeUndefined();
    expect(pathOf("bash", { command: "ls" }, true)).toBeUndefined();
    expect(pathOf("write", { path: "", content: "x" }, false)).toBeUndefined();
    // Codex round 2: an unknown tool's `path` or `file` (an MCP tool's) may hold anything: never sent.
    expect(pathOf("mcp__docs__save", { file: "a whole document body", title: "t" }, true)).toBeUndefined();
    expect(pathOf("mcp__fs__write", { path: "x.txt", content: "y" }, true)).toBeUndefined();
    expect(pathOf("toString", { path: "x" }, true)).toBeUndefined();
    // A chat names drawings as `design_write` does: `card` is `card.html`; a code session keeps the path as written.
    expect(pathOf("design_edit", { file: "card", selector: "p" }, false, true)).toBe("card.html");
    expect(pathOf("design_remove", { file: "card", selector: "p" }, false, false)).toBe("card");
    expect(pathOf("design_insert", { file: "web/card", selector: "p" }, false, true)).toBe("web/card");
    // The canvas tools (CNV-171) name a frame's page by `file`, kept as written (no `.html` added, in a chat too).
    expect(pathOf("canvas_add_frame", { file: "screens/login.html", size: "phone" }, false)).toBe("screens/login.html");
    expect(pathOf("canvas_add_frame", { file: "screens/log" }, false)).toBeUndefined();
    expect(pathOf("canvas_update", { id: "n1", file: "home.html" }, true, true)).toBe("home.html");
    expect(pathOf("canvas_add_node", { label: "x", file: "y" }, true)).toBeUndefined();
    expect(pathOf("write", null, true)).toBeUndefined();
    expect(pathOf("write", ["a"], true)).toBeUndefined();
  });

  test("start at once, then at most one update per interval with the latest size, a trailing one, the end", async () => {
    const { sent, start, delta, end, tick } = tracked(40);
    start("design_write");
    expect(sent).toEqual([{ index: 1, name: "design_write", bytes: 0 }]);
    delta("design_write", '{"name":"diag');
    delta("design_write", 'ram","html":"');
    // Within the interval: nothing yet.
    expect(sent).toHaveLength(1);
    tick(40);
    delta("design_write", "<p>héllo</p>");
    // The interval passed: one update with all that came, the path whole now that `html` has begun.
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual({ index: 1, name: "design_write", bytes: 13 + 13 + 13, path: "diagram.html" });
    delta("design_write", "<p>more</p>");
    expect(sent).toHaveLength(2);
    // No more pieces: the trailing update still brings the last size once the interval is over (a real timer).
    await Bun.sleep(80);
    expect(sent).toHaveLength(3);
    expect(sent[2]!.bytes).toBe(39 + 11);
    end("design_write", { name: "diagram", html: "<p>héllo</p><p>more</p>" });
    expect(sent[3]).toEqual({ index: 1, name: "design_write", bytes: 50, path: "diagram.html", done: true });
    // Nothing after the end.
    await Bun.sleep(80);
    expect(sent).toHaveLength(4);
  });

  test("a reset (the reply stopped) drops the pending update; events of another block are ignored", async () => {
    const { tracker, sent, start, delta, tick } = tracked(30);
    start("write");
    tick(5);
    delta("write", '{"path":"a.txt","content":"');
    tracker.event({ type: "toolcall_delta", contentIndex: 7, delta: "zzz", partial: partialWith("write", "") });
    tracker.reset();
    await Bun.sleep(60);
    expect(sent).toEqual([{ index: 1, name: "write", bytes: 0 }]);
    // An error event of the stream resets too.
    start("write");
    delta("write", "x");
    tracker.event({ type: "error", reason: "aborted", error: partialWith("write", "x") });
    await Bun.sleep(60);
    expect(sent).toHaveLength(2);
  });
});

test("interleaved calls (codex round 1): each kept by its place, with its own size and its own end", () => {
  let now = 0;
  const sent: ToolCallProgress[] = [];
  const tracker = new ToolProgressTracker((p) => sent.push(p), 100, () => now);
  const two = (a: string, b: string): AssistantMessage => {
    const m = partialWith("write", a);
    m.content[2] = { type: "toolCall", id: "c2", name: "read", arguments: parseStreamingJson(b) };
    return m;
  };
  tracker.event({ type: "toolcall_start", contentIndex: 1, partial: two("", "") });
  tracker.event({ type: "toolcall_start", contentIndex: 2, partial: two("", "") });
  now += 100;
  tracker.event({ type: "toolcall_delta", contentIndex: 1, delta: '{"path":"big.html",', partial: two('{"path":"big.html",', "") });
  tracker.event({ type: "toolcall_delta", contentIndex: 2, delta: '{"path":"a.ts"}', partial: two('{"path":"big.html",', '{"path":"a.ts"}') });
  tracker.event({ type: "toolcall_end", contentIndex: 2, toolCall: { type: "toolCall", id: "c2", name: "read", arguments: { path: "a.ts" } }, partial: two("", "") });
  now += 100;
  tracker.event({ type: "toolcall_delta", contentIndex: 1, delta: '"content":"xx', partial: two('{"path":"big.html","content":"xx', "") });
  tracker.event({ type: "toolcall_end", contentIndex: 1, toolCall: { type: "toolCall", id: "c1", name: "write", arguments: { path: "big.html", content: "xx" } }, partial: two("", "") });
  tracker.reset();
  expect(sent).toEqual([
    { index: 1, name: "write", bytes: 0 },
    { index: 2, name: "read", bytes: 0 },
    { index: 1, name: "write", bytes: 19 },
    { index: 2, name: "read", bytes: 15 },
    { index: 2, name: "read", bytes: 15, path: "a.ts", done: true },
    { index: 1, name: "write", bytes: 32, path: "big.html" },
    { index: 1, name: "write", bytes: 32, path: "big.html", done: true },
  ]);
});

describe("tool call progress: the session manager", () => {
  function setup(intervalMs: number) {
    const llm = createFakeLlm();
    const manager = new SessionManager({
      streamFn: llm.streamFn,
      modelFactory: (id) => localModel(id, 4096, "http://llm.test/v1"),
      toolProgressIntervalMs: intervalMs,
    });
    const events: { at: number; e: ServerMessage }[] = [];
    manager.subscribe((e) => events.push({ at: Date.now(), e }));
    const waitStatus = (id: string, status: SessionStatus): Promise<void> =>
      new Promise((resolve) => {
        if (manager.get(id)?.status === status) return resolve();
        const off = manager.subscribe((m) => {
          if (m.t === "session" && m.session.id === id && m.session.status === status) {
            off();
            resolve();
          }
        });
      });
    const progress = () => events.filter((x) => x.e.t === "toolCallProgress") as { at: number; e: Extract<ServerMessage, { t: "toolCallProgress" }> }[];
    return { llm, manager, events, waitStatus, progress };
  }

  test("a streamed design_write: start, throttled growth with the path, the end before the assistant message", async () => {
    const { llm, manager, events, waitStatus, progress } = setup(100);
    const html = "<!doctype html><p>" + "x".repeat(400) + "</p>";
    const json = JSON.stringify({ name: "diagram", html });
    // 40 pieces 10 ms apart: about 400 ms of writing.
    const chunks: string[] = [];
    for (let i = 0; i < 40; i++) chunks.push(json.slice(Math.floor((i * json.length) / 40), Math.floor(((i + 1) * json.length) / 40)));
    llm.reply({ chunkDelayMs: 10, toolCalls: [{ name: "design_write", args: { name: "diagram", html }, chunks }] }, { text: ["Drawn."] });
    const { id } = await manager.create({ inPlace: true, cwd: "/tmp/project", prompt: "draw", model: "m" });
    await waitStatus(id, "done");

    const p = progress();
    expect(p[0]!.e).toEqual({ t: "toolCallProgress", id, index: 0, name: "design_write", bytes: 0 });
    const last = p.at(-1)!.e;
    expect(last).toEqual({ t: "toolCallProgress", id, index: 0, name: "design_write", bytes: json.length, path: "diagram.html", done: true });
    // Throttled: far fewer updates than pieces, and the ones in between at least the interval apart (no fixed upper
    // count: a loaded machine writes the pieces slower, codex round 2).
    const between = p.slice(1, -1);
    expect(between.length).toBeGreaterThanOrEqual(2);
    expect(between.length).toBeLessThan(chunks.length / 2);
    for (let i = 1; i < between.length; i++) expect(between[i]!.at - between[i - 1]!.at).toBeGreaterThanOrEqual(90);
    // The size only grows; the path comes once the `html` argument has begun.
    for (let i = 1; i < p.length; i++) expect(p[i]!.e.bytes).toBeGreaterThanOrEqual(p[i - 1]!.e.bytes);
    expect(between.some((x) => x.e.path === "diagram.html")).toBe(true);
    // The end comes before the assistant message that carries the call.
    const endAt = events.findIndex((x) => x.e.t === "toolCallProgress" && x.e.done);
    const messageAt = events.findIndex((x) => x.e.t === "message" && x.e.message.role === "assistant");
    expect(endAt).toBeGreaterThanOrEqual(0);
    expect(messageAt).toBeGreaterThan(endAt);
  });

  test("a call that comes whole: just its start and its end", async () => {
    const { llm, manager, waitStatus, progress } = setup(100);
    llm.reply({ toolCalls: [{ name: "write", args: { path: "notes.md", content: "hi" } }] }, { text: ["Done."] });
    const { id } = await manager.create({ inPlace: true, cwd: "/tmp/project", prompt: "write", model: "m" });
    await waitStatus(id, "done");
    expect(progress().map((x) => x.e)).toEqual([
      { t: "toolCallProgress", id, index: 0, name: "write", bytes: 0, path: "notes.md" },
      { t: "toolCallProgress", id, index: 0, name: "write", bytes: 0, path: "notes.md", done: true },
    ]);
  });

  test("a stop while the call is written: no end, and no update after the stopped reply", async () => {
    const { llm, manager, events, waitStatus, progress } = setup(50);
    const chunks = ['{"path":"big.html",', '"content":"', "<p>", "aaaa", "bbbb"];
    llm.reply({ chunkDelayMs: 5, toolCalls: [{ name: "write", args: { path: "big.html", content: "" }, chunks, hangAfter: 4 }] });
    const { id } = await manager.create({ inPlace: true, cwd: "/tmp/project", prompt: "write", model: "m" });
    // Wait until the call has started and grown.
    for (let i = 0; i < 200 && progress().length < 1; i++) await Bun.sleep(5);
    await Bun.sleep(30);
    manager.abort(id);
    await waitStatus(id, "stopped");
    const stoppedAt = events.findIndex((x) => x.e.t === "message" && x.e.message.role === "assistant");
    expect(stoppedAt).toBeGreaterThanOrEqual(0);
    // Time for a pending trailing update to fire, if one were left.
    await Bun.sleep(120);
    const p = progress();
    expect(p.length).toBeGreaterThanOrEqual(1);
    expect(p.some((x) => x.e.done)).toBe(false);
    expect(events.slice(stoppedAt).some((x) => x.e.t === "toolCallProgress")).toBe(false);
  });

  test("a deleted session sends no more progress", async () => {
    const { llm, manager, events, progress } = setup(20);
    const chunks = ['{"path":"a.txt",', '"content":"', "aaaa", "bbbb"];
    llm.reply({ toolCalls: [{ name: "write", args: { path: "a.txt", content: "" }, chunks, hangAfter: 3 }] });
    const { id } = await manager.create({ inPlace: true, cwd: "/tmp/project", prompt: "write", model: "m" });
    for (let i = 0; i < 200 && progress().length < 1; i++) await Bun.sleep(5);
    await manager.delete(id);
    const deletedAt = events.length;
    await Bun.sleep(60);
    expect(events.slice(deletedAt).some((x) => x.e.t === "toolCallProgress")).toBe(false);
  });
});
