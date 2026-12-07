// Who answers on a port, by its answer and never by the port number (IMG-201): ComfyUI Desktop and oMLX both default
// to 8000. Checked against the servers' source (2026-12-07):
// - ComfyUI (Comfy-Org/ComfyUI `server.py`): `GET /system_stats` answers `{ system: { os, ram_total, ram_free,
//   comfyui_version, python_version, pytorch_version, embedded_python, argv, ... }, devices: [...] }`; every route is
//   under `/api` too. `GET /object_info/CheckpointLoaderSimple` gives the node's inputs: the checkpoint list is
//   `input.required.ckpt_name[0]` (a list), or `ckpt_name[1].options` in the newer node API (`["COMBO", { options }]`).
//   The same for `UNETLoader.unet_name`, `CLIPLoader.clip_name` and `type`, `VAELoader.vae_name` (IMG-209); a node the
//   ComfyUI does not have answers `{}`.
//   `POST /free` with `{ unload_models, free_memory }` answers a bare 200 and frees on the queue's next turn.
// - ComfyUI Desktop (Comfy-Org/desktop): default port 8000, set by the user in `<basePath>/user/default/
//   comfy.settings.json` (`Comfy.Server.LaunchArgs.port`), `basePath` in `~/Library/Application Support/ComfyUI/
//   config.json`; when the port is busy it takes the next free one up to +1000, so the port its Python server got is read
//   from that process's command line (`--port N`).
// - Draw Things (drawthingsai/draw-things-community `HTTPAPIServer.swift`): `GET /` and `GET /sdapi/v1/options` answer
//   the app's settings as JSON with keys AUTOMATIC1111 has not (`seed_mode`, `guidance_scale`, ...); A1111's `GET /` is
//   HTML. Its HTTP API is turned on by the user (Settings, API Server), port 7860 by default.
// - oMLX has no `/system_stats` (404 `{ detail }`), so it is never taken for ComfyUI.
import { execFile, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type ImageServerKind = "comfyui" | "drawthings";

export const COMFYUI_DEFAULT_PORT = 8188;
export const COMFYUI_DESKTOP_DEFAULT_PORT = 8000;
export const DRAW_THINGS_DEFAULT_PORT = 7860;
/** Ports a server started by someone else is looked for on: ComfyUI's, ComfyUI Desktop's, Draw Things'. */
export const IMAGE_PORTS: readonly number[] = [COMFYUI_DESKTOP_DEFAULT_PORT, COMFYUI_DEFAULT_PORT, DRAW_THINGS_DEFAULT_PORT];

/** What answers on a port: an image server, another program (`other`), or nothing (`silent`). */
export type ServerIdentity = { kind: "comfyui"; version?: string; devices?: string[] } | { kind: "drawthings"; model?: string } | { kind: "other" } | { kind: "silent" };

export interface ProbeOptions {
  /** Per request. Default 1500 ms. */
  timeoutMs?: number;
}

const record = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;

export const rootOf = (host: string, port: number) => `http://${host.includes(":") ? `[${host}]` : host}:${port}`;

async function get(url: string, timeoutMs: number): Promise<Response | null> {
  try {
    return await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
  } catch {
    return null;
  }
}

async function jsonOf(res: Response): Promise<unknown> {
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    return undefined;
  }
  return await res.json().catch(() => undefined);
}

/** ComfyUI's `GET /system_stats`: a `system` object with its Python and ComfyUI keys and a `devices` list. */
export function isComfyuiStats(body: unknown): boolean {
  const b = record(body);
  const sys = record(b?.system);
  if (!b || !sys || !Array.isArray(b.devices)) return false;
  return typeof sys.python_version === "string" && typeof sys.os === "string" && ("comfyui_version" in sys || "embedded_python" in sys);
}

/** Draw Things' `GET /sdapi/v1/options` (and `GET /`): its settings, with keys AUTOMATIC1111 has not. */
export function isDrawThingsOptions(body: unknown): boolean {
  const b = record(body);
  return !!b && "seed_mode" in b && ("guidance_scale" in b || "model" in b) && !("sd_model_checkpoint" in b);
}

/**
 * Who answers at `http://<host>:<port>`: ComfyUI by `GET /system_stats`, Draw Things by `GET /sdapi/v1/options`. Any
 * other answer (oMLX, an AUTOMATIC1111, a web server) is `other`; no connection at all is `silent`.
 */
