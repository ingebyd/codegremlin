// Reading the answer of a server that may be anyone's (CONN-252): no more than `MAX_PROBE_BYTES` of it is taken.

/** Far above any real model list; a device that sends more is not asked further. */
export const MAX_PROBE_BYTES = 2 * 1024 * 1024;

/** The JSON body of `res`; null when it is not JSON, breaks off or is longer than `maxBytes` (unpacked). */
export async function limitedJson(res: Response, maxBytes = MAX_PROBE_BYTES): Promise<unknown> {
  if (!res.body) return null;
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } catch {
    return null;
  }
}

/** `timeoutMs` from now, or earlier when `signal` ends it. */
export const within = (timeoutMs: number, signal?: AbortSignal): AbortSignal =>
  signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);

/**
 * A plain `GET` over its own TCP socket (REL-253, 3): never through `HTTP_PROXY` or `HTTPS_PROXY`, which Bun applies to
 * `fetch` and `node:http` alike, read once at start, also for private addresses. A proxy would see the addresses and
 * ports of the devices that answered a network scan, and its answer could pass for theirs. `http:` only, no redirect
 * followed (a 3xx comes back as it is), `Connection: close`, no compression asked for. An interim 1xx is skipped.
 *
 * A status whose body the caller does not read (`readBody`; by default only a 2xx body is read) comes as soon as its
 * headers have, with no body: a server that answers 404 at once and then stalls is still a 404. Any other comes with
 * its body whole, once its framing says it ended (`Content-Length`, chunked, or the end of the connection). A body that
 * breaks off before that, grows past `maxBytes` or outlives the signal comes with its status and fails when read (as a
 * body of `fetch` does; `limitedJson` gives null). The request itself fails as `fetch` does, a `TypeError` or the
 * signal's reason, only when no answer came.
 */
export async function directFetch(url: string, init: { headers?: Record<string, string>; signal?: AbortSignal; maxBytes?: number; readBody?: (status: number) => boolean } = {}): Promise<Response> {
  const u = new URL(url);
  if (u.protocol !== "http:") throw new TypeError(`directFetch: only http, not ${u.protocol}`);
  const { connect } = await import("node:net");
  const host = u.hostname.startsWith("[") ? u.hostname.slice(1, -1) : u.hostname;
  const port = Number(u.port || 80);
  const maxBytes = init.maxBytes ?? MAX_PROBE_BYTES + 64 * 1024;
  const readBody = init.readBody ?? ((status: number) => status >= 200 && status < 300);
  const signal = init.signal;
  if (signal?.aborted) throw signal.reason;
  const headers = { Host: u.host, Accept: "application/json", "Accept-Encoding": "identity", Connection: "close", ...init.headers };
  const head = `GET ${u.pathname}${u.search} HTTP/1.1\r\n${Object.entries(headers).map(([k, v]) => `${k}: ${v}`).join("\r\n")}\r\n\r\n`;
  return new Promise<Response>((resolve, reject) => {
    const socket = connect({ host, port });
    let buf = Buffer.alloc(0);
    let size = 0;
    let finished = false;
    let answer: { status: number; headers: Headers; framing: BodyFraming } | null = null;
    const parts: Buffer[] = [];
    /** The end: the answer whole, or `err`. Once headers came an error goes to the body, not the request. */
    const finish = (err?: unknown) => {
      if (finished) return;
      finished = true;
      signal?.removeEventListener("abort", onAbort);
      socket.destroy();
      if (!answer) return reject(err ?? new TypeError("directFetch: no HTTP answer"));
      // Made after the socket is done: a body stream that errors while it is open crashes Bun 1.3.
      const body = err !== undefined
        ? new ReadableStream<Uint8Array>({ start: (c) => c.error(err) })
        : parts.length > 0 ? new Uint8Array(Buffer.concat(parts)) : null;
      resolve(new Response(body, { status: answer.status, headers: answer.headers }));
    };
    const onAbort = () => finish(signal!.reason);
    signal?.addEventListener("abort", onAbort, { once: true });
    const take = (data: Buffer) => {
      const { bytes, done } = answer!.framing.take(data);
      if (bytes.byteLength > 0) parts.push(Buffer.from(bytes));
      if (done) finish();
    };
    const onData = () => {
      if (answer) {
        const data = buf;
        buf = Buffer.alloc(0);
        return take(data);
      }
      for (;;) {
        const end = buf.indexOf("\r\n\r\n");
        if (end < 0) return;
        const lines = buf.subarray(0, end).toString("latin1").split("\r\n");
        const status = /^HTTP\/1\.[01] (\d{3})/.exec(lines[0] ?? "");
        if (!status) return finish(new TypeError("directFetch: no HTTP answer"));
        const code = Number(status[1]);
        buf = buf.subarray(end + 4);
        // An interim answer (100 Continue, 103 Early Hints): the real one follows.
        if (code < 200) continue;
        const out = new Headers();
        for (const line of lines.slice(1)) {
          const i = line.indexOf(":");
          if (i <= 0) continue;
          try {
            out.append(line.slice(0, i).trim(), line.slice(i + 1).trim());
          } catch {
            // A header `Headers` refuses (a bad name or value) is left out.
          }
        }
        if (code > 599) return finish(new TypeError("directFetch: no HTTP answer"));
        answer = { status: code, headers: out, framing: framingOf(out) };
        // A status with no body (204, 304), or one whose body is not read.
        if (code === 204 || code === 304 || !readBody(code)) {
          parts.length = 0;
          return finish();
        }
        const rest = buf;
        buf = Buffer.alloc(0);
        return take(rest);
      }
    };
    // Each event is handled on the next turn, in order: Bun 1.3 crashes on a later connect when a socket is destroyed
    // from inside its own data handler (REL-253). The chunk is copied: the socket may reuse its memory. Whatever a
    // device sends, the request ends: nothing is thrown outside it.
    const later = (f: () => void) =>
      setImmediate(() => {
        try {
          f();
        } catch (err) {
          finish(err instanceof Error ? err : new TypeError(String(err)));
        }
      });
    socket.on("connect", () => socket.write(head));
    // Counted as it comes (astra): past the limit nothing more is kept or queued, the socket stops reading.
    let over = false;
    socket.on("data", (chunk: Buffer) => {
      if (finished || over) return;
      size += chunk.byteLength;
      over = size > maxBytes;
      // Past the limit what fits is still read (the status line and headers come first), then the body fails.
      const c = Buffer.from(over ? chunk.subarray(0, chunk.byteLength - (size - maxBytes)) : chunk);
      if (over) socket.pause();
      const last = over;
      later(() => {
        if (finished) return;
        buf = Buffer.concat([buf, c]);
        onData();
        if (last) finish(new TypeError("directFetch: answer too large"));
      });
    });
    socket.on("error", (err) => later(() => finish(new TypeError(`directFetch: ${err.message}`))));
    socket.on("close", () =>
      later(() => {
        // To the end of the connection: complete; any other framing not met yet: cut off.
        if (answer?.framing.toClose) finish();
        else finish(new TypeError(answer ? "directFetch: answer cut off" : "directFetch: no HTTP answer"));
      }),
    );
  });
}

