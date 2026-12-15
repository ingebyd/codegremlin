// Who may read the data folder on Windows (WIN-248). File modes keep nobody out there; an access list (ACL) does. The
// data folder gets one of its own, which takes nothing from the folder above: the user, the system and the
// administrators. What is made in the folder later inherits it. An integrity label goes with it: a sandboxed program of
// the same user (low integrity) may not read either.
//
// Through the calls of Windows itself, in this process: no helper program starts, no path or key is in a command line,
// and a file gets its list in one step. Only the daemon asks for this, so `bun:ffi` is loaded when it does: Electron
// loads this module too.
import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync, type Stats } from "node:fs";
import { homedir } from "node:os";
import { win32 } from "node:path";

/** The calls the rules below need; tests give their own. */
export interface AclCalls {
  /** The current user's SID, as `read` spells it. */
  user(): string;
  /** Whether the drive of `path` keeps access lists (FAT and exFAT do not). */
  kept(path: string): boolean;
  /** Owner, access list and label of `path` as SDDL text. Throws `AclError`. */
  read(path: string): string;
  /**
   * Sets the access list, cut off from the folder above, and the label in `sddl`, on `path` alone: what is in a folder
   * already keeps its list, what is made there later inherits this one. Throws `AclError`.
   */
  write(path: string, sddl: string): void;
  /**
   * Makes a new empty file with the access list in `sddl` and holds it, so nobody puts another in its place, until the
   * returned function is called. Throws `AclError`, also when there is one.
   */
  make(path: string, sddl: string): () => void;
  /** Makes the user the owner. Throws `AclError`. */
  own(path: string): void;
}

export class AclError extends Error {
  constructor(
    readonly call: string,
    /** The error number of Windows. */
    readonly code: number,
  ) {
    super(`${call}: Windows error ${code}`);
    this.name = "AclError";
  }
}

const SYSTEM = "SY";
const ADMINISTRATORS = "BA";

/** The list the data folder (what is in it inherits) or a file gets. */
export const privateSddl = (user: string, folder: boolean): string => {
  const inherit = folder ? "OICI" : "";
  return `D:P${[SYSTEM, ADMINISTRATORS, user].map((who) => `(A;${inherit};FA;;;${who})`).join("")}S:(ML;${inherit};NWNR;;;ME)`;
};

export interface AclState {
  /** Whom it lets in besides the user, the system and the administrators; `everyone`: there is no list at all. */
  others: string[];
  /** One of them was let in here, not by the folder above. */
  given?: true;
  /** The owner, when it is someone else: an owner may always change the list. */
  owner?: string;
  /** The user has full access. */
  user: boolean;
  /** Nothing comes from the folder above. */
  own: boolean;
  /** Sandboxed programs of the user may not read either. */
  label: boolean;
}

/** What an SDDL text says. Anything in it that is not a plain "allow" for a known account counts as someone else's access. */
export function aclState(sddl: string, user: string, folder: boolean): AclState {
  const known = new Set([user, SYSTEM, ADMINISTRATORS, "S-1-5-18", "S-1-5-32-544"]);
  // The whole text, so nothing inside a condition (it may hold any string) passes for a part of it.
  const parts = /^O:([A-Za-z0-9-]+)(?:G:[A-Za-z0-9-]+)?(?:D:([A-Z_]*)((?:\([^()"]*\))*))?(?:S:[A-Z_]*((?:\([^()"]*\))*))?$/.exec(sddl);
  if (!parts) return { others: ["an entry of an unknown kind"], user: false, own: false, label: false };
  const [, owner, flags, entries, labels = ""] = parts as unknown as [string, string, string | undefined, string | undefined, string | undefined];
  const aces = (text: string) => (text.match(/\([^()]*\)/g) ?? []).map((ace) => ace.slice(1, -1).split(";"));
  const label = aces(labels).some(
    ([type, inherit = "", rights = "", , , level = ""]) =>
      type === "ML" && rights.includes("NR") && !inherit.includes("IO") && (!folder || (inherit.includes("OI") && inherit.includes("CI"))) && /^(ME|HI|S-1-16-(8192|12288))$/.test(level),
  );
  const state: AclState = { others: [], user: false, own: false, label, ...(known.has(owner) ? {} : { owner }) };
  if (flags === undefined || flags.includes("NO_ACCESS_CONTROL")) return { ...state, others: ["everyone"] };
  // `P`, not a part of another mark.
  state.own = flags.replace(/A[RI]/g, "").includes("P");
  const others = new Set<string>();
  let denied = false;
  for (const ace of aces(entries ?? "")) {
    const [type, inherit = "", rights = "", , , who = ""] = ace;
    // A rule against somebody lets nobody in; one that may be against the user is not left there.
    if (type === "D") denied = true;
    else if (type !== "A" || ace.length !== 6 || !known.has(who)) {
      others.add(who || ace.join(";"));
      if (!inherit.includes("ID")) state.given = true;
    }
    else if (who === user && rights === "FA" && !inherit.includes("IO") && (!folder || (inherit.includes("OI") && inherit.includes("CI")))) state.user = true;
  }
  if (denied) state.user = false;
  state.others = [...others];
  return state;
}

