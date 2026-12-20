// REL-253: findings of the 0.11.4 release review. (3) the network scan asks without a proxy; (6) its size limit is the
// scan's only. Findings 1 and 2 are in `rel-253-store.test.ts` and `server-place.test.ts`.
import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { directFetch, limitedJson, MAX_PROBE_BYTES } from "./http-body.ts";
import { httpStatus } from "./discovery.ts";
import { lmStudioList } from "./model-scan.ts";

const servers: { stop(force?: boolean): void }[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.stop(true);
});
function serve(fetch: (req: Request) => Response | Promise<Response>) {
  const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch });
  servers.push(s);
  return `http://127.0.0.1:${s.port}`;
}

describe("directFetch (3)", () => {
  test("reads a fixed-length and a chunked answer, keeps the status and headers, follows no redirect", async () => {
    const root = serve((req) => {
      const path = new URL(req.url).pathname;
      if (path === "/fixed") return Response.json({ a: 1 });
      if (path === "/away") return new Response(null, { status: 302, headers: { Location: "http://example.invalid/" } });
      // A stream has no length: Bun sends it chunked.
      return new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('{"b":')); c.enqueue(new TextEncoder().encode("2}")); c.close(); } }), { status: 201 });
    });
    const fixed = await directFetch(`${root}/fixed`);
    expect(fixed.status).toBe(200);
    expect(fixed.headers.get("content-type")).toContain("application/json");
    expect(await fixed.json()).toEqual({ a: 1 });
    const chunked = await directFetch(`${root}/chunked`);
    expect(chunked.status).toBe(201);
    expect(await chunked.json()).toEqual({ b: 2 });
    const away = await directFetch(`${root}/away`);
    expect(away.status).toBe(302);
  });

  test("cuts an answer over its limit; a closed port and an abort fail as fetch does", async () => {
    const root = serve(() => new Response("x".repeat(5000)));
    // Past the limit the body is cut there: a cut answer, not a silent port; the scan's smaller limit refuses it.
    const cutOff = await directFetch(`${root}/`, { maxBytes: 1000 });
    expect(cutOff.status).toBe(200);
    expect(await limitedJson(cutOff, 900)).toBeNull();
    await expect(directFetch("http://127.0.0.1:1/")).rejects.toBeInstanceOf(TypeError);
    const stop = new AbortController();
    stop.abort(new Error("stopped"));
    await expect(directFetch(`${root}/`, { signal: stop.signal })).rejects.toThrow("stopped");
  });

  test("discovery never goes through HTTP_PROXY, which Bun applies to fetch at start (astra)", async () => {
    // The proxy here, the scan in a child started with HTTP_PROXY: Bun reads the proxy variables once, when it starts.
    let proxied = 0;
    const proxy = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch() { proxied++; return new Response("proxy"); } });
    servers.push(proxy);
    const script = `
      const target = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch(req) {
        return new URL(req.url).pathname === "/api/v1/models" ? Response.json({ models: [] }) : new Response("server");
      } });
      const { detectServer } = await import(${JSON.stringify(join(import.meta.dir, "discovery.ts"))});
      const viaFetch = await fetch("http://127.0.0.1:" + target.port + "/").then((r) => r.text());
      const found = await detectServer("127.0.0.1", target.port, { timeoutMs: 2000 });
      console.log(JSON.stringify({ viaFetch, type: found && typeof found === "object" ? found.type : found }));
      target.stop(true);
    `;
    const child = Bun.spawn([process.execPath, "-e", script], { env: { ...process.env, HTTP_PROXY: `http://127.0.0.1:${proxy.port}`, NO_PROXY: "" }, stdout: "pipe", stderr: "pipe" });
    const out = (await new Response(child.stdout).text()).trim();
    expect(await child.exited).toBe(0);
    // A plain `fetch` went through the proxy (the test sees one at all); the scan did not, and still found the server.
    expect(JSON.parse(out)).toEqual({ viaFetch: "proxy", type: "lmstudio" });
    expect(proxied).toBe(1);
  });
});

