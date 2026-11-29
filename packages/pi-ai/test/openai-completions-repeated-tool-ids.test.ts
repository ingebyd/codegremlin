import { beforeEach, describe, expect, it, vi } from "vitest";
import { transformMessages } from "../src/providers/transform-messages.js";
import { complete } from "../src/stream.js";
import type { AssistantMessage, Message, Model } from "../src/types.js";

// Code Gremlin (POLISH-069): some OpenAI-compatible servers repeat one non-empty id for every tool call of a
// reply. Calls at different stream indices stay apart; a later delta of one call (its id, no index) still
// joins it.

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

const chunk = (toolCalls: unknown[]) => ({ id: "c", model: "qwen", choices: [{ index: 0, delta: { tool_calls: toolCalls } }] });
const end = { id: "c", model: "qwen", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] };
const call = (index: number, id: string, path: string) => ({ index, id, type: "function", function: { name: "read", arguments: JSON.stringify({ path }) } });

async function run() {
	return complete(localModel(), { messages: [{ role: "user", content: "hi", timestamp: Date.now() }] }, { apiKey: "test" });
}

describe("openai-completions repeated tool call ids", () => {
	beforeEach(() => {
		mockState.chunks = [];
	});

	it.each([2, 3])("%i calls with the same id at different indices stay %i calls", async (n) => {
		mockState.chunks = [...Array.from({ length: n }, (_, i) => chunk([call(i, "dup", `f${i}.txt`)])), end];
		const message = await run();
		const calls = message.content.filter((c) => c.type === "toolCall");
		expect(calls.map((c) => (c.type === "toolCall" ? [c.id, c.arguments] : []))).toEqual(Array.from({ length: n }, (_, i) => ["dup", { path: `f${i}.txt` }]));
	});

	it("blank ids at different indices stay apart", async () => {
		mockState.chunks = [chunk([call(0, "", "a")]), chunk([call(1, "", "b")]), end];
		const calls = (await run()).content.filter((c) => c.type === "toolCall");
		expect(calls.map((c) => (c.type === "toolCall" ? c.arguments : {}))).toEqual([{ path: "a" }, { path: "b" }]);
	});

	it("a later delta with the call's id and no index joins the call", async () => {
		mockState.chunks = [
			chunk([{ index: 0, id: "x", type: "function", function: { name: "read", arguments: '{"path":' } }]),
			chunk([{ id: "x", function: { arguments: '"a.txt"}' } }]),
			end,
		];
		const calls = (await run()).content.filter((c) => c.type === "toolCall");
		expect(calls).toHaveLength(1);
		expect(calls[0]).toMatchObject({ id: "x", arguments: { path: "a.txt" } });
	});

	it("a delta without an index for an id several calls share fails the reply (POLISH-070)", async () => {
		mockState.chunks = [
			chunk([{ index: 0, id: "dup", type: "function", function: { name: "read", arguments: '{"path":' } }]),
			chunk([{ index: 1, id: "dup", type: "function", function: { name: "read", arguments: '{"path":"b.txt"}' } }]),
			// The rest of the first call, or of the second? No index says.
			chunk([{ id: "dup", function: { arguments: '"a.txt"}' } }]),
			end,
		];
		const message = await run();
		expect(message.stopReason).toBe("error");
		expect(message.errorMessage).toContain("several calls share");
	});

	it("an id two calls get only in later indexed deltas is shared too (POLISH-070, codex round 2)", async () => {
		mockState.chunks = [
			chunk([{ index: 0, type: "function", function: { name: "read", arguments: '{"path":' } }]),
			chunk([{ index: 1, type: "function", function: { name: "read", arguments: '{"path":"b.txt"}' } }]),
			chunk([{ index: 0, id: "late", function: { arguments: "" } }]),
			chunk([{ index: 1, id: "late", function: { arguments: "" } }]),
			chunk([{ id: "late", function: { arguments: '"a.txt"}' } }]),
			end,
		];
		const message = await run();
		expect(message.stopReason).toBe("error");
		expect(message.errorMessage).toContain("several calls share");
	});
});

describe("transformMessages with calls sharing an id (POLISH-070, codex round 2)", () => {
	const assistant = (ids: string[]): AssistantMessage => ({
		role: "assistant",
		content: ids.map((id, i) => ({ type: "toolCall", id, name: "read", arguments: { path: `f${i}` } })),
		api: "openai-completions",
		provider: "lmstudio",
		model: "qwen",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "toolUse",
		timestamp: 0,
	});
	const result = (id: string, text: string): Message => ({ role: "toolResult", toolCallId: id, toolName: "read", content: [{ type: "text", text }], isError: false, timestamp: 0 });

	it("two calls with one id and one result on disk: the second still gets a synthetic result", () => {
		const out = transformMessages([{ role: "user", content: "hi", timestamp: 0 }, assistant(["dup", "dup"]), result("dup", "first")], localModel());
		const results = out.filter((m) => m.role === "toolResult");
		expect(results).toHaveLength(2);
		expect(results.map((m) => (m.role === "toolResult" ? [m.toolCallId, m.isError] : []))).toEqual([
			["dup", false],
			["dup", true],
		]);
	});

	it("two calls with one id and both results: nothing is added", () => {
		const out = transformMessages([{ role: "user", content: "hi", timestamp: 0 }, assistant(["dup", "dup"]), result("dup", "a"), result("dup", "b")], localModel());
		expect(out.filter((m) => m.role === "toolResult")).toHaveLength(2);
	});
});
