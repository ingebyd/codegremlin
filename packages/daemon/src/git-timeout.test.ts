// WIN-245 (codex round 1): a git killed by its timeout ends the call even when something it started, out of the kill's
// reach (a process group of its own), still holds its output open. On Windows nothing is out of reach: git's job has it.
import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git } from "./git.ts";
import { onWindows } from "./testing/shell.ts";

test("a timeout ends the call though a process out of reach keeps the output open", async () => {
  const dir = await mkdtemp(join(tmpdir(), "git-timeout-"));
  const pidFile = join(dir, "pid");
  try {
    const script = join(dir, "start.ts");
    await writeFile(
      script,
      `import { spawn } from "node:child_process"; import { writeFileSync } from "node:fs";
const c = spawn("sleep", ["30"], { detached: true, stdio: "inherit" }); writeFileSync(${JSON.stringify(pidFile)}, String(c.pid)); c.unref();`,
    );
    const started = Date.now();
    const r = await git(dir, ["-c", `alias.hold=!"${process.execPath}" "${script}"`, "hold"], undefined, undefined, 1500);
    expect(r.timedOut).toBe(true);
    expect(Date.now() - started).toBeLessThan(10_000);
    if (onWindows) {
      const pid = Number(await readFile(pidFile, "utf8"));
      expect(pid).toBeGreaterThan(0);
      expect(() => process.kill(pid, 0)).toThrow();
    }
  } finally {
    const pid = Number(await readFile(pidFile, "utf8").catch(() => ""));
    // Windows: it ended with git, and its number may be another program's by now.
    if (pid && !onWindows) process.kill(pid);
    await rm(dir, { recursive: true, force: true });
  }
}, 20_000);
