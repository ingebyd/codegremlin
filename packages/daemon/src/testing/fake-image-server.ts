// Stand-ins for the image servers (IMG-201), answering the way the real ones do on the paths the daemon asks:
// ComfyUI (`/system_stats`, `/object_info/CheckpointLoaderSimple` in the old or the new node API form, `/free`), Draw
// Things (`/`, `/sdapi/v1/options`), and an AUTOMATIC1111 webui, which is neither. Generation (IMG-202): ComfyUI's
// `/prompt`, `/history/<id>`, `/view`, `/interrupt`, `/queue`; Draw Things' `/sdapi/v1/txt2img`, which refuses keys it does
// not know as the app does. The image is a PNG whose header has the size asked for.
// Split models (IMG-209): `/object_info/UNETLoader`, `CLIPLoader`, `VAELoader`, and `/prompt` checks their file names.
// Run as a script it serves one of them: `bun fake-image-server.ts --kind comfyui --port N` (also the arguments of
// ComfyUI's `main.py`: `main.py --listen H --port N ...`, so it stands in for a git ComfyUI's Python).

export type FakeImageKind = "comfyui" | "drawthings" | "a1111";

export interface FakeImageState {
  kind: FakeImageKind;
  checkpoints: string[];
  /** ComfyUI's models/diffusion_models, models/text_encoders, models/vae (IMG-209). Default none. */
  diffusionModels?: string[];
  textEncoders?: string[];
  vaes?: string[];
  /** `/object_info/<node>` of this node answers 500. */
  failNode?: string;
  /** `/object_info/<node>` of this node answers 200 with a body that breaks off (not JSON). */
  brokenNode?: string;
  /** `CLIPLoader.type` choices. Default ComfyUI's of 2026-12 (with `flux2`). */
  clipTypes?: string[];
  /** ComfyUI's newer node API form of the checkpoint list (`["COMBO", { options }]`). */
  comboForm?: boolean;
  /** Requests seen: method, path, body. */
  log: { method: string; path: string; body?: unknown }[];
  /** How long a generation takes, ms. Default 0. */
  generateMs?: number;
  /** A generation fails with this exception message (ComfyUI's history `status_str: "error"`, Draw Things' 422). */
  failWith?: string;
  /** ComfyUI's `comfyui_version` in `/system_stats`. Default `0.3.99`; null: not said. */
  version?: string | null;
  /** ComfyUI: its prompts wait in the queue behind someone else's (`GET /queue` lists none of them as running). */
  queued?: boolean;
  /** Answers to generation requests are redirects to this address (a server that must not be followed). */
  redirectTo?: string;
  /** ComfyUI's prompts by id: when they finish, their workflow, whether they were cancelled. */
  prompts: Map<string, { at: number; workflow: Record<string, { class_type: string; inputs: Record<string, unknown> }>; cancelled?: boolean }>;
}

/** A PNG of `width`x`height`: its signature, header and end (no pixels: enough for a reader of its size). */
export function fakePng(width: number, height: number): Buffer {
  const ihdr = Buffer.alloc(25);
  ihdr.writeUInt32BE(13, 0);
  ihdr.write("IHDR", 4, "latin1");
  ihdr.writeUInt32BE(width, 8);
  ihdr.writeUInt32BE(height, 12);
  ihdr.set([8, 6, 0, 0, 0], 16);
  const end = Buffer.from([0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), ihdr, end]);
}

/** Keys Draw Things' txt2img takes (`Parameters.swift`, a few of them). */
const DRAW_THINGS_KEYS = new Set(["prompt", "negative_prompt", "width", "height", "steps", "seed", "model", "guidance_scale", "cfg_scale", "sampler", "seed_mode", "batch_count", "batch_size"]);

