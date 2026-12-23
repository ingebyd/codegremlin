import type { ResponseStreamEvent } from "openai/resources/responses/responses.js";
import { describe, expect, it, vi } from "vitest";
import { processResponsesStream } from "../src/providers/openai-responses-shared.js";
import { complete } from "../src/stream.js";
import type { AssistantMessage, Model } from "../src/types.js";
import { AssistantMessageEventStream } from "../src/utils/event-stream.js";

// Code Gremlin: a tool call cut in the middle of its arguments, by a dropped connection or by the output token
// limit, must not look like a finished one: its partial arguments still parse (half a file for `write`).

const mockState = vi.hoisted(() => ({
	chunks: [] as unknown[],
}));

vi.mock("openai", () => {
	class FakeOpenAI {
		chat = {
			completions: {
				create: () => {
					const chunks = mockState.chunks;
					const stream = {
						async *[Symbol.asyncIterator]() {
							for (const chunk of chunks) yield chunk;
						},
					};
					const promise = Promise.resolve(stream) as Promise<typeof stream> & {
						withResponse: () => Promise<{
							data: typeof stream;
							response: { status: number; headers: Headers };
						}>;
					};
					promise.withResponse = async () => ({
						data: stream,
						response: { status: 200, headers: new Headers() },
					});
					return promise;
				},
			},
		};
	}
	return { default: FakeOpenAI };
});

function localModel(): Model<"openai-completions"> {
	return {
		id: "qwen",
		name: "qwen",
		api: "openai-completions",
		provider: "lmstudio",
		baseUrl: "http://127.0.0.1:1234/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 8192,
	};
}

const CUT = '{"path":"a.ts","content":"line 1\\nlin';
const WHOLE = '{"path":"a.ts","content":"line 1"}';

describe("openai-completions: a stream without finish_reason", () => {
	const run = (args: string, finish?: string) => {
		const choice = (delta: object, finish_reason: string | null) => ({ id: "c", model: "qwen", choices: [{ index: 0, delta, finish_reason }] });
		mockState.chunks = [
			choice({ tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "write", arguments: args } }] }, null),
			...(finish ? [choice({}, finish)] : []),
		];
		return complete(localModel(), { messages: [{ role: "user", content: "hi", timestamp: 0 }] }, { apiKey: "test" });
	};

	it("fails when a tool call is incomplete", async () => {
		const message = await run(CUT);
		expect(message.stopReason).toBe("error");
		expect(message.errorMessage).toContain("without finish_reason");
		expect(JSON.stringify(message)).not.toContain("partialArgs");
	});

	it("keeps a complete call: some servers never send finish_reason", async () => {
		const message = await run(WHOLE);
		expect(message.stopReason).toBe("stop");
		expect(message.content[0]).toMatchObject({ type: "toolCall", arguments: { path: "a.ts", content: "line 1" } });
	});

	it("a call cut at the limit ends as length", async () => {
		expect((await run(CUT, "length")).stopReason).toBe("length");
	});
});

describe("openai-responses: a tool call still open at the end", () => {
	async function run(args: string, ...last: object[]) {
		const model = { ...localModel(), api: "openai-responses" } as unknown as Model<"openai-responses">;
		const output: AssistantMessage = {
			role: "assistant",
			content: [],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			stopReason: "stop",
			timestamp: 0,
		};
		async function* events(): AsyncIterable<ResponseStreamEvent> {
			yield { type: "response.output_item.added", item: { type: "function_call", id: "fc", call_id: "c1", name: "write", arguments: "" } } as unknown as ResponseStreamEvent;
			yield { type: "response.function_call_arguments.delta", delta: args } as ResponseStreamEvent;
			for (const event of last) yield event as ResponseStreamEvent;
		}
		await processResponsesStream(events(), output, new AssistantMessageEventStream(), model);
		return output;
	}

	it("fails after a dropped connection", async () => {
		await expect(run(CUT)).rejects.toThrow("in the middle of a tool call");
	});

	it("response.incomplete ends the reply as length, with its usage and without the scratch buffer", async () => {
		const output = await run(CUT, {
			type: "response.incomplete",
			response: { id: "r", status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, usage: { input_tokens: 5, output_tokens: 7, total_tokens: 12 } },
		});
		expect(output.stopReason).toBe("length");
		expect(output.usage.output).toBe(7);
		expect(JSON.stringify(output)).not.toContain("partialJson");
	});

	const itemDone = (args: string, status?: string) => ({
		type: "response.output_item.done",
		item: { type: "function_call", id: "fc", call_id: "c1", name: "write", arguments: args, status },
	});

	it("fails after a dropped connection though the cut call was closed", async () => {
		await expect(run(CUT, itemDone(CUT))).rejects.toThrow("in the middle of a tool call");
		await expect(run(WHOLE, itemDone(WHOLE, "incomplete"))).rejects.toThrow("in the middle of a tool call");
	});

	it("keeps a complete closed call without response.completed", async () => {
		expect((await run(WHOLE, itemDone(WHOLE))).content[0]).toMatchObject({ arguments: { content: "line 1" } });
	});

	it("response.incomplete without a status is length too", async () => {
		expect((await run(CUT, itemDone(CUT), { type: "response.incomplete", response: {} })).stopReason).toBe("length");
	});

	it("the content filter is an error, not the length limit", async () => {
		const last = { type: "response.incomplete", response: { status: "incomplete", incomplete_details: { reason: "content_filter" } } };
		await expect(run(CUT, last)).rejects.toThrow("content_filter");
	});
});
