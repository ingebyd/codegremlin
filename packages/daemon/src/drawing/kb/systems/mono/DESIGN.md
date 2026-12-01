# Design System Inspired by Mono
> Category: Modern & Minimal
> Monospace-driven, matrix-inspired design with high-contrast elements, compact density, and a hacker-chic aesthetic.
> Trimmed from open-design design-systems/mono/DESIGN.md (Apache-2.0).

## Visual Theme & Atmosphere
Monospace-driven, matrix-inspired design with high-contrast elements, compact density, and a hacker-chic aesthetic.

## Color
- **Primary:** `#37F712` - Token from style foundations.
- **Secondary:** `#00A6F4` - Token from style foundations.
- **Success:** `#00A63D` - Token from style foundations.
- **Warning:** `#FE9900` - Token from style foundations.
- **Danger:** `#FF2157` - Token from style foundations.
- **Surface:** `#E7E5E4` - Token from style foundations.
- **Text:** `#78716B` - Token from style foundations.
- **Neutral:** `#E7E5E4` - Derived from the surface token for official format compatibility.

- Favor Primary (#37F712) for CTA emphasis.
- Use Surface (#E7E5E4) for large backgrounds and cards.
- Keep body copy on Text (#78716B) for legibility.

## Typography
- **Scale:** desktop-first expressive scale
- **Families:** primary=Space Mono, display=Space Mono, mono=JetBrains Mono
- **Weights:** 100, 200, 300, 400, 500, 600, 700, 800, 900
- Headings should carry the style personality; body text should optimize scanability and contrast.

## Spacing & Grid
- **Spacing scale:** compact density mode
- Keep vertical rhythm consistent across sections and components.
- Align columns and modules to a predictable grid; avoid ad-hoc offsets.

## Anti-patterns
- Do not introduce off-palette colors when an existing token can solve the problem.
- Do not flatten hierarchy by using the same type size/weight for all text.
- Do not add decorative effects that reduce readability or accessibility.
- Do not mix unrelated visual metaphors in the same interface.
