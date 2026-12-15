// CLI-234: the CLI uses a live daemon.json, else starts the daemon headless (detached, a fresh token and port, the app's
// origin) and waits for its daemon.json; and the compiled entry (bin.ts) dispatches `cli` to the CLI.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CliError, connectDaemon, main } from "./cli.ts";
import { APP_ORIGIN, DEV_APP_ORIGIN, DaemonStartError, DaemonWaitInterrupted, DaemonWaitTimeout, HEADLESS_LOG, START_LOCK, ensureDaemon, takeLockWithin, ownDaemonCommand, daemonFileOf, type DaemonCommand } from "./cli-daemon.ts";
import { claimDaemonLock, takeStartLock } from "./start-lock.ts";
import { readDaemonInfo, writeDaemonInfo } from "./daemon-info.ts";
import { endOwn } from "./testing/shell.ts";
import { PROTOCOL_VERSION } from "./protocol.ts";
import { appVersion } from "./version.ts";

/**
 * A stand-in daemon: listens on GREMLIN_PORT, writes daemon.json with its pid and GREMLIN_TOKEN, appends what it was
 * started with to `starts.jsonl`, and runs until killed. `FAKE_EXIT` makes it fail before it publishes anything.
 */
const FAKE_DAEMON = `
import { appendFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
const home = process.env.GREMLIN_HOME;
if (process.env.FAKE_EXIT) { console.error("fake daemon: cannot start"); process.exit(3); }
// The lock as the daemon finds it, once its launcher has handed it over (bounded: null after 2 s).
const readLock = () => { try { return require("node:fs").readFileSync(join(home, "daemon-start.lock"), "utf8"); } catch { return null; } };
let lockNow = readLock();
for (let i = 0; i < 100 && lockNow !== String(process.pid); i++) { await Bun.sleep(20); lockNow = readLock(); }
const pgid = execFileSync("ps", ["-o", "pgid=", "-p", String(process.pid)]).toString().trim();
appendFileSync(join(home, "starts.jsonl"), JSON.stringify({
  pid: process.pid, seenAt: Date.now(), pgid, cwd: process.cwd(), token: process.env.GREMLIN_TOKEN, port: process.env.GREMLIN_PORT,
  origins: process.env.GREMLIN_ALLOWED_ORIGINS, extra: process.env.FAKE_EXTRA, home, lock: lockNow, idle: process.env.GREMLIN_IDLE_EXIT_MS,
}) + "\\n");
const server = Bun.serve({ port: Number(process.env.GREMLIN_PORT), hostname: "127.0.0.1", fetch: () => new Response("fake") });
await Bun.sleep(Number(process.env.FAKE_DELAY ?? 0));
const tmp = join(home, ".daemon-fake.tmp");
writeFileSync(tmp, JSON.stringify({ port: server.port, pid: process.pid, token: process.env.GREMLIN_TOKEN, startedAt: Date.now() }));
renameSync(tmp, join(home, "daemon.json"));
console.log("fake daemon listening");
setInterval(() => {}, 1 << 30);
`;

let base: string;
let home: string;
let fake: DaemonCommand;
const pids: { pid: number; seenAt: number }[] = [];

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "cli-daemon-"));
  home = join(base, "home");
  await mkdir(home);
  const script = join(base, "fake-daemon.ts");
  await writeFile(script, FAKE_DAEMON);
  fake = { file: process.execPath, args: [script] };
});

afterEach(async () => {
  // Every daemon this file started, never anything else.
  for (const p of [...pids.splice(0), ...(await starts().catch(() => []))]) await endOwn(p.pid, p.seenAt);
  await rm(base, { recursive: true, force: true });
});

interface Start {
  pid: number;
  seenAt: number;
  pgid: string;
  cwd: string;
  token: string;
  port: string;
  origins: string;
  extra?: string;
  home: string;
  lock: string | null;
  idle?: string;
}

