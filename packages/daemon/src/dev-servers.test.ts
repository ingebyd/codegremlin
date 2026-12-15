// BRW-155: `dev_server`, the project's dev server in the background. The address from the output (terminal colors,
// a wildcard host, the LAN address skipped) or from `port`, readiness on an HTTP answer, one server per command and
// folder, the output kept with a limit, `stop` ending the whole process group, a session's delete and the daemon's exit
// ending its servers, a start that fails or never answers, the permission like `bash`, no tool in a chat, the event.
// The servers here are a small Bun HTTP server in a temporary folder; every process a test starts is stopped.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DevServerManager, findLocalUrl, findLocalUrls, listensInGroup, markGroup, ownedGroup, RingLog, stripAnsi, type GroupMark } from "./dev-servers.ts";
import { localModel } from "./models.ts";
import { decide, taintedCall } from "./permissions/policy.ts";
import { PermissionRules } from "./permissions/store.ts";
import { PROTOCOL_VERSION, type BrowserActionRequest, type ChatMessage, type DevServerInfo, type ServerMessage, type SessionStatus } from "./protocol.ts";
import { SessionManager, type SessionManagerOptions } from "./sessions.ts";
import { onWindows, savePid, sh } from "./testing/shell.ts";
import { createFakeLlm } from "./testing/fake-llm.ts";
import { createTools } from "./tools/index.ts";
import { browserHint } from "./tools/dev-server.ts";

const BUN = JSON.stringify(process.execPath);
/** Listens on FAKE_PORT (0: any free port), after FAKE_DELAY ms; prints its address like Vite unless FAKE_QUIET. */
const SERVER = `
if (process.env.FAKE_PIDFILE) await Bun.write(process.env.FAKE_PIDFILE, String(process.pid));
const delay = Number(process.env.FAKE_DELAY ?? 0);
if (delay > 0) await Bun.sleep(delay);
const s = Bun.serve({ port: Number(process.env.FAKE_PORT ?? 0), hostname: "127.0.0.1", fetch: (req) => (new URL(req.url).pathname === "/quit" ? process.exit() : new Response("ok")) });
const path = process.env.FAKE_PATH ?? "/";
if (process.env.FAKE_SPLIT) {
  // The address split across two writes, in the middle of the port.
  const port = String(s.port);
  process.stdout.write("  Local: http://localhost:" + port.slice(0, 2));
  // A whole line on the other pipe in between does not end the stdout line.
  if (process.env.FAKE_SPLIT === "2") console.error("warning: an option is deprecated");
  await Bun.sleep(300);
  process.stdout.write(port.slice(2) + path + "\\n");
} else if (!process.env.FAKE_QUIET) console.log("  \\x1b[32m➜\\x1b[39m  Local:   \\x1b[36mhttp://localhost:\\x1b[1m" + s.port + "\\x1b[22m" + path + "\\x1b[39m");
console.log("  ➜  Network: http://192.168.1.20:" + s.port + "/");
`;

let root: string;
let cwd: string;
const managers: DevServerManager[] = [];
const sessionManagers: SessionManager[] = [];
/** Pids a test learned of: killed at the end whatever happened. */
const strays: number[] = [];

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "gremlin-dev-")));
  cwd = join(root, "app");
  await mkdir(join(cwd, "web"), { recursive: true });
  await writeFile(join(cwd, "server.ts"), SERVER);
  await writeFile(join(cwd, "web", "server.ts"), SERVER);
});
afterEach(async () => {
  for (const m of sessionManagers.splice(0)) await m.shutdown();
  for (const m of managers.splice(0)) await m.shutdown();
  for (const pid of strays.splice(0)) {
    // Windows gives the number of an ended process to another one, and most of these have ended: their jobs end the rest.
    if (onWindows) continue;
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Gone.
    }
  }
  await rm(root, { recursive: true, force: true });
});

function devManager(opts: ConstructorParameters<typeof DevServerManager>[0] = {}) {
  const changes: { id: string; servers: DevServerInfo[] }[] = [];
  const m = new DevServerManager({ readyTimeoutMs: 10_000, probeIntervalMs: 50, stopGraceMs: 1_000, launchTag: "t", onChange: (id, servers) => changes.push({ id, servers }), ...opts });
  managers.push(m);
  return { m, changes };
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function gone(pid: number, ms = 3_000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (!alive(pid)) return true;
    await Bun.sleep(20);
  }
  return !alive(pid);
}

/** `start` again with a port; the second try may still wait for the late server. */
async function devManagerRetry(m: DevServerManager, command: string, port: number) {
  for (let i = 0; ; i++) {
    try {
      return await m.start("s1", { command, cwd, port });
    } catch (err) {
      if (i >= 5) throw err;
    }
  }
}

async function freePort(): Promise<number> {
  const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") });
  const port = s.port!;
  await s.stop(true);
  return port;
}

/** Starts a background `sleep` in the server's group, saving its pid; then runs the server. */
const withChild = (pidFile: string, server = `${BUN} server.ts`) => `sleep 1000 & ${savePid("$!", pidFile)}; exec ${server}`;

async function readPid(path: string): Promise<number> {
  for (let i = 0; i < 100; i++) {
    const text = await readFile(path, "utf8").catch(() => "");
    if (text.trim()) {
      const pid = Number(text.trim());
      strays.push(pid);
      return pid;
    }
    await Bun.sleep(20);
  }
  throw new Error(`no pid in ${path}`);
}

