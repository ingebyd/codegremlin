// Git for Windows (WIN-247): where its git.exe and its bash.exe are. Commands of the agent run in that bash and no other:
// `bash` found by name would be WSL's (System32\bash.exe, the WindowsApps alias), which is another system with other
// paths, or a file of the project. Node APIs only: the app's terminal uses it too.
import { spawnSync } from "node:child_process";
import { closeSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, extname, isAbsolute, join, normalize } from "node:path/win32";

/** Where to get Git for Windows. The app shows it as a link (apps/desktop, features/terminal/GitMissing.tsx). */
export const GIT_FOR_WINDOWS_URL = "https://git-scm.com/downloads/win";
export const GIT_MISSING_TEXT = `Commands run in Git Bash, and Git for Windows was not found on this computer. Ask the user to install it from ${GIT_FOR_WINDOWS_URL} and try again after that; the app does not need a restart.`;

export interface GitForWindows {
  root: string;
  /** `usr\bin\bash.exe`: bash itself, not the launcher `bin\bash.exe`, which only starts it as a second process. */
  bash: string;
  /** The git the daemon runs. */
  git: string;
  /** Folders that go in front of PATH, as Git Bash does it. */
  path: string[];
  /** `MSYSTEM` of this build. */
  msystem: string;
}

/** What the search asks the system (tests give their own). */
export interface GitLookup {
  env: NodeJS.ProcessEnv;
  home: string;
  /** `InstallPath` of the installer, machine and user, as far as it can be read. */
  registry(): string[];
  isFile(path: string): boolean;
  /** Where `path` really is: links followed, one spelling. Itself when it cannot be told. */
  real(path: string): string;
}

const system32 = (env: NodeJS.ProcessEnv, ...parts: string[]) => join(env.SystemRoot || "C:\\Windows", "System32", ...parts);

function installPaths(env: NodeJS.ProcessEnv): string[] {
  const found: string[] = [];
  // reg.exe writes in the code page of its console: UTF-8 here, or a folder that is not ASCII would be lost.
  for (const hive of ["HKLM", "HKCU"]) {
    const { stdout } = spawnSync(system32(env, "cmd.exe"), ["/d", "/c", `${system32(env, "chcp.com")} 65001>nul & ${system32(env, "reg.exe")} query ${hive}\\SOFTWARE\\GitForWindows /v InstallPath`], { encoding: "utf8", timeout: 5000, windowsHide: true, windowsVerbatimArguments: true, stdio: ["ignore", "pipe", "ignore"] });
    const path = /^\s*InstallPath\s+REG_SZ\s+(\S.*?)\s*$/m.exec(stdout ?? "")?.[1];
    if (path) found.push(path);
  }
  return found;
}

const isFile = (path: string): boolean => {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
};

const real = (path: string): string => {
  try {
    return realpathSync.native(path);
  } catch {
    return path;
  }
};

const system: GitLookup = { env: process.env, home: homedir(), registry: () => installPaths(process.env), isFile, real };

/** A variable of the environment by any case of its name: a copy of `process.env` is an ordinary object. */
export function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  if (env[name] !== undefined) return env[name];
  const key = Object.keys(env).find((k) => k.toLowerCase() === name.toLowerCase());
  return key === undefined ? undefined : env[key];
}

/** The builds of Git for Windows: x64, arm64, the old 32-bit one. */
const BUILDS: [folder: string, msystem: string][] = [
  ["mingw64", "MINGW64"],
  ["clangarm64", "CLANGARM64"],
  ["mingw32", "MINGW32"],
];

/** A full path on a drive: not relative, not `\x` of the current drive, not a network path. */
const onDrive = (path: string) => /^[A-Za-z]:[\\/]/.test(path) && isAbsolute(path);

const below = (path: string) => `${normalize(path).replace(/\\+$/, "").toLowerCase()}\\`;

