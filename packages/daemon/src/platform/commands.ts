// What a command line means on this system (WIN-248), for the permission check (permissions/analyze.ts): which words are
// the same program, what a word may name on disk, what no rule lets through. posix-commands.ts and windows-commands.ts.

import type { GlobDots } from "./glob.ts";

export interface CommandRules {
  /** Whether the program word names its file by a path; otherwise the shell looks for it in PATH. */
  isPath(word: string): boolean;
  /** Whether the program word names a program of the system by its full path (not a file the project could have written). */
  isSystemProgram(word: string): boolean;
  /** The program word as rules keep and show it: `/usr/bin/git`, `GIT.EXE` (Windows) are `git`. */
  programName(word: string): string;
  /** Whether two names of `programName` are one program. */
  sameProgram(a: string, b: string): boolean;
  /** The name the denylist knows a program by. It may say the same of more programs than `programName`: a doubt asks. */
  dangerName(word: string): string;
  /** Whether a word of a command is the same as `word` of a rule. */
  sameWord(arg: string, word: string): boolean;
  /** The words of a rule somebody wrote, as rules are kept. */
  pattern(words: string[]): string[];
  /** Built-in denylist patterns of this system only. */
  readonly deny: readonly string[];
  /** Whether no rule may let `argv` through: it starts another shell or a program the check does not see, or changes the shell. */
  neverByRule(argv: readonly string[]): boolean;
  /** Whether words of a command mean more than they say to what runs them here (npm gives them to `cmd.exe`). */
  unsafeArgs(program: string, args: readonly string[]): boolean;
  /** Whether the shell reads the text in another way than the parser. */
  unclear(command: string): boolean;
  /**
   * The program word of a command run in `cwd`, as a rule of the session with the folder `root` names it. Null: nobody can
   * tell which file it runs.
   */
  program(word: string, cwd: string, root: string): string | null | Promise<string | null>;
  /** The full path of a program `program` names from the folder `root`, for a rule written with it. Null: no other name. */
  absolute(program: string, root: string): string | null;
  /**
   * The paths `word`, an argument of `program`, may name: one program may read it in another way than the next. None: it
   * names no file. A path nobody can vouch for comes back as it is (`outside` says so).
   */
  readings(word: string, cwd: string, program: string): string[] | Promise<string[]>;
  /** `PathRules.outside` for a word of a command: also where a link leads that only the shell follows. */
  outside(path: string, cwd: string, root: string): Promise<string | null>;
  /** Whether something is at `name`, a word of a command run in `cwd`. */
  exists(name: string, cwd: string): Promise<boolean>;
  /** The pieces of an assigned value that may be paths. */
  assigned(value: string): string[];
  /**
   * The files a glob (`Word.pattern`) matches, from the folder `dir`. `enter` says whether a folder may be looked into,
   * where a look through a link may reach another computer. `dots`: where `.*` finds `.` and `..` (`dotGlobFindsParent`).
   */
  glob(dir: string, pattern: string, enter: (path: string) => Promise<boolean>, dots: GlobDots): AsyncIterable<string>;
  /** Whether `.*` finds `..` too: in bash 3.2 of macOS, not in the one of Git. */
  readonly dotGlobFindsParent: boolean;
  /** Whether a `cd` through a link leaves the later `..` unknown (the shell counts it from the link, programs from its target). */
  readonly cdThroughLinkUnknown: boolean;
  /**
   * What to spawn for the program word of a command, before any question: never a file of the current folder or of
   * `projects` (folders the agent may write to), also through a link. Null: not known.
   */
  runnable(word: string, ...projects: string[]): string | null;
}