async function starts(): Promise<Start[]> {
  const text = await readFile(join(home, "starts.jsonl"), "utf8").catch(() => "");
  return text
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Start);
}

/** The environment of a CLI run: only what the test sets, never the user's GREMLIN_* values. */
function cliEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return { PATH: process.env.PATH, HOME: base, GREMLIN_HOME: home, FAKE_EXTRA: "kept", ...extra };
}

/** A pid that belonged to a process that has exited. */
async function deadPid(): Promise<number> {
  const p = Bun.spawn(["true"]);
  await p.exited;
  return p.pid;
}

test("cleanup ends a process by its number only when it is the one the test saw", async () => {
  const p = Bun.spawn(["sleep", "30"]);
  // The number was seen ten seconds before this process started: another one had it then.
  expect(await endOwn(p.pid, Date.now() - 10_000)).toBe(false);
  expect(p.exitCode ?? p.signalCode).toBeNull();
  expect(await endOwn(p.pid, Date.now())).toBe(true);
  await p.exited;
  expect(await endOwn(p.pid, Date.now())).toBe(false);
});

describe("ensureDaemon", () => {
  test("no daemon.json: starts the daemon detached with a fresh token, a free port and the app's origin", async () => {
    const notes: string[] = [];
    const { info, started } = await ensureDaemon({ env: cliEnv(), command: fake, note: (l) => notes.push(l) });
    expect(started).toBe(true);
    expect(notes).toEqual([`gremlin: no daemon is running, starting one (${join(home, "daemon.json")})`]);
    const [s, ...more] = await starts();
    expect(more).toEqual([]);
    expect(info.pid).toBe(s!.pid);
    expect(info.token).toBe(s!.token);
    expect(s!.token).toMatch(/^[0-9a-f]{64}$/);
    expect(Number(s!.port)).toBe(info.port);
    expect(s!.origins).toBe(APP_ORIGIN);
    // It stops after 30 minutes with no client and no work (user decision 2026-12-13).
    expect(s!.idle).toBe(String(30 * 60 * 1000));
    // The rest of the CLI's environment goes along, as the app passes its own.
    expect(s!.extra).toBe("kept");
    // Its own process group: Ctrl+C in the CLI's terminal does not stop it.
    expect(s!.pgid).toBe(String(s!.pid));
    expect(s!.cwd).toEndWith("/home");
    expect(await readFile(join(home, HEADLESS_LOG), "utf8")).toContain("fake daemon listening");
    // The lock stays with the daemon, which removes it when it stops.
    expect(await readFile(join(home, START_LOCK), "utf8")).toBe(String(info.pid));
  });

  test("a live daemon.json is reused: nothing starts", async () => {
    const first = await ensureDaemon({ env: cliEnv(), command: fake });
    const second = await ensureDaemon({ env: cliEnv(), command: { file: "/nonexistent/daemon", args: [] } });
    expect(second).toEqual({ info: first.info, started: false });
    expect(await starts()).toHaveLength(1);
  });

  test("a stale daemon.json (process gone, or a live pid with nothing on the port) starts a new daemon", async () => {
    await writeDaemonInfo(join(home, "daemon.json"), { port: 1, pid: await deadPid(), token: "old", startedAt: 1 });
    const a = await ensureDaemon({ env: cliEnv(), command: fake });
    expect(a.started).toBe(true);
    expect(a.info.token).not.toBe("old");
    expect(await endOwn(a.info.pid, a.info.startedAt)).toBe(true);
    await Bun.sleep(100);

    // The pid is alive (this test process) but nothing listens on the port: the pid was given to another process.
    await writeDaemonInfo(join(home, "daemon.json"), { port: 1, pid: process.pid, token: "old", startedAt: 1 });
    const b = await ensureDaemon({ env: cliEnv(), command: fake });
    expect(b.started).toBe(true);
    expect(b.info.pid).not.toBe(process.pid);
    expect(await starts()).toHaveLength(2);
  });

  test("a broken daemon.json is an error: nothing is started over it", async () => {
    await writeFile(join(home, "daemon.json"), "{ not json");
    await expect(ensureDaemon({ env: cliEnv(), command: fake })).rejects.toMatchObject({ code: "daemon_info_invalid", params: { file: join(home, "daemon.json") } });
    expect(await starts()).toEqual([]);
  });

  test("a daemon that exits before daemon.json: a coded error with its last log lines, and the lock goes back", async () => {
    const err = await ensureDaemon({ env: cliEnv({ FAKE_EXIT: "1" }), command: fake }).catch((e: unknown) => e);
    expect(await Bun.file(join(home, START_LOCK)).exists()).toBe(false);
    expect(err).toBeInstanceOf(DaemonStartError);
    expect((err as DaemonStartError).code).toBe("daemon_exited");
    expect((err as DaemonStartError).params).toMatchObject({ code: "3", log: join(home, HEADLESS_LOG), tail: "fake daemon: cannot start" });
  });

  test("a binary that cannot run: daemon_start_failed", async () => {
    await expect(ensureDaemon({ env: cliEnv(), command: { file: join(base, "missing-daemon"), args: [] } })).rejects.toMatchObject({ code: "daemon_start_failed" });
  });

  test("no daemon.json in time: daemon_start_timeout, and the started process is stopped", async () => {
    const err = await ensureDaemon({ env: cliEnv({ FAKE_DELAY: "5000" }), command: fake, timeoutMs: 500 }).catch((e: unknown) => e);
    expect((err as DaemonStartError).code).toBe("daemon_start_timeout");
    const [s] = await starts();
    await Bun.sleep(200);
    expect(() => process.kill(s!.pid, 0)).toThrow();
  });

  test("two CLIs at once make one daemon", async () => {
    const env = cliEnv({ FAKE_DELAY: "300" });
    const [a, b] = await Promise.all([ensureDaemon({ env, command: fake }), ensureDaemon({ env, command: fake })]);
    expect(a.info).toEqual(b.info);
    expect([a.started, b.started].sort()).toEqual([false, true]);
    expect(await starts()).toHaveLength(1);
  });

  test("a start lock left by a CLI that is gone is taken over", async () => {
    await writeFile(join(home, START_LOCK), String(await deadPid()));
    const { started } = await ensureDaemon({ env: cliEnv(), command: fake, timeoutMs: 3000 });
    expect(started).toBe(true);
  });

  test("once spawned the daemon holds the lock, so a CLI killed mid-start leaves it held", async () => {
    const { info } = await ensureDaemon({ env: cliEnv({ FAKE_DELAY: "200" }), command: fake });
    const [s] = await starts();
    // Seen by the daemon itself as it came up (it reads the lock before it publishes daemon.json).
    expect(s!.lock).toBe(String(info.pid));
  });

  test("a relative GREMLIN_HOME is the same folder for the CLI and its daemon", async () => {
    const env = cliEnv({ GREMLIN_HOME: "home" });
    const cwd = process.cwd();
    process.chdir(base);
    try {
      const { info } = await ensureDaemon({ env, command: fake, timeoutMs: 5000 });
      const [s] = await starts();
      expect(s!.home).toEndWith("/home");
      expect(s!.home).toBe(join(realpathSync(base), "home"));
      expect((await readDaemonInfo(join(home, "daemon.json")))?.pid).toBe(info.pid);
    } finally {
      process.chdir(cwd);
    }
  });

  test("the daemon from the sources lets the dev app in as well; the compiled one only the packaged app", () => {
    expect(ownDaemonCommand().origins).toEqual([APP_ORIGIN, DEV_APP_ORIGIN]);
  });

  test("GREMLIN_ALLOWED_ORIGINS and GREMLIN_TOKEN of the CLI go to the new daemon", async () => {
    const { info } = await ensureDaemon({ env: cliEnv({ GREMLIN_ALLOWED_ORIGINS: "http://localhost:5173", GREMLIN_TOKEN: "mine" }), command: fake });
    const [s] = await starts();
    expect(s!.origins).toBe("http://localhost:5173");
    expect(info.token).toBe("mine");
  });
});

