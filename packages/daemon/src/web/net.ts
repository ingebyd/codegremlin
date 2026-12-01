// The network side of `web_fetch` (WEB-135, layer 5 «SSRF»). `inspectTarget` says what is wrong with a URL before the
// call (the permission check asks the user then); `fetchUrl` makes the GET itself and checks again on every hop:
// the host is resolved, every address of it must be public, and the connection goes to the address that was checked
// (the request's `lookup` is pinned to it), so a DNS answer that changes between the check and the connect (DNS
// rebinding) reaches nothing new. Redirects are followed by hand, each one checked like the first URL.
import { lookup as dnsLookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import type { Readable } from "node:stream";
import type { PermissionReason } from "../protocol.ts";
import { addressKind, isLocalName } from "./address.ts";

export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

/** Every address of a host name. */
export type Resolver = (host: string) => Promise<ResolvedAddress[]>;

/** How long a DNS answer may take, ms. */
export const RESOLVE_TIMEOUT_MS = 5000;

/** `promise`, or a rejection once `ms` pass or `signal` aborts: a stalled DNS lookup holds nothing up. */
export function withDeadline<T>(promise: Promise<T>, ms: number, signal?: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => done(() => reject(new Error(`no answer within ${Math.round(ms / 1000)} s`))), ms);
    const onAbort = () => done(() => reject(new Error("aborted")));
    let settled = false;
    const done = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      fn();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
    promise.then(
      (v) => done(() => resolve(v)),
      (e) => done(() => reject(e)),
    );
  });
}

export const systemResolver: Resolver = async (host) => {
  const all = await dnsLookup(host, { all: true, verbatim: true });
  return all.map((a) => ({ address: a.address, family: a.family === 6 ? 6 : 4 }));
};

/**
 * Where a request for `url` really connects once its address is known. Tests point their made-up public hosts at a
 * local server; the daemon connects to the address itself.
 */
export type Dialer = (url: URL, address: ResolvedAddress) => { address: string; family: 4 | 6; port: number };

const defaultPort = (url: URL) => (url.protocol === "https:" ? 443 : 80);
export const directDialer: Dialer = (url, a) => ({ address: a.address, family: a.family, port: url.port ? Number(url.port) : defaultPort(url) });

/** The host of a URL without IPv6 brackets. */
export const bareHost = (url: URL) => (url.hostname.startsWith("[") ? url.hostname.slice(1, -1) : url.hostname);

/** An URL `web_fetch` can at all speak to (http or https), parsed; null when the text is not an URL. */
export function parseUrl(raw: unknown): URL | null {
  if (typeof raw !== "string") return null;
  try {
    return new URL(raw.trim());
  } catch {
    return null;
  }
}

/** Every address of `url`'s host (the host itself when it is an address). */
export async function addressesOf(url: URL, resolve: Resolver, signal?: AbortSignal): Promise<ResolvedAddress[]> {
  const host = bareHost(url);
  const family = isIP(host);
  if (family) return [{ address: host, family: family === 6 ? 6 : 4 }];
  return await withDeadline(resolve(host), RESOLVE_TIMEOUT_MS, signal);
}

/**
 * What needs the user's word before `url` is read (dangerous reasons of the permission card): a scheme other than
 * http(s), a port other than the scheme's own, a host that is this machine or a non-public address. With `resolve`
 * (only for a URL the user gave, found or approved: a made-up host name must not reach DNS before the user agrees,
 * it could carry data), also a host name whose DNS answer is not public. A name that does not resolve now is no
 * reason: the fetch resolves it again and checks that answer.
 */
