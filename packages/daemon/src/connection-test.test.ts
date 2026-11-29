import { afterEach, describe, expect, test } from "bun:test";
import { testConnection } from "./connection-test.ts";
import type { ConnectionConfig } from "./connections.ts";

/** A model server stand-in: each path answers as the test says; every request is logged. */
let stub: ReturnType<typeof Bun.serve> | undefined;
let requests: { method: string; path: string; headers: Headers; body: string }[] = [];
afterEach(async () => {
  await stub?.stop(true);
  stub = undefined;
  requests = [];
});

function serve(routes: Record<string, (req: Request) => Response | Promise<Response>>): string {
  stub = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      requests.push({ method: req.method, path, headers: req.headers, body: req.method === "POST" ? await req.clone().text() : "" });
      const route = routes[`${req.method} ${path}`];
      return route ? route(req) : new Response("not found", { status: 404 });
    },
  });
  return `http://127.0.0.1:${stub.port}`;
}

const badRequest = () => Response.json({ error: { message: "model is required" } }, { status: 400 });

describe("connections.test", () => {
  test("LM Studio-like server: list answers, every format endpoint rejects the empty body, nothing is generated", async () => {
    // LM Studio answers an unknown POST with 200 and an error (checked live, 2026-11-24).
    const base = serve({
      "GET /v1/models": () => Response.json({ data: [] }),
      "POST /v1/chat/completions": badRequest,
      "POST /v1/responses": badRequest,
      "POST /v1/messages": () => Response.json({ type: "error", error: { message: "max_tokens: Required" } }, { status: 400 }),
    });
    const c: ConnectionConfig = { id: "lm", type: "lmstudio", url: `${base}/v1` };
    expect(await testConnection(c, undefined)).toEqual({ reachable: true, auth: "ok", formats: { chat: true, responses: true, messages: true } });
    // Each POST carries an empty object: no model, no messages.
    expect(requests.filter((r) => r.method === "POST").map((r) => r.body)).toEqual(["{}", "{}", "{}"]);
  });

  test("a server without some endpoints: 404, 405 or a 200 that says there is no such endpoint", async () => {
    const base = serve({
      "GET /v1/models": () => Response.json({ data: [] }),
      "POST /v1/chat/completions": () => Response.json({ error: "missing field `messages`" }, { status: 422 }),
      "POST /v1/responses": () => new Response("", { status: 405 }),
      "POST /v1/messages": () => Response.json({ error: "Unexpected endpoint or method. (POST /v1/messages)" }),
    });
    const r = await testConnection({ id: "x", type: "openai-compatible", url: `${base}/v1` }, undefined);
    expect(r.formats).toEqual({ chat: true, responses: false, messages: false });
  });

  test("a server that takes longer than the timeout (it may be loading a model) leaves the format unknown", async () => {
    const base = serve({
      "GET /v1/models": () => Response.json({ data: [] }),
      "POST /v1/chat/completions": async () => {
        await Bun.sleep(500);
        return badRequest();
      },
      "POST /v1/responses": () => Response.json({ id: "resp", output: [] }),
      "POST /v1/messages": badRequest,
    });
    const r = await testConnection({ id: "x", type: "llama.app", url: `${base}/v1` }, undefined, { timeoutMs: 100 });
    // 200 with a real body says nothing about the endpoint either.
    expect(r.formats).toEqual({ chat: null, responses: null, messages: true });
  });

  test("the key goes as Bearer; 401 means it was refused", async () => {
    const base = serve({
      "GET /v1/models": (req) => (req.headers.get("authorization") === "Bearer good" ? Response.json({ data: [] }) : new Response("", { status: 401 })),
      "POST /v1/chat/completions": (req) => (req.headers.get("authorization") === "Bearer good" ? badRequest() : new Response("", { status: 401 })),
    });
    const c: ConnectionConfig = { id: "or", type: "openai-compatible", url: `${base}/v1`, format: "chat" };
    expect(await testConnection(c, "good")).toMatchObject({ auth: "ok", formats: { chat: true } });
    expect(await testConnection(c, "bad")).toMatchObject({ reachable: true, auth: "failed", formats: { chat: null } });
  });

  test("cloud types check only their own format; Anthropic gets x-api-key and its version header", async () => {
    const base = serve({
      "GET /v1/models": () => Response.json({ data: [] }),
      "POST /v1/messages": badRequest,
    });
    const r = await testConnection({ id: "claude", type: "anthropic", url: base }, "sk-ant");
    expect(r).toEqual({ reachable: true, auth: "ok", formats: { chat: null, responses: null, messages: true } });
    expect(requests.map((q) => `${q.method} ${q.path}`)).toEqual(["GET /v1/models", "POST /v1/messages"]);
    expect(requests[0]!.headers.get("x-api-key")).toBe("sk-ant");
    expect(requests[0]!.headers.get("anthropic-version")).toBe("2023-06-01");
    expect(requests[0]!.headers.get("authorization")).toBeNull();
  });

  test("a redirect is never followed: the key stays with the configured server", async () => {
    let elsewhere = 0;
    const other = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => (elsewhere++, Response.json({ data: [] })) });
    try {
      const to = `http://127.0.0.1:${other.port}`;
      const base = serve({
        "GET /v1/models": () => Response.redirect(`${to}/v1/models`, 307),
        "POST /v1/messages": () => Response.redirect(`${to}/v1/messages`, 307),
      });
      const r = await testConnection({ id: "c", type: "anthropic", url: base }, "sk-ant");
      expect(r).toEqual({ reachable: true, auth: "unknown", formats: { chat: null, responses: null, messages: null } });
      expect(elsewhere).toBe(0);
    } finally {
      await other.stop(true);
    }
  });

  test("Messages on a compatible server: the key as x-api-key only, as a run sends it", async () => {
    const base = serve({ "GET /v1/models": () => Response.json({ data: [] }), "POST /v1/messages": badRequest, "POST /v1/chat/completions": badRequest, "POST /v1/responses": badRequest });
    await testConnection({ id: "lm", type: "lmstudio", url: `${base}/v1` }, "tok");
    const messages = requests.find((r) => r.path === "/v1/messages")!;
    expect(messages.headers.get("x-api-key")).toBe("tok");
    expect(messages.headers.get("authorization")).toBeNull();
    expect(requests.find((r) => r.path === "/v1/chat/completions")!.headers.get("authorization")).toBe("Bearer tok");
  });

  test("a Bearer-only server: the key the model list took stays good, Messages (x-api-key) is only unknown", async () => {
    const bearer = (ok: () => Response) => (req: Request) => (req.headers.get("authorization") === "Bearer tok" ? ok() : new Response("", { status: 401 }));
    const base = serve({
      "GET /v1/models": bearer(() => Response.json({ data: [] })),
      "POST /v1/chat/completions": bearer(badRequest),
      "POST /v1/responses": bearer(badRequest),
      "POST /v1/messages": bearer(badRequest),
    });
    expect(await testConnection({ id: "vllm", type: "openai-compatible", url: `${base}/v1` }, "tok")).toMatchObject({
      reachable: true,
      auth: "ok",
      formats: { chat: true, responses: true, messages: null },
    });
  });

  test("a public model list does not hide a refusal by the connection's own format", async () => {
    const base = serve({
      "GET /v1/models": () => Response.json({ data: [] }),
      "POST /v1/chat/completions": () => new Response("", { status: 401 }),
      "POST /v1/responses": badRequest,
      "POST /v1/messages": badRequest,
    });
    expect(await testConnection({ id: "gw", type: "openai-compatible", url: `${base}/v1` }, "bad")).toMatchObject({ auth: "failed", formats: { chat: null } });
  });

    test("a server that is not there: unreachable with the URL, nothing else asked", async () => {
    const base = serve({});
    await stub!.stop(true);
    stub = undefined;
    const r = await testConnection({ id: "x", type: "lmstudio", url: `${base}/v1` }, undefined, { timeoutMs: 500 });
    expect(r).toMatchObject({ reachable: false, auth: "unknown", formats: { chat: null, responses: null, messages: null } });
    expect(r.error).toMatchObject({ code: "llm_unreachable", params: { url: `${base}/v1` } });
  });
});
