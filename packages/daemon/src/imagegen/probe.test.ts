// IMG-201: who answers on a port, by its answer: ComfyUI by `/system_stats`, Draw Things by its options, and oMLX,
// AUTOMATIC1111 or a web server never taken for either; the checkpoint list in both node API forms; `/free`; the port
// of ComfyUI Desktop's server from its settings and from a command line. Fake servers on random ports only.
import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startFakeServer } from "../testing/fake-servers.ts";
import { startFakeImageServer } from "../testing/fake-image-server.ts";
import { startTimeSync } from "./apps.ts";
import { childServer, comboOptions, comfyuiCheckpoints, comfyuiDesktopPort, comfyuiDiffusionModels, comfyuiFree, comfyuiNodeInputs, identifyServer, ImageServerHttpError, isComfyuiStats, isDrawThingsOptions, portArg } from "./probe.ts";

const stops: (() => unknown)[] = [];
afterEach(async () => {
  for (const s of stops.splice(0)) await s();
});

async function freePort(): Promise<number> {
  const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") });
  const port = s.port as number;
  s.stop(true);
  return port;
}

describe("identifyServer", () => {
  test("ComfyUI by its /system_stats, with its version and devices", async () => {
    const s = startFakeImageServer("comfyui");
    stops.push(s.stop);
    expect(await identifyServer("127.0.0.1", s.port)).toEqual({ kind: "comfyui", version: "0.3.99", devices: ["mps"] });
  });

  test("Draw Things by its options", async () => {
    const s = startFakeImageServer("drawthings", { checkpoints: ["flux_1_schnell_q5p.ckpt"] });
    stops.push(s.stop);
    expect(await identifyServer("127.0.0.1", s.port)).toEqual({ kind: "drawthings", model: "flux_1_schnell_q5p.ckpt" });
  });

  test("oMLX on the port ComfyUI Desktop takes by default is not ComfyUI", async () => {
    const omlx = startFakeServer("omlx", { omlxModels: [{ id: "Qwen3-8B-4bit", loaded: true }] });
    stops.push(() => omlx.stop());
    expect(await identifyServer("127.0.0.1", omlx.port)).toEqual({ kind: "other" });
    expect(omlx.log.map((l) => l.path)).toEqual(["/system_stats", "/sdapi/v1/options"]);
  });

  test("AUTOMATIC1111 and a plain web server are someone else; a closed port is silent", async () => {
    const a1111 = startFakeImageServer("a1111");
    stops.push(a1111.stop);
    expect(await identifyServer("127.0.0.1", a1111.port)).toEqual({ kind: "other" });
    const web = startFakeServer("web");
    stops.push(() => web.stop());
    expect(await identifyServer("127.0.0.1", web.port)).toEqual({ kind: "other" });
    expect(await identifyServer("127.0.0.1", await freePort(), { timeoutMs: 500 })).toEqual({ kind: "silent" });
  });

  test("shapes: what is close but not the real answer", () => {
    expect(isComfyuiStats({ system: { python_version: "3", os: "darwin" }, devices: [] })).toBe(false);
    expect(isComfyuiStats({ system: { python_version: "3", os: "darwin", embedded_python: false }, devices: [] })).toBe(true);
    expect(isComfyuiStats({ status: "healthy", default_model: null, engine_pool: null })).toBe(false);
    expect(isDrawThingsOptions({ seed_mode: "x", sd_model_checkpoint: "y", model: "m" })).toBe(false);
    expect(isDrawThingsOptions({ seed_mode: "x" })).toBe(false);
  });
});

describe("ComfyUI calls", () => {
  test("checkpoints in the old and the new node API form", async () => {
    const old = startFakeImageServer("comfyui", { checkpoints: ["a.safetensors", "b.ckpt"] });
    const neu = startFakeImageServer("comfyui", { checkpoints: ["c.safetensors"], comboForm: true });
    stops.push(old.stop, neu.stop);
    expect(await comfyuiCheckpoints(old.url)).toEqual(["a.safetensors", "b.ckpt"]);
    expect(await comfyuiCheckpoints(`${neu.url}/`)).toEqual(["c.safetensors"]);
    expect(comboOptions("x")).toEqual([]);
  });

  test("free sends both flags; a server that is not ComfyUI fails clearly", async () => {
    const s = startFakeImageServer("comfyui");
    stops.push(s.stop);
    await comfyuiFree(s.url);
    await comfyuiFree(s.url, { unloadModels: false });
    expect(s.state.log.filter((l) => l.path === "/free").map((l) => l.body)).toEqual([
      { unload_models: true, free_memory: true },
      { unload_models: false, free_memory: true },
    ]);
    const dt = startFakeImageServer("drawthings");
    stops.push(dt.stop);
    await expect(comfyuiCheckpoints(dt.url)).rejects.toBeInstanceOf(ImageServerHttpError);
    await expect(comfyuiFree(`http://127.0.0.1:${await freePort()}`)).rejects.toMatchObject({ status: null });
  });

  test("REL-210: an object_info body that breaks off or runs out of time is an error, not a missing node", async () => {
    const broken = startFakeImageServer("comfyui", { diffusionModels: ["flux-2-klein-4b.safetensors"], brokenNode: "UNETLoader" });
    stops.push(broken.stop);
    await expect(comfyuiDiffusionModels(broken.url)).rejects.toThrow(/unreadable answer to object_info\/UNETLoader/);
    // Headers sent, the body never ends.
    const stall = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => new Response(new ReadableStream({ start: (c) => c.enqueue(new TextEncoder().encode('{"VAELoader": ')) }), { headers: { "content-type": "application/json" } }),
    });
    stops.push(() => stall.stop(true));
    await expect(comfyuiNodeInputs(`http://127.0.0.1:${stall.port}`, "VAELoader", 300)).rejects.toBeInstanceOf(ImageServerHttpError);
    // A ComfyUI without the node answers `{}`: no node, no error.
    const none = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json({}) });
    stops.push(() => none.stop(true));
    expect(await comfyuiNodeInputs(`http://127.0.0.1:${none.port}`, "UNETLoader")).toBeUndefined();
    expect(await comfyuiDiffusionModels(`http://127.0.0.1:${none.port}`)).toEqual([]);
  });

  test("REL-205: free does not follow a redirect: no POST reaches the other server, and it fails", async () => {
    const other = startFakeImageServer("comfyui");
    stops.push(other.stop);
    const redirect = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response(null, { status: 307, headers: { location: `${other.url}/free` } }) });
    stops.push(() => redirect.stop(true));
    await expect(comfyuiFree(`http://127.0.0.1:${redirect.port}`)).rejects.toBeInstanceOf(ImageServerHttpError);
    expect(other.state.log.some((l) => l.path === "/free")).toBe(false);
  });
});

