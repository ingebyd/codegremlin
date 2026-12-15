// WIN-249: on Windows no text of the app names macOS, Finder or a Mac's keys.
import { afterEach, expect, test } from "vitest";
import type { AgentApi } from "../../../shared/api";
import { shortcuts } from "@/app/shortcuts";
import { en } from "./locales/en";
import { ru } from "./locales/ru";
import { win249En, win249Ru } from "./locales/win249";
import { createI18n } from "./index";

const flat = (value: unknown, at = ""): [string, string][] => (typeof value === "string" ? [[at, value]] : Object.entries(value as object).flatMap(([k, v]) => flat(v, at ? `${at}.${k}` : k)));
afterEach(() => void delete (window as { agent?: Partial<AgentApi> }).agent);

/** Shown on macOS only: an app on a disk image, a PATH without ~/.local/bin, a search with its texts for Windows apart. */
const MAC_ONLY = new Set(["updates.errors.dmg", "updates.errors.translocated", "cliCommand.disabled.transient", "cliCommand.errors.transient", "cliCommand.pathMissing", "cliCommand.pathUnknown", "lan.nothing", "lan.noNetwork"]);

test.each([["ru", ru, win249Ru], ["en", en, win249En]] as const)("%s", (lang, dictionary, over) => {
  const texts = new Map(flat(dictionary));
  for (const key of Object.keys(over)) expect([key, texts.has(key)]).toEqual([key, true]);
  const named = /Finder|macOS|\bMac\b|zshrc|\/Users\/|~\/|«Программы»|\bApplications\b|[⌘⌥⇧]/;
  expect([...texts].filter(([key, text]) => !MAC_ONLY.has(key) && named.test(over[key] ?? text)).map(([key]) => key)).toEqual([]);

  const mac = createI18n(lang);
  for (const [key, text] of texts) if (key in over) expect(mac.getResource(lang, "translation", key)).toBe(text);
  (window as { agent?: Partial<AgentApi> }).agent = { platform: "windows" };
  const windows = createI18n(lang);
  for (const [key, text] of Object.entries(over)) expect(windows.getResource(lang, "translation", key)).toBe(text);
});

test("the keys shown in menus and tooltips", () => {
  expect(shortcuts(false)).toMatchObject({ toggleSidebar: "⌘B", deleteSession: "⌘⌫", start: "⌘↵", enter: "↵" });
  expect(shortcuts(true)).toMatchObject({ toggleSidebar: "Ctrl+B", deleteSession: "Ctrl+⌫", start: "Ctrl+↵", enter: "↵" });
});
