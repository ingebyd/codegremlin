// Stand-ins for the model servers the daemon finds and scans (SPEC 4.1, 4.2): LM Studio's native REST API,
// Ollama, llama-server, llama.app, oMLX and a plain OpenAI-compatible server (vLLM-like), plus a web server
// that is no model server at all. Each answers the way the real one does on the paths the daemon asks.

export type FakeKind = "lmstudio" | "ollama" | "llama-server" | "llama.app" | "omlx" | "openai-compatible" | "web";

/** A model of the fake oMLX (`GET /v1/models/status`): in memory, loading. */
export interface FakeOmlxModel {
  /** Physical id (status, load). */
  id: string;
  /** A custom alias: `/v1/models` lists it instead of `id`, status keeps `id` with `model_alias`. */
  alias?: string;
  /** An exposed profile of this physical model: listed under `id`, load takes the source id. */
  profileOf?: string;
  /** A Claude Desktop tier alias of this physical model: only in `/v1/models` (with `display_name`), not in status. */
  tierOf?: string;
  model_type?: string;
  /** The server's limit: `max_model_len` of `/v1/models`, `max_context_window` of the status (CONN-178). */
  max_model_len?: number;
  /** The model's native context: `model_context_length` of the status. */
  model_context_length?: number;
  loaded: boolean;
  is_loading?: boolean;
}

/** A model of the fake LM Studio: the native entry (`key`, `max_context_length`...) plus loaded instances. */
export interface FakeLmModel {
  key: string;
  type?: string;
  display_name?: string;
  max_context_length?: number;
  quantization?: { name: string; bits_per_weight: number };
  size_bytes?: number;
  params_string?: string | null;
  format?: string;
  capabilities?: Record<string, unknown>;
  loaded_instances: { id: string; config: { context_length: number } }[];
}

export interface FakeServer {
  kind: FakeKind;
  port: number;
  /** `http://127.0.0.1:<port>/v1`. */
  url: string;
  /** OpenAI-style `data` entries (all kinds but LM Studio, which derives them from `lmModels`). */
  models: Record<string, unknown>[];
  lmModels: FakeLmModel[];
  /** LM Studio's `LM_API_TOKEN`: when set, every request needs `Authorization: Bearer <token>`. */
  token?: string;
  /** Requests seen: method, path and the authorization header. */
  log: { method: string; path: string; auth: string | null; body?: unknown }[];
  /** The next load fails with this status and LM Studio's error body. */
  failLoad?: { status: number; message: string };
  /** Load waits this long (ms). */
  loadDelayMs?: number;
  /** LM Studio's load answers only after this settles (a load that runs until the test lets it end). */
  loadGate?: Promise<void>;
  /** LM Studio before 0.4: no native `/api/v1` (answered like any unknown path). */
  noNative?: boolean;
  /**
   * llama.app with llama.cpp's router routes (CONN-120): `GET /models`, `POST /models/load` (the model goes
   * `loading`, then `loaded` after `loadDelayMs`, or a failed start with `failLoad`) and `POST /models/unload`.
   * Without it only `/models/unload` answers, as llama.app b12375 does; load is 404 «File Not Found».
   */
  routerLoad?: boolean;
  /**
   * oMLX (CONN-169): its models with their load state; `token` is its API key (every `/v1` path wants it,
   * `/health` does not). `noStatus`: an oMLX without `GET /v1/models/status`; `noLoadRoute`: without
   * `POST /v1/models/{id}/load`. A load takes `loadDelayMs` and answers when it ends (`failLoad`: fails).
   */
  omlxModels: FakeOmlxModel[];
  noStatus?: boolean;
  noLoadRoute?: boolean;
  /** GET requests to these paths never get an answer (CONN-140: a status read that hangs). */
  hangPaths?: string[];
  /** GET requests to these paths answer HTTP 500 (CONN-140: a status read that fails). */
  failPaths?: string[];
  /** GET requests to these paths answer after this many ms (CONN-140: a slow status read). */
  delayPaths?: Record<string, number>;
  down(): Promise<void>;
  up(): void;
  stop(): Promise<void>;
}

const notFound = (kind: FakeKind, method: string, path: string): Response => {
  switch (kind) {
    case "lmstudio":
      return Response.json({ error: `Unexpected endpoint or method. (${method} ${path})` }, { status: 200 });
    case "ollama":
      return new Response("404 page not found", { status: 404 });
    case "web":
      return new Response("<html>not here</html>", { status: 404, headers: { "content-type": "text/html" } });
    case "omlx":
      return Response.json({ detail: "Not Found" }, { status: 404 });
    default:
      return Response.json({ error: { code: 404, message: "File Not Found", type: "not_found_error" } }, { status: 404 });
  }
};

const record = (v: unknown): Record<string, unknown> | undefined => (v && typeof v === "object" ? (v as Record<string, unknown>) : undefined);