export async function identifyServer(host: string, port: number, opts: ProbeOptions = {}): Promise<ServerIdentity> {
  const timeoutMs = opts.timeoutMs ?? 1500;
  const root = rootOf(host, port);
  const stats = await get(`${root}/system_stats`, timeoutMs);
  if (!stats) return { kind: "silent" };
  const body = await jsonOf(stats);
  if (isComfyuiStats(body)) {
    const sys = record(record(body)!.system)!;
    const devices = (record(body)!.devices as unknown[]).map((d) => record(d)?.name).filter((n): n is string => typeof n === "string");
    return { kind: "comfyui", ...(typeof sys.comfyui_version === "string" ? { version: sys.comfyui_version } : {}), ...(devices.length > 0 ? { devices } : {}) };
  }
  const options = await get(`${root}/sdapi/v1/options`, timeoutMs);
  const dt = options ? await jsonOf(options) : undefined;
  if (isDrawThingsOptions(dt)) {
    const model = record(dt)!.model;
    return { kind: "drawthings", ...(typeof model === "string" && model.length > 0 ? { model } : {}) };
  }
  return { kind: "other" };
}

/** A failed call to an image server: the HTTP status (or null: no answer) and what it said. */
export class ImageServerHttpError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
  ) {
    super(message);
  }
}

/** The names in an input spec of `object_info`: `[[...names], opts]` or `["COMBO", { options: [...] }]`. */
export function comboOptions(spec: unknown): string[] {
  if (!Array.isArray(spec)) return [];
  const [first, second] = spec as unknown[];
  const list = Array.isArray(first) ? first : first === "COMBO" ? record(second)?.options : undefined;
  return Array.isArray(list) ? list.filter((x): x is string => typeof x === "string") : [];
}

/**
 * The inputs of ComfyUI node `node` (`GET /object_info/<node>`): `required` and `optional` together. Undefined when this
 * ComfyUI has no such node (it answers `{}`); an answer that cannot be read throws.
 */
export async function comfyuiNodeInputs(url: string, node: string, timeoutMs = 10_000, signal?: AbortSignal): Promise<Record<string, unknown> | undefined> {
  const base = url.replace(/\/+$/, "");
  let res: Response;
  try {
    const limit = AbortSignal.timeout(timeoutMs);
    res = await fetch(`${base}/object_info/${node}`, { redirect: "error", signal: signal ? AbortSignal.any([signal, limit]) : limit });
  } catch (err) {
    throw new ImageServerHttpError(`ComfyUI at ${base} does not answer: ${err instanceof Error ? err.message : String(err)}`, null);
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new ImageServerHttpError(`ComfyUI at ${base} answered ${res.status} to object_info`, res.status);
  }
  // A body that breaks off, runs out of time or is not JSON is an error, not a ComfyUI without the node (REL-210).
  let parsed: unknown;
  try {
    parsed = await res.json();
  } catch (err) {
    throw new ImageServerHttpError(`ComfyUI at ${base} gave an unreadable answer to object_info/${node}: ${err instanceof Error ? err.message : String(err)}`, res.status);
  }
  const body = record(parsed);
  const input = record(record(body?.[node])?.input);
  const required = record(input?.required);
  if (!required) return undefined;
  return { ...record(input?.optional), ...required };
}

/** ComfyUI's checkpoints (`GET /object_info/CheckpointLoaderSimple`), file names as the server lists them. */
export async function comfyuiCheckpoints(url: string, timeoutMs = 10_000, signal?: AbortSignal): Promise<string[]> {
  const inputs = await comfyuiNodeInputs(url, "CheckpointLoaderSimple", timeoutMs, signal);
  if (!inputs) throw new ImageServerHttpError(`ComfyUI at ${url.replace(/\/+$/, "")} has no CheckpointLoaderSimple node`, 200);
  return comboOptions(inputs.ckpt_name);
}

/**
 * The parts of split models as ComfyUI lists them (IMG-209): `UNETLoader.unet_name` (models/diffusion_models),
 * `CLIPLoader.clip_name` (models/text_encoders) and its `type` choices, `VAELoader.vae_name` (models/vae). A node this
 * ComfyUI lacks gives an empty list.
 */
export interface ComfyuiParts {
  diffusionModels: string[];
  textEncoders: string[];
  clipTypes: string[];
  vaes: string[];
}

