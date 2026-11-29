/// <reference path="../embedded.d.ts" />
// QuickJS-in-WASM sandbox for the `script` tool (from the Code Mode spike CODEMODE-021, branch
// `feat/codemode`; MCP-050 adds the `mcp` namespace and runs it in a Worker, see `sandbox-host.ts`).
//
// Every run gets a fresh WASM instance of QuickJS: its own linear memory, no shared state with
// other runs, and nothing to clean up if a run is killed halfway. The guest sees only the ECMAScript
// built-ins plus the host functions it is given: no `process`, `require`, `fetch`, file system,
// module loader or timers (`setTimeout` does not exist). Host functions are async: each call
// returns a guest promise that settles when the host call ends.
//
// Values cross the boundary only as JSON text built by guest code: the guest serializes its
// arguments, results and log lines itself, and the host reads nothing but string primitives. So
// guest getters and `toJSON` never run outside the CPU budget, and NUL characters survive (JSON
// escapes them). Every VM call that can run guest code is metered by `enter`.
import { readFileSync } from "node:fs";
import baseVariant from "@jitl/quickjs-wasmfile-release-sync";
// The `.wasm` as a file of the build: from sources its path on disk, in the daemon compiled into one
// executable (`bun build --compile`) a file embedded in it. The variant would look next to its own module.
import wasmPath from "@jitl/quickjs-wasmfile-release-sync/wasm" with { type: "file" };
import {
  newQuickJSWASMModuleFromVariant,
  newVariant,
  type QuickJSContext,
  type QuickJSDeferredPromise,
  type QuickJSHandle,
  type QuickJSRuntime,
} from "quickjs-emscripten-core";

const variant = newVariant(baseVariant, {
  wasmBinary: async () => {
    const bytes = readFileSync(wasmPath);
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  },
});

export interface SandboxLimits {
  /** Time the guest may spend executing, in ms. Time spent waiting on host calls does not count. */
  cpuMs: number;
  /** Heap of the guest runtime, in bytes. */
  memoryBytes: number;
  /** Stack of the guest runtime, in bytes (deep recursion fails instead of crashing). */
  stackBytes: number;
  /** Host function calls one run may make; later calls fail without reaching the host. */
  maxCalls: number;
}

export const DEFAULT_SANDBOX_LIMITS: SandboxLimits = {
  cpuMs: 10_000,
  memoryBytes: 64 * 1024 * 1024,
  stackBytes: 512 * 1024,
  maxCalls: 100,
};

/** A host function: gets the guest's arguments (JSON values), returns a JSON value or throws. */
export type HostFunction = (args: unknown[]) => Promise<unknown>;

/** Name of the host function behind the guest's `mcp.<server>.<tool>(args)`: called as `(server, tool, args)`. */
export const MCP_HOST_FUNCTION = "__mcp";

export interface SandboxOptions {
  /**
   * The guest's `mcp` object: server name to its tool names. Each `mcp.<server>.<tool>(args)` calls the
   * host function `MCP_HOST_FUNCTION` (which `functions` must hold) with `(server, tool, args)`; a name
   * not listed throws an error that says how to find tools.
   */
  mcp?: Record<string, string[]>;
}

export type SandboxOutcome =
  | { ok: true; value: unknown; logs: string[]; cpuMs: number }
  | { ok: false; error: string; kind: SandboxFailure; logs: string[]; cpuMs: number };

export type SandboxFailure =
  /** The code does not parse. */
  | "syntax"
  /** The code threw, or its promise was rejected. */
  | "error"
  /** The CPU budget ran out. */
  | "timeout"
  /** The memory or stack limit was hit. */
  | "memory"
  /** The code waits on a promise that can never settle (nothing is pending on the host). */
  | "stalled"
  /** The run was aborted from outside. */
  | "aborted";