export function fakeImageHandler(state: FakeImageState): (req: Request) => Promise<Response> {
  return async (req) => {
    const path = new URL(req.url).pathname.replace(/^\/api(?=\/)/, "");
    const body = req.method === "POST" ? await req.json().catch(() => null) : undefined;
    state.log.push({ method: req.method, path, ...(body !== undefined ? { body } : {}) });
    if (state.kind === "comfyui") {
      if (req.method === "GET" && path === "/system_stats") {
        return Response.json({
          system: { os: "darwin", ram_total: 1, ram_free: 1, ...(state.version === null ? {} : { comfyui_version: state.version ?? "0.3.99" }), python_version: "3.12.8", pytorch_version: "2.9.0", embedded_python: false, argv: ["main.py"] },
          devices: [{ name: "mps", type: "mps", index: null, vram_total: 1, vram_free: 1, torch_vram_total: 1, torch_vram_free: 1 }],
        });
      }
      if (state.failNode && path === `/object_info/${state.failNode}`) return new Response("Internal Server Error", { status: 500 });
      if (state.brokenNode && path === `/object_info/${state.brokenNode}`) return new Response(`{"${state.brokenNode}": {"input": {"requ`, { headers: { "content-type": "application/json" } });
      if (req.method === "GET" && path === "/object_info/CheckpointLoaderSimple") {
        const spec = state.comboForm ? ["COMBO", { options: state.checkpoints, multiselect: false }] : [state.checkpoints, { tooltip: "The name of the checkpoint (model) to load." }];
        return Response.json({ CheckpointLoaderSimple: { input: { required: { ckpt_name: spec } }, output: ["MODEL", "CLIP", "VAE"], name: "CheckpointLoaderSimple" } });
      }
      const combo = (list: string[]) => (state.comboForm ? ["COMBO", { options: list, multiselect: false }] : [list, {}]);
      if (req.method === "GET" && path === "/object_info/UNETLoader") {
        return Response.json({ UNETLoader: { input: { required: { unet_name: combo(state.diffusionModels ?? []), weight_dtype: combo(["default", "fp8_e4m3fn", "fp8_e4m3fn_fast", "fp8_e5m2"]) } }, output: ["MODEL"], name: "UNETLoader" } });
      }
      if (req.method === "GET" && path === "/object_info/CLIPLoader") {
        const types = state.clipTypes ?? ["stable_diffusion", "stable_cascade", "sd3", "flux2", "qwen_image", "flux3"];
        return Response.json({ CLIPLoader: { input: { required: { clip_name: combo(state.textEncoders ?? []), type: combo(types) }, optional: { device: combo(["default", "cpu"]) } }, output: ["CLIP"], name: "CLIPLoader" } });
      }
      if (req.method === "GET" && path === "/object_info/VAELoader") {
        return Response.json({ VAELoader: { input: { required: { vae_name: combo([...(state.vaes ?? []), "pixel_space"]) } }, output: ["VAE"], name: "VAELoader" } });
      }
      if (req.method === "POST" && path === "/free") return new Response(null, { status: 200 });
      if (state.redirectTo && req.method === "POST") return new Response(null, { status: 307, headers: { location: state.redirectTo } });
      if (req.method === "GET" && path === "/queue") {
        const now = Date.now();
        const live = [...state.prompts].filter(([, p]) => !p.cancelled && now < p.at);
        const running = state.queued ? [] : live.slice(0, 1);
        return Response.json({ queue_running: running.map(([id], n) => [n, id, {}, {}, []]), queue_pending: live.filter((x) => !running.includes(x)).map(([id], n) => [n, id, {}, {}, []]) });
      }
      if (req.method === "POST" && path === "/prompt") {
        const b = body as { prompt?: Record<string, { class_type: string; inputs: Record<string, unknown> }> } | null;
        if (!b?.prompt) return Response.json({ error: { type: "no_prompt", message: "No prompt provided", details: "No prompt provided", extra_info: {} }, node_errors: {} }, { status: 400 });
        // Every loader's file must be one ComfyUI lists, as its validation does.
        const loaders: [string, string, string[]][] = [
          ["CheckpointLoaderSimple", "ckpt_name", state.checkpoints],
          ["UNETLoader", "unet_name", state.diffusionModels ?? []],
          ["CLIPLoader", "clip_name", state.textEncoders ?? []],
          ["VAELoader", "vae_name", state.vaes ?? []],
        ];
        const nodes = Object.entries(b.prompt);
        const bad = loaders.flatMap(([cls, key, list]) => nodes.filter(([, n]) => n.class_type === cls && !list.includes(String(n.inputs[key]))).map(([id, n]) => ({ id, cls, value: `${key}: '${String(n.inputs[key])}'` })));
        const hasModel = nodes.some(([, n]) => n.class_type === "CheckpointLoaderSimple" || n.class_type === "UNETLoader");
        if (bad.length > 0 || !hasModel) {
          const first = bad[0] ?? { id: "4", cls: "CheckpointLoaderSimple", value: "ckpt_name: 'undefined'" };
          return Response.json(
            {
              error: { type: "prompt_outputs_failed_validation", message: "Prompt outputs failed validation", details: "", extra_info: {} },
              node_errors: { [first.id]: { errors: [{ type: "value_not_in_list", message: "Value not in list", details: `${first.value} not in []`, extra_info: {} }], dependent_outputs: ["9"], class_type: first.cls } },
            },
            { status: 400 },
          );
        }
        // As ComfyUI: the client's `prompt_id` when it gives one, else its own.
        const given = (body as { prompt_id?: unknown } | null)?.prompt_id;
        const id = typeof given === "string" && given ? given : crypto.randomUUID();
        state.prompts.set(id, { at: Date.now() + (state.generateMs ?? 0), workflow: b.prompt });
        return Response.json({ prompt_id: id, number: state.prompts.size, node_errors: {} });
      }
      const hist = /^\/history\/([^/]+)$/.exec(path);
      if (req.method === "GET" && hist) {
        const id = decodeURIComponent(hist[1]!);
        const p = state.prompts.get(id);
        if (!p || p.cancelled || Date.now() < p.at) return Response.json({});
        if (state.failWith) {
          return Response.json({ [id]: { prompt: [], outputs: {}, status: { status_str: "error", completed: false, messages: [["execution_start", { prompt_id: id }], ["execution_error", { prompt_id: id, node_id: "3", node_type: "KSampler", exception_message: state.failWith }]] } } });
        }
        return Response.json({ [id]: { prompt: [], outputs: { "9": { images: [{ filename: `${id}.png`, subfolder: "", type: "output" }] } }, status: { status_str: "success", completed: true, messages: [] } } });
      }
      if (req.method === "GET" && path === "/view") {
        const q = new URL(req.url).searchParams;
        const id = (q.get("filename") ?? "").replace(/\.png$/, "");
        const p = state.prompts.get(id);
        if (!p || q.get("type") !== "output") return new Response(null, { status: 404 });
        const latent = Object.values(p.workflow).find((n) => n.class_type === "EmptyLatentImage" || n.class_type === "EmptyFlux2LatentImage")!.inputs;
        return new Response(new Uint8Array(fakePng(Number(latent.width), Number(latent.height))), { headers: { "content-type": "image/png" } });
      }
      if (req.method === "POST" && path === "/interrupt") {
        const id = (body as { prompt_id?: string } | null)?.prompt_id;
        const p = id ? state.prompts.get(id) : undefined;
        if (p) p.cancelled = true;
        return new Response(null, { status: 200 });
      }
      if (req.method === "POST" && path === "/queue") {
        // As ComfyUI's `delete_queue_item`: only a prompt still waiting leaves; the running one stays.
        const now = Date.now();
        const running = state.queued ? undefined : [...state.prompts].find(([, p]) => !p.cancelled && now < p.at)?.[0];
        for (const id of (body as { delete?: string[] } | null)?.delete ?? []) {
          const p = state.prompts.get(id);
          if (p && id !== running) p.cancelled = true;
        }
        return new Response(null, { status: 200 });
      }
      return new Response("404: Not Found", { status: 404 });
    }
    if (state.kind === "drawthings") {
      if (req.method === "GET" && (path === "/" || path === "/sdapi/v1/options")) {
        return Response.json({ model: state.checkpoints[0] ?? "", seed_mode: "Scale Alike", guidance_scale: 4.5, steps: 20, width: 512, height: 512, hires_fix: false, loras: [], controls: [] });
      }
      if (state.redirectTo && req.method === "POST") return new Response(null, { status: 307, headers: { location: state.redirectTo } });
      if (req.method === "POST" && path === "/sdapi/v1/txt2img") {
        const b = (body ?? {}) as Record<string, unknown>;
        const unknown = Object.keys(b).filter((k) => !DRAW_THINGS_KEYS.has(k));
        const fail = (detail: string) => Response.json({ error: "HTTPException", detail, body: "", errors: "" }, { status: 422 });
        if (unknown.length > 0) return fail(`Unrecognized keys: ${JSON.stringify(unknown)}`);
        if (state.failWith) return fail(state.failWith);
        if (state.generateMs) await Bun.sleep(state.generateMs);
        return Response.json({ images: [fakePng(Number(b.width ?? 512), Number(b.height ?? 512)).toString("base64")] });
      }
      return new Response(null, { status: 404 });
    }
    // AUTOMATIC1111: HTML at the root, its own options.
    if (req.method === "GET" && path === "/") return new Response("<html><body>Stable Diffusion</body></html>", { headers: { "content-type": "text/html" } });
    if (req.method === "GET" && path === "/sdapi/v1/options") return Response.json({ sd_model_checkpoint: "v1-5.safetensors", samples_save: true });
    return Response.json({ detail: "Not Found" }, { status: 404 });
  };
}

