// The shell of the app's «Терминал» tab on Windows (WIN-247): `code-gremlin-daemon terminal <folder> <program> <args>` runs
// in the tab's console, puts itself in a job and starts the shell there, in that folder. The job ends with this process, however it ends, and
// with it all the shell started: also what left the console or lost its parent, which closing a console does not end.
import { spawn } from "node:child_process";
import { createJob } from "./windows-jobs.ts";

/** Runs the shell in this console until it ends; resolves with its exit code. Throws when there is no job: no shell then. */
export async function runTerminal(args: string[]): Promise<number> {
  const [cwd, file, ...rest] = args;
  if (!cwd || !file) throw new Error("no folder or program");
  // Never closed here: the system closes it with this process.
  const job = createJob();
  if (!job.add(process.pid)) throw new Error("Windows did not let the terminal be put in a job of its own");
  // Ctrl+C and Ctrl+Break go to every program of the console; they are for the shell, not for this one.
  for (const signal of ["SIGINT", "SIGBREAK"] as const) process.on(signal, () => {});
  const child = spawn(file, rest, { cwd, stdio: "inherit" });
  // What the shell left behind ends with this process, which exits with the shell's code.
  return await new Promise<number>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (exit) => resolve(exit ?? 1));
  });
}
