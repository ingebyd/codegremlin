// MCP direct tools against Code Mode (MCP-053).
//
//   bun bench/mcp-codemode/run.ts --model <id> [--url http://127.0.0.1:1234/v1] [--modes direct,code]
//     [--counts 10,25,50] [--tasks t1,t3,...] [--repeat 1] [--timeout 1200] [--ctx 32768]
//     [--out bench/mcp-codemode/results] [--run <id>]
//
// LM Studio with authentication on: set LM_API_TOKEN (sent as the connection's key).
//
// Each run: a fresh state folder for the fake MCP servers (`fake-server.ts`, stdio, tool count split over
// the servers by `serverPlan`), an empty git repository as the session's folder, and the daemon's
// SessionManager in this process with the shipped MCP path (McpRegistry, McpManager, `sessionMcpTools`) and
// the mode set with `mcp.settings` (`direct` or `code`). Permission mode Ask: every call shows a card; the
// runner approves (once) each card for an MCP call (direct or from a script) and denies every other one
// (shell, file tools), so nothing the model writes runs on the host. (Auto would run allowlisted shell
// commands without a card.) The loaded MCP catalog is checked against the requested count first. Temp
// GREMLIN_HOME and no store: nothing touches `~/.code-gremlin`. One JSON line per run is
// appended to `<out>/<model>.jsonl` (a resumed `--run` skips the cases it already has); transcripts go to
// `<out>/transcripts/` (not in git).
import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import type { AgentMessage, StreamFn } from "@mariozechner/pi-agent-core";
import type { AssistantMessage, ToolResultMessage } from "@mariozechner/pi-ai";

/** The temp data folder this module made (absent when GREMLIN_HOME was set): removed on exit. */
export const BENCH_HOME = process.env.GREMLIN_HOME ? undefined : await mkdtemp(join(tmpdir(), "mcpcm-home-"));
if (BENCH_HOME) {
  process.env.GREMLIN_HOME = BENCH_HOME;
  process.on("exit", removeBenchHome);
}

/** Removes `BENCH_HOME` (bun test does not run exit handlers, so the test calls this). */
export function removeBenchHome(): void {
  if (!BENCH_HOME) return;
  rmSync(BENCH_HOME, { recursive: true, force: true });
  if (process.env.GREMLIN_HOME === BENCH_HOME) delete process.env.GREMLIN_HOME;
}
const LM_API_TOKEN = process.env.LM_API_TOKEN || undefined;
delete process.env.LM_API_TOKEN;

const { gitEnv } = await import("../../src/git.ts");
const { McpManager, folderOf } = await import("../../src/mcp/manager.ts");
const { McpRegistry } = await import("../../src/mcp/registry.ts");
const { sessionMcpRevision, sessionMcpTools } = await import("../../src/mcp/tools.ts");
const { connectionModel } = await import("../../src/models.ts");
const { CODE_MODE_PROMPT_PATH, insertSection, loadPromptTemplate, renderPrompt } = await import("../../src/prompts/index.ts");
const { SessionManager } = await import("../../src/sessions.ts");
const { createTools } = await import("../../src/tools/index.ts");
const { TASKS } = await import("./tasks.ts");
const { TOOL_COUNTS, readCalls, serverPlan } = await import("./servers.ts");
type SessionRecord = import("../../src/sessions.ts").SessionRecord;
type ConnectionConfig = import("../../src/connections.ts").ConnectionConfig;
type ScriptDetails = import("../../src/tools/script.ts").ScriptDetails;
type McpTask = import("./tasks.ts").McpTask;

export type Mode = "direct" | "code";
export const MODES: Mode[] = ["direct", "code"];

const CONNECTION_ID = "bench";
const FAKE_SERVER = join(import.meta.dir, "fake-server.ts");