const ours = (s: AclState) => s.others.length === 0 && s.user && s.owner === undefined;
const who = (s: AclState) => [...s.others, ...(s.owner !== undefined ? [`its owner ${s.owner || "(unknown)"}`] : [])].join(", ");

/** What the app keeps directly in its data folder. */
const OWN_FOLDERS = ["sessions", "memory", "images", "designs", "scratch", "worktrees"];
/** Says that the app took the folder for its own when there was nothing in it. Not in the usual folder, which needs no proof. */
export const HOME_MARK = ".code-gremlin-home";
/** There while the lists of what is in the folder are repaired: a start that finds it goes on with the repair. */
export const REPAIR_MARK = ".code-gremlin-repair";
const MARK_TEXT = "This folder belongs to Code Gremlin: the app keeps its sessions and keys here and closes the folder to other users of this computer.\n";
const OWN_NAMES = new RegExp(`^(\\.code-gremlin-(home|repair)|${OWN_FOLDERS.join("|")}|desktop|electron|(config|secrets)\\.json(\\.\\d+\\.[0-9a-f]+\\.tmp)?|daemon\\.json|\\.daemon-[0-9a-f-]+\\.tmp|daemon-headless\\.log|daemon-start\\.lock(\\.[0-9a-z.-]+)?|memory\\.sqlite(-wal|-shm|-journal)?)$`, "i");
/** What a launcher leaves in an empty folder before the daemon first looks at it: no proof of anything. */
const LAUNCH_NAMES = /^(\.code-gremlin-repair|daemon-headless\.log|daemon-start\.lock(\.[0-9a-z.-]+)?)$/i;

/**
 * Whether the data folder is the app's alone, so that its list may be changed: the usual one, an empty one, or one the
 * app marked as its own (`HOME_MARK`) with nothing in it but the app's files. Names alone prove nothing (WIN-254): anybody
 * may have an `images` or a `config.json`. Another (`GREMLIN_HOME` may name a folder others work in) keeps its list.
 */
export const ownFolder = (dir: string, names: readonly string[], home: string): boolean =>
  usualFolder(dir, home) || (mayBeOwn(dir, names, home) && (names.includes(HOME_MARK) || names.every((name) => LAUNCH_NAMES.test(name))));

const key = (p: string) => win32.resolve(p).replace(/\\+$/, "").toLowerCase();
const usualFolder = (dir: string, home: string) => key(dir) === key(win32.join(home, ".code-gremlin"));

/** Nothing speaks against it: not a folder of the system or the user, and no name in it that the app does not use. */
function mayBeOwn(dir: string, names: readonly string[], home: string): boolean {
  const d = key(dir);
  // A drive, a network share, the user's folder or one above it.
  if (/^([a-z]:|\\\\[^\\]+\\[^\\]+)$/.test(d) || key(home) === d || key(home).startsWith(`${d}\\`)) return false;
  // The usual folders of the user, also empty ones.
  if (/^(desktop|documents|downloads|pictures|music|videos|onedrive.*|appdata|local|locallow|roaming|temp|tmp|\.ssh)$/.test(win32.basename(d))) return false;
  return names.every((name) => OWN_NAMES.test(name));
}

