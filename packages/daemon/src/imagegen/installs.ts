// Image servers installed on this Mac (IMG-201): ComfyUI Desktop and Draw Things in /Applications (or ~/Applications),
// and a git install of ComfyUI in a typical folder or in the folder of the settings (`imageGen.comfyuiPath`).
import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type ImageInstallKind = "comfyui-desktop" | "comfyui-git" | "drawthings";

/** A found install the daemon can start. */
export interface ImageInstall {
  /** `comfyui-desktop`, `drawthings`, or `comfyui-git:<folder>`. */
  id: string;
  kind: ImageInstallKind;
  /** The app bundle, or the folder of a git ComfyUI (with `main.py`). */
  path: string;
  /** A git ComfyUI: the Python of its own environment (`venv` or `.venv` in its folder); null when it has none. */
  python?: string | null;
}

export interface FindInstallsOptions {
  /** Default: the user's home. */
  home?: string;
  /** Folders with apps. Default `/Applications` and `~/Applications`. */
  appDirs?: string[];
  /** The folder of a git ComfyUI from the settings. */
  comfyuiPath?: string | null;
}

/** App bundle names: ComfyUI Desktop is `Comfy Desktop.app` since its launcher (1.2), `ComfyUI.app` before. */
export const COMFYUI_DESKTOP_APPS = ["Comfy Desktop.app", "ComfyUI.app"];
export const DRAW_THINGS_APP = "Draw Things.app";

/** Typical folders of a git ComfyUI, under the home. */
export const TYPICAL_COMFYUI_DIRS = ["ComfyUI", "Documents/ComfyUI", "Developer/ComfyUI", "dev/ComfyUI", "code/ComfyUI", "Projects/ComfyUI", "src/ComfyUI", "git/ComfyUI", "AI/ComfyUI"];

const isDir = (p: string) => {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
};

const isFile = (p: string) => {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
};

/**
 * A git ComfyUI in `dir`: its `main.py` and `server.py` beside the `comfy` package. The base folder of ComfyUI Desktop
 * (models, user, `.venv`) has no `main.py`: the code lives in the app bundle, so it is never taken for one.
 */
export function isComfyuiCheckout(dir: string): boolean {
  return isFile(join(dir, "main.py")) && isFile(join(dir, "server.py")) && isDir(join(dir, "comfy"));
}

/** The Python of the git ComfyUI's own environment: `venv/bin/python` or `.venv/bin/python` in its folder. */
export function comfyuiPython(dir: string): string | null {
  for (const env of ["venv", ".venv"]) {
    for (const name of ["python", "python3"]) {
      const p = join(dir, env, "bin", name);
      if (existsSync(p)) return p;
    }
  }
  return null;
}

/** The installs found now: the apps first (ComfyUI Desktop, Draw Things), then the git ComfyUI folders. */
export function findInstalls(opts: FindInstallsOptions = {}): ImageInstall[] {
  const home = opts.home ?? homedir();
  const appDirs = opts.appDirs ?? ["/Applications", join(home, "Applications")];
  const out: ImageInstall[] = [];
  const app = (...names: string[]) => names.flatMap((n) => appDirs.map((d) => join(d, n))).find(isDir);
  const desktop = app(...COMFYUI_DESKTOP_APPS);
  if (desktop) out.push({ id: "comfyui-desktop", kind: "comfyui-desktop", path: desktop });
  const drawThings = app(DRAW_THINGS_APP);
  if (drawThings) out.push({ id: "drawthings", kind: "drawthings", path: drawThings });
  const dirs = [...(opts.comfyuiPath ? [opts.comfyuiPath] : []), ...TYPICAL_COMFYUI_DIRS.map((d) => join(home, d))];
  const seen = new Set<string>();
  for (const dir of dirs) {
    if (seen.has(dir) || !isComfyuiCheckout(dir)) continue;
    seen.add(dir);
    out.push({ id: `comfyui-git:${dir}`, kind: "comfyui-git", path: dir, python: comfyuiPython(dir) });
  }
  return out;
}
