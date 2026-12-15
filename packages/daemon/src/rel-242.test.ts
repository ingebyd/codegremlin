// REL-242: findings of the 0.11.1 release review in the CLI: `--resume` with a daemon that does not confirm it, requests
// that ended before the resume was taken, and the probes of a daemon's port. Fake daemons, never a real LLM.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli, type CliCommand } from "./cli.ts";
import { DaemonWaitInterrupted, DaemonWaitTimeout, START_LOCK, ensureDaemon, portOpen } from "./cli-daemon.ts";
import { TEST_TOKEN } from "./testing/ws-client.ts";

type Sent = Record<string, unknown> & { t: string };
type RunCommand = Exclude<CliCommand, { kind: "help" | "version" }>;

let root: string;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "agent-rel242-")));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const meta = (id: string, status: string, extra: Record<string, unknown> = {}) => ({
  id,
  title: id,
  cwd: root,
  status,
  parentId: null,
  model: { connectionId: "lan", modelId: "m" },
  permissionMode: "ask",
  createdAt: 1,
  updatedAt: 1,
  recap: "",
  branch: null,
  ...extra,
});
const permission = (id: string) => ({ id, tool: "bash", args: { command: "ls" }, reasons: [], dangerous: false });

/** The CLI against a fake daemon of `protocolVersion`; `onResume` plays its events once a resume came. */
async function run(
  command: RunCommand,
  o: { protocolVersion: number; sessions: unknown[]; onResume?(send: (m: unknown) => void, reqId: string | undefined, close: () => void): void },
): Promise<{ code: number; received: Sent[]; out: string; err: string }> {
  const received: Sent[] = [];
  const fake = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (req, srv) => (srv.upgrade(req) ? undefined : new Response("no", { status: 400 })),
    websocket: {
      message(ws, raw) {
        const msg = JSON.parse(String(raw)) as Sent;
        received.push(msg);
        const send = (m: unknown) => void ws.send(JSON.stringify(m));
        if (msg.t === "hello") send({ t: "init", protocolVersion: o.protocolVersion, sessions: o.sessions, connections: [], defaultConnectionId: "lan", permissionRules: { default: "ask" } });
        if (msg.t === "resume") o.onResume?.(send, msg.reqId as string | undefined, () => ws.close());
      },
    },
  });
  let out = "";
  let err = "";
  try {
    const code = await runCli(command, { url: `ws://127.0.0.1:${fake.port}`, token: TEST_TOKEN, out: (s) => void (out += s), err: (s) => void (err += s) });
    return { code, received, out, err };
  } finally {
    fake.stop(true);
  }
}

const resume = (extra: Partial<Extract<RunCommand, { kind: "resume" }>> = {}): RunCommand => ({ kind: "resume", session: "S", waitTasks: true, ...extra });
const waitingChip = () => meta("C", "waiting", { parentId: "S", permissionRequest: permission("perm-1") });

describe("0.11.1 finding 4: --resume with a daemon that does not confirm it (protocol 56 or older)", () => {
  test("--json with a request already waiting: refused before the resume, nothing is answered", async () => {
    const { code, received, out, err } = await run(resume({ machine: "json", timeoutSec: 3 }), { protocolVersion: 56, sessions: [meta("S", "stopped"), waitingChip()] });
    expect(received.map((m) => m.t)).toEqual(["hello"]);
    expect(code).toBe(1);
    expect(err).toContain("this daemon is too old for --resume with --json");
    expect(JSON.parse(out.trim())).toMatchObject({ outcome: "error", errors: [{ code: "daemon_too_old", params: { flags: ["--resume", "--json"] } }] });
  });

  test("a request that comes after the resume is not answered either", async () => {
    const { code, received } = await run(resume({ machine: "json", timeoutSec: 3 }), {
      protocolVersion: 56,
      sessions: [meta("S", "stopped")],
      onResume: (send) => {
        send({ t: "session", session: meta("S", "running") });
        send({ t: "permissionRequest", id: "S", request: permission("perm-2") });
      },
    });
    expect(received.find((m) => m.t === "resume")).not.toHaveProperty("reqId");
    expect(received.some((m) => m.t === "permissionReply")).toBe(false);
    expect(code).toBe(1);
  });

  test("--answer is refused the same way", async () => {
    const { code, received, err } = await run(resume({ answer: "once" }), { protocolVersion: 56, sessions: [meta("S", "stopped"), waitingChip()] });
    expect(received.map((m) => m.t)).toEqual(["hello"]);
    expect(code).toBe(1);
    expect(err).toContain("--resume with --answer");
  });

  test("a run that answers nothing by itself resumes and shows the request as before", async () => {
    const { received, out } = await run(resume(), {
      protocolVersion: 56,
      sessions: [meta("S", "stopped"), waitingChip()],
      onResume: (send, _reqId, close) => {
        send({ t: "session", session: meta("S", "running") });
        setTimeout(close, 50);
      },
    });
    expect(received.map((m) => m.t)).toEqual(["hello", "resume"]);
    expect(out).toContain("ls");
  });
});

