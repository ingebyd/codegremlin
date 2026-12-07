// macOS apps the daemon opens for image generation (IMG-201): ComfyUI Desktop and Draw Things. An app is opened in the
// background (`open -g`, no focus taken) and is the daemon's to quit only when it was not running before: its main
// process is recorded with its start time, so a pid that came to another process later is never signalled. A watchdog
// (the dev servers' one) quits it when the daemon dies without doing so.
import { execFile, spawnSync } from "node:child_process";
import { basename } from "node:path";

/** The argument an app the daemon opens gets (`--code-gremlin-launch=<uuid>`): its proof that the daemon launched it. */
export const LAUNCH_ARG = "--code-gremlin-launch";

/** A process of an app: pid, process group, start time (`ps` `lstart`). */
export interface AppProcess {
  pid: number;
  pgid: number;
  start: string;
}

function run(file: string, args: string[], timeoutMs = 5_000): Promise<{ code: number; stdout: string; stderr: string } | null> {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: timeoutMs, encoding: "utf8" }, (err, stdout, stderr) => {
      if (err && typeof (err as { code?: unknown }).code !== "number") resolve(null);
      else resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, stdout, stderr });
    });
  });
}

/** The start time of `pid` now, null when it is gone. */
export function startTimeSync(pid: number): string | null {
  const r = spawnSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", timeout: 3_000 });
  const s = r.status === 0 && typeof r.stdout === "string" ? r.stdout.trim() : "";
  return s.length > 0 ? s : null;
}

/**
 * The main processes of the app bundle `app` running now: an executable right in its `Contents/MacOS` folder (helpers
 * of an Electron app live deeper, in `Contents/Frameworks`). Null when `ps` fails.
 */
export async function appProcesses(app: string): Promise<AppProcess[] | null> {
  const ps = await run("/bin/ps", ["-A", "-o", "pid=,pgid=,comm="]);
  if (!ps || ps.code !== 0) return null;
  const dir = `${app.replace(/\/+$/, "")}/Contents/MacOS/`;
  const out: AppProcess[] = [];
  for (const line of ps.stdout.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
    if (!m || !m[3]!.startsWith(dir) || m[3]!.slice(dir.length).includes("/")) continue;
    const pid = Number(m[1]);
    const start = startTimeSync(pid);
    if (start) out.push({ pid, pgid: Number(m[2]), start });
  }
  return out;
}

/** The process listening on TCP `port` (the first one `lsof` lists), with its group and start time; null: none or unknown. */
export async function listenerProcess(port: number): Promise<AppProcess | null> {
  const lsof = await run("/usr/sbin/lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"]);
  const pid = Number(lsof?.stdout.trim().split("\n")[0]);
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const ps = await run("/bin/ps", ["-o", "pgid=", "-p", String(pid)]);
  const pgid = Number(ps?.stdout.trim());
  const start = startTimeSync(pid);
  return Number.isInteger(pgid) && pgid > 0 && start ? { pid, pgid, start } : null;
}

/**
 * Opens `app` in the background (`open -g`: it does not take the focus), with `args` (`open --args`: given only to an app
 * this call launches, never to one that runs already). Throws with `open`'s message when it fails.
 */
export async function openApp(app: string, args: string[] = []): Promise<void> {
  const r = await run("/usr/bin/open", ["-g", "-a", app, ...(args.length > 0 ? ["--args", ...args] : [])], 15_000);
  if (!r) throw new Error(`cannot open ${basename(app)}`);
  if (r.code !== 0) throw new Error(`cannot open ${basename(app)}: ${(r.stderr || r.stdout).trim() || `open exited with ${r.code}`}`);
}

/** The command line of `pid` now (`ps` `args`), null when it is gone or `ps` fails. */
export async function processArgs(pid: number): Promise<string | null> {
  const r = await run("/bin/ps", ["-ww", "-o", "args=", "-p", String(pid)]);
  const s = r && r.code === 0 ? r.stdout.trim() : "";
  return s.length > 0 ? s : null;
}

/** Whether `proc` is still the same process (same pid and start time). */
export function sameProcess(proc: AppProcess): boolean {
  return startTimeSync(proc.pid) === proc.start;
}

function signal(pid: number, sig: NodeJS.Signals): void {
  try {
    process.kill(pid, sig);
  } catch {
    // Gone already.
  }
}

/**
 * Quits `proc` (SIGTERM: the app quits as on Cmd+Q and stops what it started, like ComfyUI Desktop's server), and kills
 * it after `graceMs` when it is still there: with its group when it leads one (an app opened by LaunchServices does).
 * Nothing is signalled once the pid is no longer that process.
 */
export async function quitApp(proc: AppProcess, graceMs = 10_000, pollMs = 200): Promise<void> {
  if (!sameProcess(proc)) return;
  signal(proc.pid, "SIGTERM");
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, pollMs));
    if (!sameProcess(proc)) return;
  }
  if (!sameProcess(proc)) return;
  if (proc.pgid === proc.pid) signal(-proc.pid, "SIGKILL");
  signal(proc.pid, "SIGKILL");
}

/** `quitApp` for a daemon that is exiting and cannot wait: SIGTERM only, when it is still that process. */
export function quitAppSync(proc: AppProcess): void {
  if (sameProcess(proc)) signal(proc.pid, "SIGTERM");
}
