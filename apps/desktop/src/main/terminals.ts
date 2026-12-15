// The «Терминал» tab (PANEL-094, DESIGN-SPEC 8.3): the user's own shells in a session's folder. Each is a
// pty in main running `$SHELL` (zsh when unset) as a login shell, on Windows Git Bash (platform.ts); the window that opened it gets its output
// and is the only one that may type into it, resize or close it. The agent never sees these shells.
//
// A shell ends when its tab is closed, when its window is closed or reloads, when its session is deleted
// and when the app quits. The folder comes from main's own daemon connection (the session's `cwd`: its
// worktree, its folder, or the folder of a session without one), never from the page.
import { accessSync, constants, statSync } from "node:fs";
import { userInfo } from "node:os";
import { basename, isAbsolute } from "node:path";
import { programEnv } from "@code-gremlin/client/node";
import { IPC, TERMINAL_LIMITS, type TerminalOpenResult } from "../shared/api";

/** The parts of a node-pty `IPty` the manager uses. */
export interface PtyLike {
  readonly pid: number;
  onData(listener: (data: string) => void): { dispose(): void };
  onExit(listener: (e: { exitCode: number; signal?: number }) => void): { dispose(): void };
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(signal?: string): void;
  pause(): void;
  resume(): void;
}

export interface PtySpawnOptions {
  name: string;
  cwd: string;
  cols: number;
  rows: number;
  env: Record<string, string>;
}

export type SpawnPty = (file: string, args: string[], options: PtySpawnOptions) => PtyLike;

/** The window a shell belongs to: its output and exit go there. */
export interface TerminalOwner {
  readonly id: number;
  isDestroyed(): boolean;
  send(channel: string, ...args: unknown[]): void;
}

export interface TerminalManagerDeps {
  spawn: SpawnPty;
  /** The folder of a session (its `cwd`), or null when main does not know the session. */
  folderOf(sessionId: string): string | null;
  /** The shell to run in `folder`. */
  shell(folder: string): TerminalShell;
  /** Asks a shell to end (`force`: it did not). Default: `signalShell`. */
  end?(pty: PtyLike, force: boolean): void;
  /** A shell exited. */
  release?(pty: PtyLike): void;
  /** After it was asked to end, how long a shell has before `force`. */
  killAfterMs?: number;
}

export interface TerminalShell {
  /** An absolute path. */
  file: string;
  args: string[];
  env: Record<string, string>;
  /** What its tab is called. */
  name: string;
  gitMissing?: true;
  /** The folder `file` starts in (default: the session's). */
  cwd?: string;
}

interface Shell {
  id: string;
  sessionId: string;
  owner: TerminalOwner;
  pty: PtyLike;
  exited: boolean;
  killTimer: ReturnType<typeof setTimeout> | null;
  exitPromise: Promise<void>;
  /** Output sent to the window that its screen has not acknowledged yet (characters). */
  unacked: number;
  paused: boolean;
}

/**
 * Flow control: output goes to the window until this much waits for the screen's acknowledgement, then the
 * pty pauses (the program writing blocks) until the screen catches up below `low`.
 */
export const TERMINAL_FLOW = { high: 1 << 20, low: 1 << 18 } as const;

const clampSize = (n: unknown, max: number): number | null =>
  typeof n === "number" && Number.isFinite(n) ? Math.min(max, Math.max(1, Math.floor(n))) : null;

export class TerminalManager {
  private shells = new Map<string, Shell>();
  private next = 0;
  private closed = false;

  constructor(private readonly deps: TerminalManagerDeps) {}

  open(owner: TerminalOwner, sessionId: unknown, cols: unknown, rows: unknown): TerminalOpenResult {
    if (this.closed) return { ok: false, code: "spawn_failed", detail: "the app is quitting" };
    if (typeof sessionId !== "string" || !sessionId) return { ok: false, code: "session_unknown" };
    const folder = this.deps.folderOf(sessionId);
    if (folder === null) return { ok: false, code: "session_unknown" };
    if (!isAbsolute(folder) || !isDirectory(folder)) return { ok: false, code: "folder_missing", detail: folder };
    const c = clampSize(cols, TERMINAL_LIMITS.cols) ?? 80;
    const r = clampSize(rows, TERMINAL_LIMITS.rows) ?? 24;
    const { file, args, env, name, gitMissing, cwd = folder } = this.deps.shell(folder);
    let pty: PtyLike;
    try {
      pty = this.deps.spawn(file, args, { name: "xterm-256color", cwd, cols: c, rows: r, env });
    } catch (err) {
      return { ok: false, code: "spawn_failed", detail: err instanceof Error ? err.message : String(err) };
    }
    const id = `t${++this.next}`;
    let resolveExit!: () => void;
    const shell: Shell = { id, sessionId, owner, pty, exited: false, killTimer: null, exitPromise: new Promise((r) => (resolveExit = r)), unacked: 0, paused: false };
    this.shells.set(id, shell);
    pty.onData((data) => {
      if (owner.isDestroyed()) return;
      owner.send(IPC.terminalData, id, data);
      shell.unacked += data.length;
      if (!shell.paused && shell.unacked > TERMINAL_FLOW.high) {
        shell.paused = true;
        pty.pause();
      }
    });
    pty.onExit(({ exitCode }) => {
      shell.exited = true;
      if (shell.killTimer) clearTimeout(shell.killTimer);
      this.shells.delete(id);
      try {
        this.deps.release?.(pty);
      } catch {
        // Nothing of it is left.
      }
      if (!owner.isDestroyed()) owner.send(IPC.terminalExit, id, exitCode);
      resolveExit();
    });
    return { ok: true, id, shell: name, folder, ...(gitMissing ? { gitMissing } : {}) };
  }

