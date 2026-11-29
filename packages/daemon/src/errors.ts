import type { ErrorCode, Params, UserError } from "./protocol.ts";

/** An error the client shows to the user: a code plus params (SPEC 8.1), never ready text. */
export class DaemonError extends Error {
  constructor(
    readonly code: ErrorCode,
    readonly params?: Params,
    readonly detail?: string,
  ) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = "DaemonError";
  }
}

/** Wire form of any thrown value. Unknown errors become `internal` with their message as detail. */
export function toUserError(err: unknown): UserError {
  if (err instanceof DaemonError) return compact({ code: err.code, params: err.params, detail: err.detail });
  return { code: "internal", detail: err instanceof Error ? err.message : String(err) };
}

/**
 * Classifies a failed LLM call from pi's error text. Connection failures become
 * `llm_unreachable` with the server URL, everything else `llm_error` with the raw text.
 */
export function llmError(message: string | undefined, url: string): UserError {
  const own = decodeUserError(message);
  if (own) return own;
  const detail = message?.trim() || undefined;
  if (detail && /ECONNREFUSED|ECONNRESET|ENOTFOUND|ETIMEDOUT|fetch failed|connection error|unable to connect/i.test(detail)) {
    return { code: "llm_unreachable", params: { url }, detail };
  }
  return compact({ code: "llm_error", detail });
}

/** Marks a run failure the daemon itself recorded (e.g. no model for the connection) in pi's error text. */
const OWN_ERROR = "[gremlin-error]";

/** pi keeps a failed reply's error as text only; this carries the daemon's code and params through it. */
export function encodeUserError(err: unknown): string {
  return OWN_ERROR + JSON.stringify(toUserError(err));
}

/** The error text of a failed reply the daemon recorded itself (`encodeUserError`). */
export function isOwnError(message: string | undefined): boolean {
  return !!message?.startsWith(OWN_ERROR);
}

function decodeUserError(message: string | undefined): UserError | null {
  if (!message?.startsWith(OWN_ERROR)) return null;
  try {
    const e = JSON.parse(message.slice(OWN_ERROR.length)) as UserError;
    return typeof e?.code === "string" ? compact(e) : null;
  } catch {
    return null;
  }
}

function compact(e: UserError): UserError {
  const out: UserError = { code: e.code };
  if (e.params) out.params = e.params;
  if (e.detail) out.detail = e.detail;
  return out;
}
