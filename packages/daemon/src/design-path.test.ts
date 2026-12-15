// The folder of a new canvas file (WIN-254): inside the root by the rules of the system, as an existing file is.
import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveCanvasPath } from "./design-path.ts";
import { platform } from "./platform/index.ts";
import { fakeDisk } from "./platform/windows-fake-disk.ts";
import { windowsPathRules } from "./platform/windows-paths.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "design-path-")));
const inside = spyOn(platform.paths, "inside");
afterEach(() => {
  inside.mockRestore();
  rmSync(root, { recursive: true, force: true });
});

test("a folder the system counts as another one gets no new canvas", async () => {
  mkdirSync(join(root, "drafts"));
  const isCanvas = (p: string) => p.endsWith(".canvas.json");
  const asked = () => resolveCanvasPath(root, "drafts/a.canvas.json", { allowMissing: true, isCanvas });
  expect(await asked()).toEqual({ ok: true, path: join(root, "drafts", "a.canvas.json"), exists: false });
  // Windows: `C:\Work\app` and `C:\work\app` may be two projects, and a junction in one leads to the other.
  const windows = windowsPathRules(fakeDisk([]));
  inside.mockImplementation((path, folder) => windows.inside(path.replace(root, "C:\\work\\app").replaceAll("/", "\\"), folder.replace(root, "C:\\Work\\app")));
  expect(await asked()).toEqual({ ok: false, code: "outside" });
});
