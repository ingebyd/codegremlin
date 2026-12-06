// Scripted stand-in for the LLM: a pi `streamFn` that never touches the network.
import type { StreamFn } from "@mariozechner/pi-agent-core";
import { createAssistantMessageEventStream, parseStreamingJson, type AssistantMessage, type Context } from "@mariozechner/pi-ai";

export interface FakeReply {
  /** Text chunks, each streamed as one `text_delta`. */
  text?: string[];
  /** Thinking chunks, streamed before the text. */
  thinking?: string[];
  /** Tool calls after the text; the reply then stops with `toolUse`. */
  toolCalls?: {
    name: string;
    args: Record<string, unknown>;
    /**
     * The arguments' JSON as the model writes it (POLISH-175): each piece one `toolcall_delta`, `chunkDelayMs` apart,
     * the partial call's `arguments` parsed from what came so far. Absent: the call comes whole.
     */
    chunks?: string[];
    /** The call stalls after this many `chunks` until the run is aborted. */
    hangAfter?: number;
  }[];
  /** Tool call ids as some servers send them: all "" (default: `call-<n>-<i>`). */
  blankIds?: boolean;
  /** Tool call ids in order, e.g. one id repeated (wins over `blankIds`). */
  ids?: string[];
  /** Ends the reply with an LLM error instead of `done`. */
  error?: string;
  /** The reply stalls before the text until this resolves (or the run is aborted). */
  gate?: Promise<void>;
  /** The reply stalls until the run is aborted. */
  hang?: boolean;
  /** Ends the reply with `done` at `length` (a server that cut the request to its window). */
  length?: boolean;
  /** Token counts the reply reports (prompt cache included); default all zero. */
  usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; totalTokens?: number };
  /** Milliseconds after `start` before the first output (POLISH-083: time to the first token). */
  delayMs?: number;
  /** Milliseconds before each text chunk after the first (POLISH-083: generation time). */
  chunkDelayMs?: number;
}

export interface FakeLlm {
  streamFn: StreamFn;
  /** Queue the next replies, consumed in request order. An empty queue answers "ok". */
  reply(...replies: FakeReply[]): void;
  /** Contexts of every LLM call, in order. */
  calls: Context[];
  /** Resolves when the n-th call (1-based) has started. */
  waitForCall(n: number): Promise<void>;
}

export function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

