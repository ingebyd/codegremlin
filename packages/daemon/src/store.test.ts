import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { gremlinHome, defaultSessionsDir, SessionStore } from "./store.ts";

interface Rec {
  id: string;
  title: string;
  n?: number;
}

let root: string;
let dir: string;
let warn: ReturnType<typeof spyOn>;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "store-test-"));
  dir = join(root, "sessions");
  warn = spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(async () => {
  warn.mockRestore();
  await rm(root, { recursive: true, force: true });
});

describe("SessionStore", () => {
  test("load on a missing folder returns [] and does not create it", async () => {
    const store = new SessionStore<Rec>(dir);
    expect(await store.load()).toEqual([]);
    expect(await readdir(root)).toEqual([]);
  });

  test("load on an empty folder returns []", async () => {
    await mkdir(dir);
    expect(await new SessionStore<Rec>(dir).load()).toEqual([]);
  });

  test("save creates the folder and load returns saved records", async () => {
    const store = new SessionStore<Rec>(dir);
    await store.save({ id: "a", title: "first" });
    await store.save({ id: "b", title: "second", n: 2 });

    expect(await readdir(dir)).toEqual(["a.json", "b.json"]);
    const loaded = await new SessionStore<Rec>(dir).load();
    expect(loaded.sort((x, y) => x.id.localeCompare(y.id))).toEqual([
      { id: "a", title: "first" },
      { id: "b", title: "second", n: 2 },
    ]);
  });

  test("save overwrites an existing record and leaves no temp files", async () => {
    const store = new SessionStore<Rec>(dir);
    await store.save({ id: "a", title: "old" });
    await store.save({ id: "a", title: "new", n: 1 });

    expect(await store.load()).toEqual([{ id: "a", title: "new", n: 1 }]);
    expect(await readdir(dir)).toEqual(["a.json"]);
    expect(JSON.parse(await readFile(join(dir, "a.json"), "utf8"))).toEqual({
      id: "a",
      title: "new",
      n: 1,
    });
  });

  test("concurrent saves of one record leave one valid file", async () => {
    const store = new SessionStore<Rec>(dir);
    await Promise.all(
      Array.from({ length: 10 }, (_, i) => store.save({ id: "a", title: `v${i}`, n: i })),
    );
    const [rec] = await store.load();
    expect(rec?.id).toBe("a");
    expect(await readdir(dir)).toEqual(["a.json"]);
  });

  test("delete removes the record; deleting a missing one is a no-op", async () => {
    const store = new SessionStore<Rec>(dir);
    await store.save({ id: "a", title: "x" });
    await store.save({ id: "b", title: "y" });
    await store.delete("a");
    expect(await store.load()).toEqual([{ id: "b", title: "y" }]);

    await store.delete("a");
    await store.delete("never-existed");
    await new SessionStore<Rec>(join(root, "nope")).delete("a");
    expect(await store.load()).toEqual([{ id: "b", title: "y" }]);
  });

  test("corrupted files are skipped with a warning, the rest load", async () => {
    const store = new SessionStore<Rec>(dir);
    await store.save({ id: "good", title: "ok" });
    await writeFile(join(dir, "broken.json"), "{ not json");
    await writeFile(join(dir, "empty.json"), "");
    await writeFile(join(dir, "array.json"), "[1,2]");
    await writeFile(join(dir, "wrongid.json"), JSON.stringify({ id: "other", title: "t" }));

    expect(await store.load()).toEqual([{ id: "good", title: "ok" }]);
    expect(warn).toHaveBeenCalledTimes(4);
    const messages = warn.mock.calls.map((c: unknown[]) => String(c[0])).join("\n");
    for (const name of ["broken.json", "empty.json", "array.json", "wrongid.json"]) {
      expect(messages).toContain(name);
    }
  });

  test("load ignores non-json files, temp files and subfolders", async () => {
    const store = new SessionStore<Rec>(dir);
    await store.save({ id: "a", title: "x" });
    await writeFile(join(dir, "notes.txt"), "hello");
    await writeFile(join(dir, ".a.123.abc.tmp"), "{ partial");
    await mkdir(join(dir, "sub.json"));

    expect(await store.load()).toEqual([{ id: "a", title: "x" }]);
    expect(warn).not.toHaveBeenCalled();
  });

  test("ids that escape the folder are rejected", async () => {
    const store = new SessionStore<Rec>(dir);
    for (const id of ["", ".", "..", "../x", "a/b", "/abs", "a\\b", "a\0b", "A", "Abc", "v1.2", "-x", "_x", "a b"]) {
      await expect(store.save({ id, title: "x" })).rejects.toThrow("Invalid record id");
      await expect(store.delete(id)).rejects.toThrow("Invalid record id");
    }
    expect(await readdir(root)).toEqual([]);
  });

  test("canonical ids, including a randomUUID, are accepted", async () => {
    const store = new SessionStore<Rec>(dir);
    const uuid = crypto.randomUUID();
    for (const id of [uuid, "a", "0", "a-b_c9"]) await store.save({ id, title: id });
    const ids = (await store.load()).map((r) => r.id).sort();
    expect(ids).toEqual([uuid, "a", "0", "a-b_c9"].sort());
  });

  test("files whose name is not a valid id are skipped with a warning", async () => {
    const store = new SessionStore<Rec>(dir);
    await store.save({ id: "a", title: "x" });
    await writeFile(join(dir, "Upper.json"), JSON.stringify({ id: "Upper", title: "t" }));
    expect(await store.load()).toEqual([{ id: "a", title: "x" }]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain("Upper.json");
  });

  test("a save whose JSON loses the id is rejected and keeps the old record", async () => {
    const store = new SessionStore<Rec>(dir);
    await store.save({ id: "a", title: "old" });

    const viaToJSON = { id: "a", title: "new", toJSON: () => ({ title: "new" }) };
    await expect(store.save(viaToJSON)).rejects.toThrow("does not keep id");
    const hidden = { title: "new" } as Rec;
    Object.defineProperty(hidden, "id", { value: "a", enumerable: false });
    await expect(store.save(hidden)).rejects.toThrow("does not keep id");

    expect(await store.load()).toEqual([{ id: "a", title: "old" }]);
    expect(await readdir(dir)).toEqual(["a.json"]);
  });

  test("a record with invalid UTF-8 is skipped with a warning", async () => {
    const store = new SessionStore<Rec>(dir);
    await store.save({ id: "a", title: "x" });
    const bytes = Buffer.concat([
      Buffer.from('{"id":"bad","title":"'),
      Buffer.from([0xff, 0xfe]),
      Buffer.from('"}'),
    ]);
    await writeFile(join(dir, "bad.json"), bytes);
    expect(await store.load()).toEqual([{ id: "a", title: "x" }]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain("bad.json");
  });

  test("records and a created folder are owner-only", async () => {
    const store = new SessionStore<Rec>(dir);
    await store.save({ id: "a", title: "secret" });
    expect((await stat(dir)).mode & 0o777).toBe(0o700);
    expect((await stat(join(dir, "a.json"))).mode & 0o777).toBe(0o600);
  });

  test("load skips a FIFO named *.json instead of blocking", async () => {
    const store = new SessionStore<Rec>(dir);
    await store.save({ id: "a", title: "x" });
    const mk = Bun.spawnSync(["mkfifo", join(dir, "pipe.json")]);
    expect(mk.exitCode).toBe(0);
    expect(await store.load()).toEqual([{ id: "a", title: "x" }]);
  });

  test("an id that fits as <id>.json can be saved (temp name does not include it)", async () => {
    const store = new SessionStore<Rec>(dir);
    const id = "x".repeat(250);
    await store.save({ id, title: "long" });
    expect((await store.load()).map((r) => r.id)).toEqual([id]);
  });
});

describe("default paths", () => {
  test("GREMLIN_HOME is used when set", () => {
    expect(gremlinHome({ GREMLIN_HOME: "/tmp/ah" })).toBe("/tmp/ah");
    expect(defaultSessionsDir({ GREMLIN_HOME: "/tmp/ah" })).toBe("/tmp/ah/sessions");
  });

  test("falls back to ~/.code-gremlin when unset or empty", () => {
    const expected = join(homedir(), ".code-gremlin", "sessions");
    expect(defaultSessionsDir({})).toBe(expected);
    expect(defaultSessionsDir({ GREMLIN_HOME: "" })).toBe(expected);
  });
});
