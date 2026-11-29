// POLISH-111: the placeholder of a running turn («↵ отправить, ⌘↵ в очередь», en «↵ send, ⌘↵ queue»)
// is drawn over the empty box with each key in its own element (lowered onto the text's line) and a
// wider space after the comma. The native placeholder stays for screen readers, transparent; the hint
// lets clicks through and is gone once there is text.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, test } from "vitest";
import { en } from "../../i18n/locales/en";
import { ru } from "../../i18n/locales/ru";
import { ComposerFrame } from "./ComposerFrame";

afterEach(cleanup);

const css = readFileSync(resolve(import.meta.dirname, "Composer.module.css"), "utf8");
const rule = (selector: string) => css.match(new RegExp(`(^|\\n)${selector.replace(/[.:]/g, "\\$&")} \\{([^}]*)\\}`))?.[2] ?? "";

function Box({ placeholder }: { placeholder: string }) {
  const [value, setValue] = useState("");
  return <ComposerFrame value={value} onChange={setValue} placeholder={placeholder} send={<button type="button">s</button>} />;
}

const textbox = () => screen.getByRole("textbox") as HTMLTextAreaElement;
const hint = () => screen.queryByTestId("composer-hint");

describe("POLISH-111: key hint in the placeholder", () => {
  test.each([
    ["ru", ru.composer.placeholderRunning, ["↵", " отправить", ",", "⌘↵", " в очередь"]],
    ["en", en.composer.placeholderRunning, ["↵", " send", ",", "⌘↵", " queue"]],
  ])("%s: keys as elements, a comma with its own space, gone on typing", (_lang, text, parts) => {
    render(<Box placeholder={text} />);
    const el = hint();
    expect(el).toBeTruthy();
    expect(el!.getAttribute("aria-hidden")).toBe("true");
    expect(Array.from(el!.querySelectorAll("kbd"), (k) => k.textContent)).toEqual(["↵", "⌘↵"]);
    for (const k of el!.querySelectorAll("kbd")) expect(k.className).toContain("hintKey");
    const comma = el!.querySelector(".hintComma");
    expect(comma?.textContent).toBe(",");
    // The comma's plain space is replaced by its margin; every word is kept.
    expect(Array.from(el!.childNodes, (n) => n.textContent)).toEqual(parts);
    // The native placeholder is kept (screen readers) and hidden under the hint.
    expect(textbox().placeholder).toBe(text);
    expect(textbox().className).toContain("hinted");

    fireEvent.change(textbox(), { target: { value: "а" } });
    expect(hint()).toBeNull();
    fireEvent.change(textbox(), { target: { value: "" } });
    expect(hint()).toBeTruthy();
  });

  test("a placeholder without keys stays native", () => {
    render(<Box placeholder={ru.composer.placeholder} />);
    expect(hint()).toBeNull();
    expect(textbox().className).not.toContain("hinted");
    expect(textbox().placeholder).toBe(ru.composer.placeholder);
  });

  test("rules: the hint lets clicks through, keys are lowered, 7 px after the comma, the native text hidden", () => {
    expect(rule(".hint")).toMatch(/pointer-events: none;/);
    expect(rule(".hint")).toMatch(/position: absolute;/);
    expect(rule(".hint")).toMatch(/color: var\(--text-3\);/);
    expect(rule(".hint")).toMatch(/line-height: 1\.5;/);
    expect(rule(".hintKey")).toMatch(/top: 1\.5px;/);
    expect(rule(".hintComma")).toMatch(/margin-right: 7px;/);
    expect(rule(".hinted::placeholder")).toMatch(/color: transparent;/);
    expect(rule(".textWrap")).toMatch(/position: relative;/);
  });
});
