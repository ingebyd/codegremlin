// What differs between the systems the app runs on (WIN-245): the window's frame, the menu, the daemon's file name and
// the parts a system does not have yet. One object per system, `desktopPlatform` for this one; the daemon's side is
// packages/daemon/src/platform. No Electron import: the tests read it as it is.
import type { BrowserWindowConstructorOptions, MenuItemConstructorOptions } from "electron";
import { homedir } from "node:os";
import { dirname, join } from "node:path/win32";
import { envValue, gitBashEnv, gitForWindows, type GitForWindows } from "@code-gremlin/client/node";
import { WINDOWS_TITLEBAR_HEIGHT } from "../shared/api";
import { loginShell, signalShell, terminalEnv, type PtyLike, type TerminalShell } from "./terminals";

/**
 * Origin of the native traffic lights (`trafficLightPosition` is the top-left of the close button's
 * frame). design.pen puts the first 12px light at x 18, y 22 of the window (window padding 8,
 * sidebar padding 4, title bar padding 6, light centered in the 32 tall title bar). An AppKit window
 * button is a 14x16 frame with the 12px circle 1px from its left and 2px from its top, hence 17, 20.
 * The user moved them 2 right and 2 down (Decisions 2026-11-20, GUI-015): 19, 22, the first circle at
 * x 20, y 24, centered on y 30. The lights stay here whatever the sidebar does (GUI-017, the user's decision): the collapsed chat
 * header and the floating sidebar lay out their rows around this point (`WindowLights` in the stand).
 */
export const TRAFFIC_LIGHTS = { x: 19, y: 22 } as const;

/** Window background before the page paints: `bg` of the current theme (styles/tokens.css). */
export const WINDOW_BG = { dark: "#232326", light: "#ebebe9" } as const;
/** Glyphs of the Windows window buttons: `text-1` of the theme. */
const BUTTON_GLYPHS = { dark: "#ededed", light: "#2a2a2e" } as const;

/** The parts of a window a theme change touches. */
interface ThemedWindow {
  setBackgroundColor(color: string): void;
  setTitleBarOverlay(options: { color: string; symbolColor: string; height: number }): void;
}

export interface DesktopPlatform {
  id: "macos" | "windows";
  /** Chromium switches, set before the app is ready. */
  switches: [name: string, value: string][];
  /** Title bar and window buttons of a new window. */
  frame(dark: boolean): BrowserWindowConstructorOptions;
  /** The theme changed: what the page does not paint follows. */
  retheme(win: ThemedWindow, dark: boolean): void;
  /** The app menu: the app's own template, or a fixed one where the window shows no menu and it only carries shortcuts. */
  menu: "app" | MenuItemConstructorOptions[];
  /** Name of the compiled daemon in the packaged app's resources (`daemon/`). */
  daemonExecutable: string;
  /** Opens a file in the system's text editor: never runs it, whatever its kind. */
  textEditor(path: string): { command: string; args: string[] };
  /** The shell of the «Терминал» tab in `folder` (WIN-247). `daemon`: the command that runs the daemon's entry (bin.ts). */
  shell(daemon: readonly [string, ...string[]], folder: string): TerminalShell;
  /** Ends a shell of that tab and what runs in it; `force`: it was asked and is still there. */
  endShell(pty: PtyLike, force: boolean): void;
  /** The shell exited: what node-pty keeps of it goes too. */
  releaseShell(pty: PtyLike): void;
  /** More options of node-pty. */
  ptyOptions: { useConptyDll?: boolean };
  /** Parts that work here. One that does not says so where it is used: a later task brings it (docs/prd/windows.md). */
  has: {
    /** In-app updates and the `gremlin` command (WIN-249). */
    updates: boolean;
    cliCommand: boolean;
  };
}

export const macos: DesktopPlatform = {
  id: "macos",
  switches: [],
  frame: () => ({ titleBarStyle: "hiddenInset", trafficLightPosition: TRAFFIC_LIGHTS }),
  retheme: (win, dark) => win.setBackgroundColor(dark ? WINDOW_BG.dark : WINDOW_BG.light),
  menu: "app",
  daemonExecutable: "code-gremlin-daemon",
  // `--` ends the options: a path never reads as one.
  textEditor: (path) => ({ command: "open", args: ["-t", "--", path] }),
  shell: () => loginShell(),
  endShell: signalShell,
  releaseShell: () => {},
  ptyOptions: {},
  has: { updates: true, cliCommand: true },
};

