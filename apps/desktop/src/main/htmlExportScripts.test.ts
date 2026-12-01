// @vitest-environment jsdom
// DES-145: the scripts main runs in the hidden window, run for real on a page: a deck is the slides template's
// structure (a carousel's `.slide` is not), print rules of the page's own are seen, lazy images are made eager.
import { afterEach, describe, expect, test } from "vitest";
import { MEASURE_SCRIPT, WAIT_SCRIPT, type PageMeasure } from "./htmlExport";

const measure = () => (0, eval)(MEASURE_SCRIPT) as PageMeasure;

afterEach(() => {
  document.head.innerHTML = "";
  document.body.innerHTML = "";
});

describe("the page's scripts", () => {
  test("a deck: slides in the stage, or slides with screen labels; a carousel's `.slide` is a page", () => {
    document.body.innerHTML = '<div class="carousel"><div class="slide">1</div><div class="slide">2</div></div>';
    expect(measure().deck).toBe(false);
    document.body.innerHTML = '<div class="deck-stage"><section class="slide active">1</section></div>';
    expect(measure().deck).toBe(true);
    document.body.innerHTML = '<section class="slide" data-screen-label="01">1</section>';
    expect(measure().deck).toBe(true);
  });

  test("print rules of the page's own are seen; screen rules alone are not", () => {
    document.head.innerHTML = "<style>@media screen { .a { color: red } } .b { color: blue }</style>";
    expect(measure().printRules).toBe(false);
    document.head.innerHTML = "<style>@media print { .slide { display: grid } }</style>";
    expect(measure().printRules).toBe(true);
  });

  test("lazy images are made eager first thing", () => {
    document.body.innerHTML = '<img loading="lazy"><img loading="LAZY"><img>';
    // The loop runs before the first wait.
    void ((0, eval)(WAIT_SCRIPT) as Promise<unknown>).catch(() => undefined);
    expect(Array.from(document.images).map((i) => i.getAttribute("loading"))).toEqual(["eager", "eager", null]);
  });
});