describe("takeStartLock", () => {
  test("one holder at a time; released, it can be taken again", async () => {
    const a = await takeStartLock(home);
    expect(a).not.toBeNull();
    expect(await takeStartLock(home)).toBeNull();
    expect(await readFile(join(home, START_LOCK), "utf8")).toBe(String(process.pid));
    await a!.release();
    expect(await Bun.file(join(home, START_LOCK)).exists()).toBe(false);
    const b = await takeStartLock(home);
    expect(b).not.toBeNull();
    await b!.release();
  });

  test("handed to another pid, it is released in that name and stays held while that process lives", async () => {
    const lock = (await takeStartLock(home))!;
    const sleeper = Bun.spawn(["sleep", "5"]);
    try {
      await lock.setHolder(sleeper.pid);
      expect(await readFile(join(home, START_LOCK), "utf8")).toBe(String(sleeper.pid));
      // Held by a live process: nobody takes it.
      expect(await takeStartLock(home)).toBeNull();
      await lock.release();
      expect(await Bun.file(join(home, START_LOCK)).exists()).toBe(false);
    } finally {
      sleeper.kill();
    }
  });

  test("a lock that names no live process (gone, empty or garbage) is taken over, by one of many at once", async () => {
    for (const text of [String(await deadPid()), "", "garbage"]) {
      await writeFile(join(home, START_LOCK), text);
      const taken = await Promise.all(Array.from({ length: 6 }, () => takeStartLock(home)));
      const holders = taken.filter((l) => l !== null);
      expect(holders).toHaveLength(1);
      await holders[0]!.release();
    }
  });
});