describe("the address in the output", () => {
  test("colors stripped, a wildcard host made localhost, the LAN address and other hosts skipped", () => {
    expect(stripAnsi("\x1b[36mhttp://localhost:\x1b[1m5173\x1b[22m/\x1b[39m")).toBe("http://localhost:5173/");
    expect(findLocalUrl("  Local:   \x1b[36mhttp://localhost:\x1b[1m5173\x1b[22m/\x1b[39m")).toBe("http://localhost:5173/");
    expect(findLocalUrl("ready on http://0.0.0.0:3000")).toBe("http://localhost:3000/");
    expect(findLocalUrl("Listening at http://127.0.0.1:8080/app/.")).toBe("http://127.0.0.1:8080/app/");
    expect(findLocalUrl("http://[::1]:4000")).toBe("http://[::1]:4000/");
    expect(findLocalUrl("Network: http://192.168.1.20:5173/ and https://example.com:443")).toBeNull();
    expect(findLocalUrl("no address here, port 3000")).toBeNull();
    expect(findLocalUrl("http://localhost:99999")).toBeNull();
    expect(findLocalUrl("http://localhost:123456/")).toBeNull();
    // Default ports and one-digit ones are valid as printed.
    expect(findLocalUrls("http://localhost:80/ and https://127.0.0.1:443/x and http://localhost:8/")).toEqual([
      { url: "http://localhost/", port: 80 },
      { url: "https://127.0.0.1/x", port: 443 },
      { url: "http://localhost:8/", port: 8 },
    ]);
  });

  test("the log keeps the newest bytes; the tail shows the last lines without colors", () => {
    const log = new RingLog(64);
    for (let i = 1; i <= 50; i++) log.add(`\x1b[2mline ${i}\x1b[22m\n`);
    expect(log.total).toBeGreaterThan(64 * 4);
    expect(log.dropped).toBeGreaterThan(0);
    expect(log.total - log.dropped).toBeLessThanOrEqual(64);
    expect(log.tail(2)).toBe("line 49\nline 50");
    expect(log.tail(1000)).not.toContain("line 1\n");
    // A big chunk, then a small one: the newest bytes stay, not only the small chunk.
    const mixed = new RingLog(100);
    mixed.add(Array.from({ length: 50 }, (_, i) => `l${i}`).join("\n") + "\n");
    mixed.add("last\n");
    expect(mixed.total - mixed.dropped).toBe(100);
    expect(mixed.tail(3)).toBe("l48\nl49\nlast");
    const big = new RingLog(10);
    big.add("x".repeat(100));
    expect(big.tail(5)).toBe("x".repeat(10));
    expect(big.dropped).toBe(90);
  });
});

