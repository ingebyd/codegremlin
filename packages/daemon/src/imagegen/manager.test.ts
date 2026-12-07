// IMG-201: the image servers' state, starting and stopping. ComfyUI Desktop and Draw Things are fake app bundles in a
// temporary folder whose "app" is a fake server process; a git ComfyUI is a temporary checkout whose `venv/bin/python`
// runs the fake ComfyUI. Only random ports are asked (never the real 8000, 8188 or 7860); every process a test starts
// is stopped.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startFakeServer } from "../testing/fake-servers.ts";
import { startFakeImageServer } from "../testing/fake-image-server.ts";
import { startTimeSync, type AppProcess } from "./apps.ts";
import { ImageServerError, ImageServers, type ImageServersOptions } from "./manager.ts";

const BUN = process.execPath;
const FAKE = join(import.meta.dir, "..", "testing", "fake-image-server.ts");

let home: string;
let apps: string;
const children: ChildProcess[] = [];
const stops: (() => unknown)[] = [];

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "img-manager-"));
  apps = join(home, "Applications");
  await mkdir(apps);
});

afterEach(async () => {
  for (const s of stops.splice(0)) await s();
  for (const c of children.splice(0)) {
    try {
      if (c.pid) process.kill(-c.pid, "SIGKILL");
    } catch {
      // Gone.
    }
  }
  await rm(home, { recursive: true, force: true });
});

async function freePort(): Promise<number> {
  const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") });
  const port = s.port as number;
  s.stop(true);
  return port;
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Kills process group `pgid` (a test's server that left the group of the process it started from). */
function killGroup(pgid: number): void {
  try {
    process.kill(-pgid, "SIGKILL");
  } catch {
    // Gone.
  }
}

async function gone(pid: number, ms = 5_000): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (!alive(pid)) return true;
    await Bun.sleep(50);
  }
  return !alive(pid);
}

/**
 * A fake app process: the fake server of `kind` on `port` (or none with `silent`), in a group of its own, with `args`
 * (those `open --args` gives a new launch).
 */
function spawnApp(kind: "comfyui" | "drawthings", port: number, silent = false, args: string[] = []): ChildProcess {
  const child = spawn(BUN, [FAKE, "--kind", kind, "--port", String(port), ...args], {
    detached: true,
    stdio: "ignore",
    env: { ...process.env, ...(silent ? { FAKE_SILENT: "1" } : {}) },
  });
  children.push(child);
  return child;
}

/** Fake app control: which "app" processes run per bundle, and an `open` that starts one with its `--args`. */
function fakeApps(launch: Record<string, (args: string[]) => ChildProcess>) {
  const running = new Map<string, ChildProcess>();
  const opened: string[] = [];
  const procs = async (app: string): Promise<AppProcess[]> => {
    const c = running.get(app);
    if (!c?.pid || c.exitCode !== null || c.signalCode !== null) return [];
    const start = startTimeSync(c.pid);
    return start ? [{ pid: c.pid, pgid: c.pid, start }] : [];
  };
  const open = async (app: string, args: string[]) => {
    opened.push(app);
    const name = app.split("/").pop()!;
    const make = launch[name];
    if (!make) throw new Error(`Unable to find application named '${name}'`);
    running.set(app, make(args));
  };
  return { running, opened, procs, open };
}

async function gitCheckout(dir: string, env = ""): Promise<string> {
  await mkdir(join(dir, "comfy"), { recursive: true });
  await writeFile(join(dir, "main.py"), "");
  await writeFile(join(dir, "server.py"), "");
  await mkdir(join(dir, "venv", "bin"), { recursive: true });
  const python = join(dir, "venv", "bin", "python");
  // `python main.py --listen H --port N --disable-auto-launch`: the fake ComfyUI takes `--port` from those arguments.
  await writeFile(python, `#!/bin/sh\n${env} exec "${BUN}" "${FAKE}" --kind comfyui "$@"\n`);
  await chmod(python, 0o755);
  return python;
}

