// Context compaction on long sessions (COMPACT-061): no compaction, the summary, Jev over OpenRouter.
//
//   bun bench/compaction/run.ts --model <id> [--url http://127.0.0.1:1234/v1] [--modes none,summary,jev]
//     [--tasks facts,debug,rules] [--repeat 1] [--threshold 80] [--timeout 2400] [--ctx 32768]
//     [--jev-budget 100] [--openrouter-key-file ~/.config/code-gremlin/openrouter.key]
//     [--out bench/compaction/results] [--run <id>]
//
// LM Studio with authentication on: set LM_API_TOKEN (sent as the connection's key). The OpenRouter key file
// can also be named by BENCH_OPENROUTER_KEY_FILE. Without the file the `jev` mode is skipped (and said so).
//
// Each run: the task's files in an empty git repository (the session's folder), the daemon's SessionManager
// in this process with the shipped compaction core and the mode's method:
// - `none`: a method that never compacts (the session runs until the server refuses the context);
// - `summary`: the shipped summary method;
// - `jev`: the shipped Jev method (its fallback to the summary included), with the key set the way the
//   `openrouter.key.set` command sets it (`OpenRouter.setKey`) in an in-memory key store.
// Tools: `read`, `write`, `edit` and the task's own (`run_checks`: this harness's code); no shell. Permission
// mode Ask: the runner approves file tools inside the folder and denies anything else, so nothing the model
// writes runs on the host and nothing outside the folder changes. Temp GREMLIN_HOME and no store: nothing
// touches `~/.code-gremlin`. One JSON line per run is appended to `<out>/<model>.jsonl` (a resumed `--run`
// skips the cases it already has); transcripts go to `<out>/transcripts/` (not in git). The OpenRouter key is
// never printed or written: every text written is checked for it first.
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, rmSync } from "node:fs";
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import type { AgentMessage, StreamFn } from "@mariozechner/pi-agent-core";
import type { AssistantMessage, ToolResultMessage } from "@mariozechner/pi-ai";

/** The temp data folder this module made (absent when GREMLIN_HOME was set): removed on exit. */
export const BENCH_HOME = process.env.GREMLIN_HOME ? undefined : await mkdtemp(join(tmpdir(), "compbench-home-"));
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
const { connectionModel } = await import("../../src/models.ts");
const { loadPromptTemplate, renderPrompt } = await import("../../src/prompts/index.ts");
const { SessionManager } = await import("../../src/sessions.ts");
const { createReadTool } = await import("../../src/tools/read.ts");
const { createWriteTool } = await import("../../src/tools/write.ts");
const { createEditTool } = await import("../../src/tools/edit.ts");
const { createSummaryMethod, SUMMARY_SYSTEM_PROMPT } = await import("../../src/compaction/summary.ts");
const { streamSimple } = await import("@mariozechner/pi-ai");
const { createJevMethod } = await import("../../src/compaction/jev.ts");
const { OpenRouter } = await import("../../src/compaction/openrouter.ts");
const { MemoryKeyStore } = await import("../../src/keystore.ts");
const { DaemonError } = await import("../../src/errors.ts");
const { TASKS } = await import("./tasks.ts");
type SessionRecord = import("../../src/sessions.ts").SessionRecord;
type ConnectionConfig = import("../../src/connections.ts").ConnectionConfig;
type CompactionMethod = import("../../src/compaction/core.ts").CompactionMethod;
type CompactionRecord = import("../../src/compaction/core.ts").CompactionRecord;
type ServerMessage = import("../../src/protocol.ts").ServerMessage;
type CompactionTask = import("./tasks.ts").CompactionTask;

export type Mode = "none" | "summary" | "jev";
export const MODES: Mode[] = ["none", "summary", "jev"];

const CONNECTION_ID = "bench";
export const DEFAULT_KEY_FILE = join(homedir(), ".config", "code-gremlin", "openrouter.key");

/** One compaction of a run, as the record and the events tell it. */
export interface CompactionMetrics {
  trigger: string;
  /** The method that made the view (`summary` after a Jev fallback). */
  method: string;
  tokensBefore: number;
  tokensAfter: number;
  /** From `compactionStart` to `compactionEnd`. */
  seconds: number;
  /** Transcript messages it replaced and kept. */
  summarized: number;
  kept: number;
  /** Characters of the summary, when there is one. */
  summaryChars?: number;
  /** Jev fell back to the summary: the code (and status, for an OpenRouter error). */
  fallback?: string;
  jev?: { calls: number; callsDropped: number; resultsDropped: number; reduction: number; requests: number; input?: number; output?: number };
}

/** What the runner's fetch to OpenRouter saw in one run. */
export interface OpenRouterMetrics {
  requests: number;
  /** HTTP statuses by count (`error` for a request that got no answer, `budget` for one the budget refused). */
  statuses: Record<string, number>;
  /**
   * Tokens of every answer that said so, counted where the request is made (COMPACT-062): a Jev answer
   * whose view was not used (a fallback) cost them too. Absent in rows from before.
   */
  tokens?: { input: number; output: number };
}

