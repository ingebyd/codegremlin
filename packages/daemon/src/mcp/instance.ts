// One running MCP server (MCP-047): its process or HTTP link through the official SDK, its tools, its calls,
// and what happens when it fails (a pause, then a new start).
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import { SSEClientTransport, SseError } from "@modelcontextprotocol/sdk/client/sse.js";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { ErrorCode, McpError, type CallToolResult, type Tool } from "@modelcontextprotocol/sdk/types.js";
import { DaemonError, toUserError } from "../errors.ts";
import type { McpScope, McpServerState, McpToolInfo } from "../protocol.ts";
import { DEFAULT_TOOL_TIMEOUT_MS, type McpServerConfig } from "./config.ts";
import type { ChildProcess } from "node:child_process";
import { platform, type ProcessJob } from "../platform/index.ts";
import { isAuthRejection, type BearerAuth } from "./oauth.ts";

export type { CallToolResult };

/** What a start needs: the entry with its secret values in place (never stored, never sent to a client). */
export interface ResolvedServer {
  config: McpServerConfig;
  /** Plain and secret variables together (stdio). */
  env: Record<string, string>;
  /** Plain and secret headers together (http / sse). */
  headers: Record<string, string>;
  /** The secret values among them, by name: masked in logs and error details. */
  secretValues: Record<string, string>;
  /** http / sse signed in by OAuth (MCP-049): adds the access token to each request and refreshes it on a 401. */
  authProvider?: OAuthClientProvider;
  /** Secret values that change while the server runs (refreshed OAuth tokens): masked too. */
  liveSecrets?: () => Iterable<string>;
  /** fetch of the OAuth requests the transport makes on a 401 (https only, shared refreshes). */
  oauthFetch?: (url: string | URL, init?: RequestInit) => Promise<Response>;
  /** http / sse signed in by the device flow (LINK-107): its bearer token on each MCP request, refreshed by the daemon. */
  bearer?: BearerAuth;
}

/**
 * fetch for an HTTP server's transport. The SDK sends its OAuth requests (metadata, token refresh) through
 * the same fetch as MCP's: those go through `oauthFetch` without the entry's headers; the entry's headers
 * go only with MCP's own requests to the server's origin (JSON-RPC POSTs, the event stream's GET, DELETE).
 */
function scopedFetch(serverUrl: string, headers: Record<string, string>, oauthFetch: (url: string | URL, init?: RequestInit) => Promise<Response> = fetch, bearer?: BearerAuth) {
  const origin = new URL(serverUrl).origin;
  return (url: string | URL, init?: RequestInit): Promise<Response> => {
    const to = new URL(url);
    const h0 = new Headers(init?.headers);
    const method = (init?.method ?? "GET").toUpperCase();
    const mcp =
      to.origin === origin &&
      !to.pathname.startsWith("/.well-known/") &&
      !(h0.get("content-type") ?? "").includes("x-www-form-urlencoded") &&
      (method !== "GET" || (h0.get("accept") ?? "").includes("text/event-stream"));
    if (!mcp) return oauthFetch(url, init);
    if (bearer) return bearerFetch(url, init, headers, bearer);
    if (Object.keys(headers).length === 0) return fetch(url, init);
    const h = h0;
    for (const [k, v] of Object.entries(headers)) if (!h.has(k)) h.set(k, v);
    return fetch(url, { ...init, headers: h });
  };
}

/**
 * An MCP request with the device grant's bearer token (it wins over a stored token header). A 401 refreshes the
 * token once and sends the request again (its body is the SDK's JSON text); a second 401 goes to the SDK.
 */
async function bearerFetch(url: string | URL, init: RequestInit | undefined, headers: Record<string, string>, bearer: BearerAuth): Promise<Response> {
  const send = (token: string) => {
    const h = new Headers(init?.headers);
    for (const [k, v] of Object.entries(headers)) if (!h.has(k)) h.set(k, v);
    h.set("authorization", `Bearer ${token}`);
    return fetch(url, { ...init, headers: h });
  };
  const token = await bearer.token();
  const res = await send(token);
  if (res.status !== 401 || (init?.body !== undefined && init.body !== null && typeof init.body !== "string")) return res;
  if (!(await bearer.refreshAfter(token))) return res;
  await res.body?.cancel().catch(() => {});
  return send(await bearer.token());
}