  /** A shell of `owner`, or none: a window never reaches another window's shells. */
  private of(owner: TerminalOwner, id: unknown): Shell | null {
    const shell = typeof id === "string" ? this.shells.get(id) : undefined;
    return shell && shell.owner.id === owner.id && !shell.exited ? shell : null;
  }

  write(owner: TerminalOwner, id: unknown, data: unknown): void {
    if (typeof data !== "string" || data.length > TERMINAL_LIMITS.input) return;
    this.of(owner, id)?.pty.write(data);
  }

  /** The screen has taken in `count` characters of output: a paused shell goes on once it caught up. */
  ack(owner: TerminalOwner, id: unknown, count: unknown): void {
    if (typeof count !== "number" || !Number.isFinite(count) || count <= 0) return;
    const shell = this.of(owner, id);
    if (!shell) return;
    shell.unacked = Math.max(0, shell.unacked - count);
    if (shell.paused && shell.unacked < TERMINAL_FLOW.low) {
      shell.paused = false;
      shell.pty.resume();
    }
  }

  resize(owner: TerminalOwner, id: unknown, cols: unknown, rows: unknown): void {
    const c = clampSize(cols, TERMINAL_LIMITS.cols);
    const r = clampSize(rows, TERMINAL_LIMITS.rows);
    if (c === null || r === null) return;
    const shell = this.of(owner, id);
    if (!shell) return;
    try {
      shell.pty.resize(c, r);
    } catch {
      // The shell is exiting: its exit event follows.
    }
  }

  close(owner: TerminalOwner, id: unknown): void {
    const shell = this.of(owner, id);
    if (shell) this.kill(shell);
  }

  /** The window closed or loads another page: its shells end. */
  closeOwner(ownerId: number): void {
    for (const shell of this.shells.values()) if (shell.owner.id === ownerId) this.kill(shell);
  }

  /** The sessions the daemon has now: shells of a session that is gone (deleted) end. */
  retainSessions(sessionIds: ReadonlySet<string>): void {
    for (const shell of this.shells.values()) if (!sessionIds.has(shell.sessionId)) this.kill(shell);
  }

  /** The session is about to be deleted: its shells end, in every window, also those whose tab is closed already. Resolves once they have exited, or after `waitMs`. */
  async closeSession(sessionId: unknown, waitMs = 3000): Promise<void> {
    const all = [...this.shells.values()].filter((s) => s.sessionId === sessionId);
    for (const shell of all) this.kill(shell);
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([Promise.all(all.map((s) => s.exitPromise)), new Promise((r) => (timer = setTimeout(r, waitMs)))]);
    clearTimeout(timer);
  }

  /** The app quits: every shell ends, and no new one opens. Resolves once they have exited. */
  closeAll(): Promise<void> {
    this.closed = true;
    const all = [...this.shells.values()];
    for (const shell of all) this.kill(shell);
    return Promise.all(all.map((s) => s.exitPromise)).then(() => {});
  }

  get size(): number {
    return this.shells.size;
  }

  private kill(shell: Shell): void {
    if (shell.exited || shell.killTimer) return;
    const end = (force: boolean) => {
      if (shell.exited) return;
      try {
        (this.deps.end ?? signalShell)(shell.pty, force);
      } catch {
        // Already gone.
      }
    };
    end(false);
    shell.killTimer = setTimeout(() => end(true), this.deps.killAfterMs ?? 2000);
    shell.killTimer.unref?.();
  }
}

/** SIGHUP, as a closed terminal does (the shell passes it to its jobs); SIGKILL if it is still there later. */
export function signalShell(pty: PtyLike, force: boolean): void {
  pty.kill(force ? "SIGKILL" : "SIGHUP");
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function isExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** The user's shell: `$SHELL`, else the account's, else zsh. */
export function userShell(env: NodeJS.ProcessEnv = process.env): string {
  const candidates = [env.SHELL, safeAccountShell(), "/bin/zsh", "/bin/sh"];
  for (const c of candidates) if (c && isAbsolute(c) && isExecutable(c)) return c;
  return "/bin/sh";
}

function safeAccountShell(): string | undefined {
  try {
    return userInfo().shell ?? undefined;
  } catch {
    return undefined;
  }
}

/** The user's shell as a login shell. */
export function loginShell(): TerminalShell {
  const file = userShell();
  return { file, args: ["-l"], env: terminalEnv(), name: basename(file) };
}

/**
 * Environment of a shell: the app's own, without Electron's variables and the daemon's (its token), with a terminal type and colors, and
 * a UTF-8 locale when the app was started from Finder without one.
 */
export function terminalEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(programEnv(env))) {
    if (k.startsWith("ELECTRON_")) continue;
    out[k] = v;
  }
  out.TERM = "xterm-256color";
  out.COLORTERM = "truecolor";
  out.TERM_PROGRAM = "CodeGremlin";
  if (!out.LANG && !out.LC_ALL && !out.LC_CTYPE) out.LANG = "en_US.UTF-8";
  return out;
}
