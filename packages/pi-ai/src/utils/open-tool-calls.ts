import type { AssistantMessage, ToolCall } from "../types.js";
import type { AssistantMessageEventStream } from "./event-stream.js";
import { isCompleteJson, parseStreamingJson } from "./json-parse.js";

export const CUT_TOOL_CALL_ERROR = "Stream ended in the middle of a tool call";

/**
 * Code Gremlin: closes the tool calls whose end event never came, once the stream is over. While a call streams, its
 * `arguments` are a preview that lags behind the text (`previewToolArguments`), so they must not reach a tool. Whole
 * arguments are parsed in full. Incomplete ones fail the reply, except one cut by the output token limit: the agent
 * loop does not run its calls, and no `toolcall_end` says it is finished. No arguments at all are a call without parameters if the server said `toolUse`.
 */
export function closeOpenToolCalls(output: AssistantMessage, stream: AssistantMessageEventStream): void {
	for (const [contentIndex, content] of output.content.entries()) {
		if (content.type !== "toolCall") continue;
		const block = content as ToolCall & { partialJson?: string; index?: number };
		const json = block.partialJson;
		if (json === undefined) continue;
		const whole = isCompleteJson(json) || (json === "" && output.stopReason === "toolUse");
		if (!whole && output.stopReason !== "length") throw new Error(CUT_TOOL_CALL_ERROR);
		if (json !== "") block.arguments = parseStreamingJson(json);
		delete block.partialJson;
		delete block.index;
		if (whole) stream.push({ type: "toolcall_end", contentIndex, toolCall: block, partial: output });
	}
}

/**
 * Code Gremlin: before a failed or stopped reply is saved, its streamed tool calls get all the arguments that arrived
 * (the preview lags behind), and the scratch buffers go.
 */
export function settleToolCallBuffers(output: AssistantMessage): void {
	for (const content of output.content) {
		const block = content as { arguments?: ToolCall["arguments"]; partialJson?: string; partialArgs?: string };
		const json = block.partialJson || block.partialArgs;
		if (content.type === "toolCall" && json) block.arguments = parseStreamingJson(json);
		delete block.partialJson;
		delete block.partialArgs;
	}
}
