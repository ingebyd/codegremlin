// Edge cases that a real daemon does not produce on demand: a scripted socket stands in for it.
import { afterEach, describe, expect, test } from "bun:test";
import type { ServerMessage } from "@code-gremlin/daemon/src/protocol.ts";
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

describe("edge cases", () => {
  test("a daemon from before M4: no connections in the state, and create with a connection is refused unsent", async () => {
    const { client, sockets } = scripted();
    client.start();
    sockets[0]!.open();
    const { connections: _c, defaultConnectionId: _d, ...old } = INIT as Extract<ServerMessage, { t: "init" }>;
    sockets[0]!.serve(old as ServerMessage);
    expect(client.getState().connections).toEqual({ loaded: false, list: [], defaultConnectionId: null });
    await expect(client.create({ cwd: "/p", prompt: "x", connectionId: "lm" })).rejects.toMatchObject({ error: { code: "unsupported_by_daemon" } });
    expect(sockets[0]!.sent.filter((m) => m.t === "create")).toEqual([]);
    // Without a connection it works as before.
    void client.create({ cwd: "/p", prompt: "x" }).catch(() => {});
    expect(sockets[0]!.sent.filter((m) => m.t === "create")).toHaveLength(1);
  });

  test("a socket that opens but never brings init times out into reconnecting", async () => {
    const { client, sockets } = scripted({ handshakeTimeoutMs: 30 });
    client.start();
    sockets[0]!.open();
    expect(sockets[0]!.sent).toEqual([{ t: "hello", token: "t" }]);
    await Bun.sleep(60);
    expect(client.getState().connection).toMatchObject({ status: "reconnecting", reason: "connection_lost" });
    expect(sockets[0]!.closedWith).toBe(1000);
  });

  test("init in time cancels the handshake timeout", async () => {
    const { client, sockets } = scripted({ handshakeTimeoutMs: 30 });
    client.start();
    sockets[0]!.open();
    sockets[0]!.serve(INIT);
    await Bun.sleep(60);
    expect(client.getState().connection).toEqual({ status: "connected" });
  });

  test("stop() from a subscriber during connecting opens no socket", () => {
    const { client, sockets } = scripted();
    client.subscribe(() => {
      if (client.getState().connection.status === "connecting") client.stop();
    });
    client.start();
    expect(sockets).toHaveLength(0);
    expect(client.getState().connection).toEqual({ status: "offline", reason: "stopped" });
  });

  test("tool calls of a stopped reply are not shown as running", async () => {
    const { client, sockets } = scripted();
    client.start();
    const ws = sockets[0]!;
    ws.open();
    ws.serve(INIT);
    const opened = client.open("s1");
    ws.serve({
      t: "snapshot",
      id: "s1",
      messages: [
        { role: "user", text: "go", timestamp: 1 },
        {
          role: "assistant",
          text: "",
          thinking: "",
          toolCalls: [{ id: "c1", name: "bash", args: { command: "ls" } }],
          error: { code: "aborted" },
          timestamp: 2,
        },
      ],
    });
    await opened;
    expect(client.getState().transcript!.toolCalls).toEqual({
      "1:c1": { key: "1:c1", id: "c1", messageIndex: 1, name: "bash", args: { command: "ls" }, status: "error" },
    });

    // The same live: a finished reply's call runs, a stopped one's does not.
    ws.serve({
      t: "message",
      id: "s1",
      message: { role: "assistant", text: "", thinking: "", toolCalls: [{ id: "c2", name: "read", args: {} }], timestamp: 3 },
    });
    ws.serve({
      t: "message",
      id: "s1",
      message: {
        role: "assistant",
        text: "",
        thinking: "",
        toolCalls: [{ id: "c3", name: "read", args: {} }],
        error: { code: "aborted" },
        timestamp: 4,
      },
    });
    const calls = client.getState().transcript!.toolCalls;
    expect(calls["2:c2"]!.status).toBe("running");
    expect(calls["3:c3"]!.status).toBe("error");
  });

  test("a reused tool call id gets its own entry and its own result", async () => {
    const { client, sockets } = scripted();
    client.start();
    const ws = sockets[0]!;
    ws.open();
    ws.serve(INIT);
    const call = (timestamp: number) => ({
      role: "assistant" as const,
      text: "",
      thinking: "",
      toolCalls: [{ id: "call_0", name: "bash", args: { n: timestamp } }],
      timestamp,
    });
    const result = (text: string, timestamp: number) => ({
      role: "toolResult" as const,
      toolCallId: "call_0",
      toolName: "bash",
      text,
      isError: false,
      timestamp,
    });
    const opened = client.open("s1");
    ws.serve({ t: "snapshot", id: "s1", messages: [call(1), result("first", 2)] });
    await opened;
    ws.serve({ t: "message", id: "s1", message: call(3) });
    let calls = client.getState().transcript!.toolCalls;
    expect(calls["0:call_0"]).toMatchObject({ status: "done", result: "first", args: { n: 1 } });
    expect(calls["2:call_0"]).toMatchObject({ status: "running", args: { n: 3 } });
    expect(calls["2:call_0"]!.result).toBeUndefined();
    ws.serve({ t: "message", id: "s1", message: result("second", 4) });
    calls = client.getState().transcript!.toolCalls;
    expect(calls["0:call_0"]!.result).toBe("first");
    expect(calls["2:call_0"]).toMatchObject({ status: "done", result: "second" });
  });

  // POLISH-069: some servers give all calls of one reply the id "" or repeat an id.
  test.each([
    ["two calls with blank ids", ["", ""]],
    ["three calls with blank ids", ["", "", ""]],
    ["three calls with a repeated id", ["dup", "dup", "dup"]],
  ] as const)("%s in one reply: a row and a result each, live and in a snapshot", async (_name, ids) => {
    const { client, sockets } = scripted();
    client.start();
    const ws = sockets[0]!;
    ws.open();
    ws.serve(INIT);
    const reply = { role: "assistant" as const, text: "", thinking: "", toolCalls: ids.map((id, n) => ({ id, name: "read", args: { n } })), timestamp: 1 };
    const result = (n: number) => ({ role: "toolResult" as const, toolCallId: ids[n]!, toolName: "read", text: `result ${n}`, isError: n === 1, timestamp: 2 + n });
    const id = ids[0]!;
    const keys = ids.map((_, n) => (n === 0 ? `0:${id}` : `0.${n}:${id}`));
    const expectAll = (done: number) => {
      const calls = client.getState().transcript!.toolCalls;
      expect(Object.keys(calls).sort()).toEqual([...keys].sort());
      keys.forEach((key, n) => {
        expect(calls[key]).toMatchObject({ key, id, args: { n }, status: n < done ? (n === 1 ? "error" : "done") : "running" });
        expect(calls[key]!.result).toBe(n < done ? `result ${n}` : undefined);
      });
    };
    // Live: the reply, then its results one by one.
    const opened = client.open("s1");
    ws.serve({ t: "snapshot", id: "s1", messages: [] });
    await opened;
    ws.serve({ t: "message", id: "s1", message: reply });
    expectAll(0);
    for (let n = 0; n < ids.length; n++) {
      ws.serve({ t: "message", id: "s1", message: result(n) });
      expectAll(n + 1);
    }
    // A snapshot (a reopen or a restarted daemon) pairs them the same way, also with a result missing.
    const reopened = client.open("s1");
    ws.serve({ t: "snapshot", id: "s1", messages: [reply, ...ids.slice(0, -1).map((_, n) => result(n))] });
    await reopened;
    expectAll(ids.length - 1);
    // A result cut for the model marks its own call (`resultIndex` counts tool results).
    ws.serve({ t: "message", id: "s1", message: result(ids.length - 1) });
    ws.serve({ t: "toolResultTruncated", id: "s1", toolCallId: id, resultIndex: 1, truncation: { totalChars: 20, removedChars: 10, removedLines: 2, removedImages: 0, window: 4096 } });
    const calls = client.getState().transcript!.toolCalls;
    expect(keys.map((k) => calls[k]!.truncated !== undefined)).toEqual(ids.map((_, n) => n === 1));
  });

  // POLISH-069: «nothing to compact» of an automatic compaction is dropped when the same step's results are cut.
  test("an automatic compaction that removed nothing is dropped by the cut of the same step, not by a later one", () => {
    const { client, sockets } = scripted();
    client.start();
    const ws = sockets[0]!;
    ws.open();
    ws.serve(INIT);
    const truncation = { totalChars: 20, removedChars: 10, removedLines: 2, removedImages: 0, window: 4096 };
    const cut = () => ws.serve({ t: "toolResultTruncated", id: "s1", toolCallId: "c1", resultIndex: 0, truncation });
    const failed = () => client.getState().compaction.failed["s1"]?.error.code;
    const end = (trigger: "auto" | "overflow" | "manual", error: { code: "nothing_to_compact" | "compaction_failed"; params?: Record<string, string> }) => {
      ws.serve({ t: "compactionStart", id: "s1", trigger, method: "summary", tokensBefore: 100, window: 4096 });
      ws.serve({ t: "compactionEnd", id: "s1", trigger, method: "summary", error });
    };
    for (const trigger of ["auto", "overflow"] as const) {
      end(trigger, { code: "nothing_to_compact" });
      expect(failed()).toBe("nothing_to_compact");
      cut();
      expect(failed()).toBeUndefined();
    }
    // Too little gain is the same outcome.
    end("auto", { code: "compaction_failed", params: { method: "summary", reason: "no_gain" } });
    cut();
    expect(failed()).toBeUndefined();
    // A real failure stays; so does the answer to the user's own `compact`.
    end("auto", { code: "compaction_failed", params: { method: "summary", reason: "llm_error" } });
    cut();
    expect(failed()).toBe("compaction_failed");
    end("manual", { code: "nothing_to_compact" });
    cut();
    expect(failed()).toBe("nothing_to_compact");
    // A message of the session between: the cut belongs to a later step, the line stays.
    end("auto", { code: "nothing_to_compact" });
    ws.serve({ t: "message", id: "s1", message: { role: "toolResult", toolCallId: "c1", toolName: "read", text: "x", isError: false, timestamp: 1 } });
    cut();
    expect(failed()).toBe("nothing_to_compact");
    // Jev fell back to a summary that found nothing: after the cut why Jev was not used stays (POLISH-070, codex round 2).
    const fallback = { from: "jev" as const, error: { code: "openrouter_no_key" as const } };
    ws.serve({ t: "compactionStart", id: "s1", trigger: "auto", method: "jev", tokensBefore: 100, window: 4096 });
    ws.serve({ t: "compactionEnd", id: "s1", trigger: "auto", method: "summary", error: { code: "nothing_to_compact" }, fallback });
    expect(client.getState().compaction.failed["s1"]?.onlyFallback).toBeUndefined();
    cut();
    expect(client.getState().compaction.failed["s1"]).toMatchObject({ error: { code: "nothing_to_compact" }, fallback, onlyFallback: true });
  });

  test("calls left without a result in a session that is no longer running are not running", async () => {
    const { client, sockets } = scripted();
    client.start();
    const ws = sockets[0]!;
    ws.open();
    const meta = (status: "running" | "stopped") => ({
      id: "s1",
      parentId: null,
      title: "t",
      repoRoot: "/p",
      cwd: "/p",
      branch: null,
      isolation: "in-place" as const,
      model: { connectionId: "local", modelId: "m" },
      permissionMode: "bypass" as const,
      status,
      recap: "",
      createdAt: 1,
      updatedAt: 1,
    });
    const snapshot: ServerMessage = {
      t: "snapshot",
      id: "s1",
      messages: [{ role: "assistant", text: "", thinking: "", toolCalls: [{ id: "c1", name: "bash", args: {} }], timestamp: 1 }],
    };
    // Restored after a crash: stopped, the call unanswered.
    ws.serve({ ...INIT, sessions: [meta("stopped")] } as ServerMessage);
    let opened = client.open("s1");
    ws.serve(snapshot);
    await opened;
    expect(client.getState().transcript!.toolCalls["0:c1"]!.status).toBe("error");

    // Running: the call is running until the session ends without its result.
    ws.serve({ t: "session", session: meta("running") });
    opened = client.open("s1");
    ws.serve(snapshot);
    await opened;
    expect(client.getState().transcript!.toolCalls["0:c1"]!.status).toBe("running");
    ws.serve({ t: "session", session: meta("stopped") });
    expect(client.getState().transcript!.toolCalls["0:c1"]!.status).toBe("error");
  });

  test("a closing socket takes no commands", () => {
    const { client, sockets } = scripted();
    client.start();
    const ws = sockets[0]!;
    ws.open();
    ws.serve(INIT);
    ws.readyState = 2; // CLOSING, before the close event
    client.prompt("s1", "hi");
    expect(ws.sent.filter((m) => m.t === "prompt")).toEqual([]);
    expect(client.getState().errors).toMatchObject([{ error: { code: "not_connected" }, command: "prompt" }]);
  });

  test("create acknowledged before a drop resolves only if the daemon still has the session", async () => {
    const { client, sockets } = scripted();
    client.start();
    let ws = sockets[0]!;
    ws.open();
    ws.serve(INIT);
    const kept = client.create({ cwd: "/p", prompt: "a" });
    const lost = client.create({ cwd: "/p", prompt: "b" });
    const [r1, r2] = ws.sent.filter((m) => m.t === "create").map((m) => m.reqId as string);
    ws.serve({ t: "created", reqId: r1!, id: "s-kept" });
    ws.serve({ t: "created", reqId: r2!, id: "s-lost" });
    // The link drops before either session event.
    ws.fireClose();
    client.reconnectNow();
    ws = sockets[1]!;
    ws.open();
    ws.serve({
      t: "init",
      sessions: [
        {
          id: "s-kept",
          parentId: null,
          title: "a",
          repoRoot: "/p",
          cwd: "/p",
          branch: null,
          isolation: "in-place",
          model: { connectionId: "local", modelId: "m" },
          permissionMode: "bypass",
          status: "done",
          recap: "",
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      models: [],
      defaultModel: null,
      llmUrl: "x",
      llmOnline: true,
      connections: [],
      defaultConnectionId: "local",
    });
    expect(await kept).toBe("s-kept");
    await expect(lost).rejects.toMatchObject({ error: { code: "connection_lost" } });
  });

  test("an unsettled rename is not evicted by many later commands", async () => {
    const { client, sockets } = scripted();
    client.start();
    const ws = sockets[0]!;
    ws.open();
    ws.serve(INIT);
    let settled = false;
    const renamed = client.rename("s1", "New").then(() => (settled = true));
    for (let i = 0; i < 150; i++) client.prompt("s1", "x");
    ws.serve({
      t: "session",
      session: {
        id: "s1",
        parentId: null,
        title: "New",
        repoRoot: "/p",
        cwd: "/p",
        branch: null,
        isolation: "in-place",
        model: { connectionId: "local", modelId: "m" },
        permissionMode: "bypass",
        status: "done",
        recap: "",
        createdAt: 1,
        updatedAt: 1,
      },
    });
    await renamed;
    expect(settled).toBe(true);
  });

  test("prompt and abort entries without replies are bounded", () => {
    const { client, sockets } = scripted();
    client.start();
    const ws = sockets[0]!;
    ws.open();
    ws.serve(INIT);
    for (let i = 0; i < 150; i++) client.prompt("s1", "x");
    const reqIds = ws.sent.filter((m) => m.t === "prompt").map((m) => m.reqId as string);
    // The oldest are forgotten: a late error for one is still shown, without the command.
    ws.serve({ t: "error", reqId: reqIds[0]!, code: "text_required" });
    ws.serve({ t: "error", reqId: reqIds[149]!, code: "text_required" });
    expect(client.getState().errors.map((e) => e.command)).toEqual([undefined, "prompt"]);
  });

  test("REL-242: a later command's answer does not settle an earlier prompt or resume: its late error keeps its request", async () => {
    const { client, sockets } = scripted();
    client.start();
    const ws = sockets[0]!;
    ws.open();
    ws.serve({ ...INIT, protocolVersion: 60 } as ServerMessage);
    // Held by the daemon behind a model change; the removal sent after it is answered first.
    const prompt = client.prompt("s1", "the draft")!;
    client.resume("s1");
    const resume = ws.sent.findLast((m) => m.t === "resume")!.reqId as string;
    const removed = client.removeWaiting("s1", "w1");
    const reqId = ws.sent.findLast((m) => m.t === "waiting.remove")!.reqId as string;
    ws.serve({ t: "waitingRemoved", reqId, id: "s1", waitingId: "w1", text: "other" });
    expect(await removed).toEqual({ text: "other", images: [] });
    ws.serve({ t: "error", reqId: prompt, code: "worktree_missing", params: { id: "s1" } });
    ws.serve({ t: "error", reqId: resume, code: "not_resumable", params: { id: "s1" } });
    expect(client.getState().errors).toMatchObject([
      { command: "prompt", sessionId: "s1", reqId: prompt },
      { command: "resume", sessionId: "s1", reqId: resume },
    ]);
  });

  test("a second delete of the same session shares the first one's outcome", async () => {
    const { client, sockets } = scripted();
    client.start();
    const ws = sockets[0]!;
    ws.open();
    ws.serve(INIT);
    const a = client.delete("s1");
    const b = client.delete("s1");
    expect(b).toBe(a);
    expect(ws.sent.filter((m) => m.t === "delete")).toHaveLength(1);
    ws.serve({ t: "sessionDeleted", id: "s1" });
    await a;

    // Settled: a new delete sends a new request.
    const c = client.delete("s1");
    expect(c).not.toBe(a);
    const reqId = ws.sent.filter((m) => m.t === "delete")[1]!.reqId as string;
    ws.serve({ t: "error", reqId, code: "unknown_session", params: { id: "s1" } });
    await expect(c).rejects.toMatchObject({ error: { code: "unknown_session" } });
    expect(client.getState().errors).toEqual([]);
  });

  test("a session id named like an Object.prototype key is not taken for a failed compaction (COMPACT-060)", () => {
    const { client, sockets } = scripted();
    client.start();
    const ws = sockets[0]!;
    ws.open();
    ws.serve(INIT);
    const before = client.getState();
    let updates = 0;
    client.subscribe(() => updates++);
    for (const id of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
      ws.serve({ t: "compactionStart", id, trigger: "auto", method: "summary", tokensBefore: 100, window: 1000 });
    }
    // No failure is kept under those ids: a start changes nothing.
    expect(updates).toBe(0);
    expect(client.getState()).toBe(before);
    // A real failure under such an id is kept, and its next start clears it.
    ws.serve({ t: "compactionEnd", id: "constructor", trigger: "manual", method: "summary", error: { code: "compaction_failed", params: { reason: "llm_error" } } } as ServerMessage);
    expect(Object.hasOwn(client.getState().compaction.failed, "constructor")).toBe(true);
    ws.serve({ t: "compactionStart", id: "constructor", trigger: "manual", method: "summary", tokensBefore: 100, window: 1000 });
    expect(client.getState().compaction.failed).toEqual({});
  });
});