/** ComfyUI Desktop's port in a test's manager: a free one of its own, never the real 8000 (REL-205). */
const desktopPorts = new WeakMap<ImageServers, number>();

async function manager(extra: Partial<ImageServersOptions> = {}): Promise<ImageServers> {
  const desktopPort = await freePort();
  const m = new ImageServers({
    home,
    appDirs: [apps],
    ports: [],
    readyTimeoutMs: 10_000,
    probeIntervalMs: 50,
    probeTimeoutMs: 500,
    quitGraceMs: 2_000,
    appLaunchTimeoutMs: 3_000,
    gitPort: await freePort(),
    drawThingsPort: await freePort(),
    desktopSettingsPort: () => desktopPort,
    childServerPort: async () => undefined,
    devServers: { stopGraceMs: 500, probeIntervalMs: 50 },
    ...extra,
  });
  stops.push(() => m.shutdown());
  desktopPorts.set(m, desktopPort);
  return m;
}

describe("ImageServers: apps", () => {
  test("oMLX on ComfyUI Desktop's port is not taken for ComfyUI; starting Desktop finds the port it moved to", async () => {
    await mkdir(join(apps, "ComfyUI.app"));
    const omlx = startFakeServer("omlx", { omlxModels: [{ id: "Qwen3-8B-4bit", loaded: true }] });
    stops.push(() => omlx.stop());
    const comfyPort = await freePort();
    const fake = fakeApps({ "ComfyUI.app": (a) => spawnApp("comfyui", comfyPort, false, a) });
    const m = await manager({
      ports: [omlx.port],
      // Desktop's settings say oMLX's port; the server it starts moved to the next free one (its `--port`).
      desktopSettingsPort: () => omlx.port,
      childServerPort: async () => (fake.running.size > 0 ? comfyPort : undefined),
      appProcesses: fake.procs,
      openApp: fake.open,
    });
    const before = await m.snapshot();
    expect(before.servers).toEqual([]);
    expect(before.installs).toEqual([{ id: "comfyui-desktop", kind: "comfyui-desktop", path: join(apps, "ComfyUI.app"), status: "stopped", owned: false }]);

    const server = await m.start("comfyui-desktop");
    expect(server).toEqual({ kind: "comfyui", url: `http://127.0.0.1:${comfyPort}`, port: comfyPort, version: "0.3.99", ownedBy: "comfyui-desktop" });
    expect(fake.opened).toEqual([join(apps, "ComfyUI.app")]);
    const after = await m.snapshot();
    expect(after.installs[0]).toMatchObject({ status: "running", owned: true, url: `http://127.0.0.1:${comfyPort}` });
    expect(after.servers).toEqual([server]);
    // Started again: the one that runs, not a second app.
    expect(await m.start("comfyui-desktop")).toEqual(server);
    expect(fake.opened).toHaveLength(1);

    const pid = fake.running.get(join(apps, "ComfyUI.app"))!.pid!;
    await m.stop("comfyui-desktop");
    expect(await gone(pid)).toBe(true);
    expect((await m.snapshot()).installs[0]).toMatchObject({ status: "stopped", owned: false });
  });

  test("an app the user runs is used but never stopped", async () => {
    await mkdir(join(apps, "Draw Things.app"));
    const port = await freePort();
    const fake = fakeApps({});
    fake.running.set(join(apps, "Draw Things.app"), spawnApp("drawthings", port));
    const m = await manager({ drawThingsPort: port, ports: [port], appProcesses: fake.procs, openApp: fake.open });
    const server = await m.start("drawthings");
    expect(server).toEqual({ kind: "drawthings", url: `http://127.0.0.1:${port}`, port });
    expect(fake.opened).toEqual([]);
    expect((await m.snapshot()).installs[0]).toMatchObject({ id: "drawthings", status: "running", owned: false });
    await expect(m.stop("drawthings")).rejects.toThrow("was not started by Code Gremlin");
    await m.shutdown();
    expect(alive(fake.running.get(join(apps, "Draw Things.app"))!.pid!)).toBe(true);
  });

  test("Draw Things with its HTTP API off: the error says where to turn it on; the app it opened stops", async () => {
    await mkdir(join(apps, "Draw Things.app"));
    const port = await freePort();
    const fake = fakeApps({ "Draw Things.app": (a) => spawnApp("drawthings", port, true, a) });
    const m = await manager({ drawThingsPort: port, readyTimeoutMs: 800, appProcesses: fake.procs, openApp: fake.open });
    const err = await m.start("drawthings").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ImageServerError);
    expect(String(err)).toContain("Turn it on in Draw Things: Settings, API Server");
    expect((await m.snapshot()).installs[0]).toMatchObject({ status: "stopped", owned: true });
    const pid = fake.running.get(join(apps, "Draw Things.app"))!.pid!;
    await m.stop("drawthings");
    expect(await gone(pid)).toBe(true);
  });

  test("Desktop's server in a group of its own stops with the app; a git ComfyUI on Desktop's port is not Desktop", async () => {
    await mkdir(join(apps, "ComfyUI.app"));
    const port = await freePort();
    // The app runs its server as a job of its own group (`set -m`), so a signal to the app's group does not reach it.
    const app = (args: string[]) => {
      const c = spawn("/bin/bash", ["-c", `set -m; "${BUN}" "${FAKE}" --kind comfyui --port ${port} & wait`, "bash", ...args], { detached: true, stdio: "ignore" });
      children.push(c);
      return c;
    };
    const fake = fakeApps({ "ComfyUI.app": app });
    const m = await manager({ appProcesses: fake.procs, openApp: fake.open, childServerPort: async () => port });
    const server = await m.start("comfyui-desktop");
    expect(server.ownedBy).toBe("comfyui-desktop");
    const serverPid = Number((await Bun.$`/usr/sbin/lsof -nP -iTCP:${port} -sTCP:LISTEN -t`.text()).trim().split("\n")[0]);
    await m.stop("comfyui-desktop");
    expect(await gone(serverPid)).toBe(true);

    // Desktop closed, a git ComfyUI of someone else on its port: listed as a server, Desktop stays stopped.
    const other = spawnApp("comfyui", port);
    const m2 = await manager({ appProcesses: async () => [], desktopSettingsPort: () => port });
    for (let i = 0; i < 100 && (await m2.servers()).length === 0; i++) await Bun.sleep(50);
    const snap = await m2.snapshot();
    expect(snap.servers).toHaveLength(1);
    expect(snap.installs[0]).toMatchObject({ id: "comfyui-desktop", status: "stopped" });
    expect(alive(other.pid!)).toBe(true);
  });

  test("one caller's abort ends only its wait; Draw Things on its set port is found", async () => {
    await mkdir(join(apps, "Draw Things.app"));
    const port = await freePort();
    const fake = fakeApps({ "Draw Things.app": (a) => spawnApp("drawthings", port, false, a) });
    const m = await manager({ drawThingsPort: port, appProcesses: fake.procs, openApp: fake.open });
    const ac = new AbortController();
    const first = m.start("drawthings", ac.signal).catch((e: unknown) => e);
    const second = m.start("drawthings");
    ac.abort();
    expect(await first).toBeInstanceOf(ImageServerError);
    expect(await second).toMatchObject({ kind: "drawthings", port, ownedBy: "drawthings" });
    expect((await m.servers()).map((x) => x.port)).toEqual([port]);
  });

  test("REL-205: the test setup gives ComfyUI Desktop a free port of its own, never the real 8000", async () => {
    await mkdir(join(apps, "ComfyUI.app"));
    const m = await manager({ appProcesses: async () => [] });
    const port = desktopPorts.get(m)!;
    expect(port).not.toBe(8000);
    const s = startFakeImageServer("comfyui", { port });
    stops.push(s.stop);
    expect((await m.servers()).map((x) => x.port)).toEqual([port]);
  });

  test("REL-205: an app the user opened while the daemon's open ran (no launch argument) is the user's, never stopped", async () => {
    await mkdir(join(apps, "Draw Things.app"));
    const port = await freePort();
    // `open` brought up the app the user had just opened: it started after the call, but without the daemon's argument.
    const fake = fakeApps({ "Draw Things.app": () => spawnApp("drawthings", port) });
    const m = await manager({ drawThingsPort: port, appProcesses: fake.procs, openApp: fake.open });
    const server = await m.start("drawthings");
    expect(fake.opened).toHaveLength(1);
    expect(server).toEqual({ kind: "drawthings", url: `http://127.0.0.1:${port}`, port });
    expect((await m.snapshot()).installs[0]).toMatchObject({ status: "running", owned: false });
    await expect(m.stop("drawthings")).rejects.toThrow("was not started by Code Gremlin");
    await m.shutdown();
    expect(alive(fake.running.get(join(apps, "Draw Things.app"))!.pid!)).toBe(true);
  });

  test("REL-205: Desktop's server process is the daemon's from its spawn on: a stop while it loads stops it too", async () => {
    await mkdir(join(apps, "ComfyUI.app"));
    const port = await freePort();
    // The app starts its server in a group of its own; the server loads for a minute before it listens.
    const app = (args: string[]) => {
      const c = spawn("/bin/bash", ["-c", `set -m; FAKE_DELAY=60000 "${BUN}" "${FAKE}" --kind comfyui --port ${port} & wait`, "bash", ...args], { detached: true, stdio: "ignore" });
      children.push(c);
      return c;
    };
    const fake = fakeApps({ "ComfyUI.app": app });
    let childPid = 0;
    const m = await manager({
      appProcesses: fake.procs,
      openApp: fake.open,
      childServerPort: async () => port,
      // The app's child as `ps` shows it (the fake server is not a `main.py`).
      childServer: async (pid) => {
        const kid = Number((await Bun.$`/usr/bin/pgrep -P ${pid}`.nothrow().text()).trim().split("\n")[0]);
        const start = kid > 0 ? startTimeSync(kid) : null;
        if (!start) return undefined;
        const pgid = Number((await Bun.$`/bin/ps -o pgid= -p ${kid}`.text()).trim());
        // Its group is cleaned up even when the stop under test fails to.
        if (childPid !== kid) stops.push(() => killGroup(kid));
        childPid = kid;
        return { pid: kid, pgid, start, port };
      },
    });
    const started = m.start("comfyui-desktop").catch((e: unknown) => e);
    for (let i = 0; i < 100 && childPid === 0; i++) await Bun.sleep(50);
    expect(childPid).toBeGreaterThan(0);
    const appPid = fake.running.get(join(apps, "ComfyUI.app"))!.pid!;
    await m.stop("comfyui-desktop");
    expect(await gone(appPid)).toBe(true);
    expect(await gone(childPid)).toBe(true);
    expect(await started).toBeInstanceOf(ImageServerError);
  });

  test("codex round 1 (REL-205): a server the app started after the start ran out of time stops with it, by stop and by killAllSync", async () => {
    await mkdir(join(apps, "ComfyUI.app"));
    for (const how of ["stop", "killAllSync"] as const) {
      const port = await freePort();
      // The app starts its server (in a group of its own) only once the user turns it on: after the start's wait.
      const app = (args: string[]) => {
        const c = spawn("/bin/bash", ["-c", `trap 'set -m; "${BUN}" "${FAKE}" --kind comfyui --port ${port} & wait' USR1; while :; do sleep 0.05; done`, "bash", ...args], { detached: true, stdio: "ignore" });
        children.push(c);
        return c;
      };
      const fake = fakeApps({ "ComfyUI.app": app });
      const childOf = (pid: number) => {
        const kid = Number(Bun.spawnSync(["/usr/bin/pgrep", "-P", String(pid), "-f", FAKE]).stdout.toString().trim().split("\n")[0]);
        const start = kid > 0 ? startTimeSync(kid) : null;
        if (!start) return undefined;
        stops.push(() => killGroup(kid));
        return { pid: kid, pgid: Number(Bun.spawnSync(["/bin/ps", "-o", "pgid=", "-p", String(kid)]).stdout.toString().trim()), start, port };
      };
      const m = await manager({ readyTimeoutMs: 300, appProcesses: fake.procs, openApp: fake.open, childServerPort: async () => port, childServer: async (pid) => childOf(pid), childServerSync: childOf });
      expect(await m.start("comfyui-desktop").catch((e: unknown) => e)).toBeInstanceOf(ImageServerError);
      const appPid = fake.running.get(join(apps, "ComfyUI.app"))!.pid!;
      process.kill(appPid, "SIGUSR1");
      let kid: number | undefined;
      for (let i = 0; i < 100 && !kid; i++) {
        kid = childOf(appPid)?.pid;
        if (!kid) await Bun.sleep(50);
      }
      expect(kid).toBeGreaterThan(0);
      if (how === "stop") await m.stop("comfyui-desktop");
      else m.killAllSync();
      expect(await gone(appPid)).toBe(true);
      expect(await gone(kid!)).toBe(true);
    }
  });

  test("codex round 2 (REL-205): a command line ps could not read once is asked again: the app the daemon opened stays its own", async () => {
    await mkdir(join(apps, "Draw Things.app"));
    const port = await freePort();
    const fake = fakeApps({ "Draw Things.app": (a) => spawnApp("drawthings", port, false, a) });
    let failures = 1;
    const m = await manager({
      drawThingsPort: port,
      appProcesses: fake.procs,
      openApp: fake.open,
      processArgs: async (pid) => (failures-- > 0 ? null : (await Bun.$`/bin/ps -ww -o args= -p ${pid}`.text()).trim()),
    });
    expect(await m.start("drawthings")).toMatchObject({ port, ownedBy: "drawthings" });
  });

  test("an app that does not open, and an unknown install", async () => {
    await mkdir(join(apps, "ComfyUI.app"));
    const fake = fakeApps({});
    const m = await manager({ appProcesses: fake.procs, openApp: fake.open });
    await expect(m.start("comfyui-desktop")).rejects.toThrow("Unable to find application");
    await expect(m.start("comfyui-git:/nowhere")).rejects.toThrow("no such image server install");
  });
});

