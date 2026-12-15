import { spawnSync } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import type { AgentTool } from "@mariozechner/pi-agent-core";
import { Type } from "typebox";
import { platform } from "../platform/index.ts";
import { MAX_OUTPUT_BYTES, formatBytes, tailUtf8, textResult, type ToolOptions } from "./common.ts";

export const DEFAULT_TIMEOUT_SECONDS = 120;
/** Timers overflow above 2^31-1 ms (about 24.8 days); one day is plenty for a command. */
export const MAX_TIMEOUT_SECONDS = 24 * 60 * 60;
const EXIT_GRACE_MS = 200;

const parameters = Type.Object({
  command: Type.String({ description: "Shell command" }),
  timeout: Type.Optional(Type.Number({ exclusiveMinimum: 0, maximum: MAX_TIMEOUT_SECONDS, description: "Seconds, default 120" })),
});

export interface BashDetails {
  exitCode: number | null;
  /** Total bytes of combined stdout and stderr, before truncation. */
  totalBytes: number;
  truncated: boolean;
}

/**
 * Keeps only the tail of the combined output, at least `limit` bytes of decoded text,
 * counting every raw byte seen. Each pipe has its own decoder, so a character split across
 * chunks of one stream is not broken by a chunk of the other stream arriving in between.
 */
class TailBuffer {
  private parts: string[] = [];
  private kept = 0;
  total = 0;
  /** Set by `text()` when the output did not fit. */
  truncated = false;

  constructor(private readonly limit: number) {}

  stream(): { write(chunk: Buffer): void; end(): void } {
    const decoder = new StringDecoder("utf8");
    return {
      write: (chunk) => {
        this.total += chunk.length;
        this.add(decoder.write(chunk));
      },
      end: () => this.add(decoder.end()),
    };
  }

  private add(part: string): void {
    if (part.length === 0) return;
    this.parts.push(part);
    this.kept += Buffer.byteLength(part, "utf8");
    while (this.kept - Buffer.byteLength(this.parts[0]!, "utf8") >= this.limit) {
      this.kept -= Buffer.byteLength(this.parts.shift()!, "utf8");
    }
  }

  text(): string {
    // The budget applies to the decoded text: invalid bytes grow into 3-byte replacement
    // characters, so a raw byte count would let the result exceed it.
    const decoded = this.parts.join("");
    if (this.total <= this.limit && this.kept <= this.limit) return decoded;
    this.truncated = true;
    const tail = tailUtf8(decoded, this.limit);
    const shown = Buffer.byteLength(tail, "utf8");
    return `[output truncated: showing last ${formatBytes(shown)} of ${formatBytes(this.total)}]\n${tail}`;
  }
}

/** Pids of all live descendants of `root`, in any process group. */
export function descendants(root: number): number[] {
  const ps = spawnSync("/bin/ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8" });
  if (ps.status !== 0) return [];
  const children = new Map<number, number[]>();
  for (const row of ps.stdout.split("\n")) {
    const [pid, ppid] = row.trim().split(/\s+/).map(Number);
    if (!pid || ppid === undefined) continue;
    children.set(ppid, [...(children.get(ppid) ?? []), pid]);
  }
  const found: number[] = [];
  const queue = [root];
  while (queue.length > 0) {
    for (const child of children.get(queue.shift()!) ?? []) {
      found.push(child);
      queue.push(child);
    }
  }
  return found;
}

export function kill(pid: number, signal: NodeJS.Signals = "SIGKILL"): void {
  try {
    process.kill(pid, signal);
  } catch {
    // Already gone.
  }
}

/**
 * Kill the shell with everything it started. The process group catches children and
 * orphaned grandchildren; the descendant walk catches those that moved to their own
 * group (job control, setsid) while their parent is alive.
 */
export function killTree(pid: number | undefined): void {
  if (pid === undefined) return;
  const tree = descendants(pid);
  // Negative pid: the whole process group.
  kill(-pid);
  for (const child of tree) {
    kill(-child);
    kill(child);
  }
}

