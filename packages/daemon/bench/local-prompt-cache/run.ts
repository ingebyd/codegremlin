// Time to first token of later turns on a local server, with and without a pinned slot (CONN-046).
// Two sessions with a long history (files of this repository as tool results, 15k+ tokens each) take
// turns, one after the other or both at once; every turn adds a short exchange at the end, so the start
// of each request is the previous request of the same session. Requests go straight to the server's
// Chat Completions endpoint, the way the daemon sends them; "pinned" adds llama-server's `id_slot`
// (session A slot 0, B slot 1) and `cache_prompt: true`. The daemon itself pins no slot (see the doc).
//
//   bun bench/local-prompt-cache/run.ts --url http://127.0.0.1:1234/v1 --model <id> [--turns 4] [--out f.json]
//
// Results: `docs/research/local-prompt-cache.md`.
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";

type Obj = Record<string, any>;

/** The request body pinned to a slot: llama-server's `id_slot`, with `cache_prompt` (its default) on. */
export function pinned(body: Obj, slot: number): Obj {
  return { ...body, id_slot: slot, cache_prompt: true };
}

export interface TurnResult {
  scenario: string;
  pinned: boolean;
  session: "A" | "B";
  turn: number;
  /** Milliseconds from sending to the first streamed token (reasoning or text). */
  ttftMs: number;
  totalMs: number;
  promptTokens?: number;
  /** Tokens the server says came from its cache (`prompt_tokens_details.cached_tokens`, llama.cpp `timings.cache_n`). */
  cachedTokens?: number;
  error?: string;
}

const SRC = join(import.meta.dir, "../../src");
const SYSTEM_FILES = ["connections.ts"];
const HISTORY: Record<"A" | "B", string[]> = {
  A: ["profiles.ts", "connection-registry.ts", "model-scan.ts"],
  B: ["queue.test.ts", "models.ts", "keystore.ts", "discovery.ts"],
};

const TOOLS = [
  {
    type: "function",
    function: {
      name: "read",
      description: "Read a file of the project.",
      parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
    },
  },
];

/** The files the sessions read, taken once, so every scenario and mode sends the same history. */
export interface Fixture {
  files: Record<string, string>;
  /** SHA-256 of the files (name and text), stored with the results. */
  sha256: string;
}

export async function loadFixture(): Promise<Fixture> {
  const files: Record<string, string> = {};
  const hash = createHash("sha256");
  for (const name of [...SYSTEM_FILES, ...HISTORY.A, ...HISTORY.B]) {
    files[name] = await readFile(join(SRC, name), "utf8");
    hash.update(`${name}\0${files[name]}\0`);
  }
  return { files, sha256: hash.digest("hex") };
}

/** The history of a session before its first measured turn: one read per file. */
export async function baseHistory(session: "A" | "B", fixture?: Fixture): Promise<Obj[]> {
  const { files } = fixture ?? (await loadFixture());
  const system = `You are a coding agent. Answer briefly.\n\nReference:\n${SYSTEM_FILES.map((f) => files[f]).join("\n")}`;
  const messages: Obj[] = [{ role: "system", content: system }, { role: "user", content: `Session ${session}: read the files and wait for questions.` }];
  for (const [i, file] of HISTORY[session].entries()) {
    const id = `call_${session}_${i}`;
    messages.push({ role: "assistant", content: "", tool_calls: [{ id, type: "function", function: { name: "read", arguments: JSON.stringify({ path: file }) } }] });
    messages.push({ role: "tool", tool_call_id: id, content: files[file] });
  }
  messages.push({ role: "assistant", content: "Read. Ready." });
  return messages;
}

