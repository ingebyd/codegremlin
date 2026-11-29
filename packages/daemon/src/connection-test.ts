// `connections.test` (SPEC 4.1): is the server there, does it take the key, which formats does it have.
// Only requests that generate nothing: the model list and an empty POST per format endpoint.
import { formatOf, formatsOf, typeOf, urlOf, type ConnectionConfig } from "./connections.ts";
import { messagesBaseUrl } from "./models.ts";
import type { ConnectionTestResult, ConversationFormat } from "./protocol.ts";

export interface TestOptions {
  /** Wait for each answer. Validation errors come at once; a longer wait may mean a model is loading. */
  timeoutMs?: number;
  fetch?: typeof fetch;
}

const ANTHROPIC_VERSION = "2023-06-01";

/** Endpoint of a format on the connection's server. */
function endpoint(c: ConnectionConfig, format: ConversationFormat): string {
  const url = urlOf(c);
  if (format === "messages") return `${messagesBaseUrl(url)}/v1/messages`;
  return `${url}/${format === "chat" ? "chat/completions" : "responses"}`;
}

function headers(c: ConnectionConfig, apiKey: string | undefined, format?: ConversationFormat): Record<string, string> {
  const h: Record<string, string> = {};
  if (!apiKey) return h;
  if (typeOf(c) === "anthropic") {
    h["x-api-key"] = apiKey;
    h["anthropic-version"] = ANTHROPIC_VERSION;
    return h;
  }
  // Messages: as pi-ai's Anthropic adapter sends it on a run (`x-api-key` only), so a test passes only
  // where a run would.
  if (format === "messages") {
    h["x-api-key"] = apiKey;
    h["anthropic-version"] = ANTHROPIC_VERSION;
    return h;
  }
  h.authorization = `Bearer ${apiKey}`;
  return h;
}

/** An answer to an unknown path that some servers give with 200 (LM Studio: "Unexpected endpoint or method"). */
const NO_ENDPOINT = /unexpected endpoint|not found|unknown (endpoint|route|path)|no route/i;

/**
 * Checks connection `c` with `apiKey`:
 * 1. `GET <models>` (Anthropic: `/v1/models` with `x-api-key`): reachable, and 401/403 means the key is refused.
 * 2. For each format the type allows, `POST <endpoint>` with `{}`: no model, no messages, so a server
 *    rejects it before any model is loaded or anything is generated. 400/422: the endpoint is there;
 *    404/405 or a "no such endpoint" body: it is not; no answer in time (it may be loading a model) or
 *    anything else (a redirect included: it is never followed, so a key stays with this server): not
 *    known (`null`). The request is cancelled at the timeout.
 */
export async function testConnection(c: ConnectionConfig, apiKey: string | undefined, opts: TestOptions = {}): Promise<ConnectionTestResult> {
  const doFetch = opts.fetch ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 3000;
  const type = typeOf(c);
  const url = urlOf(c);
  const formats: ConnectionTestResult["formats"] = { chat: null, responses: null, messages: null };
  const result: ConnectionTestResult = { reachable: false, auth: "unknown", formats };

  const modelsUrl = type === "anthropic" ? `${messagesBaseUrl(url)}/v1/models` : `${url}/models`;
  try {
    // Never after a redirect: it could take the key to another server. A redirect answers nothing here.
    const res = await doFetch(modelsUrl, { headers: headers(c, apiKey), redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
    await res.body?.cancel().catch(() => {});
    result.reachable = true;
    if (res.status === 401 || res.status === 403) result.auth = "failed";
    else if (res.ok) result.auth = "ok";
  } catch (err) {
    result.error = { code: "llm_unreachable", params: { url }, detail: err instanceof Error ? err.message : String(err) };
    return result;
  }

  await Promise.all(
    formatsOf(type).map(async (format) => {
      formats[format] = await probeFormat(doFetch, endpoint(c, format), headers(c, apiKey, format), timeoutMs, (refused) => {
        // A refusal by the connection's own format fails the key (a public model list proves nothing);
        // one by another format is about that format (Messages sends the key as `x-api-key`, which a
        // Bearer-only server refuses) when the model list took the key: that format stays unknown.
        if (refused && (result.auth !== "ok" || format === formatOf(c))) result.auth = "failed";
      });
    }),
  );
  return result;
}

async function probeFormat(
  doFetch: typeof fetch,
  url: string,
  h: Record<string, string>,
  timeoutMs: number,
  onAuth: (refused: boolean) => void,
): Promise<boolean | null> {
  let res: Response;
  try {
    res = await doFetch(url, {
      method: "POST",
      headers: { ...h, "content-type": "application/json" },
      body: "{}",
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    return null;
  }
  const text = await res.text().catch(() => "");
  if (res.status === 401 || res.status === 403) {
    onAuth(true);
    return null;
  }
  if (res.status === 400 || res.status === 422) return true;
  if (res.status === 404 || res.status === 405) return false;
  if (res.ok && NO_ENDPOINT.test(errorText(text))) return false;
  return null;
}

/** The error text of a JSON error body (`{ error: "..." }` or `{ error: { message } }`), else "". */
function errorText(body: string): string {
  try {
    const e = (JSON.parse(body) as { error?: unknown })?.error;
    if (typeof e === "string") return e;
    if (e && typeof e === "object" && typeof (e as { message?: unknown }).message === "string") return (e as { message: string }).message;
  } catch {
    // Not JSON.
  }
  return "";
}