export interface InstanceSpec {
  name: string;
  scope: McpScope;
  /** Folder of the instance: the process's cwd; `null`: none (HTTP, or a global server asked without one). */
  root: string | null;
  /** cwd of a stdio process when `root` is null. */
  fallbackCwd: string;
  /** Builds the start's settings (reads secret values) each time the server starts. */
  resolve: () => Promise<ResolvedServer>;
}

export interface InstanceOptions {
  /** Pauses before the n-th start after a failure in a row; the last one repeats. Default 1, 2, 5, 10, 30 s. */
  restartDelaysMs?: number[];
  /** Failures in a row after which the daemon stops starting the server by itself (until `restart`). Default 5. */
  maxFailures?: number;
  /** Ready this long, the failures before count no more. Default 60 s. */
  stableMs?: number;
  /** Timeout of `initialize` and `tools/list`. Default 30 s. */
  startTimeoutMs?: number;
  /** Debounce of `notifications/tools/list_changed`. Default 300 ms (the SDK's). */
  listChangedDebounceMs?: number;
  /** Where stderr lines and events go. Default `console.warn`. */
  log?: (line: string) => void;
  /** Clock, for tests. */
  now?: () => number;
}

/** stderr lines written to the log per start; the rest are counted only. */
const STDERR_LOG_LINES = 200;
/** Characters of one stderr line in the log. */
const STDERR_LINE_CHARS = 1000;
/** Lines kept for the error detail of a failed start or exit. */
const STDERR_TAIL = 20;

const CLIENT_INFO = { name: "code-gremlin", version: "0.1.0" };
/** Pages of `tools/list` followed; past them the tools so far are used (and the cut is logged). */
const MAX_TOOL_PAGES = 100;

/** One start: its client while it connects; `over` once the start gave up (its late steps stop there). */
interface Attempt {
  client: Client | null;
  over: boolean;
}

