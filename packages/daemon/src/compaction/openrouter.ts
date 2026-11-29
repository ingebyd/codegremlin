// OpenRouter for the `jev` compaction method (COMPACT-058): its key in `secrets.json` and Jev requests over
// OpenRouter's Decisions endpoint. The key never leaves the daemon: not to clients, not in logs, not in errors.
import {
  buildJevRequest,
  parseJevResponse,
  type JevAsker,
  type JevQuestions,
  type JevResponse,
  type JevState,
} from "@code-gremlin/fast-jev-compaction";
import { DaemonError } from "../errors.ts";
import { checkKey, MemoryKeyStore, type KeyStore } from "../keystore.ts";
import type { UserError } from "../protocol.ts";

/** The account of the key in `secrets.json`. */
export const OPENROUTER_KEY_ACCOUNT = "compaction/openrouter";

/** How long one Jev request may take (a large state is one long request). */
export const JEV_TIMEOUT_MS = 120_000;
/** How long the key check may take. */
export const KEY_TEST_TIMEOUT_MS = 20_000;

export interface OpenRouterOptions {
  /** The fetch of every request (tests pass a fake). Default: the global one. */
  fetch?: typeof fetch;
  /** Default: OpenRouter's Decisions endpoint. */
  baseUrl?: string;
  /** Default: the package's pinned Jev model. */
  model?: string;
  /** Per request. Default `JEV_TIMEOUT_MS`. */
  timeoutMs?: number;
  /** For the key check. Default `KEY_TEST_TIMEOUT_MS`. */
  testTimeoutMs?: number;
}

type Listener = (hasKey: boolean) => void;

/**
 * The OpenRouter key and the requests made with it. One per daemon: the server's key commands and the
 * `jev` method share it.
 */
export class OpenRouter {
  private readonly listeners = new Set<Listener>();

  constructor(
    private readonly keys: KeyStore = new MemoryKeyStore(),
    readonly options: OpenRouterOptions = {},
  ) {}

  /** The stored key, or `null`. For requests only: never send it anywhere else. */
  async key(): Promise<string | null> {
    return await this.keys.get(OPENROUTER_KEY_ACCOUNT);
  }

  async hasKey(): Promise<boolean> {
    if (this.keys.has) return this.keys.has(OPENROUTER_KEY_ACCOUNT);
    try {
      return (await this.key()) !== null;
    } catch {
      return false;
    }
  }

  /** Stores the key (`openrouter_key_invalid` for a value that cannot be one, `keychain_failed`). */
  async setKey(raw: unknown): Promise<void> {
    let key: string;
    try {
      key = checkKey(raw);
    } catch {
      throw new DaemonError("openrouter_key_invalid");
    }
    await this.keys.set(OPENROUTER_KEY_ACCOUNT, key);
    this.changed(true);
  }