/** Folders in the data folder that hold projects: they may be large, and the app keeps no keys there. */
const PROJECTS = new Set(["scratch", "worktrees"]);
/** At most so many files and folders are looked at when the daemon starts. */
const WALK_LIMIT = 20_000;
/** And so many at the one start that finds the folder open: then each of them has the list of before. */
const REPAIR_LIMIT = 400_000;

function holdsAny(dir: string): boolean {
  try {
    return readdirSync(dir).length > 0;
  } catch {
    return false;
  }
}

/** Whether a `config.json` is the app's: other programs have one too. */
function appConfig(path: string): boolean {
  try {
    const data = JSON.parse(readFileSync(path, "utf8")) as { connections?: unknown } | null;
    return Array.isArray(data?.connections);
  } catch {
    return false;
  }
}

export class AclGuard {
  constructor(
    private readonly calls: () => Promise<AclCalls>,
    /** A test on another system walks its own folders. */
    private readonly join: (...parts: string[]) => string = win32.join,
    private readonly limits = { walk: WALK_LIMIT, repair: REPAIR_LIMIT },
  ) {}

  /**
   * Closes `path` to everyone but the user, the system and the administrators, when it is not yet. What to tell the
   * user, or null. Never throws. `quiet`: a file just made, whose wider rights nobody has used; "inherited": the user was
   * told of the folder above, and what came from there is not told again.
   */
  async close(path: string, folder: boolean, quiet: boolean | "inherited" = false): Promise<string | null> {
    const open = (why: string) => `${path} is not protected: ${why}. Whoever can open this folder can read the keys and sessions in it`;
    let calls: AclCalls;
    try {
      calls = await this.calls();
    } catch (err) {
      return open(`the access rights of Windows cannot be reached (${(err as Error).message})`);
    }
    try {
      if (!calls.kept(path)) return open("its drive keeps no access rights (FAT or exFAT)");
      const user = calls.user();
      let before: AclState | null = null;
      try {
        before = aclState(calls.read(path), user, folder);
      } catch (err) {
        // The owner may set a list even when the present one lets nobody read it.
        if (!(err instanceof AclError)) throw err;
      }
      if (before && ours(before) && before.own && before.label) return null;
      if (before?.owner !== undefined) calls.own(path);
      calls.write(path, privateSddl(user, folder));
      // Looked at again: a drive or a server may take the call and keep something else.
      const after = aclState(calls.read(path), user, folder);
      if (ours(after) && after.own && !after.label) return `${path}: other users cannot open it, but Windows did not keep the mark against sandboxed programs of yours`;
      if (!ours(after) || !after.own) return open(after.user ? `it still lets in ${who(after) || "what the folder above does"}` : "Windows kept another list than the one set");
      if (before && before.others.length === 0 && before.owner === undefined && before.user) return null;
      if (quiet === true || (quiet && before && !before.given && before.owner === undefined)) return null;
      if (before && who(before) === "") return `${path} did not let you in fully; repaired`;
      return `${path} was open to others (${before ? who(before) : "its rights could not be read"}); now only you, the system and administrators may open it`;
    } catch (err) {
      return open(err instanceof AclError && err.code === 5 ? "Windows does not let you change its access rights" : (err as Error).message);
    }
  }

