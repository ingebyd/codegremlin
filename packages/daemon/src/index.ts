// Daemon entry point: `bun src/index.ts`.
import { mkdirSync } from "node:fs";
import { selectCompactionMethod } from "./compaction/jev.ts";
import { OpenRouter } from "./compaction/openrouter.ts";
import { CompactionSettingsStore } from "./compaction/settings.ts";
import { ConnectionRegistry } from "./connection-registry.ts";
import { configPath, urlOf } from "./connections.ts";
import { isLive } from "./cli-daemon.ts";
import { daemonInfoPath, daemonToken, readDaemonInfo, removeDaemonInfo, writeDaemonInfo } from "./daemon-info.ts";
import { claimDaemonLock } from "./start-lock.ts";
import { IDLE_EXIT_ENV, parseIdleExit, watchIdle, workUnderWay } from "./idle-exit.ts";
import { appVersion } from "./version.ts";
import { FileKeyStore, secretsPath } from "./keystore.ts";
import { LLM_URL } from "./models.ts";
import { ProfileRegistry } from "./profiles.ts";
import { sessionModelHooks } from "./session-models.ts";
import { answeringPorts, discoverServers } from "./discovery.ts";
import { scanLan } from "./lan-scan.ts";
import { parseAllowedOrigins, startServer } from "./server.ts";
import { systemPromptBuilder } from "./prompts/index.ts";
import { ToolGroupsSettingsStore } from "./tool-groups-settings.ts";
import { SessionManager, type SessionRecord } from "./sessions.ts";
import { PermissionRules } from "./permissions/store.ts";
import { describeMigration, legacyHome, migrateHome } from "./migrate-home.ts";
import { DAEMON_VARIABLES } from "./platform/command-env.ts";
import { platform } from "./platform/index.ts";
import { SessionStore, defaultSessionsDir, gremlinHome } from "./store.ts";
import { createTools } from "./tools/index.ts";
import { MemoryStore } from "./memory/store.ts";
import { ChatIndex } from "./memory/chat-index.ts";
import { canEmbed, settingsEmbedder } from "./memory/embeddings.ts";
import { MemorySettingsStore } from "./memory/settings.ts";
import { WebSettingsStore } from "./web/settings.ts";
import { ImageGenSettingsStore } from "./imagegen/settings.ts";
import { McpManager, folderOf } from "./mcp/manager.ts";
import { McpRegistry } from "./mcp/registry.ts";
import { sessionMcpRevision, sessionMcpTools } from "./mcp/tools.ts";

const DEFAULT_PORT = 7777;

function parsePort(raw: string | undefined): number {
  if (!raw) return DEFAULT_PORT;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`GREMLIN_PORT must be a port number, got "${raw}"`);
  }
  return port;
}

const port = parsePort(process.env.GREMLIN_PORT);
/** Browser origins allowed to connect, e.g. the Electron renderer (`GREMLIN_ALLOWED_ORIGINS`). */
const allowedOrigins = parseAllowedOrigins(process.env.GREMLIN_ALLOWED_ORIGINS);
const token = daemonToken();
const idleMs = parseIdleExit(process.env[IDLE_EXIT_ENV]);
// Read, and gone before anything starts: no program of the daemon inherits them, whoever starts it (WIN-247).
for (const name of DAEMON_VARIABLES) delete process.env[name];

// The default data folder of the app before the rename moves to the new one once (GUI-018).
// An explicit GREMLIN_HOME is the caller's choice and is never filled from the old folder.
if (!process.env.GREMLIN_HOME && platform.legacyData) {
  const migration = await migrateHome(legacyHome(), gremlinHome()).catch((err: unknown) => {
    console.error(`cannot move the data folder ${legacyHome()} to ${gremlinHome()}:`, err);
    process.exit(1);
  });
  const line = describeMigration(migration);
  if (migration.result === "legacy-daemon-running") {
    console.error(line);
    process.exit(1);
  }
  console.log(line);
}

// Windows: the data folder is closed to other users before anything in it is read or written (WIN-248). Twice does no harm,
// so another daemon of this folder is looked for after it.
mkdirSync(gremlinHome(), { recursive: true, mode: 0o700 });
for (const w of await platform.protectHome(gremlinHome())) console.warn(w);

// One daemon per data folder (CLI-234): not while another runs (a live daemon.json of another process, an older
// version's too), nor while another launcher starts one or another daemon still drains (the lock, start-lock.ts).
// Checked before anything of the folder is read. The lock is the daemon's until the end of its shutdown.
{
  const info = await readDaemonInfo(daemonInfoPath()).catch(() => null);
  if (info && info.pid !== process.pid && (await isLive(info))) {
    console.error(`another daemon (pid ${info.pid}) already runs for ${gremlinHome()}: not starting a second one`);
    process.exit(1);
  }
}
const claim = await claimDaemonLock(gremlinHome());
if (!claim.ok) {
  console.error(`another daemon (pid ${claim.holder}) is starting or stopping for ${gremlinHome()}: not starting a second one`);
  process.exit(1);
}
// Removed at the very end of `shutdown`.
const releaseLock = claim.release;

