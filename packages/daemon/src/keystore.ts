// API keys of connections (SPEC 9): in `<GREMLIN_HOME>/secrets.json` (owner-only), never in `config.json`.
import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, open as openFile, readFile, rm, stat, type FileHandle } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DaemonError } from "./errors.ts";
import { platform, type HostPlatform } from "./platform/index.ts";
import { gremlinHome } from "./store.ts";

/** Where API keys live. The daemon uses `FileKeyStore`; tests pass `MemoryKeyStore`. */
export interface KeyStore {
  /** The key stored under `account`, or `null` when there is none. */
  get(account: string): Promise<string | null>;
  /** Stores (or replaces) the key under `account`. */
  set(account: string, key: string): Promise<void>;
  /** Removes the key; no key is not an error. */
  delete(account: string): Promise<void>;
  /**
   * Several keys stored (a string) and removed (`null`) as one change: all of them land or none does.
   * Every value is checked before anything is written. Absent: the caller makes the changes one by one.
   */
  update?(changes: ReadonlyArray<readonly [account: string, key: string | null]>): Promise<void>;
  /**
   * Whether a key is stored under `account`, when the store knows without a read. A connection whose
   * reference has no key shows as one without a key (`hasKey: false`). Absent: the reference counts.
   */
  has?(account: string): boolean;
}

/** A key the store can take: one line of printable text without surrounding spaces. */
export function checkKey(key: unknown): string {
  if (typeof key !== "string") throw new DaemonError("connection_invalid", { field: "apiKey" });
  const trimmed = key.trim();
  // eslint-disable-next-line no-control-regex
  if (!trimmed || trimmed.length > 4096 || /[\x00-\x1f\x7f]/.test(trimmed)) throw new DaemonError("connection_invalid", { field: "apiKey" });
  return trimmed;
}

/** `<GREMLIN_HOME>/secrets.json`. */
export function secretsPath(home: string = gremlinHome()): string {
  return join(home, "secrets.json");
}

const FILE_MODE = 0o600;
const DIR_MODE = 0o700;

/** The error of a store that cannot read or write its file. The code predates the file (CONN-034). */
function storeFailed(detail: string): DaemonError {
  return new DaemonError("keychain_failed", undefined, detail);
}

/** Test seams of `FileKeyStore`. */
export interface FileKeyStoreOptions {
  /** Writes the file's text into the temp file. Tests make it fail midway (an interrupted write). */
  writeText?: (file: FileHandle, text: string) => Promise<void>;
  /** Default: the system's (`HostPlatform.fileModes`, `HostPlatform.protectFile`). */
  fileModes?: boolean;
  protect?: HostPlatform["protectFile"];
  make?: HostPlatform["makePrivateFile"];
}

/**
 * Keys in one JSON file `{"keys": {"<reference>": "<key>"}}`, owner-only (0600, folder 0700). The file
 * is read at `open` and again before every change; a change writes it whole through a temp file in the
 * same folder (0600 from its creation, flushed with fsync) and `rename`, one change at a time, and takes
 * effect in memory only after the write: an interrupted write leaves the old file whole and no new one. A file that cannot be
 * read as such is never overwritten: broken at `open`, the store has no keys and refuses changes until
 * the file is fixed and the daemon restarts; broken later, changes are refused while it stays so.
 */
export class FileKeyStore implements KeyStore {
  private keys = new Map<string, string>();
  /** Why the file is unusable; `undefined`: it is fine (or not there yet). */
  private broken: string | undefined;
  private tail: Promise<unknown> = Promise.resolve();

  private constructor(
    readonly path: string,
    private readonly opts: FileKeyStoreOptions = {},
  ) {}

  /**
   * Reads the file. Rights wider than 0600 (file) or 0700 (folder) are narrowed, with a warning each; where modes do
   * not keep others out (Windows) the file's access list is checked and repaired, with a warning (WIN-248);
   * a broken file gives a warning and is left as it is. Never throws.
   */
  static async open(path: string, opts: FileKeyStoreOptions = {}): Promise<{ store: FileKeyStore; warnings: string[] }> {
    const store = new FileKeyStore(path, opts);
    const warnings = (opts.fileModes ?? platform.fileModes) ? await narrowRights(path) : await (opts.protect ?? platform.protectFile)(path).then((w) => (w === null ? [] : [w]));
    const state = await readSecrets(path);
    if (typeof state === "string") {
      store.broken = state;
      warnings.push(`${state}; it is left as it is, connections with keys have none until it is fixed`);
    } else store.keys = state;
    return { store, warnings };
  }