export interface RunMetrics {
  run: string;
  model: string;
  task: string;
  kind: string;
  mode: Mode;
  /** MCP tools the servers list in all. */
  tools: number;
  repeat: number;
  solved: boolean;
  note?: string;
  status: string;
  /** LLM calls. */
  turns: number;
  /** Prompt tokens summed over the calls, the first prompt (tools and system prompt) and the largest. */
  promptTokens: number;
  firstPromptTokens: number;
  maxPromptTokens: number;
  outputTokens: number;
  seconds: number;
  /** Direct tool calls by name. */
  toolCalls: Record<string, number>;
  /** Cards the runner denied (every call other than MCP). */
  denied: number;
  /** Tool results that were errors (unknown tool, bad arguments, server errors, failed scripts). */
  callErrors: number;
  scriptCalls: number;
  scriptFailures: number;
  /** Calls made from scripts and how many of them failed. */
  innerCalls: number;
  innerErrors: number;
  /** Bytes of all tool results in the history (what reached the context), and of the MCP ones (direct MCP tools, `script`, `mcp_search`, `mcp_describe`). */
  resultBytes: number;
  mcpResultBytes: number;
  /** What the fake servers saw: calls, bytes they returned, errors. */
  serverCalls: number;
  serverBytes: number;
  serverErrors: number;
  error?: string;
  /** Conditions of the run (absent in rows written before they were recorded: the defaults then). */
  url?: string;
  ctx?: number;
  timeoutSec?: number;
}

export interface RunOptions {
  url: string;
  model: string;
  contextWindow: number;
  task: McpTask;
  mode: Mode;
  tools: number;
  repeat?: number;
  timeoutSec?: number;
  apiKey?: string;
  run?: string;
  transcriptDir?: string;
  signal?: AbortSignal;
  /** A fake LLM (tests); absent: the model server at `url`. */
  streamFn?: StreamFn;
}

