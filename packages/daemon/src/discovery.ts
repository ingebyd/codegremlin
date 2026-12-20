// Looks for model servers on 127.0.0.1 (SPEC 4.2; other computers: lan-scan.ts): which program answers on each known port, and hints
// for installed apps whose server is off.
import type { ConnectionConfig } from "./connections.ts";
import { urlOf } from "./connections.ts";
import { directFetch, limitedJson, MAX_PROBE_BYTES, within } from "./http-body.ts";
import { portOf } from "./models.ts";
import { isInstalled, lmStudioList, offHint, type ServerApp } from "./model-scan.ts";
import { detectOmlx } from "./omlx.ts";
import type { ConnectionType, DiscoveredServer, ServerHint, ServerKind } from "./protocol.ts";

/** SPEC 4.2: llama.app, LM Studio, Ollama, llama-server; oMLX (CONN-169). */
export const DISCOVERY_PORTS: readonly number[] = [9931, 1234, 11434, 8080, 8000];

/** The app whose server listens on a port by default. */
const APP_PORTS: Record<number, ServerApp> = { 9931: "llama.app", 1234: "lmstudio" };

export interface DiscoveryResult {
  /** Found servers, in port order, without `connectionId` (the server adds it). */
  servers: DiscoveredServer[];
  hints: ServerHint[];
}

export interface DiscoverOptions {
  /** Default `127.0.0.1`. */
  host?: string;
  /** Default `DISCOVERY_PORTS`. */
  ports?: readonly number[];
  /** Wait per request. Default 1500 ms: a local server answers at once. */
  timeoutMs?: number;
  /** Ends every request of the look (a cancelled network scan, CONN-252). */
  signal?: AbortSignal;
  /** Is the app installed here (tests replace it). Default: `isInstalled`. */
  installed?: (app: ServerApp) => boolean;
  /**
   * Type of a server on a port when nothing in its answers tells (llama.app is a llama-server inside).
   * Default: 9931 is llama.app (tests map their random ports here).
   */
  portApps?: Record<number, ServerApp>;
}

const record = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;

/** `statusOnly`: a look at the status, whose body is never waited for. */
async function get(url: string, timeoutMs: number, signal?: AbortSignal, direct = true, statusOnly = false): Promise<Response | null> {
  try {
    // A probe never goes through a proxy (REL-253): it would see what answers here and on the local network. A
    // configured connection asks as its requests do (`https`, its proxy).
    return direct ? await directFetch(url, { signal: within(timeoutMs, signal), ...(statusOnly ? { readBody: () => false } : {}) }) : await fetch(url, { redirect: "manual", signal: within(timeoutMs, signal) });
  } catch {
    return null;
  }
}

async function json(res: Response): Promise<Record<string, unknown> | undefined> {
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    return undefined;
  }
  return record(await limitedJson(res));
}

/**
 * Which model server answers at `http://<host>:<port>`, by asking in turn:
 * 1. LM Studio's native `GET /api/v1/models` (a `models` list; a 401/403 there on its own port 1234: LM
 *    Studio with a token);
 * 2. oMLX's `GET /health` (no key needed; CONN-169): then `GET /v1/models` gives its models, or 401/403: oMLX
 *    that needs a key (`authRequired`, the model menu offers the connection form);
 * 3. Ollama's `GET /api/version` (`{ version }`);
 * 4. `GET /v1/models` (a `data` list): llama.app on its port, llama-server when the models say
 *    `owned_by: llamacpp` or carry `meta`, oMLX when they say `owned_by: omlx`, else an OpenAI-compatible
 *    server; 401/403: one that needs a key.
 * `"silent"`: nothing answers on the port; `null`: something answers, but not a model server.
 */
export async function detectServer(host: string, port: number, opts: DiscoverOptions = {}): Promise<DiscoveredServer | "silent" | null> {
  const timeoutMs = opts.timeoutMs ?? 1500;
  const signal = opts.signal;
  const root = `http://${host.includes(":") ? `[${host}]` : host}:${port}`;
  const url = `${root}/v1`;
  const app = (opts.portApps ?? APP_PORTS)[port];

  const native = await lmStudioList(url, undefined, timeoutMs, signal, { fetch: directFetch, maxBytes: MAX_PROBE_BYTES });
  if (native.kind === "unreachable") return "silent";
  if (native.kind === "models") return { url, port, type: "lmstudio", server: "lmstudio", modelCount: native.models.length };
  // A refusal says "model server" only when the API alone wants a key: a service that refuses every path
  // (its own login) is no model server.
  const guardsApiOnly = async () => {
    const other = await get(`${root}/gremlin-probe-${crypto.randomUUID()}`, timeoutMs, signal, true, true);
    await other?.body?.cancel().catch(() => {});
    return !!other && other.status !== 401 && other.status !== 403;
  };
  if (native.kind === "auth" && app === "lmstudio" && (await guardsApiOnly())) return { url, port, type: "lmstudio", server: "lmstudio", authRequired: true };

  // oMLX by its own health answer, whatever its port (8000 is shared by many programs).
  if (await detectOmlx(host, port, timeoutMs, signal)) {
    const list = await get(`${url}/models`, timeoutMs, signal);
    const omlx = { url, port, type: "omlx" as const, server: "omlx" as const };
    if (list && (list.status === 401 || list.status === 403)) {
      await list.body?.cancel().catch(() => {});
      return { ...omlx, authRequired: true };
    }
    const body = list ? await json(list) : undefined;
    return Array.isArray(body?.data) ? { ...omlx, modelCount: body.data.length } : omlx;
  }

  const version = await get(`${root}/api/version`, timeoutMs, signal);
  const ollama = version ? await json(version) : undefined;
  const isOllama = typeof ollama?.version === "string";

  const res = await get(`${url}/models`, timeoutMs, signal);
  if (!res) return null;
  // Ollama answering on llama.app's port is still Ollama.
  const type: ConnectionType = app === "llama.app" && !isOllama ? "llama.app" : "openai-compatible";
  if (res.status === 401 || res.status === 403) {
    await res.body?.cancel().catch(() => {});
    if (!isOllama && !(await guardsApiOnly())) return null;
    return { url, port, type, server: isOllama ? "ollama" : type, authRequired: true };
  }
  const body = await json(res);
  if (!body || !Array.isArray(body.data)) return null;
  const data = body.data.map(record).filter((m): m is Record<string, unknown> => !!m && typeof m.id === "string");
  // oMLX whose health answer was not seen (a proxy passing only `/v1`): its models say so, on any port.
  if (!isOllama && data.length > 0 && data.every((m) => m.owned_by === "omlx")) return { url, port, type: "omlx", server: "omlx", modelCount: data.length };
  let server: ServerKind = type;
  if (isOllama) server = "ollama";
  else if (type !== "llama.app" && data.some((m) => m.owned_by === "llamacpp" || record(m.meta))) server = "llama-server";
  return { url, port, type, server, modelCount: data.length };
}