  async deleteKey(): Promise<void> {
    await this.keys.delete(OPENROUTER_KEY_ACCOUNT);
    this.changed(false);
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private changed(hasKey: boolean): void {
    for (const l of this.listeners) {
      try {
        l(hasKey);
      } catch (err) {
        console.error("openrouter key listener failed:", err);
      }
    }
  }

  /** A Jev asker with `key` (one per compaction), stopped by `signal`. */
  asker(key: string, signal?: AbortSignal): JevAsker & { usage: { input: number; output: number } } {
    const usage = { input: 0, output: 0 };
    return {
      usage,
      ask: async (state: JevState, questions: JevQuestions): Promise<JevResponse> => {
        const response = await this.request(key, state, questions, this.options.timeoutMs ?? JEV_TIMEOUT_MS, signal);
        const u = response.usage;
        if (u && typeof u === "object") {
          if (typeof u.input_tokens === "number" && Number.isFinite(u.input_tokens)) usage.input += u.input_tokens;
          if (typeof u.output_tokens === "number" && Number.isFinite(u.output_tokens)) usage.output += u.output_tokens;
        }
        return response;
      },
    };
  }

  /**
   * Checks a key with one small Jev request: `raw` when given (before it is stored), else the stored one.
   * `null` when it works, else why (the codes of `openRouterKeyTest`).
   */
  async test(raw?: unknown): Promise<UserError | null> {
    let key: string | null;
    if (raw !== undefined) {
      try {
        key = checkKey(raw);
      } catch {
        return { code: "openrouter_key_invalid" };
      }
    } else {
      try {
        key = await this.key();
      } catch (err) {
        return err instanceof DaemonError ? { code: err.code, ...(err.detail ? { detail: err.detail } : {}) } : { code: "keychain_failed" };
      }
      if (key === null) return { code: "openrouter_no_key" };
    }
    try {
      await this.request(
        key,
        "A connection check of a context compaction service. Nothing else is in this state.",
        { ok: { type: "noul", instructions: "This state is a connection check" } },
        this.options.testTimeoutMs ?? KEY_TEST_TIMEOUT_MS,
      );
      return null;
    } catch (err) {
      return openRouterError(err, key);
    }
  }

  /** One request to the Decisions endpoint. Throws a `DaemonError` with an `openrouter_*` code (or `aborted`). */
  private async request(key: string, state: JevState, questions: JevQuestions, timeoutMs: number, signal?: AbortSignal): Promise<JevResponse> {
    const request = buildJevRequest(
      { apiKey: key, ...(this.options.model ? { model: this.options.model } : {}), ...(this.options.baseUrl ? { baseUrl: this.options.baseUrl } : {}) },
      state,
      questions,
    );
    if (signal?.aborted) throw new DaemonError("aborted");
    const timeout = AbortSignal.timeout(timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const fetcher = this.options.fetch ?? fetch;
    let response: Response;
    let text: string;
    try {
      response = await fetcher(request.url, {
        method: request.method,
        headers: request.headers,
        body: request.body,
        signal: combined,
        // The key goes with the request: never to another host.
        redirect: "error",
      });
      text = await response.text();
    } catch (err) {
      if (signal?.aborted) throw new DaemonError("aborted");
      const why = timeout.aborted ? `no answer in ${Math.round(timeoutMs / 1000)} s` : err instanceof Error ? err.message : String(err);
      throw new DaemonError("openrouter_unreachable", undefined, redact(why, key));
    }
    // The whole body without the key first, then its start: a key across the cut would leave a part of it.
    const body = redact(text, key).slice(0, 200);
    if (response.status === 401 || response.status === 403) throw new DaemonError("openrouter_unauthorized", { status: response.status }, body);
    if (!response.ok) throw new DaemonError("openrouter_error", { status: response.status }, body);
    let parsed: JevResponse;
    try {
      parsed = parseJevResponse(response.status, response.ok, text);
    } catch (err) {
      throw new DaemonError("openrouter_invalid_answer", undefined, redact(err instanceof Error ? err.message : String(err), key));
    }
    // Every question answered with a probability: the package checks only for a finite number.
    for (const name of Object.keys(questions)) {
      const a = (parsed.answers as Record<string, unknown>)[name];
      const noul = a && typeof a === "object" ? (a as { noul?: unknown }).noul : undefined;
      if (typeof noul !== "number" || !Number.isFinite(noul) || noul < 0 || noul > 1) {
        throw new DaemonError("openrouter_invalid_answer", { question: name });
      }
    }
    return parsed;
  }
}

/** Any failure of a request as the client gets it, without the key. */
export function openRouterError(err: unknown, key: string | null): UserError {
  if (err instanceof DaemonError) {
    const e: UserError = { code: err.code };
    if (err.params) e.params = err.params;
    if (err.detail) e.detail = key ? redact(err.detail, key) : err.detail;
    return e;
  }
  const detail = err instanceof Error ? err.message : String(err);
  return { code: "openrouter_unreachable", detail: key ? redact(detail, key) : detail };
}

/** `text` without the key (a gateway may echo it). */
export function redact(text: string, key: string): string {
  return key && text.includes(key) ? text.split(key).join("[openrouter key]") : text;
}