describe("DevServerManager", () => {
  test("start: the port from the output, ready on the first HTTP answer; list and the change events", async () => {
    const { m, changes } = devManager();
    const { server, reused } = await m.start("s1", { command: `${BUN} server.ts`, cwd });
    expect(reused).toBe(false);
    expect(server).toMatchObject({ id: "dev-t-1", status: "running", cwd, command: `${BUN} server.ts` });
    expect(server.url).toMatch(/^http:\/\/localhost:\d+\/$/);
    expect(await (await fetch(server.url!.replace("localhost", "127.0.0.1"))).text()).toBe("ok");
    expect(m.list("s1")).toEqual([server]);
    expect(m.list("s2")).toEqual([]);
    expect(changes.at(-1)).toEqual({ id: "s1", servers: [server] });
    expect(changes.map((c) => c.servers[0]?.status)).toContain("starting");
  });

  test("start with port: the address from it, for a server that prints none and starts late", async () => {
    const { m } = devManager();
    const port = await freePort();
    const { server } = await m.start("s1", { command: `FAKE_QUIET=1 FAKE_DELAY=300 FAKE_PORT=${port} ${BUN} server.ts`, cwd, port });
    expect(server).toMatchObject({ status: "running", url: `http://localhost:${port}/` });
  });

  test("an address split across output chunks is read whole", async () => {
    const { m } = devManager();
    const { server } = await m.start("s1", { command: `FAKE_SPLIT=1 ${BUN} server.ts`, cwd });
    expect(server.status).toBe("running");
    expect(Number(new URL(server.url!).port)).toBeGreaterThan(999);
  });

  test("stdout and stderr keep their own partial lines", async () => {
    const { m } = devManager();
    const { server } = await m.start("s1", { command: `FAKE_SPLIT=2 ${BUN} server.ts`, cwd });
    expect(server.status).toBe("running");
    expect(Number(new URL(server.url!).port)).toBeGreaterThan(999);
  });

  test("with port, the printed address of that port wins (its path)", async () => {
    const { m } = devManager();
    const port = await freePort();
    const { server } = await m.start("s1", { command: `${onWindows ? "export MSYS2_ENV_CONV_EXCL=FAKE_PATH; " : ""}FAKE_PATH=/app/ FAKE_PORT=${port} ${BUN} server.ts`, cwd, port });
    expect(server.url).toBe(`http://localhost:${port}/app/`);
  });

  test("a server that printed no address: starting it again with port looks there", async () => {
    const { m } = devManager({ readyTimeoutMs: 400 });
    const port = await freePort();
    const command = `FAKE_QUIET=1 FAKE_DELAY=600 FAKE_PORT=${port} ${BUN} server.ts`;
    await expect(m.start("s1", { command, cwd })).rejects.toThrow(/printed no http/);
    const again = await devManagerRetry(m, command, port);
    expect(again).toMatchObject({ reused: true, server: { id: "dev-t-1", status: "running", url: `http://localhost:${port}/` } });
  });

  test("an address another program answers at is not this server's", async () => {
    const { m } = devManager({ readyTimeoutMs: 600 });
    const other = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("other") });
    try {
      // The test's own listener is found in the test's own group.
      if (!onWindows) {
        const ownGroup = Number(Bun.spawnSync(["/bin/ps", "-o", "pgid=", "-p", String(process.pid)]).stdout.toString().trim());
        expect(await listensInGroup(ownGroup, other.port!)).toBe(true);
      }
      await expect(m.start("s1", { command: `echo "backend at http://localhost:${other.port}/"; sleep 1000`, cwd })).rejects.toThrow(
        new RegExp(`dev-t-1 is not what answers at http://localhost:${other.port}/: another program listens on that port`),
      );
      expect(m.list("s1")).toMatchObject([{ status: "starting" }]);
    } finally {
      await other.stop(true);
    }
  });

  test("the same folder spelled another way is the same server", async () => {
    const { m } = devManager();
    const first = await m.start("s1", { command: `${BUN} server.ts`, cwd });
    expect(await m.start("s1", { command: `${BUN} server.ts`, cwd: `${cwd}/.` })).toEqual({ server: first.server, reused: true });
    expect(await m.start("s1", { command: `${BUN} server.ts`, cwd: `${cwd}/web/..` })).toEqual({ server: first.server, reused: true });
    // `link/..`: the link is followed first, as the permission check resolves it.
    await symlink(join(cwd, "web"), join(cwd, "lnk"));
    expect(await m.start("s1", { command: `${BUN} server.ts`, cwd: `${cwd}/lnk/..` })).toEqual({ server: first.server, reused: true });
  });

  test("start with port where something already answers: refused, nothing started", async () => {
    const { m } = devManager();
    const other = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("other") });
    try {
      await expect(m.start("s1", { command: `${BUN} server.ts`, cwd, port: other.port! })).rejects.toThrow(/something already answers/);
      expect(m.list("s1")).toEqual([]);
    } finally {
      await other.stop(true);
    }
  });

  test("the same command in the same folder again: the running one; another folder or session: a new one", async () => {
    const { m } = devManager();
    const first = await m.start("s1", { command: `${BUN} server.ts`, cwd });
    const again = await m.start("s1", { command: `  ${BUN} server.ts `, cwd });
    expect(again).toEqual({ server: first.server, reused: true });
    const elsewhere = await m.start("s1", { command: `${BUN} server.ts`, cwd: join(cwd, "web") });
    expect(elsewhere.reused).toBe(false);
    expect(elsewhere.server.id).not.toBe(first.server.id);
    const otherSession = await m.start("s2", { command: `${BUN} server.ts`, cwd });
    expect(otherSession.reused).toBe(false);
    expect(m.list("s1").map((s) => s.id)).toEqual([first.server.id, elsewhere.server.id]);
  });

  test("two starts at once of one command: one server", async () => {
    const { m } = devManager();
    const [a, b] = await Promise.all([m.start("s1", { command: `${BUN} server.ts`, cwd }), m.start("s1", { command: `${BUN} server.ts`, cwd })]);
    expect(a.server.id).toBe(b.server.id);
    expect(m.list("s1")).toHaveLength(1);
  });

  test("logs: the last lines, the older output dropped past the limit and said so", async () => {
    const { m } = devManager({ logBytes: 2048 });
    const { server } = await m.start("s1", { command: `for i in $(seq 1 3000); do echo "build line $i"; done; exec ${BUN} server.ts`, cwd });
    const { text } = m.logs("s1", server.id, 5);
    expect(text).toMatch(/^\[older output dropped: [\d.]+ KB\]\n/);
    const lines = text.split("\n").slice(1);
    expect(lines).toHaveLength(5);
    expect(lines.join("\n")).toContain("Local:   http://localhost:");
    expect(text).not.toContain("\x1b[");
    expect(m.logs("s1", server.id).text).not.toContain("build line 1\n");
    expect(m.logs("s1", server.id, 10_000).text).toContain("build line 3000");
    expect(() => m.logs("s2", server.id)).toThrow(/no dev server/);
    // The note and the lines fit the budget together.
    expect(Buffer.byteLength(m.logs("s1", server.id, 10_000, 300).text, "utf8")).toBeLessThanOrEqual(300);
  });

  test("stop: the whole process group ends, the server leaves the list", async () => {
    const { m, changes } = devManager();
    const pidFile = join(root, "child.pid");
    const { server } = await m.start("s1", { command: withChild(pidFile), cwd });
    const child = await readPid(pidFile);
    expect(alive(child)).toBe(true);
    const stopped = await m.stop("s1", server.id);
    expect(stopped.id).toBe(server.id);
    expect(await gone(child)).toBe(true);
    expect(m.list("s1")).toEqual([]);
    expect(changes.at(-1)).toEqual({ id: "s1", servers: [] });
    await expect(m.stop("s1", server.id)).rejects.toThrow(/no dev server/);
  });

  test("a server that ignores SIGTERM is killed after the grace time", async () => {
    const { m } = devManager({ stopGraceMs: 300 });
    const pidFile = join(root, "stubborn.pid");
    const { server } = await m.start("s1", { command: `bash -c 'trap "" TERM; ${savePid("$$", pidFile)}; sleep 1000' & exec ${BUN} server.ts`, cwd });
    const stubborn = await readPid(pidFile);
    await m.stop("s1", server.id);
    expect(await gone(stubborn)).toBe(true);
  });

  test("a command that exits before it answers: the error with its output; the entry stays as exited", async () => {
    const { m, changes } = devManager();
    const command = `test -f fixed || { echo 'Error: Cannot find module vite' >&2; exit 3; }; exec ${BUN} server.ts`;
    await expect(m.start("s1", { command, cwd })).rejects.toThrow(/dev-t-1 exited with code 3 before it answered\. Last output:\nError: Cannot find module vite/);
    expect(m.list("s1")).toMatchObject([{ id: "dev-t-1", status: "exited", exitCode: 3 }]);
    expect(changes.at(-1)!.servers[0]!.status).toBe("exited");
    // Started again after a fix: a new server in its place.
    await writeFile(join(cwd, "fixed"), "");
    const { server } = await m.start("s1", { command, cwd });
    expect(m.list("s1")).toEqual([server]);
    expect(server).toMatchObject({ id: "dev-t-2", status: "running" });
  });

  test("a shell that exits leaves nothing behind: its background job stops; its group is not signalled later", async () => {
    const { m } = devManager({ stopGraceMs: 300 });
    const pidFile = join(root, "left.pid");
    await expect(m.start("s1", { command: `sleep 1000 & ${savePid("$!", pidFile)}; exit 3`, cwd })).rejects.toThrow(/exited with code 3/);
    const left = await readPid(pidFile);
    expect(await gone(left)).toBe(true);
    // Its entry stays for its logs; the session's end does not signal its old group.
    expect(m.list("s1")).toMatchObject([{ status: "exited" }]);
    await m.stopSession("s1");
  });

  test("a stop after the shell exited waits until what it left (ignoring SIGTERM) is gone", async () => {
    const { m } = devManager({ stopGraceMs: 400 });
    const pidFile = join(root, "deaf.pid");
    const failed = m.start("s1", { command: `bash -c 'trap "" TERM; ${savePid("$$", pidFile)}; sleep 1000' & sleep 0.3; exit 3`, cwd });
    await expect(failed).rejects.toThrow(/exited with code 3/);
    const deaf = await readPid(pidFile);
    await m.stopSession("s1");
    // Killed by then; reaped a moment later.
    expect(await gone(deaf, 300)).toBe(true);
  });

  test("the daemon killed by SIGKILL: the watchdog stops its servers, a worker in a group of its own too", async () => {
    const pidFile = join(root, "orphan.pid");
    const workerFile = join(root, "worker.pid");
    // The worker leaves the shell's group (setsid), as some launchers do; the shell keeps waiting for it.
    const command = `sleep 1000 & ${savePid("$!", pidFile)}; FAKE_PIDFILE=${sh(workerFile)} perl -MPOSIX -e 'POSIX::setsid(); exec @ARGV' ${BUN} server.ts; true`;
    const script = join(root, "daemon.ts");
    await writeFile(
      script,
      `import { DevServerManager } from ${JSON.stringify(join(import.meta.dir, "dev-servers.ts"))};
const m = new DevServerManager({ readyTimeoutMs: 10000, probeIntervalMs: 50 });
await m.start("s1", { command: ${JSON.stringify(command)}, cwd: ${JSON.stringify(cwd)} });
console.log("ready");
await Bun.sleep(60000);`,
    );
    const daemon = Bun.spawn([process.execPath, script], { stdout: "pipe", stderr: "inherit" });
    strays.push(daemon.pid);
    const reader = daemon.stdout.getReader();
    const { value } = await reader.read();
    expect(new TextDecoder().decode(value)).toContain("ready");
    const child = await readPid(pidFile);
    const worker = await readPid(workerFile);
    expect(alive(child)).toBe(true);
    expect(alive(worker)).toBe(true);
    daemon.kill("SIGKILL");
    expect(await gone(child, 6_000)).toBe(true);
    expect(await gone(worker, 6_000)).toBe(true);
  });

  // Groups of macOS; a job of Windows has no number to reuse.
  test.skipIf(onWindows)("a worker group whose number now names another group is not signalled (BRW-164)", async () => {
    const { m } = devManager({ stopGraceMs: 300 });
    const workerFile = join(root, "worker.pid");
    const shellFile = join(root, "shell.pid");
    // The worker in a group of its own, the shell waiting on something else: the worker may end alone.
    const command = `${savePid("$$", shellFile)}; FAKE_PIDFILE=${workerFile} perl -MPOSIX -e 'POSIX::setsid(); exec @ARGV' ${BUN} server.ts & sleep 1000`;
    await m.start("s1", { command, cwd });
    const shell = await readPid(shellFile);
    const worker = await readPid(workerFile);
    const entry = [...(m as unknown as { entries: Map<string, { workerGroups: Map<number, GroupMark> }> }).entries.values()][0]!;
    const mark = entry.workerGroups.get(worker);
    expect(mark?.leader).toBeTruthy();
    // The worker ends; an unrelated program leads a group of that number (the number reused, here another one).
    process.kill(worker, "SIGKILL");
    expect(await gone(worker)).toBe(true);
    // Start times have a resolution of a second: a reused number comes much later in practice.
    await Bun.sleep(1_100);
    const foreign = Bun.spawn(["perl", "-MPOSIX", "-e", "POSIX::setsid(); sleep 1000"], { stdio: ["ignore", "ignore", "ignore"] });
    strays.push(foreign.pid);
    await Bun.sleep(100);
    entry.workerGroups.delete(worker);
    entry.workerGroups.set(foreign.pid, mark!);
    expect(ownedGroup(foreign.pid, mark!)).toBe(false);
    await m.stop("s1", "dev-t-1");
    expect(await gone(shell)).toBe(true);
    expect(alive(foreign.pid)).toBe(true);
  });

  test("ownedGroup: the leader seen, or with the leader gone a member seen; an empty group or an unknown leader is not", () => {
    const rows = [
      { pid: 500, pgid: 500, start: "Tue Dec  1 10:00:00 2026" },
      { pid: 501, pgid: 500, start: "Tue Dec  1 10:00:01 2026" },
      { pid: 700, pgid: 600, start: "Tue Dec  1 10:00:02 2026" },
    ];
    const seen = markGroup(500, rows);
    expect(seen).toEqual({ leader: "Tue Dec  1 10:00:00 2026", members: new Map([[500, "Tue Dec  1 10:00:00 2026"], [501, "Tue Dec  1 10:00:01 2026"]]) });
    expect(ownedGroup(500, seen, rows)).toBe(true);
    // Another process of that pid leads it now.
    expect(ownedGroup(500, seen, [{ pid: 500, pgid: 500, start: "Wed Dec  2 09:00:00 2026" }])).toBe(false);
    // The leader gone, a member seen left: still the same group.
    expect(ownedGroup(500, seen, [{ pid: 501, pgid: 500, start: "Tue Dec  1 10:00:01 2026" }])).toBe(true);
    // The leader gone, only members never seen: not ours.
    expect(ownedGroup(500, { leader: null, members: new Map() }, [{ pid: 900, pgid: 500, start: "Wed Dec  2 09:00:00 2026" }])).toBe(false);
    expect(ownedGroup(500, seen, [])).toBe(false);
    expect(ownedGroup(500, seen, null)).toBe(false);
  });

  test("an address the server printed is no guess, even when it is the one built from port (BRW-164, codex round 1)", async () => {
    const { m } = devManager({ readyTimeoutMs: 400 });
    const port = await freePort();
    const other = await freePort();
    // It prints its address at once and answers only much later (a long first build).
    const command = `echo "  Local: http://localhost:${port}/"; sleep 1000`;
    await expect(m.start("s1", { command, cwd, port })).rejects.toThrow(/did not answer/);
    await expect(m.start("s1", { command, cwd, port: other })).rejects.toThrow(new RegExp(`did not answer at http://localhost:${port}/`));
    expect(m.list("s1")).toMatchObject([{ url: `http://localhost:${port}/` }]);
  });

  test("handles of another launch never name a server of this one (BRW-164)", async () => {
    const first = new DevServerManager({ readyTimeoutMs: 10_000, probeIntervalMs: 50 });
    managers.push(first);
    const a = await first.start("s1", { command: `${BUN} server.ts`, cwd });
    expect(a.server.id).toMatch(/^dev-[0-9a-f]{12}-1$/);
    await first.shutdown();
    // The daemon starts again; the restored transcript still says the old handle.
    const second = new DevServerManager({ readyTimeoutMs: 10_000, probeIntervalMs: 50 });
    managers.push(second);
    const b = await second.start("s1", { command: `${BUN} server.ts`, cwd });
    expect(b.server.id).not.toBe(a.server.id);
    expect(() => second.logs("s1", a.server.id)).toThrow(/no dev server/);
    await expect(second.stop("s1", a.server.id)).rejects.toThrow(/no dev server/);
    expect(second.list("s1")).toMatchObject([{ id: b.server.id, status: "running" }]);
  });

  test("a retry with another port corrects an unconfirmed guess; a printed address stays (BRW-164)", async () => {
    const { m } = devManager({ readyTimeoutMs: 500 });
    const wrong = await freePort();
    const right = await freePort();
    const command = `FAKE_QUIET=1 FAKE_PORT=${right} ${BUN} server.ts`;
    await expect(m.start("s1", { command, cwd, port: wrong })).rejects.toThrow(new RegExp(`did not answer at http://localhost:${wrong}/`));
    const fixed = await m.start("s1", { command, cwd, port: right });
    expect(fixed).toMatchObject({ reused: true, server: { id: "dev-t-1", status: "running", url: `http://localhost:${right}/` } });
    // Running: a later port does not replace its address.
    const again = await m.start("s1", { command, cwd, port: wrong });
    expect(again.server.url).toBe(`http://localhost:${right}/`);
  });

  test("start refuses: an empty command, a folder that does not exist, a bad port", async () => {
    const { m } = devManager();
    await expect(m.start("s1", { command: "  ", cwd })).rejects.toThrow(/command is empty/);
    await expect(m.start("s1", { command: "true", cwd: join(root, "nope") })).rejects.toThrow(/no such folder/);
    await expect(m.start("s1", { command: "true", cwd, port: 70000 })).rejects.toThrow(/port must be/);
    expect(m.list("s1")).toEqual([]);
  });

  test("not ready in time: an error that says it still runs; starting again waits again; stop ends it", async () => {
    const { m } = devManager({ readyTimeoutMs: 500 });
    const pidFile = join(root, "silent.pid");
    await expect(m.start("s1", { command: `${savePid("$$", pidFile)}; echo compiling; sleep 1000`, cwd })).rejects.toThrow(
      /dev-t-1 printed no http:\/\/localhost:PORT address within 1 s \(start it again with port.*\)\. It is still running.*\ncompiling/s,
    );
    const pid = await readPid(pidFile);
    expect(alive(pid)).toBe(true);
    expect(m.list("s1")).toMatchObject([{ id: "dev-t-1", status: "starting" }]);
    const port = await freePort();
    await expect(m.start("s1", { command: `sleep 1000`, cwd, port })).rejects.toThrow(new RegExp(`did not answer at http://localhost:${port}/ within`));
    await expect(m.start("s1", { command: `${savePid("$$", pidFile)}; echo compiling; sleep 1000`, cwd })).rejects.toThrow(/dev-t-1 printed no/);
    await m.stop("s1", "dev-t-1");
    expect(await gone(pid)).toBe(true);
  });

  test("an aborted start stops waiting; the server keeps running", async () => {
    const { m } = devManager();
    const ac = new AbortController();
    const started = m.start("s1", { command: `FAKE_DELAY=2000 ${BUN} server.ts`, cwd }, ac.signal);
    setTimeout(() => ac.abort(), 200);
    await expect(started).rejects.toThrow(/aborted/);
    expect(m.list("s1")).toMatchObject([{ status: "starting" }]);
  });

  test("a session's servers stop with it, and it gets no new ones; the others keep theirs", async () => {
    const { m } = devManager();
    const pidFile = join(root, "s1.pid");
    await m.start("s1", { command: withChild(pidFile), cwd });
    const child = await readPid(pidFile);
    const other = await m.start("s2", { command: `${BUN} server.ts`, cwd });
    await m.stopSession("s1");
    expect(await gone(child)).toBe(true);
    expect(m.list("s1")).toEqual([]);
    await expect(m.start("s1", { command: `${BUN} server.ts`, cwd })).rejects.toThrow(/closing/);
    expect(m.list("s2")).toEqual([other.server]);
  });

  test("the daemon's exit: shutdown stops every server; the synchronous kill too", async () => {
    const a = devManager();
    const pidA = join(root, "a.pid");
    await a.m.start("s1", { command: withChild(pidA), cwd });
    const childA = await readPid(pidA);
    await a.m.shutdown();
    expect(await gone(childA)).toBe(true);
    await expect(a.m.start("s1", { command: "true", cwd })).rejects.toThrow(/closing/);

    const b = devManager();
    const pidB = join(root, "b.pid");
    await b.m.start("s2", { command: withChild(pidB), cwd });
    const childB = await readPid(pidB);
    b.m.killAllSync();
    expect(await gone(childB)).toBe(true);
    expect(b.m.list("s2")).toEqual([]);
  });
});

