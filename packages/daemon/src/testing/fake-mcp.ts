// Fake MCP servers for tests, built on the official SDK's server side: one over stdio (a script run with
// Bun, see `fake-mcp-stdio.ts`), one over Streamable HTTP, one over the old HTTP+SSE.
import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from "node:http";
import { join } from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema, isInitializeRequest, type Tool } from "@modelcontextprotocol/sdk/types.js";

/** What a fake server's tools report back to the test (in process; the stdio one writes to its log file). */
export interface FakeMcpHooks {
  /** A call of `slow` was cancelled by the client. */
  onCancelled?: (tool: string) => void;
  /** Request headers of each call (HTTP). */
  onHeaders?: (headers: Record<string, string>) => void;
  /** `crash` ends the process (only the stdio fake, which is its own process). */
  canExit?: boolean;
  /** Also the tools of MCP-048's tests: `big`, `media`, `structured`, `shaped`, `write_note`. */
  rich?: boolean;
  /** `tools/list` in pages of this many tools (a cursor per page). Default: one page. */
  pageSize?: number;
  /** `structured` answers against its output schema (`n` a string). */
  badStructured?: boolean;
  /** No `tools` capability (a server of resources only): `tools/list` is not answered. */
  noTools?: boolean;
}

/** One pixel PNG, base64. */
export const FAKE_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

const RICH_TOOLS: Tool[] = [
  { name: "big", description: "Returns `bytes` bytes of text.", inputSchema: { type: "object", properties: { bytes: { type: "number" } }, required: ["bytes"] }, annotations: { readOnlyHint: true } },
  { name: "media", description: "Returns text, an image, a resource and a link.", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } },
  {
    name: "structured",
    description: "Returns only structured content.",
    inputSchema: { type: "object", properties: {} },
    outputSchema: { type: "object", properties: { n: { type: "number" } } },
    annotations: { readOnlyHint: true },
  },
  {
    name: "shaped",
    description: "Has a schema with $ref, $defs and a recursive part.",
    inputSchema: {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      properties: { point: { $ref: "#/$defs/Point" }, tree: { $ref: "#/$defs/Node" } },
      required: ["point"],
      $defs: {
        Point: { type: "object", properties: { x: { type: "number" }, y: { type: "number" } }, required: ["x", "y"] },
        Node: { type: "object", properties: { value: { type: "string" }, children: { type: "array", items: { $ref: "#/$defs/Node" } } } },
      },
    },
  },
  { name: "write_note", description: "Pretends to write a note.", inputSchema: { type: "object", properties: { text: { type: "string" } } }, annotations: { readOnlyHint: false, destructiveHint: false } },
];

const BASE_TOOLS: Tool[] = [
  {
    name: "echo",
    description: "Returns the text.",
    inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
    annotations: { readOnlyHint: true, title: "Echo" },
  },
  {
    name: "slow",
    description: "Waits `ms` milliseconds, then answers.",
    inputSchema: { type: "object", properties: { ms: { type: "number" } } },
    annotations: { readOnlyHint: true },
  },
  { name: "crash", description: "Ends the server's process.", inputSchema: { type: "object", properties: {} }, annotations: { destructiveHint: true } },
  { name: "env", description: "Returns an environment variable.", inputSchema: { type: "object", properties: { name: { type: "string" } } } },
  { name: "cwd", description: "Returns the process's folder.", inputSchema: { type: "object", properties: {} } },
  { name: "grow", description: "Adds a tool and tells the client (list_changed).", inputSchema: { type: "object", properties: {} } },
  { name: "fail", description: "Answers with a tool error.", inputSchema: { type: "object", properties: {} } },
];

