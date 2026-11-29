// Worker side of the `script` sandbox (MCP-050): runs one script in QuickJS (`runInSandbox`) off the
// daemon's thread, so a script that computes for seconds does not hold up other sessions, and a stop
// ends it at once (the daemon terminates the worker). Host functions are calls back to the daemon's
// thread: each is posted as `call` and settles with the daemon's `reply`.
import { runInSandbox, type SandboxLimits, type SandboxOptions } from "./sandbox.ts";
import type { WorkerReply, WorkerRequest } from "./sandbox-host.ts";

declare const self: Worker;

const waiting = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
let seq = 0;
let started = false;

function post(msg: WorkerReply): void {
  self.postMessage(msg);
}

self.onmessage = (event: MessageEvent<WorkerRequest>) => {
  const msg = event.data;
  if (msg.type === "reply") {
    const w = waiting.get(msg.id);
    if (!w) return;
    waiting.delete(msg.id);
    if (msg.error !== undefined) w.reject(new Error(msg.error));
    else w.resolve(msg.value);
    return;
  }
  if (msg.type !== "run" || started) return;
  started = true;
  void run(msg.code, msg.names, msg.limits, msg.options);
};

async function run(code: string, names: string[], limits: SandboxLimits, options: SandboxOptions): Promise<void> {
  const functions = Object.fromEntries(
    names.map((name) => [
      name,
      (args: unknown[]) =>
        new Promise<unknown>((resolve, reject) => {
          const id = ++seq;
          waiting.set(id, { resolve, reject });
          post({ type: "call", id, name, args });
        }),
    ]),
  );
  try {
    post({ type: "done", outcome: await runInSandbox(code, functions, limits, undefined, options) });
  } catch (err) {
    post({ type: "done", outcome: { ok: false, kind: "error", error: err instanceof Error ? err.message : String(err), logs: [], cpuMs: 0 } });
  }
}
