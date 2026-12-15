// What test commands need to run in bash on macOS and in Git Bash on Windows (WIN-247).
import { platform } from "../platform/index.ts";

export const onWindows = process.platform === "win32";

/** A path as bash takes it without quotes. */
export const sh = (path: string): string => (onWindows ? path.replaceAll("\\", "/") : path);

/**
 * A command that writes the system's pid of `which` to `file`. Git Bash has pids of its own; a background job gets its
 * program, and so its final Windows pid, a moment after it starts. In double quotes: it also goes into `bash -c '...'`.
 */
export const savePid = (which: "$$" | "$!", file: string): string =>
  onWindows ? `${which === "$!" ? "sleep 0.3; " : ""}cat /proc/${which}/winpid > "${sh(file)}"` : `echo ${which} > "${file}"`;

/**
 * Ends process `pid`, which the test started and which ran at `seenAt` (ms): not when the number belongs to a process
 * that started later, since a system gives the number of an ended one to another. For a process the test holds no object of.
 */
export async function endOwn(pid: number, seenAt: number): Promise<boolean> {
  const started = await platform.processStartedAt(pid);
  if (started === null || started > seenAt) return false;
  try {
    return process.kill(pid, "SIGKILL");
  } catch {
    return false;
  }
}