/** Serves a fake image server in this process; `port` 0: any free port. */
export function startFakeImageServer(
  kind: FakeImageKind,
  init: { port?: number; checkpoints?: string[]; comboForm?: boolean } & Pick<FakeImageState, "diffusionModels" | "textEncoders" | "vaes" | "clipTypes" | "failNode" | "brokenNode"> = {},
) {
  const { port: _port, checkpoints, ...rest } = init;
  const state: FakeImageState = { kind, checkpoints: checkpoints ?? ["sd_xl_base_1.0.safetensors", "flux1-schnell.safetensors"], ...rest, log: [], prompts: new Map() };
  const server = Bun.serve({ port: init.port ?? 0, hostname: "127.0.0.1", fetch: fakeImageHandler(state) });
  return { state, port: server.port as number, url: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) };
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const arg = (name: string) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const kind = (arg("--kind") ?? process.env.FAKE_KIND ?? "comfyui") as FakeImageKind;
  const delay = Number(process.env.FAKE_DELAY ?? 0);
  if (process.env.FAKE_PIDFILE) await Bun.write(process.env.FAKE_PIDFILE, String(process.pid));
  if (process.env.FAKE_EXIT) process.exit(Number(process.env.FAKE_EXIT));
  if (delay > 0) await Bun.sleep(delay);
  const port = Number(arg("--port") ?? process.env.FAKE_PORT ?? 0);
  // A process that never serves (Draw Things with its HTTP API off).
  if (process.env.FAKE_SILENT) setInterval(() => {}, 1 << 30);
  else {
    const s = startFakeImageServer(kind, { port });
    console.log(`To see the GUI go to: http://127.0.0.1:${s.port}`);
  }
}
