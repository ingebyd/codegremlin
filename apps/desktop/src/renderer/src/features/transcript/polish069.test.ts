// POLISH-069: transcript small things. Calls with the same id in one reply (some servers give all of them ""
// or repeat one) keep a row and a result each; the permission card replaces the call that is executing.
import { describe, expect, it } from "vitest";
import { toolCallKeys, type ChatMessage, type ToolCallState } from "@code-gremlin/client";
import { toolCallView, transcriptItems, withPermission, type TranscriptItem } from "./model";

const reply = (ids: readonly string[]): ChatMessage => ({
  role: "assistant",
  text: "",
  thinking: "",
  toolCalls: ids.map((id, n) => ({ id, name: "bash", args: { command: `echo ${n}` } })),
  timestamp: 0,
});

describe("calls with the same id in one reply", () => {
  it.each([
    ["two blank ids", ["", ""]],
    ["three blank ids", ["", "", ""]],
    ["a repeated id", ["dup", "dup", "dup"]],
  ] as const)("%s: one row each with its own output", (_name, ids) => {
    const keys = toolCallKeys(1, ids.map((id) => ({ id })));
    expect(new Set(keys).size).toBe(ids.length);
    const toolCalls: Record<string, ToolCallState> = {};
    keys.forEach((key, n) => {
      toolCalls[key] = { key, id: ids[n]!, messageIndex: 1, name: "bash", args: { command: `echo ${n}` }, status: "done", result: `out ${n}` };
    });
    const items = transcriptItems({ messages: [{ role: "user", text: "go", timestamp: 0 }, reply(ids)], streaming: null, toolCalls });
    const rows = items.filter((i) => i.kind === "tool");
    expect(rows.map((i) => i.key)).toEqual(keys);
    expect(rows.map((i) => (i.kind === "tool" ? i.call.output : ""))).toEqual(ids.map((_, n) => `out ${n}`));
  });

  it("the permission card takes the place of the first running call with its id in the latest reply", () => {
    const tool = (key: string, status: "running" | "done"): TranscriptItem => ({ kind: "tool", key, call: toolCallView({ name: "bash", args: { command: "ls" }, status }) });
    const request = { id: "r1", toolCallId: "", tool: "bash", args: { command: "ls" }, dangerous: false, reasons: [], project: "/p", at: 0 };
    // The first call is done, the second waits for the answer, the third has not started.
    const items = [tool("1:", "done"), tool("3:", "done"), tool("3.1:", "running"), tool("3.2:", "running")];
    expect(withPermission(items, { status: "waiting", permissionRequest: request }).map((i) => i.key)).toEqual(["1:", "3:", "3.2:", "permission-r1"]);
    // An older reply's unanswered call with the same id is not taken.
    const older = [tool("1:", "running"), tool("3:", "running"), tool("3.1:", "running")];
    expect(withPermission(older, { status: "waiting", permissionRequest: request }).map((i) => i.key)).toEqual(["1:", "3.1:", "permission-r1"]);
  });
});
