// Calls a `script` makes (Code Mode, MCP-052): live state from `toolStart`/`toolEnd`, then the script's result.
import { afterEach, describe, expect, test } from "bun:test";
import type { ChatMessage, ServerMessage } from "@code-gremlin/daemon/src/protocol.ts";
import { DaemonClient } from "./client.ts";
import type { SocketLike } from "./types.ts";

type Handler = (ev: { code: number; data: unknown }) => void;

/** A socket the test drives: `open()`, `serve(msg)`, and the frames the client sent. */
class ScriptedSocket implements SocketLike {
  readyState = 0;
  readonly sent: Record<string, unknown>[] = [];
  closedWith: number | undefined;
  private readonly handlers = new Map<string, Handler[]>();
  addEventListener(type: string, listener: Handler): void {
    this.handlers.set(type, [...(this.handlers.get(type) ?? []), listener]);
  }
  send(data: string): void {
    this.sent.push(JSON.parse(data));
  }
  close(code = 1000): void {
    this.closedWith = code;
  }
  private fire(type: string, ev: { code: number; data: unknown } = { code: 0, data: null }): void {
    for (const h of this.handlers.get(type) ?? []) h(ev);
  }
  open(): void {
    this.readyState = 1;
    this.fire("open");
  }
  fireClose(code = 1006): void {
    this.readyState = 3;
    this.fire("close", { code, data: null });
  }
    serve(msg: ServerMessage): void {
    this.fire("message", { code: 0, data: JSON.stringify(msg) });
  }
}

const clients: DaemonClient[] = [];
afterEach(() => {
  for (const c of clients.splice(0)) c.stop();
});

function scripted(opts: { handshakeTimeoutMs?: number } = {}) {
  const sockets: ScriptedSocket[] = [];
  const client = new DaemonClient({
    port: 1,
    token: "t",
    backoff: { initialMs: 60_000 },
    createSocket: () => {
      const s = new ScriptedSocket();
      sockets.push(s);
      return s;
    },
    ...opts,
  });
  clients.push(client);
  return { client, sockets };
}

const INIT: ServerMessage = {
  t: "init",
  sessions: [],
  models: [],
  defaultModel: null,
  llmUrl: "x",
  llmOnline: true,
  connections: [],
  defaultConnectionId: "local",
};

const meta = (status: "running" | "stopped" | "done") => ({
  id: "s1",
  parentId: null,
  title: "t",
  repoRoot: "/p",
  cwd: "/p",
  branch: null,
  isolation: "in-place" as const,
  model: { connectionId: "local", modelId: "m" },
  permissionMode: "ask" as const,
  status,
  recap: "",
  createdAt: 1,
  updatedAt: 1,
});

const SCRIPT: ChatMessage = { role: "assistant", text: "", thinking: "", toolCalls: [{ id: "p", name: "script", args: { code: "await mcp.gh.list({})" } }], timestamp: 1 };
const start = (n: number, name: string, args: unknown): ServerMessage => ({ t: "toolStart", id: "s1", toolCallId: `p.${n}`, name, args, parentToolCallId: "p" });
const end = (n: number, name: string, ok: boolean, error?: string): ServerMessage => ({
  t: "toolEnd",
  id: "s1",
  toolCallId: `p.${n}`,
  parentToolCallId: "p",
  name,
  ok,
  ...(error ? { error } : {}),
});
const RESULT: ChatMessage = {
  role: "toolResult",
  toolCallId: "p",
  toolName: "script",
  text: "done",
  isError: false,
  timestamp: 2,
  calls: [
    { id: "p.1", name: "mcp__gh__list", args: '{"repo":"a/b"}', ok: true, mcp: { server: "gh", tool: "list" } },
    { id: "p.2", name: "read", args: '{"path":"x"}', ok: false, error: "ENOENT" },
  ],
};

async function opened(status: "running" | "stopped" | "done" = "running", messages: ChatMessage[] = [SCRIPT]) {
  const { client, sockets } = scripted();
  client.start();
  const ws = sockets[0]!;
  ws.open();
  ws.serve({ ...INIT, sessions: [meta(status)] } as ServerMessage);
  const done = client.open("s1");
  ws.serve({ t: "snapshot", id: "s1", messages });
  await done;
  return { client, ws, call: () => client.getState().transcript!.toolCalls["0:p"]! };
}