/** Lines of `console.log` kept per run, and the cap of each line (cut in the guest, checked by the host). */
const MAX_LOG_LINES = 200;
const MAX_LOG_LINE = 2_000;
/** JSON of a log line: a character escapes to at most 6 (`\u0000`), plus the quotes. */
const MAX_LOG_JSON = MAX_LOG_LINE * 6 + 2;
/** JSON of one call's arguments (file content for `write` included), in UTF-16 code units. */
const MAX_ARGS_JSON = 8 * 1024 * 1024;
/** JSON of the returned value; the caller cuts the result far below this anyway. */
export const MAX_RESULT_JSON = 1024 * 1024;

/**
 * Guest-side helpers, evaluated before the user's code. They keep their own references to
 * `JSON` and `String`, so the code cannot swap them out from under the boundary.
 */
const PRELUDE = `(() => {
  const stringify = JSON.stringify, parse = JSON.parse, Str = String, Err = Error;
  const show = (x) => {
    if (typeof x === "string") return x;
    try { const j = stringify(x); return j === undefined ? Str(x) : j; }
    catch { try { return Str(x); } catch { return "[unprintable]"; } }
  };
  const describe = (e) => {
    try {
      if (e !== null && typeof e === "object" && "message" in e) return Str(e.name || "Error") + ": " + Str(e.message);
      return "Uncaught " + show(e);
    } catch { return "Uncaught error"; }
  };
  return {
    host: (raw) => async (...args) => {
      let payload;
      // Positions left undefined stay absent: JSON would turn them into null.
      const given = {};
      for (let i = 0; i < args.length; i++) if (args[i] !== undefined) given[i] = args[i];
      try { payload = stringify({ n: args.length, a: given }); } catch (e) { throw new Err("Arguments are not JSON: " + describe(e)); }
      const r = parse(await raw(payload));
      if (r.e !== undefined) throw new Err(r.e);
      return r.v;
    },
    log: (raw) => (...args) => {
      raw(stringify(args.map(show).join(" ").slice(0, ${MAX_LOG_LINE})));
    },
    settle: (p) => p.then(
      (v) => {
        if (v === undefined) return '{"u":1}';
        try { return stringify({ v }); } catch (e) { return stringify({ e: "Return value is not JSON: " + describe(e) }); }
      },
      (e) => stringify({ e: describe(e), name: (() => { try { return Str(e && e.name); } catch { return ""; } })() }),
    ),
  };
})()`;

/**
 * Builds the guest's frozen `mcp` object from the JSON list of servers and tools, before the user's code
 * runs. Keys are defined, not assigned (a tool named `__proto__` stays a tool); an unknown server or tool
 * reads as a function that throws a hint (a small model then searches instead of guessing again).
 */
const MCP_SETUP = `(list) => {
  const call = globalThis.${MCP_HOST_FUNCTION};
  delete globalThis.${MCP_HOST_FUNCTION};
  const tree = JSON.parse(list);
  const Err = Error, define = Object.defineProperty, freeze = Object.freeze, has = Object.prototype.hasOwnProperty, blank = () => Object.create(null);
  const quiet = new Set(["then", "toJSON", "toString", "valueOf", "constructor"]);
  const known = (o, key) => has.call(o, key) || typeof key !== "string" || quiet.has(key);
  const missing = (name) => () => { throw new Err("Unknown MCP tool " + name + ": find tools with mcp_search, then mcp_describe"); };
  const toolsOf = (server, o) => new Proxy(o, { get: (t, key) => known(t, key) ? t[key] : missing("mcp." + server + "." + key) });
  const api = blank();
  for (const server of Object.keys(tree)) {
    const tools = blank();
    for (const tool of tree[server]) define(tools, tool, { value: (args) => call(server, tool, args), enumerable: true });
    define(api, server, { value: toolsOf(server, freeze(tools)), enumerable: true });
  }
  define(globalThis, "mcp", { value: new Proxy(freeze(api), { get: (t, key) => known(t, key) ? t[key] : toolsOf(key, freeze(blank())) }), enumerable: true });
}`;

class SandboxFail extends Error {
  constructor(
    readonly kind: SandboxFailure,
    message: string,
  ) {
    super(message);
  }
}

/** Strips a Markdown code fence and trailing semicolons that models add around the code. */
export function normalizeCode(code: string): string {
  let text = code.trim();
  const fence = /^```[\w-]*\s*\n([\s\S]*?)\n?```$/.exec(text);
  if (fence) text = fence[1]!.trim();
  return text.replace(/;+\s*$/, "");
}

