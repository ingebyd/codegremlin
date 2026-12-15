// WIN-247: commands on Windows, each in a job of its own. The first part runs everywhere with a fake shell that has a job;
// the second one needs Windows and Git for Windows (the tablet) and is skipped elsewhere.
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DevServerManager } from "./dev-servers.ts";
import { platform, type ProcessJob } from "./platform/index.ts";
import { WINDOWS_SHELL_NOTE, windowsGroup } from "./platform/windows-shell.ts";
import { GIT_MISSING_TEXT, gitForWindows } from "./platform/windows-git.ts";
import { renderPrompt, systemPromptBuilder } from "./prompts/index.ts";
import { onWindows, savePid, sh } from "./testing/shell.ts";
import { createBashTool, killTree } from "./tools/bash.ts";

let cwd: string;
beforeEach(async () => {
  cwd = await realpath(await mkdtemp(join(tmpdir(), "gremlin win-")));
});
afterEach(async () => {
  // Windows lets go of a folder a moment after the last program in it ended.
  for (let tries = 0; ; tries++) {
    try {
      return await rm(cwd, { recursive: true, force: true });
    } catch (err) {
      if (!onWindows || tries >= 60) throw err;
      await Bun.sleep(50);
    }
  }
});

const text = (r: { content: { type: string; text?: string }[] }) => r.content.map((c) => c.text ?? "").join("");

/** A job as Windows has it, without processes. */
class FakeJob implements ProcessJob {
  killed = 0;
  closed = 0;
  constructor(public running = true) {}
  kill() {
    this.killed++;
    this.running = false;
  }
  alive = () => this.running;
  listens = () => true;
  close() {
    this.closed++;
    this.running = false;
  }
}

describe("jobs of commands", () => {
  test("what a finished command left running is handed over; nothing left, nobody to take it or a stop: closed", async () => {
    const jobs: FakeJob[] = [];
    let left = true;
    const startReal = platform.startShell;
    const start = spyOn(platform, "startShell").mockImplementation((command, opts) => {
      const { child, job: real } = startReal(command, opts);
      const job = new FakeJob(left);
      const end = job.kill.bind(job);
      job.kill = () => (end(), real ? real.kill() : killTree(child.pid));
      jobs.push(job);
      return { child, job };
    });
    try {
      const kept: ProcessJob[] = [];
      const bash = createBashTool({ cwd, keepJob: (j) => kept.push(j) });
      await bash.execute("1", { command: "true" });
      expect(kept).toEqual([jobs[0]!]);
      expect(jobs[0]!.closed).toBe(0);
      left = false;
      await bash.execute("2", { command: "true" });
      left = true;
      await createBashTool({ cwd }).execute("3", { command: "true" });
      await expect(bash.execute("4", { command: "sleep 30", timeout: 0.3 })).rejects.toThrow("timed out");
      expect(jobs.slice(1).map((j) => j.closed)).toEqual([1, 1, 1]);
      expect(jobs[3]!.killed).toBe(1);
      expect(kept.length).toBe(1);
    } finally {
      start.mockRestore();
    }
  });

  test("they end with the session, its stop and the daemon; another session's stay", async () => {
    const m = new DevServerManager();
    const [a, b, c, done] = [new FakeJob(), new FakeJob(), new FakeJob(), new FakeJob(false)];
    m.keepJob("s1", done);
    m.keepJob("s1", a);
    // One that ended by itself is given back when the next one comes.
    expect(done.closed).toBe(1);
    m.keepJob("s2", b);
    // A delete right after a stop waits for what the stop began to end.
    const held = new FakeJob();
    held.kill = () => void setTimeout(() => (held.running = false), 60);
    m.keepJob("s1", held);
    void m.endJobs("s1");
    await m.endJobs("s1");
    expect([held.closed, a.running]).toEqual([1, false]);
    expect([a.closed, b.closed]).toEqual([1, 0]);
    await m.stopSession("s2");
    expect(b.closed).toBe(1);
    // The session is gone: what a late command left ends at once.
    const late = new FakeJob();
    m.keepJob("s2", late);
    expect(late.closed).toBe(1);
    m.keepJob("s3", c);
    m.killAllSync();
    expect(c.closed).toBe(1);
    const after = new FakeJob();
    m.keepJob("s3", after);
    expect(after.closed).toBe(1);
  });

  test("a computer without the shell: the command and the dev server say why, nothing starts", async () => {
    const start = spyOn(platform, "startShell").mockImplementation(() => {
      throw new Error(GIT_MISSING_TEXT);
    });
    const why = spyOn(platform, "commandsUnavailable").mockReturnValue(GIT_MISSING_TEXT);
    try {
      await expect(createBashTool({ cwd }).execute("1", { command: "true" })).rejects.toThrow("Git for Windows was not found");
      const m = new DevServerManager();
      await expect(m.start("s1", { command: "true", cwd })).rejects.toThrow("https://git-scm.com/downloads/win");
      expect(m.list("s1")).toEqual([]);
    } finally {
      start.mockRestore();
      why.mockRestore();
    }
  });
});