describe("claimDaemonLock", () => {
  test("the daemon takes a missing lock, its launcher's, or its own; it removes only its own", async () => {
    const path = join(home, START_LOCK);
    const a = await claimDaemonLock(home, 111111, 1);
    expect(a.ok).toBe(true);
    expect(await readFile(path, "utf8")).toBe("111111");
    if (a.ok) await a.release();
    expect(await Bun.file(path).exists()).toBe(false);

    // Its launcher (the parent, this test) holds it: handed over.
    await writeFile(path, String(process.pid));
    const b = await claimDaemonLock(home, 222222, process.pid);
    expect(b.ok).toBe(true);
    expect(await readFile(path, "utf8")).toBe("222222");
    expect((await claimDaemonLock(home, 222222, 1)).ok).toBe(true);
  });

  test("another live process holds it: refused; a stale one is taken", async () => {
    const path = join(home, START_LOCK);
    const other = Bun.spawn(["sleep", "5"]);
    try {
      await writeFile(path, String(other.pid));
      expect(await claimDaemonLock(home, 333333, 1)).toEqual({ ok: false, holder: other.pid });
    } finally {
      other.kill();
      await other.exited;
    }
    expect((await claimDaemonLock(home, 333333, 1)).ok).toBe(true);
    // Written before this boot: a pid reused after a restart is not a holder.
    await writeFile(path, String(process.pid));
    await utimes(path, new Date(0), new Date(0));
    expect((await claimDaemonLock(home, 444444, 1)).ok).toBe(true);
  });
});