describe("ComfyUI Desktop's port", () => {
  test("REL-205: the server child of a process is found before it listens, with its group, start time and port", async () => {
    // A descendant whose command line runs a `main.py --port N` (as ComfyUI Desktop's Python), in a group of its own.
    const child = spawn("/bin/sh", ["-c", "sleep 30; :", "main.py", "--port", "4321"], { detached: true, stdio: "ignore" });
    stops.push(() => child.pid && process.kill(-child.pid, "SIGKILL"));
    let found = await childServer(process.pid);
    for (let i = 0; i < 40 && found?.pid !== child.pid; i++) {
      await Bun.sleep(25);
      found = await childServer(process.pid);
    }
    expect(found).toMatchObject({ pid: child.pid, pgid: child.pid, port: 4321 });
    expect(found!.start).toBe(startTimeSync(child.pid!)!);
    expect(await childServer(child.pid!)).toBeUndefined();
  });

  test("codex round 2 (REL-205): a shell that runs main.py and waits is not the server; its main.py child is", async () => {
    const outer = spawn("/bin/sh", ["-c", `/bin/sh -c "sleep 30; :" main.py --port 4321; :`, "main.py", "--port", "1"], { detached: true, stdio: "ignore" });
    stops.push(() => outer.pid && process.kill(-outer.pid, "SIGKILL"));
    let found = await childServer(process.pid);
    for (let i = 0; i < 40 && found?.port !== 4321; i++) {
      await Bun.sleep(25);
      found = await childServer(process.pid);
    }
    expect(found?.port).toBe(4321);
    expect(found?.pid).not.toBe(outer.pid);
  });

  test("from its settings, through config.json's basePath", async () => {
    const home = await mkdtemp(join(tmpdir(), "img-desktop-"));
    stops.push(() => rm(home, { recursive: true, force: true }));
    expect(comfyuiDesktopPort(home)).toBeUndefined();
    const support = join(home, "Library", "Application Support", "ComfyUI");
    const base = join(home, "Documents", "ComfyUI");
    await mkdir(support, { recursive: true });
    await mkdir(join(base, "user", "default"), { recursive: true });
    await writeFile(join(support, "config.json"), JSON.stringify({ basePath: base }));
    expect(comfyuiDesktopPort(home)).toBeUndefined();
    await writeFile(join(base, "user", "default", "comfy.settings.json"), JSON.stringify({ "Comfy.Server.LaunchArgs": { port: "8001" } }));
    expect(comfyuiDesktopPort(home)).toBe(8001);
  });

  test("from the launcher's installations (Comfy Desktop 1.2): the one launched last", async () => {
    const home = await mkdtemp(join(tmpdir(), "img-desktop-"));
    stops.push(() => rm(home, { recursive: true, force: true }));
    const support = join(home, "Library", "Application Support", "Comfy Desktop");
    await mkdir(support, { recursive: true });
    await writeFile(
      join(support, "installations.json"),
      JSON.stringify([
        { id: "a", launchArgs: "--enable-manager --port 8123", lastLaunchedAt: 1 },
        { id: "b", launchArgs: "--port 8456", lastLaunchedAt: 2 },
      ]),
    );
    expect(comfyuiDesktopPort(home)).toBe(8456);
    await writeFile(join(support, "installations.json"), JSON.stringify([{ id: "a", launchArgs: "--enable-manager", lastLaunchedAt: 1 }]));
    expect(comfyuiDesktopPort(home)).toBeUndefined();
  });

  test("--port of a command line", () => {
    expect(portArg("/x/.venv/bin/python main.py --listen 127.0.0.1 --port 8001 --log-stdout")).toBe(8001);
    expect(portArg("python main.py --port=8188")).toBe(8188);
    expect(portArg("python main.py --port-x 1")).toBeUndefined();
    expect(portArg("python main.py --port 99999")).toBeUndefined();
  });
});
