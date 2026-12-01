// The daemon's side of the built-in browser (BRW-157, SPEC 6.12): the browser lives in an app window, the agent's
// tools live here. A window client says `browser.host` once it can run actions; a tool's action goes to one such
// client as `browserAction` and comes back as `browser.result`. The client that last opened the session gets it
// (its window is the one the user looks at the session in), else the one that said `browser.host` or opened a
// session most recently. No such client, a client that goes away, or no answer in time: a result with an error the
// tool turns into text for the model.
import { randomUUID } from "node:crypto";
import type { BrowserActionRequest, BrowserActionResult } from "../protocol.ts";

/** How long the daemon waits for a window's answer: the window gives up on an action after 90 s (SPEC 6.12). */
export const BROWSER_ACTION_TIMEOUT_MS = 100_000;

/** A window client of the server, as the bridge needs it: sends one `browserAction`; false when the socket is gone. */
export type BrowserHostSend = (sessionId: string, requestId: string, request: BrowserActionRequest) => boolean;

interface Host {
  send: BrowserHostSend;
  /** Tells the window a sent request is over: it must not run it any more. */
  cancel?: (requestId: string) => void;
  /** Higher: more recent. */
  seq: number;
}

interface Pending {
  host: object;
  done: (result: BrowserActionResult) => void;
}

/** Errors of the bridge itself (not of the window's browser). */
export const NO_WINDOW = "no_window";

function fail(code: string, message: string): BrowserActionResult {
  return { ok: false, error: { code, message } };
}

/** Whether `v` has the shape of a `BrowserActionResult`. */
function isResult(v: unknown): v is BrowserActionResult {
  if (!v || typeof v !== "object") return false;
  const r = v as { ok?: unknown; result?: unknown; error?: unknown };
  if (r.ok === true) return !!r.result && typeof r.result === "object" && !Array.isArray(r.result);
  if (r.ok !== false || !r.error || typeof r.error !== "object") return false;
  const e = r.error as { code?: unknown; message?: unknown };
  return typeof e.code === "string" && typeof e.message === "string";
}

export class BrowserBridge {
  private readonly hosts = new Map<object, Host>();
  /** The session each client opened last, any client: one may say `browser.host` after its `open`. */
  private readonly opens = new Map<object, { sessionId: string; seq: number }>();
  private readonly pending = new Map<string, Pending>();
  private seq = 0;

  /** Client `key` runs a window's browser from now on (`send`), or (`null`) no longer: its open actions fail. */
  setHost(key: object, send: BrowserHostSend | null, cancel?: (requestId: string) => void): void {
    if (send) {
      this.hosts.set(key, { send, ...(cancel ? { cancel } : {}), seq: ++this.seq });
      return;
    }
    if (!this.hosts.delete(key)) return;
    for (const [id, p] of [...this.pending]) {
      if (p.host !== key) continue;
      this.pending.delete(id);
      p.done(fail(NO_WINDOW, "The app window closed before it answered. Ask the user to open the Code Gremlin app window, then try again."));
    }
  }

  /** Client `key` opened session `sessionId`: that session's actions go to it first (once it runs a browser). */
  opened(key: object, sessionId: string): void {
    this.opens.set(key, { sessionId, seq: ++this.seq });
  }

  /** Client `key` is gone: no more actions, its open ones fail. */
  forget(key: object): void {
    this.opens.delete(key);
    this.setHost(key, null);
  }

  /** Whether a window can run actions now. */
  hasHost(): boolean {
    return this.hosts.size > 0;
  }

  /** The answer of client `key` to `requestId`; an answer from another client, or a late one, is ignored. */
  answer(key: object, requestId: string, result: unknown): void {
    const p = this.pending.get(requestId);
    if (!p || p.host !== key) return;
    this.pending.delete(requestId);
    p.done(isResult(result) ? result : fail("failed", "The app window gave an answer the daemon does not understand."));
  }

  /** The client that runs session `sessionId`'s actions now, or undefined. */
  private pick(sessionId: string): [object, Host] | undefined {
    let best: { entry: [object, Host]; mine: boolean; seq: number } | undefined;
    for (const entry of this.hosts) {
      const open = this.opens.get(entry[0]);
      const mine = open?.sessionId === sessionId;
      // Windows that opened the session: the one that opened it last. The rest: the one most recently active.
      const seq = mine ? open!.seq : Math.max(entry[1].seq, open?.seq ?? 0);
      if (!best || (mine && !best.mine) || (mine === best.mine && seq > best.seq)) best = { entry, mine, seq };
    }
    return best?.entry;
  }

  /**
   * Runs `request` in a window for session `sessionId` and resolves the window's answer; never rejects. Without a
   * window, a `no_window` error; no answer within `timeoutMs`, a `timeout` error; a stop (`signal`), an `aborted`
   * one (a late answer is dropped).
   */
  act(sessionId: string, request: BrowserActionRequest, opts: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<BrowserActionResult> {
    const { signal } = opts;
    if (signal?.aborted) return Promise.resolve(fail("aborted", "Stopped."));
    const picked = this.pick(sessionId);
    if (!picked) {
      return Promise.resolve(
        fail(NO_WINDOW, "The built-in browser is not available: no Code Gremlin app window is connected (the app is closed, or this client has no browser). Ask the user to open the app, then try again."),
      );
    }
    const [key, host] = picked;
    const requestId = randomUUID();
    const timeoutMs = opts.timeoutMs ?? BROWSER_ACTION_TIMEOUT_MS;
    return new Promise<BrowserActionResult>((resolve) => {
      // Over for the daemon while the window may still hold it (queued behind other actions): the window drops it.
      const over = (result: BrowserActionResult) => {
        if (!settled) host.cancel?.(requestId);
        finish(result);
      };
      const onAbort = () => over(fail("aborted", "Stopped."));
      const timer = setTimeout(() => over(fail("timeout", `The app window did not answer within ${Math.round(timeoutMs / 1000)} s.`)), timeoutMs);
      let settled = false;
      const finish = (result: BrowserActionResult) => {
        if (settled) return;
        settled = true;
        this.pending.delete(requestId);
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        resolve(result);
      };
      this.pending.set(requestId, { host: key, done: finish });
      signal?.addEventListener("abort", onAbort, { once: true });
      if (!host.send(sessionId, requestId, request)) {
        finish(fail(NO_WINDOW, "The app window could not be reached. Ask the user to open the Code Gremlin app window, then try again."));
      }
    });
  }
}
