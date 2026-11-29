// A recording proxy between the agent and the model server (CONN-041): every request body and the
// raw response (SSE text) are kept, so the analysis can see what the server sent and what went back.
// Headers (the key too) pass through as they are; a body changes only through `transformRequest`
// (a diagnostic variant), and the recorded request is the one sent upstream.

export interface Exchange {
  method: string;
  /** Path and query, as the client asked (`/v1/chat/completions`). */
  path: string;
  /** Parsed JSON body, or the raw text when it is not JSON; `null` without a body. */
  request: unknown;
  status: number;
  /** Raw response text (the whole SSE stream for streaming calls). */
  response: string;
  ms: number;
}

export interface RecordingProxy {
  /** Base URL with the same path prefix as the target (`http://127.0.0.1:<port>/v1`). */
  url: string;
  exchanges: Exchange[];
  stop(): Promise<void>;
}

export interface ProxyOptions {
  /** Changes a JSON request body before it goes upstream (`path` without the query). */
  transformRequest?: (path: string, body: Record<string, unknown>) => Record<string, unknown>;
}

/** Starts a proxy to `target` (a base URL such as `http://127.0.0.1:1234/v1`). */
export function startRecordingProxy(target: string, opts: ProxyOptions = {}): RecordingProxy {
  const base = new URL(target.replace(/\/+$/, ""));
  const exchanges: Exchange[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    // Local reasoning models may think for minutes before the first byte.
    idleTimeout: 0,
    async fetch(req) {
      const started = performance.now();
      const incoming = new URL(req.url);
      const upstream = new URL(incoming.pathname + incoming.search, base.origin);
      let body = req.method === "GET" || req.method === "HEAD" ? undefined : await req.text();
      if (body && opts.transformRequest) {
        const parsed = parseJson(body);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          body = JSON.stringify(opts.transformRequest(incoming.pathname, parsed as Record<string, unknown>));
        }
      }
      const headers = new Headers(req.headers);
      headers.delete("host");
      headers.delete("content-length");
      const exchange: Exchange = {
        method: req.method,
        path: incoming.pathname + incoming.search,
        request: body ? parseJson(body) : null,
        status: 0,
        response: "",
        ms: 0,
      };
      exchanges.push(exchange);
      let res: Response;
      try {
        res = await fetch(upstream, { method: req.method, headers, body, redirect: "manual", signal: req.signal });
      } catch (err) {
        exchange.status = 502;
        exchange.response = String(err);
        exchange.ms = performance.now() - started;
        return new Response(String(err), { status: 502 });
      }
      exchange.status = res.status;
      const outHeaders = new Headers(res.headers);
      // Bun's fetch has already decoded the body.
      outHeaders.delete("content-encoding");
      outHeaders.delete("content-length");
      if (!res.body) {
        exchange.ms = performance.now() - started;
        return new Response(null, { status: res.status, headers: outHeaders });
      }
      const decoder = new TextDecoder();
      const tee = new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          exchange.response += decoder.decode(chunk, { stream: true });
          controller.enqueue(chunk);
        },
        flush() {
          exchange.response += decoder.decode();
          exchange.ms = performance.now() - started;
        },
      });
      return new Response(res.body.pipeThrough(tee), { status: res.status, headers: outHeaders });
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}${base.pathname === "/" ? "" : base.pathname}`,
    exchanges,
    stop: () => server.stop(true),
  };
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}
