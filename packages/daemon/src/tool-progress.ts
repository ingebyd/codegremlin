// A tool call the model is still writing (POLISH-175). A large call (`design_write` with a whole page, `write` of a big
// file) streams its arguments for a minute or more; without a sign the chat looks frozen. The session manager feeds
// the stream events of a reply here and forwards what comes out as `toolCallProgress`: the call's start at once, then
// how much of its arguments is written, at most once per `intervalMs`, and its end. The arguments themselves stay here.
import type { AssistantMessage, AssistantMessageEvent } from "@mariozechner/pi-ai";
import type { ToolCallProgress } from "./protocol.ts";

/** Default spacing of progress updates of one call: about four a second. */
export const TOOL_PROGRESS_INTERVAL_MS = 250;

interface Current {
  index: number;
  name: string;
  bytes: number;
  path?: string;
  /** When the last update went out. */
  sentAt: number;
  /** A trailing update waits for the interval to pass. */
  timer?: ReturnType<typeof setTimeout>;
}

const encoder = new TextEncoder();

/** UTF-8 bytes of a piece of argument JSON. */
function byteLength(text: string): number {
  let ascii = true;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) > 0x7f) {
      ascii = false;
      break;
    }
  }
  return ascii ? text.length : encoder.encode(text).length;
}

/**
 * The argument that names a call's file, for the tools known to take one (codex round 2): another tool's `path` or
 * `file` (an MCP tool's, say) may hold anything, so it is never sent.
 */
const PATH_ARGS: Readonly<Record<string, string>> = {
  write: "path",
  edit: "path",
  read: "path",
  design_show: "path",
  design_write: "name",
  design_edit: "file",
  design_insert: "file",
  design_remove: "file",
  // The canvas tools (CNV-171): a frame's page.
  canvas_add_frame: "file",
  canvas_update: "file",
};

/** Drawing tools that name a file as `design_write` does in a chat: `card` is `card.html` (`drawing/edit.ts`). */
const DRAWING_EDITS = new Set(["design_edit", "design_insert", "design_remove"]);

/**
 * The file the call names, from its arguments as parsed so far: the argument `PATH_ARGS` gives for the tool, with
 * `.html` where the tool adds it (always for `design_write`, in a `chat` for the other drawing edits). While the
 * stream is open a string value may still be cut short, so it counts only once a later argument has begun; when the
 * call is `complete`, always.
 */
export function pathOf(name: string, args: unknown, complete: boolean, chat = false): string | undefined {
  const key = Object.hasOwn(PATH_ARGS, name) ? PATH_ARGS[name] : undefined;
  if (!key || !args || typeof args !== "object" || Array.isArray(args)) return undefined;
  const record = args as Record<string, unknown>;
  const value = record[key];
  if (typeof value !== "string" || value.trim() === "") return undefined;
  const keys = Object.keys(record);
  if (!complete && keys.indexOf(key) === keys.length - 1) return undefined;
  const path = value.trim();
  const bare = !/\.[^.\s]+$/u.test(path);
  if (name === "design_write" && bare) return `${path}.html`;
  if (chat && DRAWING_EDITS.has(name) && bare && !/[/\\]/.test(path)) return `${path}.html`;
  return path;
}

/** The tool call at `index` of a partial reply, if it is one. */
function callAt(partial: AssistantMessage, index: number): { name: string; arguments: unknown } | undefined {
  const block = partial.content?.[index];
  return block && block.type === "toolCall" ? { name: typeof block.name === "string" ? block.name : "", arguments: block.arguments } : undefined;
}

/**
 * Turns the stream events of one session's replies into throttled `toolCallProgress` updates. A reply may write
 * several calls and their events may interleave (pi-ai README, "Streaming events"): each call is kept by its
 * `contentIndex`, with an interval of its own.
 */
export class ToolProgressTracker {
  private readonly calls = new Map<number, Current>();

  constructor(
    private readonly send: (progress: ToolCallProgress) => void,
    private readonly intervalMs: number = TOOL_PROGRESS_INTERVAL_MS,
    private readonly now: () => number = Date.now,
    /** The session is a chat: drawing edits name their files as `design_write` does. */
    private readonly chat: () => boolean = () => false,
  ) {}

  /** One stream event of a reply. */
  event(e: AssistantMessageEvent): void {
    switch (e.type) {
      case "toolcall_start": {
        this.drop(e.contentIndex);
        const call = callAt(e.partial, e.contentIndex);
        const name = call?.name ?? "";
        const path = pathOf(name, call?.arguments, false, this.chat());
        const c: Current = { index: e.contentIndex, name, bytes: 0, ...(path ? { path } : {}), sentAt: this.now() };
        this.calls.set(e.contentIndex, c);
        this.flush(c, false);
        return;
      }
      case "toolcall_delta": {
        const c = this.calls.get(e.contentIndex);
        if (!c) return;
        c.bytes += byteLength(e.delta);
        const call = callAt(e.partial, e.contentIndex);
        if (call?.name) c.name = call.name;
        c.path ??= pathOf(c.name, call?.arguments, false, this.chat());
        this.schedule(c);
        return;
      }
      case "toolcall_end": {
        const c = this.calls.get(e.contentIndex);
        if (!c) return;
        if (e.toolCall.name) c.name = e.toolCall.name;
        const path = pathOf(c.name, e.toolCall.arguments, true, this.chat());
        if (path) c.path = path;
        this.flush(c, true);
        this.drop(e.contentIndex);
        return;
      }
      case "done":
      case "error":
        this.reset();
        return;
    }
  }

  /** Forgets the calls being written without a word: the reply ended, was stopped or the session went away. */
  reset(): void {
    for (const index of [...this.calls.keys()]) this.drop(index);
  }

  private drop(index: number): void {
    const c = this.calls.get(index);
    if (c?.timer !== undefined) clearTimeout(c.timer);
    this.calls.delete(index);
  }

  /** Sends now when the interval since the call's last update has passed, else once it has. */
  private schedule(c: Current): void {
    const wait = c.sentAt + this.intervalMs - this.now();
    if (wait <= 0) {
      this.flush(c, false);
      return;
    }
    if (c.timer !== undefined) return;
    c.timer = setTimeout(() => {
      c.timer = undefined;
      if (this.calls.get(c.index) === c) this.flush(c, false);
    }, wait);
  }

  private flush(c: Current, done: boolean): void {
    if (c.timer !== undefined) {
      clearTimeout(c.timer);
      c.timer = undefined;
    }
    c.sentAt = this.now();
    this.send({ index: c.index, name: c.name, bytes: c.bytes, ...(c.path ? { path: c.path } : {}), ...(done ? { done: true } : {}) });
  }
}