export function createFakeLlm(): FakeLlm {
  const replies: FakeReply[] = [];
  const calls: Context[] = [];
  const waiters: { n: number; resolve: () => void }[] = [];

  const streamFn: StreamFn = (model, context, options) => {
    // The tools as they were for this call: the daemon changes the run's array between requests (MCP-110).
    calls.push({ ...context, messages: context.messages.slice(), ...(context.tools ? { tools: context.tools.slice() } : {}) });
    for (const w of waiters.filter((w) => w.n <= calls.length)) {
      waiters.splice(waiters.indexOf(w), 1);
      w.resolve();
    }
    const script = replies.shift() ?? { text: ["ok"] };
    const signal = options?.signal;
    const stream = createAssistantMessageEventStream();
    const partial: AssistantMessage = {
      role: "assistant",
      content: [],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop",
      timestamp: Date.now(),
    };
    if (script.usage) Object.assign(partial.usage, script.usage);
    const snap = (): AssistantMessage => ({ ...partial, content: partial.content.map((c) => ({ ...c })) });
    const aborted = (): boolean => {
      if (!signal?.aborted) return false;
      partial.stopReason = "aborted";
      partial.errorMessage = "Request was aborted";
      stream.push({ type: "error", reason: "aborted", error: snap() });
      stream.end();
      return true;
    };
    const untilAbort = (p?: Promise<void>): Promise<void> =>
      new Promise((resolve) => {
        if (signal?.aborted) return resolve();
        signal?.addEventListener("abort", () => resolve(), { once: true });
        p?.then(resolve);
      });

    void (async () => {
      await Promise.resolve();
      if (aborted()) return;
      stream.push({ type: "start", partial: snap() });
      if (script.delayMs) await new Promise((r) => setTimeout(r, script.delayMs));
      if (aborted()) return;
      if (script.thinking?.length) {
        const idx = partial.content.push({ type: "thinking", thinking: "" }) - 1;
        stream.push({ type: "thinking_start", contentIndex: idx, partial: snap() });
        for (const chunk of script.thinking) {
          await Promise.resolve();
          if (aborted()) return;
          (partial.content[idx] as { thinking: string }).thinking += chunk;
          stream.push({ type: "thinking_delta", contentIndex: idx, delta: chunk, partial: snap() });
        }
        const thinking = (partial.content[idx] as { thinking: string }).thinking;
        stream.push({ type: "thinking_end", contentIndex: idx, content: thinking, partial: snap() });
      }
      if (script.hang) await untilAbort();
      else if (script.gate) await untilAbort(script.gate);
      if (aborted()) return;
      if (script.error) {
        partial.stopReason = "error";
        partial.errorMessage = script.error;
        stream.push({ type: "error", reason: "error", error: snap() });
        stream.end();
        return;
      }
      const chunks = script.text ?? [];
      if (chunks.length) {
        const idx = partial.content.push({ type: "text", text: "" }) - 1;
        stream.push({ type: "text_start", contentIndex: idx, partial: snap() });
        for (const [n, chunk] of chunks.entries()) {
          if (n > 0 && script.chunkDelayMs) await new Promise((r) => setTimeout(r, script.chunkDelayMs));
          await Promise.resolve();
          if (aborted()) return;
          (partial.content[idx] as { text: string }).text += chunk;
          stream.push({ type: "text_delta", contentIndex: idx, delta: chunk, partial: snap() });
        }
        const text = (partial.content[idx] as { text: string }).text;
        stream.push({ type: "text_end", contentIndex: idx, content: text, partial: snap() });
      }
      for (const [i, call] of (script.toolCalls ?? []).entries()) {
        const toolCall = { type: "toolCall" as const, id: script.ids?.[i] ?? (script.blankIds ? "" : `call-${calls.length}-${i}`), name: call.name, arguments: call.args };
        if (call.chunks) {
          const idx = partial.content.push({ ...toolCall, arguments: {} }) - 1;
          stream.push({ type: "toolcall_start", contentIndex: idx, partial: snap() });
          let json = "";
          for (const [n, chunk] of call.chunks.entries()) {
            if (n === call.hangAfter) await untilAbort();
            if (n > 0 && script.chunkDelayMs) await new Promise((r) => setTimeout(r, script.chunkDelayMs));
            await Promise.resolve();
            if (aborted()) return;
            json += chunk;
            (partial.content[idx] as { arguments: Record<string, unknown> }).arguments = parseStreamingJson(json);
            stream.push({ type: "toolcall_delta", contentIndex: idx, delta: chunk, partial: snap() });
          }
          if (call.hangAfter === call.chunks.length) await untilAbort();
          if (aborted()) return;
          partial.content[idx] = toolCall;
          stream.push({ type: "toolcall_end", contentIndex: idx, toolCall, partial: snap() });
          continue;
        }
        const idx = partial.content.push(toolCall) - 1;
        stream.push({ type: "toolcall_start", contentIndex: idx, partial: snap() });
        stream.push({ type: "toolcall_end", contentIndex: idx, toolCall, partial: snap() });
      }
      if (script.toolCalls?.length) partial.stopReason = "toolUse";
      if (script.length) partial.stopReason = "length";
      const final = snap();
      stream.push({ type: "done", reason: script.length ? "length" : script.toolCalls?.length ? "toolUse" : "stop", message: final });
      stream.end();
    })();
    return stream;
  };

  return {
    streamFn,
    calls,
    reply: (...r) => void replies.push(...r),
    waitForCall: (n) =>
      n <= calls.length ? Promise.resolve() : new Promise<void>((resolve) => waiters.push({ n, resolve })),
  };
}
