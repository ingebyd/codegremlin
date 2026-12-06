// @vitest-environment node
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { migratePrefsFile, PrefsFile, sanitizePrefs } from "./prefs";

let dir: string | undefined;
afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
  dir = undefined;
});

test("missing or broken file: empty prefs", async () => {
  dir = await mkdtemp(join(tmpdir(), "prefs-"));
  expect(PrefsFile.in(dir).load()).toEqual({});
  await writeFile(join(dir, "ui-state.json"), "{not json");
  expect(PrefsFile.in(dir).load()).toEqual({});
});

test("saves merged fields and reads them back in a new instance", async () => {
  dir = await mkdtemp(join(tmpdir(), "prefs-"));
  const a = PrefsFile.in(dir);
  a.save({ lastSessionId: "s1" });
  a.save({ projectOrder: ["/b", "/a", "/b", 3] });
  expect(JSON.parse(await readFile(join(dir, "ui-state.json"), "utf8"))).toEqual({ lastSessionId: "s1", projectOrder: ["/b", "/a"] });
  expect(PrefsFile.in(dir).load()).toEqual({ lastSessionId: "s1", projectOrder: ["/b", "/a"] });
  a.save({ lastSessionId: undefined, junk: 1 });
  expect(PrefsFile.in(dir).load()).toEqual({ projectOrder: ["/b", "/a"] });
});

test("collapsed projects (POLISH-081): kept across instances, cleaned, an empty list stays empty", async () => {
  dir = await mkdtemp(join(tmpdir(), "prefs-"));
  const a = PrefsFile.in(dir);
  a.save({ projectOrder: ["/a"] });
  a.save({ collapsedProjects: ["/a", "scratch:", "/a", "", 7] });
  expect(PrefsFile.in(dir).load()).toEqual({ projectOrder: ["/a"], collapsedProjects: ["/a", "scratch:"] });
  a.save({ collapsedProjects: [] });
  expect(PrefsFile.in(dir).load()).toEqual({ projectOrder: ["/a"], collapsedProjects: [] });
  expect(sanitizePrefs({ collapsedProjects: "x" })).toEqual({});
});

test("sidebar mode (POLISH-113): `chat` is kept across instances, `projects` (the default) and junk are not written", async () => {
  dir = await mkdtemp(join(tmpdir(), "prefs-"));
  const a = PrefsFile.in(dir);
  a.save({ sidebarMode: "chat" });
  expect(PrefsFile.in(dir).load()).toEqual({ sidebarMode: "chat" });
  a.save({ sidebarMode: "projects" });
  expect(PrefsFile.in(dir).load()).toEqual({});
  expect(sanitizePrefs({ sidebarMode: "other" })).toEqual({});
});

test("sanitize drops wrong types", () => {
  expect(sanitizePrefs({ lastSessionId: 5, projectOrder: "x" })).toEqual({});
  expect(sanitizePrefs(null)).toEqual({});
});

test("ui-state.json moves from the old userData folder when the new one has none", async () => {
  dir = await mkdtemp(join(tmpdir(), "prefs-"));
  const oldDir = join(dir, "desktop");
  const newDir = join(dir, "Code Gremlin");
  expect(migratePrefsFile(oldDir, newDir)).toBe("no-legacy");
  await mkdir(oldDir);
  await writeFile(join(oldDir, "ui-state.json"), JSON.stringify({ lastSessionId: "s1" }));
  await writeFile(join(oldDir, "Cookies"), "");
  expect(migratePrefsFile(oldDir, newDir)).toBe("moved");
  expect(PrefsFile.in(newDir).load()).toEqual({ lastSessionId: "s1" });
  expect(existsSync(join(oldDir, "ui-state.json"))).toBe(false);
  expect(existsSync(join(oldDir, "Cookies"))).toBe(true);
});

test("ui-state.json in the new userData folder wins: the old one stays", async () => {
  dir = await mkdtemp(join(tmpdir(), "prefs-"));
  const oldDir = join(dir, "desktop");
  const newDir = join(dir, "Code Gremlin");
  await mkdir(oldDir);
  await mkdir(newDir);
  await writeFile(join(oldDir, "ui-state.json"), JSON.stringify({ lastSessionId: "old" }));
  await writeFile(join(newDir, "ui-state.json"), JSON.stringify({ lastSessionId: "new" }));
  expect(migratePrefsFile(oldDir, newDir)).toBe("exists");
  expect(PrefsFile.in(newDir).load()).toEqual({ lastSessionId: "new" });
  expect(existsSync(join(oldDir, "ui-state.json"))).toBe(true);
});

