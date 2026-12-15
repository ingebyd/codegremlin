// Writing a file on Windows (WIN-246), where another program may hold it: an editor, a virus scanner, an indexer.
import { open, stat, unlink } from "node:fs/promises";

const HELD = new Set(["EPERM", "EACCES", "EBUSY"]);
const codeOf = (err: unknown) => (err as NodeJS.ErrnoException | null)?.code ?? "";
export const isHeld = (err: unknown) => HELD.has(codeOf(err));

/** Tries `op` again while another program holds the file, for `forMs`: a scanner lets go of a new file in a moment. */
export async function whileHeld<T>(op: () => Promise<T>, forMs: number): Promise<T> {
  const until = Date.now() + forMs;
  for (let wait = 10; ; wait = Math.min(wait * 2, 200)) {
    try {
      return await op();
    } catch (err) {
      if (!isHeld(err) || Date.now() + wait > until) throw err;
      await new Promise((r) => setTimeout(r, wait));
    }
  }
}

/** The parts of an open file `writeInPlace` uses. */
export interface OpenFile {
  read(buffer: Uint8Array, offset: number, length: number, position: number): Promise<{ bytesRead: number }>;
  stat(): Promise<{ size: number }>;
  write(data: Uint8Array, offset: number, length: number, position: number): Promise<{ bytesWritten: number }>;
  truncate(length: number): Promise<void>;
  close(): Promise<void>;
}

/** Writes `data` from the start of the file and makes the file `size` long. */
async function put(file: OpenFile, data: Uint8Array, size = data.length): Promise<void> {
  for (let at = 0; at < data.length; ) at += (await file.write(data, at, data.length - at, at)).bytesWritten;
  await file.truncate(size);
}

/** The first `length` bytes, or all there are. */
async function head(file: OpenFile, length: number): Promise<Uint8Array> {
  const bytes = new Uint8Array(length);
  let at = 0;
  while (at < length) {
    const { bytesRead } = await file.read(bytes, at, length - at, at);
    if (bytesRead === 0) break;
    at += bytesRead;
  }
  return bytes.subarray(0, at);
}

/**
 * Writes `data` over the open `file`: opened first, so a held file fails before anything in it
 * changes, and a write that fails half-way (a full disk, a locked part) puts the old content back. In place and not by a
 * rename: that fails on a file another program merely reads, and drops the file's access rights. Of the old content only
 * what `data` goes over is read (WIN-254): the rest of a larger file stays as it is until the last step cuts it off.
 */
export async function writeInPlace(file: OpenFile, data: Uint8Array): Promise<void> {
  const { size } = await file.stat();
  const old = await head(file, Math.min(size, data.length));
  try {
    await put(file, data);
  } catch (err) {
    await put(file, old, size).catch(() => {
      throw new Error(`the write failed and the old content could not be put back: ${err instanceof Error ? err.message : String(err)}`);
    });
    throw err;
  }
}

const HELD_MS = 2000;

/** Only `EBUSY` passes by itself here: a file the user may not read stays so. */
export async function waitReadable(path: string, forMs = HELD_MS): Promise<void> {
  const tryOpen = () => open(path, "r").then((f) => f.close(), (err) => (codeOf(err) === "EBUSY" ? Promise.reject(err) : undefined));
  await whileHeld(tryOpen, forMs).catch(() => {});
}

/** A new file, whole or not at all. */
export async function createFile(path: string, data: Uint8Array, write: (file: OpenFile) => Promise<void> = (file) => put(file, data)): Promise<void> {
  const file = await open(path, "wx");
  try {
    await write(file);
  } catch (err) {
    await file.close();
    await unlink(path).catch(() => {});
    throw err;
  }
  await file.close();
}

export async function writeHeldFile(path: string, content: string, forMs = HELD_MS): Promise<void> {
  const data = Buffer.from(content, "utf8");
  const info = await stat(path).catch(() => null);
  // Read-only does not pass by itself.
  const wait = info && !(info.mode & 0o200) ? 0 : forMs;
  const file = await whileHeld(() => open(path, "r+"), wait).catch((err) => {
    if (codeOf(err) === "ENOENT") return null;
    throw err;
  });
  if (!file) return await createFile(path, data);
  try {
    // From the open file: another one may stand at the path by now.
    await writeInPlace(file, data);
  } finally {
    await file.close();
  }
}

export function windowsFileProblem(err: unknown, path: string): string | null {
  switch (codeOf(err)) {
    case "EBUSY":
      return `${path} is open in another program that keeps others out. Nothing was changed. Ask the user to close it there, then try again.`;
    case "EPERM":
    case "EACCES":
      return `Windows denied access to ${path}: it is read-only, protected, or held by another program. Nothing was changed.`;
    case "ENAMETOOLONG":
      return `The path ${path} is too long for Windows.`;
    default:
      return null;
  }
}