describe("connectDaemon", () => {
  test("without --url: the ensured daemon's address and token; GREMLIN_TOKEN wins", async () => {
    const info = { port: 4242, pid: 1, token: "file-token", startedAt: 1 };
    const ensure = async () => ({ info, started: false });
    expect(await connectDaemon(undefined, cliEnv(), ensure)).toEqual({ url: "ws://127.0.0.1:4242", token: "file-token" });
    expect(await connectDaemon(undefined, cliEnv({ GREMLIN_TOKEN: "env" }), ensure)).toEqual({ url: "ws://127.0.0.1:4242", token: "env" });
  });

  test("with --url nothing is started: the address is used as before", async () => {
    let called = false;
    const ensure = async () => {
      called = true;
      throw new Error("must not start");
    };
    expect(await connectDaemon("ws://127.0.0.1:9", cliEnv({ GREMLIN_TOKEN: "t" }), ensure)).toEqual({ url: "ws://127.0.0.1:9", token: "t" });
    await expect(connectDaemon("ws://127.0.0.1:9", cliEnv(), ensure)).rejects.toMatchObject({ code: "daemon_not_running" });
    expect(called).toBe(false);
  });

  test("a failed start is a CLI error with its code", async () => {
    const ensure = async () => {
      throw new DaemonStartError("daemon_exited", { code: "1", log: "/x.log" });
    };
    const err = await connectDaemon(undefined, cliEnv(), ensure).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CliError);
    expect(err).toMatchObject({ code: "daemon_exited", params: { code: "1", log: "/x.log" } });
  });
});

describe("main", () => {
  const run = async (argv: string[], env = cliEnv()) => {
    let out = "";
    let err = "";
    const code = await main(argv, { baseDir: "/", env, out: (s) => void (out += s), err: (s) => void (err += s), ensure: async () => {
      throw new DaemonStartError("daemon_start_failed", { detail: "test" });
    } });
    return { code, out, err };
  };

  test("--version and --help answer without a daemon", async () => {
    expect(await run(["--version"])).toEqual({ code: 0, out: `code-gremlin ${appVersion()} (protocol ${PROTOCOL_VERSION})\n`, err: "" });
    expect(appVersion()).toMatch(/^\d+\.\d+\.\d+/);
    const help = await run(["--help"]);
    expect(help.code).toBe(0);
    expect(help.out).toContain("gremlin --version");
    expect(help.out).toContain('gremlin "<task>"');
    expect(help.out).not.toMatch(/\bcli (--|help|review)/);
    expect(help.err).toBe("");
  });

  test("bad arguments: one line and where the help is on stderr, exit 2; a failed start: its code, exit 2", async () => {
    const bad = await run(["--nope"]);
    expect(bad.code).toBe(2);
    expect(bad.err).toMatch(/^gremlin: [^\n]*--nope[^\n]*\nHelp: gremlin --help\n$/);
    // A message of several lines (Node's parseArgs) is folded into one; control characters never reach the terminal.
    expect((await run(["--cwd", "--json", "t"])).err).toMatch(/^gremlin: [^\n]+\nHelp: gremlin --help\n$/);
    expect((await run(["\u001b[2J"])).err).not.toContain("\u001b");
    const word = await run(["reveiw"]);
    expect(word).toEqual({ code: 2, out: "", err: 'gremlin: no command "reveiw"; a task needs more than one word, or pass --cwd <folder>\nHelp: gremlin --help\n' });
    const review = await run(["review", "--nope"]);
    expect(review.code).toBe(2);
    expect(review.err).toMatch(/^gremlin: [^\n]+\nHelp: gremlin --help\n$/);
    const failed = await run(["--list"]);
    expect(failed).toEqual({ code: 2, out: "", err: 'error: daemon_start_failed {"detail":"test"}\n' });
  });
});

