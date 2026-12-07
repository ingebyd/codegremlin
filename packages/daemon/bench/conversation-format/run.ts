// Conversation format experiment runner (CONN-041, SPEC 4.1).
//
//   bun bench/conversation-format/run.ts --url http://127.0.0.1:1234/v1 --model <id> [--type lmstudio]
//     [--formats chat,responses,messages,messages+thinking] [--tasks t1,t4,...] [--repeat 1] [--timeout 900] [--ctx 32768]
//     [--out bench/conversation-format/results] [--run <id> [--repeat-from <n>]]
//
// LM Studio with authentication on: set LM_API_TOKEN (sent as the connection's key) and pass --ctx.
//
// Each task runs on a fresh git copy of `fixture/` in a temp folder, once per format, through a
// connection of that format built the way the daemon builds it (`connectionModel`), so the agent,
// its tools and its prompt are the ones that ship. A recording proxy sits between the agent and the
// server: the analysis reads the raw streams (tool call JSON as the model wrote it, reasoning the
// server sent) and the request bodies (whether reasoning went back). The run uses the daemon's
// SessionManager in this process with a temp GREMLIN_HOME and no store; nothing touches
// `~/.code-gremlin`. One JSON line per run is appended to `<out>/<model>.jsonl`; the transcript and
// the recorded exchanges go to `<out>/transcripts/` (not in git).
import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import type { AgentMessage } from "@mariozechner/pi-agent-core";
import type { AssistantMessage } from "@mariozechner/pi-ai";

// Set before the daemon modules load, so nothing can reach the user's data folder.
/** The temp data folder this module made (absent when GREMLIN_HOME was set): removed on exit. */
export const BENCH_HOME = process.env.GREMLIN_HOME ? undefined : await mkdtemp(join(tmpdir(), "convfmt-home-"));
if (BENCH_HOME) {
  process.env.GREMLIN_HOME = BENCH_HOME;
  process.on("exit", removeBenchHome);
}

/** Removes `BENCH_HOME` (bun test does not run exit handlers, so the test calls this). */
export function removeBenchHome(): void {
  if (!BENCH_HOME) return;
  rmSync(BENCH_HOME, { recursive: true, force: true });
  // Test files share one process: later ones see the environment as it was.
  if (process.env.GREMLIN_HOME === BENCH_HOME) delete process.env.GREMLIN_HOME;
}
// The token goes to the API client only: `bash` and the checks inherit this process's environment.
const LM_API_TOKEN = process.env.LM_API_TOKEN || undefined;
delete process.env.LM_API_TOKEN;

const { gitEnv } = await import("../../src/git.ts");
const { connectionModel } = await import("../../src/models.ts");
const { loadPromptTemplate, renderPrompt } = await import("../../src/prompts/index.ts");
const { SessionManager } = await import("../../src/sessions.ts");
const { createTools } = await import("../../src/tools/index.ts");
const { TASKS, freshCopy } = await import("./tasks.ts");
const { ENDPOINTS, VARIANTS, analyzeRun, formatOfVariant } = await import("./analyze.ts");
const { startRecordingProxy } = await import("./proxy.ts");
type SessionRecord = import("../../src/sessions.ts").SessionRecord;
type ConnectionConfig = import("../../src/connections.ts").ConnectionConfig;
type ConnectionType = import("../../src/protocol.ts").ConnectionType;
type Variant = import("./analyze.ts").Variant;
type RunAnalysis = import("./analyze.ts").RunAnalysis;
type BenchTask = import("./tasks.ts").BenchTask;

/** Connection id of the runs (the pi provider of their model). */
const CONNECTION_ID = "bench";

export interface RunMetrics extends RunAnalysis {
  /** Invocation of the runner the row comes from. */
  run: string;
  model: string;
  /** Format or diagnostic variant (`messages+thinking`). */
  format: Variant;
  task: string;
  kind: string;
  repeat: number;
  solved: boolean;
  note?: string;
  status: string;
  seconds: number;
  error?: string;
}

export interface RunOptions {
  /** Base URL of the model server (`http://127.0.0.1:1234/v1`). */
  url: string;
  type?: ConnectionType;
  model: string;
  contextWindow: number;
  task: BenchTask;
  format: Variant;
  repeat?: number;
  timeoutSec?: number;
  apiKey?: string;
  /** Run id (shared by the rows and the transcript folder of one invocation). */
  run?: string;
  /** Where the transcript goes; absent: nowhere. */
  transcriptDir?: string;
  /** Stops the run like a timeout (Ctrl-C): the session is aborted and everything cleaned up. */
  signal?: AbortSignal;
}

