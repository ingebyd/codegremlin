import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFile, waitReadable, whileHeld, windowsFileProblem, writeHeldFile, writeInPlace, type OpenFile } from "./windows-files.ts";

const held = () => Object.assign(new Error("EBUSY: resource busy"), { code: "EBUSY" });

test("waits for a file another program holds for a moment, and gives up later", async () => {
  let tries = 0;
  expect(await whileHeld(async () => (++tries < 3 ? Promise.reject(held()) : "ok"), 1000)).toBe("ok");
  await expect(whileHeld(() => Promise.reject(held()), 20)).rejects.toThrow("EBUSY");
  tries = 0;
  await expect(whileHeld(() => (tries++, Promise.reject(new Error("other"))), 1000)).rejects.toThrow("other");
  expect(tries).toBe(1);
});

/** A file in memory that takes 3 bytes a write and fails on write number `failAt`. */
function memoryFile(content: string, failAt = Infinity, always = false) {
  let bytes = Buffer.from(content);
  let writes = 0;
  let read = 0;
  const file: OpenFile = {
    async read(buffer, offset, length, position) {
      const n = Math.min(4, length, Math.max(0, bytes.length - position));
      buffer.set(bytes.subarray(position, position + n), offset);
      read += n;
      return { bytesRead: n };
    },
    stat: async () => ({ size: bytes.length }),
    async write(data, offset, length, position) {
      if (++writes === failAt || (always && writes > failAt)) throw new Error("disk full");
      const n = Math.min(3, length);
      const next = Buffer.alloc(Math.max(bytes.length, position + n));
      bytes.copy(next);
      Buffer.from(data).copy(next, position, offset, offset + n);
      bytes = next;
      return { bytesWritten: n };
    },
    truncate: async (n) => void (bytes = Buffer.from(bytes.subarray(0, n))),
    close: async () => {},
  };
  return { file, text: () => bytes.toString(), read: () => read };
}

test("a write that fails half-way leaves the old content", async () => {
  const ok = memoryFile("old content");
  await writeInPlace(ok.file, Buffer.from("new"));
  expect(ok.text()).toBe("new");
  const bad = memoryFile("old content", 3);
  await expect(writeInPlace(bad.file, Buffer.from("something much longer"))).rejects.toThrow("disk full");
  expect(bad.text()).toBe("old content");
  const worse = memoryFile("old", 1, true);
  await expect(writeInPlace(worse.file, Buffer.from("new text"))).rejects.toThrow("could not be put back");
});

test("of a large file only what is written over is read, and a failed write brings it back (WIN-254)", async () => {
  const large = "0123456789".repeat(1000);
  const ok = memoryFile(large);
  await writeInPlace(ok.file, Buffer.from("new text"));
  expect(ok.text()).toBe("new text");
  expect(ok.read()).toBe(8);
  const bad = memoryFile(large, 3);
  await expect(writeInPlace(bad.file, Buffer.from("new text"))).rejects.toThrow("disk full");
  expect(bad.text()).toBe(large);
  // The last step, cutting off the rest, fails.
  const uncut = memoryFile(large);
  const truncate = uncut.file.truncate;
  uncut.file.truncate = async (n) => (n < large.length ? Promise.reject(new Error("locked")) : truncate(n));
  await expect(writeInPlace(uncut.file, Buffer.from("new text"))).rejects.toThrow("locked");
  expect(uncut.text()).toBe(large);
});

test("writes a new file and a shorter one over a longer", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "gremlin-held-")), "a.txt");
  await writeHeldFile(path, "long text");
  await writeHeldFile(path, "\u043e\u043a");
  expect(readFileSync(path, "utf8")).toBe("\u043e\u043a");
  writeFileSync(path, "");
  await writeHeldFile(path, "x");
  expect(readFileSync(path, "utf8")).toBe("x");
});

test("a new file that cannot be written whole is not there", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "gremlin-held-")), "new.txt");
  const half = async (file: OpenFile) => {
    await file.write(Buffer.from("ha"), 0, 2, 0);
    throw new Error("disk full");
  };
  await expect(createFile(path, Buffer.from("half"), half)).rejects.toThrow("disk full");
  expect(existsSync(path)).toBe(false);
  await waitReadable(path);
});

test("says what a failure means", () => {
  expect(windowsFileProblem(held(), "a.ts")).toContain("open in another program");
  expect(windowsFileProblem(Object.assign(new Error(), { code: "EPERM" }), "a.ts")).toContain("read-only");
  expect(windowsFileProblem(Object.assign(new Error(), { code: "ENOENT" }), "a.ts")).toBeNull();
});
