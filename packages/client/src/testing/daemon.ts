// A real daemon in the test process: session manager with tools, store under a temporary
// GREMLIN_HOME, a fake LLM, and the WebSocket server. Built from the daemon's own test helpers.
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ConnectionRegistry } from "@code-gremlin/daemon/src/connection-registry.ts";
import { localModel, probeModels, type ModelsProbe } from "@code-gremlin/daemon/src/models.ts";
import { systemPromptBuilder } from "@code-gremlin/daemon/src/prompts/index.ts";
import { startServer, type DaemonServer, type DaemonServerOptions } from "@code-gremlin/daemon/src/server.ts";
import { SessionManager, type SessionManagerOptions, type SessionRecord } from "@code-gremlin/daemon/src/sessions.ts";
import { SessionStore } from "@code-gremlin/daemon/src/store.ts";
import { createFakeLlm, type FakeLlm } from "@code-gremlin/daemon/src/testing/fake-llm.ts";
import { TEST_TOKEN } from "@code-gremlin/daemon/src/testing/ws-client.ts";
import { createTools } from "@code-gremlin/daemon/src/tools/index.ts";
import { MemoryStore } from "@code-gremlin/daemon/src/memory/store.ts";
import { ChatIndex } from "@code-gremlin/daemon/src/memory/chat-index.ts";
import type { ClientState } from "../types.ts";
import type { DaemonClient } from "../client.ts";

export { TEST_TOKEN };
export { deferred } from "@code-gremlin/daemon/src/testing/fake-llm.ts";
export { startFakeModelsServer, type FakeModelsServer } from "@code-gremlin/daemon/src/testing/fake-models-server.ts";
export { lmModel, startFakeServer, type FakeServer } from "@code-gremlin/daemon/src/testing/fake-servers.ts";

// The window fits the default system prompt and tool schemas below the 80% auto-compaction threshold: with 4096
// they alone passed it after the design_* tools (CNV-170), and every turn began with a compaction.
export const MODELS = [{ id: "fake-model", contextWindow: 8192 }];

/** Temporary GREMLIN_HOME with a project folder; removed by `dispose`. */
export interface TestHome {
  home: string;
  project: string;
  store: SessionStore<SessionRecord>;
  dispose(): Promise<void>;
}

export async function makeHome(): Promise<TestHome> {
  const root = await mkdtemp(join(tmpdir(), "agent-client-"));
  const home = join(root, "home");
  const project = join(root, "project");
  await mkdir(project, { recursive: true });
  return {
    home,
    project,
    store: new SessionStore<SessionRecord>(join(home, "sessions")),
    dispose: () => rm(root, { recursive: true, force: true }),
  };
}

export interface TestDaemon {
  llm: FakeLlm;
  manager: SessionManager;
  server: DaemonServer;
  port: number;
  /** Stops like the real daemon: refuse new work, close sockets, wait for runs and saves. */
  stop(): Promise<void>;
}

export interface DaemonOptions {
  /** The files each turn changed (CHAT-101), as the real daemon has them. */
  turnChanges?: boolean;
  /** Model server base URL (e.g. a fake models server) probed with the daemon's own `probeModels`. Default: always online with `MODELS`. */
  llmUrl?: string;
  /** Poll interval of the model server. Default: the daemon's (5 s). */
  modelPollMs?: number;
  /** Connections of the daemon. Default: the implicit `local` of the LLM URL, in memory. */
  connections?: ConnectionRegistry;
  /** Model scan of any connection (`DaemonServerOptions.probeConnection`). */
  probeConnection?: DaemonServerOptions["probeConnection"];
  /** Server discovery (`DaemonServerOptions.discover`). Default: none. */
  discover?: DaemonServerOptions["discover"];
  /** The search on the local network (`DaemonServerOptions.scanLan`, CONN-252). Default: none. */
  scanLan?: DaemonServerOptions["scanLan"];
  /** MCP servers (`DaemonServerOptions.mcp`). Default: in memory, without a key store; the test closes a passed one. */
  mcp?: DaemonServerOptions["mcp"];
  /** The OpenRouter key and its fetch (`DaemonServerOptions.openRouter`). Default: in memory, no key, the real fetch. */
  openRouter?: DaemonServerOptions["openRouter"];
  /** Concurrent runs per connection (`SessionManagerOptions.maxConcurrent`). Default: the daemon's. */
  maxConcurrent?: number;
  /** The connector catalog (`DaemonServerOptions.connectorCatalog`, LINK-104). Default: the daemon's. */
  connectorCatalog?: DaemonServerOptions["connectorCatalog"];
  /** The agent's memory (MEM-128) in `<home>/memory`. Default: none. */
  memory?: boolean;
  /** The `browser_*` tools (BRW-157), with a model window that fits them. Default: none. */
  browserTools?: boolean;
  /** The chat index (MEM-129) in `<home>/memory.sqlite`, closed with the daemon. Default: none. */
  chatIndex?: boolean;
  /** Tool groups on demand (TOOL-173), as the real daemon runs. */
  toolGroups?: boolean;
  /** Image servers (IMG-201/203): where installs and servers are looked for. Default: the daemon's (the real Mac). */
  imageServers?: SessionManagerOptions["imageServers"];
}

