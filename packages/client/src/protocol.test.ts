// POLISH-065: the daemon's protocol version against the client's. A scripted socket serves `init`
// (any version on demand); the last test runs against a real daemon.
import { afterEach, describe, expect, test } from "bun:test";
import { PROTOCOL_VERSION, type ServerMessage, type SessionMeta } from "@code-gremlin/daemon/src/protocol.ts";
import { DaemonClient, compareProtocol, supportsContextUsage, supportsChat, supportsRoles, supportsRoleSwitch, supportsScratch, supportsSetModel, supportsStartChip } from "./client.ts";
import type { SocketLike } from "./types.ts";
import { TEST_TOKEN, makeHome, startDaemon, waitFor } from "./testing/daemon.ts";

type Handler = (ev: { code: number; data: unknown }) => void;

class ScriptedSocket implements SocketLike {
  readyState = 0;
  readonly sent: Record<string, unknown>[] = [];
  private readonly handlers = new Map<string, Handler[]>();
  addEventListener(type: string, listener: Handler): void {
    this.handlers.set(type, [...(this.handlers.get(type) ?? []), listener]);
  }
  send(data: string): void {
    this.sent.push(JSON.parse(data));
  }
  close(): void {}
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
  serve(msg: unknown): void {
    this.fire("message", { code: 0, data: JSON.stringify(msg) });
  }
}

const clients: DaemonClient[] = [];
afterEach(() => {
  for (const c of clients.splice(0)) c.stop();
});

function scripted(protocolVersion = 3) {
  const sockets: ScriptedSocket[] = [];
  const client = new DaemonClient({
    port: 1,
    token: "t",
    backoff: { initialMs: 1 },
    protocolVersion,
    createSocket: () => {
      const s = new ScriptedSocket();
      sockets.push(s);
      return s;
    },
  });
  clients.push(client);
  return { client, sockets };
}

/** An `init` as the current daemon sends it, without the version. */
const BASE: Omit<Extract<ServerMessage, { t: "init" }>, "protocolVersion"> = {
  t: "init",
  sessions: [],
  models: [],
  defaultModel: null,
  llmUrl: "x",
  llmOnline: true,
  connections: [],
  defaultConnectionId: "local",
  permissionRules: { defaultMode: "auto", auto: { allow: [], deny: [] }, projects: [] },
};

/** A chip as the daemon announces it. */
const SESSION: SessionMeta = {
  id: "c1",
  parentId: "p1",
  title: "Chip",
  repoRoot: "/p",
  cwd: "/w/c1",
  branch: "agent/chip",
  isolation: "worktree",
  model: { connectionId: "local", modelId: "m" },
  permissionMode: "auto",
  status: "queued",
  recap: "",
  createdAt: 1,
  updatedAt: 1,
};

function connectWith(init: object, clientVersion = 3) {
  const { client, sockets } = scripted(clientVersion);
  client.start();
  sockets[0]!.open();
  sockets[0]!.serve(init);
  expect(client.getState().connection.status).toBe("connected");
  return { client, sockets };
}

