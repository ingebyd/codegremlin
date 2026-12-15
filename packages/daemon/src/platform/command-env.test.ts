// WIN-247: what commands and other programs do not get from the daemon's environment, on both systems.
import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DevServerManager } from "../dev-servers.ts";
import { git, gitEnv } from "../git.ts";
import { onWindows, sh } from "../testing/shell.ts";
import { createBashTool } from "../tools/bash.ts";
import { commandEnv, programEnv } from "./command-env.ts";

const own = { GREMLIN_TOKEN: "secret", GREMLIN_PORT: "1", GREMLIN_ALLOWED_ORIGINS: "file://", GREMLIN_IDLE_EXIT_MS: "5" };
const bash = { CDPATH: "/w", GLOBIGNORE: "*", SHELLOPTS: "noglob", BASHOPTS: "dotglob", "BASH_FUNC_ls%%": "() { echo HIJACK; }" };
const windowsOnly = { BASH_ENV: "/e", ENV: "/e", MSYS: "x", MSYS_NO_PATHCONV: "1", MSYS2_ARG_CONV_EXCL: "*" };
const kept = { PATH: "/bin", HOME: "/h", GREMLIN_HOME: "/data", GREMLIN_LLM_URL: "http://x", LANG: "C.UTF-8" };

const before = { ...process.env };
const dirs: string[] = [];
const tempDir = async () => {
  const dir = await mkdtemp(join(tmpdir(), "command-env-"));
  dirs.push(dir);
  return dir;
};
afterEach(async () => {
  for (const k of Object.keys(process.env)) if (!(k in before)) delete process.env[k];
  Object.assign(process.env, before);
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
});

test("a command gets neither the daemon's variables nor the ones that change what bash does", () => {
  const all = { ...kept, ...own, ...bash, ...windowsOnly, GONE: undefined };
  expect(commandEnv(all, false)).toEqual({ ...kept, ...windowsOnly });
  expect(commandEnv(all, true)).toEqual(kept);
  // Names have no case on Windows, and have one on macOS.
  expect(commandEnv({ gremlin_token: "x", Cdpath: "y" }, true)).toEqual({});
  expect(commandEnv({ cdpath: "y" }, false)).toEqual({ cdpath: "y" });
  // Other programs lose the daemon's only.
  expect(programEnv(all, false)).toEqual({ ...kept, ...bash, ...windowsOnly });
});

test("in a real command, a dev server and git: no token, and the text does what it says", async () => {
  Object.assign(process.env, own, bash, { GLOBIGNORE: "*/a.txt" });
  const cwd = await tempDir();
  await writeFile(join(cwd, "a.txt"), "");
  await writeFile(join(cwd, "b.txt"), "");
  const script = "printenv | grep -E '^(GREMLIN_(TOKEN|PORT|ALLOWED_ORIGINS|IDLE_EXIT_MS)|CDPATH|BASH_FUNC)' ; ls -d ./*.txt";
  const expected = "./a.txt\n./b.txt\n";
  for (const fullPaths of [false, true]) {
    const r = await createBashTool({ cwd, fullPaths }).execute("1", { command: script });
    expect(r.content.map((c) => (c as { text: string }).text).join("")).toBe(expected);
  }
  const m = new DevServerManager({ readyTimeoutMs: 5_000 });
  const err = await m.start("s", { command: `{ ${script}; } > out 2>&1; exit 3`, cwd }).catch((e: Error) => e);
  expect(String(err)).toContain("exited with code 3");
  expect(await Bun.file(join(cwd, "out")).text()).toBe(expected);
  await m.shutdown();
  expect(Object.keys(gitEnv()).filter((k) => k in own)).toEqual([]);
  expect((await git(cwd, ["-c", "alias.e=!printenv GREMLIN_TOKEN; echo end", "e"])).stdout).toBe("end\n");
});

test.skipIf(onWindows)("macOS: BASH_ENV is read, people load their toolchain there", async () => {
  const cwd = await tempDir();
  await writeFile(join(cwd, "env.sh"), "export TOOLCHAIN=on\n");
  process.env.BASH_ENV = sh(join(cwd, "env.sh"));
  const r = await createBashTool({ cwd }).execute("1", { command: "echo $TOOLCHAIN" });
  expect((r.content[0] as { text: string }).text).toBe("on\n");
});
