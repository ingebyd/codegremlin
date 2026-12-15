// @vitest-environment node
// WIN-245: what the app does differently on Windows and what stays as it was on macOS.
import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, test, vi } from "vitest";
import { GIT_FOR_WINDOWS_URL, type GitForWindows } from "@code-gremlin/client/node";
import { GIT_DOWNLOAD_URL, WINDOWS_TITLEBAR_HEIGHT } from "../shared/api";
import { CliCommand } from "./cliCommand";
import { openAsText } from "./openFile";
import { macos, windows, windowsShell } from "./platform";
import { TerminalManager, type PtyLike, type TerminalOwner } from "./terminals";

test("macOS: the traffic lights, the app's own menu and every feature", () => {
  expect(macos.frame(true)).toEqual({ titleBarStyle: "hiddenInset", trafficLightPosition: { x: 19, y: 22 } });
  expect(macos.switches).toEqual([]);
  expect(macos.menu).toBe("app");
  expect(macos.daemonExecutable).toBe("code-gremlin-daemon");
  expect(macos.has).toEqual({ updates: true, cliCommand: true });
  const win = { setBackgroundColor: vi.fn(), setTitleBarOverlay: vi.fn() };
  macos.retheme(win, false);
  expect(win.setBackgroundColor).toHaveBeenCalledWith("#ebebe9");
  expect(win.setTitleBarOverlay).not.toHaveBeenCalled();
});

test("Windows: the system's buttons over the page in the colors of the theme, as high as the strip the page keeps", () => {
  // Without it «restore» does nothing on a tablet.
  expect(windows.switches).toEqual([["top-chrome-touch-ui", "disabled"]]);
  expect(windows.frame(true)).toEqual({ titleBarStyle: "hidden", titleBarOverlay: { color: "#232326", symbolColor: "#ededed", height: WINDOWS_TITLEBAR_HEIGHT } });
  const win = { setBackgroundColor: vi.fn(), setTitleBarOverlay: vi.fn() };
  windows.retheme(win, false);
  expect(win.setBackgroundColor).toHaveBeenCalledWith("#ebebe9");
  expect(win.setTitleBarOverlay).toHaveBeenCalledWith({ color: "#ebebe9", symbolColor: "#2a2a2e", height: WINDOWS_TITLEBAR_HEIGHT });

  const tokens = readFileSync(new URL("../renderer/src/styles/tokens.css", import.meta.url), "utf8");
  expect(tokens).toContain(`--titlebar-h: ${WINDOWS_TITLEBAR_HEIGHT + 1}px;`);
  // The glyphs are `text-1` of each theme, the strip is `bg`.
  for (const line of ["--text-1: #ededed;", "--text-1: #2a2a2e;", "--bg: #232326;", "--bg: #ebebe9;"]) expect(tokens).toContain(line);
});