describe("protocol version", () => {
  test("no init yet: no verdict", () => {
    const { client } = scripted();
    expect(client.getState().protocol).toBeNull();
    client.start();
    expect(client.getState().protocol).toBeNull();
  });

  test("the same version: match", () => {
    const { client } = connectWith({ ...BASE, protocolVersion: 3 });
    expect(client.getState().protocol).toEqual({ daemon: 3, client: 3, match: "match" });
  });

  test("an older daemon: daemon_outdated", () => {
    const { client } = connectWith({ ...BASE, protocolVersion: 2 });
    expect(client.getState().protocol).toEqual({ daemon: 2, client: 3, match: "daemon_outdated" });
  });

  test("a newer daemon: app_outdated", () => {
    const { client } = connectWith({ ...BASE, protocolVersion: 4 });
    expect(client.getState().protocol).toEqual({ daemon: 4, client: 3, match: "app_outdated" });
  });

  test("no version (a daemon from before POLISH-065) counts as older", () => {
    const { client } = connectWith(BASE);
    expect(client.getState().protocol).toEqual({ daemon: null, client: 3, match: "daemon_outdated" });
  });

  test("a version that is not a whole number counts as none", () => {
    for (const v of ["3", 3.5, null, -Infinity, Number.MAX_SAFE_INTEGER + 2]) {
      expect(compareProtocol(v, 3)).toEqual({ daemon: null, client: 3, match: "daemon_outdated" });
    }
    expect(compareProtocol(0, 1)).toEqual({ daemon: 0, client: 1, match: "daemon_outdated" });
  });

  test("the verdict stays while the link is down and follows the daemon after a reconnect", async () => {
    const { client, sockets } = connectWith(BASE);
    sockets[0]!.fireClose();
    expect(client.getState().connection.status).toBe("reconnecting");
    expect(client.getState().protocol?.match).toBe("daemon_outdated");
    // The restarted daemon is the current one.
    await new Promise((r) => setTimeout(r, 20));
    sockets[1]!.open();
    sockets[1]!.serve({ ...BASE, protocolVersion: 3 });
    expect(client.getState().protocol).toEqual({ daemon: 3, client: 3, match: "match" });
  });

  test("a daemon without permission rules: create with a mode is refused unsent, without one it goes", async () => {
    const { permissionRules: _p, ...old } = BASE;
    const { client, sockets } = connectWith(old);
    expect(client.getState().permissionRules).toBeNull();
    await expect(client.create({ cwd: "/p", prompt: "x", permissionMode: "ask" })).rejects.toMatchObject({ error: { code: "unsupported_by_daemon" } });
    expect(sockets[0]!.sent.filter((m) => m.t === "create")).toEqual([]);
    void client.create({ cwd: "/p", prompt: "x" }).catch(() => {});
    expect(sockets[0]!.sent.filter((m) => m.t === "create")).toHaveLength(1);
  });

  test("a connection's kind goes only to a daemon of protocol 2 or newer (POLISH-070, codex round 2)", async () => {
    for (const version of [undefined, 1]) {
      const { client, sockets } = connectWith(version === undefined ? BASE : { ...BASE, protocolVersion: version });
      await expect(client.addConnection({ type: "openai-compatible", url: "http://192.168.1.5:8080/v1", kind: "local" })).rejects.toMatchObject({ error: { code: "unsupported_by_daemon" } });
      await expect(client.updateConnection("lan", { kind: null })).rejects.toMatchObject({ error: { code: "unsupported_by_daemon" } });
      // Without a kind the command goes as before.
      void client.updateConnection("lan", { name: "LAN" }).catch(() => {});
      expect(sockets[0]!.sent.filter((m) => m.t === "connections.add" || m.t === "connections.update")).toMatchObject([{ t: "connections.update", changes: { name: "LAN" } }]);
    }
    const { client, sockets } = connectWith({ ...BASE, protocolVersion: 2 });
    void client.addConnection({ type: "openai-compatible", url: "http://192.168.1.5:8080/v1", kind: "local" }).catch(() => {});
    expect(sockets[0]!.sent.filter((m) => m.t === "connections.add")).toMatchObject([{ connection: { kind: "local" } }]);
  });

  test("a chat session goes only to a daemon of protocol 18 or newer (POLISH-113)", async () => {
    for (const version of [undefined, 3, 17]) {
      const { client, sockets } = connectWith(version === undefined ? BASE : { ...BASE, protocolVersion: version });
      expect(supportsChat(client.getState().protocol)).toBe(false);
      await expect(client.create({ chat: true, prompt: "x" })).rejects.toMatchObject({ error: { code: "unsupported_by_daemon" } });
      expect(sockets[0]!.sent.filter((m) => m.t === "create")).toEqual([]);
    }
    const { client, sockets } = connectWith({ ...BASE, protocolVersion: 18 });
    expect(supportsChat(client.getState().protocol)).toBe(true);
    void client.create({ chat: true, cwd: "/ignored", prompt: "x" }).catch(() => {});
    const [sent] = sockets[0]!.sent.filter((m) => m.t === "create");
    expect(sent).toMatchObject({ chat: true, cwd: "", prompt: "x" });
    expect((sent as { scratch?: boolean }).scratch).toBeUndefined();
  });

  test("a session without a folder goes only to a daemon of protocol 3 or newer (POLISH-078)", async () => {
    for (const version of [undefined, 1, 2]) {
      const { client, sockets } = connectWith(version === undefined ? BASE : { ...BASE, protocolVersion: version });
      expect(supportsScratch(client.getState().protocol)).toBe(false);
      await expect(client.create({ scratch: true, prompt: "x" })).rejects.toMatchObject({ error: { code: "unsupported_by_daemon" } });
      expect(sockets[0]!.sent.filter((m) => m.t === "create")).toEqual([]);
    }
    const { client, sockets } = connectWith({ ...BASE, protocolVersion: 3 });
    expect(supportsScratch(client.getState().protocol)).toBe(true);
    // `cwd` goes empty, whatever was given.
    void client.create({ scratch: true, cwd: "/ignored", prompt: "x" }).catch(() => {});
    expect(sockets[0]!.sent.filter((m) => m.t === "create")).toMatchObject([{ scratch: true, cwd: "", prompt: "x" }]);
    // The delete of one sends the confirmation of its folder.
    void client.delete("x1", { removeScratch: true }).catch(() => {});
    expect(sockets[0]!.sent.filter((m) => m.t === "delete")).toMatchObject([{ id: "x1", removeScratch: true }]);
    // A project session still needs its folder at compile time.
    // @ts-expect-error: `cwd` is required without `scratch`
    void client.create({ prompt: "x" }).catch(() => {});
  });

  test("a chip by hand goes only to a daemon of protocol 4 or newer (POLISH-080)", async () => {
    for (const version of [undefined, 1, 2, 3]) {
      const { client, sockets } = connectWith(version === undefined ? BASE : { ...BASE, protocolVersion: version }, 4);
      expect(supportsStartChip(client.getState().protocol)).toBe(false);
      await expect(client.startChip("p1", "quote", "text")).rejects.toMatchObject({ command: "startChip", error: { code: "unsupported_by_daemon" } });
      expect(sockets[0]!.sent.filter((m) => m.t === "startChip")).toEqual([]);
    }
    const { client, sockets } = connectWith({ ...BASE, protocolVersion: 4 }, 4);
    expect(supportsStartChip(client.getState().protocol)).toBe(true);
    const started = client.startChip("p1", "quote", "");
    const [sent] = sockets[0]!.sent.filter((m) => m.t === "startChip");
    expect(sent).toMatchObject({ t: "startChip", id: "p1", quote: "quote", text: "" });
    // Resolved once the chip is in the sessions, after `created`.
    sockets[0]!.serve({ t: "created", reqId: sent!.reqId, id: "c1" });
    sockets[0]!.serve({ t: "session", session: { ...SESSION, id: "c1", parentId: "p1" } });
    expect(await started).toBe("c1");
    // A lost link rejects as `startChip`.
    const lost = client.startChip("p1", "q", "");
    sockets[0]!.fireClose();
    await expect(lost).rejects.toMatchObject({ command: "startChip", error: { code: "connection_lost" } });
  });

  test("roles go only to a daemon of protocol 46 or newer (ROLE-186): setRole and create with a role", async () => {
    const { client, sockets } = connectWith({ ...BASE, protocolVersion: 45 }, 46);
    expect(supportsRoles(client.getState().protocol)).toBe(false);
    expect(client.getState().roles).toBeNull();
    await expect(client.setRole("c1", "reviewer")).rejects.toMatchObject({ command: "setRole", error: { code: "unsupported_by_daemon" } });
    await expect(client.create({ cwd: "/p", prompt: "hi", role: "reviewer" })).rejects.toMatchObject({ command: "create", error: { code: "unsupported_by_daemon" } });
    expect(sockets[0]!.sent.filter((m) => m.t === "setRole" || m.t === "create")).toEqual([]);
    const now = connectWith({ ...BASE, protocolVersion: 46 }, 46);
    expect(supportsRoles(now.client.getState().protocol)).toBe(true);
    const changed = now.client.setRole("c1", "reviewer");
    const [sent] = now.sockets[0]!.sent.filter((m) => m.t === "setRole");
    expect(sent).toMatchObject({ t: "setRole", id: "c1", role: "reviewer" });
    now.sockets[0]!.serve({ t: "roleSet", reqId: sent!.reqId, id: "c1", role: "coder", pending: true });
    expect(await changed).toEqual({ role: "coder", pending: true });
  });

  test("the agent's role switch is answered only to a daemon of protocol 47 or newer (ROLE-197)", async () => {
    const { client, sockets } = connectWith({ ...BASE, protocolVersion: 46 }, 47);
    expect(supportsRoleSwitch(client.getState().protocol)).toBe(false);
    await expect(client.roleSwitchReply("c1", "r1", "yes")).rejects.toMatchObject({ command: "roleSwitchReply", error: { code: "unsupported_by_daemon" } });
    expect(sockets[0]!.sent.filter((m) => m.t === "roleSwitchReply")).toEqual([]);
    const now = connectWith({ ...BASE, protocolVersion: 47 }, 47);
    expect(supportsRoleSwitch(now.client.getState().protocol)).toBe(true);
    const yes = now.client.roleSwitchReply("c1", "r1", "yes");
    expect(now.sockets[0]!.sent.filter((m) => m.t === "roleSwitchReply")).toEqual([expect.objectContaining({ t: "roleSwitchReply", id: "c1", requestId: "r1", decision: "yes" })]);
    now.sockets[0]!.serve({ t: "roleSwitchResolved", id: "c1", requestId: "r1", outcome: "yes" });
    await yes;
    // The same answer again: the daemon tells only this client that it was taken.
    const again = now.client.roleSwitchReply("c1", "r1", "yes");
    now.sockets[0]!.serve({ t: "roleSwitchResolved", id: "c1", requestId: "r1", outcome: "yes" });
    await again;
    // Another client's other answer is not ours: ours fails by its own error; a stop makes it gone.
    const no = now.client.roleSwitchReply("c1", "r2", "no");
    now.sockets[0]!.serve({ t: "roleSwitchResolved", id: "c1", requestId: "r2", outcome: "aborted" });
    await expect(no).rejects.toMatchObject({ command: "roleSwitchReply", error: { code: "role_switch_request_gone" } });
    // A yes taken but not applied: the role became unavailable meanwhile (ROLE-199).
    const late = now.client.roleSwitchReply("c1", "r3", "yes");
    const unavailable = { role: "orchestrator", reason: "small_model", window: 8192, minWindow: 32768 } as const;
    now.sockets[0]!.serve({ t: "roleSwitchResolved", id: "c1", requestId: "r3", outcome: "yes", unavailable });
    await expect(late).rejects.toMatchObject({ command: "roleSwitchReply", error: { code: "role_unavailable", params: unavailable } });
  });

  test("a model change of an open session goes only to a daemon of protocol 6 or newer (POLISH-085)", async () => {
    for (const version of [undefined, 1, 4, 5]) {
      const { client, sockets } = connectWith(version === undefined ? BASE : { ...BASE, protocolVersion: version }, 6);
      expect(supportsSetModel(client.getState().protocol)).toBe(false);
      await expect(client.setModel("c1", { connectionId: "local", modelId: "m2" })).rejects.toMatchObject({ command: "setModel", error: { code: "unsupported_by_daemon" } });
      expect(sockets[0]!.sent.filter((m) => m.t === "setModel")).toEqual([]);
    }
    const { client, sockets } = connectWith({ ...BASE, protocolVersion: 6 }, 6);
    expect(supportsSetModel(client.getState().protocol)).toBe(true);
    const changed = client.setModel("c1", { connectionId: "cloud", modelId: "m2" });
    const [sent] = sockets[0]!.sent.filter((m) => m.t === "setModel");
    expect(sent).toMatchObject({ t: "setModel", id: "c1", connectionId: "cloud", modelId: "m2" });
    sockets[0]!.serve({ t: "modelSet", reqId: sent!.reqId, id: "c1", model: { connectionId: "local", modelId: "m" }, pending: true });
    expect(await changed).toEqual({ model: { connectionId: "local", modelId: "m" }, pending: true });
    // An error rejects with its code and params.
    const refused = client.setModel("c1", { connectionId: "cloud", modelId: "nope" });
    const second = sockets[0]!.sent.filter((m) => m.t === "setModel")[1]!;
    sockets[0]!.serve({ t: "error", reqId: second.reqId, code: "model_not_found", params: { connectionId: "cloud", modelId: "nope" } });
    await expect(refused).rejects.toMatchObject({ command: "setModel", error: { code: "model_not_found", params: { connectionId: "cloud", modelId: "nope" } } });
    // A lost link rejects as `setModel`.
    const lost = client.setModel("c1", { connectionId: "local", modelId: "m3" });
    sockets[0]!.fireClose();
    await expect(lost).rejects.toMatchObject({ command: "setModel", error: { code: "connection_lost" } });
  });

  test("the context fill: in the session and from its contextUsage event, from protocol 7 (PANEL-090)", () => {
    for (const version of [undefined, 5, 6]) {
      const { client } = connectWith(version === undefined ? BASE : { ...BASE, protocolVersion: version }, 7);
      expect(supportsContextUsage(client.getState().protocol)).toBe(false);
    }
    const context = {
      window: 1000,
      tokens: 300,
      threshold: 80,
      autoCompactAt: 800,
      categories: { messages: 100, toolOutput: 100, tools: 50, mcpTools: 0, systemPrompt: 50, buffer: 200, free: 500 },
    };
    const { client, sockets } = connectWith({ ...BASE, protocolVersion: 7, sessions: [{ ...SESSION, context }] }, 7);
    expect(supportsContextUsage(client.getState().protocol)).toBe(true);
    expect(client.getState().sessions[0]!.context).toEqual(context);
    const next = { ...context, tokens: 400, categories: { ...context.categories, messages: 200, free: 400 } };
    sockets[0]!.serve({ t: "contextUsage", id: "c1", context: next });
    expect(client.getState().sessions[0]!.context).toEqual(next);
    expect(client.getState().sessions[0]!.title).toBe("Chip");
    // An unknown session: nothing changes.
    const before = client.getState().sessions;
    sockets[0]!.serve({ t: "contextUsage", id: "nope", context });
    expect(client.getState().sessions).toBe(before);
  });

  test("a daemon with permission rules takes the mode", () => {
    const { client, sockets } = connectWith(BASE);
    void client.create({ cwd: "/p", prompt: "x", permissionMode: "ask" }).catch(() => {});
    expect(sockets[0]!.sent.filter((m) => m.t === "create")).toMatchObject([{ permissionMode: "ask" }]);
  });

  test("the real daemon sends PROTOCOL_VERSION: a default client sees a match", async () => {
    const home = await makeHome();
    const saved = process.env.GREMLIN_HOME;
    process.env.GREMLIN_HOME = home.home;
    let d: Awaited<ReturnType<typeof startDaemon>> | undefined;
    try {
      d = await startDaemon(home, 0);
      const client = new DaemonClient({ port: d.port, token: TEST_TOKEN });
      clients.push(client);
      client.start();
      await waitFor(client, (s) => s.connection.status === "connected", "connected");
      expect(client.getState().protocol).toEqual({ daemon: PROTOCOL_VERSION, client: PROTOCOL_VERSION, match: "match" });
    } finally {
      // Each step on its own: a failed stop still restores the environment and removes the home.
      await d?.stop().catch(() => {});
      if (saved === undefined) delete process.env.GREMLIN_HOME;
      else process.env.GREMLIN_HOME = saved;
      await home.dispose();
    }
  });
});

describe("web data in the context (protocol 31, WEB-137)", () => {
  test("a session's webTaint arrives with init and with session events, and goes when the daemon drops it", () => {
    const via = { kind: "chip" as const, sessionId: "c2", title: "Reader" };
    const tainted: SessionMeta = { ...SESSION, webTaint: [{ kind: "fetch", domain: "site.test", via }] };
    const { client, sockets } = connectWith({ ...BASE, protocolVersion: 31, sessions: [tainted] }, 31);
    expect(client.getState().sessions[0]!.webTaint).toEqual([{ kind: "fetch", domain: "site.test", via }]);
    sockets[0]!.serve({ t: "session", session: { ...SESSION, webTaint: [{ kind: "search", query: "q" }] } });
    expect(client.getState().sessions[0]!.webTaint).toEqual([{ kind: "search", query: "q" }]);
    sockets[0]!.serve({ t: "session", session: SESSION });
    expect(client.getState().sessions[0]!.webTaint).toBeUndefined();
  });
});
