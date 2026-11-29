// Does the server use the reasoning that went back (CONN-041)? A request can carry it and the
// server's chat template still drop it. This replays the last generation request of recorded runs
// twice, as sent and with the reasoning taken out, without streaming and with a tiny output limit,
// and compares the prompt tokens the server reports: more tokens with reasoning means the model saw it.
//
//   bun bench/conversation-format/probe.ts <transcript.json>... [--url http://127.0.0.1:1234/v1]
//
// Only `chat` and `responses` runs are probed: there reasoning goes back in its own field. In
// `messages+thinking` it goes back as plain text (no signature), which the model sees by definition.
import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { parseArgs } from "node:util";
import { ENDPOINTS, generationExchanges, type Format } from "./analyze.ts";
import type { Exchange } from "./proxy.ts";

type Obj = Record<string, any>;

/** Output limit of a replay: enough for every format's minimum. */
export const PROBE_MAX_TOKENS = 16;

/** The request without the reasoning of earlier turns; `null` when it carries none. */
export function stripReasoning(format: Format, body: Obj): Obj | null {
  let changed = false;
  if (format === "chat") {
    const messages = (body.messages as Obj[]).map((m) => {
      if (m.role !== "assistant") return m;
      const copy = { ...m };
      for (const field of ["reasoning_content", "reasoning", "reasoning_text"]) {
        if (field in copy) {
          delete copy[field];
          changed = true;
        }
      }
      return copy;
    });
    return changed ? { ...body, messages } : null;
  }
  if (format === "responses") {
    const input = (body.input as Obj[]).filter((item) => item.type !== "reasoning");
    return input.length !== (body.input as Obj[]).length ? { ...body, input } : null;
  }
  const messages = (body.messages as Obj[]).map((m) => {
    if (m.role !== "assistant" || !Array.isArray(m.content)) return m;
    const content = (m.content as Obj[]).filter((c) => c.type !== "thinking" && c.type !== "redacted_thinking");
    if (content.length !== m.content.length) changed = true;
    return { ...m, content };
  });
  return changed ? { ...body, messages } : null;
}

/** The same request without streaming and with a tiny output limit. */
export function replayBody(format: Format, body: Obj): Obj {
  const out: Obj = { ...body, stream: false };
  delete out.stream_options;
  if (format === "chat") out.max_tokens = PROBE_MAX_TOKENS;
  else if (format === "responses") out.max_output_tokens = PROBE_MAX_TOKENS;
  else out.max_tokens = PROBE_MAX_TOKENS;
  return out;
}

/** Prompt tokens a non-streamed response reports. */
export function promptTokensOf(format: Format, response: Obj): number | undefined {
  if (format === "chat") return response.usage?.prompt_tokens;
  return response.usage?.input_tokens;
}

export interface ProbeResult {
  file: string;
  /** Format or variant of the run; `unknown` when the transcript could not be read. */
  format: string;
  /** Prompt tokens with the reasoning, and without it. */
  withReasoning?: number;
  withoutReasoning?: number;
  note?: string;
}

async function send(url: string, format: Format, body: Obj, apiKey?: string): Promise<number | undefined> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;
  if (format === "messages") headers["anthropic-version"] = "2023-06-01";
  const res = await fetch(`${url}${ENDPOINTS[format]}`, { method: "POST", headers, body: JSON.stringify(replayBody(format, body)) });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return promptTokensOf(format, (await res.json()) as Obj);
}

export async function probeTranscript(file: string, url: string, apiKey?: string): Promise<ProbeResult> {
  const t = JSON.parse(await readFile(file, "utf8")) as { metrics: { format: string }; exchanges: Exchange[] };
  const variant = t.metrics.format;
  const format = variant as Format;
  const result: ProbeResult = { file: basename(file), format: variant };
  if (variant !== "chat" && variant !== "responses") return { ...result, note: `${variant}: not probed` };
  const last = generationExchanges(t.exchanges, format).at(-1);
  if (!last || typeof last.request !== "object" || last.request === null) return { ...result, note: "no request" };
  const stripped = stripReasoning(format, last.request as Obj);
  if (!stripped) return { ...result, note: "the last request carries no reasoning" };
  try {
    result.withReasoning = await send(url, format, last.request as Obj, apiKey);
    result.withoutReasoning = await send(url, format, stripped, apiKey);
  } catch (err) {
    result.note = String(err);
  }
  return result;
}

if (import.meta.main) {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { url: { type: "string", default: "http://127.0.0.1:1234/v1" } },
  });
  const url = values.url!.replace(/\/+$/, "");
  for (const file of positionals) {
    const r = await probeTranscript(file, url, process.env.LM_API_TOKEN || undefined).catch(
      (err: unknown): ProbeResult => ({ file: basename(file), format: "unknown", note: String(err) }),
    );
    console.log(JSON.stringify(r));
  }
}