export async function inspectTarget(url: URL, resolve?: Resolver, signal?: AbortSignal): Promise<PermissionReason[]> {
  const href = url.href;
  if (url.protocol !== "http:" && url.protocol !== "https:") return [{ code: "web_scheme", params: { url: href, scheme: url.protocol.replace(/:$/, "") } }];
  const reasons: PermissionReason[] = [];
  const host = bareHost(url);
  if (isLocalName(host)) reasons.push({ code: "web_local_address", params: { url: href, host, address: "" } });
  else if (isIP(host)) {
    if (addressKind(host) !== null) reasons.push({ code: "web_local_address", params: { url: href, host, address: host } });
  } else if (resolve) {
    const addresses = await addressesOf(url, resolve, signal).catch(() => [] as ResolvedAddress[]);
    const bad = addresses.find((a) => addressKind(a.address) !== null);
    if (bad) reasons.push({ code: "web_local_address", params: { url: href, host, address: bad.address } });
  }
  if (url.port !== "") reasons.push({ code: "web_port", params: { url: href, port: url.port } });
  return reasons;
}

/** What a fetch may reach beyond a public target on its scheme's port: a local address, another port. */
export type Exception = "local" | "port";

/** A failure of `fetchUrl`, with text the model reads. */
export class WebFetchError extends Error {
  constructor(
    message: string,
    readonly kind: "blocked" | "network" | "http" | "type" | "redirects" | "timeout",
    readonly status?: number,
    /**
     * What a server chose that the model should see (a redirect's target, a content type): web content, shown to the
     * model inside the untrusted frame, never in `message`. Its presence marks the turn as having read web content.
     */
    readonly serverText?: string,
  ) {
    super(message);
    this.name = "WebFetchError";
  }
}

export interface FetchOptions {
  /** Whole request, redirects included. */
  timeoutMs: number;
  /** Most bytes of the body read (after decompression); the rest is cut. */
  maxBytes: number;
  maxRedirects: number;
  /**
   * What may be reached although it is not a public http(s) target on its own port: `all` (Bypass), or a test of the
   * URL and the exception (what the user approved on the card, for its origin). Without it, nothing local.
   */
  allow?: "all" | ((url: URL, what: Exception) => boolean);
  /** Whether to read a body of this `Content-Type` (lowercase, without parameters). */
  accept: (contentType: string) => boolean;
  resolve?: Resolver;
  dial?: Dialer;
  signal?: AbortSignal;
  headers?: Record<string, string>;
}

export interface FetchedBody {
  finalUrl: URL;
  status: number;
  /** Lowercase, without parameters; "" when the server sent none. */
  contentType: string;
  /** The `charset` parameter of `Content-Type`, if any. */
  charset?: string;
  body: Buffer;
  /** The body was longer than `maxBytes`. */
  truncated: boolean;
}

const REDIRECTS = new Set([301, 302, 303, 307, 308]);

/** Why a hop may not be made, as text for the model; null when it may. */
async function hopProblem(url: URL, opts: FetchOptions, resolve: Resolver, signal: AbortSignal): Promise<{ problem: string | null; addresses: ResolvedAddress[] }> {
  if (url.protocol !== "http:" && url.protocol !== "https:") return { problem: `${url.protocol.replace(/:$/, "")} is not http or https`, addresses: [] };
  if (url.username || url.password) return { problem: "the URL carries a user name or password", addresses: [] };
  const may = (what: Exception) => opts.allow === "all" || (opts.allow !== undefined && opts.allow(url, what));
  const allowed = may("local");
  const host = bareHost(url);
  if (!allowed && isLocalName(host)) return { problem: `${host} is this computer`, addresses: [] };
  if (!may("port") && url.port !== "") return { problem: `port ${url.port} is not the usual port of ${url.protocol.replace(/:$/, "")}`, addresses: [] };
  let addresses: ResolvedAddress[];
  try {
    addresses = await addressesOf(url, resolve, signal);
  } catch (err) {
    if (signal.aborted) throw err;
    throw new WebFetchError(`cannot resolve ${host}: ${(err as Error).message}`, "network");
  }
  if (addresses.length === 0) throw new WebFetchError(`cannot resolve ${host}`, "network");
  if (!allowed) {
    const bad = addresses.find((a) => addressKind(a.address) !== null);
    if (bad) return { problem: `${host} is at ${bad.address}, a ${addressKind(bad.address)} address`, addresses };
  }
  return { problem: null, addresses };
}

