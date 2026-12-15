import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile, open as openFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DaemonError } from "./errors.ts";
import { FileKeyStore, secretsPath, type FileKeyStoreOptions } from "./keystore.ts";

let root: string;
/** The data folder (`GREMLIN_HOME`) of a test: not there until the store writes. */
let home: string;
let path: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "gremlin-keys-"));
  home = join(root, "home");
  path = secretsPath(home);
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function mode(p: string): Promise<number> {
  return (await stat(p)).mode & 0o777;
}

async function failure(p: Promise<unknown>): Promise<DaemonError> {
  try {
    await p;
  } catch (err) {
    if (err instanceof DaemonError) return err;
    throw err;
  }
  throw new Error("expected a DaemonError");
}

async function open() {
  return FileKeyStore.open(path);
}

describe("FileKeyStore", () => {
  test("where file modes protect nothing (Windows): the access list is checked at the start, and set before the key is in the new file", async () => {
    await mkdir(home, { mode: 0o755 });
    const made: string[] = [];
    const protect = async (file: string) => `${file} was open to others`;
    const make = async (file: string, mode: number) => {
      made.push(file);
      return { file: await openFile(file, "wx", mode), open: null };
    };
    await writeFile(path, `{"keys":{"a":"k"}}`, { mode: 0o644 });
    const { store, warnings } = await FileKeyStore.open(path, { fileModes: false, protect, make });
    expect(warnings).toEqual([`${path} was open to others`]);
    expect(await mode(path)).toBe(0o644);
    await store.set("b", "sk-fake-2");
    expect(made).toHaveLength(1);
    expect(made[0]).toStartWith(path);
    expect(await store.get("b")).toBe("sk-fake-2");
  });

  test("a file that cannot be closed (a FAT drive) still keeps the key, and the warning has no key in it", async () => {
    const said: string[] = [];
    const warn = console.warn;
    console.warn = (line: string) => void said.push(line);
    try {
      const { store } = await FileKeyStore.open(path, { fileModes: false, protect: async () => null, make: async (file, mode) => ({ file: await openFile(file, "wx", mode), open: "is not protected: FAT" }) });
      await store.set("a", "sk-fake-1");
      expect(await store.get("a")).toBe("sk-fake-1");
    } finally {
      console.warn = warn;
    }
    expect(said).toEqual(["is not protected: FAT"]);
  });

  test("no file: no keys; the first key makes the folder 0700 and the file 0600", async () => {
    const { store, warnings } = await open();
    expect(warnings).toEqual([]);
    expect(await store.get("a")).toBeNull();
    expect(store.has("a")).toBe(false);
    await store.set("a", " sk-1 ");
    expect(await store.get("a")).toBe("sk-1");
    expect(store.has("a")).toBe(true);
    expect(await mode(home)).toBe(0o700);
    expect(await mode(path)).toBe(0o600);
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ keys: { a: "sk-1" } });
  });

  test("write, read after a restart, replace, delete; deleting what is not there writes nothing", async () => {
    const first = (await open()).store;
    await first.set("a", `sk-"quoted"\\back slash`);
    await first.set("b", "sk-b");
    const again = (await open()).store;
    expect(await again.get("a")).toBe(`sk-"quoted"\\back slash`);
    await again.set("a", "sk-a2");
    await again.delete("b");
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ keys: { a: "sk-a2" } });
    const before = (await stat(path)).mtimeMs;
    await Bun.sleep(5);
    await again.delete("nope");
    expect((await stat(path)).mtimeMs).toBe(before);
    await again.delete("a");
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ keys: {} });
    expect((await open()).store.has("a")).toBe(false);
  });

  test("a bad key is refused before anything is written", async () => {
    const { store } = await open();
    expect(await failure(store.set("a", "two\nlines"))).toMatchObject({ code: "connection_invalid", params: { field: "apiKey" } });
    expect(await failure(store.set("a", "  "))).toMatchObject({ code: "connection_invalid" });
    await expect(stat(path)).rejects.toThrow();
  });

  test("rights wider than 0600 (file) and 0700 (folder) are narrowed at open, with a warning each", async () => {
    await mkdir(home, { mode: 0o755 });
    await chmod(home, 0o755);
    await writeFile(path, JSON.stringify({ keys: { a: "sk-1" } }));
    await chmod(path, 0o644);
    const { store, warnings } = await open();
    expect(await mode(path)).toBe(0o600);
    expect(await mode(home)).toBe(0o700);
    expect(warnings).toHaveLength(2);
    expect(warnings.join("\n")).toContain("0644");
    expect(warnings.join("\n")).toContain("0755");
    expect(warnings.join("\n")).not.toContain("sk-1");
    expect(await store.get("a")).toBe("sk-1");
    // Already narrow: nothing to say.
    expect((await open()).warnings).toEqual([]);
  });

  test("a broken file is never overwritten: no keys, changes refused, a warning without the file's text", async () => {
    await mkdir(home, { mode: 0o700 });
    for (const body of ['{ "keys": { "a": "sk-secret-1"', "[]", '{"keys": []}', '{"keys": {"a": 1}}', '{"keys": {"a": ""}}', '{"keys": {"a": " sk-secret-2 "}}']) {
      await writeFile(path, body, { mode: 0o600 });
      const { store, warnings } = await open();
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain(path);
      expect(warnings[0]).not.toContain("sk-secret");
      expect(await store.get("a")).toBeNull();
      expect(store.has("a")).toBe(false);
      const err = await failure(store.set("b", "sk-b"));
      expect(err.code).toBe("keychain_failed");
      expect(err.message).not.toContain("sk-");
      expect((await failure(store.delete("a"))).code).toBe("keychain_failed");
      expect(await readFile(path, "utf8")).toBe(body);
    }
    // No leftovers of temp files.
    expect(await readdir(home)).toEqual(["secrets.json"]);
  });

  test("a file broken after open is not replaced: changes are refused while it stays so", async () => {
    const { store } = await open();
    await store.set("a", "sk-1");
    await writeFile(path, '{"keys": {"a": "sk-1"');
    expect((await failure(store.set("b", "sk-2"))).code).toBe("keychain_failed");
    expect((await failure(store.delete("a"))).code).toBe("keychain_failed");
    expect(await readFile(path, "utf8")).toBe('{"keys": {"a": "sk-1"');
    // Fixed by hand: the store goes on from the file.
    await writeFile(path, JSON.stringify({ keys: { a: "sk-1" } }));
    await store.set("b", "sk-2");
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ keys: { a: "sk-1", b: "sk-2" } });
  });

  test("each change starts from the file: another writer's delete is not undone, its key is seen", async () => {
    const one = (await open()).store;
    await one.set("a", "sk-a");
    const two = (await open()).store;
    expect(await two.get("a")).toBe("sk-a");
    await one.delete("a");
    await one.set("c", "sk-c");
    await two.set("b", "sk-b");
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ keys: { b: "sk-b", c: "sk-c" } });
    expect(two.has("a")).toBe(false);
    expect(await two.get("c")).toBe("sk-c");
  });

  test.skipIf(process.platform !== "darwin")("macOS: an inheritable ACL of the folder does not reach the file", async () => {
    await mkdir(home, { mode: 0o700 });
    const acl = Bun.spawnSync(["/bin/chmod", "+a", "everyone allow read,file_inherit", home]);
    expect(acl.exitCode).toBe(0);
    const { store } = await open();
    await store.set("a", "sk-1");
    const ls = Bun.spawnSync(["/bin/ls", "-le", path]).stdout.toString();
    expect(ls.split("\n").filter((l) => /^\s*\d+:/.test(l))).toEqual([]);
    expect(await mode(path)).toBe(0o600);
    // Control: a plain file made in the folder does inherit it.
    const plain = join(home, "plain");
    await writeFile(plain, "x");
    expect(Bun.spawnSync(["/bin/ls", "-le", plain]).stdout.toString()).toMatch(/everyone .*allow read/);
  });

  test("a file that is not UTF-8 is broken and left as it is", async () => {
    await mkdir(home, { mode: 0o700 });
    const bytes = Buffer.concat([Buffer.from('{"keys": {"a": "sk-'), Buffer.from([0xff, 0xfe]), Buffer.from('"}}')]);
    await writeFile(path, bytes, { mode: 0o600 });
    const { store, warnings } = await open();
    expect(warnings).toEqual([expect.stringContaining("not UTF-8")]);
    expect(store.has("a")).toBe(false);
    expect((await failure(store.set("b", "k"))).code).toBe("keychain_failed");
    expect(Buffer.compare(await readFile(path), bytes)).toBe(0);
  });

  test.skipIf(process.platform !== "darwin")("macOS: an ACL on an existing file is removed at open, with a warning", async () => {
    await mkdir(home, { mode: 0o700 });
    await writeFile(path, JSON.stringify({ keys: { a: "sk-1" } }), { mode: 0o600 });
    expect(Bun.spawnSync(["/bin/chmod", "+a", "everyone allow read", path]).exitCode).toBe(0);
    const { store, warnings } = await open();
    expect(warnings).toEqual([expect.stringContaining("ACL")]);
    expect(Bun.spawnSync(["/bin/ls", "-le", path]).stdout.toString()).not.toMatch(/everyone/);
    expect(await store.get("a")).toBe("sk-1");
  });

  test("a file that is not a regular file is not used", async () => {
    await mkdir(home, { mode: 0o700 });
    const elsewhere = join(root, "elsewhere.json");
    await writeFile(elsewhere, JSON.stringify({ keys: { a: "sk-1" } }), { mode: 0o600 });
    await symlink(elsewhere, path);
    const { store, warnings } = await open();
    expect(warnings).toHaveLength(1);
    expect(store.has("a")).toBe(false);
    expect((await failure(store.set("b", "k"))).code).toBe("keychain_failed");
  });

  test("an empty file or one without keys is a store without keys", async () => {
    await mkdir(home, { mode: 0o700 });
    await writeFile(path, "", { mode: 0o600 });
    expect((await open()).warnings).toEqual([]);
    await writeFile(path, "{}", { mode: 0o600 });
    const { store, warnings } = await open();
    expect(warnings).toEqual([]);
    await store.set("a", "k");
    expect(await store.get("a")).toBe("k");
  });

  test("parallel writes all land, one at a time, leaving no temp files", async () => {
    const { store } = await open();
    const n = 25;
    await Promise.all(Array.from({ length: n }, (_, i) => store.set(`k${i}`, `v${i}`)));
    await Promise.all([store.delete("k0"), store.set("k1", "changed"), store.set("extra", "x")]);
    const keys = JSON.parse(await readFile(path, "utf8")).keys as Record<string, string>;
    expect(Object.keys(keys)).toHaveLength(n);
    expect(keys.k0).toBeUndefined();
    expect(keys.k1).toBe("changed");
    expect(keys.k24).toBe("v24");
    expect(keys.extra).toBe("x");
    expect(await readdir(home)).toEqual(["secrets.json"]);
    expect(await mode(path)).toBe(0o600);
  });

  test("a failed write keeps the old keys in memory and on disk", async () => {
    const { store } = await open();
    await store.set("a", "sk-1");
    // The folder refuses new files: the temp file cannot be made.
    await chmod(home, 0o500);
    try {
      const err = await failure(store.set("b", "sk-2"));
      expect(err.code).toBe("keychain_failed");
      expect(store.has("b")).toBe(false);
      // The queue goes on after a failure.
      expect((await failure(store.delete("a"))).code).toBe("keychain_failed");
      expect(await store.get("a")).toBe("sk-1");
    } finally {
      await chmod(home, 0o700);
    }
    await store.set("b", "sk-2");
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ keys: { a: "sk-1", b: "sk-2" } });
  });

  test("a write interrupted midway (POLISH-067): the old file stays whole, no partial new file, no temp file", async () => {
    let interrupt = false;
    const writeText: FileKeyStoreOptions["writeText"] = async (file, text) => {
      if (!interrupt) return void (await file.writeFile(text, "utf8"));
      // Half of the new text is in the temp file when the write fails.
      await file.write(text.slice(0, Math.floor(text.length / 2)));
      throw new Error("disk full");
    };
    const { store } = await FileKeyStore.open(path, { writeText });
    await store.update([
      ["a", "sk-1"],
      ["b", "sk-2"],
    ]);
    const before = await readFile(path, "utf8");
    interrupt = true;
    const err = await failure(
      store.update([
        ["a", "sk-new"],
        ["b", null],
        ["c", "sk-3"],
      ]),
    );
    expect(err.code).toBe("keychain_failed");
    expect(await readFile(path, "utf8")).toBe(before);
    expect(await readdir(home)).toEqual(["secrets.json"]);
    // Nothing of the change in memory either, and a store opened again reads the old keys.
    expect([await store.get("a"), await store.get("b"), store.has("c")]).toEqual(["sk-1", "sk-2", false]);
    const again = (await open()).store;
    expect([await again.get("a"), await again.get("b"), again.has("c")]).toEqual(["sk-1", "sk-2", false]);
    // The next change goes through.
    interrupt = false;
    await store.update([["c", "sk-3"]]);
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ keys: { a: "sk-1", b: "sk-2", c: "sk-3" } });
    expect(await mode(path)).toBe(0o600);
  });

  test("update: several keys in one write; a bad value refuses the whole change before writing", async () => {
    let writes = 0;
    const { store } = await FileKeyStore.open(path, { writeText: async (file, text) => void (writes++, await file.writeFile(text, "utf8")) });
    await store.update([
      ["a", "1"],
      ["b", "2"],
      ["c", "3"],
    ]);
    expect(writes).toBe(1);
    expect((await failure(store.update([["a", "changed"], ["b", "bad\nvalue"]]))).code).toBe("connection_invalid");
    expect(writes).toBe(1);
    expect(await store.get("a")).toBe("1");
    // Nothing to change: nothing written.
    await store.update([["a", "1"], ["gone", null]]);
    expect(writes).toBe(1);
  });
});
