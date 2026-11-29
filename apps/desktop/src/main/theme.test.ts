// @vitest-environment node
// POLISH-116: the «Тема» choice is kept in ui-state.json and put into `nativeTheme.themeSource`.
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { PrefsFile, sanitizePrefs } from "./prefs";
import { applyTheme, type ThemeTarget } from "./theme";

let dir: string | undefined;
afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
  dir = undefined;
});

test("the choice survives a restart; `system` is the default and is not written", async () => {
  dir = await mkdtemp(join(tmpdir(), "prefs-"));
  const a = PrefsFile.in(dir);
  a.save({ theme: "dark" });
  expect(PrefsFile.in(dir).load()).toEqual({ theme: "dark" });
  a.save({ theme: "light", language: "en" });
  expect(PrefsFile.in(dir).load()).toEqual({ theme: "light", language: "en" });
  a.save({ theme: "system" });
  expect(JSON.parse(await readFile(join(dir, "ui-state.json"), "utf8"))).toEqual({ language: "en" });
});

test("anything but the three choices is dropped", () => {
  expect(sanitizePrefs({ theme: "sepia" })).toEqual({});
  expect(sanitizePrefs({ theme: 1 })).toEqual({});
  expect(sanitizePrefs({ theme: "dark" })).toEqual({ theme: "dark" });
});

test("applyTheme sets the source; absent is `system`; the same source is not set again", () => {
  const sets: string[] = [];
  let source: ThemeTarget["themeSource"] = "system";
  const target: ThemeTarget = {
    get themeSource() {
      return source;
    },
    set themeSource(v) {
      sets.push(v);
      source = v;
    },
  };
  applyTheme(target, "dark");
  applyTheme(target, "dark");
  applyTheme(target, "light");
  applyTheme(target, undefined);
  expect(sets).toEqual(["dark", "light", "system"]);
});