/** A low-level MCP server with the fake tools. `extra` tools may be added by `grow`. */
export function fakeMcpServer(hooks: FakeMcpHooks = {}, name = "fake"): Server {
  const tools = [...BASE_TOOLS, ...(hooks.rich ? RICH_TOOLS : [])];
  if (hooks.noTools) return new Server({ name, version: "1.0.0" }, { capabilities: { resources: {} } });
  const server = new Server({ name, version: "1.0.0" }, { capabilities: { tools: { listChanged: true } } });
  server.setRequestHandler(ListToolsRequestSchema, async (req) => {
    if (!hooks.pageSize) return { tools };
    const from = Number(req.params?.cursor ?? 0);
    const next = from + hooks.pageSize;
    return { tools: tools.slice(from, next), ...(next < tools.length ? { nextCursor: String(next) } : {}) };
  });
  server.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
    const args = (req.params.arguments ?? {}) as Record<string, unknown>;
    const headers = extra.requestInfo?.headers;
    if (headers) hooks.onHeaders?.(Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, String(v)])));
    const text = (t: string) => ({ content: [{ type: "text" as const, text: t }] });
    switch (req.params.name) {
      case "echo":
        return text(String(args.text));
      case "slow": {
        const ms = typeof args.ms === "number" ? args.ms : 1000;
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, ms);
          extra.signal.addEventListener("abort", () => {
            clearTimeout(timer);
            hooks.onCancelled?.("slow");
            resolve();
          });
        });
        return text(`waited ${ms}`);
      }
      case "crash":
        if (!hooks.canExit) return { content: [{ type: "text" as const, text: "cannot exit in process" }], isError: true };
        setTimeout(() => process.exit(3), 10);
        return text("bye");
      case "env":
        return text(process.env[String(args.name)] ?? "(unset)");
      case "cwd":
        return text(process.cwd());
      case "grow": {
        const n = tools.length;
        tools.push({ name: `extra${n}`, description: "Added later.", inputSchema: { type: "object", properties: {} } });
        await server.sendToolListChanged();
        return text(`now ${tools.length}`);
      }
      case "fail":
        return { content: [{ type: "text" as const, text: "it failed" }], isError: true };
      case "big":
        return text("x".repeat(Number(args.bytes ?? 0)));
      case "media":
        return {
          content: [
            { type: "text" as const, text: "a picture:" },
            { type: "image" as const, data: FAKE_PNG, mimeType: "image/png" },
            { type: "resource" as const, resource: { uri: "file:///notes.txt", mimeType: "text/plain", text: "note body" } },
            { type: "resource_link" as const, uri: "file:///other.txt", name: "other" },
          ],
        };
      case "structured":
        return { content: [], structuredContent: { n: hooks.badStructured ? "not a number" : 42 } };
      case "shaped":
        return text(JSON.stringify(args));
      case "write_note":
        return text(`noted ${String(args.text)}`);
      default:
        return { content: [{ type: "text" as const, text: `unknown tool ${req.params.name}` }], isError: true };
    }
  });
  return server;
}

/** The stdio fake: `bun <path>`; see the script for its environment switches. */
export const FAKE_MCP_STDIO = join(import.meta.dir, "fake-mcp-stdio.ts");

export interface FakeHttpMcp {
  url: string;
  /** Requests answered with 401 while set (a token that the server accepts instead). */
  token: string | null;
  /** Requests seen (method and path). */
  requests: string[];
  /** Forgets every session, as a restarted server does: the next request of a client gets 404. */
  forgetSessions(): void;
  stop(): Promise<void>;
}

/**
 * A Streamable HTTP MCP server on `127.0.0.1` (stateful: one SDK server and transport per session).
 * `token`: requests without `Authorization: Bearer <token>` get 401.
 */
