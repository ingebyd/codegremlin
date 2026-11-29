// POLISH-089: every scrollbar in the window is a thin custom one with an invisible track. jsdom does
// not draw scrollbars, so the rules that decide them are checked: the stylesheet is in the global
// one, the track has no fill and no border, the thumb is half the classic macOS one, rounded, in the
// theme's colors (dark and light) and stronger under the pointer, and the transcript keeps its column
// on the composer's line (POLISH-082) although the bar takes width from it.
import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";

const css = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
const bars = css("./scrollbars.css");
const tokens = css("./tokens.css");
const transcript = css("../features/transcript/Transcript.module.css");
const feature = (path: string) => css(`../features/${path}`);

/** The body of the rule whose selector list is exactly `selector`. */
const rule = (text: string, selector: string) => {
  const esc = selector.replace(/[.:*\-]/g, "\\$&");
  const m = text.match(new RegExp(`(^|\\n)${esc} \\{([^}]*)\\}`));
  if (!m) throw new Error(`no rule ${selector}`);
  return m[2];
};
const decl = (body: string, name: string) => {
  const m = body.match(new RegExp(`(^|\\s)${name}: ([^;]+);`));
  if (!m) throw new Error(`no ${name} in ${body}`);
  return m[2].trim();
};
const pxToken = (name: string) => {
  const m = tokens.match(new RegExp(`${name}: (\\d+)px;`));
  if (!m) throw new Error(`no token ${name}`);
  return Number(m[1]);
};
/** The value of a color token in the dark block (first) and the light one (inside the media query). */
const themed = (name: string) => {
  const light = tokens.indexOf("@media (prefers-color-scheme: light)");
  const all = [...tokens.matchAll(new RegExp(`${name}: (#[0-9a-f]+);`, "g"))];
  const dark = all.find((m) => (m.index ?? 0) < light)?.[1];
  const lite = all.find((m) => (m.index ?? 0) > light)?.[1];
  return { dark, light: lite };
};

describe("thin scrollbars (POLISH-089)", () => {
  test("the stylesheet is part of the global one, so it reaches every scroll area", () => {
    expect(css("./global.css")).toContain('@import "./scrollbars.css";');
    // Global pseudo-elements, not scoped to a class: transcript, sidebar, panels, menus, composer,
    // code blocks and tool output all get them.
    expect(bars).toMatch(/(^|\n)::-webkit-scrollbar \{/);
  });

  test("the track and the corner are invisible: no fill, no border", () => {
    const track = rule(bars, "::-webkit-scrollbar-track,\n::-webkit-scrollbar-track-piece,\n::-webkit-scrollbar-corner");
    expect(decl(track, "background")).toBe("transparent");
    expect(decl(track, "border")).toBe("0");
    expect(decl(rule(bars, "::-webkit-scrollbar"), "background")).toBe("transparent");
    expect(decl(rule(bars, "::-webkit-scrollbar-button"), "display")).toBe("none");
  });

  test("the thumb is 4 wide (half the classic one), rounded, in both directions", () => {
    const bar = rule(bars, "::-webkit-scrollbar");
    expect(decl(bar, "width")).toBe("var(--scrollbar-w)");
    expect(decl(bar, "height")).toBe("var(--scrollbar-w)");
    const thumb = rule(bars, "::-webkit-scrollbar-thumb");
    expect(decl(thumb, "border")).toBe("var(--scrollbar-inset) solid transparent");
    expect(decl(thumb, "background-clip")).toBe("padding-box");
    expect(decl(thumb, "border-radius")).toBe("var(--scrollbar-w)");
    const visible = pxToken("--scrollbar-w") - 2 * pxToken("--scrollbar-inset");
    // The classic macOS thumb is about 8 wide in a 15 wide track.
    expect(visible).toBe(4);
  });

  test("the thumb's colors come from the theme and are stronger under the pointer", () => {
    expect(decl(rule(bars, "::-webkit-scrollbar-thumb"), "background")).toBe("var(--scrollbar-thumb)");
    const hover = rule(bars, "::-webkit-scrollbar-thumb:hover,\n::-webkit-scrollbar-thumb:active");
    expect(decl(hover, "background")).toBe("var(--scrollbar-thumb-hover)");
    expect(decl(hover, "background-clip")).toBe("padding-box");
    const base = themed("--scrollbar-thumb");
    const strong = themed("--scrollbar-thumb-hover");
    for (const t of [base, strong]) {
      expect(t.dark).toMatch(/^#ffffff[0-9a-f]{2}$/);
      expect(t.light).toMatch(/^#18181b[0-9a-f]{2}$/);
    }
    const alpha = (hex?: string) => parseInt(hex?.slice(-2) ?? "0", 16);
    expect(alpha(strong.dark)).toBeGreaterThan(alpha(base.dark));
    expect(alpha(strong.light)).toBeGreaterThan(alpha(base.light));
  });

  test("the transcript keeps its column centered on the card although the bar takes width", () => {
    const scroll = rule(transcript, ".scroll");
    expect(decl(scroll, "scrollbar-gutter")).toBe("stable both-edges");
    // Gutter plus padding is the 32 the composer is aligned to (POLISH-082), with a bar or without.
    const content = rule(transcript, ".content");
    expect(decl(content, "padding")).toBe("20px calc(32px - var(--scrollbar-w))");
    expect(32 - pxToken("--scrollbar-w")).toBeGreaterThan(0);
  });

  test("no area opts out of the shared bar: scrollbar-width would make Chromium ignore it", () => {
    for (const [path, text] of [
      ["ui/Menu.module.css", css("../ui/Menu.module.css")],
      ["sidebar/SessionTree.module.css", feature("sidebar/SessionTree.module.css")],
      ["right-panel/RightPanel.module.css", feature("right-panel/RightPanel.module.css")],
      ["settings/SettingsCard.module.css", feature("settings/SettingsCard.module.css")],
      ["composer/Composer.module.css", feature("composer/Composer.module.css")],
      ["transcript/Transcript.module.css", transcript],
    ] as const) {
      expect(text, path).not.toMatch(/scrollbar-width:/);
    }
  });

  test("the right panel and the settings keep their content width when they start to scroll", () => {
    const body = rule(feature("right-panel/RightPanel.module.css"), ".body");
    expect(decl(body, "scrollbar-gutter")).toBe("stable");
    expect(decl(body, "padding")).toBe("16px calc(16px - var(--scrollbar-w)) 16px 16px");
    expect(decl(rule(feature("settings/SettingsCard.module.css"), ".scroll"), "scrollbar-gutter")).toBe("stable");
    const pad = "28px calc(40px - var(--scrollbar-w)) 28px 40px";
    expect(decl(rule(feature("settings/SettingsRows.module.css"), ".page"), "padding")).toBe(pad);
    expect(decl(rule(feature("settings/connections/Connections.module.css"), ".content"), "padding")).toBe(pad);
  });

  test("the session tree keeps its gutter, half of it over the sidebar's padding", () => {
    expect(decl(rule(feature("sidebar/SessionTree.module.css"), ".list"), "scrollbar-gutter")).toBe("stable");
    const sidebar = feature("sidebar/Sidebar.module.css");
    const pad = Number(decl(rule(sidebar, ".sidebar"), "padding").replace("px", ""));
    expect(decl(rule(sidebar, ".tree"), "margin-right")).toBe(`-${pad}px`);
  });
});
