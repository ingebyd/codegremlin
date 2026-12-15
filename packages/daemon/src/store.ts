import { randomUUID } from "node:crypto";
import type { Dirent } from "node:fs";
import { mkdir, open, readdir, readFile, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { platform } from "./platform/index.ts";

const RECORD_EXT = ".json";

// Fatal: damaged UTF-8 is a corrupted record, not text with U+FFFD in it.
const utf8 = new TextDecoder("utf-8", { fatal: true });

/** Data home: `GREMLIN_HOME`, or `~/.code-gremlin` when unset or empty. */
export function gremlinHome(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.GREMLIN_HOME;
  return home ? home : join(homedir(), ".code-gremlin");
}

/** Default folder for session records: `<GREMLIN_HOME>/sessions`. */
export function defaultSessionsDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(gremlinHome(env), "sessions");
}

/**
 * Canonical record id: lowercase letters, digits, `-` and `_`, not starting
 * with `-` or `_` (a `crypto.randomUUID()` fits). Lowercase only, so two ids
 * never share a file on a case-insensitive filesystem (default on macOS),
 * and no `.` or separators, so the file stays inside the store folder.
 */
export const RECORD_ID_PATTERN = /^[a-z0-9][a-z0-9_-]*$/;

/** Throws if `id` is not a canonical record id (see `RECORD_ID_PATTERN`). */
export function assertSafeId(id: string): void {
  if (typeof id !== "string" || !RECORD_ID_PATTERN.test(id)) {
    throw new Error(`Invalid record id: ${JSON.stringify(id)}`);
  }
}

function isErrno(err: unknown, code: string): boolean {
  return (err as NodeJS.ErrnoException | null)?.code === code;
}

/**
 * Generic on-disk store: one JSON file per record at `<dir>/<id>.json`.
 * Writes are atomic (temp file in the same folder, fsync, then rename).
 * The folder is created on the first write.
 */
export class SessionStore<T extends { id: string }> {
  constructor(readonly dir: string) {}

  private pathFor(id: string): string {
    assertSafeId(id);
    return join(this.dir, id + RECORD_EXT);
  }

  /**
   * Reads every record. A missing folder yields `[]`. A file that cannot be
   * read or parsed, whose name is not a valid id, or whose `id` does not
   * match its file name, is skipped with a warning; the rest still load.
   */
  async load(): Promise<T[]> {
    let entries: Dirent[];
    try {
      entries = await readdir(this.dir, { withFileTypes: true });
    } catch (err) {
      if (isErrno(err, "ENOENT")) return [];
      throw err;
    }

    const records: T[] = [];
    // Only regular files: a FIFO or device named *.json could block readFile.
    const names = entries
      .filter((e) => e.isFile() && e.name.endsWith(RECORD_EXT))
      .map((e) => e.name)
      .sort();
    for (const name of names) {
      const file = join(this.dir, name);
      const expectedId = name.slice(0, -RECORD_EXT.length);
      try {
        if (!RECORD_ID_PATTERN.test(expectedId)) {
          throw new Error(`file name is not a valid record id`);
        }
        const data: unknown = JSON.parse(utf8.decode(await readFile(file)));
        if (
          typeof data !== "object" ||
          data === null ||
          Array.isArray(data) ||
          (data as { id?: unknown }).id !== expectedId
        ) {
          throw new Error(`record id does not match file name "${expectedId}"`);
        }
        records.push(data as T);
      } catch (err) {
        console.warn(
          `[store] skipping unreadable record ${file}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    return records;
  }

  /** Writes the record atomically, replacing any previous version. */
  async save(record: T): Promise<void> {
    const target = this.pathFor(record.id);
    const json = JSON.stringify(record, null, 2);
    if (json === undefined) throw new Error("Record is not JSON-serializable");
    // What load() will see must carry the same id (toJSON or a non-enumerable
    // id could drop it); otherwise a good file is replaced by a skipped one.
    const written: unknown = JSON.parse(json);
    if (
      typeof written !== "object" ||
      written === null ||
      Array.isArray(written) ||
      (written as { id?: unknown }).id !== record.id
    ) {
      throw new Error(`Serialized record does not keep id ${JSON.stringify(record.id)}`);
    }

    // Records hold full transcripts: owner-only folder and files.
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    // Short random name, independent of the id, so long ids do not hit
    // the file name length limit. Not *.json, so load() never sees it.
    const tmp = join(this.dir, `.${randomUUID()}.tmp`);
    try {
      const fh = await open(tmp, "wx", 0o600);
      try {
        await fh.writeFile(json + "\n", "utf8");
        await fh.sync();
      } finally {
        await fh.close();
      }
      await platform.replaceFile(tmp, target);
    } catch (err) {
      await unlink(tmp).catch(() => {});
      throw err;
    }
  }

  /** Removes the record. Deleting a missing record is not an error. */
  async delete(id: string): Promise<void> {
    try {
      await unlink(this.pathFor(id));
    } catch (err) {
      if (isErrno(err, "ENOENT")) return;
      throw err;
    }
  }
}
