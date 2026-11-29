import { describe, expect, test } from "vitest";
import { createI18n, pickLanguage } from ".";
import { resolveLanguage } from "../../../shared/language";
import { formatters } from "./format";
import { en } from "./locales/en";
import { ru } from "./locales/ru";

describe("language", () => {
  test("Russian for any Russian locale, English otherwise", () => {
    expect(pickLanguage(["ru-RU"])).toBe("ru");
    expect(pickLanguage(["ru"])).toBe("ru");
    expect(pickLanguage(["de-DE", "ru-RU"])).toBe("ru");
    expect(pickLanguage(["en-GB"])).toBe("en");
    expect(pickLanguage(["fr-FR"])).toBe("en");
    expect(pickLanguage([])).toBe("en");
  });

  test("the setting (POLISH-075): a picked language wins, system or none takes the system's", () => {
    expect(resolveLanguage("en", ["ru-RU"])).toBe("en");
    expect(resolveLanguage("ru", ["en-US"])).toBe("ru");
    expect(resolveLanguage("system", ["ru-RU"])).toBe("ru");
    expect(resolveLanguage(undefined, ["en-GB"])).toBe("en");
  });
});

describe("plurals", () => {
  test("Russian: one, few, many", () => {
    const { t } = createI18n("ru");
    expect([1, 2, 5, 11, 21, 22, 25, 101, 111].map((count) => t("common.sessions", { count }))).toEqual([
      "1 сессия",
      "2 сессии",
      "5 сессий",
      "11 сессий",
      "21 сессия",
      "22 сессии",
      "25 сессий",
      "101 сессия",
      "111 сессий",
    ]);
  });

  test("English: one, other", () => {
    const { t } = createI18n("en");
    expect([1, 2, 5].map((count) => t("common.sessions", { count }))).toEqual(["1 session", "2 sessions", "5 sessions"]);
  });
});

describe("dictionaries", () => {
  /** Keys without the plural suffix, so ru (_one/_few/_many) and en (_one/_other) compare equal. */
  function keys(obj: object, prefix = ""): string[] {
    return Object.entries(obj).flatMap(([k, v]) =>
      typeof v === "string" ? [`${prefix}${k.replace(/_(one|few|many|other)$/, "")}`] : keys(v as object, `${prefix}${k}.`),
    );
  }

  test("ru and en have the same keys", () => {
    expect([...new Set(keys(en))].sort()).toEqual([...new Set(keys(ru))].sort());
  });

  test("no em dash in any string", () => {
    const all = JSON.stringify([ru, en]);
    expect(all).not.toContain("—");
  });
});

describe("Intl formatting follows the language", () => {
  test("numbers", () => {
    expect(formatters("ru").number(24600.5)).toBe("24 600,5");
    expect(formatters("en").number(24600.5)).toBe("24,600.5");
  });
  test("percent", () => {
    expect(formatters("ru").percent(0.238)).toBe("23,8 %");
    expect(formatters("en").percent(0.238)).toBe("23.8%");
  });
  test("time", () => {
    const d = new Date(2026, 10, 20, 14, 2);
    expect(formatters("ru").time(d)).toBe("14:02");
    expect(formatters("en").time(d)).toMatch(/^02:02\s?PM$/);
  });
});

describe("CHIP-030 texts", () => {
  test("stop dividers and the deleted chip's report, ru and en", () => {
    const ru = createI18n("ru").t;
    const en = createI18n("en").t;
    expect(ru("chips.stoppedRestart", { time: "14:41" })).toBe("остановлен при перезапуске · 14:41");
    expect(ru("chips.stoppedDelete", { time: "14:41" })).toBe("остановлен при удалении · 14:41");
    expect(ru("chips.stoppedOther", { time: "14:41" })).toBe("остановлен · 14:41");
    expect(ru("chips.report.deleted", { title: "X" })).toBe("Чип «X» удалён");
    expect(en("chips.stopped", { time: "14:41" })).toBe("stopped by you · 14:41 · parent notified");
    expect(en("chips.stoppedRestart", { time: "14:41" })).toBe("stopped by a restart · 14:41");
    expect(en("chips.stoppedDelete", { time: "14:41" })).toBe("stopped by a delete · 14:41");
    expect(en("chips.stoppedOther", { time: "14:41" })).toBe("stopped · 14:41");
    expect(en("chips.report.deleted", { title: "X" })).toBe("Chip “X” was deleted");
  });
});
