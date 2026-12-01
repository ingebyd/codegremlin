# Slides

> HTML presentation: 1920x1080 slides scaled to the window, arrow keys and buttons to navigate, one slide per page when printed.
> Adapted from open-design templates/deck-framework.html (Apache-2.0); guide rewritten.

The example is the framework itself. Copy it whole and fill only the marked slots:

1. Title in `<title>`.
2. Theme tokens in the first `:root` (`--bg`, `--fg`, `--muted`, `--accent`, `--shell`), taken from a design system.
3. Your own classes in the second `<style>` block (titles, big numbers, grids). Do not change `.deck-stage`, `.slide`, the navigation or the `@media print` rules.
4. One `<section class="slide">` per slide inside `.deck-stage`; the first one has `class="slide active"`. Give each a `data-screen-label` like `"03 Big number"`.
5. Do not edit the navigation markup and the script at the end.

Slide content is laid out for a 1920x1080 canvas: big type (display 96-160 px, body 32-40 px), generous padding (about 120 px), one idea per slide. A 6-slide deck: cover, problem, big number, three points, before/after or a chart, closing. Alternate light and dark slides so that no three in a row look the same.

Example slide:

```html
<section class="slide" data-screen-label="03 Big number">
  <div style="margin:auto;text-align:center">
    <div style="font-size:200px;font-weight:600;letter-spacing:-0.03em;color:var(--accent)">42%</div>
    <p style="font-size:40px;color:var(--muted)">of support tickets closed without a human</p>
  </div>
</section>
```
