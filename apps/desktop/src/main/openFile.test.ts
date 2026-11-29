// @vitest-environment node
// Opening a changed file (PANEL-093): as text, only an existing regular file by its absolute path.
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { openAsText } from "./openFile";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "gremlin-open-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

test("a file opens with `open -t`; a folder, a missing file and a relative path do not", async () => {
  const file = join(dir, "run.command");
  await writeFile(file, "#!/bin/sh\necho hi\n");
  await mkdir(join(dir, "sub"));
  const run = vi.fn();
  expect(await openAsText(file, run)).toBe(true);
  expect(run).toHaveBeenCalledWith("open", ["-t", "--", file]);
  expect(await openAsText(join(dir, "sub"), run)).toBe(false);
  expect(await openAsText(join(dir, "gone.txt"), run)).toBe(false);
  expect(await openAsText("run.command", run)).toBe(false);
  expect(run).toHaveBeenCalledTimes(1);
});
