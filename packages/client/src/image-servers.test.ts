// DaemonClient and the image servers of the settings (IMG-203, protocol 50): the settings from `init`, a change and a
// refused folder, the servers listed with a fake Draw Things (installs only in the test's own folders), a start that
// resolves with the state, and a refusal as `image_server_failed`.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { startFakeImageServer } from "@code-gremlin/daemon/src/testing/fake-image-server.ts";
import { DaemonClient } from "./client.ts";
import { TEST_TOKEN, makeHome, startDaemon, waitFor, type TestDaemon, type TestHome } from "./testing/daemon.ts";

let home: TestHome;
let d: TestDaemon;
let c: DaemonClient;
let dt: ReturnType<typeof startFakeImageServer>;
let apps: string;

beforeEach(async () => {
  home = await makeHome();
  dt = startFakeImageServer("drawthings");
  apps = join(home.home, "Applications");
  await mkdir(join(apps, "Draw Things.app"), { recursive: true });
  d = await startDaemon(home, 0, undefined, {
    // Never the real Mac: installs only under the test home, a server only on the fake's port, no app opened.
    imageServers: {
      home: home.home,
      appDirs: [apps],
      ports: [],
      drawThingsPort: dt.port,
      desktopSettingsPort: () => undefined,
      childServerPort: async () => undefined,
      appProcesses: async () => [],
      openApp: async () => {
        throw new Error("no app is opened in tests");
      },
      probeTimeoutMs: 500,
      probeIntervalMs: 20,
      readyTimeoutMs: 300,
    },
  });
  c = new DaemonClient({ port: d.port, token: TEST_TOKEN, backoff: { initialMs: 20, maxMs: 200 } });
  c.start();
  await waitFor(c, (s) => s.connection.status === "connected", "connected");
});

afterEach(async () => {
  c.stop();
  await d.stop();
  dt.stop();
  await home.dispose();
});

test("imageGenSettings: from init, changed, a relative folder refused", async () => {
  await waitFor(c, (s) => s.imageGen.settings !== null, "init settings");
  expect(c.getState().imageGen.settings).toEqual({ comfyuiPath: null });
  expect(await c.imageGenSettings({ comfyuiPath: "/opt/ComfyUI" })).toEqual({ comfyuiPath: "/opt/ComfyUI" });
  expect(c.getState().imageGen.settings).toEqual({ comfyuiPath: "/opt/ComfyUI" });
  await expect(c.imageGenSettings({ comfyuiPath: "ComfyUI" })).rejects.toMatchObject({ error: { code: "image_gen_settings_invalid", params: { field: "comfyuiPath" } } });
});

test("imageServers lists installs and servers; a start resolves with the state; a refusal is image_server_failed", async () => {
  const state = await c.imageServers();
  expect(state.installs.map((i) => [i.id, i.status, i.owned])).toEqual([["drawthings", "stopped", false]]);
  expect(state.servers).toEqual([{ kind: "drawthings", url: dt.url, port: dt.port }]);
  expect(c.getState().imageGen.servers).toEqual(state);
  // Its server answers already: the start returns it without opening the app.
  expect((await c.startImageServer("drawthings")).servers.map((s) => s.kind)).toEqual(["drawthings"]);
  await expect(c.stopImageServer("drawthings")).rejects.toMatchObject({ error: { code: "image_server_failed", params: { id: "drawthings" } } });
});

test("codex round 2: every snapshot carries a growing seq (an older one does not replace a newer one: desktop img203)", async () => {
  const first = await c.imageServers();
  const second = await c.imageServers();
  expect(first.seq).toBeGreaterThan(0);
  expect(second.seq).toBeGreaterThan(first.seq!);
  expect(c.getState().imageGen.servers?.seq).toBe(second.seq);
});

test("IMG-209 (protocol 51): a ComfyUI's servers entry carries its image models by kind, 3D models left out", async () => {
  const comfy = startFakeImageServer("comfyui", {
    checkpoints: [],
    diffusionModels: ["flux-2-klein-4b.safetensors", "trellis_2_int8_convrot.safetensors"],
    textEncoders: ["qwen_3_4b.safetensors"],
    vaes: ["flux2-vae.safetensors"],
  });
  const d2 = await startDaemon(home, 0, undefined, {
    imageServers: {
      home: home.home,
      appDirs: [],
      // Draw Things' port among the ones looked at, so its entry is really there (REL-210).
      ports: [comfy.port, dt.port],
      drawThingsPort: dt.port,
      desktopSettingsPort: () => undefined,
      childServerPort: async () => undefined,
      appProcesses: async () => [],
      openApp: async () => {
        throw new Error("no app is opened in tests");
      },
      probeTimeoutMs: 500,
      probeIntervalMs: 20,
      readyTimeoutMs: 300,
    },
  });
  const c2 = new DaemonClient({ port: d2.port, token: TEST_TOKEN, backoff: { initialMs: 20, maxMs: 200 } });
  try {
    c2.start();
    await waitFor(c2, (s) => s.connection.status === "connected", "connected");
    const state = await c2.imageServers();
    const server = state.servers.find((x) => x.kind === "comfyui");
    expect(server?.models).toEqual([{ name: "flux-2-klein-4b.safetensors", kind: "diffusion_model", family: "Flux 2 Klein 4B" }]);
    // Draw Things has no list of its own: found first, then no `models` on it.
    const drawThings = state.servers.find((x) => x.kind === "drawthings");
    expect(drawThings).toMatchObject({ kind: "drawthings", port: dt.port });
    expect(drawThings && "models" in drawThings).toBe(false);
  } finally {
    c2.stop();
    await d2.stop();
    comfy.stop();
  }
});
