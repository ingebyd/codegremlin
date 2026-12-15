// One shell's screen in the «Терминал» tab (PANEL-094): an xterm.js terminal that outlives the tab. Its element
// moves into the tab while the tab shows this shell and out of it otherwise, so the scrollback stays when the
// user looks at another shell, another tab or another session. Colors come from the theme's tokens.
import { FitAddon } from "@xterm/addon-fit";
import { Terminal, type ITheme } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";

export interface TerminalView {
  /** Shows the screen in `container` (the first time it opens there) and fits it. */
  attach(container: HTMLElement): void;
  detach(): void;
  /** Fits the screen to its container; a new size goes to `onResize`. */
  fit(): void;
  /** `done` once xterm has parsed it (flow control). */
  write(data: string, done?: () => void): void;
  focus(): void;
  /** Colors again from the tokens (the theme changed). */
  retheme(): void;
  dispose(): void;
}

const css = (style: CSSStyleDeclaration, name: string, fallback: string) => style.getPropertyValue(name).trim() || fallback;

function themeFromTokens(): ITheme {
  const st = getComputedStyle(document.documentElement);
  const v = (name: string, fallback: string) => css(st, name, fallback);
  const colors = {
    black: v("--term-black", "#3a3a3f"),
    red: v("--term-red", "#d97c7f"),
    green: v("--term-green", "#6fbf8e"),
    yellow: v("--term-yellow", "#e2a64b"),
    blue: v("--term-blue", "#86a8ff"),
    magenta: v("--term-magenta", "#b89af0"),
    cyan: v("--term-cyan", "#5fbfcf"),
    white: v("--term-white", "#d4d4d8"),
  };
  return {
    background: v("--sunken", "#19191c"),
    foreground: v("--text-1", "#ededed"),
    cursor: v("--text-2", "#a1a1a6"),
    cursorAccent: v("--sunken", "#19191c"),
    selectionBackground: v("--selection", "#86a8ff40"),
    ...colors,
    brightBlack: v("--text-3", "#808086"),
    brightRed: colors.red,
    brightGreen: colors.green,
    brightYellow: colors.yellow,
    brightBlue: colors.blue,
    brightMagenta: colors.magenta,
    brightCyan: colors.cyan,
    brightWhite: v("--text-1", "#ededed"),
  };
}

export interface TerminalViewEvents {
  /** What the user typed or pasted. */
  onInput(data: string): void;
  /** The screen's size in cells changed (the pty follows). */
  onResize(cols: number, rows: number): void;
}

export function createTerminalView({ onInput, onResize }: TerminalViewEvents): TerminalView {
  const mono = getComputedStyle(document.documentElement).getPropertyValue("--mono").trim() || "monospace";
  const windows = window.agent?.platform === "windows";
  const term = new Terminal({
    fontFamily: mono,
    fontSize: 12,
    lineHeight: 1.3,
    cursorBlink: true,
    scrollback: 5000,
    allowProposedApi: false,
    macOptionClickForcesSelection: true,
    theme: themeFromTokens(),
    // The Windows console wraps and redraws lines by itself: xterm follows it. Any build of Windows 11 will do.
    ...(windows ? { windowsPty: { backend: "conpty" as const, buildNumber: 22000 } } : {}),
  });
  // Ctrl+C copies a selection and Ctrl+V pastes, as in the terminals of Windows; on macOS those are ⌘C and ⌘V.
  if (windows) {
    term.attachCustomKeyEventHandler((e) => {
      if (!e.ctrlKey || e.altKey || e.metaKey) return true;
      if (e.code === "KeyV") return false;
      if (e.code !== "KeyC" || !term.hasSelection()) return true;
      // After the page copied it: the next Ctrl+C interrupts again.
      if (e.type === "keydown") setTimeout(() => term.clearSelection());
      return false;
    });
  }
  const fitAddon = new FitAddon();
  term.loadAddon(fitAddon);
  term.onData(onInput);
  const host = document.createElement("div");
  host.style.width = "100%";
  host.style.height = "100%";
  let opened = false;
  let last = { cols: term.cols, rows: term.rows };

  const fit = () => {
    if (!opened || !host.isConnected) return;
    try {
      fitAddon.fit();
    } catch {
      return;
    }
    if (term.cols === last.cols && term.rows === last.rows) return;
    last = { cols: term.cols, rows: term.rows };
    onResize(last.cols, last.rows);
  };

  return {
    attach(container) {
      if (host.parentElement !== container) container.appendChild(host);
      if (!opened) {
        term.open(host);
        opened = true;
        // Geist Mono may still be loading: measure the cells again once it is there.
        void document.fonts?.ready.then(() => {
          term.options.fontFamily = mono;
          fit();
        });
      }
      fit();
      term.refresh(0, term.rows - 1);
    },
    detach() {
      host.remove();
    },
    fit,
    write: (data, done) => term.write(data, done),
    focus: () => term.focus(),
    retheme() {
      term.options.theme = themeFromTokens();
    },
    dispose() {
      host.remove();
      term.dispose();
    },
  };
}
