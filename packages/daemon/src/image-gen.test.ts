// Tool group `image_gen` (IMG-202) in sessions, with a fake model and fake ComfyUI / Draw Things servers: the full path
// "generate, image in the session's images, image in the chat", `image.read` of it, `image_server_start` through the
// permission mode, errors when no server answers, the group off (no image tools nor rules in the request), turned on by
// the user's words, the Designer's start groups, and the group's tokens.
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Context } from "@mariozechner/pi-ai";
import { estimateOverhead } from "./compaction/core.ts";
import { gitOk } from "./git.ts";
import { pngSize } from "./imagegen/generate.ts";
import { localModel } from "./models.ts";
import { decide } from "./permissions/policy.ts";
import { PermissionRules } from "./permissions/store.ts";
import { renderGroupDoc, systemPromptBuilder } from "./prompts/index.ts";
import type { ChatMessage, PermissionMode, ServerMessage, SessionStatus, ToolGroupName } from "./protocol.ts";
import { SessionManager, type SessionManagerOptions } from "./sessions.ts";
import { startFakeImageServer } from "./testing/fake-image-server.ts";
import { createFakeLlm, type FakeLlm } from "./testing/fake-llm.ts";
import { autoGroups } from "./tool-groups.ts";
import { createTools } from "./tools/index.ts";
import { IMAGE_GEN_TOOLS, imageNameOf } from "./tools/image-gen.ts";

let root: string;
let repo: string;
let apps: string;
const managers: SessionManager[] = [];
const opened: string[] = [];
const stops: (() => unknown)[] = [];

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "gremlin-imggen-")));
  repo = join(root, "repo");
  apps = join(root, "Applications");
  await mkdir(repo);
  await mkdir(apps);
  await writeFile(join(repo, "README.md"), "hello\n");
  await gitOk(repo, ["init", "-q", "-b", "main"]);
  await gitOk(repo, ["add", "-A"]);
  await gitOk(repo, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "initial"]);
});

