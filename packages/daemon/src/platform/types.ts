// What differs between the systems the daemon runs on (WIN-245): one `HostPlatform` per system, posix.ts for macOS and
// windows.ts, picked once in index.ts. The rest of the code asks `platform` and has no system checks of its own.
// Node APIs only: Electron main uses it too (through @code-gremlin/client/node).
import type { ChildProcess } from "node:child_process";
import type { FileHandle } from "node:fs/promises";
import type { CommandRules } from "./commands.ts";

/** A daemon to stop: its pid and token (`daemon.json`), and the child process when this process started it. */
export interface DaemonTarget {
  pid: number;
  token: string;
  child?: Pick<ChildProcess, "kill">;
}

/** Whether an address of this computer (its adapter's name, the address) is on a Wi-Fi or cable adapter. */
export type OnLanCard = (adapter: string, address: string) => boolean;

/**
 * Paths of the system (WIN-246): what one means, where it leads, which of them are the same file. A path from a model,
 * a client, a config file or git goes through `resolve` or `canonical` first; after that it is in the system's own form.
 */
export interface PathRules {
  /** An example of a full path, for texts the model reads. */
  readonly example: string;
  /**
   * The path a file tool works on: `path` in the system's form, from the folder `cwd` when relative. As written
   * otherwise: no disk access, never throws; `unusable` tells whether the result may be used.
   */
  resolve(cwd: string, path: string): string;
  /** Whether `path` is full: it means one place whatever the folder. */
  isFull(path: string): boolean;
  /** Why no file may be read or written at the resolved `path` (a device, a stream, a name the system changes), for the model; null: fine. */
  unusable(path: string): string | null;
  /** A resolved path on a computer other than the one `near` is on: looking at it already talks to that computer. */
  remote(path: string, near: string): boolean;

  /** The name a new file gets for `name` (one name, no folders): what this system cannot have in it is replaced. */
  fileName(name: string): string;
  /** `path` with `/` between its parts (a path below a folder, as git and the canvas write it). */
  slashes(path: string): string;
  /** A folder without the slash at its end; a root keeps it. */
  trim(path: string): string;
  /** The same key: the same path, as far as the text tells. */
  key(path: string): string;
  /** Whether `path` is `folder` or below it, both of them real paths (the case counts: a Windows folder may tell `A` from `a`). */
  inside(path: string, folder: string): boolean;
  /** The same for paths as somebody wrote them: never enough to let a file through. */
  insideAsWritten(path: string, folder: string): boolean;

  /**
   * The one spelling a folder is kept and compared by (a picked folder, a folder git names): on Windows native slashes
   * and the case the disk has (a promise: the disk is asked); as given, at once, where paths have one spelling, and as
   * far as the text tells when the folder is not there.
   */
  canonical(path: string): string | Promise<string>;
  /** `realpath`, with the case the disk has. */
  real(path: string): Promise<string>;
  realSync(path: string): string;
  /** The real path of an absolute path, each link followed before a later `..` applies; throws when a part is not there. */
  followSync(path: string): string;

  /** Where `path` really leads: see permissions/paths.ts, whose functions ask these. */
  physical(path: string): Promise<string>;
  /** The same, or null where finding out would talk to a computer other than the one `near` is on, or nobody can tell (Windows). */
  physicalNear(path: string, near: string): Promise<string | null>;
  gitMetadata(path: string, cwd: string): Promise<string | null>;
  outside(path: string, cwd: string, root: string): Promise<string | null>;
  protectedPlace(path: string, cwd: string, roots: readonly string[], ancestors: boolean): Promise<string | null>;
  /** Stores of the user's credentials of this system only, relative to the home folder (a chat's protected places). */
  readonly credentials: readonly string[];
}

/**
 * Everything one command started, kept together by the system whatever it does: it leaves the group or the console, the
 * process that started it ends (Windows: a Job Object, windows-jobs.ts). It ends with the daemon, also a killed one.
 */
export interface ProcessJob {
  /** Ends all of it now. */
  kill(): void;
  /** Whether a process of it still runs. */
  alive(): boolean;
  /** Whether every process that listens on TCP `port` is of it (false: none listens); null when the system did not tell. */
  listens(port: number): boolean | null;
  /** Ends what is left of it and gives it back to the system. */
  close(): void;
}

/** A shell that runs a command. `job` is null where the system has none: the process group stands for it (macOS). */
export interface ShellProcess {
  child: ChildProcess;
  job: ProcessJob | null;
}

/**
 * A program of the daemon and what it started, held from its start on. Nothing is looked up by a pid or a parent's pid when
 * it ends: Windows gives the number of an ended process to another one, and a process keeps the number of an ended parent.
 */
export interface ProcessGroup {
  /** Ends all of it. Never throws. */
  end(signal: NodeJS.Signals): void;
  /** The program is done: what it left in the background goes on. */
  release(): void;
}

export interface HostPlatform {
  readonly paths: PathRules;
  /** What a command line means to the permission check (WIN-248). */
  readonly commands: CommandRules;

