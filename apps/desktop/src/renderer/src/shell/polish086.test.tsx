// POLISH-086: the whole top strip of the window drags it, so a double click there does what the title
// bar of a macOS window does (Electron performs it natively in a drag region, by the system setting).
// The strip: the window padding above the columns, the gaps left of the chat and of the right panel
// down to the bottom of the card headers, and the headers themselves; buttons and fields in it stay
// `no-drag`. jsdom has no layout and no app regions, so the rules that decide them are checked, and
// the render checks that the elements carrying them are there.
import { readFileSync } from "node:fs";
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, test } from "vitest";
import { AppShell } from "./AppShell";

afterEach(cleanup);

/** The stylesheet without its comments. */
const css = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
/** Declarations of the rule whose selector list is exactly `selector` (one rule, not merged). */
const rule = (text: string, selector: string) =>
  text.match(new RegExp(`(^|\\n)${selector.replace(/[.\[\]=":()*>]/g, "\\$&")} \\{([^}]*)\\}`))?.[2] ?? "";
/** Declarations of every rule whose selector list includes `selector`, merged in order. */
const rulesFor = (text: string, selector: string) =>
  [...text.matchAll(/(^|\n)([^{}\n][^{}]*?) \{([^}]*)\}/g)]
    .filter((m) => m[2].split(",").map((x) => x.trim()).includes(selector))
    .map((m) => m[3])
    .join("\n");
const decl = (body: string, name: string) => {
  const all = [...body.matchAll(new RegExp(`(^|\\s)${name}: ([^;]+);`, "g"))];
  return all.at(-1)?.[2].trim();
};

const shell = css("./AppShell.module.css");
const card = css("./Card.module.css");
const sidebar = css("../features/sidebar/Sidebar.module.css");
const dialog = css("../ui/Dialog.module.css");
const menu = css("../ui/Menu.module.css");
const sessionMenu = css("../features/sidebar/SessionMenu.module.css");

describe("drag strip above the columns", () => {
  test("the window padding above the columns drags, from the left padding to the right edge", () => {
    const r = rulesFor(shell, ".window::before");
    expect(decl(r, "content")).toBe('""');
    expect(decl(r, "-webkit-app-region")).toBe("drag");
    expect(decl(r, "pointer-events")).toBe("none");
    expect(decl(r, "position")).toBe("absolute");
    expect(decl(r, "top")).toBe("0");
    expect(decl(r, "right")).toBe("0");
    expect(decl(r, "height")).toBe("var(--gap-window)");
    // The left padding is the strip that floats the collapsed sidebar out: not a drag region.
    expect(decl(r, "left")).toBe("var(--gap-window)");
    // `.window` is the containing block.
    expect(decl(rule(shell, ".window"), "position")).toBe("relative");
  });

  test.each([".chat", ".rightPanel"])("the gap left of %s drags down to the bottom of the header", (col) => {
    const r = rulesFor(shell, `${col}::before`);
    expect(decl(r, "content")).toBe('""');
    expect(decl(r, "-webkit-app-region")).toBe("drag");
    expect(decl(r, "pointer-events")).toBe("none");
    expect(decl(r, "position")).toBe("absolute");
    expect(decl(r, "top")).toBe("calc(-1 * var(--gap-window))");
    expect(decl(r, "left")).toBe("calc(-1 * var(--gap-window))");
    expect(decl(r, "width")).toBe("var(--gap-window)");
    expect(decl(r, "height")).toBe("calc(var(--gap-window) + var(--chat-header-h))");
    expect(decl(rule(shell, col), "position")).toBe("relative");
  });

  test("collapsed, the gap left of the chat is the left padding and does not drag", () => {
    expect(decl(rule(shell, '.window[data-sidebar="collapsed"] .chat::before'), "display")).toBe("none");
  });

  test("the sidebar's padding around its title bar drags: no hole above the title bar", () => {
    const r = rule(sidebar, ".titlebar::before");
    expect(decl(r, "content")).toBe('""');
    expect(decl(r, "-webkit-app-region")).toBe("drag");
    expect(decl(r, "pointer-events")).toBe("none");
    expect(decl(r, "position")).toBe("absolute");
    // The sidebar's padding is 4: above and to the sides of the title bar, not below it.
    expect(decl(rule(sidebar, ".sidebar"), "padding")).toBe("4px");
    expect(decl(r, "inset")).toBe("-4px -4px 0");
    expect(decl(rule(sidebar, ".titlebar"), "position")).toBe("relative");
  });

  test("a dialog's scrim does not drag: a press on it over the strip closes the dialog", () => {
    expect(decl(rule(dialog, ".scrim"), "-webkit-app-region")).toBe("no-drag");
  });

  test("menus do not drag: a press on an item over the strip reaches the item", () => {
    expect(decl(rule(menu, ".menu"), "-webkit-app-region")).toBe("no-drag");
    expect(decl(rule(sessionMenu, ".place"), "-webkit-app-region")).toBe("no-drag");
  });

  test("the column headers drag and their buttons and fields do not", () => {
    expect(decl(rule(card, ".header"), "-webkit-app-region")).toBe("drag");
    expect(decl(rule(card, '.header :is(button, input, a, [role="button"])'), "-webkit-app-region")).toBe("no-drag");
    expect(decl(rule(sidebar, ".titlebar"), "-webkit-app-region")).toBe("drag");
    expect(decl(rule(sidebar, ".titlebar button"), "-webkit-app-region")).toBe("no-drag");
  });

  test("the columns that carry the gap strips are rendered", () => {
    const { container } = render(
      <AppShell sidebar={<nav />} chat={<div />} rightPanel={<div />} />,
    );
    const win = container.firstElementChild!;
    expect(win.classList.contains("window")).toBe(true);
    expect(win.querySelector("main.chat")).not.toBeNull();
    expect(win.querySelector("aside.rightPanel")).not.toBeNull();
  });
});