/** The body stream (decompressed when the server compressed it); `close` tears down both ends. */
function decoded(res: http.IncomingMessage): Readable {
  const enc = String(res.headers["content-encoding"] ?? "").trim().toLowerCase();
  if (enc === "gzip" || enc === "x-gzip") return res.pipe(createGunzip());
  if (enc === "deflate") return res.pipe(createInflate());
  if (enc === "br") return res.pipe(createBrotliDecompress());
  return res;
}

function contentTypeOf(header: string | string[] | undefined): { type: string; charset?: string } {
  const raw = Array.isArray(header) ? header[0] ?? "" : (header ?? "");
  const [type, ...params] = raw.split(";");
  const charset = params.map((p) => /^\s*charset\s*=\s*"?([^";\s]+)"?/i.exec(p)?.[1]).find((c) => c !== undefined);
  return { type: (type ?? "").trim().toLowerCase(), ...(charset ? { charset } : {}) };
}

/** One GET to the checked address. Resolves with the response, its body not read yet. */
function request(url: URL, target: ReturnType<Dialer>, opts: FetchOptions, signal: AbortSignal): Promise<http.IncomingMessage> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    const mod = url.protocol === "https:" ? https : http;
    const req = mod.request(
      {
        method: "GET",
        // An IP literal is connected to without `lookup`: the checked (and, in tests, dialed) address itself.
        host: isIP(bareHost(url)) ? target.address : bareHost(url),
        port: target.port,
        path: `${url.pathname}${url.search}`,
        headers: { ...opts.headers, host: url.host, "accept-encoding": "gzip, deflate, br" },
        // The checked address only: no second DNS answer between the check and the connect.
        lookup: (_host: string, options: { all?: boolean }, cb: (...args: unknown[]) => void) => {
          if (options?.all) cb(null, [{ address: target.address, family: target.family }]);
          else cb(null, target.address, target.family);
        },
        signal,
      } as http.RequestOptions,
      (res) => {
        if (settled) {
          res.destroy();
          return;
        }
        // A socket that ended up elsewhere than the checked address is not trusted (a runtime that ignored `lookup`).
        const remote = res.socket?.remoteAddress;
        if (remote && remote.replace(/^::ffff:/, "") !== target.address.replace(/^::ffff:/, "")) {
          res.destroy();
          fail(new WebFetchError(`connected to ${remote} instead of the checked address ${target.address}`, "blocked"));
          return;
        }
        settled = true;
        resolve(res);
      },
    );
    req.on("error", (err) => fail(err));
    // A runtime may close an aborted request without an `error`: the wait ends with the signal itself.
    const onAbort = () => {
      fail(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
      req.destroy();
    };
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
    const off = () => signal.removeEventListener("abort", onAbort);
    req.on("response", off);
    req.on("error", off);
    req.on("close", off);
    req.end();
  });
}

/** Reads at most `max` bytes of the (decoded) body; `truncated` when there was more. `res` is closed with the stream. */
function readBody(res: http.IncomingMessage, stream: Readable, max: number, signal: AbortSignal): Promise<{ body: Buffer; truncated: boolean }> {
  const closeAll = () => {
    stream.destroy();
    if (stream !== res) res.destroy();
  };
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    const finish = (truncated: boolean) => {
      if (done) return;
      done = true;
      signal.removeEventListener("abort", onAbort);
      resolve({ body: Buffer.concat(chunks, Math.min(size, max)).subarray(0, max), truncated });
    };
    const onAbort = () => {
      if (done) return;
      done = true;
      closeAll();
      reject(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    stream.on("data", (chunk: Buffer) => {
      if (done) return;
      chunks.push(chunk);
      size += chunk.length;
      if (size > max) {
        finish(true);
        closeAll();
      }
    });
    stream.on("end", () => finish(false));
    stream.on("error", (err) => {
      if (done) return;
      done = true;
      signal.removeEventListener("abort", onAbort);
      closeAll();
      reject(new WebFetchError(`cannot read the response: ${err.message}`, "network"));
    });
  });
}

