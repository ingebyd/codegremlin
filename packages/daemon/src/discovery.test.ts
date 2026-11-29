import { afterEach, describe, expect, test } from "bun:test";
import { detectServer, discoverServers, withConnections } from "./discovery.ts";
import { lmModel, startFakeServer, type FakeServer } from "./testing/fake-servers.ts";

const servers: FakeServer[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await s.stop();
});
function serve(...args: Parameters<typeof startFakeServer>): FakeServer {
  const s = startFakeServer(...args);
  servers.push(s);
  return s;
}

/** A port nothing listens on: a server started and stopped. */
async function freePort(): Promise<number> {
  const s = startFakeServer("web");
  await s.stop();
  return s.port;
}

const never = () => false;

describe("detectServer: which program answers on a port", () => {
  test("LM Studio by its native list, with the model count", async () => {
    const lm = serve("lmstudio", { lmModels: [lmModel("a"), lmModel("b")] });
    expect(await detectServer("127.0.0.1", lm.port)).toEqual({ url: lm.url, port: lm.port, type: "lmstudio", server: "lmstudio", modelCount: 2 });
  });

  test("LM Studio with a token on its own port: found, needs a key", async () => {
    const lm = serve("lmstudio", { token: "t" });
    expect(await detectServer("127.0.0.1", lm.port, { portApps: { [lm.port]: "lmstudio" }, installed: never })).toEqual({
      url: lm.url,
      port: lm.port,
      type: "lmstudio",
      server: "lmstudio",
      authRequired: true,
    });
  });

  test("Ollama by /api/version", async () => {
    const o = serve("ollama", { models: [{ id: "qwen3:8b", owned_by: "library" }] });
    expect(await detectServer("127.0.0.1", o.port)).toEqual({ url: o.url, port: o.port, type: "openai-compatible", server: "ollama", modelCount: 1 });
  });

  test("llama-server by its models (owned_by llamacpp, meta); llama.app by its port", async () => {
    const ls = serve("llama-server", { models: [{ id: "gemma", owned_by: "llamacpp", meta: { n_ctx_train: 8192 } }] });
    expect(await detectServer("127.0.0.1", ls.port)).toEqual({ url: ls.url, port: ls.port, type: "openai-compatible", server: "llama-server", modelCount: 1 });
    const app = serve("llama.app", { models: [{ id: "qwen", status: { value: "unloaded" } }] });
    expect(await detectServer("127.0.0.1", app.port, { portApps: { [app.port]: "llama.app" } })).toEqual({
      url: app.url,
      port: app.port,
      type: "llama.app",
      server: "llama.app",
      modelCount: 1,
    });
  });

  test("another OpenAI-compatible server; one that wants a key", async () => {
    const v = serve("openai-compatible", { models: [{ id: "m", max_model_len: 4096 }] });
    expect(await detectServer("127.0.0.1", v.port)).toEqual({ url: v.url, port: v.port, type: "openai-compatible", server: "openai-compatible", modelCount: 1 });
    // LM Studio's fake with a token on a port not its own: just a server that wants a key.
    const locked = serve("lmstudio", { token: "t" });
    expect(await detectServer("127.0.0.1", locked.port)).toEqual({
      url: locked.url,
      port: locked.port,
      type: "openai-compatible",
      server: "openai-compatible",
      authRequired: true,
    });
  });

  test("a service that refuses every path (its own login) is no model server, on any port", async () => {
    const locked = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("login first", { status: 401 }) });
    const port = locked.port!;
    try {
      expect(await detectServer("127.0.0.1", port)).toBeNull();
      expect(await detectServer("127.0.0.1", port, { portApps: { [port]: "lmstudio" }, installed: never })).toBeNull();
      // Even on LM Studio's own port with LM Studio installed: the listener itself must say "model server".
      expect(await detectServer("127.0.0.1", port, { portApps: { [port]: "lmstudio" }, installed: () => true })).toBeNull();
    } finally {
      await locked.stop(true);
    }
  });

  test("Ollama on llama.app's port is still Ollama (openai-compatible)", async () => {
    const o = serve("ollama", { models: [] });
    expect(await detectServer("127.0.0.1", o.port, { portApps: { [o.port]: "llama.app" } })).toMatchObject({ type: "openai-compatible", server: "ollama" });
  });

  test("a web server that is no model server: null; a silent port: silent", async () => {
    const web = serve("web");
    expect(await detectServer("127.0.0.1", web.port)).toBeNull();
    expect(await detectServer("127.0.0.1", await freePort())).toBe("silent");
  });
});

describe("discoverServers", () => {
  test("every port at once, in port order; hints for installed apps whose port is silent", async () => {
    const lmPort = await freePort();
    const appPort = await freePort();
    const o = serve("ollama", { models: [] });
    const web = serve("web");
    const result = await discoverServers({
      ports: [appPort, lmPort, o.port, web.port],
      portApps: { [appPort]: "llama.app", [lmPort]: "lmstudio" },
      installed: () => true,
      timeoutMs: 500,
    });
    expect(result).toEqual({
      servers: [{ url: o.url, port: o.port, type: "openai-compatible", server: "ollama", modelCount: 0 }],
      hints: [
        { code: "llama_app_off", params: { port: appPort } },
        { code: "lmstudio_server_off", params: { port: lmPort } },
      ],
    });
    // Not installed: no hints.
    expect((await discoverServers({ ports: [lmPort], portApps: { [lmPort]: "lmstudio" }, installed: never, timeoutMs: 500 })).hints).toEqual([]);
  });

  test("no 'off' hint for an app whose server was found on another port", async () => {
    const lmPort = await freePort();
    const lm = serve("lmstudio");
    const result = await discoverServers({ ports: [lmPort, lm.port], portApps: { [lmPort]: "lmstudio" }, installed: () => true, timeoutMs: 500 });
    expect(result.servers.map((s) => s.server)).toEqual(["lmstudio"]);
    expect(result.hints).toEqual([]);
  });
});

test("withConnections marks servers a connection already points at (any loopback host name)", () => {
  const found = [
    { url: "http://127.0.0.1:1234/v1", port: 1234, type: "lmstudio" as const, server: "lmstudio" as const, modelCount: 1 },
    { url: "http://127.0.0.1:11434/v1", port: 11434, type: "openai-compatible" as const, server: "ollama" as const, modelCount: 0 },
    { url: "http://127.0.0.1:9931/v1", port: 9931, type: "llama.app" as const, server: "llama.app" as const, modelCount: 0, connectionId: "stale" },
  ];
  expect(
    withConnections(found, [
      { id: "lm", type: "lmstudio", url: "http://localhost:1234/v1" },
      { id: "remote", type: "openai-compatible", url: "http://10.0.0.2:11434/v1" },
      // Another loopback address may be another listener.
      { id: "v6", type: "lmstudio", url: "http://[::1]:9931/v1" },
      // Same port, another base path (a proxy serving another provider): not the found server.
      { id: "proxy", type: "openai-compatible", url: "http://127.0.0.1:11434/other/v1" },
      { id: "cloud", type: "openai" },
    ]).map((s) => s.connectionId),
  ).toEqual(["lm", undefined, undefined]);
});
