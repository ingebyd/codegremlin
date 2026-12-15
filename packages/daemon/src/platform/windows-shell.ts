// Commands on Windows (WIN-247): bash of Git for Windows, each command in a job of its own (windows-jobs.ts).
import { spawn, type ChildProcess } from "node:child_process";
import { commandEnv } from "./command-env.ts";
import type { ProcessGroup, ProcessJob, ShellProcess } from "./types.ts";
import { envValue, GIT_MISSING_TEXT, gitBashEnv, gitForWindows, programInPath } from "./windows-git.ts";
import { createJob } from "./windows-jobs.ts";

/**
 * What bash is started with. It waits for the command on its input, and the command comes once bash is in its job: nothing
 * of the command runs outside it. This way the command also needs no quoting for Windows and may be longer than a Windows
 * command line. Then the input is empty for the command, the console speaks UTF-8 (native programs write in the old code
 * page of the system otherwise), and the command runs as with `bash -c`.
 */
export const GATE = `IFS= read -r -d '' __gremlin || exit 126; exec </dev/null; "$SYSTEMROOT/System32/chcp.com" 65001 >/dev/null 2>&1; eval "unset __gremlin; $__gremlin"`;

export function startGitBash(command: string, opts: { cwd: string; project?: string; env?: NodeJS.ProcessEnv }): ShellProcess {
  const git = gitForWindows(opts.project ?? opts.cwd);
  if (!git) throw new Error(GIT_MISSING_TEXT);
  // The input ends at a NUL: what comes after one would be lost without a word.
  if (command.includes("\0")) throw new Error("The command has a NUL character: it cannot run");
  const env = gitBashEnv(git, commandEnv(opts.env, true));
  env.SYSTEMROOT = envValue(env, "SystemRoot") || "C:\\Windows";
  for (const key of Object.keys(env)) if (key !== "SYSTEMROOT" && key.toLowerCase() === "systemroot") delete env[key];
  const job = createJob();
  let child: ChildProcess;
  try {
    child = spawn(git.bash, ["--norc", "-c", GATE], {
      cwd: opts.cwd,
      env,
      // A console without a window, which the command's programs share. Not `detached`: each would open a window.
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
  } catch (err) {
    job.close();
    throw err;
  }
  // Bash may end before it read all of the command.
  child.stdin!.on("error", () => {});
  if (child.pid === undefined) {
    // The `error` event says why.
    job.close();
    return { child, job: null };
  }
  if (!job.add(child.pid)) {
    // Outside a job nobody could end all of it: it does not run. Nothing of the command has started yet.
    job.close();
    child.kill("SIGKILL");
    child.on("error", () => {});
    throw new Error("Windows did not let the command be put in a job of its own, so it was not run");
  }
  child.stdin!.end(`${command}\0`);
  return { child, job };
}

/**
 * Puts a program that was just started in a job, with all it starts from now on; null when Windows refuses. Call it right
 * after `spawn`, before anything is awaited: the runtime still holds the process then, so its pid is nobody else's.
 */
export function keepTogether(pid: number | undefined, opts?: { outlives?: boolean }): ProcessJob | null {
  if (pid === undefined) return null;
  try {
    const job = createJob(opts);
    if (job.add(pid)) return job;
    job.close();
  } catch {
    // Ended by itself and by the caller then, without its job.
  }
  return null;
}

/**
 * The group of a program of the daemon (git): its job, and without one the program alone, through the process the runtime
 * holds. Never `taskkill /T`: that finds the children by their parent's pid, and a pid may have been another program's.
 */
export function windowsGroup(child: Pick<ChildProcess, "pid" | "kill">, keep: typeof keepTogether = keepTogether): ProcessGroup {
  // What git leaves in the background (`gc --auto`) outlives it.
  const job = keep(child.pid, { outlives: true });
  return {
    end() {
      if (job) return job.kill();
      try {
        child.kill("SIGKILL");
      } catch {
        // Already gone.
      }
    },
    release: () => job?.close(),
  };
}

/** The full path of a program the daemon starts by name, never one of the current folder. */
export function windowsProgram(name: string, { env, outside }: { env?: NodeJS.ProcessEnv; outside?: string } = {}): string | null {
  return (name === "git" ? gitForWindows(outside)?.git : undefined) ?? programInPath(name, env, outside);
}

/** For the system prompt: the shell, and the mistakes a model used to Linux and to cmd makes in it. */
export const WINDOWS_SHELL_NOTE =
  "Git Bash (bash and the usual Unix programs on Windows). Write bash, not cmd or PowerShell. Paths in a command: `C:/dir/file` or `/c/dir/file`, with forward slashes and in quotes when they have spaces; the file tools take `C:\\dir\\file` too. Options of Windows programs that start with a slash need two: `taskkill //PID 123 //F`. Use `/dev/null`, not `NUL`.";
