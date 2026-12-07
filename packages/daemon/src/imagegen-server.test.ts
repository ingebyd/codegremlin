// The image servers in the settings over the socket (IMG-203, protocol 50): `imageGen.settings` (read, change in
// config.json, a wrong folder), `imageServers.list` with a fake server and installs only in the test's own folders,
// `imageServers.start` of an install whose server answers already (broadcast to every client), and the refusals as
// `image_server_failed` (no such install, a git ComfyUI without its Python, stopping one Code Gremlin did not start).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ImageGenSettingsStore } from "./imagegen/settings.ts";
import { localModel } from "./models.ts";
import { systemPromptBuilder } from "./prompts/index.ts";
import type { ImageServersState } from "./protocol.ts";
import { startServer, type DaemonServer } from "./server.ts";
import { SessionManager } from "./sessions.ts";
import { startFakeImageServer } from "./testing/fake-image-server.ts";
import { createFakeLlm } from "./testing/fake-llm.ts";
import { TEST_TOKEN, TestClient } from "./testing/ws-client.ts";
import { createTools } from "./tools/index.ts";

let root: string;
let apps: string;
const managers: SessionManager[] = [];
const servers: DaemonServer[] = [];
const clients: TestClient[] = [];
const stops: (() => unknown)[] = [];
const opened: string[] = [];

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "gremlin-imgsrv-")));
  apps = join(root, "Applications");
  await mkdir(apps);
});

afterEach(async () => {
  opened.length = 0;
  for (const c of clients.splice(0)) c.close();
  for (const s of servers.splice(0)) await s.stop();
  for (const m of managers.splice(0)) await m.shutdown();
  for (const s of stops.splice(0)) await s();
  await rm(root, { recursive: true, force: true });
});

async function freePort(): Promise<number> {
  const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") });
  const port = s.port as number;
  s.stop(true);
  return port;
}

/** A daemon whose image servers are only on `ports` (never the real 8000, 8188, 7860) and installs only under `root`. */
async function setup(opts: { ports?: number[]; drawThingsPort?: number; store?: ImageGenSettingsStore } = {}) {
  const llm = createFakeLlm();
  const desktopPort = await freePort();
  const manager = new SessionManager({
    streamFn: llm.streamFn,
    modelFactory: (id) => localModel(id, 8192, "http://llm.test/v1"),
    toolsFactory: createTools,
    worktreesDir: join(root, "worktrees"),
    systemPrompt: systemPromptBuilder(),
    toolGroups: { startGroups: () => [] },
    imageServers: {
      home: root,
      appDirs: [apps],
      ports: opts.ports ?? [],
      drawThingsPort: opts.drawThingsPort ?? (await freePort()),
      // A free port of its own: without one ComfyUI Desktop's would be the real 8000 (REL-205).
      desktopSettingsPort: () => desktopPort,
      childServerPort: async () => undefined,
      appProcesses: async () => [],
      // Never the real `open`: no app of the user's is touched.
      openApp: async (app) => {
        opened.push(app);
        throw new Error(`Unable to find application named '${app}'`);
      },
      probeTimeoutMs: 500,
      probeIntervalMs: 20,
      readyTimeoutMs: 300,
    },
  });
  managers.push(manager);
  const server = startServer({
    manager,
    port: 0,
    probeModels: async () => ({ online: true, models: [] }),
    llmUrl: "http://llm.test/v1",
    token: TEST_TOKEN,
    ...(opts.store ? { imageGenSettings: opts.store } : {}),
  });
  servers.push(server);
  const connect = async () => {
    const client = await TestClient.connect(server.url);
    clients.push(client);
    client.send({ t: "hello", token: TEST_TOKEN });
    return { client, init: await client.waitFor("init") };
  };
  return { manager, connect };
}

const stateOf = (m: { state?: ImageServersState }) => m.state as ImageServersState;