/**
 * Runs `code` in a fresh QuickJS instance. `code` is either an expression (an async function
 * expression such as `async () => { ... }` is called), or a function body with `await` and
 * `return`. The outcome carries the returned value (JSON), or the failure.
 */
export async function runInSandbox(
  code: string,
  functions: Record<string, HostFunction>,
  limits: SandboxLimits = DEFAULT_SANDBOX_LIMITS,
  signal?: AbortSignal,
  options: SandboxOptions = {},
): Promise<SandboxOutcome> {
  const logs: string[] = [];
  let used = 0;
  let sliceStart: number | null = null;
  const cpuMs = () => used + (sliceStart === null ? 0 : performance.now() - sliceStart);
  const aborted = (): SandboxOutcome => ({ ok: false, kind: "aborted", error: "Script aborted", logs, cpuMs: cpuMs() });

  if (signal?.aborted) return aborted();
  const module = await newQuickJSWASMModuleFromVariant(variant);
  // The stop may have come while the instance was loading.
  if (signal?.aborted) return aborted();

  const rt: QuickJSRuntime = module.newRuntime();
  rt.setMemoryLimit(limits.memoryBytes);
  rt.setMaxStackSize(limits.stackBytes);
  let timedOut = false;
  rt.setInterruptHandler(() => {
    if (sliceStart !== null && cpuMs() > limits.cpuMs) timedOut = true;
    return timedOut;
  });
  const vm: QuickJSContext = rt.newContext();

  let dead = false;
  let failure: SandboxFail | null = null;
  let wake: () => void = () => {};
  const fail = (err: SandboxFail) => {
    if (!failure) failure = err;
    wake();
  };
  const onAbort = () => fail(new SandboxFail("aborted", "Script aborted"));
  signal?.addEventListener("abort", onAbort, { once: true });

  /** Runs VM work that may execute guest code, and accounts its CPU time. */
  const enter = <T>(fn: () => T): T => {
    sliceStart = performance.now();
    try {
      return fn();
    } finally {
      used += performance.now() - sliceStart;
      sliceStart = null;
    }
  };
  const failFrom = (handle: QuickJSHandle) => {
    const err = guestError(vm, handle, timedOut, enter);
    handle.dispose();
    fail(err);
  };
  const pump = () => {
    if (dead || failure) return;
    const res = enter(() => rt.executePendingJobs());
    if (res.error) failFrom(res.error);
    wake();
  };
  /**
   * Reads a string primitive of at most `max` code units; anything else (the guest replaced a
   * helper) reads as null. The length of a primitive string is read without running guest code,
   * so limits hold even when the guest patched the helpers that cut its strings.
   */
  const readString = (h: QuickJSHandle, max = Infinity): string | null => {
    if (vm.typeof(h) !== "string") return null;
    if (max !== Infinity) {
      const len = vm.getProp(h, "length");
      const n = vm.typeof(len) === "number" ? vm.getNumber(len) : Infinity;
      len.dispose();
      if (n > max) return null;
    }
    return vm.getString(h);
  };

  const pending = new Set<QuickJSDeferredPromise>();
  let calls = 0;
  const finish = (outcome: SandboxOutcome): SandboxOutcome => {
    dead = true;
    signal?.removeEventListener("abort", onAbort);
    // The instance is dropped either way; freeing it early only returns memory sooner. A run cut
    // short can leave guest objects behind, which QuickJS reports by aborting the instance.
    try {
      for (const d of pending) if (d.alive) d.dispose();
      vm.dispose();
      rt.dispose();
    } catch {
      // Ignored: the instance is not used again.
    }
    return outcome;
  };
  const failed = (err: SandboxFail): SandboxOutcome =>
    finish({ ok: false, kind: err.kind, error: err.message, logs, cpuMs: cpuMs() });

  try {
    const helpers = vm.unwrapResult(enter(() => vm.evalCode(PRELUDE, "prelude.js")));
    const host = vm.getProp(helpers, "host");
    const log = vm.getProp(helpers, "log");
    const settle = vm.getProp(helpers, "settle");
    helpers.dispose();

    for (const [name, impl] of Object.entries(functions)) {
      const raw = vm.newFunction(name, (payloadHandle) => {
        const deferred = vm.newPromise();
        pending.add(deferred);
        calls++;
        // Checked before the arguments are copied out, so a large batch costs the host nothing.
        const over = calls > limits.maxCalls;
        const payload = over ? null : readString(payloadHandle, MAX_ARGS_JSON);
        // The host call starts at once (MCP-050): its work (and a permission card) goes on while the guest
        // keeps computing, as a call of a real async function would.
        let started: Promise<unknown>;
        try {
          if (over) throw new Error(`Too many tool calls: a script may make at most ${limits.maxCalls}`);
          if (payload === null) throw new Error(`Arguments are too large (over ${MAX_ARGS_JSON} characters of JSON)`);
          const { n, a } = JSON.parse(payload) as { n: number; a: Record<string, unknown> };
          const args: unknown[] = new Array(Math.min(n, 16)).fill(undefined);
          for (const [i, v] of Object.entries(a)) if (Number(i) < args.length) args[Number(i)] = v;
          started = Promise.resolve(impl(args));
        } catch (err) {
          started = Promise.reject(err);
        }
        void started
          .then(
            (value) => ({ v: value }),
            (err: unknown) => ({ e: err instanceof Error ? err.message : String(err) }),
          )
          .then((reply) => {
            if (dead || failure) return;
            const h = vm.newString(JSON.stringify(reply));
            deferred.resolve(h);
            h.dispose();
          })
          .finally(() => {
            pending.delete(deferred);
            if (!dead && deferred.alive) deferred.dispose();
            pump();
          });
        return deferred.handle;
      });
      const wrapped = vm.unwrapResult(enter(() => vm.callFunction(host, vm.undefined, raw)));
      raw.dispose();
      vm.setProp(vm.global, name, wrapped);
      wrapped.dispose();
    }

    const rawLog = vm.newFunction("log", (lineHandle) => {
      if (logs.length >= MAX_LOG_LINES) return;
      const json = readString(lineHandle, MAX_LOG_JSON);
      const line: unknown = json === null ? null : JSON.parse(json);
      logs.push(typeof line === "string" ? line.slice(0, MAX_LOG_LINE) : "[log line dropped: too long or not text]");
    });
    const logFn = vm.unwrapResult(enter(() => vm.callFunction(log, vm.undefined, rawLog)));
    rawLog.dispose();
    const consoleObj = vm.newObject();
    for (const key of ["log", "info", "warn", "error", "debug"]) vm.setProp(consoleObj, key, logFn);
    vm.setProp(vm.global, "console", consoleObj);
    consoleObj.dispose();
    logFn.dispose();
    host.dispose();
    log.dispose();

    if (options.mcp) {
      const setup = enter(() => vm.evalCode(`(${MCP_SETUP})(${JSON.stringify(JSON.stringify(options.mcp))})`, "mcp.js"));
      if (setup.error) {
        failFrom(setup.error);
        settle.dispose();
        return failed(failure!);
      }
      setup.value.dispose();
    }

    const started = start(vm, normalizeCode(code), enter, () => timedOut);
    if (started instanceof SandboxFail) {
      settle.dispose();
      return failed(started);
    }
    const settled = enter(() => vm.callFunction(settle, vm.undefined, started));
    settle.dispose();
    started.dispose();
    if (settled.error) {
      failFrom(settled.error);
      return failed(failure!);
    }
    const promise = settled.value;
    pump();
    for (;;) {
      if (failure) {
        promise.dispose();
        return failed(failure);
      }
      if (timedOut) {
        promise.dispose();
        return failed(new SandboxFail("timeout", TIMEOUT));
      }
      const state = vm.getPromiseState(promise);
      if (state.type === "fulfilled") {
        const isString = vm.typeof(state.value) === "string";
        const text = readString(state.value, MAX_RESULT_JSON);
        state.value.dispose();
        promise.dispose();
        if (text === null) {
          return failed(
            new SandboxFail("error", isString ? `Return value is too large (over ${MAX_RESULT_JSON} characters of JSON): return less` : "Script result could not be read"),
          );
        }
        const result = JSON.parse(text) as { v?: unknown; u?: 1; e?: string; name?: string };
        if (result.e !== undefined) return failed(classify(result.e, result.name ?? ""));
        return finish({ ok: true, value: result.v, logs, cpuMs: cpuMs() });
      }
      if (state.type === "rejected") {
        // Only the engine rejects here (memory, interrupt): the helper turns guest errors into text.
        const err = guestError(vm, state.error, timedOut, enter);
        state.error.dispose();
        promise.dispose();
        return failed(err);
      }
      if (pending.size === 0 && !rt.hasPendingJob()) {
        promise.dispose();
        return failed(new SandboxFail("stalled", "Script never finished: it awaits a promise that never settles"));
      }
      await new Promise<void>((resolve) => (wake = resolve));
    }
  } catch (err) {
    if (timedOut) return failed(new SandboxFail("timeout", TIMEOUT));
    if (err instanceof SandboxFail) return failed(err);
    return failed(new SandboxFail("error", err instanceof Error ? err.message : String(err)));
  }
}

