import { BedrockRuntimeClient } from "@aws-sdk/client-bedrock-runtime";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getModel } from "../src/models.js";
import { streamAnthropic } from "../src/providers/anthropic.js";
import { streamBedrock } from "../src/providers/amazon-bedrock.js";
import type { AssistantMessage, Context, Model } from "../src/types.js";
import { AssistantMessageEventStream } from "../src/utils/event-stream.js";
import { previewToolArguments } from "../src/utils/json-parse.js";
import { closeOpenToolCalls, settleToolCallBuffers } from "../src/utils/open-tool-calls.js";

// Code Gremlin: a tool call whose end event never came. Its streamed arguments are a preview that lags behind, so
// the end of the reply parses them in full or fails.

const content = "x".repeat(10_000);
const FULL = JSON.stringify({ path: "a.ts", content });
const pieces = (json: string) => json.match(/.{1,100}/gs) ?? [];
const context: Context = { messages: [{ role: "user", content: "hi", timestamp: 0 }] };

async function anthropic(json: string, stopReason: string): Promise<AssistantMessage> {
	const events = [
		{ type: "message_start", message: { id: "m", usage: { input_tokens: 1, output_tokens: 1 } } },
		{ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "c", name: "write", input: {} } },
		...pieces(json).map((partial_json) => ({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json } })),
		{ type: "message_delta", delta: { stop_reason: stopReason }, usage: { output_tokens: 5 } },
		{ type: "message_stop" },
	];
	const body = events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
	vi.stubGlobal("fetch", async () => new Response(body, { headers: { "content-type": "text/event-stream" } }));
	return streamAnthropic(getModel("anthropic", "claude-haiku-4-5"), context, { apiKey: "test", maxRetries: 0 }).result();
}

async function bedrock(json: string, stopReason?: string): Promise<AssistantMessage> {
	vi.spyOn(BedrockRuntimeClient.prototype, "send").mockImplementation((async () => ({
		$metadata: {},
		stream: (async function* () {
			yield { messageStart: { role: "assistant" } };
			yield { contentBlockStart: { contentBlockIndex: 0, start: { toolUse: { toolUseId: "c", name: "write" } } } };
			for (const input of pieces(json)) yield { contentBlockDelta: { contentBlockIndex: 0, delta: { toolUse: { input } } } };
			if (stopReason) yield { messageStop: { stopReason } };
		})(),
	})) as never);
	const model = getModel("amazon-bedrock", "global.anthropic.claude-opus-4-6-v1") as Model<"bedrock-converse-stream">;
	return streamBedrock(model, context, { region: "us-east-1" }).result();
}

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

for (const [name, run] of [["anthropic", anthropic], ["bedrock", bedrock]] as const) {
	describe(`${name}: a tool call without its end event`, () => {
		it("whole arguments arrive in full", async () => {
			const message = await run(FULL, "tool_use");
			expect(message.stopReason).toBe("toolUse");
			expect(message.content[0]).toMatchObject({ arguments: { path: "a.ts", content } });
			expect(message.content[0]).not.toHaveProperty("partialJson");
		});

		it("cut arguments fail the reply", async () => {
			expect((await run(FULL.slice(0, -50), "tool_use")).stopReason).toBe("error");
		});

		it("cut at the limit it ends as length; a call without parameters stays", async () => {
			expect((await run(FULL.slice(0, -50), "max_tokens")).stopReason).toBe("length");
			expect(await run("", "tool_use")).toMatchObject({ stopReason: "toolUse", content: [{ arguments: {} }] });
		});
	});
}

it("bedrock: a stream that ends without messageStop fails", async () => {
	expect((await bedrock(FULL)).errorMessage).toContain("before messageStop");
});

describe("a reply with a lagging preview", () => {
	const text = `{"path":"a.ts","content":"${"x".repeat(5000)}`;
	const make = (stopReason: string) => {
		const block = { type: "toolCall", id: "c", name: "write", arguments: {} as Record<string, unknown>, partialJson: text };
		block.arguments = previewToolArguments(block, text.slice(0, 4500));
		block.arguments = previewToolArguments(block, text);
		expect((block.arguments.content as string).length).toBeLessThan(5000);
		return { content: [block], stopReason } as unknown as AssistantMessage;
	};

	it("a failed or stopped one keeps all that arrived", () => {
		const output = make("aborted");
		settleToolCallBuffers(output);
		expect(output.content[0]).toEqual({ type: "toolCall", id: "c", name: "write", arguments: { path: "a.ts", content: "x".repeat(5000) } });
	});

	it("one cut at the limit is not announced as finished", () => {
		const output = make("length");
		const stream = new AssistantMessageEventStream();
		const push = vi.spyOn(stream, "push");
		closeOpenToolCalls(output, stream);
		expect(push).not.toHaveBeenCalled();
		expect(output.content[0]).toMatchObject({ arguments: { content: "x".repeat(5000) } });
	});
});