describe("the compiled entry (bin.ts)", () => {
  const binEnv = () => ({ PATH: process.env.PATH!, HOME: base, GREMLIN_HOME: home, GREMLIN_PORT: "0", GREMLIN_LLM_URL: "http://127.0.0.1:1/v1" });

  test("`cli --version` and `cli --help` run the CLI, not the daemon", async () => {
    const version = Bun.spawnSync([process.execPath, join(import.meta.dir, "bin.ts"), "cli", "--version"], { env: binEnv() });
    expect(version.exitCode).toBe(0);
    expect(version.stdout.toString()).toBe(`code-gremlin ${appVersion()} (protocol ${PROTOCOL_VERSION})\n`);
    const help = Bun.spawnSync([process.execPath, join(import.meta.dir, "bin.ts"), "cli", "--help"], { env: binEnv() });
    expect(help.exitCode).toBe(0);
    expect(help.stdout.toString()).toContain("Usage:");
    // Neither started a daemon.
    expect(await readDaemonInfo(join(home, "daemon.json"))).toBeNull();
  });

  test("with no arguments it is the daemon", async () => {
    const proc = Bun.spawn([process.execPath, join(import.meta.dir, "bin.ts")], { env: binEnv(), stdout: "pipe", stderr: "ignore" });
    pids.push({ pid: proc.pid, seenAt: Date.now() });
    const reader = proc.stdout.getReader();
    let out = "";
    while (!/listening on ws:\/\/127\.0\.0\.1:\d+/.test(out)) {
      const { value, done } = await reader.read();
      if (done) throw new Error(`daemon exited early: ${out}`);
      out += new TextDecoder().decode(value);
    }
    const info = await readDaemonInfo(join(home, "daemon.json"));
    expect(info?.pid).toBe(proc.pid);
    // The app compares it with its own to replace a daemon of an older app version (CLI-234).
    expect(info?.version).toBe(appVersion());
    proc.kill("SIGTERM");
    await proc.exited;
  });

  test("`cli --list` with no daemon starts one headless and lists through it; the next run reuses it", async () => {
    const env = binEnv();
    delete (env as Record<string, string>).GREMLIN_PORT;
    const first = Bun.spawnSync([process.execPath, join(import.meta.dir, "bin.ts"), "cli", "--list"], { env, timeout: 30000 });
    const info = await readDaemonInfo(join(home, "daemon.json"));
    if (info) pids.push({ pid: info.pid, seenAt: info.startedAt });
    expect(first.stderr.toString()).toContain("no daemon is running, starting one");
    expect(first.stdout.toString()).toBe("no sessions\n");
    expect(first.exitCode).toBe(0);
    expect(info).not.toBeNull();
    // The CLI is gone; its daemon is not.
    expect(() => process.kill(info!.pid, 0)).not.toThrow();
    const second = Bun.spawnSync([process.execPath, join(import.meta.dir, "bin.ts"), "cli", "--list"], { env, timeout: 30000 });
    expect(second.stderr.toString()).not.toContain("starting one");
    expect(second.exitCode).toBe(0);
    expect((await readDaemonInfo(join(home, "daemon.json")))?.pid).toBe(info!.pid);
  }, 40000);
});