describe("a reused process id: git and what it started", () => {
  // `child.pid` is the number of another program by now (here one the test started), as Windows does it.
  const bystander = () => spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore", windowsHide: true });

  for (const withJob of [true, false])
    test(withJob ? "ends through its job" : "without a job: ends through the process the runtime holds", async () => {
      const other = bystander();
      const byPid = spyOn(process, "kill");
      try {
        const job = new FakeJob();
        const killed: unknown[] = [];
        let outlives: boolean | undefined;
        const group = windowsGroup({ pid: other.pid!, kill: (s) => (killed.push(s), true) }, (_, opts) => ((outlives = opts?.outlives), withJob ? job : null));
        group.end("SIGTERM");
        group.end("SIGKILL");
        expect(killed).toEqual(withJob ? [] : ["SIGKILL", "SIGKILL"]);
        expect([job.killed, outlives]).toEqual([withJob ? 2 : 0, true]);
        group.release();
        expect(job.closed).toBe(withJob ? 1 : 0);
        expect(byPid).not.toHaveBeenCalled();
        await Bun.sleep(100);
        expect([other.exitCode, other.signalCode]).toEqual([null, null]);
      } finally {
        byPid.mockRestore();
        other.kill("SIGKILL");
      }
    });

  test("nothing on Windows ends a tree by its parent's number", async () => {
    const files = [...new Bun.Glob("**/*.ts").scanSync(import.meta.dir)].filter((f) => !f.endsWith(".test.ts"));
    for (const f of files) expect([f, /taskkill\.exe|ParentProcessId/.test(await Bun.file(join(import.meta.dir, f)).text())]).toEqual([f, false]);
  });
});

test("the prompt names the shell on Windows only", () => {
  const on = renderPrompt("- Platform: {{platform}}\n- Shell of `bash`: {{shell}}\n- x\n", { cwd: "C:\\w", platform: "Windows", shell: WINDOWS_SHELL_NOTE });
  expect(on).toBe(`- Platform: Windows\n- Shell of \`bash\`: ${WINDOWS_SHELL_NOTE}\n- x`);
  if (onWindows) return;
  for (const ctx of [{ cwd: "/w" }, { cwd: "", chat: true }]) {
    const own = systemPromptBuilder()(ctx);
    expect(own).toContain("- Platform: darwin\n");
    expect(own).not.toContain("Shell of");
  }
});

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const gone = async (pid: number, ms = 3000) => {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(20)) if (!alive(pid)) return true;
  return !alive(pid);
};
const pidIn = async (file: string) => {
  for (let i = 0; i < 200; i++, await Bun.sleep(25)) {
    const pid = Number(await Bun.file(file).text().catch(() => ""));
    if (pid) return pid;
  }
  throw new Error(`no pid in ${file}`);
};
/** Ways out of bash, for the tests below: each leaves a program running and writes its Windows pid to `f`. */
const PING = `["-n","120","127.0.0.1"]`;
const ESCAPES: Record<string, (f: string) => string> = {
  "a background job": (f) => `sleep 120 & ${savePid("$!", f)}`,
  "nohup and disown": (f) => `nohup sleep 120 >/dev/null 2>&1 & ${savePid("$!", f)}; disown -a`,
  "a child of a child that ended": (f) => `( ( sleep 120 & ${savePid("$!", f)} ) & ) ; sleep 1`,
  "a session of its own (setsid)": (f) => `perl -MPOSIX -e 'exit if fork; POSIX::setsid(); exec "sleep", "1207"' ; sleep 0.5; for p in /proc/[0-9]*; do grep -qa '^sleep.1207' $p/cmdline 2>/dev/null && cat $p/winpid > "${sh(f)}"; done`,
  "Start-Process": (f) => `powershell -NoProfile -Command "(Start-Process ping -ArgumentList '-n 120 127.0.0.1' -WindowStyle Hidden -PassThru).Id" | tr -d '\\r' > "${sh(f)}"`,
  "cmd start": (f) => `cmd //c 'start /b ping -n 120 127.0.0.1' >/dev/null 2>&1; sleep 0.5; powershell -NoProfile -Command "(Get-Process ping | Sort-Object StartTime | Select-Object -Last 1).Id" | tr -d '\\r' > "${sh(f)}"`,
  "a detached process of Node": (f) => `node -e 'const c=require("child_process").spawn("ping",${PING},{detached:true,stdio:"ignore",windowsHide:true});require("fs").writeFileSync(process.argv[1],String(c.pid));c.unref()' "${sh(f)}"`,
};