  async get(account: string): Promise<string | null> {
    return this.keys.get(account) ?? null;
  }

  has(account: string): boolean {
    return this.keys.has(account);
  }

  async set(account: string, key: string): Promise<void> {
    const value = checkKey(key);
    return this.change((next) => {
      next.set(account, value);
      return true;
    });
  }

  delete(account: string): Promise<void> {
    return this.change((next) => next.delete(account));
  }

  async update(changes: ReadonlyArray<readonly [account: string, key: string | null]>): Promise<void> {
    const checked = changes.map(([account, key]) => [account, key === null ? null : checkKey(key)] as const);
    return this.change((next) => {
      let changed = false;
      for (const [account, key] of checked) {
        if (key === null) changed = next.delete(account) || changed;
        else if (next.get(account) !== key) {
          next.set(account, key);
          changed = true;
        }
      }
      return changed;
    });
  }

  /**
   * One change at a time. Each starts from the file as it is now, not from what `open` read: a file
   * broken meanwhile is not replaced, and a change made by someone else is not undone. `edit` works on
   * a copy; when it changed something, the copy is written, then used.
   */
  private change(edit: (next: Map<string, string>) => boolean): Promise<void> {
    const run = this.tail.catch(() => {}).then(async () => {
      if (this.broken) throw storeFailed(this.broken);
      const current = await readSecrets(this.path);
      if (typeof current === "string") throw storeFailed(current);
      this.keys = current;
      const next = new Map(current);
      if (!edit(next)) return;
      await this.write(next);
      this.keys = next;
    });
    this.tail = run;
    return run;
  }

