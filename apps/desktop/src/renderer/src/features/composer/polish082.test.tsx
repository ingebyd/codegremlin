// POLISH-082: the composer box is wider than the transcript column on both sides (like Claude Code)
// and the text inside it starts on the transcript text's line, in a wide chat and a narrow one. The
// row under the box, the queue bar and the error lines take the box's width. jsdom has no layout, so
// the geometry is computed from the rules that decide it; the render checks that the box sits in them.
import { readFileSync } from "node:fs";
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, test } from "vitest";
import { ComposerFrame } from "./ComposerFrame";
import { ComposerBar, ComposerColumn, ComposerWrap } from "./layout";

afterEach(cleanup);

const css = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
const rule = (text: string, selector: string) =>
  text.match(new RegExp(`(^|\\n)${selector.replace(/[.>*]/g, "\\$&")} \\{([^}]*)\\}`))?.[2] ?? "";
const px = (decl: string, name: string) => {
  const m = decl.match(new RegExp(`(^|\\s)${name}: ([^;]+);`));
  if (!m) throw new Error(`no ${name} in ${decl}`);
  return m[2].trim();
};

const composer = css("./Composer.module.css");
const transcript = css("../transcript/Transcript.module.css");
const TRANSCRIPT_W = Number(css("../../styles/tokens.css").match(/--transcript-w: (\d+)px;/)?.[1]);

/** The outdent and the paddings, as numbers, from the rules. */
function geometry() {
  const wrap = rule(composer, ".wrap");
  const outdent = Number(px(wrap, "--composer-outdent").replace("px", ""));
  // padding: 0 calc(32px - var(--composer-outdent)) 16px
  const side = px(wrap, "padding").match(/^0 calc\((\d+)px - var\(--composer-outdent\)\) \d+px$/);
  if (!side) throw new Error(`wrap padding: ${px(wrap, "padding")}`);
  const wrapSide = Number(side[1]) - outdent;
  const column = rule(composer, ".column");
  expect(px(column, "width")).toBe("calc(var(--transcript-w) + 2 * var(--composer-outdent))");
  expect(px(column, "max-width")).toBe("100%");
  const textIn = px(rule(composer, ".column .frame,\n.column.queue"), "padding-left");
  expect(textIn).toBe("var(--composer-outdent)");
  // The transcript's text starts its scroll gutter (POLISH-089, one bar wide on each side) plus the
  // content's padding from the card's edge: padding: 20px calc(32px - var(--scrollbar-w)).
  expect(px(rule(transcript, ".scroll"), "scrollbar-gutter")).toBe("stable both-edges");
  const tContent = px(rule(transcript, ".content"), "padding").match(/^\d+px calc\((\d+)px - var\(--scrollbar-w\)\)$/);
  if (!tContent) throw new Error("transcript padding");
  expect(px(rule(transcript, ".column"), "width")).toBe("var(--transcript-w)");
  return { outdent, wrapSide, transcriptSide: Number(tContent[1]) };
}

describe("composer wider than the transcript (POLISH-082)", () => {
  test("the box reaches 20 past the column on each side and keeps 12 to the card's edge", () => {
    const g = geometry();
    expect(g.outdent).toBe(20);
    expect(g.wrapSide).toBe(12);
    expect(g.wrapSide + g.outdent).toBe(g.transcriptSide);
  });

  test("the text in the box starts on the transcript text's line, wide and narrow", () => {
    const g = geometry();
    const colW = TRANSCRIPT_W + 2 * g.outdent;
    for (const card of [1440, 1152, 824, 760, 600, 420]) {
      // Both columns are centered in their padded slots and capped at 100%.
      const tw = Math.min(TRANSCRIPT_W, card - 2 * g.transcriptSide);
      const transcriptText = g.transcriptSide + (card - 2 * g.transcriptSide - tw) / 2;
      const cw = Math.min(colW, card - 2 * g.wrapSide);
      const boxLeft = g.wrapSide + (card - 2 * g.wrapSide - cw) / 2;
      expect(boxLeft + g.outdent, `card ${card}`).toBe(transcriptText);
      expect(boxLeft, `card ${card}`).toBeGreaterThanOrEqual(12);
      expect(boxLeft + cw, `card ${card}`).toBeLessThanOrEqual(card - 12);
    }
  });

  test("error lines under the composer take the box's width and its text line", () => {
    const err = rule(composer, ".wrap > .error");
    expect(px(err, "width")).toBe("calc(var(--transcript-w) + 2 * var(--composer-outdent))");
    expect(px(err, "padding")).toBe("0 var(--composer-outdent)");
    // The error look stays on `.error` itself: the project form (screen 4) puts its line outside the wrap.
    const base = rule(composer, ".error");
    expect(px(base, "color")).toBe("var(--error-text)");
    expect(px(base, "font-size")).toBe("12.5px");
  });

  test("the box and the row under it render inside the wide column", () => {
    const { container } = render(
      <ComposerWrap>
        <ComposerColumn>
          <ComposerFrame value="" onChange={() => {}} placeholder="p" send={<button type="button">s</button>} />
          <ComposerBar left={<span>mode</span>} right={<span>model</span>} />
        </ComposerColumn>
      </ComposerWrap>,
    );
    const frame = container.querySelector(".frame");
    expect(frame?.closest(".column")?.parentElement?.classList.contains("wrap")).toBe(true);
    expect(container.querySelector(".bar")?.closest(".column")).toBe(frame?.closest(".column"));
  });
});
