// The transcript format clients get (`toChatMessage`), MCP-055: images of tool results within their bounds,
// the server and tool of MCP calls and results, and the results of a script's calls read back from disk.
import { describe, expect, test } from "bun:test";
import type { AgentMessage } from "@mariozechner/pi-agent-core";
import { MAX_RESULT_IMAGE_BASE64, MAX_RESULT_IMAGES, MAX_RESULT_IMAGES_BASE64, MAX_SNAPSHOT_IMAGES_BASE64 } from "./protocol.ts";
import { capSnapshotImages, resultImages, toChatMessage } from "./sessions.ts";

const b64 = (n: number) => "A".repeat(n);
const image = (data: string, mimeType = "image/png") => ({ type: "image", data, mimeType });

describe("images of a tool result", () => {
  test("raster images within the bounds keep their data; others are named by type and size", () => {
    expect(resultImages([{ type: "text" }, image("iVBO"), image("R0lG", "image/GIF")])).toEqual([
      { mimeType: "image/png", data: "iVBO", bytes: 3 },
      { mimeType: "image/gif", data: "R0lG", bytes: 3 },
    ]);
    // An SVG (scripts, external links) and anything not base64 are never sent as data.
    expect(resultImages([image("PHN2Zz4=", "image/svg+xml"), image("not base64!"), image("")])).toEqual([
      { mimeType: "image/svg+xml", bytes: 6 },
      { mimeType: "image/png", bytes: 8 },
      { mimeType: "image/png", bytes: 0 },
    ]);
    // A type that is not a short `type/subtype` is not passed on (it would grow every message and snapshot).
    expect(resultImages([image("iVBO", "x".repeat(5000)), image("iVBO", "image/png; evil")])).toEqual([
      { mimeType: "", bytes: 3 },
      { mimeType: "", bytes: 3 },
    ]);
  });

  test("one image over its size, and those past the total, keep only their size; past the count none is listed", () => {
    const big = b64(MAX_RESULT_IMAGE_BASE64 + 4);
    const fits = b64(MAX_RESULT_IMAGE_BASE64);
    const out = resultImages([image(big), image(fits), image(fits), image(b64(8)), image(b64(8))]);
    expect(out).toHaveLength(MAX_RESULT_IMAGES);
    expect(out[0]).toEqual({ mimeType: "image/png", bytes: (big.length * 3) / 4 });
    expect(out[1]!.data).toBe(fits);
    expect(out[2]!.data).toBe(fits);
    // The total is used up by two full-size images.
    expect(2 * fits.length).toBe(MAX_RESULT_IMAGES_BASE64);
    expect(out[3]).toEqual({ mimeType: "image/png", bytes: 6 });
  });
});

describe("toChatMessage", () => {
  test("an MCP result names its server and tool from its details; images go along; other tools get neither", () => {
    const mcp = toChatMessage({
      role: "toolResult",
      toolCallId: "c1",
      toolName: "mcp__storage___upload",
      content: [{ type: "text", text: "ok" }, image("iVBO")],
      details: { server: "storage_", tool: "upload", bytes: 2, truncated: false },
      isError: false,
      timestamp: 1,
    } as AgentMessage);
    expect(mcp).toMatchObject({ mcp: { server: "storage_", tool: "upload" }, images: [{ mimeType: "image/png", data: "iVBO" }], text: "ok" });
    const read = toChatMessage({ role: "toolResult", toolCallId: "c2", toolName: "read", content: [{ type: "text", text: "x" }], details: { server: "s", tool: "t" }, isError: false, timestamp: 1 } as AgentMessage);
    expect(read).not.toHaveProperty("mcp");
    expect(read).not.toHaveProperty("images");
  });

  test("a reply's MCP calls get their server and tool from the daemon's mark; a broken mark is dropped", () => {
    const msg = {
      role: "assistant",
      content: [
        { type: "toolCall", id: "a", name: "mcp__storage___upload", arguments: {} },
        { type: "toolCall", id: "b", name: "read", arguments: { path: "x" } },
        { type: "toolCall", id: "c", name: "mcp__x__y", arguments: {} },
      ],
      mcp: { a: { server: "storage_", tool: "upload" }, c: { server: 1 } },
      api: "openai-completions",
      provider: "x",
      model: "m",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "toolUse",
      timestamp: 1,
    } as unknown as AgentMessage;
    const out = toChatMessage(msg);
    expect(out?.role === "assistant" && out.toolCalls).toEqual([
      { id: "a", name: "mcp__storage___upload", args: {}, mcp: { server: "storage_", tool: "upload" } },
      { id: "b", name: "read", args: { path: "x" } },
      { id: "c", name: "mcp__x__y", args: {} },
    ]);
  });

  test("a script's calls keep their results from disk, field by field", () => {
    const out = toChatMessage({
      role: "toolResult",
      toolCallId: "p",
      toolName: "script",
      content: [{ type: "text", text: "1" }],
      details: {
        calls: [
          { id: "p.1", name: "read", args: "{}", ok: true, result: "abc", resultBytes: 9000 },
          { id: "p.2", name: "read", args: "{}", ok: true, result: 5, resultBytes: "x" },
        ],
      },
      isError: false,
      timestamp: 1,
    } as AgentMessage);
    expect(out?.role === "toolResult" && out.calls).toEqual([
      { id: "p.1", name: "read", args: "{}", ok: true, result: "abc", resultBytes: 9000 },
      { id: "p.2", name: "read", args: "{}", ok: true },
    ]);
  });
});

describe("a transcript sent whole", () => {
  test("keeps image data within its budget, the newest results first; the rest keep type and size", () => {
    const r = (id: string, ...data: string[]) =>
      ({ role: "toolResult", toolCallId: id, toolName: "t", text: "", isError: false, timestamp: 1, images: data.map((d) => ({ mimeType: "image/png", data: d, bytes: 1 })) }) as const;
    const msgs = [r("old", "aaaa"), { role: "user", text: "x", timestamp: 1 } as const, r("mid", "bbbb", "cc"), r("new", "dddd")];
    const out = capSnapshotImages(msgs as never, 10);
    const data = out.map((m) => (m.role === "toolResult" ? m.images!.map((x) => x.data ?? null) : null));
    expect(data).toEqual([[null], null, ["bbbb", "cc"], ["dddd"]]);
    expect(out[0]).toMatchObject({ images: [{ mimeType: "image/png", bytes: 1 }] });
    // The input is not changed.
    expect((msgs[0] as ReturnType<typeof r>).images[0]!.data).toBe("aaaa");
    expect(capSnapshotImages(msgs as never, MAX_SNAPSHOT_IMAGES_BASE64)).toEqual(msgs as never);
  });
});