test("right panel state: open, widths per tab, collapsed blocks; junk dropped", async () => {
  expect(
    sanitizePrefs({ rightPanel: { open: true, widths: { env: 401.6, bad: -1, nan: Number.NaN, s: "320" }, collapsed: ["env", "env", 3, ""] } }),
  ).toEqual({ rightPanel: { open: true, widths: { env: 402 }, collapsed: ["env"] } });
  expect(sanitizePrefs({ rightPanel: "x" })).toEqual({});
  expect(sanitizePrefs({ rightPanel: { open: "yes", widths: [1] } })).toEqual({ rightPanel: {} });
  dir = await mkdtemp(join(tmpdir(), "prefs-"));
  const a = PrefsFile.in(dir);
  a.save({ lastSessionId: "s1" });
  a.save({ rightPanel: { open: true, widths: { env: 360 }, collapsed: [] } });
  expect(PrefsFile.in(dir).load()).toEqual({ lastSessionId: "s1", rightPanel: { open: true, widths: { env: 360 }, collapsed: [] } });
});

test("draft pictures (POLISH-176): well-formed ones kept per draft, at most four, junk dropped", () => {
  const ok = { name: "a.png", mimeType: "image/png", data: "iVBORw0KGgo=" };
  expect(
    sanitizePrefs({
      drafts: {
        images: {
          newSession: [ok, { ...ok, mimeType: "image/svg+xml" }, { ...ok, data: "not base64!" }, { ...ok, data: "AAA" }, { ...ok, name: 4 }],
          sessions: { s1: [ok, ok, ok, ok, ok], s2: [], s3: "x" },
        },
      },
    }),
  ).toEqual({ drafts: { images: { newSession: [ok], sessions: { s1: [ok, ok, ok, ok] } } } });
  expect(sanitizePrefs({ drafts: { images: { sessions: { s1: [{ ...ok, mimeType: "text/plain" }] } } } })).toEqual({ drafts: {} });
});

test("composer drafts (GUI-019): kept per session and for the new session, junk dropped, read back", async () => {
  expect(
    sanitizePrefs({ drafts: { newSession: "новая", sessions: { s1: "текст\nещё", s2: "", s3: 4, ["x".repeat(129)]: "long id" } } }),
  ).toEqual({ drafts: { newSession: "новая", sessions: { s1: "текст\nещё", ["x".repeat(129)]: "long id" } } });
  // No cap on the count: every draft the app shows comes back.
  const many = Object.fromEntries(Array.from({ length: 1500 }, (_, i) => [`s${i}`, "d"]));
  expect(Object.keys(sanitizePrefs({ drafts: { sessions: many } }).drafts!.sessions!)).toHaveLength(1500);
  expect(sanitizePrefs({ drafts: "x" })).toEqual({});
  expect(sanitizePrefs({ drafts: { newSession: "", sessions: [] } })).toEqual({ drafts: {} });
  dir = await mkdtemp(join(tmpdir(), "prefs-"));
  const a = PrefsFile.in(dir);
  a.save({ lastSessionId: "s1" });
  a.save({ drafts: { newSession: "н", sessions: { s1: "a", s2: "b" } } });
  a.save({ drafts: { sessions: { s2: "b" } } });
  expect(PrefsFile.in(dir).load()).toEqual({ lastSessionId: "s1", drafts: { sessions: { s2: "b" } } });
});

test("defaults of new sessions (CONN-039): well-formed model refs only", () => {
  expect(
    sanitizePrefs({
      defaults: { model: { connectionId: "local", modelId: "qwen3.8-27b", extra: 1 }, chipModel: { connectionId: "", modelId: "x" } },
    }),
  ).toEqual({ defaults: { model: { connectionId: "local", modelId: "qwen3.8-27b" } } });
  expect(sanitizePrefs({ defaults: "x" })).toEqual({});
});