// Connections (SPEC 4.1): `config.json`, keys in `secrets.json` (0600; rights wider than that are
// narrowed here, a broken file is left as it is and its keys are missing).
const { store: keys, warnings: keyWarnings } = await FileKeyStore.open(secretsPath());
for (const w of keyWarnings) console.warn(w);
const { registry, warnings } = await ConnectionRegistry.load({
  path: configPath(),
  keys,
  llmUrl: LLM_URL,
});
for (const w of warnings) console.warn(w);

// Model profiles (SPEC 4.3): `profiles` in the same `config.json`.
const { registry: profiles, warnings: profileWarnings } = await ProfileRegistry.load({ path: configPath(), connections: registry });
for (const w of profileWarnings) console.warn(w);

const hooks = sessionModelHooks(registry, { profiles });

// Permission rules (SPEC 7): Auto's lists and the projects' «Всегда» rules, in `config.json` too.
const permissions = await PermissionRules.load(configPath());
for (const w of permissions.warnings) console.warn(w);

// MCP servers (MCP-047): `mcpServers` and `mcpApprovals` in `config.json`, secret values in `secrets.json`.
const { registry: mcpRegistry, warnings: mcpWarnings } = await McpRegistry.load({ path: configPath(), keys, projectOf: async (p) => (await folderOf(p)).project });
for (const w of mcpWarnings) console.warn(w);
// Idle stdio servers stop after 10 minutes unless a session works in their folder (`manager` below).
let folderBusy: (root: string | null) => boolean = () => false;
const mcp = new McpManager({ registry: mcpRegistry, folderBusy: (root) => folderBusy(root) });

// Context compaction (M6): `compaction` in `config.json`.
const { store: compaction, warnings: compactionWarnings } = await CompactionSettingsStore.load(configPath());
for (const w of compactionWarnings) console.warn(w);
// The `jev` method's OpenRouter key (COMPACT-058) lives in `secrets.json` with the connections' keys.
const openRouter = new OpenRouter(keys);

// Memory settings and the search index of past chats (MEM-129): `memory` in `config.json`, `memory.sqlite`.
const { store: memorySettings, warnings: memoryWarnings } = await MemorySettingsStore.load(configPath(), (id) => {
  const c = registry.get(id);
  return c !== undefined && canEmbed(c);
});
for (const w of memoryWarnings) console.warn(w);
const chatIndex = new ChatIndex(undefined, { embedder: settingsEmbedder(() => memorySettings.settings(), registry) });

// Web search and page reading (WEB-135): `web` in `config.json`, the user's SearXNG.
const { store: webSettings, warnings: webWarnings } = await WebSettingsStore.load(configPath());
for (const w of webWarnings) console.warn(w);

// Tool groups on demand (TOOL-173): `toolGroups` in `config.json`, «Группы с начала сессии».
const { store: toolGroupsSettings, warnings: toolGroupsWarnings } = await ToolGroupsSettingsStore.load(configPath());
for (const w of toolGroupsWarnings) console.warn(w);

// Image generation (IMG-201): `imageGen` in `config.json`, the folder of a git ComfyUI.
const { store: imageGenSettings, warnings: imageGenWarnings } = await ImageGenSettingsStore.load(configPath());
for (const w of imageGenWarnings) console.warn(w);