/** Git in the fixture copy; throws on failure so a task never runs without its baseline commit. */
function git(dir: string, ...args: string[]): void {
  const res = spawnSync(
    "git",
    ["-c", "user.name=bench", "-c", "user.email=bench@example.invalid", "-c", "commit.gpgsign=false", ...args],
    // A caller's GIT_DIR and friends would send the commit to their repository; their global and
    // system config (hooks, signing) could refuse the fixture commit.
    { cwd: dir, encoding: "utf8", env: { ...gitEnv(), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } },
  );
  if (res.status !== 0) throw new Error(`git ${args.join(" ")} failed in ${dir}: ${res.stderr || res.error}`);
}

function lastAssistantText(messages: AgentMessage[]): string {
  const last = messages.findLast((m): m is AssistantMessage => m.role === "assistant");
  return last ? last.content.map((c) => (c.type === "text" ? c.text : "")).join("") : "";
}

/** Budget of the `messages+thinking` variant: below the daemon's max_tokens (8192), as Messages requires. */
export const THINKING_BUDGET = 4096;

/** The request change of a variant, if it has one. */
function transformOf(variant: Variant) {
  if (variant !== "messages+thinking") return undefined;
  return (path: string, body: Record<string, unknown>) =>
    path.endsWith(ENDPOINTS.messages) && body.thinking === undefined
      ? { ...body, thinking: { type: "enabled", budget_tokens: THINKING_BUDGET } }
      : body;
}

/**
 * The shipped system prompt without its task-tool sections (`{{#root}}`, `{{#chip}}`): the runs have
 * no `start_task` and friends, so the prompt does not name them.
 */
