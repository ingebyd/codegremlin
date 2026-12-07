// IMG-201: installs found in a temporary home: the apps, a git ComfyUI in a typical folder and in the folder of the
// settings, its Python environment, and ComfyUI Desktop's base folder (no `main.py`) not taken for a git install.
// Also the `imageGen` settings in `config.json`.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { comfyuiPython, findInstalls, isComfyuiCheckout } from "./installs.ts";
import { ImageGenSettingsStore, ImageGenSettingsError, normalizeFolder, parseImageGenSettings } from "./settings.ts";

let home: string;
let apps: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "img-installs-"));
  apps = join(home, "Applications");
  await mkdir(apps);
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

async function checkout(dir: string, venv?: "venv" | ".venv"): Promise<void> {
  await mkdir(join(dir, "comfy"), { recursive: true });
  await writeFile(join(dir, "main.py"), "");
  await writeFile(join(dir, "server.py"), "");
  if (venv) {
    await mkdir(join(dir, venv, "bin"), { recursive: true });
    await writeFile(join(dir, venv, "bin", "python"), "");
  }
}

describe("findInstalls", () => {
  test("nothing installed", () => {
    expect(findInstalls({ home, appDirs: [apps] })).toEqual([]);
  });

  test("the apps, a git ComfyUI in a typical folder and the one of the settings", async () => {
    await mkdir(join(apps, "ComfyUI.app"));
    await mkdir(join(apps, "Draw Things.app"));
    await checkout(join(home, "ComfyUI"), "venv");
    const custom = join(home, "work", "my-comfy");
    await checkout(custom, ".venv");
    const found = findInstalls({ home, appDirs: [apps], comfyuiPath: custom });
    expect(found).toEqual([
      { id: "comfyui-desktop", kind: "comfyui-desktop", path: join(apps, "ComfyUI.app") },
      { id: "drawthings", kind: "drawthings", path: join(apps, "Draw Things.app") },
      { id: `comfyui-git:${custom}`, kind: "comfyui-git", path: custom, python: join(custom, ".venv", "bin", "python") },
      { id: `comfyui-git:${join(home, "ComfyUI")}`, kind: "comfyui-git", path: join(home, "ComfyUI"), python: join(home, "ComfyUI", "venv", "bin", "python") },
    ]);
  });

  test("ComfyUI Desktop's base folder is no git install; a checkout without venv has no python", async () => {
    const base = join(home, "Documents", "ComfyUI");
    await mkdir(join(base, "models"), { recursive: true });
    await mkdir(join(base, ".venv", "bin"), { recursive: true });
    await writeFile(join(base, ".venv", "bin", "python"), "");
    expect(isComfyuiCheckout(base)).toBe(false);
    await checkout(join(home, "dev", "ComfyUI"));
    expect(comfyuiPython(join(home, "dev", "ComfyUI"))).toBeNull();
    expect(findInstalls({ home, appDirs: [apps] })).toEqual([{ id: `comfyui-git:${join(home, "dev", "ComfyUI")}`, kind: "comfyui-git", path: join(home, "dev", "ComfyUI"), python: null }]);
  });

  test("Comfy Desktop.app, the launcher's name since 1.2, is ComfyUI Desktop", async () => {
    await mkdir(join(apps, "Comfy Desktop.app"));
    expect(findInstalls({ home, appDirs: [apps] })).toEqual([{ id: "comfyui-desktop", kind: "comfyui-desktop", path: join(apps, "Comfy Desktop.app") }]);
  });

  test("the settings folder that is also a typical one is listed once", async () => {
    await checkout(join(home, "ComfyUI"), "venv");
    expect(findInstalls({ home, appDirs: [apps], comfyuiPath: join(home, "ComfyUI") })).toHaveLength(1);
  });
});

describe("imageGen settings", () => {
  test("parse: an absolute folder, wrong values warned and left at the default", () => {
    expect(parseImageGenSettings(undefined)).toEqual({ settings: { comfyuiPath: null }, warnings: [] });
    expect(parseImageGenSettings({ comfyuiPath: "/a/b/" }).settings.comfyuiPath).toBe("/a/b");
    expect(parseImageGenSettings({ comfyuiPath: "rel/dir" }).warnings).toHaveLength(1);
    expect(parseImageGenSettings([]).warnings).toHaveLength(1);
    expect(normalizeFolder("/x/../y")).toBe("/y");
    expect(normalizeFolder("")).toBeUndefined();
  });

  test("set writes config.json and keeps other keys; a relative folder is refused", async () => {
    const path = join(home, "config.json");
    await writeFile(path, JSON.stringify({ web: { enabled: true }, imageGen: { other: 1 } }));
    const { store, warnings } = await ImageGenSettingsStore.load(path);
    expect(warnings).toEqual([]);
    const seen: (string | null)[] = [];
    store.subscribe((s) => seen.push(s.comfyuiPath));
    await store.set({ comfyuiPath: "/opt/ComfyUI/" });
    const body = JSON.parse(await readFile(path, "utf8"));
    expect(body).toEqual({ web: { enabled: true }, imageGen: { other: 1, comfyuiPath: "/opt/ComfyUI" } });
    expect(seen).toEqual(["/opt/ComfyUI"]);
    await expect(store.set({ comfyuiPath: "ComfyUI" })).rejects.toBeInstanceOf(ImageGenSettingsError);
    expect((await ImageGenSettingsStore.load(path)).store.settings()).toEqual({ comfyuiPath: "/opt/ComfyUI" });
    await store.set({ comfyuiPath: null });
    expect(store.settings().comfyuiPath).toBeNull();
  });
});