describe("ImageServers: a git ComfyUI", () => {
  test("starts main.py in its venv on a free port, is running and owned, stops with its process", async () => {
    const dir = join(home, "ComfyUI");
    await gitCheckout(dir);
    const m = await manager();
    const id = `comfyui-git:${dir}`;
    expect((await m.snapshot()).installs).toEqual([{ id, kind: "comfyui-git", path: dir, python: join(dir, "venv", "bin", "python"), status: "stopped", owned: false }]);
    // Two starts at once: one process.
    const [a, b] = await Promise.all([m.start(id), m.start(id)]);
    expect(a).toEqual(b);
    expect(a).toMatchObject({ kind: "comfyui", ownedBy: id, version: "0.3.99" });
    const snap = await m.snapshot();
    expect(snap.installs[0]).toMatchObject({ status: "running", owned: true, url: a.url });
    expect(snap.servers).toEqual([a]);
    const pid = Number((await Bun.$`/usr/sbin/lsof -nP -iTCP:${a.port} -sTCP:LISTEN -t`.text()).trim().split("\n")[0]);
    expect(pid).toBeGreaterThan(0);
    await m.stop(id);
    expect(await gone(pid)).toBe(true);
    expect((await m.snapshot()).installs[0]).toMatchObject({ status: "stopped", owned: false });
    await expect(m.stop(id)).rejects.toThrow("was not started by Code Gremlin");
  });

  test("the process is the daemon's while it loads: stop ends it before it answered", async () => {
    const dir = join(home, "ComfyUI");
    await gitCheckout(dir, "FAKE_DELAY=60000");
    const m = await manager();
    const id = `comfyui-git:${dir}`;
    const started = m.start(id).catch((e: unknown) => e);
    let snap = await m.snapshot();
    for (let i = 0; i < 100 && !snap.installs[0]!.owned; i++) {
      await Bun.sleep(50);
      snap = await m.snapshot();
    }
    expect(snap.installs[0]).toMatchObject({ status: "starting", owned: true });
    await m.stop(id);
    expect(await started).toBeInstanceOf(ImageServerError);
    expect((await m.snapshot()).installs[0]).toMatchObject({ status: "stopped", owned: false });
  });

  test("codex round 2 (IMG-203): a loading ComfyUI whose folder left the settings stays listed and stoppable; owning it is told", async () => {
    const custom = join(home, "elsewhere", "comfy");
    await gitCheckout(custom, "FAKE_DELAY=60000");
    let path: string | null = custom;
    const m = await manager({ comfyuiPath: () => path });
    let changes = 0;
    m.onChange(() => changes++);
    const id = `comfyui-git:${custom}`;
    const started = m.start(id).catch((e: unknown) => e);
    let snap = await m.snapshot();
    for (let i = 0; i < 100 && !snap.installs[0]?.owned; i++) {
      await Bun.sleep(50);
      snap = await m.snapshot();
    }
    // Told at the start and again once its process was its own.
    expect(changes).toBeGreaterThanOrEqual(2);
    path = null;
    expect((await m.snapshot()).installs).toMatchObject([{ id, status: "starting", owned: true }]);
    await m.stop(id);
    await started;
    expect((await m.snapshot()).installs).toEqual([]);
  });

  test("REL-205: a git ComfyUI that answers after its start ran out of time is running and the daemon's; starting it again finishes its start", async () => {
    const dir = join(home, "ComfyUI");
    await gitCheckout(dir, "FAKE_DELAY=1500");
    const m = await manager({ readyTimeoutMs: 500 });
    const id = `comfyui-git:${dir}`;
    const err = await m.start(id).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ImageServerError);
    const port = Number(/localhost:(\d+)/.exec(String(err))?.[1]);
    expect(port).toBeGreaterThan(0);
    let up = false;
    for (let i = 0; i < 100 && !up; i++) {
      up = await fetch(`http://127.0.0.1:${port}/system_stats`).then((r) => r.ok, () => false);
      if (!up) await Bun.sleep(50);
    }
    expect(up).toBe(true);
    expect(await m.start(id)).toMatchObject({ kind: "comfyui", port, ownedBy: id });
    const snap = await m.snapshot();
    expect(snap.installs[0]).toMatchObject({ status: "running", owned: true });
    expect(snap.servers).toMatchObject([{ port, ownedBy: id }]);
  });

  test("REL-205: the snapshot sees a late git ComfyUI as running and the daemon's without a new start", async () => {
    const dir = join(home, "ComfyUI");
    await gitCheckout(dir, "FAKE_DELAY=1500");
    const m = await manager({ readyTimeoutMs: 500 });
    const id = `comfyui-git:${dir}`;
    const err = await m.start(id).catch((e: unknown) => e);
    const port = Number(/localhost:(\d+)/.exec(String(err))?.[1]);
    let snap = await m.snapshot();
    for (let i = 0; i < 100 && snap.servers.length === 0; i++) {
      await Bun.sleep(50);
      snap = await m.snapshot();
    }
    expect(snap.servers).toMatchObject([{ port, ownedBy: id }]);
    expect(snap.installs[0]).toMatchObject({ status: "running", owned: true });
  });

  test("two ComfyUI installs started at once: one server", async () => {
    await mkdir(join(apps, "ComfyUI.app"));
    const dir = join(home, "ComfyUI");
    await gitCheckout(dir);
    const fake = fakeApps({ "ComfyUI.app": (a) => spawnApp("comfyui", 1, false, a) });
    const m = await manager({ appProcesses: fake.procs, openApp: fake.open });
    const [a, b] = await Promise.all([m.start(`comfyui-git:${dir}`), m.start("comfyui-desktop")]);
    expect(b).toEqual(a);
    expect(a.ownedBy).toBe(`comfyui-git:${dir}`);
    expect(fake.opened).toEqual([]);
  });

  test("the folder from the settings; an exit before it answered; no venv", async () => {
    const custom = join(home, "elsewhere", "comfy");
    await gitCheckout(custom, "FAKE_EXIT=3");
    let path: string | null = custom;
    const m = await manager({ comfyuiPath: () => path });
    const err = await m.start(`comfyui-git:${custom}`).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ImageServerError);
    expect(String(err)).toContain("exited with code 3");
    path = null;
    expect((await m.snapshot()).installs).toEqual([]);

    const bare = join(home, "ComfyUI");
    await mkdir(join(bare, "comfy"), { recursive: true });
    await writeFile(join(bare, "main.py"), "");
    await writeFile(join(bare, "server.py"), "");
    await expect(m.start(`comfyui-git:${bare}`)).rejects.toThrow("no Python environment of its own");
  });

  test("a ComfyUI someone else runs is used, not started twice", async () => {
    const dir = join(home, "ComfyUI");
    await gitCheckout(dir);
    const port = await freePort();
    const other = spawnApp("comfyui", port);
    const m = await manager({ ports: [port] });
    for (let i = 0; i < 100 && (await m.servers()).length === 0; i++) await Bun.sleep(50);
    const server = await m.start(`comfyui-git:${dir}`);
    expect(server).toEqual({ kind: "comfyui", url: `http://127.0.0.1:${port}`, port, version: "0.3.99" });
    expect((await m.snapshot()).installs[0]).toMatchObject({ status: "stopped", owned: false });
    await expect(m.stop(`comfyui-git:${dir}`)).rejects.toThrow("was not started");
    expect(alive(other.pid!)).toBe(true);
  });
});

