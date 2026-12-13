// @vitest-environment node
// REL-240: before the app replaces an older daemon it asks it to drain (protocol 56), or, for an older daemon, counts the
// other processes connected to it. The drain exchange runs on a fake socket; the client count on real sockets and lsof.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer, type Server } from "node:net";
import { afterEach, expect, test } from "vitest";
import { PROTOCOL_VERSION } from "@code-gremlin/client";
import { drainDaemon, foreignClients, gitDescendants, type DrainSocket } from "./daemonDrain";

type Listener = (ev: { data?: unknown }) => void;

/** A socket whose daemon side is `reply`: it gets each sent message and answers through `emit`. */
function fakeSocket(reply: (msg: Record<string, unknown>, emit: (type: string, data?: unknown) => void) => void) {
  const listeners = new Map<string, Listener[]>();
  const sent: Record<string, unknown>[] = [];
  let closed = 0;
  const emit = (type: string, data?: unknown) => {
    for (const l of listeners.get(type) ?? []) l(data === undefined ? {} : { data: JSON.stringify(data) });
  };
  const socket: DrainSocket = {
    addEventListener: (type, listener) => listeners.set(type, [...(listeners.get(type) ?? []), listener]),
    send: (data) => {
      const msg = JSON.parse(data) as Record<string, unknown>;
      sent.push(msg);
      queueMicrotask(() => reply(msg, emit));
    },
    close: () => {
      closed++;
    },
  };
  queueMicrotask(() => emit("open"));
  return { socket, sent, closedCount: () => closed };
}

test("protocol 56: hello, drain; ok keeps the socket open until release", async () => {
  const fake = fakeSocket((msg, emit) => {
    if (msg.t === "hello") emit("message", { t: "init", protocolVersion: PROTOCOL_VERSION });
    if (msg.t === "drain") emit("message", { t: "drained", reqId: msg.reqId, ok: true });
  });
  const result = await drainDaemon({ port: 1, token: "tok" }, { connect: () => fake.socket });
  expect(result.kind).toBe("drained");
  expect(fake.sent.map((m) => m.t)).toEqual(["hello", "drain"]);
  expect(fake.sent[0]).toMatchObject({ token: "tok" });
  expect(fake.closedCount()).toBe(0);
  if (result.kind === "drained") result.release();
  expect(fake.closedCount()).toBe(1);
});

test("protocol 56 with work in progress: busy, the socket is closed", async () => {
  const fake = fakeSocket((msg, emit) => {
    if (msg.t === "hello") emit("message", { t: "init", protocolVersion: PROTOCOL_VERSION });
    if (msg.t === "drain") emit("message", { t: "drained", reqId: msg.reqId, ok: false });
  });
  expect(await drainDaemon({ port: 1, token: "t" }, { connect: () => fake.socket })).toEqual({ kind: "busy" });
  expect(fake.closedCount()).toBe(1);
});

test("an older daemon (protocol 55) is never sent drain: unsupported", async () => {
  const fake = fakeSocket((msg, emit) => {
    if (msg.t === "hello") emit("message", { t: "init", protocolVersion: 55 });
  });
  expect(await drainDaemon({ port: 1, token: "t" }, { connect: () => fake.socket })).toEqual({ kind: "unsupported" });
  expect(fake.sent.map((m) => m.t)).toEqual(["hello"]);
});

test("refused, closed or silent: failed, never drained", async () => {
  const closing = fakeSocket((_msg, emit) => emit("close"));
  expect((await drainDaemon({ port: 1, token: "t" }, { connect: () => closing.socket })).kind).toBe("failed");
  const silent = fakeSocket(() => {});
  expect(await drainDaemon({ port: 1, token: "t" }, { connect: () => silent.socket, timeoutMs: 50 })).toEqual({ kind: "failed", reason: "timeout" });
  const thrown = await drainDaemon({ port: 1, token: "t" }, {
    connect: () => {
      throw new Error("no socket");
    },
  });
  expect(thrown).toEqual({ kind: "failed", reason: "no socket" });
});

test("foreignClients: parses lsof, counts other processes once, skips own ones; an lsof error is unknown", async () => {
  const out = ["p100", "f20", "n127.0.0.1:51000->127.0.0.1:7000", "f21", "n127.0.0.1:51001->127.0.0.1:7000", "p200", "n127.0.0.1:51002->127.0.0.1:7000", "p300", "n127.0.0.1:7000->127.0.0.1:51003", ""].join("\n");
  expect(await foreignClients(7000, [], async () => out)).toBe(2);
  expect(await foreignClients(7000, [200], async () => out)).toBe(1);
  expect(
    await foreignClients(7000, [], async () => {
      throw new Error("no lsof");
    }),
  ).toBeNull();
});

let server: Server | undefined;
afterEach(() => server?.close());

test("foreignClients on real sockets: a client process is seen, this process is not", async () => {
  server = createServer(() => {});
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as { port: number }).port;
  expect(await foreignClients(port, [process.pid])).toBe(0);
  const client = spawn(process.execPath, ["-e", `require("net").connect(${port}, "127.0.0.1"); setInterval(() => {}, 1000)`], { stdio: "ignore" });
  try {
    let seen = 0;
    for (let i = 0; i < 50 && seen === 0; i++) {
      await new Promise((r) => setTimeout(r, 100));
      seen = (await foreignClients(port, [process.pid])) ?? -1;
    }
    expect(seen).toBe(1);
    expect(await foreignClients(port, [process.pid, client.pid!])).toBe(0);
  } finally {
    client.kill("SIGKILL");
  }
});

test("gitDescendants: counts git and git-* under the pid, children of children too; others and other trees not", async () => {
  const ps = ["  10     1 /usr/bin/bun", "  11    10 /usr/bin/git", "  12    11 /usr/libexec/git-core/git-remote-https", "  13    10 /bin/sh", "  14    13 git", "  15     1 /usr/bin/git", "  16    10 /usr/local/bin/gitk-ish-not"].join("\n");
  expect(await gitDescendants(10, async () => ps)).toBe(3);
  expect(await gitDescendants(13, async () => ps)).toBe(1);
  expect(await gitDescendants(99, async () => ps)).toBe(0);
  expect(
    await gitDescendants(10, async () => {
      throw new Error("no ps");
    }),
  ).toBeNull();
});

test("gitDescendants on real processes: a git waiting on its input under a child is seen", async () => {
  const parent = spawn(process.execPath, ["-e", `require("child_process").spawn("git", ["hash-object", "--stdin"], { stdio: ["pipe", "ignore", "ignore"] }); setInterval(() => {}, 1000)`], { stdio: "ignore" });
  try {
    let seen = 0;
    for (let i = 0; i < 50 && seen === 0; i++) {
      await new Promise((r) => setTimeout(r, 100));
      seen = (await gitDescendants(parent.pid!)) ?? -1;
    }
    expect(seen).toBe(1);
  } finally {
    parent.kill("SIGKILL");
  }
});
