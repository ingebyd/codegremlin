// Code Gremlin (POLISH-085): a reply of another model has several unsigned text blocks once its thinking turns into
// text; each becomes its own Responses message item, and their fallback ids must not repeat.
import { describe, expect, it } from "vitest";
import { getModel } from "../src/models.js";
import { convertResponsesMessages } from "../src/providers/openai-responses-shared.js";
import type { AssistantMessage, Context, Usage } from "../src/types.js";

const usage: Usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

describe("OpenAI Responses unsigned text blocks of another model", () => {
	it("gives each its own message id", () => {
		const model = getModel("openai", "gpt-5");
		const assistant: AssistantMessage = {
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "Plan A.", thinkingSignature: "SIG" },
				{ type: "text", text: "One." },
			],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			usage,
			stopReason: "stop",
			timestamp: Date.now() - 2000,
		};
		const context: Context = {
			messages: [{ role: "user", content: "Hi.", timestamp: Date.now() - 3000 }, assistant, { role: "user", content: "Next.", timestamp: Date.now() }],
		};
		const input = convertResponsesMessages(model, context, new Set(["openai"]));
		const ids = input.filter((item) => item.type === "message" && "id" in item && item.id).map((item) => (item as { id: string }).id);
		expect(ids).toHaveLength(2);
		expect(new Set(ids).size).toBe(2);
		expect(ids[0]).toMatch(/^msg_/);
		expect(ids[1]).toMatch(/^msg_/);
	});
});
