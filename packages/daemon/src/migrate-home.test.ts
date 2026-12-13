import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describeMigration, looksLikeDaemon, migrateHome } from "./migrate-home.ts";

let root: string;
let from: string;
let to: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "gremlin-migrate-"));
  from = join(root, ".coding-agent");
  to = join(root, ".code-gremlin");
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function seedLegacy(): Promise<void> {
  await mkdir(join(from, "sessions"), { recursive: true });
  await writeFile(join(from, "sessions", "s1.json"), '{"id":"s1"}');
  await writeFile(join(from, "config.json"), "{}");
}

test("old folder and no new one: the whole folder moves", async () => {
  await seedLegacy();
  const m = await migrateHome(from, to);
  expect(m.result).toBe("moved");
  expect(existsSync(from)).toBe(false);
  expect(await readFile(join(to, "sessions", "s1.json"), "utf8")).toBe('{"id":"s1"}');
  expect((await readdir(to)).sort()).toEqual(["config.json", "sessions"]);
  expect(describeMigration(m)).toContain("moved the data folder");
});

test("both folders exist: neither is touched", async () => {
  await seedLegacy();
  await mkdir(join(to, "sessions"), { recursive: true });
  await writeFile(join(to, "sessions", "s2.json"), '{"id":"s2"}');
  const m = await migrateHome(from, to);
  expect(m.result).toBe("both-exist");
  expect(await readdir(join(from, "sessions"))).toEqual(["s1.json"]);
  expect(await readdir(join(to, "sessions"))).toEqual(["s2.json"]);
  expect(describeMigration(m)).toContain("left as it is");
});

test("no old folder: nothing happens, the new folder is not created", async () => {
  const m = await migrateHome(from, to);
  expect(m.result).toBe("no-legacy");
  expect(existsSync(to)).toBe(false);
  expect(describeMigration(m)).toContain("nothing to move");
});

/** A process whose command line looks like `<runtime> src/index.ts`, without running a daemon. */
function fakeDaemonProcess() {
  return spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)", "src/index.ts"]);
}

test("a live daemon of the old version keeps its folder", async () => {
  await seedLegacy();
  const child = fakeDaemonProcess();
  try {
    await writeFile(join(from, "daemon.json"), JSON.stringify({ port: 4000, pid: child.pid, token: "t", startedAt: 1 }));
    const m = await migrateHome(from, to);
    expect(m).toEqual({ result: "legacy-daemon-running", from, to, pid: child.pid! });
    expect(existsSync(to)).toBe(false);
    expect(existsSync(join(from, "sessions", "s1.json"))).toBe(true);
  } finally {
    child.kill("SIGKILL");
  }
});

test("a stale daemon.json does not stop the move", async () => {
  await seedLegacy();
  const child = spawn("true");
  await new Promise((r) => child.on("exit", r));
  await writeFile(join(from, "daemon.json"), JSON.stringify({ port: 4000, pid: child.pid, token: "t", startedAt: 1 }));
  expect((await migrateHome(from, to)).result).toBe("moved");
  expect(existsSync(join(to, "daemon.json"))).toBe(true);
});

test("a reused pid of an unrelated process does not stop the move", async () => {
  await seedLegacy();
  const child = spawn("sleep", ["30"]);
  try {
    await writeFile(join(from, "daemon.json"), JSON.stringify({ port: 4000, pid: child.pid, token: "t", startedAt: 1 }));
    expect(looksLikeDaemon(child.pid!)).toBe(false);
    expect((await migrateHome(from, to)).result).toBe("moved");
  } finally {
    child.kill("SIGKILL");
  }
});

test("CLI-234: a launcher moves the old folder before its lock makes the new one", async () => {
  await mkdir(from);
  await writeFile(join(from, "config.json"), "{}");
  // In a process of its own: the default folders follow HOME, read once per process.
  const script = `
    import { migrateBeforeLock } from ${JSON.stringify(join(import.meta.dir, "migrate-home.ts"))};
    import { takeStartLock } from ${JSON.stringify(join(import.meta.dir, "start-lock.ts"))};
    const to = ${JSON.stringify(to)};
    const first = await migrateBeforeLock(to);
    const lock = await takeStartLock(to);
    const second = await migrateBeforeLock(to);
    await lock?.release();
    console.log(JSON.stringify({ first, locked: lock !== null, second }));
  `;
  const run = Bun.spawnSync([process.execPath, "-e", script], { env: { PATH: process.env.PATH!, HOME: root } });
  expect(run.stderr.toString()).toBe("");
  expect(JSON.parse(run.stdout.toString())).toEqual({ first: null, locked: true, second: null });
  expect(await readFile(join(to, "config.json"), "utf8")).toBe("{}");
  expect(existsSync(from)).toBe(false);
});