/**
 * Asks every known port at once. A silent port of an app that is installed here gets its hint
 * (`lmstudio_server_off`, `llama_app_off`), unless the app's server was found on another port.
 */
export async function discoverServers(opts: DiscoverOptions = {}): Promise<DiscoveryResult> {
  const host = opts.host ?? "127.0.0.1";
  const ports = opts.ports ?? DISCOVERY_PORTS;
  const portApps = opts.portApps ?? APP_PORTS;
  const found = await Promise.all(ports.map(async (port) => ({ port, result: await detectServer(host, port, opts) })));
  const servers: DiscoveredServer[] = [];
  const silent: number[] = [];
  for (const { port, result } of found) {
    if (result === "silent") silent.push(port);
    else if (result) servers.push(result);
  }
  const hints: ServerHint[] = [];
  for (const port of silent) {
    const app = portApps[port];
    if (!app || servers.some((s) => s.server === app)) continue;
    const hint = offHint(app, `http://${host}:${port}/v1`, opts.installed ?? isInstalled);
    if (hint) hints.push(hint);
  }
  return { servers, hints };
}

/**
 * The HTTP status `url` answers with now (one `GET`, short timeout, body not read); null: nothing answers. `direct`:
 * a probe of a port, never through a proxy; false for a configured connection (REL-253).
 */
export async function httpStatus(url: string, timeoutMs = 800, direct = true): Promise<number | null> {
  const res = await get(url, timeoutMs, undefined, direct, true);
  await res?.body?.cancel().catch(() => {});
  return res?.status ?? null;
}

/** A known port that answers, with the status of its `GET /v1/models`. */
export interface PortAnswer {
  port: number;
  status: number;
}

/**
 * The known ports that answer now (CONN-134), in port order, with their status: one `GET /v1/models` per
 * port. The cheap look the daemon repeats in the background; a full `discoverServers` runs only when this
 * changes (a server came up or went away, or one that was starting with 503 is ready now).
 */
export async function answeringPorts(opts: DiscoverOptions = {}): Promise<PortAnswer[]> {
  const host = opts.host ?? "127.0.0.1";
  const root = (port: number) => `http://${host.includes(":") ? `[${host}]` : host}:${port}`;
  const ports = opts.ports ?? DISCOVERY_PORTS;
  const found = await Promise.all(ports.map(async (port) => ({ port, status: await httpStatus(`${root(port)}/v1/models`, opts.timeoutMs ?? 800) })));
  return found.filter((p): p is PortAnswer => p.status !== null).sort((a, b) => a.port - b.port);
}

/**
 * Same server for a client: scheme, port and base path equal (a proxy may serve other providers under
 * other paths), and both hosts loopback (or the same host).
 */
function sameOrigin(a: string, b: string): boolean {
  try {
    const x = new URL(a);
    const y = new URL(b);
    const path = (u: URL) => u.pathname.replace(/\/+$/, "");
    if (x.protocol !== y.protocol || portOf(a) !== portOf(b) || path(x) !== path(y)) return false;
    // `localhost` is taken as 127.0.0.1 (what discovery asks); other loopback addresses (`[::1]`,
    // 127.0.0.2) may be other listeners.
    const host = (u: URL) => (u.hostname.toLowerCase() === "localhost" ? "127.0.0.1" : u.hostname.toLowerCase());
    return host(x) === host(y);
  } catch {
    return false;
  }
}

/** The found servers with the connection that already points at each (`connectionId`). */
export function withConnections(servers: DiscoveredServer[], connections: ConnectionConfig[]): DiscoveredServer[] {
  return servers.map((s) => {
    const { connectionId: _, ...rest } = s;
    const c = connections.find((c) => sameOrigin(urlOf(c), s.url));
    return c ? { ...rest, connectionId: c.id } : rest;
  });
}