/** ComfyUI's diffusion models (`GET /object_info/UNETLoader`); empty when it has no such node. */
export async function comfyuiDiffusionModels(url: string, timeoutMs = 10_000, signal?: AbortSignal): Promise<string[]> {
  return comboOptions((await comfyuiNodeInputs(url, "UNETLoader", timeoutMs, signal))?.unet_name);
}

/** ComfyUI's text encoders, `CLIPLoader` types and VAEs (`GET /object_info/CLIPLoader`, `/object_info/VAELoader`). */
export async function comfyuiTextEncodersAndVaes(url: string, timeoutMs = 10_000, signal?: AbortSignal): Promise<Omit<ComfyuiParts, "diffusionModels">> {
  const [clip, vae] = await Promise.all([comfyuiNodeInputs(url, "CLIPLoader", timeoutMs, signal), comfyuiNodeInputs(url, "VAELoader", timeoutMs, signal)]);
  return { textEncoders: comboOptions(clip?.clip_name), clipTypes: comboOptions(clip?.type), vaes: comboOptions(vae?.vae_name) };
}

/** Frees ComfyUI's memory (`POST /free`): unloads the models and empties the cache, on the queue's next turn. */
export async function comfyuiFree(url: string, what: { unloadModels?: boolean; freeMemory?: boolean } = {}, timeoutMs = 10_000): Promise<void> {
  const base = url.replace(/\/+$/, "");
  let res: Response;
  try {
    res = await fetch(`${base}/free`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ unload_models: what.unloadModels ?? true, free_memory: what.freeMemory ?? true }),
      // A redirect is never followed: the POST would go to another server, and its 200 would say nothing (REL-205).
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw new ImageServerHttpError(`ComfyUI at ${base} does not answer: ${err instanceof Error ? err.message : String(err)}`, null);
  }
  await res.body?.cancel().catch(() => {});
  if (!res.ok) throw new ImageServerHttpError(`ComfyUI at ${base} answered ${res.status} to free`, res.status);
}