describe("directFetch, codex round 1 of REL-253", () => {
  // A raw server: what it writes, and whether it then closes or stalls.
  async function raw(answer: string, then: "close" | "stall", seen?: (request: string) => void) {
    const { createServer } = await import("node:net");
    const sockets: import("node:net").Socket[] = [];
    const server = createServer((s) => {
      sockets.push(s);
      s.once("data", (d) => {
        seen?.(d.toString("latin1"));
        s.write(answer);
        if (then === "close") s.end();
      });
    });
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    servers.push({ stop: () => { for (const s of sockets) s.destroy(); server.close(); } });
    return `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}`;
  }

  test("a 404 whose body stalls comes at once, with its status", async () => {
    const root = await raw("HTTP/1.1 404 Not Found\r\nContent-Length: 100\r\n\r\nnot", "stall");
    const res = await directFetch(`${root}/api/v1/models`, { signal: AbortSignal.timeout(2000) });
    expect(res.status).toBe(404);
    expect(await lmStudioList(`${root}/v1`, undefined, 2000, undefined, { fetch: directFetch, maxBytes: MAX_PROBE_BYTES })).toEqual({ kind: "other" });
  });

  test("asks for no compression", async () => {
    let request = "";
    const root = await raw("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}", "close", (r) => (request = r));
    await (await directFetch(`${root}/`)).text();
    expect(request).toContain("Accept-Encoding: identity\r\n");
  });

  test("a body cut short of its length or its last chunk fails when read, even when what came is JSON", async () => {
    const short = await raw("HTTP/1.1 200 OK\r\nContent-Length: 50\r\n\r\n{\"a\":1}", "close");
    const cut = await directFetch(`${short}/`);
    expect(cut.status).toBe(200);
    await expect(cut.json()).rejects.toBeInstanceOf(TypeError);
    const chunks = await raw("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n7\r\n{\"a\":1}\r\n", "close");
    expect(await limitedJson(await directFetch(`${chunks}/`))).toBeNull();
    const whole = await raw("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n7\r\n{\"a\":1}\r\n0\r\n\r\n", "stall");
    expect(await (await directFetch(`${whole}/`, { signal: AbortSignal.timeout(2000) })).json()).toEqual({ a: 1 });
  });
});

describe("directFetch, codex round 2 of REL-253", () => {
  async function raw(answer: string) {
    const { createServer } = await import("node:net");
    const sockets: import("node:net").Socket[] = [];
    const server = createServer((s) => {
      sockets.push(s);
      s.once("data", () => s.write(answer));
    });
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    servers.push({ stop: () => { for (const s of sockets) s.destroy(); server.close(); } });
    return `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}`;
  }

  test("an interim 103 and a header Headers refuses throw nothing: the real answer comes", async () => {
    const root = await raw("HTTP/1.1 103 Early Hints\r\nLink: </a>\r\n\r\nHTTP/1.1 200 OK\r\nBad Name: x\r\nContent-Length: 2\r\n\r\n{}");
    const res = await directFetch(`${root}/`, { signal: AbortSignal.timeout(2000) });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({});
  });

  test("a 200 whose body stalls: its status comes at once, the native list says other, not silent", async () => {
    const root = await raw("HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\n{\"models\":");
    expect(await httpStatus(`${root}/v1/models`, 1000)).toBe(200);
    expect(await lmStudioList(`${root}/v1`, undefined, 500, undefined, { fetch: directFetch, maxBytes: MAX_PROBE_BYTES })).toEqual({ kind: "other" });
  });

  test("astra: a chunk not ended by CRLF breaks the body; the last chunk waits for the end of its trailers", async () => {
    const bad = await raw("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n7\r\n{\"a\":1}XX0\r\n\r\n");
    expect(await limitedJson(await directFetch(`${bad}/`, { signal: AbortSignal.timeout(2000) }))).toBeNull();
    // The last chunk came, its trailers did not end: still waiting, so the stall fails the body.
    const open = await raw("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n7\r\n{\"a\":1}\r\n0\r\nX-T: 1\r\n");
    expect(await limitedJson(await directFetch(`${open}/`, { signal: AbortSignal.timeout(500) }))).toBeNull();
    const trailed = await raw("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n7\r\n{\"a\":1}\r\n0\r\nX-T: 1\r\n\r\n");
    expect(await limitedJson(await directFetch(`${trailed}/`, { signal: AbortSignal.timeout(2000) }))).toEqual({ a: 1 });
  });

  test("a chunked answer over the limit is refused, also when its first chunks are JSON", async () => {
    const root = await raw(`HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n7\r\n{"a":1}\r\n2000\r\n${"x".repeat(0x2000)}\r\n0\r\n\r\n`);
    expect(await limitedJson(await directFetch(`${root}/`, { maxBytes: 1000 }))).toBeNull();
  });
});

describe("LM Studio's list (6)", () => {
  const big = { models: Array.from({ length: 4000 }, (_, i) => ({ type: "llm", key: `model-${i}`, display_name: "m".repeat(500), loaded_instances: [] })) };

  test("a configured connection lists an inventory over the scan's limit; the scan does not take it", async () => {
    const root = serve(() => Response.json(big));
    expect(JSON.stringify(big).length).toBeGreaterThan(MAX_PROBE_BYTES);
    const configured = await lmStudioList(`${root}/v1`, undefined, 5000);
    expect(configured).toMatchObject({ kind: "models" });
    expect(configured.kind === "models" && configured.models.length).toBe(4000);
    expect(await lmStudioList(`${root}/v1`, undefined, 5000, undefined, { fetch: directFetch, maxBytes: MAX_PROBE_BYTES })).toEqual({ kind: "other" });
  });
});
