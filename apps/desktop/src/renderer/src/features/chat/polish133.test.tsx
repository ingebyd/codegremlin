// POLISH-133: the transcript column is 720 in the default window and grows with the chat card in a
// wide one, up to a maximum; the composer follows it by the POLISH-082 rule (box 20 wider on each
// side, the text on the transcript text's line). jsdom has no layout and no container units, so the
// widths are computed from the rules that decide them; the render checks the slots carry them.
import { readFileSync } from "node:fs";
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, test } from "vitest";
import { DEFAULT_SIZE, MIN_SIZE } from "../../../../main/window";
import { ChatCard } from "./ChatCard";

afterEach(cleanup);

const css = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
const rule = (text: string, selector: string) =>
  text.match(new RegExp(`(^|\\n)${selector.replace(/[.>*]/g, "\\$&")} \\{([^}]*)\\}`))?.[2] ?? "";
const decl = (block: string, name: string) => {
  const m = block.match(new RegExp(`(^|\\s)${name}: ([^;]+);`));
  if (!m) throw new Error(`no ${name} in ${block}`);
  return m[2].trim();
};

const tokens = css("../../styles/tokens.css");
const chatCard = css("./ChatCard.module.css");
const composer = css("../composer/Composer.module.css");
const transcript = css("../transcript/Transcript.module.css");

/** clamp(MINpx, SHAREcqi, MAXpx) from the token. */
function formula() {
  const m = decl(tokens, "--transcript-w-chat").match(/^clamp\((\d+)px, (\d+(?:\.\d+)?)cqi, (\d+)px\)$/);
  if (!m) throw new Error(`--transcript-w-chat: ${decl(tokens, "--transcript-w-chat")}`);
  return { min: Number(m[1]), share: Number(m[2]) / 100, max: Number(m[3]) };
}

// Window gaps 8 and the sidebar 264 (DESIGN-SPEC 2): the card's width for a window width.
const cardOf = (win: number, sidebar: boolean) => win - 8 - 8 - (sidebar ? 264 + 8 : 0);
const SIDE = 32; // the transcript text's side padding in the card (POLISH-082, POLISH-089)
const WRAP_SIDE = 12; // the composer wrap's side padding
const OUTDENT = 20;

/** The column's width in a card: the clamp, then `max-width: 100%` of the padded slot. */
function columnW(card: number) {
  const f = formula();
  return Math.min(Math.min(Math.max(f.min, f.share * card), f.max), card - 2 * SIDE);
}

describe("transcript column width follows the chat card (POLISH-133)", () => {
  test("both chat slots are the size containers and set the column's width from the token", () => {
    const slots = rule(chatCard, ".transcript,\n.composer");
    expect(decl(slots, "container-type")).toBe("inline-size");
    expect(decl(slots, "--transcript-w")).toBe("var(--transcript-w-chat)");
    // Outside the card (the stand's boards) the column stays 720.
    expect(decl(tokens, "--transcript-w")).toBe("720px");
    // The transcript column and the composer column both read the token.
    expect(decl(rule(transcript, ".column"), "width")).toBe("var(--transcript-w)");
    expect(decl(rule(transcript, ".column"), "max-width")).toBe("100%");
    expect(decl(rule(composer, ".column"), "width")).toBe("calc(var(--transcript-w) + 2 * var(--composer-outdent))");
  });

  test("720 in the default window, with the sidebar open or collapsed, and in the smallest window", () => {
    expect(formula().min).toBe(720);
    for (const sidebar of [true, false]) {
      expect(columnW(cardOf(DEFAULT_SIZE.width, sidebar)), `sidebar ${sidebar}`).toBe(720);
      expect(columnW(cardOf(MIN_SIZE.width, sidebar)), `min, sidebar ${sidebar}`).toBeLessThanOrEqual(720);
    }
  });

  test("grows in a wide window and never passes the maximum", () => {
    const { max } = formula();
    // A full-screen window on a large display (the user's screenshot, ~2000 wide).
    const full = columnW(cardOf(2000, true));
    expect(full).toBeGreaterThan(720);
    expect(full).toBeLessThanOrEqual(max);
    // It grows steadily with the window, without jumps.
    let prev = 0;
    for (let win = DEFAULT_SIZE.width; win <= 4000; win += 40) {
      const w = columnW(cardOf(win, false));
      expect(w).toBeGreaterThanOrEqual(prev);
      expect(w - prev <= 20 || prev === 0, `window ${win}`).toBe(true);
      expect(w).toBeLessThanOrEqual(max);
      prev = w;
    }
    expect(columnW(cardOf(4000, true))).toBe(max);
  });

  test("the maximum is 960 (the user's choice)", () => {
    expect(formula().max).toBe(960);
    expect(columnW(cardOf(2560, true))).toBe(960);
  });

  test("the composer box stays 20 past the column with the text on the transcript text's line", () => {
    for (const win of [1072, 1441, 1600, 1800, 2000, 2560, 3440]) {
      for (const sidebar of [true, false]) {
        const card = cardOf(win, sidebar);
        const tw = columnW(card);
        const transcriptText = SIDE + (card - 2 * SIDE - tw) / 2;
        const cw = Math.min(tw + 2 * OUTDENT, card - 2 * WRAP_SIDE);
        const boxLeft = WRAP_SIDE + (card - 2 * WRAP_SIDE - cw) / 2;
        expect(boxLeft + OUTDENT, `window ${win}, sidebar ${sidebar}`).toBeCloseTo(transcriptText, 6);
        expect(cw, `window ${win}, sidebar ${sidebar}`).toBeCloseTo(tw + 2 * OUTDENT, 6);
      }
    }
  });

  test("the card renders the transcript and the composer in those slots", () => {
    const { container } = render(<ChatCard transcript={<div data-t="t" />} composer={<div data-t="c" />} />);
    expect(container.querySelector('[data-t="t"]')?.parentElement?.classList.contains("transcript")).toBe(true);
    expect(container.querySelector('[data-t="c"]')?.parentElement?.classList.contains("composer")).toBe(true);
  });
});