/**
 * GET `start`, following redirects, every hop checked (see the file's head). Throws `WebFetchError` with text for the
 * model: a blocked hop says to call `web_fetch` with that URL itself, so the user is asked about it.
 */
export async function fetchUrl(start: URL, opts: FetchOptions): Promise<FetchedBody> {
  const resolve = opts.resolve ?? systemResolver;
  const dial = opts.dial ?? directDialer;
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(new WebFetchError(`no answer within ${Math.round(opts.timeoutMs / 1000)} s`, "timeout")), opts.timeoutMs);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeout.signal]) : timeout.signal;
  const rethrow = (err: unknown): never => {
    if (err instanceof WebFetchError) throw err;
    if (timeout.signal.aborted && timeout.signal.reason instanceof WebFetchError) throw timeout.signal.reason;
    if (opts.signal?.aborted) throw new Error("Aborted: the session was stopped");
    throw new WebFetchError((err as Error)?.message ?? String(err), "network");
  };
  let hop = 0;
  let url = start;
  try {
    for (; ; hop++) {
      const { problem, addresses } = await hopProblem(url, opts, resolve, signal).catch(rethrow);
      if (problem !== null) {
        if (hop === 0) throw new WebFetchError(`${url.href} was not read: ${problem}. To read it, call web_fetch again; the user is asked first.`, "blocked");
        throw new WebFetchError(
          `a redirect from ${start.href} was not followed: its target is not a public http(s) address on its usual port. To read it, call web_fetch with the redirect target shown in the web data below; the user is asked first.`,
          "blocked",
          undefined,
          `Redirect target: ${url.href}\nWhy: ${problem}`,
        );
      }
      // The checked addresses in turn, until one connects (a dual-stack host whose first family is unreachable).
      let res: http.IncomingMessage | undefined;
      let lastError: unknown;
      for (const address of addresses) {
        try {
          res = await request(url, dial(url, address), opts, signal);
          break;
        } catch (err) {
          lastError = err;
          if (signal.aborted || err instanceof WebFetchError) break;
        }
      }
      if (!res) throw rethrow(lastError);
      const status = res.statusCode ?? 0;
      const location = res.headers.location;
      if (REDIRECTS.has(status) && typeof location === "string" && location !== "") {
        res.destroy();
        if (hop >= opts.maxRedirects) throw new WebFetchError(`more than ${opts.maxRedirects} redirects from ${start.href}`, "redirects", undefined, `Last redirect target: ${location.slice(0, 500)}`);
        let next: URL;
        try {
          next = new URL(location, url);
        } catch {
          throw new WebFetchError(`a redirect from ${start.href} goes to an invalid URL`, "network", undefined, `Redirect target: ${location.slice(0, 500)}`);
        }
        next.hash = "";
        url = next;
        continue;
      }
      if (status < 200 || status >= 300) {
        res.destroy();
        // The status text is the server's own words: left out.
        if (hop === 0) throw new WebFetchError(`HTTP ${status} from ${url.href}`, "http", status);
        throw new WebFetchError(`HTTP ${status} after a redirect from ${start.href}`, "http", status, `URL: ${url.href}`);
      }
      const { type, charset } = contentTypeOf(res.headers["content-type"]);
      if (!opts.accept(type)) {
        res.destroy();
        throw new WebFetchError(`${start.href} is not a text page (HTML, plain text, JSON or XML)`, "type", undefined, `URL: ${url.href}\nContent-Type: ${type.slice(0, 200) || "none"}`);
      }
      const { body, truncated } = await readBody(res, decoded(res), opts.maxBytes, signal).catch(rethrow);
      return { finalUrl: url, status, contentType: type, ...(charset ? { charset } : {}), body, truncated };
    }
  } catch (err) {
    // After a redirect, any text about the hop names a place the site picked: it goes in the frame.
    if (err instanceof WebFetchError && hop > 0 && err.serverText === undefined) {
      throw new WebFetchError(`reading ${start.href} failed after a redirect`, err.kind, err.status, `Redirect target: ${url.href}\nError: ${err.message}`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}