describe("permission: like bash", () => {
  const rules = () => new PermissionRules();
  const ctx = (mode: "ask" | "auto" | "bypass", args: unknown) => ({ mode, tool: "dev_server", args, cwd, scope: cwd, project: "/repo" });

  test("start asks in Ask, asks an unknown command in Auto, runs an allowlisted one; Bypass runs all", async () => {
    expect(await decide(ctx("ask", { action: "start", command: "pnpm dev" }), rules())).toMatchObject({
      allow: false,
      dangerous: false,
      reasons: [{ code: "ask_mode", params: { tool: "dev_server" } }],
      alwaysRules: [{ kind: "command", prefix: "pnpm dev" }],
    });
    expect(await decide(ctx("auto", { action: "start", command: "pnpm dev" }), rules())).toMatchObject({
      allow: false,
      reasons: [{ code: "unknown_command", params: { command: "pnpm dev" } }],
    });
    expect(await decide(ctx("auto", { action: "start", command: "echo hi" }), rules())).toEqual({ allow: true });
    expect(await decide(ctx("bypass", { action: "start", command: "rm -rf /" }), rules())).toEqual({ allow: true });
  });

  test("a «Всегда» rule from bash covers start too; the denylist and a folder outside are dangerous", async () => {
    const r = rules();
    await r.addProjectRules("/repo", [{ kind: "command", prefix: "pnpm dev" }]);
    expect(await decide(ctx("ask", { action: "start", command: "pnpm dev" }), r)).toEqual({ allow: true });
    expect(await decide(ctx("auto", { action: "start", command: "rm -rf ~/x" }), r)).toMatchObject({ allow: false, dangerous: true });
    const out = await decide(ctx("auto", { action: "start", command: "true", cwd: "../.." }), r);
    expect(out).toMatchObject({ allow: false, dangerous: true, reasons: [{ code: "outside_worktree", params: { path: join(root, "..") } }] });
    expect(await decide(ctx("auto", { action: "start", command: "echo hi", cwd: "web" }), r)).toEqual({ allow: true });
  });

  test("start in git's metadata folder is dangerous, also for an allowed command", async () => {
    await mkdir(join(cwd, ".git", "hooks"), { recursive: true });
    expect(await decide(ctx("auto", { action: "start", command: "true", cwd: ".git/hooks" }), rules())).toMatchObject({
      allow: false,
      dangerous: true,
      reasons: [{ code: "git_metadata" }],
    });
  });

  test("logs, stop, list are never asked; a turn that read the web asks before start only", async () => {
    for (const action of ["logs", "stop", "list"]) expect(await decide(ctx("ask", { action, id: "dev-t-1" }), rules())).toEqual({ allow: true });
    expect(taintedCall({ tool: "dev_server", args: { action: "start", command: "pnpm dev" } })).toBe(true);
    expect(taintedCall({ tool: "dev_server", args: { action: "list" } })).toBe(false);
    const taint = { code: "web_tainted" as const, params: { domain: "example.com" } };
    expect(await decide({ ...ctx("auto", { action: "start", command: "echo hi" }), taint }, rules())).toMatchObject({ allow: false, reasons: [taint] });
    expect(await decide({ ...ctx("auto", { action: "list" }), taint }, rules())).toEqual({ allow: true });
  });
});