  /**
   * When process `pid` started, in ms (whole seconds, rounded down). Null when that cannot be told. `signal` ends the
   * helper program it asks.
   */
  processStartedAt(pid: number, signal?: AbortSignal): Promise<number | null>;

  /**
   * Asks a daemon to stop as a normal stop: it saves its sessions, frees daemon.json and the start lock and exits. True
   * when it was asked or is already gone (the caller waits for the process to end), false when it could not be asked.
   */
  stopDaemon(target: DaemonTarget): Promise<boolean>;
  /**
   * The daemon's side of `stopDaemon`: `stop` runs on every request. A promise resolves once requests can come, and
   * nothing is returned when they can at once.
   */
  onStopRequest(token: string, stop: (why: string) => void): Promise<void> | void;

  /** Options of `spawn` for a program that `groupOf` can end together with what it started. */
  readonly groupOptions: { detached?: boolean; windowsHide?: boolean };
  /** The group of a program just started with `groupOptions`: call it right after `spawn`. */
  groupOf(child: Pick<ChildProcess, "pid" | "kill">): ProcessGroup;

  /** Moves `from` over `to` in one step (a data file written aside, then put into place). */
  replaceFile(from: string, to: string): Promise<void>;
  replaceFileSync(from: string, to: string): void;
  /** Waits a moment for a file another program keeps from being read; the read itself tells whether it still does. */
  readable(path: string): Promise<void>;
  /** Writes the whole file at `path` (a tool's write or edit). When it cannot, the file is as it was. */
  writeFile(path: string, content: string): Promise<void>;
  /** What a failed read or write of a file means on this system (held by another program, read-only), for the model; null: no more than the error says. */
  fileProblem(err: unknown, path: string): string | null;
  /**
   * Whether the modes of a file (0600) keep other users out. Where they do not, nothing may say that a file is
   * owner-only because of its mode: `protectHome` and `protectFile` close it.
   */
  readonly fileModes: boolean;
  /**
   * Closes the data folder `dir` and what is in it to other users where file modes do not (Windows, WIN-248), and gives the
   * user back the access a wrong list took. At the daemon's start, before anything is read there. What to tell the user.
   * In the daemon only (it needs Bun).
   */
  protectHome(dir: string): Promise<string[]>;
  /** The same for one file. What to tell the user, or null. */
  protectFile(path: string): Promise<string | null>;
  /**
   * Makes a new empty file only the user may open, for a key or a token: `mode` where modes count, an access list where
   * they do not. `open`: what to tell the user when others may open it all the same. Fails when there is such a file.
   */
  makePrivateFile(path: string, mode: number): Promise<{ file: FileHandle; open: string | null }>;
  /** For a launcher that may not open the data folder: gives the user access to it again, as far as the system lets them. */
  regainFolder(dir: string): Promise<void>;

  /** Which addresses of this computer the search on the local network starts from. May ask the system, then a promise. */
  lanCards(signal?: AbortSignal): OnLanCard | Promise<OnLanCard>;

  /** Options in front of every git command. */
  readonly gitOptions: readonly string[];
  /**
   * Whether an open file, or a program running in a folder, keeps the folder from being removed. Then what the daemon runs
   * in it stops first, and nothing is removed while something else holds it.
   */
  readonly openFilesHoldFolders: boolean;

  /**
   * Starts a command of the agent in bash, with no input and its output in pipes. On macOS it leads a process group.
   * Throws when it cannot run at all (`commandsUnavailable`); a bad `cwd` is the child's `error`. `project`: the folder
   * whose own files never serve as the shell (default: `cwd`).
   */
  startShell(command: string, opts: { cwd: string; project?: string; env?: NodeJS.ProcessEnv }): ShellProcess;
  /** Why shell commands cannot run on this computer now, for the model and the user (Windows without Git); null when they can. */
  commandsUnavailable(): string | null;
  /** The system and the shell of `bash` for the system prompt; `shell` is null where the system's name says enough. */
  readonly prompt: { system: string; shell: string | null };
  /** Puts a program just started, with all it starts from now on, in a job; null where there is none (macOS). */
  keepTogether(pid: number | undefined): ProcessJob | null;
  /**
   * What to spawn for program `name`, looked up in the PATH of `env` (the daemon's own by default). On Windows a full path,
   * since by name alone a file of the current folder comes first, or null when there is none. One in the project `outside`
   * does not count.
   */
  program(name: string, opts?: { env?: NodeJS.ProcessEnv; outside?: string }): string | null;
  /** As `program`, with its arguments, for what a user names in a config: on Windows also a script, through the interpreter it names. `env`: variables it needs on top. */
  launch(name: string, args: string[], env: NodeJS.ProcessEnv): { command: string; args: string[]; env?: Record<string, string> } | null;
  /** Whether versions from before the rename (data in `~/.coding-agent`, GUI-018) existed for this system. */
  readonly legacyData: boolean;
}