export function toolInfo(t: Tool): McpToolInfo {
  const out: McpToolInfo = { name: t.name, inputSchema: t.inputSchema as Record<string, unknown> };
  if (t.title !== undefined) out.title = t.title;
  if (t.description !== undefined) out.description = t.description;
  if (t.outputSchema !== undefined) out.outputSchema = t.outputSchema as Record<string, unknown>;
  if (t.annotations) {
    const a = t.annotations;
    const ann: McpToolInfo["annotations"] = {};
    if (a.title !== undefined) ann.title = a.title;
    for (const k of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"] as const) if (typeof a[k] === "boolean") ann[k] = a[k];
    if (Object.keys(ann).length) out.annotations = ann;
  }
  return out;
}

function httpStatus(err: unknown): number | undefined {
  if (err instanceof StreamableHTTPError || err instanceof SseError) return err.code;
  // The SDK's SSE transport reports a failed POST as a plain error: "Error POSTing to endpoint (HTTP 401): ...".
  const m = err instanceof Error ? /^Error POSTing to endpoint \(HTTP (\d{3})\)/.exec(err.message) : null;
  return m ? Number(m[1]) : undefined;
}

/** Secret values shorter than this cannot be masked in text without garbling it: details are dropped instead. */
const MIN_MASKED = 4;

/** A 401, or OAuth credentials the authorization server no longer takes (the SDK's refresh failed): a login is needed. */
function isUnauthorized(err: unknown): boolean {
  return isAuthRejection(err) || httpStatus(err) === 401;
}

/** A server's process, with all it starts (`npx` starts `node`) in one job where the system has them (Windows, WIN-247). */
class StdioTransport extends StdioClientTransport {
  private job: ProcessJob | null = null;

  override start(): Promise<void> {
    const started = super.start();
    const job = (this.job = platform.keepTogether(this.pid ?? undefined));
    // The server ended by itself: what it left ends too. Not at `onclose`: it waits for the pipes, which a child may hold.
    if (job) (this as unknown as { _process?: ChildProcess })._process?.once("exit", () => job.close());
    return started;
  }

  override async close(): Promise<void> {
    await super.close();
    this.job?.close();
  }
}

/**
 * One MCP server instance. Starts on demand (`ready()`), lists its tools (and again on `list_changed`),
 * calls them with a timeout and cancellation. When it fails it waits a pause before the next start: a
 * crash of a server in use starts it again by itself after the pause, a failed start waits for the next
 * demand; after `maxFailures` in a row only `restart()` starts it. A 401 leaves it in `needs_auth`.
 */
export class McpInstance {
  state: McpServerState = { status: "idle" };
  tools: McpToolInfo[] = [];

  private client: Client | null = null;
  /** The start in flight. */
  private starting: Promise<void> | null = null;
  /** Grows with every start and stop: callbacks of an older link do nothing. */
  private gen = 0;
  private failures = 0;
  private retryAt = 0;
  private readySince = 0;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;
  private stderrTail: string[] = [];
  /** The entry's own call timeout, as of the last start. */
  private callTimeoutMs: number | undefined;
  /** The client of the start in flight, closed by a stop before it is ready. */
  private pending: Client | null = null;
  /** Secret values of the last start: never in a log line or an error detail. */
  private secrets: string[] = [];
  /** Grows with every `list_changed` refresh: an older answer never replaces a newer one. */
  private refreshSeq = 0;
  /** A restart in flight: other restarts and demands join it, so one instance never has two processes. */
  private restarting: Promise<void> | null = null;
  /** Grows with every restart: a demand whose start a restart abandoned follows the restart's own start. */
  private restarts = 0;
  /** A secret value too short to mask: raw details are not passed on. */
  private unmaskable = false;
  /** Secret values that change while it runs (OAuth tokens after a refresh). */
  private liveSecrets: (() => Iterable<string>) | undefined;

  private readonly delays: number[];
  private readonly maxFailures: number;
  private readonly stableMs: number;
  private readonly startTimeoutMs: number;
  private readonly log: (line: string) => void;
  private readonly now: () => number;

  constructor(
    readonly spec: InstanceSpec,
    private readonly onState: (state: McpServerState) => void,
    private readonly opts: InstanceOptions = {},
  ) {
    this.delays = opts.restartDelaysMs?.length ? opts.restartDelaysMs : [1000, 2000, 5000, 10_000, 30_000];
    this.maxFailures = opts.maxFailures ?? 5;
    this.stableMs = opts.stableMs ?? 60_000;
    this.startTimeoutMs = opts.startTimeoutMs ?? 30_000;
    this.log = opts.log ?? ((line) => console.warn(line));
    this.now = opts.now ?? Date.now;
  }

  private setState(state: McpServerState): void {
    this.state = state;
    this.onState(state);
  }

  /**
   * Started and answering. Starts it if idle (or failed and its pause is over), joins a start in flight.
   * Throws `mcp_unavailable` during a pause (or after too many failures), `mcp_unauthorized` in
   * `needs_auth`, or the start's own error. A start that a `restart()` abandons (the one after a login,
   * POLISH-067) is not a failure of the demand: it waits for the restart's own start instead.
   */
  async ready(): Promise<void> {
    for (;;) {
      if (this.restarting) await this.restarting;
      if (this.closed) throw new DaemonError("mcp_server_exited", { name: this.spec.name });
      if (this.client && this.state.status === "ready") return;
      if (!this.starting) {
        if (this.state.status === "needs_auth") throw new DaemonError("mcp_unauthorized", { name: this.spec.name });
        if (this.state.status === "error") {
          const last = this.state.error?.code ?? "internal";
          if (this.failures >= this.maxFailures) throw new DaemonError("mcp_unavailable", { name: this.spec.name }, last);
          const wait = this.retryAt - this.now();
          if (wait > 0) throw new DaemonError("mcp_unavailable", { name: this.spec.name, retryInMs: wait }, last);
        }
      }
      const run = this.starting ?? this.start();
      const restarts = this.restarts;
      try {
        return await run;
      } catch (err) {
        // A restart came meanwhile (under way or over already): its start decides, the loop follows it.
        if (this.restarts !== restarts && !this.closed) continue;
        throw err;
      }
    }
  }

  /** Stops the server and starts it now, forgetting earlier failures. Resolves when it is ready; never throws. */
  restart(): Promise<void> {
    if (this.restarting) return this.restarting;
    const run = (async () => {
      if (this.closed) return;
      this.failures = 0;
      this.retryAt = 0;
      this.restarts++;
      await this.stopLink();
      // Closed (removed, revoked, daemon stopping) while the old process was ending: no new one.
      if (this.closed) return;
      this.setState({ status: "idle" });
      await this.start().catch(() => {});
    })().finally(() => {
      if (this.restarting === run) this.restarting = null;
    });
    this.restarting = run;
    return run;
  }

  /** Stops for good (config changed, server removed, daemon stops). In-flight calls fail. */
  async close(): Promise<void> {
    this.closed = true;
    await this.stopLink();
  }

  /** Stops the link without a state change; a start in flight is abandoned. */
  private async stopLink(): Promise<void> {
    this.gen++;
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = null;
    this.starting = null;
    const clients = [this.client, this.pending].filter((c): c is Client => c !== null);
    this.client = null;
    this.pending = null;
    await Promise.all(clients.map((c) => closeClient(c, true)));
  }

  private start(): Promise<void> {
    if (this.closed) return Promise.reject(new DaemonError("mcp_server_exited", { name: this.spec.name }));
    const gen = ++this.gen;
    const run = this.connect(gen).finally(() => {
      if (this.starting === run) this.starting = null;
    });
    this.starting = run;
    return run;
  }

  private async connect(gen: number): Promise<void> {
    const name = this.spec.name;
    this.stderrTail = [];
    this.setState({ status: "starting" });
    // The whole start has one deadline: the SDK's timeout covers single requests only (an old SSE server
    // may open its stream and never name its endpoint).
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new McpError(ErrorCode.RequestTimeout, "start timed out")), this.startTimeoutMs);
    });
    const attempt: Attempt = { client: null, over: false };
    try {
      const tools = await Promise.race([this.handshake(gen, attempt), deadline]);
      if (gen !== this.gen) throw new DaemonError("mcp_server_exited", { name });
      this.client = attempt.client;
      this.pending = null;
      this.tools = tools;
      this.readySince = this.now();
      this.setState({ status: "ready", toolCount: tools.length });
    } catch (err) {
      // Its late steps (a `resolve()` still running when the deadline came) must not create a link.
      attempt.over = true;
      // Only this attempt's client: a newer start may be under way.
      if (this.pending === attempt.client) this.pending = null;
      const own = attempt.client;
      attempt.client = null;
      if (own) await closeClient(own, false);
      if (gen !== this.gen) throw err instanceof DaemonError ? err : new DaemonError("mcp_server_exited", { name });
      throw this.failed(this.startError(err));
    } finally {
      clearTimeout(timer);
    }
  }

  /** Connects (`initialize`) and lists the tools; the client in progress is `pending` (closed by a stop). */
  private async handshake(gen: number, attempt: Attempt): Promise<McpToolInfo[]> {
    const name = this.spec.name;
    const resolved = await this.spec.resolve();
    if (gen !== this.gen || attempt.over) throw new DaemonError("mcp_server_exited", { name });
    const c = resolved.config;
    this.callTimeoutMs = c.timeoutMs;
    const hidden = Object.values(resolved.secretValues).filter((v) => v.length > 0);
    this.secrets = hidden.filter((v) => v.length >= MIN_MASKED).sort((a, b) => b.length - a.length);
    this.unmaskable = hidden.some((v) => v.length < MIN_MASKED);
    this.liveSecrets = resolved.liveSecrets;
    const fresh = (): Client => {
      // A late step of an attempt that timed out or was stopped must not start another link.
      if (gen !== this.gen || attempt.over) throw new DaemonError("mcp_server_exited", { name });
      const client = this.newClient(gen);
      attempt.client = client;
      this.pending = client;
      return client;
    };
    let client = fresh();
    if (c.type === "stdio") {
      await client.connect(this.stdioTransport(resolved, gen), { timeout: this.startTimeoutMs });
    } else if (c.type === "sse") {
      await client.connect(this.sseTransport(resolved), { timeout: this.startTimeoutMs });
    } else {
      try {
        await client.connect(new StreamableHTTPClientTransport(new URL(c.url!), { fetch: scopedFetch(c.url!, resolved.headers, resolved.oauthFetch, resolved.bearer), authProvider: resolved.authProvider }), { timeout: this.startTimeoutMs });
      } catch (err) {
        // An old HTTP+SSE server answers the Streamable POST with 4xx (404, 405, 400): try SSE, as the SDK's
        // own fallback example does. 401 is a login, not an old server.
        const status = httpStatus(err);
        if (status === undefined || status < 400 || status >= 500 || status === 401 || gen !== this.gen) throw err;
        await client.close().catch(() => {});
        if (gen !== this.gen) throw new DaemonError("mcp_server_exited", { name });
        client = fresh();
        await client.connect(this.sseTransport(resolved), { timeout: this.startTimeoutMs });
      }
    }
    if (gen !== this.gen) throw new DaemonError("mcp_server_exited", { name });
    // A server without the `tools` capability (resources or prompts only) has no tools to list.
    if (!client.getServerCapabilities()?.tools) return [];
    return this.listAll(client);
  }

  /** Text for a log line or an error detail, with the server's secret values masked. */
  private redact(text: string): string {
    if (this.unmaskable) return "(details hidden: they may hold a secret value)";
    let out = text;
    const live = [...(this.liveSecrets?.() ?? [])].filter((v) => v.length >= MIN_MASKED);
    for (const v of [...this.secrets, ...live].sort((a, b) => b.length - a.length)) out = out.split(v).join("[secret]");
    return out;
  }

  private newClient(gen: number): Client {
    const client = new Client(CLIENT_INFO, {
      capabilities: {},
      listChanged: {
        tools: {
          autoRefresh: false,
          debounceMs: this.opts.listChangedDebounceMs ?? 300,
          onChanged: () => void this.refreshTools(gen),
        },
      },
    });
    client.onclose = () => this.onClosed(gen, client);
    // Transport errors after the start (a broken line on stdout, a dropped SSE stream the SDK retries) are
    // logged; a link that is really gone ends in `onclose`.
    client.onerror = (err) => {
      if (gen !== this.gen) return;
      this.log(`[mcp ${this.spec.name}] ${this.redact(err.message)}`);
      // An old SSE stream that ended for good (an HTTP answer, not a dropped line the transport retries)
      // closes nothing by itself: the link is gone.
      if (err instanceof SseError && err.code !== undefined && this.client === client && this.state.status === "ready") {
        if (err.code === 401) void this.unauthorized(client);
        else this.linkLost();
      }
    };
    return client;
  }

  private stdioTransport(r: ResolvedServer, gen: number): Transport {
    const c = r.config;
    // The SDK passes only a safe part of the daemon's environment (PATH, HOME, ...); the entry's own on top.
    const env = { ...getDefaultEnvironment(), ...r.env };
    const start = platform.launch(c.command!, c.args ?? [], env);
    if (!start) throw new Error(`${c.command} was not found in PATH`);
    const transport = new StdioTransport({
      command: start.command,
      args: start.args,
      env: { ...env, ...start.env },
      cwd: this.spec.root ?? this.spec.fallbackCwd,
      stderr: "pipe",
    });
    let logged = 0;
    let suppressed = 0;
    let partial = "";
    transport.stderr?.on("data", (chunk: Buffer | string) => {
      if (gen !== this.gen) return;
      const lines = (partial + chunk.toString()).split(/\r?\n/);
      partial = lines.pop() ?? "";
      if (partial.length > STDERR_LINE_CHARS) {
        lines.push(partial);
        partial = "";
      }
      for (const unmasked of lines) {
        if (!unmasked.trim()) continue;
        const raw = this.redact(unmasked);
        const line = raw.length > STDERR_LINE_CHARS ? `${raw.slice(0, STDERR_LINE_CHARS)}... (${raw.length} chars)` : raw;
        this.stderrTail.push(line);
        if (this.stderrTail.length > STDERR_TAIL) this.stderrTail.shift();
        if (logged < STDERR_LOG_LINES) {
          logged++;
          this.log(`[mcp ${this.spec.name}] ${line}`);
        } else if (suppressed++ === 0) this.log(`[mcp ${this.spec.name}] further stderr is not logged`);
      }
    });
    return transport;
  }

  private sseTransport(r: ResolvedServer): Transport {
    return new SSEClientTransport(new URL(r.config.url!), { fetch: scopedFetch(r.config.url!, r.headers, r.oauthFetch, r.bearer), authProvider: r.authProvider });
  }

  private async listAll(client: Client): Promise<McpToolInfo[]> {
    const raw: Tool[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_TOOL_PAGES; page++) {
      const res = await client.listTools(cursor === undefined ? undefined : { cursor }, { timeout: this.startTimeoutMs });
      raw.push(...res.tools);
      cursor = res.nextCursor;
      if (!cursor) break;
    }
    if (cursor) this.log(`[mcp ${this.spec.name}] tools/list still had pages after ${MAX_TOOL_PAGES}: only the first ${raw.length} tools are used`);
    // The SDK keeps the output schemas (and task data) of the last page only: give it every page's.
    if (raw.length > 0) (client as unknown as { cacheToolMetadata(tools: Tool[]): void }).cacheToolMetadata(raw);
    return raw.map(toolInfo);
  }

  /** `notifications/tools/list_changed`: the list again; a failure keeps the old one (and is logged). */
  private async refreshTools(gen: number): Promise<void> {
    const client = this.client;
    if (gen !== this.gen || !client || this.state.status !== "ready") return;
    const seq = ++this.refreshSeq;
    try {
      const tools = await this.listAll(client);
      if (gen !== this.gen || this.client !== client || seq !== this.refreshSeq) return;
      this.tools = tools;
      this.setState({ status: "ready", toolCount: tools.length });
    } catch (err) {
      if (isUnauthorized(err) && gen === this.gen && this.client === client) {
        await this.unauthorized(client);
        return;
      }
      this.log(`[mcp ${this.spec.name}] tools/list after list_changed failed: ${this.redact((err as Error).message)}`);
    }
  }

  /** The link closed. Unexpected while ready: a crash, started again after the pause. */
  private onClosed(gen: number, client: Client): void {
    if (gen !== this.gen || this.client !== client || this.closed) return;
    this.linkLost();
  }

  /** The link is gone (process ended, HTTP session expired): an error now, a new start after the pause. */
  private linkLost(): void {
    const old = this.client;
    this.client = null;
    this.gen++;
    if (old) void closeClient(old, false);
    if (this.now() - this.readySince >= this.stableMs) this.failures = 0;
    const err = this.failed(new DaemonError("mcp_server_exited", { name: this.spec.name }, this.stderrDetail()));
    this.log(`[mcp ${this.spec.name}] exited${err.detail ? `: ${err.detail}` : ""}`);
    if (this.failures >= this.maxFailures) {
      this.log(`[mcp ${this.spec.name}] failed ${this.failures} times in a row; not started again until restarted`);
      return;
    }
    const delay = Math.max(0, this.retryAt - this.now());
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      if (this.closed || this.client || this.starting || this.state.status !== "error") return;
      this.start().catch(() => {});
    }, delay);
  }

  /** The server wants a login now (401): no further calls until one (MCP-049) or a restart. */
  private async unauthorized(client: Client): Promise<DaemonError> {
    const err = new DaemonError("mcp_unauthorized", { name: this.spec.name });
    if (this.client !== client) return err;
    await this.stopLink();
    return this.failed(err);
  }

  /** Records a failure: state, count and the pause before the next start. Returns the error to throw. */
  private failed(err: DaemonError): DaemonError {
    if (err.code === "mcp_unauthorized") {
      this.setState({ status: "needs_auth", error: toUserError(err) });
      return err;
    }
    this.failures++;
    this.retryAt = this.now() + this.delays[Math.min(this.failures - 1, this.delays.length - 1)]!;
    this.setState({ status: "error", error: toUserError(err) });
    return err;
  }

  /** The last stderr lines (masked already), for the error detail of a failed start or exit. */
  private stderrDetail(): string | undefined {
    return this.stderrTail.length ? this.stderrTail.join("\n") : undefined;
  }

  private startError(err: unknown): DaemonError {
    const name = this.spec.name;
    if (err instanceof DaemonError) return err;
    if (isUnauthorized(err)) return new DaemonError("mcp_unauthorized", { name });
    if (err instanceof McpError && err.code === ErrorCode.RequestTimeout) return new DaemonError("mcp_timeout", { name, timeoutMs: this.startTimeoutMs }, this.stderrDetail());
    // SDK messages may quote an HTTP answer, which may echo a header.
    const message = this.redact(err instanceof Error ? err.message : String(err));
    const tail = this.stderrDetail();
    return new DaemonError("mcp_start_failed", { name }, tail ? `${message}\n${tail}` : message);
  }

  /**
   * Calls a tool (starting the server if needed). `timeoutMs`: default the entry's, else 60 s. `signal`
   * cancels it (the server gets `notifications/cancelled`): `aborted`. A tool's own failure is a result
   * with `isError`, not an exception.
   */
  async callTool(tool: string, args: Record<string, unknown> | undefined, opts: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<CallToolResult> {
    const name = this.spec.name;
    if (opts.signal?.aborted) throw new DaemonError("aborted");
    await abortable(this.ready(), opts.signal);
    const client = this.client;
    if (!client) throw new DaemonError("mcp_server_exited", { name });
    const timeout = opts.timeoutMs ?? this.callTimeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS;
    try {
      return (await client.callTool({ name: tool, arguments: args ?? {} }, undefined, { signal: opts.signal, timeout })) as CallToolResult;
    } catch (err) {
      if (opts.signal?.aborted) throw new DaemonError("aborted");
      if (isUnauthorized(err)) throw await this.unauthorized(client);
      if (err instanceof McpError && err.code === ErrorCode.RequestTimeout) throw new DaemonError("mcp_timeout", { name, tool, timeoutMs: timeout });
      if (err instanceof McpError && err.code === ErrorCode.ConnectionClosed) throw new DaemonError("mcp_server_exited", { name }, this.stderrDetail());
      // A Streamable HTTP server that forgot the session (it restarted) answers 404: the link is gone, a new
      // one starts after the pause. The call is not repeated (it may have done something).
      if (httpStatus(err) === 404 && this.client === client && err instanceof StreamableHTTPError) {
        this.linkLost();
        throw new DaemonError("mcp_server_exited", { name }, "the server no longer knows the session");
      }
      throw new DaemonError("mcp_request_failed", { name, tool }, this.redact(err instanceof Error ? err.message : String(err)));
    }
  }
}

/** Waits for `p`, or rejects with `aborted` once `signal` aborts (`p` itself goes on for other callers). */
function abortable<T>(p: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return p;
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new DaemonError("aborted"));
    if (signal.aborted) return onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener("abort", onAbort);
        reject(e);
      },
    );
  });
}

/**
 * Closes a client. `terminate`: an intentional stop, so a Streamable HTTP session is ended on the server
 * first (DELETE, at most 2 s); a link that is already gone is just closed.
 */
async function closeClient(client: Client, terminate: boolean): Promise<void> {
  const transport = client.transport;
  if (terminate && transport instanceof StreamableHTTPClientTransport && transport.sessionId) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([transport.terminateSession().catch(() => {}), new Promise<void>((resolve) => (timer = setTimeout(resolve, 2000)))]);
    clearTimeout(timer);
  }
  await client.close().catch(() => {});
}