export function createBashTool(opts: ToolOptions): AgentTool<typeof parameters, BashDetails> {
  return {
    name: "bash",
    label: "Bash",
    description: opts.fullPaths
      ? "Run a shell command in the user's home folder; name files by full paths. Output is cut to the last 30 KB. Default timeout 120 s."
      : "Run a shell command in the project folder. Output is cut to the last 30 KB. Default timeout 120 s.",
    parameters,
    // One command at a time: pi saves a parallel batch only when all of it ends, so a command that
    // changed files could be missing from the saved transcript while another one still runs.
    executionMode: "sequential",
    execute(_id, { command, timeout }, signal) {
      const seconds = timeout ?? DEFAULT_TIMEOUT_SECONDS;
      if (!(seconds > 0 && seconds <= MAX_TIMEOUT_SECONDS)) {
        return Promise.reject(new Error(`timeout must be between 0 and ${MAX_TIMEOUT_SECONDS} seconds`));
      }
      return new Promise((resolvePromise, reject) => {
        if (signal?.aborted) {
          reject(new Error("Command aborted"));
          return;
        }

        // A chat (POLISH-222): `~` is the home folder the permission check expanded it to.
        let started: ReturnType<typeof platform.startShell>;
        try {
          started = platform.startShell(command, { cwd: opts.cwd, ...(opts.fullPaths ? { env: { ...process.env, HOME: opts.cwd } } : {}) });
        } catch (err) {
          reject(err);
          return;
        }
        const { child, job } = started;
        const output = new TailBuffer(MAX_OUTPUT_BYTES);
        const stdout = output.stream();
        const stderr = output.stream();
        child.stdout!.on("data", (chunk: Buffer) => stdout.write(chunk));
        child.stderr!.on("data", (chunk: Buffer) => stderr.write(chunk));

        let stopReason: "timeout" | "abort" | null = null;
        const stop = (reason: "timeout" | "abort") => {
          if (stopReason) return;
          stopReason = reason;
          if (job) job.kill();
          else killTree(child.pid);
        };
        const timer = setTimeout(() => stop("timeout"), seconds * 1000);
        const onAbort = () => stop("abort");
        signal?.addEventListener("abort", onAbort, { once: true });

        const cleanup = () => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
        };

        child.on("error", (err) => {
          cleanup();
          job?.close();
          reject(new Error(`Failed to start command: ${err.message}`));
        });

        let finished = false;
        const finish = (code: number | null) => {
          if (finished) return;
          finished = true;
          cleanup();
          // What the command left running (`server &`) goes on until the session ends or is stopped.
          if (job) {
            if (!stopReason && opts.keepJob && job.alive()) opts.keepJob(job);
            else job.close();
          }
          stdout.end();
          stderr.end();
          const text = output.text();
          const body = text.length > 0 ? text : "(no output)";
          const details: BashDetails = {
            exitCode: code,
            totalBytes: output.total,
            truncated: output.truncated,
          };
          if (stopReason === "timeout") {
            reject(new Error(`${body}\n\nCommand timed out after ${seconds} s and was killed`));
          } else if (stopReason === "abort") {
            reject(new Error(`${body}\n\nCommand aborted`));
          } else if (code !== 0) {
            reject(new Error(`${body}\n\nCommand exited with code ${code}`));
          } else {
            resolvePromise(textResult(body, details));
          }
        };

        child.on("close", (code) => finish(code));
        // A background child (`server &`) can hold the pipes open after the shell exits.
        // Do not wait for it: give the pipes a moment to drain, then return.
        child.on("exit", (code) => {
          // The shell finished in time: a background job draining the pipes is not a timeout.
          clearTimeout(timer);
          setTimeout(() => {
            if (finished) return;
            child.stdout!.destroy();
            child.stderr!.destroy();
            finish(code);
          }, EXIT_GRACE_MS);
        });
      });
    },
  };
}
