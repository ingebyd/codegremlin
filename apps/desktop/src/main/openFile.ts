// A file of a session's changes in the system's text editor (PANEL-093; `textEditor` of platform.ts: on macOS `open -t`
// hands it to the editor kept for plain text), so a script or an app the agent made opens as text and never runs.
import { spawn } from "node:child_process";
import { stat } from "node:fs/promises";
import { hostPlatform } from "@code-gremlin/client/node";
import { desktopPlatform, type DesktopPlatform } from "./platform";

export type Spawner = (command: string, args: string[]) => void;

const defaultSpawner: Spawner = (command, args) => {
  const child = spawn(command, args, { stdio: "ignore", detached: true });
  child.on("error", (err) => console.error(`cannot open ${args.at(-1)}:`, err));
  child.unref();
};

/** A full path from the page in the system's own form (the page joins a folder and git's `/`); null when it names no plain file. */
export function plainPath(path: string): string | null {
  const { paths } = hostPlatform;
  if (!paths.isFull(path)) return null;
  const full = paths.resolve(path, path);
  return paths.unusable(full) ? null : full;
}

/** Opens `path` as text when it is an absolute path to an existing regular file; anything else is ignored. */
export async function openAsText(path: string, run: Spawner = defaultSpawner, editor: DesktopPlatform["textEditor"] = desktopPlatform.textEditor): Promise<boolean> {
  const file = plainPath(path);
  if (!file) return false;
  const st = await stat(file).catch(() => null);
  if (!st?.isFile()) return false;
  const { command, args } = editor(file);
  run(command, args);
  return true;
}