const TIMEOUT = "Script ran out of CPU time and was stopped";

/**
 * Evaluates the code and returns the guest promise of its result: an expression (an async
 * function expression is called) or, when it does not parse as one, the body of an async
 * function. Errors thrown by the code become rejections that `settle` describes.
 */
function start(
  vm: QuickJSContext,
  code: string,
  enter: <T>(fn: () => T) => T,
  isTimedOut: () => boolean,
): QuickJSHandle | SandboxFail {
  const asExpression = `(async () => { const __value = (${code}\n); return typeof __value === "function" ? await __value() : await __value; })()`;
  let res = enter(() => vm.evalCode(asExpression, "script.js"));
  if (res.error && isSyntaxError(vm, res.error)) {
    res.error.dispose();
    res = enter(() => vm.evalCode(`(async () => {\n${code}\n})()`, "script.js"));
  }
  if (res.error) {
    const fail = guestError(vm, res.error, isTimedOut(), enter);
    res.error.dispose();
    return fail;
  }
  return res.value;
}

/** Errors of `evalCode` come from the parser, not from guest code: reading them runs nothing. */
function isSyntaxError(vm: QuickJSContext, handle: QuickJSHandle): boolean {
  if (vm.typeof(handle) !== "object") return false;
  const name = vm.getProp(handle, "name");
  const text = vm.typeof(name) === "string" ? vm.getString(name) : "";
  name.dispose();
  return text === "SyntaxError";
}