describe.skipIf(!onWindows)("on Windows", () => {
  const run = (command: string, extra: { timeout?: number; signal?: AbortSignal; keep?: (j: ProcessJob) => void } = {}) =>
    createBashTool({ cwd, ...(extra.keep ? { keepJob: extra.keep } : {}) }).execute("1", { command, ...(extra.timeout ? { timeout: extra.timeout } : {}) }, extra.signal);

  test("it is Git Bash with its own programs, in the folder of the session", async () => {
    const out = text(await run(`uname -s; type -p bash find sort git; pwd -W; echo ~; echo "[$-]"`));
    expect(out).toMatch(/^MINGW64_NT/);
    expect(out).toContain("/usr/bin/bash\n/usr/bin/find\n/usr/bin/sort\n/mingw64/bin/git\n");
    expect(out).toContain(sh(cwd));
  });

  test("Cyrillic of Unix and of Windows programs, file names, quotes, long commands", async () => {
    await writeFile(join(cwd, "файл ё.txt"), "строка\n");
    expect(text(await run(`ls; cat 'файл ё.txt'; echo "a b" 'c*' "d\\"e" \\$x`))).toBe(`файл ё.txt\nстрока\na b c* d"e $x\n`);
    expect(text(await run(`cmd //c 'echo привет'; powershell -NoProfile -Command "'пока'"; node -p '"узел"'`)).replaceAll("\r", "")).toBe("привет\nпока\nузел\n");
    const long = "ы".repeat(40_000);
    expect(text(await run(`x='${long}'; echo \${#x}`))).toBe("40000\n");
  });

  test("exit codes; stdin is empty and holds nobody up", async () => {
    await expect(run("exit 7")).rejects.toThrow("exited with code 7");
    await expect(run("cmd //c exit 3")).rejects.toThrow("exited with code 3");
    await expect(run("no-such-program")).rejects.toThrow("exited with code 127");
    await expect(run("if then")).rejects.toThrow("syntax error");
    expect(text(await run(`cat; read x; echo "[$x]"; node -e 'process.stdin.on("data",()=>{}).on("end",()=>console.log("end"))'; echo "\${__gremlin-unset}"`, { timeout: 20 }))).toBe("[]\nend\nunset\n");
  });

  test("a bash.exe, git.exe or chcp.com of the project is never started", async () => {
    for (const name of ["bash.exe", "git.exe", "chcp.com", "taskkill.exe", "cmd.exe"]) await writeFile(join(cwd, name), "not a program");
    await mkdir(join(cwd, "usr", "bin"), { recursive: true });
    await writeFile(join(cwd, "usr", "bin", "bash.exe"), "not a program");
    expect(text(await run("git --version; bash -c 'echo inner'"))).toMatch(/^git version .*windows.*\ninner\n$/);
  });

  test("the text of a command reaches bash as it is; `.` in PATH gives no program of the project", async () => {
    expect(text(await run(`pwd>'a;echo HIDDEN'; ls; echo '*' '@x' "it's" 'a\\b'`))).toBe("a;echo HIDDEN\n* @x it's a\\b\n");
    await writeFile(join(cwd, "gremlin-own"), "#!/bin/sh\necho project\n");
    const key = Object.keys(process.env).find((k) => k.toLowerCase() === "path")!;
    const before = process.env[key];
    process.env[key] = `.;;${before}`;
    try {
      await expect(run("gremlin-own")).rejects.toThrow("exited with code 127");
    } finally {
      process.env[key] = before;
    }
  });

  test("no startup file of the environment and no setting of MSYS reaches a command", async () => {
    await writeFile(join(cwd, "env.sh"), "echo STARTUP\n");
    const set = { BASH_ENV: sh(join(cwd, "env.sh")), ENV: sh(join(cwd, "env.sh")), MSYS_NO_PATHCONV: "1", MSYS2_ARG_CONV_EXCL: "*", MSYS: "winsymlinks:lnk" };
    const before = Object.fromEntries(Object.keys(set).map((k) => [k, process.env[k]]));
    Object.assign(process.env, set);
    try {
      // `//c` is `/c` for cmd only while MSYS changes arguments.
      expect(text(await run(`cmd //c 'echo ok'; bash -c 'echo inner'; sh -c 'echo posix'; printenv BASH_ENV ENV MSYS MSYS_NO_PATHCONV MSYS2_ARG_CONV_EXCL; true`)).replaceAll("\r", "")).toBe("ok\ninner\nposix\n");
    } finally {
      for (const [k, v] of Object.entries(before)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  });

  test("the terminal's holder: the shell's exit code, and what it left ends with it", async () => {
    const file = join(cwd, "pid");
    const git = gitForWindows()!;
    const child = spawn(process.execPath, [join(import.meta.dir, "bin.ts"), "terminal", cwd, git.bash, "-c", `export PATH=/usr/bin; sleep 120 & ${savePid("$!", file)}; exit 5`], { stdio: "ignore", windowsHide: true });
    const code = await new Promise((r) => child.once("exit", r));
    expect(code).toBe(5);
    expect(await gone(await pidIn(file))).toBe(true);
  });

  for (const [name, command] of Object.entries(ESCAPES)) {
    test(`${name}: lives on after the command, ends with its job`, async () => {
      const file = join(cwd, "pid");
      const kept: ProcessJob[] = [];
      await run(`${command(file)}; true`, { keep: (j) => kept.push(j), timeout: 30 });
      const pid = await pidIn(file);
      expect(alive(pid)).toBe(true);
      expect(kept.length).toBe(1);
      expect(kept[0]!.alive()).toBe(true);
      kept[0]!.kill();
      expect(await gone(pid)).toBe(true);
      expect(kept[0]!.alive()).toBe(false);
      kept[0]!.close();
    }, 40_000);

    test(`${name}: ends with a timeout and a stop of the command`, async () => {
      const file = join(cwd, "pid");
      const stop = new AbortController();
      const running = run(`${command(file)}; sleep 60`, { signal: stop.signal });
      running.catch(() => {});
      const pid = await pidIn(file);
      expect(alive(pid)).toBe(true);
      stop.abort();
      await expect(running).rejects.toThrow("Command aborted");
      expect(await gone(pid)).toBe(true);
    }, 40_000);
  }

  test("the daemon killed: what its commands left and what still runs ends", async () => {
    const [left, running] = [join(cwd, "left"), join(cwd, "running")];
    const script = join(cwd, "daemon.ts");
    await writeFile(
      script,
      `import { createBashTool } from ${JSON.stringify(join(import.meta.dir, "tools/bash.ts"))};
const keep = [];
const bash = createBashTool({ cwd: ${JSON.stringify(cwd)}, keepJob: (j) => keep.push(j) });
await bash.execute("1", { command: ${JSON.stringify(`nohup sleep 120 >/dev/null 2>&1 & ${savePid("$!", "left")}`)} });
void bash.execute("2", { command: ${JSON.stringify(`sleep 120 & ${savePid("$!", "running")}; sleep 100`)} });
await Bun.sleep(60000);`,
    );
    const daemon = spawn(process.execPath, [script], { stdio: "ignore", windowsHide: true });
    const pids = [await pidIn(left), await pidIn(running)];
    expect(pids.map(alive)).toEqual([true, true]);
    daemon.kill("SIGKILL");
    for (const pid of pids) expect(await gone(pid)).toBe(true);
  }, 30_000);
});