  private async write(keys: Map<string, string>): Promise<void> {
    const dir = dirname(this.path);
    const tmp = `${this.path}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
    const text = `${JSON.stringify({ keys: Object.fromEntries(keys) }, null, 2)}\n`;
    try {
      await mkdir(dir, { recursive: true, mode: DIR_MODE });
      // Created empty and owner-only: the rights are made exact before any key is in the file.
      // Windows: with its own access list, which it keeps when it is moved into place. Where there can be none (a FAT drive)
      // the key is stored all the same: the user is told, here and at the start.
      const { file, open } = await (this.opts.make ?? platform.makePrivateFile)(tmp, FILE_MODE);
      if (open !== null) console.warn(open);
      try {
        // The umask can only narrow `mode`; this makes the rights exact.
        await file.chmod(FILE_MODE);
        // macOS: an inheritable ACL of the folder may grant others reads that the mode does not show.
        if (!removeAcl(tmp)) throw new Error(`cannot remove the ACL of ${tmp}`);
        await (this.opts.writeText ?? writeAll)(file, text);
        // On disk before the rename: a crash right after it never leaves an empty or partial file.
        await file.sync();
      } finally {
        await file.close();
      }
      await platform.replaceFile(tmp, this.path);
    } catch (err) {
      await rm(tmp, { force: true }).catch(() => {});
      throw storeFailed(`cannot write ${this.path}: ${(err as Error).message}`);
    }
    // The rename itself is durable once the folder is flushed. Best effort: the new file is in place already.
    await syncDir(dir).catch(() => {});
  }
}

/** Narrows the rights of the file to 0600 and of its folder to 0700: a warning for each that was wider. */
async function narrowRights(path: string): Promise<string[]> {
  const warnings: string[] = [];
  const dir = dirname(path);
  try {
    const d = await stat(dir);
    if ((d.mode & 0o777 & ~DIR_MODE) !== 0) {
      await chmod(dir, DIR_MODE);
      warnings.push(`${dir} was open to others (${octal(d.mode)}); set to 0700`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") warnings.push(`cannot check the rights of ${dir}: ${(err as Error).message}`);
  }
  try {
    const f = await lstat(path);
    if (f.isFile() && (f.mode & 0o777 & ~FILE_MODE) !== 0) {
      await chmod(path, FILE_MODE);
      warnings.push(`${path} was open to others (${octal(f.mode)}); set to 0600`);
    }
    // macOS: an ACL may grant others reads that the mode does not show.
    if (f.isFile() && hasAcl(path)) {
      if (removeAcl(path)) warnings.push(`${path} had an ACL that may open it to others; removed`);
      else warnings.push(`${path} has an ACL that may open it to others and it could not be removed`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") warnings.push(`cannot check the rights of ${path}: ${(err as Error).message}`);
  }
  return warnings;
}

async function writeAll(file: FileHandle, text: string): Promise<void> {
  await file.writeFile(text, "utf8");
}

async function syncDir(dir: string): Promise<void> {
  const d = await openFile(dir, "r");
  try {
    await d.sync();
  } finally {
    await d.close();
  }
}

/** The file's keys (none when there is no file), or why it cannot be used, for logs and `detail`. */
async function readSecrets(path: string): Promise<Map<string, string> | string> {
  let raw: string;
  try {
    if (!(await lstat(path)).isFile()) return `${path} is broken: not a regular file`;
    raw = await readFile(path).then((bytes) => strictUtf8.decode(bytes));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return new Map();
    // Never quote the text: it may hold keys.
    if (err instanceof TypeError) return `${path} is broken: not UTF-8`;
    return `cannot read ${path}: ${(err as Error).message}`;
  }
  const parsed = parseSecrets(raw);
  return typeof parsed === "string" ? `${path} is broken: ${parsed}` : parsed;
}

/** The keys of the file's text, or why it is not a secrets file. */
function parseSecrets(raw: string): Map<string, string> | string {
  if (!raw.trim()) return new Map();
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    // The parser's message may quote the file's text, keys included.
    return "not JSON";
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return "not a JSON object";
  const keys = (body as { keys?: unknown }).keys;
  if (keys === undefined) return new Map();
  if (!keys || typeof keys !== "object" || Array.isArray(keys)) return "`keys` is not an object";
  const map = new Map<string, string>();
  for (const [account, key] of Object.entries(keys)) {
    // The same check as a key being stored: one that could not have been stored is not used.
    let valid = false;
    try {
      valid = typeof key === "string" && checkKey(key) === key;
    } catch {}
    if (!valid) return `the key of ${JSON.stringify(account)} is not a valid key`;
    map.set(account, key as string);
  }
  return map;
}

/** Bad bytes are an error, not a replacement character a later write would keep. */
const strictUtf8 = new TextDecoder("utf-8", { fatal: true });

/** macOS: whether the file has ACL entries (`ls -le` lists them as `N: ...`). Elsewhere: false. */
function hasAcl(path: string): boolean {
  if (process.platform !== "darwin") return false;
  const r = Bun.spawnSync(["/bin/ls", "-led", path], { stdout: "pipe", stderr: "ignore" });
  return r.stdout.toString().split("\n").some((line) => /^\s*\d+:/.test(line));
}

/** macOS: removes every ACL entry of the file (`chmod -N`). Elsewhere there is nothing to remove. */
function removeAcl(path: string): boolean {
  if (process.platform !== "darwin") return true;
  return Bun.spawnSync(["/bin/chmod", "-N", path], { stdout: "ignore", stderr: "ignore" }).exitCode === 0;
}

function octal(mode: number): string {
  return `0${(mode & 0o777).toString(8)}`;
}

/** In-memory key store for tests. `fail` makes the next calls throw `keychain_failed`. */
export class MemoryKeyStore implements KeyStore {
  readonly keys = new Map<string, string>();
  fail = false;
  reads = 0;

  async get(account: string): Promise<string | null> {
    this.check();
    this.reads++;
    return this.keys.get(account) ?? null;
  }

  has(account: string): boolean {
    return this.keys.has(account);
  }

  async set(account: string, key: string): Promise<void> {
    this.check();
    this.keys.set(account, checkKey(key));
  }

  async delete(account: string): Promise<void> {
    this.check();
    this.keys.delete(account);
  }

  async update(changes: ReadonlyArray<readonly [account: string, key: string | null]>): Promise<void> {
    this.check();
    const checked = changes.map(([account, key]) => [account, key === null ? null : checkKey(key)] as const);
    for (const [account, key] of checked) {
      if (key === null) this.keys.delete(account);
      else this.keys.set(account, key);
    }
  }

  private check(): void {
    if (this.fail) throw new DaemonError("keychain_failed", undefined, "test failure");
  }
}