const readJson = (path: string): Record<string, unknown> | undefined => {
  try {
    return record(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    return undefined;
  }
};

/**
 * The port set in ComfyUI Desktop's settings, undefined when none is set: since its launcher (Comfy Desktop 1.2) the
 * `--port` in the `launchArgs` of the installation launched last (`~/Library/Application Support/Comfy Desktop/
 * installations.json`); before it `Comfy.Server.LaunchArgs.port`.
 */
export function comfyuiDesktopPort(home = homedir()): number | undefined {
  const raw = (() => {
    try {
      return JSON.parse(readFileSync(join(home, "Library", "Application Support", "Comfy Desktop", "installations.json"), "utf8")) as unknown;
    } catch {
      return undefined;
    }
  })();
  if (Array.isArray(raw)) {
    const last = raw
      .map(record)
      .filter((i): i is Record<string, unknown> => !!i)
      .sort((a, b) => (Number(b.lastLaunchedAt) || 0) - (Number(a.lastLaunchedAt) || 0))[0];
    if (last) return typeof last.launchArgs === "string" ? portArg(last.launchArgs) : undefined;
  }
  const basePath = readJson(join(home, "Library", "Application Support", "ComfyUI", "config.json"))?.basePath;
  if (typeof basePath !== "string" || basePath.length === 0) return undefined;
  const settings = readJson(join(basePath, "user", "default", "comfy.settings.json"));
  const port = Number(record(settings?.["Comfy.Server.LaunchArgs"])?.port);
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : undefined;
}

/** The `--port N` (or `--port=N`) of a command line, undefined without one. */
export function portArg(args: string): number | undefined {
  const m = /(?:^|\s)--port(?:=|\s+)(\d{1,5})(?=\s|$)/.exec(args);
  const port = m ? Number(m[1]) : NaN;
  return port > 0 && port < 65536 ? port : undefined;
}

/** The ComfyUI server process an app started: pid, group, start time, the port of its `--port` (8188 without one). */
export interface ChildServer {
  pid: number;
  pgid: number;
  start: string;
  port: number;
}

const PS_TREE = ["-A", "-o", "pid=,ppid=,pgid=,args="];

type ChildRow = { pid: number; ppid: number; pgid: number; args: string };

/**
 * The `main.py` descendant of `pid` in a `ps` listing of `PS_TREE` (no `lstart` there: its format follows the locale):
 * the deepest one, so a shell that runs `python main.py` and waits is not taken for the server (codex round 2).
 */
function findChild(stdout: string, pid: number): ChildRow | undefined {
  const rows = new Map<number, { ppid: number; pgid: number; args: string }>();
  for (const line of stdout.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (m) rows.set(Number(m[1]), { ppid: Number(m[2]), pgid: Number(m[3]), args: m[4]! });
  }
  const under = (p: number, top: number) => {
    for (let q: number | undefined = rows.get(p)?.ppid, hops = 0; q && q > 1 && hops < 32; q = rows.get(q)?.ppid, hops++) if (q === top) return true;
    return false;
  };
  const matches = [...rows].filter(([p, r]) => /\bmain\.py\b/.test(r.args) && under(p, pid));
  const deepest = matches.find(([p]) => !matches.some(([q]) => q !== p && under(q, p)));
  return deepest ? { pid: deepest[0], ...deepest[1] } : undefined;
}

const LSTART = (pid: number) => ["-o", "lstart=", "-p", String(pid)];
const TREE_ROW = (pid: number) => ["-o", "ppid=,pgid=,args=", "-p", String(pid)];

function psSync(args: string[]): string | null {
  const r = spawnSync("/bin/ps", args, { encoding: "utf8", timeout: 3_000 });
  return r.status === 0 && typeof r.stdout === "string" && r.stdout.trim() ? r.stdout : null;
}

function psAsync(args: string[]): Promise<string | null> {
  return new Promise((resolve) => execFile("/bin/ps", args, { timeout: 3_000, encoding: "utf8" }, (err, stdout) => resolve(!err && stdout.trim() ? stdout : null)));
}

/**
 * The child found in the listing with its start time, only when it is still that process: its start time read twice
 * (`start`, `startAgain`) around a second look at its parent, group and command line (`again`), so a pid that came to
 * another process is never taken.
 */
function confirmChild(c: ChildRow, start: string | null, again: string | null, startAgain: string | null): ChildServer | undefined {
  const st = start?.trim();
  if (!st || startAgain?.trim() !== st) return undefined;
  const m = again ? /^\s*(\d+)\s+(\d+)\s+(.*?)\s*$/.exec(again) : null;
  if (!m || Number(m[1]) !== c.ppid || Number(m[2]) !== c.pgid || m[3] !== c.args.trim()) return undefined;
  // Without `--port` ComfyUI listens on its default port.
  return { pid: c.pid, pgid: c.pgid, start: st, port: portArg(c.args) ?? COMFYUI_DEFAULT_PORT };
}

/**
 * The ComfyUI server a process started (ComfyUI Desktop runs `main.py --port N` as its child): the deepest descendant of
 * `pid` that runs a `main.py`, seen from its spawn on (it loads its models before it listens). Undefined when there is
 * none (yet) or `ps` fails. Never blocks the daemon (codex round 2).
 */
export async function childServer(pid: number): Promise<ChildServer | undefined> {
  const c = await childRow(pid);
  if (!c) return undefined;
  const start = await psAsync(LSTART(c.pid));
  const again = await psAsync(TREE_ROW(c.pid));
  return confirmChild(c, start, again, await psAsync(LSTART(c.pid)));
}

function childRow(pid: number): Promise<ChildRow | undefined> {
  return new Promise((resolve) => {
    execFile("/bin/ps", PS_TREE, { timeout: 3_000, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => resolve(err ? undefined : findChild(stdout, pid)));
  });
}

/** `childServer` for a daemon that is exiting and cannot wait. */
export function childServerSync(pid: number): ChildServer | undefined {
  const r = spawnSync("/bin/ps", PS_TREE, { encoding: "utf8", timeout: 3_000, maxBuffer: 16 * 1024 * 1024 });
  const c = r.status === 0 && typeof r.stdout === "string" ? findChild(r.stdout, pid) : undefined;
  if (!c) return undefined;
  const start = psSync(LSTART(c.pid));
  const again = psSync(TREE_ROW(c.pid));
  return confirmChild(c, start, again, psSync(LSTART(c.pid)));
}

/** The port of the ComfyUI server a process started (`childServer`); undefined when there is none (yet) or `ps` fails. */
export async function childServerPort(pid: number): Promise<number | undefined> {
  // Only its port: the process itself is not kept, so it is not confirmed.
  const c = await childRow(pid);
  return c ? (portArg(c.args) ?? COMFYUI_DEFAULT_PORT) : undefined;
}