function git(dir: string, ...args: string[]): void {
  const res = spawnSync("git", ["-c", "user.name=bench", "-c", "user.email=bench@example.invalid", "-c", "commit.gpgsign=false", ...args], {
    cwd: dir,
    encoding: "utf8",
    env: { ...gitEnv(), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  });
  if (res.status !== 0) throw new Error(`git ${args.join(" ")} failed in ${dir}: ${res.stderr || res.error}`);
}

function lastAssistantText(messages: AgentMessage[]): string {
  const last = messages.findLast((m): m is AssistantMessage => m.role === "assistant");
  return last ? last.content.map((c) => (c.type === "text" ? c.text : "")).join("") : "";
}

/**
 * The shipped system prompt without its task-tool sections (the runs have no `start_task`), with the Code
 * Mode section when the turn is in Code Mode, as `systemPromptBuilder` does.
 */
export function benchSystemPrompt(): (ctx: { cwd: string; codeMode?: boolean }) => string {
  const template = loadPromptTemplate().replace(/\{\{#(root|chip)\}\}\n?[\s\S]*?\{\{\/\1\}\}\n?/g, "");
  const withCode = insertSection(template, loadPromptTemplate(CODE_MODE_PROMPT_PATH));
  return ({ cwd, codeMode }) => renderPrompt(codeMode ? withCode : template, { cwd });
}

const MCP_RESULT = (name: string) => name.startsWith("mcp__") || name === "script" || name === "mcp_search" || name === "mcp_describe";

/** Metrics a history gives. */
export function measure(messages: AgentMessage[]) {
  const m = {
    turns: 0,
    promptTokens: 0,
    firstPromptTokens: 0,
    maxPromptTokens: 0,
    outputTokens: 0,
    toolCalls: {} as Record<string, number>,
    callErrors: 0,
    scriptCalls: 0,
    scriptFailures: 0,
    innerCalls: 0,
    innerErrors: 0,
    resultBytes: 0,
    mcpResultBytes: 0,
  };
  for (const msg of messages) {
    if (msg.role === "assistant") {
      const a = msg as AssistantMessage;
      const prompt = a.usage.input + a.usage.cacheRead + a.usage.cacheWrite;
      if (m.turns === 0) m.firstPromptTokens = prompt;
      m.turns++;
      m.promptTokens += prompt;
      m.maxPromptTokens = Math.max(m.maxPromptTokens, prompt);
      m.outputTokens += a.usage.output;
      for (const c of a.content) if (c.type === "toolCall") m.toolCalls[c.name] = (m.toolCalls[c.name] ?? 0) + 1;
    } else if (msg.role === "toolResult") {
      const r = msg as ToolResultMessage<ScriptDetails | undefined>;
      const bytes = r.content.reduce((n, c) => n + (c.type === "text" ? Buffer.byteLength(c.text) : 0), 0);
      m.resultBytes += bytes;
      if (MCP_RESULT(r.toolName)) m.mcpResultBytes += bytes;
      if (r.isError) m.callErrors++;
      if (r.toolName !== "script") continue;
      m.scriptCalls++;
      if (r.isError) m.scriptFailures++;
      const calls = r.details?.calls ?? [];
      m.innerCalls += calls.length;
      m.innerErrors += calls.filter((c) => !c.ok).length;
    }
  }
  return m;
}

/** One task, one mode, one tool count: fresh servers and folder, a session, the check and the metrics. */
export async function runOne(opts: RunOptions): Promise<RunMetrics> {
  const { task, mode } = opts;
  const timeoutSec = opts.timeoutSec ?? 1200;
  if (!Number.isFinite(timeoutSec) || timeoutSec <= 0) throw new Error(`timeout ${opts.timeoutSec}: a positive number of seconds`);
  const root = await realpath(await mkdtemp(join(tmpdir(), "mcpcm-run-")));
  const state = join(root, "state");
  const repo = join(root, "repo");
  let mcp: InstanceType<typeof McpManager> | undefined;
  let manager: InstanceType<typeof SessionManager> | undefined;
  try {
    await mkdir(state);
    await mkdir(repo);
    await writeFile(join(repo, "README.md"), "Workspace of the MCP benchmark. The work is in the MCP servers, not in these files.\n");
    git(repo, "init", "-q");
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "init");

    const registry = McpRegistry.inMemory();
    mcp = new McpManager({ registry, fallbackCwd: repo, env: {}, idleMs: 0, instance: { log: () => {} } });
    for (const name of Object.keys(serverPlan(opts.tools))) {
      await registry.add(name, { command: process.execPath, args: [FAKE_SERVER, name], env: { BENCH_TOOLS: String(opts.tools), BENCH_STATE: state } });
    }
    await registry.setSettings({ mode });
    // The tool count is what the benchmark varies: a server that failed to start would shrink it silently.
    const catalog = await mcp.sessionTools(await folderOf(repo));
    const broken = catalog.filter((c) => c.error).map((c) => `${c.name}: ${c.error!.code}`);
    const loaded = catalog.reduce((n, c) => n + c.tools.length, 0);
    if (broken.length || loaded !== opts.tools) throw new Error(`MCP catalog has ${loaded} tools, ${opts.tools} wanted${broken.length ? ` (${broken.join(", ")})` : ""}`);

    const connection: ConnectionConfig = { id: CONNECTION_ID, type: "lmstudio", url: opts.url };
    let record: SessionRecord | undefined;
    manager = new SessionManager({
      connections: [connection],
      modelFactory: (id) => connectionModel(connection, id, opts.contextWindow),
      toolsFactory: (o) => createTools(o),
      systemPrompt: benchSystemPrompt(),
      taskTools: false,
      questionTool: false,
      chapterTool: false,
      planTool: false,
      chipProposalTool: false,
      turnSummaryTool: false, drawingTools: false, roleSwitchTool: false,
      store: {
        load: async () => [],
        save: async (r) => {
          record = structuredClone(r);
        },
        delete: async () => {},
      },
      maxConcurrent: 1,
      apiKey: opts.apiKey,
      mcpTools: sessionMcpTools(mcp, () => registry.settings()),
      mcpServerRevision: sessionMcpRevision(mcp),
      ...(opts.streamFn ? { streamFn: opts.streamFn } : {}),
    });

    const started = performance.now();
    const meta = await manager.create({ cwd: repo, prompt: task.prompt, model: opts.model, connectionId: CONNECTION_ID, inPlace: true, permissionMode: "ask" });
    const deadline = Date.now() + timeoutSec * 1000;
    let timedOut = false;
    let denied = 0;
    for (;;) {
      const live = manager.get(meta.id);
      const status = live?.status;
      if (status === "done" || status === "error" || status === "stopped") break;
      if (!timedOut && (Date.now() > deadline || opts.signal?.aborted)) {
        timedOut = true;
        manager.abort(meta.id);
      }
      const request = live?.permissionRequest;
      if (!timedOut && status === "waiting" && request) {
        // An MCP call (direct or from a script) is what the task asks for; anything else is refused.
        const decision = request.mcp ? "once" : "deny";
        if (decision === "deny") denied++;
        const ok = await manager.permissionReply(meta.id, request.id, decision).then(
          () => true,
          (err: unknown) => (console.warn(`cannot answer a permission request: ${String(err)}`), false),
        );
        if (!ok) {
          timedOut = true;
          manager.abort(meta.id);
        }
        continue;
      }
      await Bun.sleep(50);
    }
    const seconds = (performance.now() - started) / 1000;
    await manager.shutdown();
    const final = manager.get(meta.id)!;
    const messages = record?.messages ?? [];
    const answer = lastAssistantText(messages);
    const check = (() => {
      try {
        return task.check(state, answer);
      } catch (err) {
        return { ok: false, note: `check failed: ${String(err)}` };
      }
    })();
    const calls = readCalls(state);

    const metrics: RunMetrics = {
      run: opts.run ?? "",
      model: opts.model,
      task: task.id,
      kind: task.kind,
      mode,
      tools: opts.tools,
      repeat: opts.repeat ?? 1,
      solved: check.ok && final.status === "done",
      note: timedOut ? (opts.signal?.aborted ? "interrupted" : "timeout") : check.note,
      status: final.status,
      seconds: Math.round(seconds * 10) / 10,
      denied,
      ...measure(messages),
      serverCalls: calls.length,
      serverBytes: calls.reduce((n, c) => n + c.bytes, 0),
      serverErrors: calls.filter((c) => c.isError).length,
    };
    if (!metrics.note) delete metrics.note;
    if (final.error) metrics.error = `${final.error.code}${final.error.detail ? `: ${final.error.detail}` : ""}`;
    if (opts.transcriptDir) {
      await mkdir(opts.transcriptDir, { recursive: true });
      await writeFile(join(opts.transcriptDir, `${task.id}.${mode}.${opts.tools}.${metrics.repeat}.json`), JSON.stringify({ metrics, answer, messages, calls }, null, 2));
    }
    return metrics;
  } finally {
    await manager?.shutdown().catch(() => {});
    await mcp?.close();
    await rm(root, { recursive: true, force: true });
  }
}

const kb = (n: number) => (n >= 1024 ? `${(n / 1024).toFixed(1)}KB` : `${n}B`);

export function summaryLine(m: RunMetrics): string {
  return [
    m.task.padEnd(18),
    m.mode.padEnd(6),
    String(m.tools).padStart(2),
    m.solved ? "SOLVED" : "failed",
    `turns=${m.turns}`,
    `prompt=${m.promptTokens} first=${m.firstPromptTokens} max=${m.maxPromptTokens}`,
    `${m.seconds}s`,
    `errors=${m.callErrors}+${m.innerErrors}`,
    `ctx=${kb(m.mcpResultBytes)} server=${kb(m.serverBytes)}/${m.serverCalls}`,
    m.denied ? `denied=${m.denied}` : "",
    m.note ? `(${m.note})` : "",
    m.error ? `[${m.error}]` : "",
  ].join(" ");
}

/** CLI defaults; also the conditions of rows written before they were recorded. */
const DEFAULTS = { url: "http://127.0.0.1:1234/v1", timeout: "1200", ctx: "32768" };

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      url: { type: "string", default: DEFAULTS.url },
      model: { type: "string" },
      modes: { type: "string", default: MODES.join(",") },
      counts: { type: "string", default: TOOL_COUNTS.join(",") },
      tasks: { type: "string" },
      repeat: { type: "string", default: "1" },
      run: { type: "string" },
      timeout: { type: "string", default: DEFAULTS.timeout },
      ctx: { type: "string", default: DEFAULTS.ctx },
      out: { type: "string", default: join(import.meta.dir, "results") },
    },
  });
  if (!values.model) throw new Error("--model is required");
  const url = values.url!.replace(/\/+$/, "");
  const modes = values.modes!.split(",") as Mode[];
  for (const m of modes) if (!MODES.includes(m)) throw new Error(`unknown mode ${m}`);
  const counts = values.counts!.split(",").map(Number);
  const timeoutSec = Number(values.timeout);
  if (!Number.isFinite(timeoutSec) || timeoutSec <= 0) throw new Error(`--timeout ${values.timeout}: a positive number of seconds`);
  for (const c of counts) serverPlan(c);
  const wanted = values.tasks?.split(",");
  const tasks = TASKS.filter((t) => !wanted || wanted.some((w) => t.id.startsWith(w)));
  const run = values.run ?? new Date().toISOString().replace(/[:.]/g, "-");
  const safeModel = values.model.replace(/[^\w.-]+/g, "_");
  const transcriptDir = join(values.out!, "transcripts", safeModel, run);
  await mkdir(values.out!, { recursive: true });
  const results = join(values.out!, `${safeModel}.jsonl`);
  const key = (repeat: number, task: string, mode: string, tools: number) => `${repeat}\u0000${task}\u0000${mode}\u0000${tools}`;
  const previous = (await readFile(results, "utf8").catch(() => ""))
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as RunMetrics)
    .filter((m) => m.run === run);
  // A resumed run keeps its conditions: otherwise the cases left would be measured under other ones.
  const conditions = { url, ctx: Number(values.ctx), timeoutSec };
  for (const m of previous) {
    const was = { url: m.url ?? DEFAULTS.url, ctx: m.ctx ?? Number(DEFAULTS.ctx), timeoutSec: m.timeoutSec ?? Number(DEFAULTS.timeout) };
    if (JSON.stringify(was) !== JSON.stringify(conditions)) throw new Error(`run ${run} was measured with ${JSON.stringify(was)}, not ${JSON.stringify(conditions)}: use another --run`);
  }
  const done = new Set(previous.map((m) => key(m.repeat, m.task, m.mode, m.tools)));
  const stop = new AbortController();
  const onSignal = () => {
    if (stop.signal.aborted) process.exit(130);
    console.log("stopping after cleanup (signal again to exit now)");
    stop.abort();
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  console.log(`run ${run}: ${values.model} at ${url}: ${tasks.length} tasks x ${modes.join("/")} x ${counts.join("/")} tools x ${values.repeat}`);
  for (let repeat = 1; repeat <= Number(values.repeat); repeat++) {
    for (const tools of counts) {
      for (const task of tasks) {
        for (const mode of modes) {
          if (stop.signal.aborted) break;
          if (done.has(key(repeat, task.id, mode, tools))) continue;
          const m = await runOne({ url, model: values.model, contextWindow: Number(values.ctx), task, mode, tools, repeat, timeoutSec, apiKey: LM_API_TOKEN, run, transcriptDir, signal: stop.signal });
          if (stop.signal.aborted) break;
          // The model server down is not a result of the case: stop, and a resume runs it again.
          if (m.error?.startsWith("llm_unreachable")) {
            console.error(`model server unreachable (${m.error}): stopping; resume with --run ${run}`);
            stop.abort();
            break;
          }
          await appendFile(results, `${JSON.stringify({ ...m, ...conditions })}\n`);
          console.log(summaryLine(m));
        }
      }
    }
  }
}