test("defaults of new sessions are saved and read back (CONN-039)", async () => {
  dir = await mkdtemp(join(tmpdir(), "prefs-"));
  const a = PrefsFile.in(dir);
  a.save({ lastSessionId: "s1" });
  a.save({ defaults: { model: { connectionId: "lm", modelId: "google/gemma-4-12b" } } });
  expect(PrefsFile.in(dir).load()).toEqual({ lastSessionId: "s1", defaults: { model: { connectionId: "lm", modelId: "google/gemma-4-12b" } } });
  a.save({ defaults: {} });
  expect(PrefsFile.in(dir).load()).toEqual({ lastSessionId: "s1", defaults: {} });
});

test("language (POLISH-075): ru and en are kept, system and anything else mean absent", async () => {
  expect(sanitizePrefs({ language: "en" })).toEqual({ language: "en" });
  expect(sanitizePrefs({ language: "ru" })).toEqual({ language: "ru" });
  expect(sanitizePrefs({ language: "system" })).toEqual({});
  expect(sanitizePrefs({ language: "de" })).toEqual({});
  dir = await mkdtemp(join(tmpdir(), "prefs-"));
  const a = PrefsFile.in(dir);
  a.save({ lastSessionId: "s1", language: "en" });
  expect(PrefsFile.in(dir).load()).toEqual({ lastSessionId: "s1", language: "en" });
  // Main reads the same instance for the notifications: the choice is there at once.
  a.save({ language: "system" });
  expect(a.load()).toEqual({ lastSessionId: "s1" });
  expect(PrefsFile.in(dir).load()).toEqual({ lastSessionId: "s1" });
});

test("«Проверять автоматически» (REL-129): on by default, only false is kept", async () => {
  expect(sanitizePrefs({ autoUpdate: true })).toEqual({});
  expect(sanitizePrefs({ autoUpdate: "no" })).toEqual({});
  expect(sanitizePrefs({ autoUpdate: false })).toEqual({ autoUpdate: false });
  dir = await mkdtemp(join(tmpdir(), "prefs-"));
  const file = PrefsFile.in(dir);
  file.save({ autoUpdate: false });
  expect(PrefsFile.in(dir).load().autoUpdate).toBe(false);
  file.save({ autoUpdate: true });
  expect(PrefsFile.in(dir).load().autoUpdate).toBeUndefined();
});

test("draft pictures (POLISH-176) live in their own file, written only when they change; an older state's move there", async () => {
  dir = await mkdtemp(join(tmpdir(), "prefs-"));
  const pic = { name: "a.png", mimeType: "image/png", data: "iVBORw0KGgo=" };
  const images = { sessions: { s1: [pic] } };
  const main = join(dir, "ui-state.json");
  const side = join(dir, "ui-state-draft-images.json");
  const f = PrefsFile.in(dir);
  f.save({ drafts: { sessions: { s1: "hi" } }, draftImages: images });
  expect(JSON.parse(await readFile(main, "utf8"))).toEqual({ drafts: { sessions: { s1: "hi" } } });
  expect(JSON.parse(await readFile(side, "utf8"))).toEqual(images);
  // A text change does not write the pictures again, and keeps them.
  await writeFile(side, JSON.stringify({ sessions: { s1: [{ ...pic, name: "marker.png" }] } }));
  f.save({ drafts: { sessions: { s1: "hi there" } } });
  expect(JSON.parse(await readFile(side, "utf8")).sessions.s1[0].name).toBe("marker.png");
  expect(f.load().drafts).toEqual({ sessions: { s1: "hi there" }, images });
  expect(PrefsFile.in(dir).load().drafts).toEqual({ sessions: { s1: "hi there" }, images: { sessions: { s1: [{ ...pic, name: "marker.png" }] } } });
  f.save({ draftImages: null });
  expect(existsSync(side)).toBe(false);
  expect(f.load().drafts).toEqual({ sessions: { s1: "hi there" } });

  // An older ui-state.json with the pictures in it: they load, and move to their own file at the next save.
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  await writeFile(main, JSON.stringify({ drafts: { sessions: { s1: "x" }, images } }));
  const old = PrefsFile.in(dir);
  expect(old.load().drafts).toEqual({ sessions: { s1: "x" }, images });
  old.save({ theme: "dark" });
  expect(JSON.parse(await readFile(main, "utf8")).drafts).toEqual({ sessions: { s1: "x" } });
  expect(JSON.parse(await readFile(side, "utf8"))).toEqual(images);
});