  /** The data folder and what is in it, at the daemon's start. What to tell the user. */
  async closeHome(given: string, home: string = homedir()): Promise<string[]> {
    const warnings: string[] = [];
    // A junction to a folder others use is that folder; the user's folder may be behind one too.
    let dir = given;
    try {
      dir = realpathSync.native(given);
    } catch (err) {
      // A link nobody can follow (Windows may refuse a process the junctions of a user): nothing behind it is touched.
      if (lstatSync(given, { throwIfNoEntry: false })?.isSymbolicLink()) return [`${given} is not protected: the folder it leads to cannot be opened (${(err as Error).message})`];
      // `close` repairs a folder that does not open, or says what is wrong with it.
    }
    let realHome = home;
    try {
      realHome = realpathSync.native(home);
    } catch {
      // As given.
    }
    let names: string[] | null = null;
    try {
      names = readdirSync(dir);
    } catch {
      // Not readable: only the usual folder is repaired then.
    }
    let label = true;
    const made = new Set<string>();
    const homes = [realHome, home];
    const here = names ?? ["?"];
    // The app's own list on the folder is a proof too: nobody else has had a way in since.
    const own = homes.some((h) => ownFolder(dir, here, h)) || (homes.every((h) => mayBeOwn(dir, here, h)) && (await this.fine(dir, true, true, true)));
    let repaired = false;
    if (own) {
      // Closed, but the daemon died before it was through with what is inside.
      const begun = here.includes(REPAIR_MARK);
      const was = (await this.fine(dir, false, true)) && !begun;
      // Before the folder is closed, which is the only other sign of it; after, where the folder did not let the user in.
      if (!was && !begun) this.leave(dir, REPAIR_MARK, "");
      const said = await this.close(dir, true);
      if (!was && !begun) this.leave(dir, REPAIR_MARK, "");
      if (!homes.some((h) => usualFolder(dir, h))) this.leave(dir, HOME_MARK, MARK_TEXT);
      if (said) warnings.push(said);
      // Not kept at all: the same would be said of every file.
      if (said?.includes("is not protected")) {
        this.repaired(dir);
        return warnings;
      }
      // Nor said of every file that it has no mark, where the drive keeps none.
      label = !said?.includes("did not keep the mark");
      repaired = !was;
      try {
        names = readdirSync(dir);
      } catch (err) {
        return [...warnings, `cannot look into ${dir}: ${(err as Error).message}`];
      }
    } else {
      warnings.push(`${dir} is not a folder of Code Gremlin alone: its access rights stay as they are, only the files of the app in it are closed to others, and the index of past chats may be read while the app runs. A folder of its own is safer`);
      // Made now and closed: what is written in them later inherits that.
      for (const name of OWN_FOLDERS) {
        try {
          if (mkdirSync(this.join(dir, name), { recursive: true }) !== undefined) made.add(name);
        } catch {
          // Whoever needs it says so.
        }
      }
      names = [...new Set([...(names ?? []), ...OWN_FOLDERS])];
    }
    // A file that came from elsewhere may have a list of its own, and Windows lets others through a closed folder to it.
    const limit = repaired ? this.limits.repair : this.limits.walk;
    const left = { n: limit };
    for (const name of names ?? []) {
      const path = this.join(dir, name);
      if (!own && !OWN_NAMES.test(name)) continue;
      // Someone's own `images` in a shared folder: the app's are new, or have its list from an earlier start.
      if (!own && !made.has(name) && lstatSync(path, { throwIfNoEntry: false })?.isDirectory() && !(await this.fine(path, label, true, true))) {
        warnings.push(`${path} was there before and its access rights stay as they are: what Code Gremlin writes in it may be open to others`);
        continue;
      }
      if (!own && /^config\.json$/i.test(name) && !appConfig(path)) continue;
      await this.closeTree(path, !PROJECTS.has(name.toLowerCase()), label, left, warnings, repaired);
    }
    if (repaired && (names ?? []).some((name) => PROJECTS.has(name.toLowerCase()) && holdsAny(this.join(dir, name)))) warnings.push(`the projects in ${dir} (scratch, worktrees) keep the access rights they had`);
    if (repaired) this.repaired(dir);
    if (left.n <= 0) warnings.push(`${dir} holds more than ${limit} files: the rights of the rest were not checked`);
    return warnings;
  }

  /** `path` and, where `deep`, what is below it. Links are left alone: their list is their target's, somewhere else. */
  private async closeTree(path: string, deep: boolean, label: boolean, left: { n: number }, warnings: string[], told = false): Promise<void> {
    if (left.n-- <= 0) return;
    let st: Stats | undefined;
    try {
      st = lstatSync(path, { throwIfNoEntry: false });
    } catch (err) {
      warnings.push(`the rights of ${path} cannot be checked: ${(err as Error).message}`);
      return;
    }
    if (!st || st.isSymbolicLink()) return;
    // Its other name may be someone else's file, and both have one list.
    const said = st.isFile() ? await this.closeFile(path, st, label, told) : await this.closeInside(path, true, label, told);
    if (said) warnings.push(said);
    if (!deep || !st.isDirectory()) return;
    let names: string[] = [];
    try {
      names = readdirSync(path);
    } catch (err) {
      warnings.push(`cannot look into ${path}: ${(err as Error).message}`);
    }
    for (const name of names) await this.closeTree(this.join(path, name), true, label, left, warnings, told || said !== null);
  }