// REL-241 (finding 5): `--timeout` bounds the wait for the daemon to start (the lock of another launcher and our own
// start's daemon.json): exit 4, not 5 after the 15 s start timeout.
describe("--timeout bounds the daemon start wait (REL-241)", () => {
  /** A start lock a live process (this test) holds: another launcher starting a daemon that never publishes. */
  const holdLock = () => writeFile(join(home, START_LOCK), String(process.pid));

  test("another launcher's lock: the wait ends at the deadline, not after the start timeout", async () => {
    await holdLock();
    const started = Date.now();
    const err = await ensureDaemon({ env: cliEnv(), command: fake, timeoutMs: 15_000, deadline: Date.now() + 300 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DaemonWaitTimeout);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(await starts()).toHaveLength(0);
  });

  test("our own slow start: the wait ends at the deadline; the unready daemon is stopped and the lock goes back (codex round 1)", async () => {
    const env = cliEnv({ FAKE_DELAY: "5000" });
    const started = Date.now();
    const err = await ensureDaemon({ env, command: fake, deadline: Date.now() + 300 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DaemonWaitTimeout);
    expect(Date.now() - started).toBeLessThan(2500);
    const [s] = await starts();
    // No daemon that never gets ready keeps the lock with nobody to reap it.
    expect(() => process.kill(s!.pid, 0)).toThrow();
    const lock = await takeStartLock(home);
    expect(lock).not.toBeNull();
    await lock!.release();
  });

  test("the lock wait is bounded too: a lock taken at or after the deadline, or after Ctrl+C, goes back (codex round 1)", async () => {
    // The deadline passes while the lock is taken (whichever comes first, the lock does not stay).
    expect(await takeLockWithin(home, Date.now(), undefined).catch((e: unknown) => e)).toBeInstanceOf(DaemonWaitTimeout);
    const ac = new AbortController();
    const pending = takeLockWithin(home, undefined, ac.signal).catch((e: unknown) => e);
    ac.abort();
    expect(await pending).toBeInstanceOf(DaemonWaitInterrupted);
    await Bun.sleep(50);
    const lock = await takeStartLock(home);
    expect(lock).not.toBeNull();
    await lock!.release();
    // In time: the lock is the caller's.
    const mine = await takeLockWithin(home, Date.now() + 5000, new AbortController().signal);
    expect(mine).not.toBeNull();
    expect(await takeStartLock(home)).toBeNull();
    await mine!.release();
  });

  test("a deadline later than the start timeout changes nothing: daemon_start_timeout as before", async () => {
    await holdLock();
    const err = await ensureDaemon({ env: cliEnv(), command: fake, timeoutMs: 200, deadline: Date.now() + 60_000 }).catch((e: unknown) => e);
    expect((err as DaemonStartError).code).toBe("daemon_start_timeout");
  });

  test("the CLI: --json --timeout while the daemon start waits is exit 4 with the timeout result; review too", async () => {
    await holdLock();
    const ensure = (o: Parameters<typeof ensureDaemon>[0]) => ensureDaemon({ ...o, command: fake });
    const run = async (argv: string[]) => {
      let out = "";
      const started = Date.now();
      const code = await main(argv, { baseDir: base, env: cliEnv(), out: (s) => void (out += s), err: () => {}, ensure });
      return { code, out, ms: Date.now() - started };
    };
    const create = await run(["--cwd", base, "--json", "--timeout", "0.4", "go"]);
    expect(create.code).toBe(4);
    expect(create.ms).toBeLessThan(3000);
    expect(JSON.parse(create.out.trim())).toMatchObject({ outcome: "timeout", exitCode: 4, errors: [{ code: "timeout" }] });
    // A repository with a commit to review.
    const repo = join(base, "repo");
    await mkdir(repo);
    const git = (...args: string[]) => Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo });
    git("init", "-q", "-b", "main");
    await writeFile(join(repo, "a.txt"), "a\n");
    git("add", "-A");
    git("commit", "-q", "-m", "one");
    const review = await run(["review", "HEAD", "--cwd", repo, "--timeout", "0.4"]);
    expect(review.code).toBe(4);
    expect(review.ms).toBeLessThan(3000);
    expect(JSON.parse(review.out.trim())).toMatchObject({ outcome: "timeout", exitCode: 4 });
  });
});

