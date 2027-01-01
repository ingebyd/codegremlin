// An open list stays inside the card that clips it, sideways (`fitSideways`): past the edge it gave the card a
// horizontal scroll.
import { expect, test } from "vitest";
import { fitSideways } from "./ModelMenu";

/** A card from 0 to `card` and a list of 420 at `left`; the list's box follows the styles the function sets. */
function boxes(card: number, left: number) {
  const clip = document.createElement("div");
  Object.defineProperty(clip, "clientWidth", { value: card });
  clip.getBoundingClientRect = () => new DOMRect(0, 0, card, 500);
  const el = document.createElement("div");
  el.getBoundingClientRect = () => new DOMRect(left + (parseFloat(el.style.translate) || 0), 0, Math.min(420, parseFloat(el.style.maxWidth) || 420), 300);
  return { clip, el };
}

test("a list that fits stays where it is", () => {
  const { clip, el } = boxes(800, 200);
  fitSideways(el, clip);
  expect([el.style.translate, el.style.maxWidth]).toEqual(["", ""]);
});

test("past the right edge it moves left, also when measured again", () => {
  const { clip, el } = boxes(610, 195);
  fitSideways(el, clip);
  fitSideways(el, clip);
  expect(el.style.translate).toBe("-17px");
  expect(el.style.maxWidth).toBe("");
});

test("past the left edge it moves right", () => {
  const { clip, el } = boxes(610, -20);
  fitSideways(el, clip);
  expect(el.style.translate).toBe("32px");
});

test("a card narrower than the list: the list takes the card's width", () => {
  const { clip, el } = boxes(360, 195);
  fitSideways(el, clip);
  expect(el.style.maxWidth).toBe("336px");
  expect(el.getBoundingClientRect().left).toBe(12);
});
