// `web_search` through the user's SearXNG (WEB-135): `GET <url>/search?q=...&format=json`. SearXNG answers JSON only
// when `json` is in `search.formats` of its `settings.yml`; otherwise it answers 403, which gets its own error with the
// hint. The address is the user's own (settings), so it is the one target the SSRF rules leave alone.
import { DaemonError } from "../errors.ts";
import type { WebSearchHit } from "../protocol.ts";
import { stripInvisible } from "./html.ts";

export const SEARCH_TIMEOUT_MS = 15_000;
/** Most bytes of a SearXNG answer read. */
const MAX_ANSWER_BYTES = 4 * 1024 * 1024;
export const DEFAULT_RESULTS = 5;
export const MAX_RESULTS = 8;
export const TITLE_CHARS = 150;
export const SNIPPET_CHARS = 300;
const MAX_QUERY = 400;
/** Longest result URL kept, characters. */
export const MAX_URL = 2048;

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text);

/** Text of a SearXNG field: no tags, entities of the usual kind decoded, no invisible characters, one line. */
function plain(raw: unknown): string {
  if (typeof raw !== "string") return "";
  // Bounded before any regex: only the head of a field is kept anyway.
  const noTags = raw.slice(0, 4 * SNIPPET_CHARS).replace(/<[^>]{0,200}>/g, " ");
  const decoded = noTags.replace(/&(amp|lt|gt|quot|#39|apos|nbsp);/g, (_m, e: string) => ({ amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'", apos: "'", nbsp: " " })[e] ?? _m);
  return stripInvisible(decoded).replace(/\s+/g, " ").trim();
}

/** The body as text, read no further than `max` bytes (an answer over it is refused, not buffered whole). */
async function readLimited(res: Response, max: number): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      throw new Error("answer too large");
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

/** The query as sent: trimmed, one line, at most 400 characters. Throws for an empty one. */
export function cleanQuery(raw: unknown): string {
  const q = typeof raw === "string" ? stripInvisible(raw).replace(/\s+/g, " ").trim() : "";
  if (q === "") throw new Error("web_search: `query` is empty");
  return q.slice(0, MAX_QUERY);
}

export interface SearchOptions {
  count?: number;
  signal?: AbortSignal;
  timeoutMs?: number;
}

/**
 * The first `count` (1..8, default 5) results of `query` on the SearXNG at `base`. Throws `DaemonError`:
 * `web_search_unreachable`, `web_search_no_json`, `web_search_error`.
 */
export async function searxngSearch(base: string, query: string, opts: SearchOptions = {}): Promise<WebSearchHit[]> {
  const count = Math.max(1, Math.min(MAX_RESULTS, Math.floor(opts.count ?? DEFAULT_RESULTS)));
  const url = new URL(`${base.replace(/\/+$/, "")}/search`);
  url.searchParams.set("q", query);
  url.searchParams.set("format", "json");
  const timeout = AbortSignal.timeout(opts.timeoutMs ?? SEARCH_TIMEOUT_MS);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
  const params = { url: base };
  let res: Response;
  try {
    // Redirects only within the SearXNG's own origin: the address is the user's exception to the SSRF rules, a place
    // it sends the request to is not.
    let at = url;
    for (let hop = 0; ; hop++) {
      res = await fetch(at, { signal, headers: { accept: "application/json" }, redirect: "manual" });
      const location = res.headers.get("location");
      if (res.status < 300 || res.status >= 400 || !location) break;
      await res.body?.cancel().catch(() => {});
      const next = new URL(location, at);
      if (next.origin !== url.origin || hop >= 3) throw new DaemonError("web_search_error", { ...params, status: res.status }, `redirect to ${next.origin}`);
      at = next;
    }
  } catch (err) {
    if (err instanceof DaemonError) throw err;
    if (opts.signal?.aborted) throw new Error("Aborted: the session was stopped");
    throw new DaemonError("web_search_unreachable", params, timeout.aborted ? "no answer in time" : (err as Error).message);
  }
  if (res.status === 403) {
    await res.body?.cancel().catch(() => {});
    throw new DaemonError("web_search_no_json", params);
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new DaemonError("web_search_error", { ...params, status: res.status });
  }
  let body: unknown;
  try {
    body = JSON.parse(await readLimited(res, MAX_ANSWER_BYTES));
  } catch (err) {
    if (opts.signal?.aborted) throw new Error("Aborted: the session was stopped");
    if (timeout.aborted) throw new DaemonError("web_search_unreachable", params, "no answer in time");
    throw new DaemonError("web_search_no_json", params, (err as Error).message);
  }
  const results = (body as { results?: unknown } | null)?.results;
  if (!Array.isArray(results)) throw new DaemonError("web_search_no_json", params, "no `results` in the answer");
  const hits: WebSearchHit[] = [];
  const seen = new Set<string>();
  for (const r of results as Record<string, unknown>[]) {
    if (hits.length >= count) break;
    if (!r || typeof r !== "object" || typeof r.url !== "string") continue;
    let u: URL;
    try {
      u = new URL(r.url);
    } catch {
      continue;
    }
    // A URL too long to show whole is skipped, not cut: a shown result must be fetchable at exactly its address.
    if ((u.protocol !== "http:" && u.protocol !== "https:") || u.username || u.password || u.href.length > MAX_URL) continue;
    if (seen.has(u.href)) continue;
    seen.add(u.href);
    hits.push({ title: clip(plain(r.title) || u.hostname, TITLE_CHARS), url: u.href, domain: u.hostname.toLowerCase(), snippet: clip(plain(r.content), SNIPPET_CHARS) });
  }
  return hits;
}