export function startFakeServer(
  kind: FakeKind,
  init: { models?: Record<string, unknown>[]; lmModels?: FakeLmModel[]; omlxModels?: FakeOmlxModel[]; token?: string; port?: number } = {},
): FakeServer {
  let server: ReturnType<typeof Bun.serve> | null = null;
  const hanging = new Set<() => void>();
  const fake: FakeServer = {
    kind,
    port: init.port ?? 0,
    url: "",
    models: init.models ?? [],
    lmModels: init.lmModels ?? [],
    omlxModels: init.omlxModels ?? [],
    token: init.token,
    log: [],
    async down() {
      for (const end of hanging) end();
      hanging.clear();
      await server?.stop(true);
      server = null;
    },
    up() {
      if (server) return;
      server = Bun.serve({ hostname: "127.0.0.1", port: fake.port, fetch: handle });
      fake.port = server.port!;
    },
    async stop() {
      await fake.down();
    },
  };

  async function handle(req: Request): Promise<Response> {
    const path = new URL(req.url).pathname;
    const auth = req.headers.get("authorization");
    const body = req.method === "POST" ? await req.json().catch(() => null) : undefined;
    fake.log.push({ method: req.method, path, auth, ...(body === undefined ? {} : { body }) });
    if (req.method === "GET" && fake.hangPaths?.includes(path)) {
      // Until the asker gives up or the server goes down.
      return new Promise<Response>((resolve) => {
        const end = () => resolve(new Response(null, { status: 504 }));
        req.signal.addEventListener("abort", end);
        hanging.add(end);
      });
    }
    if (req.method === "GET" && fake.delayPaths?.[path]) await Bun.sleep(fake.delayPaths[path]!);
    if (req.method === "GET" && fake.failPaths?.includes(path)) return Response.json({ error: "internal" }, { status: 500 });
    if (kind === "lmstudio" && fake.token && /^\/(api|v1)\//.test(path) && auth !== `Bearer ${fake.token}`) {
      return Response.json({ error: { message: "Invalid or missing API token", type: "invalid_api_key" } }, { status: 401 });
    }
    if (kind === "omlx") return omlx(req.method, path, auth);
    if (req.method === "GET" && path === "/v1/models" && kind !== "web") {
      const data =
        kind === "lmstudio" ? fake.lmModels.map((m) => ({ id: m.key, object: "model", owned_by: "organization_owner" })) : fake.models;
      return Response.json({ object: "list", data });
    }
    if (kind === "llama.app") {
      const entry = (id: unknown) => fake.models.find((m) => m.id === id) as { status: Record<string, unknown> } | undefined;
      if (req.method === "GET" && path === "/models") return Response.json({ object: "list", data: fake.models });
      if (req.method === "POST" && path === "/models/load" && fake.routerLoad) {
        const m = entry(record(body)?.model);
        if (!m) return Response.json({ error: { code: 404, message: "model is not found", type: "not_found_error" } }, { status: 404 });
        if (m.status.value === "loaded" || m.status.value === "loading") {
          return Response.json({ error: { code: 400, message: "model is already running", type: "invalid_request_error" } }, { status: 400 });
        }
        const fail = fake.failLoad;
        fake.failLoad = undefined;
        m.status = { ...m.status, value: "loading" };
        delete m.status.failed;
        delete m.status.exit_code;
        setTimeout(() => {
          m.status = fail ? { ...m.status, value: "unloaded", failed: true, exit_code: 1 } : { ...m.status, value: "loaded" };
        }, fake.loadDelayMs ?? 0);
        return Response.json({ success: true });
      }
      if (req.method === "POST" && path === "/models/unload") {
        const m = entry(record(body)?.model);
        if (!m) return Response.json({ error: { code: 400, message: "model is not found", type: "invalid_request_error" } }, { status: 400 });
        m.status = { ...m.status, value: "unloaded" };
        return Response.json({ success: true });
      }
    }
    if (kind === "ollama") {
      if (req.method === "GET" && path === "/api/version") return Response.json({ version: "0.12.3" });
      if (req.method === "GET" && path === "/") return new Response("Ollama is running");
    }
    if (kind === "lmstudio" && !fake.noNative) {
      if (req.method === "GET" && path === "/api/v1/models") return Response.json({ models: fake.lmModels });
      if (req.method === "POST" && path === "/api/v1/models/load") {
        const { model, context_length } = (body ?? {}) as { model?: string; context_length?: number };
        const m = fake.lmModels.find((x) => x.key === model);
        if (!m) return Response.json({ error: { type: "model_not_found", message: `Model ${model} not found in downloaded models` } }, { status: 404 });
        if (fake.failLoad) {
          const f = fake.failLoad;
          fake.failLoad = undefined;
          return Response.json({ error: { type: "load_failed", message: f.message } }, { status: f.status });
        }
        if (fake.loadDelayMs) await Bun.sleep(fake.loadDelayMs);
        if (fake.loadGate) await fake.loadGate;
        const id = m.loaded_instances.length === 0 ? m.key : `${m.key}:${m.loaded_instances.length + 1}`;
        m.loaded_instances.push({ id, config: { context_length: context_length ?? 4096 } });
        return Response.json({ type: m.type ?? "llm", instance_id: id, load_time_seconds: 0.01, status: "loaded" });
      }
      if (req.method === "POST" && path === "/api/v1/models/unload") {
        const { instance_id } = (body ?? {}) as { instance_id?: string };
        for (const m of fake.lmModels) {
          const i = m.loaded_instances.findIndex((x) => x.id === instance_id);
          if (i >= 0) {
            m.loaded_instances.splice(i, 1);
            return Response.json({ instance_id });
          }
        }
        return Response.json({ error: { type: "model_not_found", message: `Model with instance identifier '${instance_id}' is not loaded.` } }, { status: 404 });
      }
    }
    return notFound(kind, req.method, path);
  }

  /** oMLX 0.8.5 as read from its source: FastAPI `{ detail }` errors, OpenAI-style 401 on `/v1/models`. */
  async function omlx(method: string, path: string, auth: string | null): Promise<Response> {
    if (method === "GET" && path === "/health") {
      return Response.json({ status: "healthy", default_model: fake.omlxModels[0]?.id ?? null, engine_pool: { model_count: fake.omlxModels.length, loaded_count: fake.omlxModels.filter((m) => m.loaded).length }, mcp: null, pid: 1 });
    }
    if (path.startsWith("/v1/") && fake.token && auth !== `Bearer ${fake.token}`) {
      return path === "/v1/models"
        ? Response.json({ error: { message: "API key required", type: "authentication_error", param: null, code: null } }, { status: 401 })
        : Response.json({ detail: "API key required" }, { status: 401 });
    }
    if (method === "GET" && path === "/v1/models") {
      return Response.json({
        object: "list",
        data: fake.omlxModels.map((m) => ({
          id: m.alias ?? m.id,
          object: "model",
          created: 1,
          owned_by: "omlx",
          model_type: m.model_type ?? "llm",
          max_model_len: m.max_model_len ?? null,
          ...(m.tierOf ? { display_name: m.tierOf, anthropic_family_tier: "sonnet", is_family_default: true } : {}),
        })),
      });
    }
    if (method === "GET" && path === "/v1/models/status" && !fake.noStatus) {
      const physical = (m: FakeOmlxModel) => (m.profileOf ? fake.omlxModels.find((x) => x.id === m.profileOf) ?? m : m);
      return Response.json({
        models: fake.omlxModels.filter((m) => !m.tierOf).map((m) => ({
          id: m.id,
          loaded: physical(m).loaded,
          is_loading: physical(m).is_loading ?? false,
          model_type: m.model_type ?? "llm",
          max_context_window: m.max_model_len ?? null,
          model_context_length: m.model_context_length ?? null,
          ...(m.alias ? { model_alias: m.alias } : {}),
          ...(m.profileOf ? { source_model_id: m.profileOf } : {}),
        })),
        model_count: fake.omlxModels.length,
      });
    }
    const action = /^\/v1\/models\/([^/]+)\/(load|unload)$/.exec(path);
    if (method === "POST" && action && !(action[2] === "load" && fake.noLoadRoute)) {
      const id = decodeURIComponent(action[1]!);
      // The engine pool knows physical ids only: an alias or a profile id is not found.
      const m = fake.omlxModels.find((x) => x.id === id && !x.profileOf);
      if (!m) return Response.json({ detail: `Model not found: ${id}` }, { status: 404 });
      if (action[2] === "unload") {
        if (!m.loaded) return Response.json({ detail: `Model not loaded: ${id}` }, { status: 400 });
        m.loaded = false;
        return Response.json({ status: "ok", model_id: id });
      }
      if (m.loaded) return Response.json({ status: "ok", model_id: id, message: `Already loaded: ${id}` });
      m.is_loading = true;
      if (fake.loadDelayMs) await Bun.sleep(fake.loadDelayMs);
      if (fake.loadGate) await fake.loadGate;
      m.is_loading = false;
      const fail = fake.failLoad;
      fake.failLoad = undefined;
      if (fail) return Response.json({ detail: fail.message }, { status: fail.status });
      m.loaded = true;
      return Response.json({ status: "ok", model_id: id, message: `Loaded ${id}` });
    }
    return notFound(kind, method, path);
  }

  fake.up();
  fake.url = `http://127.0.0.1:${fake.port}/v1`;
  return fake;
}

/** LM Studio's entries as `GET /api/v1/models` gives them (0.4, checked live). */
export function lmModel(key: string, extra: Partial<FakeLmModel> = {}): FakeLmModel {
  return {
    type: "llm",
    key,
    display_name: key.toUpperCase(),
    max_context_length: 262144,
    quantization: { name: "4bit", bits_per_weight: 4 },
    size_bytes: 16081498475,
    params_string: "27B",
    format: "mlx",
    capabilities: { vision: true, trained_for_tool_use: true },
    loaded_instances: [],
    ...extra,
  };
}