/** How a body ends: `take` gets the bytes come so far (not given again), says which are the body's and whether it ended. */
interface BodyFraming {
  toClose: boolean;
  take(data: Buffer): { bytes: Buffer; done: boolean };
}

function framingOf(headers: Headers): BodyFraming {
  if (/\bchunked\b/i.test(headers.get("transfer-encoding") ?? "")) return chunked();
  const length = Number(headers.get("content-length") ?? NaN);
  if (Number.isFinite(length) && length >= 0) {
    let left = length;
    return {
      toClose: false,
      take(data) {
        const bytes = data.subarray(0, left);
        left -= bytes.byteLength;
        return { bytes, done: left === 0 };
      },
    };
  }
  return { toClose: true, take: (data) => ({ bytes: data, done: false }) };
}

/**
 * A chunked body: done once its last (empty) chunk and the end of its trailers came; what is not whole yet waits for
 * more. A size line that is not hex or a chunk not ended by CRLF breaks the body (astra, REL-253).
 */
function chunked(): BodyFraming {
  let pending = Buffer.alloc(0);
  return {
    toClose: false,
    take(data) {
      pending = Buffer.concat([pending, data]);
      const parts: Buffer[] = [];
      for (;;) {
        const eol = pending.indexOf("\r\n");
        if (eol < 0) break;
        const line = pending.subarray(0, eol).toString("latin1").split(";")[0]!.trim();
        if (!/^[0-9a-f]{1,8}$/i.test(line)) throw new TypeError("directFetch: broken chunk");
        const size = parseInt(line, 16);
        if (size === 0) {
          // The last chunk: then the trailers, each a line, up to an empty line.
          const trailers = pending.subarray(eol + 2);
          if (trailers.subarray(0, 2).toString("latin1") === "\r\n" || trailers.indexOf("\r\n\r\n") >= 0) return { bytes: Buffer.concat(parts), done: true };
          break;
        }
        if (pending.byteLength < eol + 2 + size + 2) break;
        if (pending.subarray(eol + 2 + size, eol + 4 + size).toString("latin1") !== "\r\n") throw new TypeError("directFetch: broken chunk");
        parts.push(pending.subarray(eol + 2, eol + 2 + size));
        pending = pending.subarray(eol + 2 + size + 2);
      }
      return { bytes: Buffer.concat(parts), done: false };
    },
  };
}