const system32 = (...parts: string[]) => join(process.env.SystemRoot || "C:\\Windows", "System32", ...parts);

/**
 * Git Bash as its own window starts it, in the session's folder; PowerShell when Git for Windows is missing. Either runs
 * under the daemon's `terminal` command, which keeps all it starts in a job: without it a program in the background would
 * outlive the tab.
 */
export function windowsShell(git: GitForWindows | null, daemon: readonly [string, ...string[]], folder: string, source: NodeJS.ProcessEnv = process.env): TerminalShell {
  const [file, ...args] = daemon;
  // Not in the session's folder: in development it is Bun, which reads the settings of the folder it starts in.
  const held = (...shell: string[]) => ({ file, args: [...args, "terminal", folder, ...shell], cwd: dirname(daemon.at(-1)!) });
  const env = terminalEnv(source);
  // Its profile takes the user's language from Windows.
  if (!source.LANG) delete env.LANG;
  if (!git) return { ...held(system32("WindowsPowerShell", "v1.0", "powershell.exe"), "-NoLogo"), env, name: "PowerShell", gitMissing: true };
  const bash = gitBashEnv(git, env, envValue(source, "HOME") || homedir());
  if (!source.LANG) delete bash.LANG;
  // A login shell would go to the home folder otherwise.
  return { ...held(git.bash, "--login", "-i"), env: { ...bash, CHERE_INVOKING: "1" }, name: "bash" };
}

/**
 * Parts of node-pty 1.1.0 on Windows its interface does not give (platform.test.ts checks they are there). Its `kill` waits
 * for the first output, which a profile that hangs never writes; and with the console host it brings it leaves the thread
 * that reads the output, with its pipe, running after the shell's own `exit`.
 */
interface ConsolePty extends PtyLike {
  _isReady: boolean;
  _agent: { kill(): void; outSocket: { destroy(): void }; _conoutSocketWorker: { dispose(): void } };
}
/** Consoles already closed: closing one twice would free it twice. */
const closedConsoles = new WeakSet<PtyLike>();

const overlay = (dark: boolean) => {
  const theme = dark ? "dark" : "light";
  return { color: WINDOW_BG[theme], symbolColor: BUTTON_GLYPHS[theme], height: WINDOWS_TITLEBAR_HEIGHT };
};

export const windows: DesktopPlatform = {
  id: "windows",
  // On a tablet without its keyboard Electron turns its touch layout on, where the «restore» button of a maximized
  // window is dead (win_caption_button_container.cc, seen in Electron 45.4.1).
  switches: [["top-chrome-touch-ui", "disabled"]],
  // The system's minimize, maximize and close buttons lie over the top right corner of the page, which keeps a strip for
  // them free (AppShell.module.css).
  frame: (dark) => ({ titleBarStyle: "hidden", titleBarOverlay: overlay(dark) }),
  retheme: (win, dark) => {
    win.setBackgroundColor(dark ? WINDOW_BG.dark : WINDOW_BG.light);
    win.setTitleBarOverlay(overlay(dark));
  },
  menu: [{ role: "fileMenu" }, { role: "editMenu" }, { role: "viewMenu" }, { role: "windowMenu" }],
  daemonExecutable: "code-gremlin-daemon.exe",
  textEditor: (path) => ({ command: system32("notepad.exe"), args: [path] }),
  shell: (daemon, folder) => windowsShell(gitForWindows(folder), daemon, folder),
  // The console host node-pty brings: it ends the process it started by its handle. Windows' own is closed by node-pty with
  // a list of pids, five seconds later when the console is already gone.
  ptyOptions: { useConptyDll: true },
  // There are no signals. The console closes, which ends the process that holds the shell's job (windows-terminal.ts does
  // not handle it), and the system ends the rest at once. Not by the pid: it may be another program's by now.
  endShell: (pty, force) => {
    const { _isReady: ready, _agent: agent } = pty as ConsolePty;
    if (!closedConsoles.has(pty)) {
      if (ready) pty.kill();
      else agent.kill();
      closedConsoles.add(pty);
    }
    // The program is gone, but the end of its output did not come.
    if (force) agent.outSocket.destroy();
  },
  releaseShell: (pty) => (pty as ConsolePty)._agent._conoutSocketWorker.dispose(),
  has: { updates: false, cliCommand: false },
};

export const desktopPlatform: DesktopPlatform = process.platform === "win32" ? windows : macos;