test("Windows: a file opens in Notepad by its full path, never by its kind", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gremlin-platform-"));
  try {
    const file = join(dir, "run.cmd");
    await writeFile(file, "echo hi\n");
    const run = vi.fn();
    expect(await openAsText(file, run, windows.textEditor)).toBe(true);
    const [command, args] = run.mock.calls[0]!;
    expect(command).toMatch(/^[A-Za-z]:\\.*\\System32\\notepad\.exe$/);
    expect(args).toEqual([file]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("macOS: the terminal runs the user's login shell and ends it by signals", () => {
  const shell = macos.shell(["daemon"], "/");
  expect(shell).toMatchObject({ args: ["-l"], env: { TERM: "xterm-256color" } });
  expect(shell.file.startsWith("/")).toBe(true);
  expect(shell.gitMissing).toBeUndefined();
  const pty = { kill: vi.fn() } as unknown as PtyLike;
  macos.endShell(pty, false);
  macos.endShell(pty, true);
  expect(vi.mocked(pty.kill).mock.calls).toEqual([["SIGHUP"], ["SIGKILL"]]);
});

test("Windows: the terminal runs Git Bash in the session's folder; without Git it is PowerShell and says so", () => {
  const git: GitForWindows = { root: "C:\\Git", bash: "C:\\Git\\usr\\bin\\bash.exe", git: "C:\\Git\\cmd\\git.exe", path: ["C:\\Git\\mingw64\\bin", "C:\\Git\\usr\\bin"], msystem: "MINGW64" };
  const daemon = ["C:\\app\\daemon.exe"] as [string];
  const shell = windowsShell(git, daemon, "D:\\work", { Path: "C:\\Windows", HOME: "D:\\home", ELECTRON_RUN_AS_NODE: "1" });
  expect(shell).toMatchObject({ file: daemon[0], args: ["terminal", "D:\\work", git.bash, "--login", "-i"], cwd: "C:\\app", name: "bash" });
  // The user's own HOME, the language left to the profile, one PATH.
  expect(shell.env).toMatchObject({ PATH: "C:\\Git\\mingw64\\bin;C:\\Git\\usr\\bin;C:\\Windows", HOME: "D:\\home", MSYSTEM: "MINGW64", CHERE_INVOKING: "1", TERM: "xterm-256color" });
  for (const gone of ["LANG", "Path", "ELECTRON_RUN_AS_NODE"]) expect(Object.keys(shell.env)).not.toContain(gone);
  const none = windowsShell(null, daemon, "D:\\work", { Path: "C:\\Windows" });
  expect(none).toMatchObject({ file: daemon[0], name: "PowerShell", gitMissing: true });
  expect(none.args.slice(3)).toEqual(["-NoLogo"]);
  expect(none.args[2]).toMatch(/^[A-Z]:\\.*\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe$/i);
  const manager = new TerminalManager({ spawn: () => ({ pid: 1, onData: () => ({ dispose() {} }), onExit: () => ({ dispose() {} }) }) as unknown as PtyLike, folderOf: () => "/", shell: () => none });
  const owner: TerminalOwner = { id: 1, isDestroyed: () => false, send: () => {} };
  expect(manager.open(owner, "s1", 80, 24)).toEqual({ ok: true, id: "t1", shell: "PowerShell", folder: "/", gitMissing: true });
});

test("Windows: a shell ends by its console, never by a pid that may be another program's", () => {
  const console = (ready: boolean) => ({ pid: process.pid, kill: vi.fn(), _isReady: ready, _agent: { kill: vi.fn(), outSocket: { destroy: vi.fn() }, _conoutSocketWorker: { dispose: vi.fn() } } });
  const calls = ({ kill, _agent: a }: ReturnType<typeof console>) => [kill, a.kill, a.outSocket.destroy, a._conoutSocketWorker.dispose].map((f) => f.mock.calls.length);
  const end = (pty: ReturnType<typeof console>, force: boolean) => windows.endShell(pty as unknown as PtyLike, force);
  const open = console(true);
  end(open, false);
  expect(calls(open)).toEqual([1, 0, 0, 0]);
  // The console is closed once; what is still open of it is the end of its output.
  end(open, true);
  expect(calls(open)).toEqual([1, 0, 1, 0]);
  // Before the first output node-pty would put `kill` off until it comes.
  const silent = console(false);
  end(silent, false);
  expect(calls(silent)).toEqual([0, 1, 0, 0]);
  windows.releaseShell(silent as unknown as PtyLike);
  expect(calls(silent)).toEqual([0, 1, 0, 1]);
});

test("Windows: node-pty still has the parts the app uses past its interface", () => {
  const lib = dirname(createRequire(import.meta.url).resolve("node-pty"));
  const source = (file: string) => readFileSync(join(lib, file), "utf8");
  for (const part of ["_this._isReady = true", "_this._agent = new", "_this._socket = _this._agent.outSocket"]) expect(source("windowsTerminal.js")).toContain(part);
  for (const part of ["_this._conoutSocketWorker.dispose()", "WindowsPtyAgent.prototype.kill"]) expect(source("windowsPtyAgent.js")).toContain(part);
});

test("the page names the same address for Git as the daemon", () => {
  expect(GIT_DOWNLOAD_URL).toBe(GIT_FOR_WINDOWS_URL);
});

test("a system without the `gremlin` command: off, and nothing is installed or removed", async () => {
  const cli = new CliCommand({ supported: false, home: "/nonexistent", bundle: null, version: "1.0.0", shellPath: async () => "", teamId: async () => null });
  expect(await cli.state()).toEqual({ state: "disabled", reason: "system" });
  expect(await cli.install()).toEqual({ ok: false, code: "system" });
  expect(await cli.remove()).toEqual({ ok: false, code: "system" });
});