/** Whether `path` is in the project `folder`, by name or really. The home folder (a chat works there) and what holds it is no project. */
const belongsTo = (path: string, folder: string, { home, real }: Pick<GitLookup, "home" | "real">) => {
  if (!onDrive(folder) || below(real(home)).startsWith(below(real(folder))) || below(home).startsWith(below(folder))) return false;
  return below(path).startsWith(below(folder)) || below(real(path)).startsWith(below(real(folder)));
};

/** Whether any program of this installation is a file of the project `outside`: each may be a link of its own. */
const ofProject = (git: GitForWindows, outside: string | undefined, look: GitLookup) => !!outside && [git.root, ...git.path, git.bash, git.git].some((p) => belongsTo(p, outside, look));

function at(root: string, { isFile }: GitLookup): GitForWindows | null {
  if (!onDrive(root)) return null;
  const top = normalize(root).replace(/\\+$/, "");
  const bash = join(top, "usr", "bin", "bash.exe");
  // The runtime next to it: this is the bash of an MSYS installation, not a program called bash.
  if (!isFile(bash) || !isFile(join(top, "usr", "bin", "msys-2.0.dll"))) return null;
  for (const [folder, msystem] of BUILDS) {
    const git = join(top, folder, "bin", "git.exe");
    if (!isFile(git)) continue;
    // Its usual entry point sets up what git itself starts (hooks, ssh, filters).
    const entry = join(top, "cmd", "git.exe");
    return { root: top, bash, git: isFile(entry) ? entry : git, path: [join(top, folder, "bin"), join(top, "usr", "bin")], msystem };
  }
  return null;
}

/**
 * Git for Windows: from the installer's registry key, then the usual folders, then the folders of PATH that hold its
 * git.exe. `outside`: a folder (the project) whose own files never count, wherever the installation was found.
 */
export function findGit(look: GitLookup = system, outside?: string): GitForWindows | null {
  const { env, home } = look;
  const programs = [envValue(env, "ProgramFiles"), envValue(env, "ProgramW6432"), envValue(env, "ProgramFiles(x86)")].flatMap((p) => (p ? [join(p, "Git")] : []));
  const local = envValue(env, "LOCALAPPDATA");
  const usual = [...programs, ...(local ? [join(local, "Programs", "Git")] : []), join(home, "scoop", "apps", "git", "current")];
  for (const root of [...look.registry(), ...usual]) {
    const found = at(root, look);
    if (found && !ofProject(found, outside, look)) return found;
  }
  for (const raw of (envValue(env, "PATH") ?? "").split(";")) {
    const dir = raw.trim().replace(/^"(.*)"$/, "$1");
    if (!onDrive(dir) || !look.isFile(join(dir, "git.exe"))) continue;
    // `<root>\cmd`, `<root>\bin` or `<root>\mingw64\bin`.
    for (const root of [dirname(normalize(dir).replace(/\\+$/, "")), dirname(dirname(normalize(dir).replace(/\\+$/, "")))]) {
      const found = at(root, look);
      if (found && !ofProject(found, outside, look)) return found;
    }
  }
  return null;
}

let known: GitForWindows | null = null;

/**
 * Git for Windows of this computer. Once found it is kept while its files are there; not found, it is looked for on every
 * call, so a Git installed while the app runs is used at once.
 */
export function gitForWindows(outside?: string, look: GitLookup = system): GitForWindows | null {
  if (known && look.isFile(known.bash) && look.isFile(known.git) && !ofProject(known, outside, look)) return known;
  return (known = findGit(look, outside));
}

/** The folders of PATH in their order, without the quotes some have: Git Bash would take those for a part of the name. */
export const pathFolders = (env: NodeJS.ProcessEnv): string[] => (envValue(env, "PATH") ?? "").split(";").map((d) => d.trim().replace(/^"(.*)"$/, "$1"));