/** Failure from an engine error (parser, memory, stack, interrupt). Read under the CPU budget. */
function guestError(vm: QuickJSContext, handle: QuickJSHandle, timedOut: boolean, enter: <T>(fn: () => T) => T): SandboxFail {
  if (timedOut) return new SandboxFail("timeout", TIMEOUT);
  let err: unknown;
  try {
    err = enter(() => vm.dump(handle));
  } catch {
    err = null;
  }
  if (err && typeof err === "object" && "message" in err) {
    const e = err as { name?: unknown; message?: unknown };
    return classify(`${String(e.name ?? "Error")}: ${String(e.message ?? "")}`, String(e.name ?? ""));
  }
  // QuickJS throws `null` when an allocation fails while building the error itself.
  if (err === null || err === undefined) return new SandboxFail("memory", "Script ran out of memory");
  return new SandboxFail("error", `Uncaught ${typeof err === "string" ? err : JSON.stringify(err)}`);
}

function classify(text: string, name: string): SandboxFail {
  if (name === "SyntaxError") return new SandboxFail("syntax", text);
  if (/out of memory/i.test(text)) return new SandboxFail("memory", "Script ran out of memory");
  if (name === "InternalError" && /stack overflow/i.test(text)) return new SandboxFail("memory", "Script overflowed the stack");
  if (name === "InternalError" && /interrupted/i.test(text)) return new SandboxFail("timeout", TIMEOUT);
  return new SandboxFail("error", text);
}