  private repaired(dir: string): void {
    try {
      rmSync(this.join(dir, REPAIR_MARK), { force: true });
    } catch {
      // The next start looks at everything once more.
    }
  }

  /** Leaves a mark in the app's own folder. Without `HOME_MARK` the folder's list is the proof at the next start. */
  private leave(dir: string, name: string, text: string): void {
    try {
      writeFileSync(this.join(dir, name), text, { flag: "wx" });
    } catch {
      // There already, or not to be written.
    }
  }

  /**
   * Makes an empty file with the closed list from its first moment, so nobody opens it before the list is set. What
   * lets it go (`AclCalls.make`), or null: not here (a drive without lists, no calls), the caller makes it as usual.
   */
  async make(path: string): Promise<(() => void) | null> {
    let calls: AclCalls;
    try {
      calls = await this.calls();
      if (!calls.kept(win32.dirname(path))) return null;
      return calls.make(path, privateSddl(calls.user(), false));
    } catch {
      return null;
    }
  }

  /** A file there is already. One with another name elsewhere is left: both have one list, and that one may be someone else's. */
  async closeFile(path: string, st: Stats, label = true, told = false): Promise<string | null> {
    if (st.nlink <= 1) return await this.closeInside(path, false, label, told);
    return (await this.fine(path, label)) ? null : `${path} may be open to others and is left so: the file has another name elsewhere`;
  }

  /** A file or folder of the data folder: what it inherits from there is enough. `told`: the user knows the folder above was open. */
  private async closeInside(path: string, folder: boolean, label: boolean, told = false): Promise<string | null> {
    return (await this.fine(path, label, folder)) ? null : await this.close(path, folder, told ? "inherited" : false);
  }

  /** `own`: with a list of its own, as the app sets it, not one from the folder above. */
  private async fine(path: string, label: boolean, folder = false, own = false): Promise<boolean> {
    try {
      const calls = await this.calls();
      const state = aclState(calls.read(path), calls.user(), folder);
      return ours(state) && (state.label || !label) && (state.own || !own);
    } catch {
      // `close` says what is wrong.
      return false;
    }
  }
}

// The calls of advapi32 and kernel32.

const FILE_OBJECT = 1;
const OWNER = 1;
const DACL = 4;
const LABEL = 0x10;
/** With PROTECTED_DACL_SECURITY_INFORMATION; a plain `|` would make a negative number of them. */
const OWN_DACL = (DACL | 0x80000000) >>> 0;
const PERSISTENT_ACLS = 8;

type Pointer = number & { readonly pointer: unique symbol };
/** The parts of `bun:ffi` used here: the app, whose types know no Bun, checks this file too. */
interface BunFfi {
  dlopen<K extends string>(library: string, calls: Record<K, { args: number[]; returns: number }>): { symbols: Record<K, (...args: (Pointer | number | null)[]) => Pointer> };
  FFIType: Record<"ptr" | "u32" | "i32", number>;
  ptr(memory: NodeJS.ArrayBufferView): Pointer;
  toArrayBuffer(at: Pointer, offset: number, length: number): ArrayBuffer;
}

