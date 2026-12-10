// POLISH-222: a chat writes files anywhere on the disk. Its `write` / `edit` of a `.html` file is a tool row, not an HTML
// card: the preview opens only the chat's own drawings. A project session keeps its card.
import { describe, expect, it } from "vitest";
import type { ChatMessage, ToolCallState } from "@code-gremlin/client";
import { historyItems } from "./model";

const reply: ChatMessage = {
  role: "assistant",
  text: "",
  thinking: "",
  toolCalls: [
    { id: "w", name: "write", args: { path: "~/Documents/report.html", content: "<p>hi</p>" } },
    { id: "e", name: "edit", args: { path: "/tmp/page.html", old: "a", new: "b" } },
  ],
  timestamp: 0,
};

const toolCalls: Record<string, ToolCallState> = {
  "1:w": { key: "1:w", id: "w", messageIndex: 1, name: "write", args: reply.role === "assistant" ? reply.toolCalls[0]!.args : {}, status: "done", result: "ok" },
  "1:e": { key: "1:e", id: "e", messageIndex: 1, name: "edit", args: reply.role === "assistant" ? reply.toolCalls[1]!.args : {}, status: "done", result: "ok" },
};

const state = { messages: [{ role: "user", text: "go", timestamp: 0 } as ChatMessage, reply], toolCalls };

describe("a chat's HTML file writes", () => {
  it("are tool rows in a chat", () => {
    const kinds = historyItems(state, { chat: true }).filter((i) => i.key.startsWith("1:")).map((i) => i.kind);
    expect(kinds).toEqual(["tool", "tool"]);
  });

  it("stay HTML cards in a project session", () => {
    const kinds = historyItems(state).filter((i) => i.key.startsWith("1:")).map((i) => i.kind);
    expect(kinds).toEqual(["htmlFile", "htmlFile"]);
  });
});