export function startFakeHttpMcp(
  hooks: FakeMcpHooks = {},
  opts: {
    token?: string;
    /**
     * OAuth (MCP-049): requests whose `Authorization` header this refuses get 401 with a
     * `WWW-Authenticate` naming the protected resource metadata, served at
     * `/.well-known/oauth-protected-resource/mcp` with these authorization servers.
     */
    oauth?: { authorizationServers: string[]; accepts: (authorization: string | null) => boolean; metadataPath?: string };
  } = {},
): FakeHttpMcp {
  const sessions = new Map<string, WebStandardStreamableHTTPServerTransport>();
  const servers: Server[] = [];
  const state: FakeHttpMcp = {
    url: "",
    token: opts.token ?? null,
    requests: [],
    forgetSessions: () => sessions.clear(),
    stop: async () => {},
  };
  const http = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      state.requests.push(`${req.method} ${url.pathname}`);
      const o = opts.oauth;
      if (o && url.pathname === (o.metadataPath ?? "/.well-known/oauth-protected-resource/mcp")) {
        return Response.json({ resource: state.url, authorization_servers: o.authorizationServers, bearer_methods_supported: ["header"], scopes_supported: ["tools"] });
      }
      if (url.pathname !== "/mcp") return new Response("not found", { status: 404 });
      if (o && !o.accepts(req.headers.get("authorization"))) {
        const meta = `${url.origin}${o.metadataPath ?? "/.well-known/oauth-protected-resource/mcp"}`;
        state.requests.push(`401 ${req.method} ${url.pathname}`);
        return new Response("unauthorized", { status: 401, headers: { "www-authenticate": `Bearer resource_metadata="${meta}"` } });
      }
      if (state.token !== null && req.headers.get("authorization") !== `Bearer ${state.token}`) {
        return new Response("unauthorized", { status: 401, headers: { "www-authenticate": 'Bearer realm="fake"' } });
      }
      const sid = req.headers.get("mcp-session-id");
      if (sid) {
        const t = sessions.get(sid);
        if (!t) return new Response("unknown session", { status: 404 });
        return t.handleRequest(req);
      }
      if (req.method !== "POST") return new Response("no session", { status: 400 });
      const body = await req.json();
      if (!isInitializeRequest(body)) return new Response("no session", { status: 400 });
      const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: () => crypto.randomUUID(),
        onsessioninitialized: (id) => {
          sessions.set(id, transport);
        },
      });
      const server = fakeMcpServer(hooks, "fake-http");
      servers.push(server);
      await server.connect(transport);
      return transport.handleRequest(req, { parsedBody: body });
    },
  });
  state.url = `http://127.0.0.1:${http.port}/mcp`;
  state.stop = async () => {
    for (const s of servers) await s.close().catch(() => {});
    await http.stop(true);
  };
  return state;
}

export interface FakeSseMcp {
  url: string;
  /** Requests seen (method and path). */
  requests: string[];
  stop(): Promise<void>;
}

/**
 * An old HTTP+SSE MCP server (GET `/mcp` opens the stream, POST `/messages?sessionId=` sends): a POST to
 * `/mcp` (Streamable HTTP) gets 405, as such servers answer.
 */
export async function startFakeSseMcp(hooks: FakeMcpHooks = {}): Promise<FakeSseMcp> {
  const transports = new Map<string, SSEServerTransport>();
  const servers: Server[] = [];
  const requests: string[] = [];
  const http: HttpServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    requests.push(`${req.method} ${url.pathname}`);
    if (req.method === "GET" && url.pathname === "/mcp") {
      const transport = new SSEServerTransport("/messages", res);
      transports.set(transport.sessionId, transport);
      const server = fakeMcpServer(hooks, "fake-sse");
      servers.push(server);
      res.on("close", () => transports.delete(transport.sessionId));
      await server.connect(transport);
      return;
    }
    if (req.method === "POST" && url.pathname === "/messages") {
      const t = transports.get(url.searchParams.get("sessionId") ?? "");
      if (!t) {
        res.writeHead(404).end("unknown session");
        return;
      }
      await t.handlePostMessage(req, res);
      return;
    }
    res.writeHead(url.pathname === "/mcp" ? 405 : 404).end("no");
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const port = (http.address() as { port: number }).port;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    requests,
    stop: async () => {
      for (const s of servers) await s.close().catch(() => {});
      http.closeAllConnections();
      await new Promise<void>((resolve) => http.close(() => resolve()));
    },
  };
}
