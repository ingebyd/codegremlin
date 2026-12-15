// Writes to `<GREMLIN_HOME>/config.json` (SPEC 9). Other parts of the daemon keep their own keys in the
// same file (profiles, Auto rules), so a writer changes only its own key and keeps the rest as it is.
import { mkdir, readFile, rm } from "node:fs/promises";
import { dirname } from "node:path";
import { DaemonError } from "./errors.ts";
import { platform } from "./platform/index.ts";

/** Writes per file path, one at a time, so two read-change-write rounds never lose each other's change. */
const tails = new Map<string, Promise<unknown>>();

/**
 * Reads `config.json`, lets `change` edit the parsed object and writes it back atomically (temp file and
 * rename, owner-only). A missing file starts as `{}`. A file that is not a JSON object is never
 * overwritten: `config_write_failed`. Resolves with what `change` returned.
 */
export function updateConfig<T>(path: string, change: (body: Record<string, unknown>) => T): Promise<T> {
  const prev = tails.get(path) ?? Promise.resolve();
  const op = prev.catch(() => {}).then(async () => {
    let body: Record<string, unknown> = {};
    let raw: string | null = null;
    try {
      raw = await readFile(path, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw writeFailed(path, err);
    }
    if (raw !== null && raw.trim()) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch (err) {
        throw writeFailed(path, err);
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw writeFailed(path, new Error("not a JSON object"));
      body = parsed as Record<string, unknown>;
    }
    const result = change(body);
    const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
    try {
      await mkdir(dirname(path), { recursive: true });
      // Closed to others before anything is in it, also where modes do not count (Windows).
      const { file } = await platform.makePrivateFile(tmp, 0o600);
      try {
        await file.writeFile(`${JSON.stringify(body, null, 2)}\n`, "utf8");
      } finally {
        await file.close();
      }
      await platform.replaceFile(tmp, path);
    } catch (err) {
      await rm(tmp, { force: true }).catch(() => {});
      throw writeFailed(path, err);
    }
    return result;
  });
  tails.set(path, op);
  void op.finally(() => {
    if (tails.get(path) === op) tails.delete(path);
  }).catch(() => {});
  return op;
}

function writeFailed(path: string, err: unknown): DaemonError {
  return new DaemonError("config_write_failed", { path }, err instanceof Error ? err.message : String(err));
}
