import { describe, expect, it } from "vitest";
import { isCompleteJson, parseStreamingJson, previewToolArguments } from "../src/utils/json-parse.js";

type Args = Record<string, unknown>;

function streamed(json: string, step: number) {
	const block = { arguments: {} as Args };
	let parses = 0;
	for (let end = step; end < json.length + step; end += step) {
		const before = block.arguments;
		block.arguments = previewToolArguments(block, json.slice(0, end));
		if (block.arguments !== before) parses++;
	}
	return { block, parses };
}

describe("previewToolArguments", () => {
	it("a short call is up to date on every delta", () => {
		const json = JSON.stringify({ path: "a.ts", content: "hello" });
		const block = { arguments: {} as Args };
		for (let end = 1; end <= json.length; end++) {
			block.arguments = previewToolArguments(block, json.slice(0, end));
			expect(block.arguments).toEqual(parseStreamingJson(json.slice(0, end)));
		}
	});

	it("a long call is parsed few times, and its preview is a recent prefix", () => {
		const content = 'const a = "b";\n'.repeat(20_000);
		const json = JSON.stringify({ path: "a.ts", content });
		const { block, parses } = streamed(json, 40);
		// 51 deltas up to 2048 characters, then a parse per 20% of growth.
		expect(parses).toBeLessThan(100);
		expect(block.arguments.path).toBe("a.ts");
		const shown = block.arguments.content as string;
		expect(content.startsWith(shown)).toBe(true);
		expect(shown.length).toBeGreaterThan(content.length * 0.8);
	});

	it("calls do not share their state", () => {
		const long = { arguments: {} as Args };
		previewToolArguments(long, JSON.stringify({ a: "x".repeat(10_000) }));
		const other = { arguments: {} as Args };
		expect(previewToolArguments(other, JSON.stringify({ b: "y".repeat(5000) }))).toEqual({ b: "y".repeat(5000) });
	});
});

describe("isCompleteJson", () => {
	it("tells a whole value from a prefix", () => {
		expect(isCompleteJson('{"a":"b"}')).toBe(true);
		expect(isCompleteJson('{"a":"raw\nnewline"}')).toBe(true);
		for (const cut of [undefined, "", "{", '{"a":"b', '{"a":"b"']) expect(isCompleteJson(cut)).toBe(false);
	});
});
