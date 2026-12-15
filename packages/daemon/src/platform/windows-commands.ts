// Commands on Windows (WIN-248). They run in Git Bash, where one word has several readings: bash and its Unix programs
// (MSYS) take `/c/x` and `C:\x`, the programs of Windows get it converted to `C:/x`, drop the dot at the end of a name
// and take `a:b` for a stream of `a`. A word is checked in each reading, and one that cannot be read asks. What bash does
// was looked at in Git for Windows 2.5x (bash 5.3, MSYS 3.6).
import { statSync } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { win32 } from "node:path";
import { unmarkGlob } from "../permissions/shell.ts";
import type { CommandRules } from "./commands.ts";
import type { PathRules } from "./types.ts";
import { folderCount, globPart, hasGlob } from "./glob.ts";
import { gitForWindows, pathFolders, type GitForWindows } from "./windows-git.ts";
import { windowsPaths } from "./windows-paths.ts";

/** What the rules ask the disk; a test on another system gives its own. Every path is in the form of Windows. */
export interface CommandDisk {
  /** What is at `path`, a link not followed. `\\?\` in front: the name as it is, its last dot and space too. */
  kind(path: string): Promise<"file" | "folder" | "link" | null>;
  /** The first bytes of a file. */
  head(path: string, bytes: number): Promise<Uint8Array>;
  names(folder: string): Promise<string[]>;
  isFile(path: string): boolean;
}

const disk: CommandDisk = {
  kind: (path) =>
    lstat(path).then(
      (s) => (s.isSymbolicLink() ? "link" : s.isDirectory() ? "folder" : "file"),
      () => null,
    ),
  async head(path, bytes) {
    const file = await open(path, "r");
    try {
      const data = new Uint8Array(bytes);
      const { bytesRead } = await file.read(data, 0, bytes, 0);
      return data.subarray(0, bytesRead);
    } finally {
      await file.close();
    }
  },
  names: (folder) => readdir(folder),
  isFile(path) {
    try {
      return statSync(path).isFile();
    } catch {
      return false;
    }
  },
};

const words = (text: string) => text.trim().split(/\s+/);

/**
 * Programs that start another shell or program, or run code the check does not see, whatever their arguments: the calls
 * they get are not followed, so no rule covers them. Without `.exe`.
 */
const LAUNCHERS = new Set(
  words(`cmd powershell powershell_ise pwsh wsl wslg wslhost ubuntu debian kali bash sh zsh dash ksh fish busybox
    wscript cscript mshta rundll32 regsvr32 regsvcs regasm installutil msiexec msbuild start explorer conhost openconsole wt
    winpty mintty git-bash git-cmd cygstart script forfiles pcalua wmic wmiprvse runas gsudo sudo psexec psexec64 paexec at schtasks
    hh control mmc cmstp odbcconf ie4uinit infdefaultinstall presentationhost syncappvpublishingserver scriptrunner
    winrs winrm certutil bitsadmin mavinject dnx dfsvc appinstaller desktopimgdownldr expand extrac32 makecab esentutl
    ftp tftp finger msdt msxsl wsreset eventvwr fodhelper computerdefaults taskmgr services nsenter chroot setsid`),
);

/** Distributions of WSL and versions of a shell have names of their own: `ubuntu2204`, `pwsh-preview`. */
const LAUNCHER_NAMES = /^(ubuntu|debian|kali|opensuse|sles|suse|fedora|oracle|almalinux|arch|pwsh|powershell|tclsh|wish|expect|strace|csc|vbc|jsc|csi|ngen|certreq)/;

/** Windows tools that change the system, other users' access or the registry: in the denylist, and never by a rule. */
const SYSTEM_TOOLS = words(`reg regedit sc schtasks icacls cacls takeown net net1 netsh bcdedit vssadmin wbadmin wmic
    format diskpart fsutil cipher setx winget dism runas cmdkey wevtutil pnputil auditpol secedit powercfg mountvol wusa sfc manage-bde compact subst
    chkdsk chkntfs convert label bootcfg bcdboot reagentc repair-bde tpmtool mklink assoc ftype logman tzutil w32tm netdom dsquery
    defrag recover replace pnpunattend drvload rasdial gpupdate klist setspn sdbinst`);