export function benchSystemPrompt(cwd: string): string {
  const template = loadPromptTemplate().replace(/\{\{#(root|chip)\}\}\n?[\s\S]*?\{\{\/\1\}\}\n?/g, "");
  return renderPrompt(template, { cwd });
}

/** One task in one format: a fresh fixture, a session in it, the check and the analysis. */
export async function runOne(opts: RunOptions): Promise<RunMetrics> {
  const { task, format: variant } = opts;
  const format = formatOfVariant(variant);
  const dir = await freshCopy();
  const proxy = startRecordingProxy(opts.url, { transformRequest: transformOf(variant) });
  try {
    await task.setup?.(dir);
    git(dir, "init", "-q");
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "fixture");

    const connection: ConnectionConfig = { id: CONNECTION_ID, type: opts.type ?? "lmstudio", url: proxy.url, format };
    let record: SessionRecord | undefined;
    const manager = new SessionManager({
      connections: [connection],
      modelFactory: (id) => connectionModel(connection, id, opts.contextWindow),
      toolsFactory: (o) => createTools(o),
      systemPrompt: ({ cwd }) => benchSystemPrompt(cwd),
      // Chips would need worktrees and other models: the experiment is about one conversation.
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
    });

    const started = performance.now();
    const meta = await manager.create({ cwd: dir, prompt: task.prompt, model: opts.model, connectionId: CONNECTION_ID, inPlace: true });
    const deadline = Date.now() + (opts.timeoutSec ?? 900) * 1000;
    let timedOut = false;
    // Nobody answers permission cards here: a call the Auto rules ask about is denied (the model gets
    // the refusal and goes on) and counted, so it never looks like a slow model.
    let denied = 0;
    let replyFailed = false;
    for (;;) {
      const live = manager.get(meta.id);
      const status = live?.status;
      // `done` and friends are set only after the record is saved.
      if (status === "done" || status === "error" || status === "stopped") break;
      if (!timedOut && (Date.now() > deadline || opts.signal?.aborted)) {
        timedOut = true;
        manager.abort(meta.id);
      }
      if (!timedOut && status === "waiting" && live?.permissionRequest) {
        denied++;
        const ok = await manager.permissionReply(meta.id, live.permissionRequest.id, "deny").then(
          () => true,
          (err: unknown) => (console.warn(`cannot deny a permission request: ${String(err)}`), false),
        );
        // A denial that keeps failing would loop here: the run stops instead.
        if (!ok) {
          replyFailed = true;
          timedOut = true;
          manager.abort(meta.id);
        }
        continue;
      }
      await Bun.sleep(100);
    }
    const seconds = (performance.now() - started) / 1000;
    await manager.shutdown();
    const final = manager.get(meta.id)!;
    const messages = record?.messages ?? [];
    const answer = lastAssistantText(messages);
    const check = await task.check(dir, answer).catch((err: unknown) => ({ ok: false, note: `check failed: ${String(err)}` }));

    const metrics: RunMetrics = {
      run: opts.run ?? "",
      model: opts.model,
      format: variant,
      task: task.id,
      kind: task.kind,
      repeat: opts.repeat ?? 1,
      solved: check.ok && final.status === "done",
      note: [timedOut ? (replyFailed ? "permission reply failed" : opts.signal?.aborted ? "interrupted" : "timeout") : check.note, denied ? `permission denied: ${denied}` : ""].filter(Boolean).join("; "),
      status: final.status,
      seconds: Math.round(seconds * 10) / 10,
      ...analyzeRun(format, messages, proxy.exchanges),
    };
    if (final.error) metrics.error = `${final.error.code}${final.error.detail ? `: ${final.error.detail}` : ""}`;
    if (opts.transcriptDir) {
      await mkdir(opts.transcriptDir, { recursive: true });
      await writeFile(
        join(opts.transcriptDir, `${task.id}.${variant}.${metrics.repeat}.json`),
        JSON.stringify({ metrics, answer, messages, exchanges: proxy.exchanges }, null, 2),
      );
    }
    return metrics;
  } finally {
    await proxy.stop();
    await rm(dir, { recursive: true, force: true });
  }
}

/** One console line per run. */
export function summaryLine(m: RunMetrics): string {
  const f = m.failures;
  const r = m.reasoning;
  return [
    m.task.padEnd(20),
    m.format.padEnd(17),
    m.solved ? "SOLVED" : "failed",
    `turns=${m.turns}`,
    `prompt=${m.promptTokens}`,
    `out=${m.outputTokens}`,
    `${m.seconds}s`,
    `fail(json/tool/args/empty/api)=${f.invalidJson}/${f.unknownTool}/${f.badArgs}/${f.emptyResponse}/${f.apiErrors}`,
    `reasoning(sent/kept/back)=${r.serverSent}/${r.inHistory}/${r.sentBack}of${r.checked}`,
    m.note ? `(${m.note})` : "",
  ].join(" ");
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      url: { type: "string", default: "http://127.0.0.1:1234/v1" },
      type: { type: "string", default: "lmstudio" },
      model: { type: "string" },
      formats: { type: "string", default: VARIANTS.join(",") },
      tasks: { type: "string" },
      repeat: { type: "string", default: "1" },
      // Continue an interrupted invocation: its run id (cases already in the results are skipped)
      // and, optionally, the first repeat still to do.
      run: { type: "string" },
      "repeat-from": { type: "string", default: "1" },
      timeout: { type: "string", default: "900" },
      ctx: { type: "string", default: "32768" },
      out: { type: "string", default: join(import.meta.dir, "results") },
    },
  });
  if (!values.model) throw new Error("--model is required");
  const url = values.url!.replace(/\/+$/, "");
  // Types whose format is the connection's own: anthropic and openai models come from pi's catalog
  // with their provider's API, whatever format the run asks for.
  if (!["lmstudio", "llama.app", "openai-compatible"].includes(values.type!)) {
    throw new Error(`--type ${values.type}: only lmstudio, llama.app or openai-compatible take every format`);
  }
  const formats = values.formats!.split(",") as Variant[];
  for (const f of formats) if (!VARIANTS.includes(f)) throw new Error(`unknown format ${f}`);
  const wanted = values.tasks?.split(",");
  const tasks = TASKS.filter((t) => !wanted || wanted.some((w) => t.id.startsWith(w)));
  const run = values.run ?? new Date().toISOString().replace(/[:.]/g, "-");
  const safeModel = values.model.replace(/[^\w.-]+/g, "_");
  const transcriptDir = join(values.out!, "transcripts", safeModel, run);
  await mkdir(values.out!, { recursive: true });
  const results = join(values.out!, `${safeModel}.jsonl`);
  // Cases of this run already in the results (a resumed run): not run again.
  const done = new Set(
    (await readFile(results, "utf8").catch(() => ""))
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as RunMetrics)
      .filter((m) => m.run === run)
      .map((m) => `${m.repeat}\u0000${m.task}\u0000${m.format}`),
  );
  // Ctrl-C or SIGTERM: the current run stops and cleans up (its session, bash children, fixture
  // copy), no further runs start and the interrupted one is not recorded. A second signal exits now.
  const stop = new AbortController();
  const onSignal = () => {
    if (stop.signal.aborted) process.exit(130);
    console.log("stopping after cleanup (signal again to exit now)");
    stop.abort();
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  console.log(`run ${run}: ${values.model} at ${url}: ${tasks.length} tasks x ${formats.join("/")} x ${values.repeat}`);
  for (let repeat = Number(values["repeat-from"]); repeat <= Number(values.repeat); repeat++) {
    for (const task of tasks) {
      for (const format of formats) {
        if (stop.signal.aborted) break;
        if (done.has(`${repeat}\u0000${task.id}\u0000${format}`)) continue;
        const m = await runOne({
          url,
          type: values.type as ConnectionType,
          model: values.model,
          contextWindow: Number(values.ctx),
          task,
          format,
          repeat,
          timeoutSec: Number(values.timeout),
          apiKey: LM_API_TOKEN,
          run,
          transcriptDir,
          signal: stop.signal,
        });
        if (stop.signal.aborted) break;
        await appendFile(results, `${JSON.stringify(m)}\n`);
        console.log(summaryLine(m));
      }
    }
  }
}