export interface RunMetrics {
  run: string;
  model: string;
  task: string;
  kind: string;
  mode: Mode;
  repeat: number;
  threshold: number;
  solved: boolean;
  /** The task's own score: items that came through of those needed. */
  score: { got: number; of: number };
  note?: string;
  /** What was lost (the check's list), for the report's examples. */
  lost: string[];
  status: string;
  /** Turns that ran of the task's turns. */
  turns: number;
  /** LLM calls (the session's own, not the summary's). */
  calls: number;
  /** Prompt tokens of the largest request and summed over all. */
  maxPromptTokens: number;
  promptTokens: number;
  outputTokens: number;
  seconds: number;
  toolCalls: Record<string, number>;
  denied: number;
  callErrors: number;
  compactions: CompactionMetrics[];
  /** Compactions that failed (code), from `compactionEnd` with an error. */
  compactionErrors: string[];
  /** Tokens of the summary requests (the session's model). */
  summaryTokens: { input: number; output: number };
  openRouter?: OpenRouterMetrics;
  error?: string;
  /** Other models loaded on the server before or after the case (another client sharing the machine). */
  otherModels?: string[];
  url?: string;
  ctx?: number;
  timeoutSec?: number;
}

/** A shared count of OpenRouter requests, the budget of a whole run of the benchmark. */
export interface JevBudget {
  used: number;
  limit: number;
  /** The first fatal status OpenRouter answered (401, 402, 403, 404): no request goes out after it. */
  fatal?: string;
  /** Called before each request goes out (the runner writes it down first: a crash cannot hide a paid request). */
  charge?: () => void;
}

/** OpenRouter statuses after which Jev is not tried again in the run (the key or the account cannot work). */
export const FATAL_STATUSES = ["401", "402", "403", "404"];

/** A line of the OpenRouter log: a `charge` (one request, written before it goes out) or an outcome. */
export interface OpenRouterLogEntry {
  run?: string;
  case?: string;
  charge?: number;
  requests?: number;
  fatal?: string;
  /** A charge of the key check (`true`), or the check's outcome (`"ok"` or the error). */
  keyTest?: unknown;
  statuses?: Record<string, number>;
}

/**
 * What the OpenRouter log of a run says of its key check (COMPACT-062): `checked` only by an outcome line (a
 * charge alone is a check that never finished), `failed` when that check failed, `fatal` when any outcome
 * (the check's or a case's) had a status after which no request goes out.
 */
export function keyCheckBefore(entries: readonly OpenRouterLogEntry[]): { checked: boolean; failed?: string; fatal?: string } {
  const outcomes = entries.filter((e) => e.charge === undefined);
  const fatal = outcomes.find((e) => e.fatal)?.fatal ?? outcomes.flatMap((e) => Object.keys(e.statuses ?? {})).find((st) => FATAL_STATUSES.includes(st));
  const check = outcomes.filter((e) => e.keyTest !== undefined).at(-1);
  if (!check) return { checked: false, ...(fatal ? { fatal } : {}) };
  const err = check.keyTest as { code?: string; params?: { status?: unknown } } | string;
  const failed =
    err === "ok" ? undefined : `OpenRouter key check earlier in this run: ${typeof err === "object" && err?.code ? `${err.code}${err.params?.status !== undefined ? ` ${String(err.params.status)}` : ""}` : "failed"}`;
  return { checked: true, ...(failed ? { failed } : {}), ...(fatal ? { fatal } : {}) };
}

export interface RunOptions {
  url: string;
  model: string;
  contextWindow: number;
  task: CompactionTask;
  mode: Mode;
  /** Percent of the window (the daemon's `compaction.threshold`). Default 80. */
  threshold?: number;
  repeat?: number;
  timeoutSec?: number;
  apiKey?: string;
  run?: string;
  transcriptDir?: string;
  signal?: AbortSignal;
  /** A fake LLM (tests); absent: the model server at `url`. */
  streamFn?: StreamFn;
  /** `jev`: the OpenRouter key (never written anywhere by the runner). */
  openRouterKey?: string;
  /** `jev`: the fetch of OpenRouter requests (tests pass a fake). Default: the global one. */
  fetch?: typeof fetch;
  /** `jev`: OpenRouter's Decisions endpoint (tests). */
  openRouterUrl?: string;
  /** `jev`: requests left for the whole benchmark; past it a request fails (and Jev falls back). */
  budget?: JevBudget;
}