/** Files Windows runs through another program (`.lnk`: whatever it points to). */
const SCRIPT_FILE = /\.(bat|cmd|ps1|psm1|psd1|ps1xml|vbs|vbe|js|jse|wsf|wsh|hta|lnk|msi|msp|msix|appx|appinstaller|scr|cpl|pif|com|reg|url|inf|sct|application|settingcontent-ms)$/i;

/** Parts of bash that change what later commands are or run: `export PATH=.`, `hash -p ./git.exe git`. */
const SHELL_STATE = new Set(words("export declare typeset readonly local hash alias unalias enable source . set unset shopt trap read mapfile readarray let getopts bind complete compopt"));

/** Names that are something else in another case or with `.exe`: parts of bash. */
const BUILTINS = new Set([...SHELL_STATE, ...words("cd pushd popd dirs eval exec command builtin time return exit break continue shift wait jobs fg bg disown suspend logout caller history fc ulimit umask times")]);

/** Other names bash runs itself, without a look at PATH. */
const SHELL_ONLY = new Set(words("echo printf pwd test [ true false : kill"));

/** Programs of Windows that do something else than the Unix ones of the same name. */
const NAMESAKES = new Set(words("find sort timeout tree expand more link where"));

/** Programs that only print their words or read the files they name: a path with nothing at it does nothing in them. */
const READERS = new Set(words("echo grep egrep fgrep rg"));

/** Programs of Windows whose options start with a slash: in Git Bash `//F`, or `/F`, which becomes the folder `F:/`. */
const SLASH_OPTIONS = new Set([...LAUNCHERS, ...SYSTEM_TOOLS, ...words("taskkill tasklist findstr where ipconfig systeminfo robocopy xcopy attrib fc comp tree shutdown choice clip gpresult driverquery query")]);

/** Characters some programs of Windows get as a slash, a backslash, a dot, a colon or a quote (conversion to the old code page). */
const LOOKALIKES: Record<string, string> = { "\uff0f": "/", "\u2044": "/", "\u2215": "/", "\uff3c": "\\", "\u2216": "\\", "\u00a5": "\\", "\u20a9": "\\", "\uff0e": ".", "\u2024": ".", "\uff1a": ":", "\u2236": ":" };
const LOOKALIKE = new RegExp(`[${Object.keys(LOOKALIKES).join("")}]`, "g");

