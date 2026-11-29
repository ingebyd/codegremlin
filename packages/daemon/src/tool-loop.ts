// Loop guard (MCP-056): the model calling the same tool with the same arguments over and over (MCP-053
// saw one session repeat `mcp_search` more than 260 times). Identical calls in a row are counted per
// session, for every tool: from the `LOOP_BLOCK_AT`-th on the call does not run and the model reads a hint;
// at the `LOOP_STOP_AT`-th the turn stops (the reply fails with `tool_loop`). Any other call, or a user
// message, starts the count again.

/** Identical calls in a row from which a call does not run (the model gets `loopHintText`). */
export const LOOP_BLOCK_AT = 3;
/** Identical calls in a row at which the turn stops (`tool_loop`). */
export const LOOP_STOP_AT = 5;

/** What to do with a call: run it, refuse it with a hint, or refuse it and stop the turn. */
export type LoopVerdict = { action: "run" } | { action: "block"; count: number } | { action: "stop"; count: number };

/** JSON with object keys sorted: two argument objects that differ only in key order are the same call. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value)) ?? "null";
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (!value || typeof value !== "object") return value;
  // No prototype: a key `__proto__` stays a key of its own.
  const out: Record<string, unknown> = Object.create(null);
  for (const k of Object.keys(value).sort()) out[k] = sortKeys((value as Record<string, unknown>)[k]);
  return out;
}

/** Counts identical calls in a row of one session. */
export class ToolLoopGuard {
  private last: string | undefined;
  private count = 0;

  constructor(
    private readonly blockAt = LOOP_BLOCK_AT,
    private readonly stopAt = LOOP_STOP_AT,
  ) {}

  /** A user message (or a new run): the next call counts from one. */
  reset(): void {
    this.last = undefined;
    this.count = 0;
  }

  /** Counts the call `name(args)` and says what to do with it. */
  check(name: string, args: unknown): LoopVerdict {
    let key: string;
    try {
      key = `${name}\0${canonicalJson(args ?? {})}`;
    } catch {
      // Arguments too deep to compare (the stack ran out): a call of its own, pi's checks deal with it.
      this.reset();
      return { action: "run" };
    }
    if (key === this.last) this.count++;
    else {
      this.last = key;
      this.count = 1;
    }
    if (this.count >= this.stopAt) return { action: "stop", count: this.count };
    if (this.count >= this.blockAt) return { action: "block", count: this.count };
    return { action: "run" };
  }
}

/** Names of the tools whose repeats get a hint of their own (`loopHintText`). */
const MCP_SEARCH = "mcp_search";
const MCP_DESCRIBE = "mcp_describe";
const SCRIPT = "script";
const READ = "read";

/**
 * What the model reads for a refused repeat. Model-facing, so English. The next step depends on the tool
 * (POLISH-068: qwen kept searching after the generic hint): a search that found the tool gives way to a call
 * of it from `script`, one that found none to another search (other words, one server, more matches); a
 * read gives way to another range or another file; a describe (MCP-110: small models described the same tool
 * over and over) to a call of the tool, with `calls`, the ready calls of the described tools (`callLines`);
 * other tools get the generic hint.
 */
export function loopHintText(tool: string, count: number, calls?: string): string {
  const head = `Not run: this is call ${count} in a row of ${tool} with the same arguments, and its result is already above.`;
  if (tool === MCP_DESCRIBE && calls) {
    return `${head} The description is already above; do not describe the tool again, call it now. ${calls}`;
  }
  if (tool === MCP_SEARCH) {
    return (
      `${head} The same search finds the same tools; do not run it again. ` +
      `If the result lists the tool you need, call it from the ${SCRIPT} tool, as \`await mcp.<server>.<tool>(args)\` in its code, ` +
      `with the name as the search result shows it; if you have not read that tool's arguments yet, call ${MCP_DESCRIBE} with its name first, then ${SCRIPT}. ` +
      "If the result lists no tool that fits, the search shows only its best matches: search with other words, " +
      "only one server's tools (server), or more matches (limit); say that no MCP tool does this only when those searches do not find one either."
    );
  }
  if (tool === READ) {
    return (
      `${head} Reading it again gives the same text. If you need other lines, read another range (other offset and limit); ` +
      "if you need other code, read another file. Otherwise use the text you have and take the next step."
    );
  }
  return `${head} Repeating it gives nothing new. Use the result you have and take a different step (another tool, other arguments, or answer the user).`;
}

/** What the model reads for the call that stopped the turn. */
export function loopStopText(tool: string, count: number): string {
  return `Not run: ${tool} was called ${count} times in a row with the same arguments, so the turn was stopped.`;
}