/** Starts a daemon on `home`'s store. `port` 0 picks a free one; pass an old port to restart "the same" daemon. */
export async function startDaemon(
  home: TestHome,
  port = 0,
  llm: FakeLlm = createFakeLlm(),
  opts: DaemonOptions = {},
): Promise<TestDaemon> {
  const llmUrl = opts.llmUrl;
  const probe: () => Promise<ModelsProbe> = llmUrl
    ? () => probeModels(llmUrl, 1000)
    : async () => ({ online: true, models: MODELS });
  const chatIndex = opts.chatIndex ? new ChatIndex(join(home.home, "memory.sqlite")) : undefined;
  const manager = new SessionManager({
    streamFn: llm.streamFn,
    modelFactory: (id) => localModel(id, opts.browserTools ? 32_768 : 8192, "http://llm.test/v1"),
    ...(opts.browserTools ? { browserTools: true } : {}),
    toolsFactory: createTools,
    store: home.store,
    systemPrompt: systemPromptBuilder(),
    // Never the user's ~/.code-gremlin.
    worktreesDir: join(home.home, "worktrees"),
    imagesDir: join(home.home, "images"),
    ...(opts.maxConcurrent !== undefined ? { maxConcurrent: opts.maxConcurrent } : {}),
    ...(opts.turnChanges ? { turnChanges: true } : {}),
    ...(opts.memory ? { memory: new MemoryStore(join(home.home, "memory")) } : {}),
    ...(chatIndex ? { chatIndex } : {}),
    ...(opts.toolGroups ? { toolGroups: {} } : {}),
    ...(opts.imageServers ? { imageServers: opts.imageServers } : {}),
  });
  await manager.restore();
  const server = startServer({
    manager,
    port,
    probeModels: probe,
    modelPollMs: opts.modelPollMs,
    llmUrl: llmUrl ?? "http://llm.test/v1",
    token: TEST_TOKEN,
    connections: opts.connections,
    probeConnection: opts.probeConnection,
    discover: opts.discover,
    scanLan: opts.scanLan,
    mcp: opts.mcp,
    openRouter: opts.openRouter,
    ...(opts.connectorCatalog ? { connectorCatalog: opts.connectorCatalog } : {}),
  });
  let stopped: Promise<void> | undefined;
  return {
    llm,
    manager,
    server,
    port: server.port,
    stop: () =>
      (stopped ??= (async () => {
        const drained = manager.shutdown();
        await server.stop();
        await drained;
        chatIndex?.close();
      })()),
  };
}

/** Resolves once `pred` holds for the client state (checked now and on every change). */
export function waitFor(
  client: DaemonClient,
  pred: (s: ClientState) => boolean,
  label = "state",
  timeoutMs = 3000,
): Promise<ClientState> {
  if (pred(client.getState())) return Promise.resolve(client.getState());
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      unsubscribe();
      reject(new Error(`timeout waiting for ${label}; state: ${JSON.stringify(client.getState().connection)}`));
    }, timeoutMs);
    const unsubscribe = client.subscribe(() => {
      const s = client.getState();
      if (!pred(s)) return;
      clearTimeout(timer);
      unsubscribe();
      resolve(s);
    });
  });
}

/** Every state the client goes through, from now on. */
export function record(client: DaemonClient): ClientState[] {
  const states: ClientState[] = [];
  client.subscribe(() => states.push(client.getState()));
  return states;
}
