// A file of a session's changes in the system's text editor (PANEL-093): `open -t` hands it to the editor
// macOS keeps for plain text, so a script or an app the agent made opens as text and never runs.
import { spawn } from "node:child_process";
import { stat } from "node:fs/promises";
import { isAbsolute } from "node:path";

export type Spawner = (command: string, args: string[]) => void;

const defaultSpawner: Spawner = (command, args) => {
  const child = spawn(command, args, { stdio: "ignore", detached: true });
  child.on("error", (err) => console.error(`cannot open ${args.at(-1)}:`, err));
  child.unref();
};

/** Opens `path` as text when it is an absolute path to an existing regular file; anything else is ignored. */
export async function openAsText(path: string, run: Spawner = defaultSpawner): Promise<boolean> {
  if (!isAbsolute(path)) return false;
  const st = await stat(path).catch(() => null);
  if (!st?.isFile()) return false;
  // `--` ends the options: a path never reads as one.
  run("open", ["-t", "--", path]);
  return true;
}
