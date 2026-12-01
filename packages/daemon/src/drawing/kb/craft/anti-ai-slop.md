# Anti AI-slop rules

> Checkable rules that separate designed work from default LLM output.
> Adapted from open-design craft/anti-ai-slop.md (Apache-2.0), itself adapted from refero_skill (MIT); trimmed.

## Must fix

1. Default Tailwind indigo/violet as accent (`#6366f1`, `#4f46e5`, `#4338ca`, `#8b5cf6`, `#7c3aed`, `#a855f7`). Use the design system's `--accent`.
2. Two-stop "trust" gradient on the hero (purple to blue, blue to cyan, indigo to pink).
3. Emoji as icons in headings, buttons, list items. Use simple inline SVG icons with `stroke="currentColor"` and a 1.5-2 px stroke.
4. A hardcoded Inter, Roboto or `system-ui` on headings when the design system gives a display font: use `var(--font-display)`.
5. A rounded card with a colored left border: the typical "AI dashboard tile".
6. Invented metrics ("10x faster", "99.9% uptime") unless the user gave them; use a clearly labelled placeholder.
7. Filler copy: lorem ipsum, "Feature one / two / three", "placeholder text". Write real, specific copy for the subject.

## Should fix

- The standard Hero, Features, Pricing, FAQ, CTA sequence with no variation: change at least one section.
- Placeholder image services (unsplash, placehold.co, picsum): use a styled block with a label instead.
- More than about 12 raw hex values outside `:root`: the tokens were not used.
- The accent used 6+ times on one screen: keep it to 2.
- Decorative blobs and waves with no meaning.

## Add character

Aim for about 80% proven patterns and 20% distinctive choice: one bold move (a type choice, one color decision, an unexpected proportion), specific microcopy ("Start tracking" beats "Get started"), one memorable detail that only someone who knows the product would add.