describe("nested calls of a script", () => {
  test("long arguments come as text (their head): kept as they are (MCP-054)", async () => {
    const { ws, call } = await opened();
    ws.serve(start(1, "write", '{"path":"a","content":"xxxx... (9000 characters)'));
    expect(call().calls![0]!.args).toBe('{"path":"a","content":"xxxx... (9000 characters)');
  });

  test("live: each call shows as it starts and ends, nested in the script call", async () => {
    const { ws, call } = await opened();
    expect(call().calls).toBeUndefined();
    ws.serve(start(1, "mcp__gh__list", { repo: "a/b", long: "x".repeat(200) }));
    expect(call().calls).toEqual([{ id: "p.1", name: "mcp__gh__list", args: JSON.stringify({ repo: "a/b", long: "x".repeat(200) }), status: "running" }]);
    ws.serve(end(1, "mcp__gh__list", true));
    ws.serve(start(2, "read", { path: "x" }));
    ws.serve(end(2, "read", false, "ENOENT"));
    expect(call().calls!.map((c) => [c.id, c.status, c.error])).toEqual([
      ["p.1", "done", undefined],
      ["p.2", "error", "ENOENT"],
    ]);
    expect(call().status).toBe("running");
  });

  test("the result's list replaces the live one, keeping the full arguments seen live", async () => {
    const { ws, call } = await opened();
    ws.serve(start(1, "mcp__gh__list", { repo: "a/b", long: "x".repeat(200) }));
    ws.serve(end(1, "mcp__gh__list", true));
    ws.serve({ t: "message", id: "s1", message: RESULT });
    expect(call().status).toBe("done");
    expect(call().calls).toEqual([
      { id: "p.1", name: "mcp__gh__list", args: JSON.stringify({ repo: "a/b", long: "x".repeat(200) }), status: "done", mcp: { server: "gh", tool: "list" } },
      { id: "p.2", name: "read", args: '{"path":"x"}', status: "error", error: "ENOENT" },
    ]);
  });

  test("after a reload the calls come from the script's result", async () => {
    const { call } = await opened("done", [SCRIPT, RESULT]);
    expect(call().calls!.map((c) => [c.name, c.status, c.args])).toEqual([
      ["mcp__gh__list", "done", '{"repo":"a/b"}'],
      ["read", "error", '{"path":"x"}'],
    ]);
  });

  test("a transcript opened while the script runs shows what it did so far", async () => {
    const { client, sockets } = scripted();
    client.start();
    const ws = sockets[0]!;
    ws.open();
    ws.serve({ ...INIT, sessions: [meta("running")] } as ServerMessage);
    // Events of a session that is not open yet.
    ws.serve(start(1, "bash", { command: "ls" }));
    ws.serve(end(1, "bash", true));
    ws.serve(start(2, "bash", { command: "pwd" }));
    const done = client.open("s1");
    ws.serve({ t: "snapshot", id: "s1", messages: [SCRIPT] });
    await done;
    expect(client.getState().transcript!.toolCalls["0:p"]!.calls!.map((c) => [c.id, c.status])).toEqual([
      ["p.1", "done"],
      ["p.2", "running"],
    ]);
  });

  test("a reused script call id: the live calls of the running script stay out of the older one's result", async () => {
    const { client, sockets } = scripted();
    client.start();
    const ws = sockets[0]!;
    ws.open();
    ws.serve({ ...INIT, sessions: [meta("running")] } as ServerMessage);
    // The newer script (same id `p`) runs while the client is away from the transcript.
    ws.serve(start(1, "read", { path: "second.txt" }));
    const done = client.open("s1");
    const older: ChatMessage = { ...RESULT, calls: [{ id: "p.1", name: "read", args: '{"path":"first.txt"}', ok: true }] } as ChatMessage;
    ws.serve({ t: "snapshot", id: "s1", messages: [SCRIPT, older, { ...SCRIPT, timestamp: 3 }] });
    await done;
    const calls = client.getState().transcript!.toolCalls;
    expect(calls["0:p"]!.calls!.map((c) => [c.status, c.args])).toEqual([["done", '{"path":"first.txt"}']]);
    expect(calls["2:p"]!.calls!.map((c) => [c.status, c.args])).toEqual([["running", '{"path":"second.txt"}']]);
  });

  test("calls seen before the link dropped are forgotten: the scripts' results list them", async () => {
    const { client, sockets } = scripted();
    client.start();
    const ws = sockets[0]!;
    ws.open();
    ws.serve({ ...INIT, sessions: [meta("running")] } as ServerMessage);
    ws.serve(start(1, "read", { path: "old.txt" }));
    ws.serve({ ...INIT, sessions: [meta("running")] } as ServerMessage);
    const done = client.open("s1");
    ws.serve({ t: "snapshot", id: "s1", messages: [SCRIPT] });
    await done;
    expect(client.getState().transcript!.toolCalls["0:p"]!.calls).toBeUndefined();
  });

  test("a session that stops with the script unanswered: its running calls fail too", async () => {
    const { ws, call } = await opened();
    ws.serve(start(1, "bash", { command: "sleep 9" }));
    ws.serve({ t: "session", session: meta("stopped") });
    expect(call().status).toBe("error");
    expect(call().calls![0]!.status).toBe("error");
  });

  test("a script's result without calls has none", async () => {
    const { ws, call } = await opened();
    const { calls: _c, ...plain } = RESULT as Extract<ChatMessage, { role: "toolResult" }>;
    ws.serve({ t: "message", id: "s1", message: { ...plain, calls: [] } });
    expect(call().calls).toBeUndefined();
  });
});

