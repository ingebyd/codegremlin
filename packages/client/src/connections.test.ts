// DaemonClient's connection commands and state (SPEC 4.1, CONN-034), against a real daemon.
import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { ConnectionRegistry } from "@code-gremlin/daemon/src/connection-registry.ts";
import { MemoryKeyStore } from "@code-gremlin/daemon/src/keystore.ts";
import { DaemonClient } from "./client.ts";
import { TEST_TOKEN, makeHome, startDaemon, waitFor, type TestDaemon, type TestHome } from "./testing/daemon.ts";

let home: TestHome | undefined;
let d: TestDaemon | undefined;
const clients: DaemonClient[] = [];

afterEach(async () => {
  for (const c of clients.splice(0)) c.stop();
  await d?.stop();
  await home?.dispose();
  d = home = undefined;
});

async function connect() {
  home = await makeHome();
  const keys = new MemoryKeyStore();
  const { registry } = await ConnectionRegistry.load({ path: join(home.home, "config.json"), keys, llmUrl: "http://llm.test/v1" });
  d = await startDaemon(home, 0, undefined, { connections: registry });
  const client = async () => {
    const c = new DaemonClient({ port: d!.port, token: TEST_TOKEN, backoff: { initialMs: 20, maxMs: 200 } });
    clients.push(c);
    c.start();
    await waitFor(c, (s) => s.connection.status === "connected", "connected");
    return c;
  };
  return { client, keys };
}

describe("connections in the client", () => {
  test("init fills the state; add, update and remove resolve and every client's state follows", async () => {
    const { client, keys } = await connect();
    const a = await client();
    const b = await client();
    expect(a.getState().connections).toMatchObject({ loaded: true, defaultConnectionId: "local", list: [{ id: "local", hasKey: false }] });

    const added = await a.addConnection({ type: "anthropic", name: "Claude", apiKey: "sk-ant" });
    expect(added).toMatchObject({ id: "anthropic", displayName: "Claude", format: "messages", kind: "cloud", hasKey: true });
    expect([...keys.keys.values()]).toEqual(["sk-ant"]);
    await waitFor(b, (s) => s.connections.list.length === 2, "b sees the new connection");
    expect(JSON.stringify(b.getState())).not.toContain("sk-ant");

    expect((await a.updateConnection("anthropic", { maxConcurrent: 3 })).limit).toBe(3);
    // The default's address follows an edit of its URL.
    await a.updateConnection("local", { url: "http://127.0.0.1:9999/v1" });
    await waitFor(b, (s) => s.models.llmUrl === "http://127.0.0.1:9999/v1", "b sees the new address");
    expect((await a.listConnections()).map((c) => c.id)).toEqual(["local", "anthropic"]);
    await a.removeConnection("anthropic");
    await waitFor(b, (s) => s.connections.list.length === 1, "b sees it go");
    expect(keys.keys.size).toBe(0);
  });

  test("failures reject with the command and the daemon's code; create takes a connection", async () => {
    const { client } = await connect();
    const c = await client();
    await expect(c.removeConnection("ghost")).rejects.toMatchObject({ command: "connections.remove", error: { code: "unknown_connection", params: { id: "ghost" } } });
    await expect(c.addConnection({ type: "lmstudio" })).rejects.toMatchObject({ command: "connections.add", error: { code: "connection_invalid", params: { field: "url" } } });
    await expect(c.create({ cwd: home!.project, prompt: "x", inPlace: true, connectionId: "ghost" })).rejects.toMatchObject({
      command: "create",
      error: { code: "unknown_connection" },
    });
    const id = await c.create({ cwd: home!.project, prompt: "x", inPlace: true, connectionId: "local", model: "fake-model" });
    expect(c.getState().sessions.find((s) => s.id === id)?.model).toEqual({ connectionId: "local", modelId: "fake-model" });
    await expect(c.removeConnection("local")).rejects.toMatchObject({ error: { code: "connection_in_use", params: { id: "local", count: 1 } } });
  });

  test("testConnection answers with the result; without a link it rejects at once", async () => {
    const { client } = await connect();
    const c = await client();
    const result = await c.testConnection({ connection: { type: "lmstudio", url: "http://127.0.0.1:1/v1" } });
    expect(result).toMatchObject({ reachable: false, error: { code: "llm_unreachable" } });
    c.stop();
    await expect(c.testConnection({ id: "local" })).rejects.toMatchObject({ command: "connections.test", error: { code: "not_connected" } });
  });
});