// REL-241 (finding 6): Ctrl+C while review waits for the daemon to start: the interrupted JSON and 130.
describe("Ctrl+C while review waits for the daemon (REL-241)", () => {
  const servers: { stop(force?: boolean): void }[] = [];
  afterEach(() => {
    for (const s of servers.splice(0)) s.stop(true);
  });
  test("review: SIGINT during the start wait ends at once with the interrupted JSON, exit 130", async () => {
    await writeFile(join(home, START_LOCK), String(process.pid));
    const repo = join(base, "repo");
    await mkdir(repo);
    const git = (...args: string[]) => Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo });
    git("init", "-q", "-b", "main");
    await writeFile(join(repo, "a.txt"), "a\n");
    git("add", "-A");
    git("commit", "-q", "-m", "one");
    let out = "";
    let waiting = false;
    const ensure = (o: Parameters<typeof ensureDaemon>[0]) => {
      waiting = true;
      return ensureDaemon({ ...o, command: fake });
    };
    const started = Date.now();
    const pending = main(["review", "HEAD", "--cwd", repo], { baseDir: base, env: cliEnv(), out: (s) => void (out += s), err: () => {}, ensure });
    for (let i = 0; i < 200 && !waiting; i++) await Bun.sleep(10);
    await Bun.sleep(100);
    process.emit("SIGINT");
    expect(await pending).toBe(130);
    expect(Date.now() - started).toBeLessThan(3000);
    expect(JSON.parse(out.trim())).toMatchObject({ outcome: "interrupted", exitCode: 130, errors: [{ code: "interrupted" }] });
    // Nothing of the review listens any more.
    expect(process.listenerCount("SIGINT")).toBe(0);
  });

  test("review: SIGINT as the daemon became ready (codex round 2): no turn is sent, the interrupted JSON, exit 130", async () => {
    const repo = join(base, "repo");
    await mkdir(repo);
    const git = (...args: string[]) => Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo });
    git("init", "-q", "-b", "main");
    await writeFile(join(repo, "a.txt"), "a\n");
    git("add", "-A");
    git("commit", "-q", "-m", "one");
    // A daemon that is ready at once; Ctrl+C lands in the moment the CLI gets it.
    const port = await new Promise<number>((r) => {
      const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req, srv) => (srv.upgrade(req) ? undefined : new Response("no", { status: 400 })), websocket: { message: () => void (sent = true) } });
      servers.push(s);
      r(s.port!);
    });
    let sent = false;
    const ensure = async () => {
      process.emit("SIGINT");
      return { info: { port, pid: process.pid, token: "t", startedAt: 1 }, started: false };
    };
    let out = "";
    const code = await main(["review", "HEAD", "--cwd", repo], { baseDir: base, env: cliEnv(), out: (s) => void (out += s), err: () => {}, ensure });
    expect(code).toBe(130);
    expect(sent).toBe(false);
    expect(JSON.parse(out.trim())).toMatchObject({ outcome: "interrupted", exitCode: 130 });
    expect(process.listenerCount("SIGINT")).toBe(0);
  });

  test("ensureDaemon: an aborted signal stops the wait; the unready daemon it started is stopped, the lock goes back", async () => {
    const ac = new AbortController();
    const env = cliEnv({ FAKE_DELAY: "5000" });
    const pending = ensureDaemon({ env, command: fake, signal: ac.signal }).catch((e: unknown) => e);
    for (let i = 0; i < 200 && (await starts()).length === 0; i++) await Bun.sleep(10);
    const startedAt = Date.now();
    ac.abort();
    expect(await pending).toBeInstanceOf(DaemonWaitInterrupted);
    expect(Date.now() - startedAt).toBeLessThan(2500);
    const [s] = await starts();
    expect(() => process.kill(s!.pid, 0)).toThrow();
    const lock = await takeStartLock(home);
    expect(lock).not.toBeNull();
    await lock!.release();
  });

  test("ensureDaemon: aborted while the lock is taken, nothing starts and the lock goes back", async () => {
    const ac = new AbortController();
    ac.abort();
    expect(await ensureDaemon({ env: cliEnv(), command: fake, signal: ac.signal }).catch((e: unknown) => e)).toBeInstanceOf(DaemonWaitInterrupted);
    expect(await starts()).toHaveLength(0);
    expect(await takeStartLock(home).then(async (l) => (await l?.release(), l !== null))).toBe(true);
  });
});

test("the `gremlin` of Windows starts the daemon's own file, not itself under the command's name (WIN-249)", () => {
  expect(daemonFileOf("C:\\Apps\\Code Gremlin\\bin\\gremlin.exe")).toBe("C:\\Apps\\Code Gremlin\\resources\\daemon\\code-gremlin-daemon.exe");
  for (const other of ["C:\\Apps\\Code Gremlin\\resources\\daemon\\code-gremlin-daemon.exe", "/Applications/Code Gremlin.app/Contents/Resources/daemon/code-gremlin-daemon", "/opt/bin/bun"]) expect(daemonFileOf(other)).toBe(other);
});