/** The environment of Git Bash from `base`: its own programs first in PATH, UTF-8, `~` the user's home folder. */
export function gitBashEnv(git: GitForWindows, base: NodeJS.ProcessEnv, home: string = homedir()): Record<string, string> {
  const out: Record<string, string> = {};
  // One spelling of each name: Windows takes `Path` and `PATH` for the same variable, and only one of them would count.
  for (const [key, value] of Object.entries(base)) if (value !== undefined && !/^(path|home|msystem)$/i.test(key)) out[key] = value;
  // Entries that depend on the current folder (`.`, an empty one) would let a file of the project stand in for a program.
  // The check looks for programs in the same folders, in the same order (`searched` in windows-commands.ts).
  const own = pathFolders(base).filter((p) => /^([A-Za-z]:[\\/]|\\\\)[^"]*$/.test(p));
  out.PATH = [...git.path, ...own].join(";");
  out.MSYSTEM = git.msystem;
  // Where the permission check takes `~` to be, whatever HOME a user's setup names.
  out.HOME = home;
  if (!out.LANG && !out.LC_ALL && !out.LC_CTYPE) out.LANG = "C.UTF-8";
  // Python writes to a pipe in the system's old code page otherwise.
  out.PYTHONIOENCODING ??= "utf-8";
  return out;
}

const PATHEXT = ".COM;.EXE;.BAT;.CMD";

/**
 * The full path of program `name` as Windows finds it through PATH and PATHEXT, without the current folder, which Windows
 * and Node look in first; null when PATH has none. Folders in the project `outside` do not count. A name with a folder in it is returned as it is.
 */
export function programInPath(name: string, env: NodeJS.ProcessEnv = process.env, outside?: string, exists: (path: string) => boolean = isFile): string | null {
  if (/[\\/:]/.test(name)) return name;
  const exts = (envValue(env, "PATHEXT") || PATHEXT).split(";").filter(Boolean);
  const names = exts.some((e) => name.toLowerCase().endsWith(e.toLowerCase())) ? [name] : exts.map((e) => name + e.toLowerCase());
  for (const raw of (envValue(env, "PATH") ?? "").split(";")) {
    const dir = raw.trim().replace(/^"(.*)"$/, "$1");
    if (!isAbsolute(dir) || (outside && belongsTo(dir, outside, system))) continue;
    for (const n of names) if (exists(join(dir, n))) return join(dir, n);
  }
  return null;
}

const firstLine = (path: string): string => {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const start = Buffer.alloc(256);
    return start.toString("utf8", 0, readSync(fd, start, 0, start.length, 0)).split(/\r?\n/, 1)[0]!;
  } catch {
    return "";
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
};

/**
 * What to start for a program with its arguments: as `programInPath`, and a script through the
 * interpreter its `#!` line names, which is looked up the same way (Windows itself starts no such file,
 * and the SDK would look for the interpreter in the current folder first).
 */
export function launchInPath(name: string, args: string[], env: NodeJS.ProcessEnv = process.env, exists: (path: string) => boolean = isFile, head: (path: string) => string = firstLine): { command: string; args: string[] } | null {
  let command = programInPath(name, env, undefined, exists);
  if (!command) {
    const dirs = (envValue(env, "PATH") ?? "").split(";").map((d) => d.trim().replace(/^"(.*)"$/, "$1"));
    command = dirs.filter((d) => isAbsolute(d)).map((d) => join(d, name)).find(exists) ?? null;
  }
  if (!command) return null;
  const program = (envValue(env, "PATHEXT") || PATHEXT).toLowerCase().split(";").includes(extname(command).toLowerCase() || ".");
  if (!isAbsolute(command) || program) return { command, args };
  const [path, ...rest] = /^#!\s*(\S.*?)\s*$/.exec(head(command))?.[1]?.split(/\s+/) ?? [];
  if (!path) return { command, args };
  const words = path.endsWith("/env") ? rest.filter((w) => w !== "-S") : [path.split("/").at(-1)!, ...rest];
  const interpreter = words[0] ? programInPath(words[0], env, undefined, exists) : null;
  return interpreter ? { command: interpreter, args: [...words.slice(1), command, ...args] } : null;
}