describe("image servers over the socket (IMG-203)", () => {
  test("imageGen.settings: init carries them, a change goes to config.json and to every client, a wrong folder is refused", async () => {
    const configPath = join(root, "config.json");
    await writeFile(configPath, JSON.stringify({ web: { enabled: false } }));
    const store = (await ImageGenSettingsStore.load(configPath)).store;
    const { connect } = await setup({ store });
    const { client, init } = await connect();
    const other = (await connect()).client;
    expect(init.imageGenSettings).toEqual({ comfyuiPath: null });
    const folder = join(root, "MyComfy");
    client.send({ t: "imageGen.settings", reqId: "r1", changes: { comfyuiPath: folder } });
    expect((await client.waitFor("imageGenSettings", (m) => m.reqId === "r1")).settings).toEqual({ comfyuiPath: folder });
    expect((await other.waitFor("imageGenSettings", (m) => m.reqId === undefined)).settings).toEqual({ comfyuiPath: folder });
    expect(JSON.parse(await Bun.file(configPath).text())).toEqual({ web: { enabled: false }, imageGen: { comfyuiPath: folder } });
    client.send({ t: "imageGen.settings", reqId: "r2", changes: { comfyuiPath: "relative/folder" } });
    expect(await client.waitFor("error", (m) => m.reqId === "r2")).toMatchObject({ code: "image_gen_settings_invalid", params: { field: "comfyuiPath" } });
    client.send({ t: "imageGen.settings", reqId: "r3", changes: { comfyuiPath: null } });
    expect((await client.waitFor("imageGenSettings", (m) => m.reqId === "r3")).settings).toEqual({ comfyuiPath: null });
    client.send({ t: "imageGen.settings", reqId: "r4" });
    expect((await client.waitFor("imageGenSettings", (m) => m.reqId === "r4")).settings).toEqual({ comfyuiPath: null });
  });

  test("codex round 2: a store passed to the server feeds the installs too", async () => {
    const folder = join(root, "passed", "Comfy");
    await mkdir(join(folder, "comfy"), { recursive: true });
    await writeFile(join(folder, "main.py"), "");
    await writeFile(join(folder, "server.py"), "");
    const { connect } = await setup({ store: new ImageGenSettingsStore() });
    const { client } = await connect();
    client.send({ t: "imageGen.settings", reqId: "s1", changes: { comfyuiPath: folder } });
    await client.waitFor("imageGenSettings", (m) => m.reqId === "s1");
    client.send({ t: "imageServers.list", reqId: "l1" });
    const state = stateOf(await client.waitFor("imageServers", (m) => m.reqId === "l1"));
    expect(state.comfyuiPath).toBe(folder);
    expect(state.installs.map((i) => i.id)).toEqual([`comfyui-git:${folder}`]);
  });

  test("the server's own settings store feeds the installs: a git ComfyUI folder set over the socket is listed", async () => {
    const folder = join(root, "elsewhere", "Comfy");
    await mkdir(join(folder, "comfy"), { recursive: true });
    await writeFile(join(folder, "main.py"), "");
    await writeFile(join(folder, "server.py"), "");
    const { connect } = await setup();
    const { client } = await connect();
    client.send({ t: "imageServers.list", reqId: "l1" });
    expect(stateOf(await client.waitFor("imageServers", (m) => m.reqId === "l1")).installs).toEqual([]);
    client.send({ t: "imageGen.settings", reqId: "s1", changes: { comfyuiPath: folder } });
    await client.waitFor("imageGenSettings", (m) => m.reqId === "s1");
    client.send({ t: "imageServers.list", reqId: "l2" });
    const state = stateOf(await client.waitFor("imageServers", (m) => m.reqId === "l2"));
    expect(state.installs).toEqual([{ id: `comfyui-git:${folder}`, kind: "comfyui-git", path: folder, python: null, status: "stopped", owned: false }]);
    // Without its own Python it cannot start: refused with the daemon's reason.
    client.send({ t: "imageServers.start", reqId: "g1", id: `comfyui-git:${folder}` });
    const err = await client.waitFor("error", (m) => m.reqId === "g1");
    expect(err).toMatchObject({ code: "image_server_failed", params: { id: `comfyui-git:${folder}` } });
    expect(String(err.detail)).toContain("Python environment");
  });

  test("imageServers.list shows an answering server; start of an install whose server answers reaches every client", async () => {
    const dt = startFakeImageServer("drawthings");
    stops.push(dt.stop);
    await mkdir(join(apps, "Draw Things.app"));
    const { connect } = await setup({ drawThingsPort: dt.port });
    const { client } = await connect();
    const other = (await connect()).client;
    client.send({ t: "imageServers.list", reqId: "l1" });
    const listed = stateOf(await client.waitFor("imageServers", (m) => m.reqId === "l1"));
    expect(listed.servers).toEqual([{ kind: "drawthings", url: dt.url, port: dt.port }]);
    // No process of the app listens (fake `appProcesses`): the install itself is not running.
    expect(listed.installs).toEqual([{ id: "drawthings", kind: "drawthings", path: join(apps, "Draw Things.app"), status: "stopped", owned: false }]);
    client.send({ t: "imageServers.start", reqId: "s1", id: "drawthings" });
    const answer = stateOf(await client.waitFor("imageServers", (m) => m.reqId === "s1"));
    expect(answer.servers.map((s) => s.kind)).toEqual(["drawthings"]);
    // The server answered already: no app opened.
    expect(opened).toEqual([]);
    await other.waitFor("imageServers", (m) => m.reqId === undefined);
  });

  test("refusals: no such install, stopping one Code Gremlin did not start", async () => {
    const { connect } = await setup();
    const { client } = await connect();
    client.send({ t: "imageServers.start", reqId: "a", id: "comfyui-desktop" });
    expect(await client.waitFor("error", (m) => m.reqId === "a")).toMatchObject({ code: "image_server_failed", params: { id: "comfyui-desktop" } });
    client.send({ t: "imageServers.stop", reqId: "b", id: "drawthings" });
    const err = await client.waitFor("error", (m) => m.reqId === "b");
    expect(err).toMatchObject({ code: "image_server_failed", params: { id: "drawthings" } });
    expect(String(err.detail)).toContain("not started by Code Gremlin");
  });
});

describe("codex round 1 (IMG-203)", () => {
  test("a start that does not come through the socket (the agent's tool) still reaches every client; the state names its folder", async () => {
    const dt = startFakeImageServer("drawthings");
    stops.push(dt.stop);
    await mkdir(join(apps, "Draw Things.app"));
    const { manager, connect } = await setup({ drawThingsPort: dt.port });
    const { client } = await connect();
    await manager.imageServers.start("drawthings");
    const m = await client.waitFor("imageServers", (x) => x.reqId === undefined);
    expect(stateOf(m).comfyuiPath).toBeNull();
    expect(stateOf(m).servers.map((s) => s.kind)).toEqual(["drawthings"]);
  });
});