afterEach(async () => {
  opened.length = 0;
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

function fakeServer(kind: "comfyui" | "drawthings", checkpoints?: string[]) {
  const s = startFakeImageServer(kind, checkpoints ? { checkpoints } : {});
  stops.push(s.stop);
  return s;
}

/**
 * A daemon as `index.ts` makes it (groups on demand, the image tools), with a fake model; image servers only on `ports`
 * (never the real 8000, 8188, 7860) and installs only in the test's own folder.
 */
async function setup(opts: Partial<SessionManagerOptions> & { ports?: number[]; window?: number; imageTools?: boolean } = {}) {
  const llm = createFakeLlm();
  const desktopPort = await freePort();
  const { ports, window, ...rest } = opts;
  const manager = new SessionManager({
    streamFn: llm.streamFn,
    modelFactory: (id) => localModel(id, window ?? 8192, "http://llm.test/v1"),
    toolsFactory: createTools,
    worktreesDir: join(root, "worktrees"),
    imagesDir: join(root, "home", "images"),
    designsDir: join(root, "home", "designs"),
    systemPrompt: systemPromptBuilder(),
    toolGroups: { startGroups: () => [] },
    imageTools: true,
    imageServers: {
      home: root,
      appDirs: [apps],
      ports: ports ?? [],
      drawThingsPort: await freePort(),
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
    imageGen: { pollMs: 10, randomSeed: () => 1234 },
    ...rest,
  });
  managers.push(manager);
  const events: ServerMessage[] = [];
  manager.subscribe((m) => events.push(m));
  return { manager, llm, events };
}

const FINAL: SessionStatus[] = ["done", "error", "stopped"];
async function until<T>(fn: () => T | undefined | false, what: string): Promise<T> {
  for (let i = 0; i < 2000; i++) {
    const v = fn();
    if (v) return v;
    await Bun.sleep(5);
  }
  throw new Error(`timeout: ${what}`);
}
const settled = (m: SessionManager, id: string) =>
  until(() => {
    const s = m.get(id);
    return s && FINAL.includes(s.status) ? s : undefined;
  }, "settled");
const waiting = (m: SessionManager, id: string) =>
  until(() => {
    const s = m.get(id);
    return s?.status === "waiting" && s.permissionRequest ? s : undefined;
  }, "waits");

const code = (m: SessionManager, prompt: string, permissionMode: PermissionMode = "bypass") => m.create({ cwd: repo, prompt, model: "m", inPlace: true, permissionMode });
const names = (ctx: Context) => (ctx.tools ?? []).map((t) => t.name);
const results = (m: SessionManager, id: string) => m.snapshot(id).filter((x): x is Extract<ChatMessage, { role: "toolResult" }> => x.role === "toolResult");
const lastText = (ctx: Context): string => {
  const m = ctx.messages.at(-1)!;
  return typeof m.content === "string" ? m.content : m.content.map((c) => ("text" in c ? c.text : "")).join("");
};
const enable = { name: "tools_enable", args: { name: "image_gen" } };

describe("generate, image in the session", () => {
  test("ComfyUI: the image is saved in the session's images, shown in the chat, read by name; the model gets a short text", async () => {
    const comfy = fakeServer("comfyui");
    const { manager, llm, events } = await setup({ ports: [comfy.port] });
    llm.reply({ toolCalls: [enable] }, { toolCalls: [{ name: "image_generate", args: { prompt: "A red fox in snow", width: 512, height: 512 } }] }, { text: ["Done."] });
    const s = await code(manager, "сгенерируй картинку: лиса");
    expect((await settled(manager, s.id)).status).toBe("done");

    // The model got text: name, path, size, seed; no image data.
    const after = llm.calls[2]!;
    const text = lastText(after);
    expect(text).toContain("Saved a-red-fox-in-snow.png (512x512");
    expect(text).toContain("Seed 1234");
    expect(text).toContain("model sd_xl_base_1.0.safetensors");
    const last = after.messages.at(-1)!;
    expect(typeof last.content === "string" || last.content.every((c) => c.type === "text")).toBe(true);

    // On disk, in the session's images folder (outside the project).
    const file = join(root, "home", "images", s.id, "a-red-fox-in-snow.png");
    expect(existsSync(file)).toBe(true);
    expect(text).toContain(file);
    expect(pngSize(readFileSync(file))).toEqual({ width: 512, height: 512 });
    expect(existsSync(join(repo, "a-red-fox-in-snow.png"))).toBe(false);

    // In the chat: the result names the image and carries its data, live and in the snapshot.
    const shown = results(manager, s.id).find((r) => r.toolName === "image_generate")!;
    expect(shown.isError).toBe(false);
    expect(shown.images).toEqual([{ name: "a-red-fox-in-snow.png", mimeType: "image/png", bytes: readFileSync(file).length, data: readFileSync(file).toString("base64") }]);
    const live = events.find((e): e is Extract<ServerMessage, { t: "message" }> => e.t === "message" && e.message.role === "toolResult" && e.message.toolName === "image_generate");
    expect(live?.message.role === "toolResult" && live.message.images?.[0]?.data).toBe(readFileSync(file).toString("base64"));
    expect(manager.readImage(s.id, "a-red-fox-in-snow.png")).toEqual({ name: "a-red-fox-in-snow.png", mimeType: "image/png", data: readFileSync(file).toString("base64") });
    expect(() => manager.readImage(s.id, "../x.png")).toThrow();
  });

  test("a second image of the same prompt gets a name of its own; Draw Things when ComfyUI does not answer", async () => {
    const dt = fakeServer("drawthings");
    const { manager, llm } = await setup({ ports: [dt.port] });
    const gen = { name: "image_generate", args: { prompt: "cat", width: 640, height: 640, seed: 9 } };
    llm.reply({ toolCalls: [enable] }, { toolCalls: [gen] }, { toolCalls: [gen] }, { text: ["ok"] });
    const s = await code(manager, "draw me a cat");
    await settled(manager, s.id);
    const shown = results(manager, s.id).filter((r) => r.toolName === "image_generate");
    expect(shown.map((r) => r.images?.[0]?.name)).toEqual(["cat.png", "cat-2.png"]);
    expect(shown[0]!.text).toContain("Seed 9");
    expect(shown[0]!.text).toContain("Draw Things");
    expect(dt.state.log.filter((l) => l.path === "/sdapi/v1/txt2img")).toHaveLength(2);
  });

  test("a chat saves into its own folder", async () => {
    const comfy = fakeServer("comfyui");
    const { manager, llm } = await setup({ ports: [comfy.port] });
    llm.reply({ toolCalls: [enable] }, { toolCalls: [{ name: "image_generate", args: { prompt: "sun", width: 512, height: 512 } }] }, { text: ["ok"] });
    const chat = await manager.create({ cwd: "", chat: true, prompt: "нарисуй солнце", model: "m" });
    await settled(manager, chat.id);
    expect(existsSync(join(root, "home", "designs", chat.id, "images", "sun.png"))).toBe(true);
  });

  test("no server: a clear error naming what to do; Draw Things installed: its HTTP API hint", async () => {
    await mkdir(join(apps, "Draw Things.app"));
    const { manager, llm } = await setup();
    llm.reply({ toolCalls: [enable] }, { toolCalls: [{ name: "image_generate", args: { prompt: "x", width: 512, height: 512 } }] }, { text: ["ok"] });
    const s = await code(manager, "generate an image");
    await settled(manager, s.id);
    const r = results(manager, s.id).find((x) => x.toolName === "image_generate")!;
    expect(r.isError).toBe(true);
    expect(r.text).toContain("No image server answers. Start one with image_server_start: drawthings.");
    expect(r.text).toContain("Settings, API Server, protocol HTTP");
    expect(r.images).toBeUndefined();
  });

  test("nothing installed: says so", async () => {
    const { manager, llm } = await setup();
    llm.reply({ toolCalls: [enable] }, { toolCalls: [{ name: "image_servers", args: {} }, { name: "image_generate", args: { prompt: "x", width: 512, height: 512 } }] }, { text: ["ok"] });
    const s = await code(manager, "x");
    await settled(manager, s.id);
    const [list, gen] = results(manager, s.id).filter((x) => x.toolName.startsWith("image_"));
    expect(list!.text).toContain("neither ComfyUI nor Draw Things is installed");
    expect(gen!.text).toContain("No image server found");
  });

  test("models and free on ComfyUI", async () => {
    const comfy = fakeServer("comfyui");
    const { manager, llm } = await setup({ ports: [comfy.port] });
    llm.reply({ toolCalls: [enable] }, { toolCalls: [{ name: "image_models", args: {} }, { name: "image_free", args: {} }] }, { text: ["ok"] });
    const s = await code(manager, "x");
    await settled(manager, s.id);
    const [models, free] = results(manager, s.id).filter((x) => x.toolName.startsWith("image_"));
    expect(models!.text).toContain("flux1-schnell.safetensors");
    expect(free!.text).toContain("unloads its models");
    expect(comfy.state.log.find((l) => l.path === "/free")?.body).toEqual({ unload_models: true, free_memory: true });
  });

  test("IMG-209: the user's ComfyUI (no checkpoints, Flux 2 Klein and 3D models): the list marks the kind, a picture comes from Flux 2", async () => {
    const comfy = startFakeImageServer("comfyui", {
      checkpoints: [],
      diffusionModels: ["flux-2-klein-4b.safetensors", "pixal3d_int8_convrot.safetensors", "trellis_2_int8_convrot.safetensors"],
      textEncoders: ["qwen_3_4b.safetensors"],
      vaes: ["flux2-vae.safetensors", "trellis_2_shape_dec_int8_convrot.safetensors"],
    });
    stops.push(comfy.stop);
    const { manager, llm } = await setup({ ports: [comfy.port] });
    llm.reply({ toolCalls: [enable] }, { toolCalls: [{ name: "image_models", args: {} }] }, { toolCalls: [{ name: "image_generate", args: { prompt: "a fox", negative: "blur", width: 512, height: 512, seed: 3 } }] }, { text: ["ok"] });
    const s = await code(manager, "x");
    await settled(manager, s.id);
    const [models, generated] = results(manager, s.id).filter((x) => x.toolName.startsWith("image_m") || x.toolName === "image_generate");
    expect(models!.text).toBe("ComfyUI models:\nflux-2-klein-4b.safetensors (diffusion model, Flux 2 Klein 4B)");
    expect(generated!.text).toMatch(/4 steps, model flux-2-klein-4b.safetensors, ComfyUI\. The negative prompt was not used: Flux 2 Klein 4B is distilled/);
  });
});

describe("images on disk and the snapshot", () => {
  test("only the newest generated images within the snapshot's budget are read; the rest stay named for image.read", async () => {
    const comfy = fakeServer("comfyui");
    const { manager, llm } = await setup({ ports: [comfy.port] });
    const gen = (prompt: string) => ({ toolCalls: [{ name: "image_generate", args: { prompt, width: 512, height: 512 } }] });
    llm.reply({ toolCalls: [enable] }, gen("one"), gen("two"), gen("three"), { text: ["ok"] });
    const s = await code(manager, "x");
    await settled(manager, s.id);
    // Each image under the 3 MB of one (base64), two of them fill most of the 6 MB budget.
    const dir = join(root, "home", "images", s.id);
    for (const n of ["one", "two", "three"]) await writeFile(join(dir, `${n}.png`), Buffer.alloc(2_200_000, 1));
    const shown = results(manager, s.id).filter((r) => r.toolName === "image_generate");
    expect(shown.map((r) => r.images![0]!.data !== undefined)).toEqual([false, true, true]);
    expect(shown[0]!.images![0]!.name).toBe("one.png");
    expect(manager.readImage(s.id, "one.png").data.length).toBeGreaterThan(2_900_000);
  });

  test("a file replaced or grown after its check is never read: through a link, past the size, cut (REL-206)", async () => {
    const comfy = fakeServer("comfyui");
    const { manager, llm } = await setup({ ports: [comfy.port] });
    llm.reply({ toolCalls: [enable] }, { toolCalls: [{ name: "image_generate", args: { prompt: "fox", width: 512, height: 512 } }] }, { text: ["ok"] });
    const s = await code(manager, "x");
    await settled(manager, s.id);
    const file = join(root, "home", "images", s.id, "fox.png");
    const secret = join(root, "secret.txt");
    await writeFile(secret, "secret");
    const big = join(root, "big.png");
    await writeFile(big, Buffer.alloc(6_000_000, 1));
    // Each swap with what a read may give: the checked bytes or nothing; a grown file nothing (never a cut one).
    const png = Buffer.from("png").toString("base64");
    const swaps: [() => void, (string | undefined)[]][] = [
      [
        () => {
          fs.rmSync(file);
          fs.symlinkSync(secret, file);
        },
        [undefined, png],
      ],
      [
        () => {
          fs.rmSync(file);
          fs.copyFileSync(big, file);
        },
        [undefined, png],
      ],
      [() => fs.appendFileSync(file, "more"), [undefined]],
    ];
    // The swap right after the file is checked, by its name (`lstatSync`) or through its descriptor (`fstatSync`): what
    // is read must be what was checked, or nothing.
    const { lstatSync, fstatSync, openSync } = fs;
    for (const [swap, allowed] of swaps) {
      fs.rmSync(file, { force: true });
      await writeFile(file, "png");
      let fd = -1;
      let swapped = false;
      const once = () => {
        if (swapped) return;
        swapped = true;
        swap();
      };
      const spies = [
        spyOn(fs, "openSync").mockImplementation(((p: fs.PathLike, ...rest: never[]) => {
          const n = (openSync as (...a: unknown[]) => number)(p, ...rest);
          if (p === file) fd = n;
          return n;
        }) as typeof fs.openSync),
        spyOn(fs, "lstatSync").mockImplementation(((p: fs.PathLike, o?: fs.StatSyncOptions) => {
          const st = lstatSync(p, o);
          if (p === file) once();
          return st;
        }) as typeof fs.lstatSync),
        spyOn(fs, "fstatSync").mockImplementation(((n: number, o?: fs.StatSyncOptions) => {
          const st = fstatSync(n, o);
          if (n === fd) once();
          return st;
        }) as typeof fs.fstatSync),
      ];
      let data: string | undefined;
      try {
        data = manager.readImage(s.id, "fox.png").data;
      } catch {
        data = undefined;
      } finally {
        for (const spy of spies) spy.mockRestore();
      }
      expect(swapped).toBe(true);
      expect(allowed).toContain(data);
    }
  });

  test("a picture the user sends later never takes a generated image's name", async () => {
    const comfy = fakeServer("comfyui");
    const { manager, llm } = await setup({ ports: [comfy.port] });
    llm.reply({ toolCalls: [enable] }, { toolCalls: [{ name: "image_generate", args: { prompt: "cat", width: 512, height: 512 } }] }, { text: ["ok"] }, { text: ["seen"] });
    const s = await code(manager, "x");
    await settled(manager, s.id);
    await rm(join(root, "home", "images", s.id, "cat.png"));
    manager.prompt(s.id, "look", [{ name: "cat.png", mimeType: "image/png", data: Buffer.from("png").toString("base64") }]);
    await settled(manager, s.id);
    const user = manager.snapshot(s.id).filter((m) => m.role === "user").at(-1)!;
    expect(user.role === "user" && user.images?.[0]?.name).toBe("cat-2.png");
  });
});

describe("image_server_start and the permission mode", () => {
  test("ask mode asks before starting (with «Всегда»); the reply starts it", async () => {
    await mkdir(join(apps, "Draw Things.app"));
    const { manager, llm } = await setup();
    llm.reply({ toolCalls: [enable] }, { toolCalls: [{ name: "image_server_start", args: { id: "drawthings" } }] }, { text: ["ok"] });
    const s = await code(manager, "x", "ask");
    const w = await waiting(manager, s.id);
    expect(w.permissionRequest).toMatchObject({ tool: "image_server_start", args: { id: "drawthings" }, reasons: [{ code: "ask_mode" }], alwaysRules: [{ kind: "tool", tool: "image_server_start" }] });
    await manager.permissionReply(s.id, w.permissionRequest!.id, "deny");
    await settled(manager, s.id);
  });

  test("generation, the list and the models do not ask, even in ask mode", async () => {
    const comfy = fakeServer("comfyui");
    const { manager, llm } = await setup({ ports: [comfy.port] });
    llm.reply({ toolCalls: [enable] }, { toolCalls: [{ name: "image_servers", args: {} }, { name: "image_generate", args: { prompt: "x", width: 512, height: 512 } }] }, { text: ["ok"] });
    const s = await code(manager, "x", "ask");
    const done = await settled(manager, s.id);
    expect(done.status).toBe("done");
    expect(results(manager, s.id).find((r) => r.toolName === "image_generate")?.isError).toBe(false);
  });

  test("the policy: start asks in ask mode, runs in auto, asks with web data in the turn; the rest runs", async () => {
    const rules = new PermissionRules();
    const call = (tool: string, mode: PermissionMode, extra = {}) => decide({ mode, tool, args: {}, cwd: repo, scope: repo, project: repo, ...extra }, rules);
    expect((await call("image_server_start", "ask")).allow).toBe(false);
    expect((await call("image_server_start", "auto")).allow).toBe(true);
    expect((await call("image_server_start", "auto", { taint: { code: "web_tainted", params: {} } })).allow).toBe(false);
    for (const tool of IMAGE_GEN_TOOLS.filter((t) => t !== "image_server_start")) expect((await call(tool, "ask")).allow).toBe(true);
    // A role that writes no code asks before a start (a git ComfyUI runs its own Python), not before a generation.
    const limit = { roleLimit: { role: "reviewer" as const, writes: "none" as const } };
    const start = await call("image_server_start", "auto", limit);
    expect(start.allow).toBe(false);
    expect(!start.allow && start.reasons.map((r) => r.code)).toEqual(["role_limit"]);
    expect((await call("image_generate", "auto", limit)).allow).toBe(true);
  });

  test("auto mode: starts without asking; a failed start is the tool's error", async () => {
    await mkdir(join(apps, "Draw Things.app"));
    const { manager, llm } = await setup({});
    llm.reply({ toolCalls: [enable] }, { toolCalls: [{ name: "image_server_start", args: { id: "drawthings" } }] }, { text: ["ok"] });
    const s = await code(manager, "x", "auto");
    expect((await settled(manager, s.id)).status).toBe("done");
    expect(opened).toEqual([join(apps, "Draw Things.app")]);
    const r = results(manager, s.id).find((x) => x.toolName === "image_server_start")!;
    expect(r.isError).toBe(true);
    expect(r.text).toContain("image_server_start: Unable to find application");
  });
});

describe("the group", () => {
  test("off: the request has no image tools and no image rules; the base prompt only lists it", async () => {
    const { manager, llm } = await setup();
    llm.reply({ text: ["hi"] });
    const s = await code(manager, "hello");
    await settled(manager, s.id);
    const first = llm.calls[0]!;
    expect(names(first).some((n) => n.startsWith("image_"))).toBe(false);
    expect(first.systemPrompt).not.toContain("# Image generation");
    expect(first.systemPrompt).toContain("image_gen");

    // Without the image tools the prompt differs only by that one line of the group list.
    const plain = await setup({ imageTools: false });
    plain.llm.reply({ text: ["hi"] });
    const p = await code(plain.manager, "hello");
    await settled(plain.manager, p.id);
    const without = plain.llm.calls[0]!;
    expect(names(without)).toEqual(names(first));
    const extra = first.systemPrompt!.split("\n").filter((l) => !without.systemPrompt!.split("\n").includes(l));
    expect(extra).toHaveLength(1);
    expect(extra[0]).toContain("image_gen");
  });

  test("tools_enable: the schemas from the next step and the rules in the result", async () => {
    const { manager, llm } = await setup();
    llm.reply({ toolCalls: [enable] }, { text: ["ok"] });
    const s = await code(manager, "hello");
    await settled(manager, s.id);
    expect(names(llm.calls[1]!)).toEqual(expect.arrayContaining([...IMAGE_GEN_TOOLS]));
    expect(lastText(llm.calls[1]!)).toContain("# Image generation");
  });

  test("the user's words turn it on (ru and en), others do not", () => {
    const all = new Set<ToolGroupName>(["image_gen", "drawing"]);
    for (const t of ["нарисуй кота", "Сгенерируй картинку с котом", "создай изображение заката", "generate an image of a cat", "Generate a logo for my app", "text-to-image please", "запусти ComfyUI"]) {
      expect(autoGroups(t, all)).toContain("image_gen");
    }
    for (const t of ["fix the image upload bug", "почини генерацию отчёта", "draw the rest of the owl later?"]) expect(autoGroups(t, all)).not.toContain("image_gen");
  });

  test("a message with the words turns it on without a model call", async () => {
    const { manager, llm } = await setup();
    llm.reply({ text: ["ok"] });
    const s = await code(manager, "сгенерируй картинку с котом");
    await settled(manager, s.id);
    expect(manager.get(s.id)!.toolGroups).toContain("image_gen");
    expect(names(llm.calls[0]!)).toEqual(expect.arrayContaining([...IMAGE_GEN_TOOLS]));
    expect(llm.calls[0]!.systemPrompt).toContain("# Image generation");
  });

  test("the Designer starts with it when the window is over 8K, not on a small one", async () => {
    const big = await setup({ window: 32768 });
    big.llm.reply({ text: ["ok"] });
    const s = await big.manager.create({ cwd: repo, prompt: "hi", model: "m", inPlace: true, permissionMode: "bypass", role: "designer" });
    await settled(big.manager, s.id);
    expect(big.manager.get(s.id)!.toolGroups).toEqual(["drawing", "image_gen"]);
    const small = await setup({ window: 8192 });
    small.llm.reply({ text: ["ok"] });
    const t = await small.manager.create({ cwd: repo, prompt: "hi", model: "m", inPlace: true, permissionMode: "bypass", role: "designer" });
    await settled(small.manager, t.id);
    expect(small.manager.get(t.id)!.toolGroups ?? []).not.toContain("image_gen");
  });

  test("its cost in tokens: schemas and rules", async () => {
    const { manager, llm } = await setup();
    llm.reply({ toolCalls: [enable] }, { text: ["ok"] });
    const s = await code(manager, "hello");
    await settled(manager, s.id);
    const tools = (llm.calls[1]!.tools ?? []).filter((t) => (IMAGE_GEN_TOOLS as readonly string[]).includes(t.name));
    const schemas = estimateOverhead("", tools);
    const doc = estimateOverhead(renderGroupDoc("image_gen", { cwd: repo, isChip: false, editMode: "edit" }), []);
    const measured = manager.get(s.id)!.context?.groups?.find((g) => g.name === "image_gen")?.tokens;
    console.log(`image_gen group: schemas ${schemas} tokens, rules ${doc} tokens, measured ${measured}`);
    expect(schemas + doc).toBeLessThan(1000);
    expect(measured).toBeGreaterThan(0);
  });
});

test("file names from prompts", () => {
  expect(imageNameOf("A red fox, in snow!")).toBe("a-red-fox-in-snow.png");
  expect(imageNameOf("   ")).toBe("image.png");
  expect(imageNameOf("кот на крыше")).toBe("кот-на-крыше.png");
});