describe("MCP data for the transcript and the settings (MCP-055)", () => {
  test("nested calls: server and tool from toolStart, the result from toolEnd and from the script's result", async () => {
    const { ws, call } = await opened();
    ws.serve({ t: "toolStart", id: "s1", toolCallId: "p.1", name: "mcp__storage___upload", args: { f: "a" }, parentToolCallId: "p", mcp: { server: "storage_", tool: "upload" } });
    expect(call().calls![0]!.mcp).toEqual({ server: "storage_", tool: "upload" });
    ws.serve({ t: "toolEnd", id: "s1", toolCallId: "p.1", parentToolCallId: "p", name: "mcp__storage___upload", ok: true, mcp: { server: "storage_", tool: "upload" }, result: "stored", resultBytes: 9000 });
    expect(call().calls![0]).toMatchObject({ status: "done", result: "stored", resultBytes: 9000, mcp: { server: "storage_", tool: "upload" } });
    ws.serve({
      t: "message",
      id: "s1",
      message: { ...RESULT, calls: [{ id: "p.1", name: "mcp__storage___upload", args: '{"f":"a"}', ok: true, mcp: { server: "storage_", tool: "upload" }, result: "stored", resultBytes: 9000 }] } as ChatMessage,
    });
    expect(call().calls).toEqual([
      { id: "p.1", name: "mcp__storage___upload", args: '{"f":"a"}', status: "done", mcp: { server: "storage_", tool: "upload" }, result: "stored", resultBytes: 9000 },
    ]);
  });

  test("a direct call: server and tool from the reply (or toolStart for an older one), images and the server from the result", async () => {
    const reply: ChatMessage = {
      role: "assistant",
      text: "",
      thinking: "",
      toolCalls: [
        { id: "a", name: "mcp__storage___upload", args: {}, mcp: { server: "storage_", tool: "upload" } },
        { id: "b", name: "mcp__x__y", args: {} },
      ],
      timestamp: 1,
    };
    const { client, ws } = await opened("running", [reply]);
    const calls = () => client.getState().transcript!.toolCalls;
    expect(calls()["0:a"]!.mcp).toEqual({ server: "storage_", tool: "upload" });
    expect(calls()["0:b"]!.mcp).toBeUndefined();
    ws.serve({ t: "toolStart", id: "s1", toolCallId: "b", name: "mcp__x__y", args: {}, mcp: { server: "x", tool: "y" } });
    expect(calls()["0:b"]!.mcp).toEqual({ server: "x", tool: "y" });
    const image = { mimeType: "image/png", data: "iVBO", bytes: 3 };
    ws.serve({ t: "message", id: "s1", message: { role: "toolResult", toolCallId: "a", toolName: "mcp__storage___upload", text: "ok", isError: false, timestamp: 2, mcp: { server: "storage_", tool: "upload" }, images: [image, { mimeType: "image/svg+xml", bytes: 900 }] } });
    expect(calls()["0:a"]).toMatchObject({ status: "done", result: "ok", images: [image, { mimeType: "image/svg+xml", bytes: 900 }] });
  });

  test("MCP commands send the config folder with the folder, never alone; the list keeps where its .mcp.json was read", async () => {
    const { client, ws } = await opened();
    const list = client.listMcpServers("/wt", "/p");
    const sent = ws.sent.at(-1)!;
    expect(sent).toMatchObject({ t: "mcp.list", cwd: "/wt", configCwd: "/p" });
    ws.serve({ t: "mcpServers", reqId: sent.reqId as string, project: "/p", root: "/wt", configRoot: "/p", servers: [] });
    expect(await list).toEqual({ servers: [], project: "/p", root: "/wt", configRoot: "/p" });
    void client.mcpTools("x", undefined, "/p").catch(() => {});
    expect(ws.sent.at(-1)).toEqual({ t: "mcp.tools", reqId: expect.any(String), name: "x" });
    for (const [send, t] of [
      [() => client.restartMcpServer("x", "/wt", "/p"), "mcp.restart"],
      [() => client.mcpTools("x", "/wt", "/p"), "mcp.tools"],
      [() => client.loginMcpServer("x", "/wt", "/p"), "mcp.login"],
      [() => client.logoutMcpServer("x", "/wt", "/p"), "mcp.logout"],
      [() => client.approveMcpServer("/wt", "x", "h", "/p"), "mcp.approveProject"],
      [() => client.revokeMcpServer("/wt", "x", "/p"), "mcp.revokeProject"],
    ] as const) {
      void (send as () => Promise<unknown>)().catch(() => {});
      expect(ws.sent.at(-1)).toMatchObject({ t, cwd: "/wt", configCwd: "/p" });
    }
  });
});