export async function windowsAclCalls(): Promise<AclCalls> {
  // Not by its name in an `import`: the bundler of the app would look for it.
  const name = "bun:ffi";
  const { dlopen, FFIType: T, ptr, toArrayBuffer } = (await import(name)) as BunFfi;
  const adv = dlopen("advapi32.dll", {
    GetNamedSecurityInfoW: { args: [T.ptr, T.u32, T.u32, T.ptr, T.ptr, T.ptr, T.ptr, T.ptr], returns: T.u32 },
    SetFileSecurityW: { args: [T.ptr, T.u32, T.ptr], returns: T.i32 },
    SetNamedSecurityInfoW: { args: [T.ptr, T.u32, T.u32, T.ptr, T.ptr, T.ptr, T.ptr], returns: T.u32 },
    ConvertSecurityDescriptorToStringSecurityDescriptorW: { args: [T.ptr, T.u32, T.u32, T.ptr, T.ptr], returns: T.i32 },
    ConvertStringSecurityDescriptorToSecurityDescriptorW: { args: [T.ptr, T.u32, T.ptr, T.ptr], returns: T.i32 },
    GetSecurityDescriptorOwner: { args: [T.ptr, T.ptr, T.ptr], returns: T.i32 },
    OpenProcessToken: { args: [T.ptr, T.u32, T.ptr], returns: T.i32 },
    GetTokenInformation: { args: [T.ptr, T.u32, T.ptr, T.u32, T.ptr], returns: T.i32 },
    ConvertSidToStringSidW: { args: [T.ptr, T.ptr], returns: T.i32 },
  }).symbols;
  const kernel = dlopen("kernel32.dll", {
    GetCurrentProcess: { args: [], returns: T.ptr },
    CloseHandle: { args: [T.ptr], returns: T.i32 },
    CreateFileW: { args: [T.ptr, T.u32, T.u32, T.ptr, T.u32, T.u32, T.ptr], returns: T.ptr },
    LocalFree: { args: [T.ptr], returns: T.ptr },
    GetLastError: { args: [], returns: T.u32 },
    GetVolumePathNameW: { args: [T.ptr, T.ptr, T.u32], returns: T.i32 },
    GetVolumeInformationW: { args: [T.ptr, T.ptr, T.u32, T.ptr, T.ptr, T.ptr, T.ptr, T.u32], returns: T.i32 },
  }).symbols;

  const wide = (text: string) => Buffer.from(`${text}\0`, "utf16le");
  /** A long path needs the form without limits. */
  const named = (path: string) => wide(win32.toNamespacedPath(win32.resolve(path)));
  /** A place for one pointer Windows gives back. */
  class Out {
    private readonly cell = new BigUint64Array(1);
    readonly at = ptr(this.cell);
    get value(): Pointer {
      return Number(this.cell[0]) as Pointer;
    }
    free(): void {
      if (this.cell[0]) kernel.LocalFree(this.value);
    }
  }
  const failed = (call: string, code = Number(kernel.GetLastError())) => new AclError(call, code);
  const text = (at: Pointer, chars?: number): string => {
    if (chars !== undefined) return Buffer.from(toArrayBuffer(at, 0, chars * 2)).toString("utf16le").replace(/\0.*$/s, "");
    // A SID as text: up to 184 characters, read one by one, not past its end.
    let out = "";
    for (let i = 0; i < 200; i++) {
      const c = new Uint16Array(toArrayBuffer(at, i * 2, 2))[0]!;
      if (c === 0) break;
      out += String.fromCharCode(c);
    }
    return out;
  };
  const sddlOf = (descriptor: Pointer, what: number): string => {
    const str = new Out();
    const length = new Uint32Array(1);
    if (!adv.ConvertSecurityDescriptorToStringSecurityDescriptorW(descriptor, 1, what, str.at, ptr(length))) throw failed("ConvertSecurityDescriptorToStringSecurityDescriptor");
    try {
      return text(str.value, length[0]!);
    } finally {
      str.free();
    }
  };
  const parsed = <R>(sddl: string, use: (descriptor: Pointer) => R): R => {
    const descriptor = new Out();
    if (!adv.ConvertStringSecurityDescriptorToSecurityDescriptorW(ptr(wide(sddl)), 1, descriptor.at, null)) throw failed("ConvertStringSecurityDescriptorToSecurityDescriptor");
    try {
      return use(descriptor.value);
    } finally {
      descriptor.free();
    }
  };
  const setOwner = (path: string, owner: Pointer) => {
    const name = named(path);
    const code = Number(adv.SetNamedSecurityInfoW(ptr(name), FILE_OBJECT, OWNER, owner, null, null, null));
    if (code !== 0) throw failed("SetNamedSecurityInfo", code);
  };

  const token = new Out();
  if (!adv.OpenProcessToken(kernel.GetCurrentProcess(), 8 /* TOKEN_QUERY */, token.at)) throw failed("OpenProcessToken");
  let sid: string;
  try {
    const info = new BigUint64Array(32);
    const length = new Uint32Array(1);
    if (!adv.GetTokenInformation(token.value, 1 /* TokenUser */, ptr(info), info.byteLength, ptr(length))) throw failed("GetTokenInformation");
    const str = new Out();
    if (!adv.ConvertSidToStringSidW(Number(info[0]) as Pointer, str.at)) throw failed("ConvertSidToStringSid");
    sid = text(str.value);
    str.free();
  } finally {
    kernel.CloseHandle(token.value);
  }
  // Windows has short names for some accounts (`LA`, the built-in administrator): the one it gives back is compared.
  const user = /;;;([^)]+)\)/.exec(parsed(`D:(A;;FA;;;${sid})`, (d) => sddlOf(d, DACL)))?.[1] ?? sid;

  return {
    user: () => user,
    kept(path) {
      const root = new Uint16Array(1024);
      if (!kernel.GetVolumePathNameW(ptr(named(path)), ptr(root), root.length)) throw failed("GetVolumePathName");
      const flags = new Uint32Array(1);
      if (!kernel.GetVolumeInformationW(ptr(root), null, 0, null, null, ptr(flags), null, 0)) throw failed("GetVolumeInformation");
      return (flags[0]! & PERSISTENT_ACLS) !== 0;
    },
    read(path) {
      const descriptor = new Out();
      const name = named(path);
      const code = Number(adv.GetNamedSecurityInfoW(ptr(name), FILE_OBJECT, OWNER | DACL | LABEL, null, null, null, null, descriptor.at));
      if (code !== 0) throw failed("GetNamedSecurityInfo", code);
      try {
        return sddlOf(descriptor.value, OWNER | DACL | LABEL);
      } finally {
        descriptor.free();
      }
    },
    write(path, sddl) {
      // Not SetNamedSecurityInfo, which goes on through everything in the folder: `scratch`, `worktrees` and files with
      // another name elsewhere would get the list too (WIN-254).
      const name = named(path);
      const one = (what: number) => parsed(sddl, (descriptor) => Number(adv.SetFileSecurityW(ptr(name), what, descriptor)) !== 0 || failed("SetFileSecurity"));
      const done = one(OWN_DACL);
      if (done !== true) throw done;
      // The list is what keeps other users out; a drive without labels still has it.
      if (sddl.includes("S:")) one(LABEL);
    },
    make(path, sddl) {
      // Without the label, which `write` sets: making a file with one may need a privilege.
      return parsed(sddl.replace(/S:.*$/, ""), (descriptor) => {
        // SECURITY_ATTRIBUTES: its size, the descriptor, not inherited by child processes.
        const attributes = new BigUint64Array([24n, BigInt(descriptor), 0n]);
        const name = named(path);
        const file = kernel.CreateFileW(ptr(name), 0x40000000 /* GENERIC_WRITE */, 3 /* others may read and write, not move or delete */, ptr(attributes), 1 /* CREATE_NEW */, 0x80 /* FILE_ATTRIBUTE_NORMAL */, null);
        // INVALID_HANDLE_VALUE is -1, as a signed or an unsigned number.
        if (!file || Number(file) === -1 || Number(file) >= 2 ** 63) throw failed("CreateFile");
        return () => void kernel.CloseHandle(file);
      });
    },
    own(path) {
      parsed(`O:${sid}`, (descriptor) => {
        const owner = new Out();
        const byDefault = new Int32Array(1);
        if (!adv.GetSecurityDescriptorOwner(descriptor, owner.at, ptr(byDefault)) || !owner.value) throw failed("GetSecurityDescriptorOwner");
        setOwner(path, owner.value);
      });
    },
  };
}

let loaded: Promise<AclCalls> | undefined;
export const windowsAcl = new AclGuard(() => (loaded ??= windowsAclCalls()));