/** Sends one turn (`messages` plus a new question) and measures it; the exchange is appended to `messages`. */
async function turn(url: string, model: string, messages: Obj[], label: Omit<TurnResult, "ttftMs" | "totalMs">, slot: number | undefined): Promise<TurnResult> {
  messages.push({ role: "user", content: `Question ${label.turn} of session ${label.session}: name one function you saw. One word.` });
  let body: Obj = { model, messages, tools: TOOLS, stream: true, stream_options: { include_usage: true }, max_tokens: 8, temperature: 0 };
  if (slot !== undefined) body = pinned(body, slot);
  const started = performance.now();
  let ttft: number | undefined;
  let usage: Obj | undefined;
  /** A `[DONE]` or a `finish_reason` came: the reply ended as the server meant it to. */
  let finished = false;
  let timings: Obj | undefined;
  try {
    const res = await fetch(`${url}/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
    const decoder = new TextDecoder();
    let buf = "";
    for await (const chunk of res.body) {
      buf += decoder.decode(chunk, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line.startsWith("data:")) continue;
        const data = line.slice(5).trim();
        if (data === "[DONE]") {
          finished = true;
          continue;
        }
        const ev = JSON.parse(data) as Obj;
        // An error inside a 200 stream fails the turn.
        if (ev.error) throw new Error(`stream error: ${JSON.stringify(ev.error).slice(0, 300)}`);
        const delta = ev.choices?.[0]?.delta;
        if (ttft === undefined && delta && (delta.content || delta.reasoning_content || delta.reasoning || delta.tool_calls)) ttft = performance.now() - started;
        if (ev.choices?.[0]?.finish_reason) finished = true;
        if (ev.usage) usage = ev.usage;
        if (ev.timings) timings = ev.timings;
      }
    }
  } catch (err) {
    messages.pop();
    return { ...label, ttftMs: NaN, totalMs: performance.now() - started, error: err instanceof Error ? err.message : String(err) };
  }
  const totalMs = performance.now() - started;
  // A stream that ended without a token measured nothing: a failed sample, and the history stays as it was.
  if (ttft === undefined) {
    messages.pop();
    return { ...label, ttftMs: NaN, totalMs, error: "no token in the stream" };
  }
  // Cut off before its end (a dropped connection, a proxy): not a sample either.
  if (!finished) {
    messages.pop();
    return { ...label, ttftMs: NaN, totalMs, error: "stream ended before the reply did" };
  }
  // The reply the next turn carries: fixed, so the start of the next request is this one plus it.
  messages.push({ role: "assistant", content: `Answer ${label.turn}.` });
  const result: TurnResult = { ...label, ttftMs: ttft, totalMs };
  if (typeof usage?.prompt_tokens === "number") result.promptTokens = usage.prompt_tokens;
  const cached = usage?.prompt_tokens_details?.cached_tokens ?? timings?.cache_n;
  if (typeof cached === "number") result.cachedTokens = cached;
  return result;
}

export async function runScenario(
  url: string,
  model: string,
  scenario: "alternating" | "parallel",
  pinned: boolean,
  turns: number,
  opts: { quiet?: boolean; fixture?: Fixture } = {},
): Promise<TurnResult[]> {
  const quiet = opts.quiet ?? false;
  const fixture = opts.fixture ?? (await loadFixture());
  const sessions = { A: await baseHistory("A", fixture), B: await baseHistory("B", fixture) };
  // A mark unique to the run and the session at the very start, so no earlier request's cache (the
  // other session's included) helps: turn 0 of each session is cold, later turns are the measured ones.
  const run = `${scenario}-${pinned ? "pinned" : "free"}-${Date.now()}`;
  for (const s of ["A", "B"] as const) sessions[s][0] = { ...sessions[s][0], content: `[${run}-${s}]\n${sessions[s][0].content}` };
  const slotOf = (s: "A" | "B") => (pinned ? (s === "A" ? 0 : 1) : undefined);
  const out: TurnResult[] = [];
  for (let t = 0; t <= turns; t++) {
    if (scenario === "alternating") {
      for (const s of ["A", "B"] as const) {
        const r = await turn(url, model, sessions[s], { scenario, pinned, session: s, turn: t }, slotOf(s));
        out.push(r);
        if (!quiet) log(r);
      }
    } else {
      const rs = await Promise.all((["A", "B"] as const).map((s) => turn(url, model, sessions[s], { scenario, pinned, session: s, turn: t }, slotOf(s))));
      for (const r of rs) {
        out.push(r);
        if (!quiet) log(r);
      }
    }
  }
  return out;
}

function log(r: TurnResult): void {
  const cached = r.cachedTokens === undefined ? "" : ` cached=${r.cachedTokens}`;
  console.log(`${r.scenario} ${r.pinned ? "pinned" : "free  "} ${r.session}${r.turn} ttft=${Math.round(r.ttftMs)}ms total=${Math.round(r.totalMs)}ms prompt=${r.promptTokens ?? "?"}${cached}${r.error ? ` ERROR ${r.error}` : ""}`);
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      url: { type: "string", default: "http://127.0.0.1:1234/v1" },
      model: { type: "string" },
      turns: { type: "string", default: "4" },
      out: { type: "string" },
      scenarios: { type: "string", default: "alternating,parallel" },
      modes: { type: "string", default: "free,pinned" },
    },
  });
  if (!values.model) throw new Error("--model is required");
  const turns = Number(values.turns);
  if (!Number.isInteger(turns) || turns < 0) throw new Error(`--turns must be a whole number from 0, not "${values.turns}"`);
  const scenarios = values.scenarios!.split(",");
  const modes = values.modes!.split(",");
  for (const x of scenarios) if (x !== "alternating" && x !== "parallel") throw new Error(`unknown scenario "${x}" (alternating, parallel)`);
  for (const x of modes) if (x !== "free" && x !== "pinned") throw new Error(`unknown mode "${x}" (free, pinned)`);
  const fixture = await loadFixture();
  console.log(`fixture sha256 ${fixture.sha256}`);
  const results: TurnResult[] = [];
  for (const scenario of scenarios as ("alternating" | "parallel")[]) {
    for (const mode of modes) results.push(...(await runScenario(values.url!, values.model, scenario, mode === "pinned", turns, { fixture })));
  }
  if (values.out) await writeFile(values.out, JSON.stringify({ model: values.model, url: values.url, fixtureSha256: fixture.sha256, results }, null, 2));
}
