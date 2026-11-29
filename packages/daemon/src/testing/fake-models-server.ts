// A stand-in for llama.app's `GET /v1/models` that can go down and come back on the same port.

export interface FakeModelsServer {
  /** Base URL, as `GREMLIN_LLM_URL` takes it (`http://127.0.0.1:<port>/v1`). */
  url: string;
  /** The `data` array served next. */
  models: unknown[];
  /** `GET /v1/models` requests served so far. */
  requests: number;
  /** Stops listening: connections are refused. */
  down(): Promise<void>;
  /** Listens again on the same port. */
  up(): void;
  stop(): Promise<void>;
}

export function startFakeModelsServer(models: unknown[] = []): FakeModelsServer {
  let server: ReturnType<typeof Bun.serve> | null = null;
  let port = 0;
  const fake: FakeModelsServer = {
    url: "",
    models,
    requests: 0,
    async down() {
      await server?.stop(true);
      server = null;
    },
    up() {
      if (server) return;
      server = Bun.serve({
        hostname: "127.0.0.1",
        port,
        fetch(req) {
          if (new URL(req.url).pathname !== "/v1/models") return new Response("not found", { status: 404 });
          fake.requests++;
          return Response.json({ object: "list", data: fake.models });
        },
      });
      port = server.port!;
    },
    async stop() {
      await fake.down();
    },
  };
  fake.up();
  fake.url = `http://127.0.0.1:${port}/v1`;
  return fake;
}
