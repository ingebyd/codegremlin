// Daemon side of the `script` sandbox (MCP-050): each run gets its own Worker (`sandbox-worker.ts`) with a
// fresh QuickJS instance. The script's host functions run here, on the daemon's thread, where the tools,
// the permission gate and the file locks are; the worker only computes. A stop terminates the worker, so
// even a script in the middle of a CPU-bound loop ends at once (the CPU budget is the worker's own guard).
import { isCompiled } from "../compiled.ts";
import { DEFAULT_SANDBOX_LIMITS, type HostFunction, type SandboxLimits, type SandboxOptions, type SandboxOutcome } from "./sandbox.ts";

/** Daemon to worker. */
export type WorkerRequest =
  | { type: "run"; code: string; names: string[]; limits: SandboxLimits; options: SandboxOptions }
  | { type: "reply"; id: number; value?: unknown; error?: string };

/** Worker to daemon. */
export type WorkerReply = { type: "call"; id: number; name: string; args: unknown[] } | { type: "done"; outcome: SandboxOutcome };

/**
 * The worker's entry. Run from sources it sits next to this file. In the daemon compiled into one
 * executable (`bun build --compile`, scripts/compile.ts) every module is bundled into the entry, so
 * `import.meta.url` is the executable's, and the worker is a second entry point of the build, found by
 * its path relative to `src/`.
 */
const WORKER_URL: string | URL = isCompiled(import.meta.url)
  ? "./tools/sandbox-worker.ts"
  : new URL("./sandbox-worker.ts", import.meta.url);

/**
 * Runs `code` like `runInSandbox`, in a Worker of its own. Host functions are called here; their results
 * go back to the guest. An abort ends the run at once with `aborted` (calls still running are the caller's
 * to stop: they get the same signal); the worker going away by itself ends it with `error`.
 */
export function runInWorker(
  code: string,
  functions: Record<string, HostFunction>,
  limits: SandboxLimits = DEFAULT_SANDBOX_LIMITS,
  signal?: AbortSignal,
  options: SandboxOptions = {},
): Promise<SandboxOutcome> {
  if (signal?.aborted) return Promise.resolve({ ok: false, kind: "aborted", error: "Script aborted", logs: [], cpuMs: 0 });
  return new Promise<SandboxOutcome>((resolve) => {
    const worker = new Worker(WORKER_URL);
    let done = false;
    const finish = (outcome: SandboxOutcome) => {
      if (done) return;
      done = true;
      signal?.removeEventListener("abort", onAbort);
      worker.terminate();
      resolve(outcome);
    };
    const onAbort = () => finish({ ok: false, kind: "aborted", error: "Script aborted", logs: [], cpuMs: 0 });
    signal?.addEventListener("abort", onAbort, { once: true });
    worker.onmessage = (event: MessageEvent<WorkerReply>) => {
      const msg = event.data;
      if (msg.type === "done") {
        finish(msg.outcome);
        return;
      }
      if (msg.type !== "call") return;
      const fn = functions[msg.name];
      const reply = (r: { value?: unknown; error?: string }) => {
        if (!done) worker.postMessage({ type: "reply", id: msg.id, ...r } satisfies WorkerRequest);
      };
      if (!fn) {
        reply({ error: `No host function ${msg.name}` });
        return;
      }
      // Errors go back as text: the guest sees them as the call's error.
      fn(msg.args).then(
        (value) => reply({ value }),
        (err: unknown) => reply({ error: err instanceof Error ? err.message : String(err) }),
      );
    };
    worker.onerror = (event: ErrorEvent) => {
      event.preventDefault?.();
      finish({ ok: false, kind: "error", error: `Script sandbox failed: ${event.message || "worker error"}`, logs: [], cpuMs: 0 });
    };
    worker.addEventListener("close", () => finish({ ok: false, kind: "error", error: "Script sandbox stopped unexpectedly", logs: [], cpuMs: 0 }));
    worker.postMessage({ type: "run", code, names: Object.keys(functions), limits, options } satisfies WorkerRequest);
  });
}