describe("ImageServers: the daemon stops", () => {
  test("killAllSync stops what it started at once; shutdown refuses new starts", async () => {
    await mkdir(join(apps, "ComfyUI.app"));
    const dir = join(home, "ComfyUI");
    await gitCheckout(dir);
    const appPort = await freePort();
    const fake = fakeApps({ "ComfyUI.app": (a) => spawnApp("comfyui", appPort, false, a) });
    const m = await manager({ appProcesses: fake.procs, openApp: fake.open, childServerPort: async () => appPort });
    const git = await m.start(`comfyui-git:${dir}`);
    const gitPid = Number((await Bun.$`/usr/sbin/lsof -nP -iTCP:${git.port} -sTCP:LISTEN -t`.text()).trim().split("\n")[0]);
    // Desktop is a second ComfyUI: started on its own, it is used as it is, so the app opens only once none answers.
    await m.stop(`comfyui-git:${dir}`);
    expect(await gone(gitPid)).toBe(true);
    await m.start("comfyui-desktop");
    const appPid = fake.running.get(join(apps, "ComfyUI.app"))!.pid!;
    m.killAllSync();
    expect(await gone(appPid)).toBe(true);
    await expect(m.start("comfyui-desktop")).rejects.toThrow("the daemon is stopping");
  });

  test("killAllSync stops a git ComfyUI", async () => {
    const dir = join(home, "ComfyUI");
    await gitCheckout(dir);
    const m = await manager();
    const git = await m.start(`comfyui-git:${dir}`);
    const pid = Number((await Bun.$`/usr/sbin/lsof -nP -iTCP:${git.port} -sTCP:LISTEN -t`.text()).trim().split("\n")[0]);
    m.killAllSync();
    expect(await gone(pid)).toBe(true);
  });
});
