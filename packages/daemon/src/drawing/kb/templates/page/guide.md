# Page or prototype

> One web page or app screen prototype: top nav, hero, a few sections, footer.
> Adapted from open-design design-templates/web-prototype (Apache-2.0); rewritten and trimmed.

1. Pick a design system (`design_list system`, then `design_read <name>`) and paste its `:root` tokens into the first `<style>`.
2. Plan the sections before writing: for a landing, hero, features, proof (stats or a quote), a split section, call to action; for docs or a list page, a centered hero and a list.
3. Write real, specific copy for the subject; no lorem ipsum. If a section has nothing to say, pick another section.
4. Layout with CSS Grid and Flexbox, max content width about 1100-1200 px, one breakpoint around 920 px where columns stack.
5. Images: no external URLs. Use a styled block with a short label (`<div class="ph-img">Product screenshot</div>`) or an inline SVG.
6. Check: one accent used at most twice per screen, display font for headings, landmarks (`header`, `main`, `footer`), contrast 4.5:1.

The example below is a complete small page to copy and adapt.
