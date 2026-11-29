// `memory.file` (MEM-130): the settings read a memory file and replace it whole, refused over a newer file or the limit.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, readFile, realpath, rm, symlink, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStore } from "./memory/store.ts";
import { memoryFileCommand } from "./server.ts";

let root: string;
let store: MemoryStore;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "gremlin-memory-file-")));
  store = new MemoryStore(join(root, "memory"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

test("reads a missing file as empty, writes it, and refuses a write over a newer file", async () => {
  expect(memoryFileCommand(store, { file: "owner.md" })).toEqual({ file: "owner.md", text: "", revision: "", limit: 8000, dir: join(root, "memory") });
  const written = memoryFileCommand(store, { file: "owner.md", content: "## Кратко\r\n- Пишет по-русски\n\n\n", revision: "" });
  expect(written.text).toBe("## Кратко\n- Пишет по-русски\n");
  expect(written.revision).not.toBe("");
  expect(await readFile(join(root, "memory", "owner.md"), "utf8")).toBe("## Кратко\n- Пишет по-русски\n");
  // The model added a line meanwhile: the old revision no longer matches, nothing is written.
  store.append("owner.md", "- Любит чай");
  expect(() => memoryFileCommand(store, { file: "owner.md", content: "x", revision: written.revision })).toThrow(expect.objectContaining({ code: "memory_file_conflict", params: { file: "owner.md" } }));
  expect(store.read("owner.md")).toContain("Любит чай");
  // Without a revision it writes over whatever is there.
  expect(memoryFileCommand(store, { file: "projects.md", content: "- `/a` A" }).text).toBe("- `/a` A\n");
});

test("wrong fields, the limit, a link in the file's place, no memory", async () => {
  expect(() => memoryFileCommand(store, { file: "../secrets.json" })).toThrow(expect.objectContaining({ code: "memory_file_invalid", params: { field: "file" } }));
  expect(() => memoryFileCommand(store, { file: "owner.md", content: 5 })).toThrow(expect.objectContaining({ code: "memory_file_invalid", params: { field: "content" } }));
  expect(() => memoryFileCommand(store, { file: "owner.md", content: "x", revision: 1 })).toThrow(expect.objectContaining({ code: "memory_file_invalid", params: { field: "revision" } }));
  expect(() => memoryFileCommand(store, { file: "owner.md", content: "a".repeat(8001) })).toThrow(expect.objectContaining({ code: "memory_file_too_long", params: { file: "owner.md", limit: 8000, length: 8002 } }));
  await mkdir(join(root, "memory"));
  await writeFile(join(root, "target.md"), "secret");
  await symlink(join(root, "target.md"), join(root, "memory", "projects.md"));
  expect(() => memoryFileCommand(store, { file: "projects.md" })).toThrow(expect.objectContaining({ code: "memory_file_failed", params: { file: "projects.md" } }));
  expect(() => memoryFileCommand(store, { file: "projects.md", content: "x" })).toThrow(expect.objectContaining({ code: "memory_file_failed" }));
  expect(await readFile(join(root, "target.md"), "utf8")).toBe("secret");
  expect(() => memoryFileCommand(undefined, { file: "owner.md" })).toThrow(expect.objectContaining({ code: "memory_unavailable" }));
});