describe("0.11.1 finding 5: requests that ended before the resume was taken", () => {
  test("one another client answered is not answered again; one still waiting is", async () => {
    const { received } = await run(resume({ machine: "json", timeoutSec: 3 }), {
      protocolVersion: 60,
      sessions: [meta("S", "stopped"), waitingChip()],
      onResume: (send, reqId, close) => {
        send({ t: "permissionRequest", id: "C", request: permission("perm-2") });
        send({ t: "permissionRequest", id: "C", request: permission("perm-3") });
        send({ t: "permissionResolved", id: "C", requestId: "perm-1", outcome: "allowed" });
        send({ t: "permissionResolved", id: "C", requestId: "perm-2", outcome: "allowed" });
        send({ t: "resumed", reqId, id: "S" });
        setTimeout(close, 100);
      },
    });
    expect(received.filter((m) => m.t === "permissionReply").map((m) => m.requestId)).toEqual(["perm-3"]);
  });
});

describe("0.11.1 finding 6: a resume a stop dropped before it began", () => {
  test("the CLI ends with the aborted error instead of waiting", async () => {
    const { code, out } = await run(resume({ machine: "json", timeoutSec: 3 }), {
      protocolVersion: 60,
      sessions: [meta("S", "stopped")],
      onResume: (send, reqId) => send({ t: "error", reqId, code: "aborted" }),
    });
    expect(code).toBe(1);
    expect(JSON.parse(out.trim())).toMatchObject({ outcome: "error", errors: [{ code: "aborted" }] });
  });
});

describe("a `stopped` broadcast before the answer to the resume (codex round 1)", () => {
  test("is not the end of this run: the CLI waits for its own answer", async () => {
    const { code, out } = await run(resume({ machine: "json", timeoutSec: 3 }), {
      protocolVersion: 60,
      sessions: [meta("S", "stopped")],
      onResume: (send, reqId) => {
        // A model change being checked: the session again, still as its last run ended.
        send({ t: "session", session: meta("S", "stopped", { updatedAt: 2 }) });
        setTimeout(() => send({ t: "error", reqId, code: "aborted" }), 50);
      },
    });
    expect(code).toBe(1);
    expect(JSON.parse(out.trim())).toMatchObject({ errors: [{ code: "aborted" }] });
  });
});

test("protocol 59 says nothing of a dropped resume: the session's `stopped` ends the wait (codex round 2)", async () => {
  const { out } = await run(resume({ machine: "json", waitTasks: false, timeoutSec: 3 }), {
    protocolVersion: 59,
    sessions: [meta("S", "stopped")],
    onResume: (send) => send({ t: "session", session: meta("S", "stopped", { updatedAt: 2 }) }),
  });
  expect(JSON.parse(out.trim())).toMatchObject({ status: "stopped", errors: [] });
});

describe("0.11.1 finding 7: the probe of a daemon's port keeps to --timeout and Ctrl+C", () => {
  const env = () => ({ PATH: process.env.PATH, HOME: root, GREMLIN_HOME: root });
  /** A "daemon" that only writes a file when it starts: none may. */
  const command = () => ({ file: process.execPath, args: ["-e", `require("node:fs").writeFileSync(${JSON.stringify(join(root, "started"))}, "1")`] });
  const started = () => readFile(join(root, "started"), "utf8").then(() => true, () => false);
  const record = () => writeFile(join(root, "daemon.json"), JSON.stringify({ port: 9, pid: process.pid, token: "t", startedAt: 1 }));
  /** A port that never answers: the probe takes all the time it is given. */
  const silent = (asked: number[]) => (_port: number, timeoutMs: number, signal?: AbortSignal) => {
    asked.push(timeoutMs);
    return new Promise<boolean>((r) => {
      setTimeout(() => r(false), timeoutMs);
      signal?.addEventListener("abort", () => r(false));
    });
  };

  test("portOpen gives up and closes its socket on an abort, also before its connection is answered (codex round 1)", async () => {
    const srv = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("ok") });
    try {
      expect(await portOpen(srv.port!, 1000)).toBe(true);
      const ac = new AbortController();
      const asked = portOpen(srv.port!, 1000, ac.signal);
      ac.abort();
      expect(await asked).toBe(false);
      expect(await portOpen(srv.port!, 1000, ac.signal)).toBe(false);
    } finally {
      srv.stop(true);
    }
  });

  test("the probe gets only what is left, and the wait ends at the deadline with nothing started", async () => {
    await record();
    const asked: number[] = [];
    const at = Date.now();
    const e = await ensureDaemon({ env: env(), command: command(), deadline: at + 200, portOpen: silent(asked) }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(DaemonWaitTimeout);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toBeLessThanOrEqual(200);
    expect(Date.now() - at).toBeLessThan(800);
    expect(await started()).toBe(false);
  });

  test("Ctrl+C ends a running probe", async () => {
    await record();
    const ac = new AbortController();
    const at = Date.now();
    setTimeout(() => ac.abort(), 50);
    const e = await ensureDaemon({ env: env(), command: command(), signal: ac.signal, portOpen: silent([]) }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(DaemonWaitInterrupted);
    expect(Date.now() - at).toBeLessThan(800);
    expect(await started()).toBe(false);
  });

  test("Ctrl+C right before the start (its line is already printed): no daemon starts, the lock goes back", async () => {
    const ac = new AbortController();
    // The start reads the program only to spawn it: a process stopped at once would leave no trace of its own.
    let spawns = 0;
    const watched = { args: command().args, get file() { spawns++; return process.execPath; } };
    const e = await ensureDaemon({ env: env(), command: watched, signal: ac.signal, timeoutMs: 2000, note: () => ac.abort() }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(DaemonWaitInterrupted);
    expect(spawns).toBe(0);
    expect(await Bun.file(join(root, START_LOCK)).exists()).toBe(false);
  });
});