function git(dir: string, ...args: string[]): void {
  const res = spawnSync("git", ["-c", "user.name=bench", "-c", "user.email=bench@example.invalid", "-c", "commit.gpgsign=false", ...args], {
    cwd: dir,
    encoding: "utf8",
    env: { ...gitEnv(), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  });
  if (res.status !== 0) throw new Error(`git ${args.join(" ")} failed in ${dir}: ${res.stderr || res.error}`);
}

/** The shipped system prompt without its task-tool sections (the runs have no `start_task`). */
export function benchSystemPrompt(): (ctx: { cwd: string }) => string {
  const template = loadPromptTemplate().replace(/\{\{#(root|chip)\}\}\n?[\s\S]*?\{\{\/\1\}\}\n?/g, "");
  return ({ cwd }) => renderPrompt(template, { cwd });
}

/** A method that never compacts: the session goes on until the server refuses the context. */
export const NO_COMPACTION: CompactionMethod = {
  id: "summary",
  compact: async () => {
    throw new DaemonError("nothing_to_compact");
  },
};

/** Metrics a history gives. */
export function measure(messages: readonly AgentMessage[]) {
  const m = { calls: 0, maxPromptTokens: 0, promptTokens: 0, outputTokens: 0, toolCalls: {} as Record<string, number>, callErrors: 0 };
  for (const msg of messages) {
    if (msg.role === "assistant") {
      const a = msg as AssistantMessage;
      const prompt = a.usage.input + a.usage.cacheRead + a.usage.cacheWrite;
      m.calls++;
      m.promptTokens += prompt;
      m.maxPromptTokens = Math.max(m.maxPromptTokens, prompt);
      m.outputTokens += a.usage.output;
      for (const c of a.content) if (c.type === "toolCall") m.toolCalls[c.name] = (m.toolCalls[c.name] ?? 0) + 1;
    } else if (msg.role === "toolResult" && (msg as ToolResultMessage).isError) m.callErrors++;
  }
  return m;
}

/** A compaction's record and its time as metrics. */
export function compactionMetrics(r: CompactionRecord, seconds: number): CompactionMetrics {
  const c: CompactionMetrics = {
    trigger: r.trigger,
    method: r.method,
    tokensBefore: r.tokensBefore,
    tokensAfter: r.tokensAfter,
    seconds: Math.round(seconds * 10) / 10,
    summarized: r.summarized,
    kept: r.kept,
  };
  if (r.summary !== undefined) c.summaryChars = r.summary.length;
  if (r.fallback) {
    const status = r.fallback.error.params?.status;
    c.fallback = `${r.fallback.error.code}${status !== undefined ? ` ${String(status)}` : ""}`;
  }
  if (r.jev) {
    c.jev = { calls: r.jev.calls, callsDropped: r.jev.callsDropped, resultsDropped: r.jev.resultsDropped, reduction: r.jev.reduction, requests: r.jev.requests };
    if (r.jev.usage) Object.assign(c.jev, { input: r.jev.usage.input, output: r.jev.usage.output });
  }
  return c;
}

/**
 * The fetch of a run's OpenRouter requests: counts them and their statuses, and refuses a request past the
 * budget or after a fatal status (it then fails as unreachable, and Jev falls back to the summary).
 */
export function meteredFetch(base: typeof fetch, metrics: OpenRouterMetrics, budget?: JevBudget): typeof fetch {
  const count = (k: string) => (metrics.statuses[k] = (metrics.statuses[k] ?? 0) + 1);
  let fatal: string | undefined;
  return (async (input: string | URL | Request, init?: RequestInit) => {
    if (budget?.fatal ?? fatal) {
      count("stopped");
      throw new Error(`OpenRouter answered ${budget?.fatal ?? fatal} before: no more requests`);
    }
    if (budget && budget.used >= budget.limit) {
      count("budget");
      throw new Error("the benchmark's OpenRouter budget is spent");
    }
    if (budget) {
      budget.charge?.();
      budget.used++;
    }
    metrics.requests++;
    try {
      const res = await base(input, init);
      count(String(res.status));
      if (res.ok) {
        // Read from a copy: the caller reads the body itself.
        const body = (await res
          .clone()
          .json()
          .catch(() => null)) as { usage?: { input_tokens?: unknown; output_tokens?: unknown } } | null;
        const u = body?.usage;
        const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);
        if (u && typeof u === "object") {
          const t = (metrics.tokens ??= { input: 0, output: 0 });
          t.input += n(u.input_tokens);
          t.output += n(u.output_tokens);
        }
      }
      if (FATAL_STATUSES.includes(String(res.status))) {
        fatal = String(res.status);
        if (budget) budget.fatal ??= fatal;
      }
      return res;
    } catch (err) {
      count("error");
      throw err;
    }
  }) as typeof fetch;
}

/**
 * `text` without the secrets (the OpenRouter key, the LM Studio token): a guard, the runner never puts them in a
 * text, but a server might echo one in an error.
 */
export function scrub(text: string, ...secrets: (string | undefined)[]): string {
  let out = text;
  for (const secret of secrets) if (secret && secret.length > 0 && out.includes(secret)) out = out.split(secret).join("[secret]");
  return out;
}

/** The method of a mode. */
function methodOf(opts: RunOptions, openRouterMetrics: OpenRouterMetrics): CompactionMethod {
  if (opts.mode === "none") return NO_COMPACTION;
  const summary = createSummaryMethod();
  if (opts.mode === "summary") return summary;
  const keys = new MemoryKeyStore();
  const fetchFn = meteredFetch(opts.fetch ?? fetch, openRouterMetrics, opts.budget);
  const openRouter = new OpenRouter(keys, { fetch: fetchFn, ...(opts.openRouterUrl ? { baseUrl: opts.openRouterUrl } : {}) });
  const method = createJevMethod({ openRouter, summary });
  // The key is set before the first compaction (`setKey` is what the `openrouter.key.set` command runs).
  const ready = opts.openRouterKey ? openRouter.setKey(opts.openRouterKey) : Promise.resolve();
  return { id: "jev", compact: async (input) => (await ready, method.compact(input)) };
}

/** One task in one mode: a fresh folder, a session through all the task's turns, the check and the metrics. */
export async function runOne(opts: RunOptions): Promise<RunMetrics> {
  const { task, mode } = opts;
  const timeoutSec = opts.timeoutSec ?? 2400;
  const threshold = opts.threshold ?? 80;
  if (!Number.isFinite(timeoutSec) || timeoutSec <= 0) throw new Error(`timeout ${opts.timeoutSec}: a positive number of seconds`);
  if (!Number.isFinite(threshold) || threshold < 10 || threshold > 100) throw new Error(`threshold ${opts.threshold}: a percent from 10 to 100`);
  if (mode === "jev" && !opts.openRouterKey) throw new Error("the jev mode needs an OpenRouter key");
  const root = await realpath(await mkdtemp(join(tmpdir(), "compbench-run-")));
  const repo = join(root, "repo");
  let manager: InstanceType<typeof SessionManager> | undefined;
  let unsubscribe = () => {};
  try {
    await mkdir(repo);
    await task.setup(repo);
    git(repo, "init", "-q");
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "init");

    const openRouter: OpenRouterMetrics = { requests: 0, statuses: {} };
    const connection: ConnectionConfig = { id: CONNECTION_ID, type: "lmstudio", url: opts.url };
    let record: SessionRecord | undefined;
    const method = methodOf(opts, openRouter);
    // Every summary request's tokens, accepted or not, counted at the request: the session's `discardedUsage`
    // mixes failed summaries with the model's replies an overflow retry replaced (astra round 1).
    const summaryUsage = { input: 0, output: 0 };
    // Every request of the session's model, also one an overflow retry replaced (astra round 2): calls, the
    // largest prompt and the sums come from here, not from the transcript alone.
    const mainUsage = { calls: 0, maxPrompt: 0, prompt: 0, output: 0 };
    const base: StreamFn = opts.streamFn ?? streamSimple;
    const streamFn: StreamFn = (model, context, o) => {
      const reply = base(model, context, o);
      const summary = context.systemPrompt === SUMMARY_SYSTEM_PROMPT;
      if (!summary) mainUsage.calls++;
      void Promise.resolve(reply)
        .then((r) => r.result())
        .then((r) => {
          const u = r.usage;
          if (summary) {
            summaryUsage.input += u?.input ?? 0;
            summaryUsage.output += u?.output ?? 0;
            return;
          }
          const prompt = (u?.input ?? 0) + (u?.cacheRead ?? 0) + (u?.cacheWrite ?? 0);
          mainUsage.prompt += prompt;
          mainUsage.maxPrompt = Math.max(mainUsage.maxPrompt, prompt);
          mainUsage.output += u?.output ?? 0;
        })
        .catch(() => {});
      return reply;
    };
    manager = new SessionManager({
      connections: [connection],
      modelFactory: (id) => connectionModel(connection, id, opts.contextWindow),
      toolsFactory: (o) => [createReadTool(o), createWriteTool(o), createEditTool(o), ...(task.tools?.(o.cwd) ?? [])],
      systemPrompt: benchSystemPrompt(),
      taskTools: false,
      questionTool: false,
      chapterTool: false,
      planTool: false,
      chipProposalTool: false,
      turnSummaryTool: false, drawingTools: false, devServerTool: false, roleSwitchTool: false,
      store: {
        load: async () => [],
        save: async (r) => {
          record = structuredClone(r);
        },
        delete: async () => {},
      },
      maxConcurrent: 1,
      apiKey: opts.apiKey,
      compactionMethod: () => method,
      // `none`: a threshold of 100 still asks the method before a full context; it refuses.
      compactionThreshold: () => (mode === "none" ? 100 : threshold),
      // `none` sends the history unchanged: no cut of results past the window either (COMPACT-063).
      ...(mode === "none" ? { fitResults: false } : {}),
      streamFn,
    });

    // Compaction times and failures from the events.
    const starts: number[] = [];
    const durations: number[] = [];
    const compactionErrors: string[] = [];
    let sessionId = "";
    unsubscribe = manager.subscribe((e: ServerMessage) => {
      if (!("id" in e) || e.id !== sessionId) return;
      if (e.t === "compactionStart") starts.push(performance.now());
      if (e.t === "compactionEnd") {
        const began = starts.pop() ?? performance.now();
        if (e.compaction) durations.push((performance.now() - began) / 1000);
        // `none` refuses every time: not an error of a compaction.
        else if (e.error && mode !== "none") compactionErrors.push(e.error.code);
      }
    });

    const started = performance.now();
    const deadline = Date.now() + timeoutSec * 1000;
    let timedOut = false;
    let denied = 0;
    let turns = 0;
    const answers: string[] = [];
    const wait = async (id: string): Promise<string> => {
      for (;;) {
        const live = manager!.get(id);
        const status = live?.status;
        if (status === "done" || status === "error" || status === "stopped") return status;
        if (!timedOut && (Date.now() > deadline || opts.signal?.aborted)) {
          timedOut = true;
          manager!.abort(id);
        }
        const request = live?.permissionRequest;
        if (!timedOut && status === "waiting" && request) {
          // File tools inside the folder are the work; anything else (outside it, another tool) is refused.
          const ok = !request.dangerous && ["read", "write", "edit", "run_checks"].includes(request.tool);
          if (!ok) denied++;
          const replied = await manager!.permissionReply(id, request.id, ok ? "once" : "deny").then(
            () => true,
            (err: unknown) => (console.warn(`cannot answer a permission request: ${String(err)}`), false),
          );
          if (!replied) {
            timedOut = true;
            manager!.abort(id);
          }
          continue;
        }
        await Bun.sleep(50);
      }
    };
    const meta = await manager.create({ cwd: repo, prompt: task.turns[0]!, model: opts.model, connectionId: CONNECTION_ID, inPlace: true, permissionMode: "ask" });
    sessionId = meta.id;
    let status = "";
    for (let i = 0; i < task.turns.length; i++) {
      if (i > 0) {
        manager.prompt(meta.id, task.turns[i]!);
        // The run starts on its own: wait until the session leaves `done`.
        for (let n = 0; n < 200 && manager.get(meta.id)?.status === "done"; n++) await Bun.sleep(25);
      }
      status = await wait(meta.id);
      turns++;
      // The transcript as the manager has it now (the record is saved after the run, maybe not yet).
      const last = manager.snapshot(meta.id).findLast((m) => m.role === "assistant");
      answers.push(last?.role === "assistant" ? last.text : "");
      if (status !== "done" || timedOut) break;
    }
    const seconds = (performance.now() - started) / 1000;
    await manager.shutdown();
    unsubscribe();
    const final = manager.get(meta.id)!;
    const messages = record?.messages ?? [];
    const check = (() => {
      try {
        return task.check(repo, answers);
      } catch (err) {
        return { ok: false, score: { got: 0, of: 1 }, lost: [], note: `check failed: ${String(err)}` };
      }
    })();
    const records = record?.compactions ?? [];
    // Every summary request, a refused or failed one too (COMPACT-062).
    const summaryTokens = { ...summaryUsage };
    // Main requests as they went out (a replaced one too); the transcript for the tools and their errors.
    const measured = measure(messages);
    const { toolCalls, callErrors } = measured;
    const calls = mainUsage.calls;
    const maxPromptTokens = Math.max(mainUsage.maxPrompt, measured.maxPromptTokens);
    const promptTokens = mainUsage.prompt;
    const outputTokens = mainUsage.output;
    const metrics: RunMetrics = {
      run: opts.run ?? "",
      model: opts.model,
      task: task.id,
      kind: task.kind,
      mode,
      repeat: opts.repeat ?? 1,
      threshold,
      solved: check.ok && final.status === "done" && !timedOut,
      score: check.score,
      lost: check.lost,
      status: final.status,
      turns,
      calls,
      maxPromptTokens,
      promptTokens,
      outputTokens,
      seconds: Math.round(seconds * 10) / 10,
      toolCalls,
      denied,
      callErrors,
      compactions: records.map((r, i) => compactionMetrics(r, durations[i] ?? 0)),
      compactionErrors,
      summaryTokens,
    };
    const note = [timedOut ? (opts.signal?.aborted ? "interrupted" : "timeout") : "", check.note ?? ""].filter(Boolean).join("; ");
    if (note) metrics.note = note;
    if (mode === "jev") metrics.openRouter = openRouter;
    if (final.error) metrics.error = `${final.error.code}${final.error.detail ? `: ${final.error.detail}` : ""}`;
    if (opts.transcriptDir) {
      await mkdir(opts.transcriptDir, { recursive: true });
      const body = JSON.stringify({ metrics, answers, messages, compactions: records }, null, 2);
      await writeFile(join(opts.transcriptDir, `${task.id}.${mode}.${metrics.repeat}.json`), scrub(body, opts.openRouterKey, opts.apiKey));
    }
    return JSON.parse(scrub(JSON.stringify(metrics), opts.openRouterKey, opts.apiKey)) as RunMetrics;
  } finally {
    unsubscribe();
    await manager?.shutdown().catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
}

export function summaryLine(m: RunMetrics): string {
  const comp = m.compactions.map((c) => `${c.trigger}:${c.method}${c.fallback ? `(fb ${c.fallback})` : ""} ${c.tokensBefore}->${c.tokensAfter} ${c.seconds}s`).join(", ");
  return [
    m.task.padEnd(6),
    m.mode.padEnd(7),
    m.solved ? "SOLVED" : "failed",
    `score=${m.score.got}/${m.score.of}`,
    `calls=${m.calls}`,
    `max=${m.maxPromptTokens}`,
    `${m.seconds}s`,
    `compactions=${m.compactions.length}${comp ? ` [${comp}]` : ""}`,
    m.compactionErrors.length ? `cerr=${m.compactionErrors.join(",")}` : "",
    m.openRouter ? `or=${m.openRouter.requests} ${JSON.stringify(m.openRouter.statuses)}` : "",
    m.note ? `(${m.note})` : "",
    m.error ? `[${m.error.slice(0, 160)}]` : "",
  ]
    .filter(Boolean)
    .join(" ");
}

/** The key in `path` (one line), or undefined when there is no such file. Never printed. */
export function readKeyFile(path: string): string | undefined {
  if (!existsSync(path)) return undefined;
  const key = readFileSync(path, "utf8").trim();
  return key.length > 0 ? key : undefined;
}

/**
 * The models of an LM Studio server (its `/api/v0/models`, with the connection's token), `undefined` when the
 * server does not say (not LM Studio, or an older one). A refused token throws: the conditions cannot be checked.
 */
export async function loadedModels(
  url: string,
  fetchFn: typeof fetch = fetch,
  token?: string,
): Promise<{ id?: string; state?: string; loaded_context_length?: number }[] | undefined> {
  let res: Response;
  try {
    res = await fetchFn(`${url.replace(/\/v1\/?$/, "")}/api/v0/models`, {
      signal: AbortSignal.timeout(10_000),
      ...(token ? { headers: { authorization: `Bearer ${token}` } } : {}),
    });
  } catch {
    return undefined;
  }
  if (res.status === 401 || res.status === 403) throw new Error(`the model server refused the model list (${res.status}): set LM_API_TOKEN`);
  if (!res.ok) return undefined;
  try {
    const body = (await res.json()) as { data?: { id?: string; state?: string; loaded_context_length?: number }[] };
    return Array.isArray(body.data) ? body.data : undefined;
  } catch {
    return undefined;
  }
}

/** Other models loaded on the server besides `model` (another client's work shares the machine). */
export async function otherLoaded(url: string, model: string, fetchFn: typeof fetch = fetch, token?: string): Promise<string[]> {
  return ((await loadedModels(url, fetchFn, token)) ?? []).filter((m) => m.state === "loaded" && m.id && m.id !== model).map((m) => m.id!);
}

/** The context `model` is loaded with, `null` when it is not loaded (or not listed), `undefined` when the server does not say. */
export async function loadedContext(url: string, model: string, fetchFn: typeof fetch = fetch, token?: string): Promise<number | null | undefined> {
  const list = await loadedModels(url, fetchFn, token);
  if (!list) return undefined;
  // The server lists its models and this one is not among them: it is not loaded.
  const m = list.find((x) => x.id === model);
  if (!m) return null;
  if (m.state !== "loaded") return null;
  return typeof m.loaded_context_length === "number" ? m.loaded_context_length : undefined;
}

/**
 * Why a case ran under other conditions than asked (the model unloaded or loaded with another context by
 * another client of the server), or null. Such a case is not a result: it is not written, the run stops.
 */
export function brokenConditions(before: number | null | undefined, after: number | null | undefined, ctx: number, error?: string): string | null {
  if (before !== undefined && before !== ctx) return `model loaded with context ${before ?? "none"} before the case, ${ctx} wanted`;
  if (after !== undefined && after !== ctx) return `model loaded with context ${after ?? "none"} after the case, ${ctx} wanted`;
  if (error && /model (?:un|re)loaded/i.test(error)) return `the model was unloaded or reloaded during the case (${error})`;
  return null;
}



/** CLI defaults; also the conditions of rows written before they were recorded. */
const DEFAULTS = { url: "http://127.0.0.1:1234/v1", timeout: "2400", ctx: "32768", threshold: "80" };

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      url: { type: "string", default: DEFAULTS.url },
      model: { type: "string" },
      modes: { type: "string", default: MODES.join(",") },
      tasks: { type: "string" },
      repeat: { type: "string", default: "1" },
      run: { type: "string" },
      threshold: { type: "string", default: DEFAULTS.threshold },
      timeout: { type: "string", default: DEFAULTS.timeout },
      ctx: { type: "string", default: DEFAULTS.ctx },
      "jev-budget": { type: "string", default: "100" },
      "openrouter-key-file": { type: "string", default: process.env.BENCH_OPENROUTER_KEY_FILE || DEFAULT_KEY_FILE },
      out: { type: "string", default: join(import.meta.dir, "results") },
    },
  });
  if (!values.model) throw new Error("--model is required");
  const url = values.url!.replace(/\/+$/, "");
  let modes = values.modes!.split(",") as Mode[];
  for (const m of modes) if (!MODES.includes(m)) throw new Error(`unknown mode ${m}`);
  const timeoutSec = Number(values.timeout);
  const threshold = Number(values.threshold);
  const ctx = Number(values.ctx);
  const budgetLimit = Number(values["jev-budget"]);
  // A cap that is not a number would let every paid request through.
  if (!/^\d+$/.test(values["jev-budget"]!) || !Number.isSafeInteger(budgetLimit)) throw new Error(`--jev-budget ${values["jev-budget"]}: a whole number of requests`);
  if (!Number.isSafeInteger(ctx) || ctx <= 0) throw new Error(`--ctx ${values.ctx}: a positive whole number`);
  const lmToken = LM_API_TOKEN;
  const probe = async <T>(f: () => Promise<T>): Promise<T | Error> => f().catch((err: unknown) => (err instanceof Error ? err : new Error(String(err))));
  const wanted = values.tasks?.split(",");
  const tasks = TASKS.filter((t) => !wanted || wanted.includes(t.id));
  const run = values.run ?? new Date().toISOString().replace(/[:.]/g, "-");
  const safeModel = values.model.replace(/[^\w.-]+/g, "_");
  const transcriptDir = join(values.out!, "transcripts", safeModel, run);
  await mkdir(values.out!, { recursive: true });
  const results = join(values.out!, `${safeModel}.jsonl`);
  const key = (repeat: number, task: string, mode: string) => `${repeat}\u0000${task}\u0000${mode}`;
  const previous = (await readFile(results, "utf8").catch(() => ""))
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as RunMetrics)
    .filter((m) => m.run === run);
  const conditions = { url, ctx, timeoutSec };
  for (const m of previous) {
    const was = { url: m.url, ctx: m.ctx, timeoutSec: m.timeoutSec };
    if (JSON.stringify(was) !== JSON.stringify(conditions) || m.threshold !== threshold) throw new Error(`run ${run} was measured under other conditions: use another --run`);
  }
  const done = new Set(previous.map((m) => key(m.repeat, m.task, m.mode)));

  // The OpenRouter key: read from the file, never printed.
  const keyFile = values["openrouter-key-file"]!.replace(/^~(?=\/)/, homedir());
  const openRouterKey = modes.includes("jev") ? readKeyFile(keyFile) : undefined;
  // Requests already spent in this run: the key checks and every Jev case, also one not recorded (each is
  // logged in the OpenRouter file); cases recorded before that log existed count from their rows.
  const openRouterLog = join(values.out!, `${safeModel}.openrouter.jsonl`);
  // Entries: `charge` (one request, written before it goes out), and from before charges were written, a key
  // check or a case with its `requests`.
  const spent = (await readFile(openRouterLog, "utf8").catch(() => ""))
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as OpenRouterLogEntry)
    .filter((e) => e.run === run);
  const logged = new Set(spent.map((e) => e.case).filter(Boolean));
  const budget: JevBudget = {
    used:
      spent.reduce((n, e) => n + (e.charge ?? e.requests ?? 0), 0) +
      previous.filter((m) => !logged.has(key(m.repeat, m.task, m.mode))).reduce((n, m) => n + (m.openRouter?.requests ?? 0), 0),
    limit: budgetLimit,
  };
  let charging: string | undefined;
  budget.charge = () => appendFileSync(openRouterLog, `${JSON.stringify({ run, charge: 1, ...(charging ? { case: charging } : { keyTest: true }) })}\n`);
  const before = keyCheckBefore(spent);
  const fatalBefore = before.fatal ?? previous.flatMap((m) => Object.keys(m.openRouter?.statuses ?? {})).find((s) => FATAL_STATUSES.includes(s));
  if (fatalBefore) budget.fatal = fatalBefore;
  let jevOff: string | undefined = budget.fatal ? `OpenRouter answered ${budget.fatal} earlier in this run` : before.failed;
  if (modes.includes("jev") && !openRouterKey) jevOff = "no OpenRouter key file";
  if (modes.includes("jev") && openRouterKey && !jevOff && !before.checked && !previous.some((m) => m.mode === "jev")) {
    // One small request first: a key or an account that cannot work is found before the runs.
    const metrics: OpenRouterMetrics = { requests: 0, statuses: {} };
    const keys = new MemoryKeyStore();
    const probe = new OpenRouter(keys, { fetch: meteredFetch(fetch, metrics, budget) });
    await probe.setKey(openRouterKey);
    const err = await probe.test();
    console.log(`OpenRouter key check: ${err ? scrub(`${err.code} ${JSON.stringify(err.params ?? {})} ${err.detail ?? ""}`, openRouterKey, lmToken) : "ok"} ${JSON.stringify(metrics.statuses)}`);
    // The request itself is charged already; this line says how the check went.
    await appendFile(openRouterLog, `${scrub(JSON.stringify({ run, keyTest: err ?? "ok", statuses: metrics.statuses }), openRouterKey, lmToken)}\n`);
    if (err) jevOff = `OpenRouter key check: ${err.code}${err.params?.status !== undefined ? ` ${String(err.params.status)}` : ""}`;
  }
  if (jevOff) {
    console.log(`jev mode skipped: ${jevOff}`);
    modes = modes.filter((m) => m !== "jev");
  }

  const stop = new AbortController();
  const onSignal = () => {
    if (stop.signal.aborted) process.exit(130);
    console.log("stopping after cleanup (signal again to exit now)");
    stop.abort();
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  console.log(`run ${run}: ${values.model} at ${url}, ctx ${ctx}, threshold ${threshold}%: ${tasks.map((t) => t.id).join("/")} x ${modes.join("/")} x ${values.repeat}`);
  for (let repeat = 1; repeat <= Number(values.repeat); repeat++) {
    for (const task of tasks) {
      for (const mode of modes) {
        if (stop.signal.aborted) break;
        if (done.has(key(repeat, task.id, mode))) continue;
        if (mode === "jev" && jevOff) continue;
        const before = await probe(() => loadedContext(url, values.model!, fetch, lmToken));
        const othersBefore = await probe(() => otherLoaded(url, values.model!, fetch, lmToken));
        const early = before instanceof Error ? before.message : othersBefore instanceof Error ? othersBefore.message : brokenConditions(before, ctx, ctx);
        if (early) {
          console.error(`${early}: stopping; resume with --run ${run}`);
          stop.abort();
          // A partial matrix is not a finished benchmark: the shell sees a failure (rows written stay for a resume).
          process.exitCode = 1;
          break;
        }
        charging = key(repeat, task.id, mode);
        const m = await runOne({
          url,
          model: values.model,
          contextWindow: ctx,
          task,
          mode,
          threshold,
          repeat,
          timeoutSec,
          apiKey: LM_API_TOKEN,
          run,
          transcriptDir,
          signal: stop.signal,
          ...(mode === "jev" ? { openRouterKey, budget } : {}),
        });
        // Every Jev case's requests are logged, recorded or not: a resume counts them against the budget.
        if (mode === "jev") {
          // Its requests are charged already; this line says how they went (and covers the case's row on a resume).
          const entry = { run, case: key(repeat, task.id, mode), statuses: m.openRouter?.statuses ?? {}, ...(budget.fatal ? { fatal: budget.fatal } : {}) };
          await appendFile(openRouterLog, `${scrub(JSON.stringify(entry), openRouterKey, lmToken)}\n`);
        }
        if (stop.signal.aborted) break;
        const after = await probe(() => loadedContext(url, values.model!, fetch, lmToken));
        const othersAfter = await probe(() => otherLoaded(url, values.model!, fetch, lmToken));
        const broken =
          after instanceof Error ? after.message : othersAfter instanceof Error ? othersAfter.message : brokenConditions(before as number | null | undefined, after, ctx, m.error);
        if (broken) {
          console.error(`${task.id}/${mode} not recorded: ${broken}; stopping; resume with --run ${run}`);
          stop.abort();
          // A partial matrix is not a finished benchmark: the shell sees a failure (rows written stay for a resume).
          process.exitCode = 1;
          break;
        }
        // The model server down is not a result of the case: stop, and a resume runs it again.
        if (m.error?.startsWith("llm_unreachable")) {
          console.error(scrub(`model server unreachable (${m.error}): stopping; resume with --run ${run}`, openRouterKey, lmToken));
          stop.abort();
          // A partial matrix is not a finished benchmark: the shell sees a failure (rows written stay for a resume).
          process.exitCode = 1;
          break;
        }
        const others = [...new Set([...(othersBefore as string[]), ...(othersAfter as string[])])];
        if (others.length) m.otherModels = others;
        await appendFile(results, `${scrub(JSON.stringify({ ...m, ...conditions }), openRouterKey, lmToken)}\n`);
        console.log(scrub(summaryLine(m), openRouterKey, lmToken));
        if (budget.fatal && !jevOff) {
          jevOff = `OpenRouter answered ${budget.fatal}`;
          console.log(`jev mode off for the rest of the run: ${jevOff}`);
        }
      }
    }
  }
}
