# Design System Inspired by Minimal
> Category: Modern & Minimal
> Stripped-back design emphasizing whitespace, clean typography, and restrained color for maximum clarity and focus.
> Trimmed from open-design design-systems/minimal/DESIGN.md (Apache-2.0).

## Visual Theme & Atmosphere
Stripped-back design emphasizing whitespace, clean typography, and restrained color for maximum clarity and focus.

## Color
- **Primary:** `#0C0C09` - Token from style foundations.
- **Secondary:** `#312C85` - Token from style foundations.
- **Success:** `#16A34A` - Token from style foundations.
- **Warning:** `#D97706` - Token from style foundations.
- **Danger:** `#DC2626` - Token from style foundations.
- **Surface:** `#F4F4F1` - Token from style foundations.
- **Text:** `#0C0C09` - Token from style foundations.
- **Neutral:** `#F4F4F1` - Derived from the surface token for official format compatibility.

- Favor Primary (#0C0C09) for CTA emphasis.
- Use Surface (#F4F4F1) for large backgrounds and cards.
- Keep body copy on Text (#0C0C09) for legibility.

## Typography
- **Scale:** desktop-first expressive scale
- **Families:** primary=Open Sans, display=Inter, mono=Inconsolata
- **Weights:** 100, 200, 300, 400, 500, 600, 700, 800, 900
- Headings should carry the style personality; body text should optimize scanability and contrast.

## Spacing & Grid
- **Spacing scale:** 4/8/12/16/24/32
- Keep vertical rhythm consistent across sections and components.
- Align columns and modules to a predictable grid; avoid ad-hoc offsets.

## Anti-patterns
- Do not introduce off-palette colors when an existing token can solve the problem.
- Do not flatten hierarchy by using the same type size/weight for all text.
- Do not add decorative effects that reduce readability or accessibility.
- Do not mix unrelated visual metaphors in the same interface.