describe("in sessions", () => {
  function setup(opts: Partial<SessionManagerOptions> = {}) {
    const llm = createFakeLlm();
    const events: ServerMessage[] = [];
    const manager = new SessionManager({
      streamFn: llm.streamFn,
      modelFactory: (id) => localModel(id, 4096, "http://llm.test/v1"),
      toolsFactory: createTools,
      taskTools: false,
      questionTool: false,
      worktreesDir: join(root, "home", "worktrees"),
      scratchDir: join(root, "home", "scratch"),
      designsDir: join(root, "home", "designs"),
      devServers: { readyTimeoutMs: 10_000, probeIntervalMs: 50, stopGraceMs: 1_000, launchTag: "t" },
      ...opts,
    });
    manager.subscribe((m) => events.push(m));
    sessionManagers.push(manager);
    return { llm, manager, events };
  }
  const FINAL: SessionStatus[] = ["done", "error", "stopped"];
  async function settled(m: SessionManager, id: string) {
    for (let i = 0; i < 2000; i++) {
      const s = m.get(id);
      if (s && FINAL.includes(s.status)) return s;
      await Bun.sleep(5);
    }
    throw new Error(`timeout: session ${id} settles`);
  }
  const results = (m: SessionManager, id: string) => m.snapshot(id).filter((x): x is Extract<ChatMessage, { role: "toolResult" }> => x.role === "toolResult");
  const devEvents = (events: ServerMessage[]) => events.filter((e): e is Extract<ServerMessage, { t: "devServers" }> => e.t === "devServers");

  test("the model starts, lists and stops a server; the clients get the list; the session's delete stops the rest", async () => {
    const { manager, llm, events } = setup();
    const pidFile = join(root, "child.pid");
    llm.reply(
      { toolCalls: [{ name: "dev_server", args: { action: "start", command: `${BUN} server.ts`, cwd: "web" } }] },
      { toolCalls: [{ name: "dev_server", args: { action: "start", command: `${BUN} server.ts`, cwd: "web" } }] },
      { toolCalls: [{ name: "dev_server", args: { action: "list" } }] },
      { toolCalls: [{ name: "dev_server", args: { action: "stop", id: "dev-t-1" } }] },
      { toolCalls: [{ name: "dev_server", args: { action: "start", command: withChild(pidFile) } }] },
      { text: ["Готово."] },
    );
    const s = await manager.create({ cwd, inPlace: true, prompt: "run it", model: "m", permissionMode: "bypass" });
    expect((await settled(manager, s.id)).status).toBe("done");
    const texts = results(manager, s.id).map((r) => [r.isError, r.text]);
    expect(texts[0]![0]).toBe(false);
    expect(texts[0]![1]).toMatch(new RegExp(`^Started: dev-t-1 at http://localhost:\\d+/\n\`.*server.ts\` in ${join(cwd, "web").replaceAll("\\", "\\\\")}$`));
    expect(texts[1]![1]).toMatch(/^Already running: dev-t-1 at /);
    expect(texts[2]![1]).toMatch(/^dev-t-1 {2}running {2}http:\/\/localhost:\d+\/ {2}`/);
    expect(texts[3]).toEqual([false, `Stopped dev-t-1 (\`${BUN} server.ts\`)`]);
    expect(texts[4]![1]).toMatch(/^Started: dev-t-2 at /);
    const last = devEvents(events).at(-1)!;
    expect(last).toMatchObject({ id: s.id, servers: [{ id: "dev-t-2", status: "running" }] });
    expect(manager.devServers.list(s.id)).toHaveLength(1);
    const child = await readPid(pidFile);
    await manager.delete(s.id);
    expect(await gone(child)).toBe(true);
    expect(devEvents(events).at(-1)).toEqual({ t: "devServers", id: s.id, servers: [] });
  });

  test("Ask asks before start like bash; a failed start is an error the model reads", async () => {
    const { manager, llm, events } = setup();
    llm.reply({ toolCalls: [{ name: "dev_server", args: { action: "start", command: "exit 4" } }] }, { text: ["ok"] });
    const s = await manager.create({ cwd, inPlace: true, prompt: "run", model: "m", permissionMode: "ask" });
    for (let i = 0; i < 500 && !events.some((e) => e.t === "permissionRequest"); i++) await Bun.sleep(5);
    const req = events.find((e): e is Extract<ServerMessage, { t: "permissionRequest" }> => e.t === "permissionRequest")!;
    expect(req.request).toMatchObject({ tool: "dev_server", args: { action: "start", command: "exit 4" }, reasons: [{ code: "ask_mode" }] });
    await manager.permissionReply(s.id, req.request.id, "once");
    await settled(manager, s.id);
    const [r] = results(manager, s.id);
    expect(r).toMatchObject({ isError: true });
    expect(r!.text).toMatch(/^dev_server: dev-t-1 exited with code 4 before it answered/);
  });

  test("the daemon's shutdown stops the servers", async () => {
    const { manager, llm } = setup();
    llm.reply({ text: ["ok"] });
    const s = await manager.create({ cwd, inPlace: true, prompt: "x", model: "m", permissionMode: "bypass" });
    await settled(manager, s.id);
    const pidFile = join(root, "shut.pid");
    await manager.devServers.start(s.id, { command: withChild(pidFile), cwd });
    const child = await readPid(pidFile);
    await manager.shutdown();
    expect(await gone(child)).toBe(true);
  });

  test("with the browser tools, start says to open the URL; after an external page tainted the session, browser_navigate to the server runs without asking (BRW-158)", async () => {
    const port = await freePort();
    const url = `http://localhost:${port}/`;
    const { manager, llm, events } = setup({ browserTools: true, modelFactory: (id) => localModel(id, 32_768, "http://llm.test/v1") });
    const seen: BrowserActionRequest[] = [];
    const key = {};
    manager.browser.setHost(key, (_sid, requestId, request) => {
      seen.push(request);
      // The page read first is an external one: the session is tainted when it opens its server (codex round 1).
      const page = { tabId: "t1", url: request.action === "navigate" ? String(request.args?.url) : "https://example.com/", title: "App", frames: [] };
      queueMicrotask(() => manager.browser.answer(key, requestId, { ok: true, result: request.action === "read_page" ? { ...page, tree: '- heading "App"', refs: 0, truncated: false } : { ...page, status: 200, loading: false } }));
      return true;
    });
    const command = `FAKE_PORT=${port} ${BUN} server.ts`;
    llm.reply(
      { toolCalls: [{ name: "dev_server", args: { action: "start", command } }] },
      { toolCalls: [{ name: "browser_read", args: {} }] },
      { toolCalls: [{ name: "browser_navigate", args: { url: `${url}about` } }] },
      { text: ["ok"] },
    );
    const s = await manager.create({ cwd, inPlace: true, prompt: "check the app", model: "m", permissionMode: "auto" });
    // Auto asks before an unknown command, like bash; the browser steps after it do not ask.
    for (let i = 0; i < 1000 && !events.some((e) => e.t === "permissionRequest"); i++) await Bun.sleep(5);
    const req = events.find((e): e is Extract<ServerMessage, { t: "permissionRequest" }> => e.t === "permissionRequest")!;
    expect(req.request.tool).toBe("dev_server");
    await manager.permissionReply(s.id, req.request.id, "once");
    expect((await settled(manager, s.id)).status).toBe("done");
    expect(events.filter((e) => e.t === "permissionRequest")).toHaveLength(1);
    const texts = results(manager, s.id).map((r) => r.text);
    expect(texts[0]).toContain(`Started: dev-t-1 at ${url}`);
    expect(texts[0]!.split("\n").at(-1)).toBe(browserHint(url));
    expect(texts[0]).toContain(`browser_navigate to ${url}`);
    expect(seen.map((r) => r.action)).toEqual(["read_page", "navigate"]);
    expect(seen[1]!.args?.url).toBe(`${url}about`);
    // Tainted by the external read, and still the session's own server opened without a question.
    expect(manager.get(s.id)!.webTaint).toEqual([{ kind: "fetch", domain: "example.com" }]);
  });

  test("after taint, the server's origin is trusted only while its own processes listen there (BRW-164)", async () => {
    const port = await freePort();
    const url = `http://localhost:${port}/`;
    const { manager, llm, events } = setup({ browserTools: true, modelFactory: (id) => localModel(id, 32_768, "http://llm.test/v1") });
    const seen: BrowserActionRequest[] = [];
    const key = {};
    manager.browser.setHost(key, (_sid, requestId, request) => {
      seen.push(request);
      const page = { tabId: "t1", url: request.action === "navigate" ? String(request.args?.url) : "https://example.com/", title: "App", frames: [] };
      queueMicrotask(() => manager.browser.answer(key, requestId, { ok: true, result: request.action === "read_page" ? { ...page, tree: "- x", refs: 0, truncated: false } : { ...page, status: 200, loading: false } }));
      return true;
    });
    const workerFile = join(root, "http.pid");
    // The launcher stays; its HTTP worker may end alone.
    const command = `FAKE_PIDFILE=${sh(workerFile)} FAKE_PORT=${port} ${BUN} server.ts & sleep 1000`;
    let swap!: () => void;
    const swapped = new Promise<void>((r) => (swap = r));
    llm.reply(
      { toolCalls: [{ name: "dev_server", args: { action: "start", command } }] },
      { toolCalls: [{ name: "browser_read", args: {} }] },
      { gate: swapped, toolCalls: [{ name: "browser_navigate", args: { url: `${url}admin` } }] },
      { text: ["ok"] },
    );
    const s = await manager.create({ cwd, inPlace: true, prompt: "check the app", model: "m", permissionMode: "auto" });
    const cards = () => events.filter((e): e is Extract<ServerMessage, { t: "permissionRequest" }> => e.t === "permissionRequest");
    for (let i = 0; i < 1000 && cards().length < 1; i++) await Bun.sleep(5);
    expect(cards()[0]!.request.tool).toBe("dev_server");
    await manager.permissionReply(s.id, cards()[0]!.request.id, "once");
    for (let i = 0; i < 2000 && seen.length < 1; i++) await Bun.sleep(5);
    expect(seen.map((r) => r.action)).toEqual(["read_page"]);
    // The worker ends (by itself: no process is ended by its number on Windows); another program takes the port while the
    // server still says running.
    const worker = await readPid(workerFile);
    await fetch(`${url}quit`).catch(() => {});
    expect(await gone(worker)).toBe(true);
    // Windows gives the port back a moment after its process is gone.
    let foreign!: ReturnType<typeof Bun.serve>;
    for (let tries = 0; !foreign; tries++) {
      try {
        foreign = Bun.serve({ port, hostname: "127.0.0.1", fetch: () => new Response("other") });
      } catch (err) {
        if (!onWindows || tries >= 100) throw err;
        await Bun.sleep(50);
      }
    }
    try {
      expect(manager.devServers.list(s.id)).toMatchObject([{ status: "running", url }]);
      swap();
      for (let i = 0; i < 2000 && cards().length < 2; i++) await Bun.sleep(5);
      const req = cards()[1];
      expect(req?.request).toMatchObject({ tool: "browser_navigate", reasons: [{ code: "web_tainted" }] });
      expect(seen.map((r) => r.action)).toEqual(["read_page"]);
      await manager.permissionReply(s.id, req!.request.id, "deny");
      await settled(manager, s.id);
    } finally {
      await foreign.stop(true);
    }
  });

  test("without the browser tools, start says nothing of the browser", () => {
    expect(browserHint("http://localhost:1/")).toBe("Check it in the browser: browser_navigate to http://localhost:1/, then browser_read and browser_console.");
  });

  test("a chat has no dev_server; a project session has it; off with the option", async () => {
    const { manager, llm } = setup();
    llm.reply({ text: ["a"] }, { text: ["b"] });
    const project = await manager.create({ cwd, inPlace: true, prompt: "x", model: "m", permissionMode: "bypass" });
    await settled(manager, project.id);
    const chat = await manager.create({ cwd: "", prompt: "y", model: "m", permissionMode: "bypass", chat: true });
    await settled(manager, chat.id);
    const names = (n: number) => (llm.calls[n]!.tools ?? []).map((t) => t.name);
    expect(names(0)).toContain("dev_server");
    expect(names(1)).not.toContain("dev_server");
    const off = setup({ devServerTool: false });
    off.llm.reply({ text: ["c"] });
    const s = await off.manager.create({ cwd, inPlace: true, prompt: "z", model: "m", permissionMode: "bypass" });
    await settled(off.manager, s.id);
    expect((off.llm.calls[0]!.tools ?? []).map((t) => t.name)).not.toContain("dev_server");
  });

  test("protocol 36 or later", () => {
    expect(PROTOCOL_VERSION).toBeGreaterThanOrEqual(36);
  });
});