// eslint-disable-next-line no-control-regex
const NO_NAME = /[<>:"|?*\u0001-\u001f]/g;
/** How MSYS keeps a character Windows cannot have in a name. */
const msysName = (part: string) => part.replace(NO_NAME, (c) => String.fromCharCode(0xf000 + c.charCodeAt(0)));
const withoutEnd = (part: string) => part.replace(/[. ]+$/, "");

const slashes = (path: string) => path.replaceAll("\\", "/");
/** `/c/x`, `c:\x` as `C:/x`; anything else with its slashes forward. */
const shown = (path: string) =>
  slashes(path)
    .replace(/^\/\/\?\/(?=[A-Za-z]:\/)/, "")
    .replace(/^\/([A-Za-z])(?=\/)/, "$1:")
    .replace(/^[a-z]:/, (d) => d.toUpperCase());
const fileName = (word: string) => slashes(word).split("/").pop()!;
/** A name without `.exe`, in lower case; null when it is not plain text (then it is no name the check knows). */
const plainName = (name: string): string | null => {
  // eslint-disable-next-line no-control-regex
  if (!/^[\x21-\x7e]+$/.test(name)) return null;
  const n = name.toLowerCase().replace(/\.exe$/, "");
  return n === "" || /\.exe$|[. ]$|[:"*?<>|]/.test(n) ? null : n;
};
const PATH_MARK = new RegExp(`[\\\\/${Object.keys(LOOKALIKES).filter((c) => LOOKALIKES[c] !== ".").join("")}]|^[A-Za-z]:`);
const isPath = (word: string) => PATH_MARK.test(word);

/** The marks of the links only MSYS programs follow: a plain file with this text in front, a shortcut. */
const MSYS_LINK = [...Buffer.from("!<symlink>")];
const SHORTCUT = [0x4c, 0, 0, 0, 1, 0x14, 2, 0];
const startsWithBytes = (data: Uint8Array, mark: number[]) => mark.every((b, i) => data[i] === b);

export function windowsCommandRules(paths: PathRules = windowsPaths, fs: CommandDisk = disk, env: NodeJS.ProcessEnv = process.env, git: () => GitForWindows | null = () => null): CommandRules {
  const systemRoot = () => shown(env.SystemRoot || "C:\\Windows").toLowerCase();
  /** The folders of Git for Windows' own programs, in lower case: as Git Bash names them, of the Git the commands run in (WIN-247), and where the installer puts them. */
  const gitFolders = (): Set<string> => {
    const roots = [env.ProgramFiles || "C:\\Program Files", env["ProgramFiles(x86)"], env.LOCALAPPDATA && `${env.LOCALAPPDATA}\\Programs`];
    const out = new Set(["/bin", "/usr/bin", "/mingw64/bin", "/clangarm64/bin", "/mingw32/bin"]);
    const used = git();
    if (used) for (const d of [...used.path, win32.join(used.root, "bin"), win32.join(used.root, "cmd")]) out.add(shown(d).toLowerCase());
    for (const r of roots) if (r) for (const d of ["bin", "cmd", "usr/bin", "mingw64/bin", "clangarm64/bin", "mingw32/bin"]) out.add(`${shown(r)}/Git/${d}`.toLowerCase());
    return out;
  };
  /** `\bin\x` is on the folder's drive, not in Git Bash's root: no folder of programs. */
  const folderOf = (word: string) => (/^\\(?!\\\?\\)/.test(word) ? "" : shown(word).toLowerCase().replace(/\/[^/]*$/, ""));
  const gitProgram = (word: string) => isPath(word) && gitFolders().has(folderOf(word)) && plainName(fileName(word)) !== null;
  const windowsProgram = (word: string) => {
    if (!isPath(word) || plainName(fileName(word)) === null) return false;
    const folder = folderOf(word);
    return [systemRoot(), `${systemRoot()}/system32`, `${systemRoot()}/syswow64`, `${systemRoot()}/system32/windowspowershell/v1.0`].includes(folder);
  };

  const programName = (word: string): string => {
    // A program of System32 by its path keeps the path: its `find` and `sort` are not the Unix ones.
    if (isPath(word) && !gitProgram(word)) return shown(word);
    const name = plainName(gitProgram(word) ? fileName(word) : word);
    if (name === null || (BUILTINS.has(name) && word !== name)) return word;
    return name;
  };
  const dangerName = (word: string) => fileName(word).toLowerCase().replace(/[. ]+$/, "").replace(/\.(exe|com|cmd|bat|ps1)$/, "");

  /**
   * The program a name without a path runs: the first of that name in the folders of Git, which come first in PATH there,
   * then in the user's. Null: one the project could have written. A namesake of a Unix program gets its full path.
   */
  const found = async (word: string, cwd: string, root: string): Promise<string | null> => {
    const name = plainName(word);
    if (name === null || BUILTINS.has(name) || SHELL_ONLY.has(name)) return word;
    for (const raw of searched()) {
      const full = /^[A-Za-z]:[\\/]/.test(raw);
      // Another computer is not asked, and bash may find the program there: nobody can tell which one runs (WIN-254).
      if (/^[\\/]{2}/.test(raw)) return null;
      // An empty entry is the current folder.
      const dir = full ? paths.resolve("C:\\", raw) : paths.resolve(cwd, raw || ".");
      // Where the folder and the file really are: a link may lead into the project, or to another computer.
      const there = await paths.physicalNear(dir, "C:\\");
      if (there === null) return null;
      let file: string | null = null;
      for (const f of [name, `${name}.exe`, `${name}.com`]) {
        const kind = await fs.kind(win32.join(there, f));
        if (file === null && kind !== null && kind !== "folder") file = win32.join(there, f);
      }
      if (file === null) continue;
      const real = await paths.physicalNear(file, "C:\\");
      // Nobody can tell where it leads. Programs of the Store are such files, all in one folder.
      if (real === null && !/\\microsoft\\windowsapps$/i.test(there)) return null;
      if (!full || (root !== "/" && [dir, there, real].some((p) => p !== null && paths.insideAsWritten(p, root)))) return null;
      return NAMESAKES.has(name) && shown(dir).toLowerCase().startsWith(`${systemRoot()}/`) ? `${shown(dir)}/${name}.exe` : word;
    }
    return word;
  };
  /** The folders bash looks in, as `gitBashEnv` gives them: those of the Git it is of come first. Without one no command runs, and the usual places stand in. */
  const searched = () => [...(git()?.path ?? [...gitFolders()].filter((d) => /^[a-z]:.*\/(mingw64|clangarm64|usr)\/bin$/.test(d))), ...pathFolders(env)];

  const driveThere = async (drive: string) => (await fs.kind(`${drive.toUpperCase()}\\`)) !== null;

  /** `path` with each name as MSYS programs and as Windows ones know it; the path itself when a name of it is neither. */
  const named = async (path: string, cwd: string): Promise<string[]> => {
    if (!/[<>:"|?*\u0001-\u001f]|[. ](?=[\\/]|$)/.test(path)) return [path];
    const drive = /^[A-Za-z]:(?=[\\/])/.exec(path)?.[0] ?? "";
    const parts = path.slice(drive.length).split(/[\\/]/);
    const join = (list: string[]) => drive + list.join("\\");
    const msys: string[] = [];
    const native: string[] = [];
    for (const [i, part] of parts.entries()) {
      if (part === "" || part === "." || part === "..") {
        msys.push(part);
        native.push(part);
        continue;
      }
      if (/[. ]$/.test(part)) {
        // MSYS programs make and find such a name as it is; the others cannot tell it from the one without its end.
        const folder = paths.resolve(cwd, join(msys) || ".");
        // A folder on another computer, or behind a link nobody can follow, is not looked into.
        if ((await paths.physicalNear(folder, cwd)) === null) return [path];
        const there = `${folder.replace(/\\$/, "")}\\${msysName(part)}`;
        if ((await fs.kind(there.startsWith("\\\\") ? there : `\\\\?\\${there}`)) !== null) return [path];
      }
      const plain = withoutEnd(part);
      // Dots and spaces only: no name (`...`), or one whose reading is not worth a guess (`.. `).
      if (plain === "") {
        if (!/^(\.{3,}| +)$/.test(part)) return [path];
        continue;
      }
      msys.push(msysName(plain));
      const file = withoutEnd(part.split(":")[0]!);
      if (file !== "") native.push(msysName(file));
    }
    // Nothing left of a word of blanks or dots: the folder it starts from.
    return [...new Set([join(msys) || ".", join(native) || "."])];
  };

  const readWord = async (given: string, cwd: string): Promise<string[]> => {
    // The part after the scheme of an address is no path for any program.
    const word = given.replace(/([A-Za-z][A-Za-z0-9+.-]+):\/\//g, (all, scheme: string) => (scheme.toLowerCase() === "file" ? all : `${scheme}/`));
    // `\\?\`, `\\.\`: no program converts them.
    if (/^[\\/]{2}[?.][\\/]/.test(word)) return [word];
    const drive = /^[A-Za-z]:/.exec(word)?.[0];
    // `C:x`: from the folder the drive was left in, which nobody here knows. Without such a drive it is a name.
    if (drive && (word.length === 2 || !/[\\/]/.test(word[2]!)) && (await driveThere(drive))) return [word];
    const full = drive !== undefined && /[\\/]/.test(word[2] ?? "");
    const rest = full ? word.slice(2) : word;
    const out = await named(word, cwd);
    if (!rest.includes(":")) return out;
    // `a:b`: also a list of paths, or a value after a name (`HEAD:src/a.ts`). `:/x` (git) starts at the repository's root.
    const pieces = word.startsWith(":/") ? [word.slice(2)] : rest.split(":");
    for (const [i, piece] of pieces.entries()) {
      if (piece === "") continue;
      // A drive in a list: `x:C:\y`.
      const before = pieces[i - 1];
      const path = i === 0 && full ? drive + piece : i > 0 && /^[\\/]/.test(piece) && before !== undefined && /(^|[^A-Za-z0-9])[A-Za-z]$/.test(before) ? `${before.slice(-1)}:${piece}` : piece;
      out.push(...(await named(/^file$/i.test(before ?? "") ? path.replace(/^[\\/]+(?=[A-Za-z]:)/, "").replace(/^[\\/]{2,}/, "/") : path, cwd)));
    }
    return out;
  };

  /** Whether `path`, one `\x` from the root of the folder's drive, has nothing there: no file of that name can be read. */
  const nothingThere = async (path: string, cwd: string): Promise<boolean> => {
    const plain = win32.normalize(path.replaceAll("/", "\\"));
    const top = withoutEnd(plain.split("\\")[1] ?? "");
    if (!/^\\[^\\]/.test(plain) || top === "" || top === "..") return false;
    const root = paths.resolve(cwd, "\\");
    if (!/^[A-Za-z]:\\$/.test(root)) return false;
    // Of the folder's drive, and of the drive of Git Bash.
    for (const r of new Set([root, `${systemRoot().slice(0, 2).toUpperCase()}\\`])) if ((await fs.kind(`${r}${msysName(top)}`)) !== null) return false;
    return true;
  };

  const marked = async (path: string): Promise<boolean> => {
    const data = await fs.head(path, 16).catch(() => null);
    return data === null || startsWithBytes(data, MSYS_LINK) || startsWithBytes(data, SHORTCUT);
  };

  /**
   * Whether MSYS programs go from `path` (a real path below `root`) where the check did not look: through a link of their
   * own kind, or to `x.exe` and `x.lnk` when there is no `x`. The place, or null.
   */
  const msysAway = async (path: string, root: string): Promise<string | null> => {
    const base = root === "/" ? (/^([A-Za-z]:|\\\\[^\\]+\\[^\\]+)/.exec(path)?.[0] ?? "") : root.replace(/\\+$/, "");
    const parts = path.slice(base.length).split("\\").filter(Boolean);
    let cur = base;
    for (const [i, part] of parts.entries()) {
      const next = `${cur}\\${part}`;
      const kind = await fs.kind(next);
      if (kind === "file") return (await marked(next)) ? next : null;
      if (kind === null) {
        if ((await fs.kind(`${next}.lnk`)) === "file" && (await marked(`${next}.lnk`))) return next;
        if ((await fs.kind(`${next}.exe`)) !== null) {
          const exe = [`${next}.exe`, ...parts.slice(i + 1)].join("\\");
          const away = await paths.outside(exe, exe, root);
          if (away) return away;
          if ((await fs.kind(`${next}.exe`)) === "file" && (await marked(`${next}.exe`))) return next;
        }
        return null;
      }
      cur = next;
    }
    return null;
  };

  async function* glob(dir: string, pattern: string, enter: (path: string) => Promise<boolean>): AsyncGenerator<string> {
    const count = folderCount();
    const walk = async function* (folder: string, below: string, parts: string[]): AsyncGenerator<string> {
      const [part, ...rest] = parts;
      if (part === undefined) return;
      count();
      const names = hasGlob(part) ? await fs.names(folder).catch(() => []) : [unmarkGlob(part)];
      for (const name of names) {
        // Git Bash matches names in any case. A name with a dot in front only by a pattern with one.
        if (hasGlob(part) && name !== part && ((name.startsWith(".") && !part.startsWith(".")) || !globPart(part, name))) continue;
        const found = below ? `${below}/${name}` : name;
        if (rest.length === 0) yield found;
        else if (await enter(`${folder}\\${name}`)) yield* walk(`${folder}\\${name}`, found, rest);
        // Not looked into; the caller's check of it says why.
        else yield found;
      }
    };
    yield* walk(dir.replace(/\\+$/, ""), "", pattern.split("/").filter((p) => p !== ""));
  }

  return {
    isPath,
    isSystemProgram: (word) => gitProgram(word) || windowsProgram(word),
    programName,
    sameProgram: (a, b) => a === b || (isPath(a) && isPath(b) && a.toLowerCase() === b.toLowerCase()),
    dangerName,
    sameWord: (arg, word) => {
      if (arg === word) return true;
      if (!/[\\/]/.test(arg) || !/[\\/]/.test(word)) return false;
      const a = shown(arg);
      const b = shown(word);
      // The case says nothing in a full path; in any other word it may.
      return a === b || (/^[A-Z]:\//.test(a) && a.toLowerCase() === b.toLowerCase());
    },
    pattern: (list) =>
      list.map((word, i) => {
        if (i > 0) return isPath(word) && !word.startsWith("-") ? shown(word) : word;
        const name = programName(word);
        // A path from the project's folder, as `program` gives it.
        return isPath(name) && !/^([A-Z]:|\/|\.{1,2}\/|~)/.test(name) ? `./${name}` : name;
      }),
    deny: SYSTEM_TOOLS,
    // `cmd.exe`, which npm and pnpm start, has signs of its own.
    unsafeArgs: (program, args) => /^(npm|pnpm|yarn|bun|npx|bunx)$/.test(program) && args.some((a) => /[%&|<>^"!\r\n]/.test(a)),
    neverByRule(argv) {
      const word = argv[0] ?? "";
      const name = dangerName(word);
      if (SCRIPT_FILE.test(withoutEnd(word)) || LAUNCHERS.has(name) || LAUNCHER_NAMES.test(name) || SYSTEM_TOOLS.includes(name)) return true;
      return SHELL_STATE.has(word) || (word === "printf" && argv.slice(1).some((a) => a.startsWith("-v")));
    },
    // Git Bash drops `\r` at the end of a line: a here-document then ends at another line than the parser sees.
    unclear: (command) => /[\r\0]/.test(command),

    async program(word, cwd, root) {
      if (!isPath(word)) return found(word, cwd, root);
      if (gitProgram(word) || windowsProgram(word)) {
        // A system folder that the project holds is one the agent may write to.
        return root !== "/" && paths.insideAsWritten(paths.resolve(cwd, word), root) ? null : word;
      }
      let file = paths.resolve(cwd, word);
      if (paths.unusable(file)) return null;
      // On another computer, or nobody can tell: not looked at.
      if ((await paths.physicalNear(file, cwd)) === null) return shown(file);
      // `./x` runs `x.exe` when there is no `x`: one name for both, the one of the file.
      if ((await fs.kind(file)) === null && (await fs.kind(`${file}.exe`)) !== null) file += ".exe";
      if (root === "/" || !paths.insideAsWritten(file, root)) return shown(file);
      return `./${slashes(file.slice(paths.trim(root).replace(/\\$/, "").length + 1))}`;
    },

    absolute: (program, root) => (program.startsWith("./") && root !== "/" ? shown(paths.resolve(root, program)) : null),

    async readings(given, cwd, program) {
      let word = given;
      const name = programName(program);
      // `//F`, `//PID:5`: an option of a Windows program. Its value may be a path.
      if (SLASH_OPTIONS.has(dangerName(program))) {
        const option = /^\/\/[A-Za-z?][A-Za-z0-9]*(?::(.*))?$/s.exec(word);
        if (option && !option[1]) return [];
        if (option) word = option[1]!;
      }
      if (word !== "" && /^\s+$/.test(word)) return [];
      const out: string[] = [];
      const plain = word.replace(LOOKALIKE, (c) => LOOKALIKES[c]!);
      // `@list.txt`, `out=/c/x`, `a;b`: the parts of a word a program may take for a path.
      const parts = new Set([word, plain]);
      for (const w of [...parts]) {
        if (w.startsWith("@")) parts.add(w.slice(1));
        if (/^[A-Za-z_][A-Za-z0-9_.-]*=/.test(w)) parts.add(w.slice(w.indexOf("=") + 1));
      }
      for (const w of [...parts]) if (w.includes(";")) for (const p of w.split(";")) parts.add(p);
      parts.delete("");
      for (const w of parts) {
        const read = await readWord(w, cwd);
        for (const r of read) {
          // `grep "\.ts"`, `echo "\n"`: from the root of the drive, where there is nothing of that name.
          if (READERS.has(name) && /^\\(?!\\)/.test(r) && !w.startsWith("/") && (await nothingThere(r, cwd))) continue;
          out.push(r);
        }
      }
      return [...new Set(out)];
    },

    async outside(path, cwd, root) {
      const away = await paths.outside(path, cwd, root);
      if (away) return away;
      const there = await paths.physicalNear(paths.resolve(cwd, path), cwd);
      // `/dev/null` and the like, or the whole computer.
      if (there === null || there === "/") return null;
      return await msysAway(there, root);
    },
    async exists(name, cwd) {
      // Windows drops `x\..` as text: `-ox/../y` would be there because `y` is. `..` itself is always there.
      if (/(^|[\\/])\.\.([\\/]|$)/.test(name)) return /^\.\.([\\/]|$)/.test(name);
      const there = await paths.physicalNear(`${paths.trim(cwd).replace(/\\$/, "")}\\${name}`, cwd);
      // A link nobody can follow, or to another computer: something is there.
      if (there === null) return true;
      // Git Bash takes `x.exe` and `x.lnk` for `x`.
      for (const end of ["", ".exe", ".lnk"]) if ((await fs.kind(`${there}${end}`)) !== null) return true;
      return false;
    },
    // A list has `;` between its paths, or `:` (read as such by `readings`).
    assigned: (value) => value.split(";"),
    glob,
    dotGlobFindsParent: false,
    cdThroughLinkUnknown: true,

    runnable(word, ...projects) {
      const safe = (file: string): string | null => {
        try {
          const real = [file, paths.followSync(file)];
          const roots = projects.flatMap((p) => [p, paths.followSync(p)]);
          return real.some((f) => roots.some((r) => paths.insideAsWritten(f, r))) ? null : file;
        } catch {
          return null;
        }
      };
      if (isPath(word)) return /^[A-Z]:\//.test(shown(word)) && gitProgram(word) ? safe(paths.resolve("C:\\", word)) : null;
      const name = plainName(word);
      if (name === null) return null;
      // In the order of `program`: the git that is asked is the one that runs.
      for (const dir of searched()) {
        if (/^[\\/]{2}/.test(dir)) return null;
        // Not a folder that depends on the current one.
        if (!/^[A-Za-z]:[\\/]/.test(dir)) continue;
        const file = win32.join(dir, `${name}.exe`);
        // The first one is the one that would run: past a doubtful one nobody looks.
        if (fs.isFile(file)) return safe(file);
      }
      return null;
    },
  };
}

/** The Git commands run in. Missing, it is looked for (in the registry, by a program) once a second at most: one check asks many times. */
let missingAt = 0;
function usedGit(): GitForWindows | null {
  if (Date.now() - missingAt < 1000) return null;
  const git = gitForWindows();
  if (!git) missingAt = Date.now();
  return git;
}

export const windowsCommands: CommandRules = windowsCommandRules(undefined, undefined, undefined, usedGit);