const sessionsDir = defaultSessionsDir();
const manager = new SessionManager({
  // The files each turn of a session in git changed (CHAT-101).
  turnChanges: true,
  // A chat turn without a `chapter` call: the daemon asks the model whether a new chapter starts (POLISH-124).
  chapterCheck: true,
  // The window's built-in browser (BRW-157): the `browser_*` tools in every session.
  browserTools: true,
  // The canvas (CNV-171): the `canvas_*` tools in every session, as the `canvas` group.
  canvasTools: true,
  imageTools: true,
  connections: registry.all(),
  // At create and restore: the model as far as it can be known; every run builds it again (`prepareRun`).
  modelFactory: hooks.modelFactory,
  prepareRun: hooks.prepareRun,
  toolsFactory: createTools,
  store: new SessionStore<SessionRecord>(sessionsDir),
  systemPrompt: systemPromptBuilder(),
  // The agent's memory (MEM-128): `<GREMLIN_HOME>/memory/owner.md` and `projects.md`.
  memory: new MemoryStore(),
  chatIndex,
  web: { settings: () => webSettings.settings() },
  // A session starts with its core tools; groups (browser, web, drawing, ...) come on demand (TOOL-173).
  toolGroups: { startGroups: () => toolGroupsSettings.settings().startGroups },
  // ComfyUI and Draw Things (IMG-201): a git ComfyUI also in the folder of the settings.
  imageServers: { comfyuiPath: () => imageGenSettings.settings().comfyuiPath },
  permissions: permissions.rules,
  // MCP tools reach the model before each turn (MCP-048); a removed worktree's servers stop.
  mcpTools: sessionMcpTools(mcp, () => mcpRegistry.settings()),
  mcpServerRevision: sessionMcpRevision(mcp),
  onWorktreeRemoved: (path) => mcp.stopFolder(path).catch((err) => console.warn(`[mcp] cannot stop the servers of ${path}:`, err)),
  compactionThreshold: () => compaction.settings().threshold,
  compactionMethod: selectCompactionMethod(() => compaction.settings().method, openRouter),
});
folderBusy = (root) => manager.mcpFolderBusy(root);

// Saved sessions come back before any client connects (SPEC 9).
const restored = await manager.restore();
console.log(`restored ${restored.length} session(s) from ${sessionsDir}`);

const server = startServer({
  manager,
  port,
  connections: registry,
  probeConnection: hooks.probeConnection,
  discover: () => discoverServers(),
  discoverPing: () => answeringPorts(),
  scanLan,
  profiles,
  profileDefaults: hooks.profileDefaults,
  llmUrl: LLM_URL,
  token,
  allowedOrigins,
  mcp: { registry: mcpRegistry, manager: mcp },
  compaction,
  openRouter,
  memorySettings,
  webSettings,
  toolGroupsSettings,
  imageGenSettings,
});

// Clients find the port and the token here. Never printed: the file is owner-only.
const infoPath = daemonInfoPath();
const publish = () => writeDaemonInfo(infoPath, { port: server.port, pid: process.pid, token, startedAt: Date.now(), version: appVersion() });
// A request to stop (SIGTERM; a pipe on Windows) can come as soon as a launcher finds the daemon, so it is taken first;
// a daemon that cannot take one does not start: it could only be killed, with nothing saved.
const listening = platform.onStopRequest(token, (why) => void shutdown(why));
const published = listening ? listening.then(publish) : publish();

let stopping = false;
async function shutdown(signal: string, exitCode = 0): Promise<void> {
  if (stopping) return;
  stopping = true;
  if (signal) console.log(`${signal}: stopping daemon`);
  // shutdown() refuses new work at once, then waits for runs and store writes to settle.
  const drained = manager.shutdown();
  // The file may become visible before the write resolves: remove it only after that.
  await published.catch(() => {});
  // Early, so new clients see no daemon instead of one that refuses work.
  await removeDaemonInfo(infoPath).catch((err) => console.error(`cannot remove ${infoPath}:`, err));
  await server.stop();
  await drained;
  chatIndex.close();
  // MCP server processes end with the daemon (stdin closed, then SIGTERM, then SIGKILL).
  await mcp.close().catch((err) => console.error("cannot stop the MCP servers:", err));
  // Last: everything is saved, a new daemon may start now.
  await releaseLock().catch((err) => console.error("cannot remove the daemon lock:", err));
  process.exit(exitCode);
}
// Before the file is published, so a launcher that stops the daemon right away still gets it removed.
process.on("SIGINT", () => void shutdown("SIGINT"));
// Dev servers (BRW-155) never outlive the daemon, also when it exits without `shutdown` (a crash, `process.exit`).
// The image servers the daemon started (IMG-201) too.
process.on("exit", () => {
  manager.devServers.killAllSync();
  manager.imageServers.killAllSync();
});

try {
  await published;
} catch (err) {
  console.error(`cannot publish the daemon in ${infoPath}:`, err);
  await shutdown("", 1);
}

// A daemon the CLI started headless (CLI-234) stops after a while with no client and no work.
if (idleMs !== null) {
  // Requests still in work count too (REL-240): a create whose CLI left goes on until it ends.
  watchIdle({
    timeoutMs: idleMs,
    clients: () => server.clients(),
    lastClientAt: () => server.lastClientAt(),
    busy: () => server.inFlight() > 0 || workUnderWay(manager.list()),
    onIdle: () => {
      console.log(`no clients and no work for ${Math.round(idleMs / 1000)} s: stopping daemon`);
      void shutdown("");
    },
  });
}
console.log(`code-gremlin daemon listening on ${server.url} (connections: ${registry.all().map((c) => `${c.id} ${urlOf(c)}`).join(", ")})`);
