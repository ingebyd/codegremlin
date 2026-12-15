// Commands on macOS (WIN-248).
import { lstat } from "node:fs/promises";
import { basename, dirname, isAbsolute } from "node:path/posix";
import type { CommandRules } from "./commands.ts";
import { posixGlob } from "./glob.ts";
import { posixPaths } from "./posix-paths.ts";

/** Folders of system programs: `/usr/bin/git` is `git`. */
const SYSTEM_BIN = new Set(["/bin", "/usr/bin", "/usr/local/bin", "/opt/homebrew/bin", "/sbin", "/usr/sbin"]);

const isSystemProgram = (word: string) => word.includes("/") && SYSTEM_BIN.has(dirname(word));
const programName = (word: string) => (isSystemProgram(word) ? basename(word) : word);

export const posixCommands: CommandRules = {
  isPath: (word) => word.includes("/"),
  isSystemProgram,
  programName,
  sameProgram: (a, b) => a === b,
  dangerName: programName,
  sameWord: (arg, word) => arg === word,
  pattern: (words) => words,
  deny: [],
  neverByRule: () => false,
  unsafeArgs: () => false,
  unclear: () => false,
  program: (word) => word,
  absolute: () => null,
  // `@list.txt`, `out=/x`: a program may take the rest for a path.
  readings: (word) => [word, ...(/^@./.test(word) ? [word.slice(1)] : []), ...(/^[A-Za-z_][A-Za-z0-9_.-]*=./.test(word) ? [word.slice(word.indexOf("=") + 1)] : [])],
  outside: (path, cwd, root) => posixPaths.outside(path, cwd, root),
  exists: (name, cwd) => lstat(isAbsolute(name) ? name : `${cwd.replace(/\/+$/, "")}/${name}`).then(() => true, () => false),
  assigned: (value) => value.split(":"),
  glob: (dir, pattern, _enter, dots) => posixGlob(dir, pattern, dots),
  dotGlobFindsParent: true,
  cdThroughLinkUnknown: false,
  runnable: (word) => word,
};
